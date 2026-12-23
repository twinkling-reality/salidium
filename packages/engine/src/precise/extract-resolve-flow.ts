/**
 * Stage 3a analysis pass: per-project type, stdlib, bridge, erased-flow, and forged-capability
 * analysis engine. Instantiated fresh per project so TypeCheckers, Symbols, and Types can be
 * garbage-collected as soon as a project closes.
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import { ElementFlags, SignatureKind, SymbolFlags, TypeFlags } from 'typescript/unstable/sync';
import {
  calleeName,
  constEvalComputedKey,
  DECLARATION_FILE,
  DEFERRED_TYPE_PARAM_FLAGS,
  FN_PROTO_THIS_BIND_NAMES,
  GLOBAL_OBJ_NAMES,
  hasModifier,
  isCanonicalNumericPropertyName,
  NONE,
  SHAPED,
  SHAPED_OR_DEFERRED,
  STDLIB_BRIDGE_AND_NAMESPACE_KEYS,
  STDLIB_HAZARD_MEMBER_NAMES,
  staticKeyTextOfNode,
  staticMemberKeyName,
  unwrap,
  unwrapNoCastExpr,
  VALUE_ASSIGN_OPS,
} from './extract-ast.ts';
import type { ExtractState } from './extract-state.ts';
import type {
  AnyNode,
  ComputedKeyDomain,
  ErasedFlowResult,
  LateBoundComputedMember,
  MemberFlowCtx,
  PreciseHow,
  SetWriteEntry,
  SrcBridgeEntry,
  SrcBridgeIndexEntry,
  SrcBridgeTypeArg,
  StdlibSpecialKind,
  TpPairMap,
  TpSubstMap,
} from './extract-types.ts';
import { VROOT } from './vfs.ts';

export function createProjectResolver(exState: ExtractState, _buildPartialAlready: boolean) {
  const {
    decls,
    scriptOpenedTargets,
    typeOpens,
    globalStringCode,
    declByKey,
    fileByCanon,

    nonPredSigKeys,
    tsBodySigDeclKeys,
    primOnlySigKeys,
    primOnlyParamsSigKeys,
    nonCallContainerKeys,
    nonCtorContainerKeys,
    nonStdlibNsContainerKeys,
    definitePredDeclKeys,
    predFreeDeclKeys,
    expandoFnCandidateNames,

    readonlyPropDeclKeys,

    repoMergedInterfaceNames,
    repoInterfaceDeclNames,
    repoClassDescriptors,
    repoRiskObjLitDescriptors,

    pushChildrenReversed,
  } = exState;
  let activeProgram: AnyNode;
  const symbolTargets = new Map<
    number,
    { targets: number[]; how: PreciseHow; unanalysed?: boolean }
  >();
  const targetsOf = (
    symbol: AnyNode,
    checker: AnyNode,
  ): { targets: number[]; how: PreciseHow; unanalysed?: boolean } => {
    const cached = symbolTargets.get(symbol.id);
    if (cached) return cached;
    let target = symbol;
    if (symbol.flags & SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(symbol) ?? symbol;
      } catch {
        target = symbol;
      }
    }
    const targets: number[] = [];
    let how: PreciseHow = 'unresolved';
    let unanalysed = false;
    for (const handle of (target.declarations ?? []) as AnyNode[]) {
      const canon = String(handle.path);
      const path = fileByCanon.get(canon);
      if (path === undefined) {
        if (canon.startsWith(`${VROOT}/`)) unanalysed = true;
        else if (how === 'unresolved') how = 'external';
        continue;
      }
      const node = handle.resolve();
      const id = node ? declByKey.get(`${path}:${node.pos}:${node.end}`) : undefined;
      if (id !== undefined) targets.push(id);
      else if (how === 'unresolved' || how === 'external') how = 'local';
    }
    if (unanalysed && targets.length === 0) how = 'unresolved';
    const result = {
      targets,
      how: targets.length > 0 ? ('resolved' as const) : how,
      ...(unanalysed ? { unanalysed: true } : {}),
    };
    symbolTargets.set(symbol.id, result);
    return result;
  };

  const moduleFile = (symbol: AnyNode, checker: AnyNode): string | null => {
    if (!symbol) return null;
    let target = symbol;
    if (symbol.flags & SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(symbol) ?? symbol;
      } catch {
        return null;
      }
    }
    if (!(target.flags & SymbolFlags.ValueModule)) return null;
    for (const handle of (target.declarations ?? []) as AnyNode[]) {
      const path = fileByCanon.get(String(handle.path));
      if (
        path !== undefined &&
        (handle.kind === SK.SourceFile || handle.kind === SK.ModuleDeclaration)
      )
        return path;
    }
    return null;
  };

  const cachedTypeParts = new WeakMap<object, AnyNode[]>();
  const typesOf = (t: AnyNode | undefined): AnyNode[] => {
    if (!t || typeof t !== 'object') return [];
    const hit = cachedTypeParts.get(t);
    if (hit !== undefined) return hit;
    const res = (t.getTypes?.() ?? []) as AnyNode[];
    cachedTypeParts.set(t, res);
    return res;
  };

  const effective = (type: AnyNode, checker: AnyNode): AnyNode => {
    if (!type || (type.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) return type;
    let t: AnyNode = type;
    const seen = new Set<number>();
    for (let k = 0; k < 8 && t && (t.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0; k++) {
      if (typeof t.id === 'number') {
        if (seen.has(t.id)) return undefined;
        seen.add(t.id);
      }
      try {
        const next =
          (t.flags & TypeFlags.TypeParameter) !== 0
            ? checker.getConstraintOfTypeParameter(t)
            : checker.getBaseConstraintOfType?.(t);
        if (next === t) return undefined;
        t = next;
      } catch {
        return undefined;
      }
    }
    return t;
  };
  const resolveTp = (type: AnyNode | undefined, tpMap?: TpSubstMap | null): AnyNode | undefined => {
    if (!type || !tpMap || tpMap.size === 0) return type;
    let t = type;
    const seen = new Set<number>();
    while (t && (t.flags & TypeFlags.TypeParameter) !== 0 && tpMap.has(t.id)) {
      if (seen.has(t.id)) break;
      seen.add(t.id);
      const next = tpMap.get(t.id);
      if (!next || next === t) break;
      t = next;
    }
    return t;
  };
  const effectiveWithTp = (type: AnyNode, checker: AnyNode, tpMap?: TpSubstMap | null): AnyNode => {
    const start = resolveTp(type, tpMap);
    if (!start || (start.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) return start;
    if (!tpMap || tpMap.size === 0) return effective(start, checker);
    let t: AnyNode = start;
    const seen = new Set<number>();
    for (let k = 0; k < 16 && t && (t.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0; k++) {
      t = resolveTp(t, tpMap);
      if (!t || (t.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) return t;
      if (typeof t.id === 'number') {
        if (seen.has(t.id)) return undefined;
        seen.add(t.id);
      }
      try {
        const next =
          (t.flags & TypeFlags.TypeParameter) !== 0
            ? checker.getConstraintOfTypeParameter(t)
            : checker.getBaseConstraintOfType?.(t);
        if (next === t) return undefined;
        t = resolveTp(next, tpMap);
      } catch {
        return undefined;
      }
    }
    return t;
  };
  const mergeTpMaps = (a?: TpSubstMap | null, b?: TpSubstMap | null): TpSubstMap | null => {
    if (!a || a.size === 0) return b && b.size > 0 ? b : null;
    if (!b || b.size === 0) return a;
    const out = new Map<number, AnyNode>(a);
    for (const [k, v] of b) {
      if (!out.has(k)) out.set(k, v);
    }
    return out;
  };
  const flipEqTpPairs = (pairs?: TpPairMap | null): TpPairMap | null => pairs ?? null;

  const typeProps = new Map<number, number[] | 'any'>();
  const propsOf = (given: AnyNode, checker: AnyNode, depth: number): number[] | 'any' => {
    const type =
      given && (given.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ? effective(given, checker) : given;
    if (!type) return [];
    if (type.flags & (TypeFlags.Any | TypeFlags.Unknown)) return 'any';
    const cacheKey = type.id * 2 + (depth > 0 ? 1 : 0);
    const cached = typeProps.get(cacheKey);
    if (cached) return cached;
    if (exState.typeBudget-- <= 0) {
      exState.partial = true;
      return [];
    }
    typeProps.set(cacheKey, []);
    const out = new Set<number>();
    let any = false;
    try {
      if (type.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
        for (const t of typesOf(type)) {
          const r = propsOf(t, checker, depth);
          if (r === 'any') any = true;
          else for (const id of r) out.add(id);
        }
      } else if (type.flags & TypeFlags.Object) {
        for (const sym of (checker.getPropertiesOfType(type) ?? []) as AnyNode[]) {
          const r = targetsOf(sym, checker);
          for (const id of r.targets) out.add(id);
          if (r.how === 'local' && depth < 1) {
            const inner = propsOf(checker.getTypeOfSymbol(sym), checker, depth + 1);
            if (inner !== 'any') for (const id of inner) out.add(id);
          }
        }
      }
    } catch {
      exState.partial = true;
    }
    const result: number[] | 'any' = any ? 'any' : [...out];
    typeProps.set(cacheKey, result);
    return result;
  };

  const membersOfUnion = (type: AnyNode): AnyNode[] | null => {
    try {
      return typesOf(type);
    } catch {
      exState.typeErrors++;
      return null;
    }
  };
  const outsideOnly = (handles: AnyNode[]): boolean =>
    handles.length > 0 && handles.every((h) => !fileByCanon.has(String(h.path)));
  const isBuiltinLibOnly = (handles: AnyNode[]): boolean =>
    handles.length > 0 && handles.every((h) => !String(h.path).startsWith(`${VROOT}/`));
  const srcCache = new Map<number, AnyNode[]>();
  const srcProps = (given: AnyNode, checker: AnyNode, depth = 0): AnyNode[] => {
    const type =
      given && (given.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ? effective(given, checker) : given;
    if (!type || type.flags & NONE || !(type.flags & SHAPED) || depth > 4) return [];
    const cached = srcCache.get(type.id);
    if (cached) return cached;
    const out: AnyNode[] = [];
    srcCache.set(type.id, out);
    if (exState.contextBudget-- <= 0) {
      exState.partial = true;
      return out;
    }
    try {
      const parts =
        type.flags & (TypeFlags.Union | TypeFlags.Intersection) ? membersOfUnion(type) : null;
      if (parts) for (const t of parts) out.push(...srcProps(t, checker, depth + 1));
      else if (!outsideOnly((type.getSymbol?.()?.declarations ?? []) as AnyNode[])) {
        for (const sym of (checker.getPropertiesOfType(type) ?? []) as AnyNode[]) {
          if (((sym.declarations ?? []) as AnyNode[]).some((h) => fileByCanon.has(String(h.path))))
            out.push(sym);
        }
      }
    } catch {
      exState.partial = true;
    }
    return out;
  };
  const ctxOutsideCache = new Map<number, boolean>();
  const ctxOutside = (given: AnyNode, checker: AnyNode, depth = 0): boolean => {
    const type = effective(given, checker);
    if (!type || type.flags & NONE || !(type.flags & SHAPED)) return false;
    if (depth > 8) return true;
    const cached = ctxOutsideCache.get(type.id);
    if (cached !== undefined) return cached;
    ctxOutsideCache.set(type.id, false);
    let result: boolean;
    try {
      const parts =
        type.flags & (TypeFlags.Union | TypeFlags.Intersection) ? membersOfUnion(type) : null;
      if (parts) result = parts.some((t) => ctxOutside(t, checker, depth + 1));
      else {
        const handles = (type.getSymbol?.()?.declarations ?? []) as AnyNode[];
        result =
          handles.length === 0 ||
          handles.some((h) => !fileByCanon.has(String(h.path))) ||
          ((type.getBaseTypes?.() ?? []) as AnyNode[]).some((b) =>
            ctxOutside(b, checker, depth + 1),
          );
      }
    } catch {
      result = true;
    }
    ctxOutsideCache.set(type.id, result);
    return result;
  };
  const ctxCache = new Map<string, AnyNode[]>();
  const ctxProps = (given: AnyNode, name: string, checker: AnyNode, depth = 0): AnyNode[] => {
    const type = effective(given, checker);
    if (!type || type.flags & NONE || !(type.flags & SHAPED) || depth > 4) return [];
    const key = `${type.id}\u0000${name}`;
    const cached = ctxCache.get(key);
    if (cached) return cached;
    const out: AnyNode[] = [];
    ctxCache.set(key, out);
    if (exState.contextBudget-- <= 0) {
      exState.partial = true;
      return out;
    }
    try {
      const parts =
        type.flags & (TypeFlags.Union | TypeFlags.Intersection) ? membersOfUnion(type) : null;
      if (parts) for (const t of parts) out.push(...ctxProps(t, name, checker, depth + 1));
      else {
        const sym = checker.getPropertyOfType(type, name);
        if (sym) out.push(sym);
      }
    } catch {
      exState.partial = true;
    }
    return out;
  };
  const hasCall = (t: AnyNode, checker: AnyNode, depth = 0): boolean => {
    if (!t || depth > 3) return false;
    if (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) return true;
    if (t.flags & (TypeFlags.Union | TypeFlags.Intersection))
      return typesOf(t).some((u) => hasCall(u, checker, depth + 1));
    return (checker.getSignaturesOfType(t, SignatureKind.Call) ?? []).length > 0;
  };
  const outsideCallable = new Map<number, boolean>();
  const isOutsideCallable = (sym: AnyNode, checker: AnyNode): boolean => {
    const cached = outsideCallable.get(sym.id);
    if (cached !== undefined) return cached;
    const handles = (sym.declarations ?? []) as AnyNode[];
    let result = false;
    if (handles.some((h) => !fileByCanon.has(String(h.path)))) {
      result = handles.some(
        (h) => h.kind === SK.MethodSignature || h.kind === SK.MethodDeclaration,
      );
      if (!result) {
        try {
          result = hasCall(checker.getTypeOfSymbol(sym), checker);
        } catch {
          result = true;
        }
      }
    }
    outsideCallable.set(sym.id, result);
    return result;
  };
  const topCache = new Map<AnyNode, AnyNode>();
  const topContext = (top: AnyNode, checker: AnyNode): AnyNode => {
    if (topCache.has(top)) return topCache.get(top);
    let ctx: AnyNode;
    try {
      ctx = checker.getContextualType(top);
    } catch {
      exState.typeErrors++;
      exState.partial = true;
    }
    topCache.set(top, ctx);
    return ctx;
  };
  const callArgIndex = (call: AnyNode, arg: AnyNode): number => {
    if (call.kind === SK.TaggedTemplateExpression) {
      const spans = (call.template?.templateSpans ?? []) as AnyNode[];
      const spanIdx = spans.findIndex((sp) => sp.expression === arg);
      return spanIdx >= 0 ? spanIdx + 1 : -1;
    }
    if (call.kind === SK.JsxOpeningElement || call.kind === SK.JsxSelfClosingElement) {
      return call.attributes === arg ? 0 : -1;
    }
    return ((call.arguments ?? []) as AnyNode[]).indexOf(arg);
  };
  const resolvedSigCache = new Map<AnyNode, AnyNode>();
  const getResolvedSig = (call: AnyNode | null, checker: AnyNode): AnyNode => {
    if (!call) return undefined;
    let sig: AnyNode = resolvedSigCache.get(call);
    if (!resolvedSigCache.has(call)) {
      try {
        sig = checker.getResolvedSignature(call);
      } catch {
        sig = undefined;
      }
      resolvedSigCache.set(call, sig);
    }
    return sig;
  };
  const resolvedCallParamType = (call: AnyNode | null, arg: AnyNode, checker: AnyNode): AnyNode => {
    const sig = getResolvedSig(call, checker);
    if (!sig || !call) return undefined;
    const index = callArgIndex(call, arg);
    if (index < 0) return undefined;
    try {
      if (typeof checker.getParameterType === 'function') {
        const pt = checker.getParameterType(sig, index);
        if (pt) return pt;
      }
      const params = (sig.getParameters?.() ?? []) as AnyNode[];
      if (index < params.length) return checker.getTypeOfSymbol(params[index]);
      if (sig.hasRestParameter && params.length > 0) {
        return checker.getTypeOfSymbol(params[params.length - 1]);
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  const resolvedCallHasTsBody = (call: AnyNode | null, checker: AnyNode): boolean => {
    if (!call) return false;
    const resolved = getResolvedSig(call, checker);
    const bDecl = (resolved?.getTarget?.() ?? resolved)?.declaration;
    return Boolean(bDecl && tsBodySigDeclKeys.has(`${bDecl.path}:${bDecl.index}`));
  };
  const resolvedCallBaseUnconstrainedTpIds = (
    call: AnyNode | null,
    checker: AnyNode,
  ): ReadonlySet<number> | undefined => {
    if (!call || !resolvedCallHasTsBody(call, checker)) return undefined;
    const resolved = getResolvedSig(call, checker);
    const baseSig = resolved?.getTarget?.();
    if (!baseSig || baseSig === resolved) return undefined;
    const tps =
      (baseSig.typeParameters?.length ?? 0) > 0
        ? ((baseSig.getTypeParameters?.() ?? []) as AnyNode[])
        : [];
    if (tps.length === 0) return undefined;
    const out = new Set<number>();
    for (const tp of tps) {
      if (tp && typeof tp.id === 'number' && !effective(tp, checker)) {
        out.add(tp.id);
      }
    }
    return out.size > 0 ? out : undefined;
  };
  const resolvedBaseCallParamType = (
    call: AnyNode | null,
    arg: AnyNode,
    checker: AnyNode,
  ): AnyNode => {
    if (!call) return undefined;
    const resolved = getResolvedSig(call, checker);
    const baseSig = resolved?.getTarget?.();
    if (!baseSig || baseSig === resolved) return undefined;
    const bDecl = baseSig.declaration ?? resolved?.declaration;
    if (bDecl && isBuiltinLibOnly([bDecl])) return undefined;
    const index = callArgIndex(call, arg);
    if (index < 0) return undefined;
    try {
      if (typeof checker.getParameterType === 'function') {
        const pt = checker.getParameterType(baseSig, index);
        if (pt) return pt;
      }
      const params = (baseSig.getParameters?.() ?? []) as AnyNode[];
      if (params.length === 0) return undefined;
      const pIdx =
        index < params.length ? index : baseSig.hasRestParameter ? params.length - 1 : -1;
      if (pIdx < 0) return undefined;
      return checker.getTypeOfSymbol(params[pIdx]);
    } catch {
      return undefined;
    }
  };
  const sigCache = new Map<AnyNode, AnyNode>();
  const genericParameter = (call: AnyNode, arg: AnyNode, checker: AnyNode): AnyNode => {
    let sig: AnyNode = sigCache.get(call);
    if (!sigCache.has(call)) {
      try {
        sig = getResolvedSig(call, checker);
        sig = sig?.getTarget?.() ?? sig;
        if (!sig || ((sig.typeParameters?.length ?? 0) === 0 && sig.target === undefined))
          sig = undefined;
      } catch {
        sig = undefined;
        exState.typeErrors++;
      }
      sigCache.set(call, sig);
    }
    if (!sig) return undefined;
    const index = callArgIndex(call, arg);
    const params = (sig.getParameters?.() ?? []) as AnyNode[];
    if (index < 0 || params.length === 0) return undefined;
    const pIdx = index < params.length ? index : sig.hasRestParameter ? params.length - 1 : -1;
    if (pIdx < 0) return undefined;
    try {
      return checker.getTypeOfSymbol(params[pIdx]);
    } catch {
      exState.typeErrors++;
      return undefined;
    }
  };
  const platformMatch = (
    src: AnyNode,
    ctx: AnyNode,
    checker: AnyNode,
    path: string,
    line: number,
  ): void => {
    for (const sym of srcProps(src, checker)) {
      const cs = ctxProps(ctx, String(sym.name), checker);
      if (cs.length === 0 || !cs.some((c) => isOutsideCallable(c, checker))) continue;
      for (const t of targetsOf(sym, checker).targets)
        typeOpens.push({ path, line, target: t, why: 'outside' });
    }
  };

  const scriptTypeMinDepth = new Map<number, number>();
  const openScriptType = (
    t: AnyNode,
    checker: AnyNode,
    path: string,
    line: number,
    objDepth: number,
    sigDepth: number,
    wrapSteps = 0,
  ): void => {
    if (!t || objDepth > 3 || wrapSteps > 16) return;
    const seenKey = t.id * 16 + sigDepth * 4 + objDepth;
    const prevWrap = scriptTypeMinDepth.get(seenKey);
    if (prevWrap !== undefined && prevWrap <= wrapSteps) return;
    scriptTypeMinDepth.set(seenKey, wrapSteps);
    const tSym = t.getSymbol?.();
    if (tSym) {
      for (const id of targetsOf(tSym, checker).targets) {
        const dk = decls[id]?.kind;
        if (
          (dk === 'class' ||
            dk === 'function' ||
            dk === 'variable' ||
            dk === 'method' ||
            dk === 'property') &&
          !scriptOpenedTargets.has(id)
        ) {
          scriptOpenedTargets.add(id);
          typeOpens.push({ path, line, target: id, why: 'outside' });
        }
      }
    }
    const own = propsOf(t, checker, 0);
    if (own !== 'any') {
      for (const id of own) {
        if (!scriptOpenedTargets.has(id)) {
          scriptOpenedTargets.add(id);
          typeOpens.push({ path, line, target: id, why: 'outside' });
        }
      }
    }
    try {
      if (t.flags & DEFERRED_TYPE_PARAM_FLAGS) {
        const eff = effective(t, checker);
        if (eff && eff !== t && !(eff.flags & (TypeFlags.Any | TypeFlags.Unknown))) {
          openScriptType(eff, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
        const base = checker.getBaseConstraintOfType?.(t);
        if (
          base &&
          base !== t &&
          base !== eff &&
          !(base.flags & (TypeFlags.Any | TypeFlags.Unknown))
        ) {
          openScriptType(base, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
        if (t.flags & TypeFlags.TypeParameter && tSym) {
          for (const h of (tSym.declarations ?? []) as AnyNode[]) {
            if (h.kind === SK.TypeParameter) {
              const tpNode = h.resolve?.();
              const tpDefNode = tpNode?.defaultType ?? tpNode?.default;
              if (tpDefNode) {
                const defType = checker.getTypeFromTypeNode(tpDefNode);
                if (
                  defType &&
                  defType !== t &&
                  !(defType.flags & (TypeFlags.Any | TypeFlags.Unknown))
                ) {
                  openScriptType(defType, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
                }
              }
            }
          }
        }
        if (t.isConditionalType?.()) {
          const tr = t.getTrueType?.();
          const fl = t.getFalseType?.();
          if (tr && tr !== t)
            openScriptType(tr, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
          if (fl && fl !== t)
            openScriptType(fl, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
      }
      if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
        for (const part of typesOf(t)) {
          openScriptType(part, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
      }
      if (t.isTypeReference?.()) {
        for (const arg of (checker.getTypeArguments(t) ?? []) as AnyNode[]) {
          openScriptType(arg, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
      }
      if (t.flags & TypeFlags.Object && objDepth < 3) {
        if (checker.getIndexInfosOfType) {
          try {
            for (const info of (checker.getIndexInfosOfType(t) ?? []) as AnyNode[]) {
              const iv = info?.valueType ?? info?.type;
              if (iv) openScriptType(iv, checker, path, line, objDepth + 1, 0, wrapSteps + 1);
            }
          } catch {
            // Optional checker API in native preview.
          }
        }
        if (!outsideOnly((tSym?.declarations ?? []) as AnyNode[])) {
          const props = (checker.getPropertiesOfType(t) ?? []) as AnyNode[];
          const cap = 512;
          let repoCount = 0;
          for (let pi = 0; pi < props.length; pi++) {
            const sym = props[pi]!;
            if (outsideOnly((sym.declarations ?? []) as AnyNode[])) continue;
            repoCount++;
            if (repoCount > cap) {
              exState.partial = true;
              break;
            }
            const pType = checker.getTypeOfSymbol(sym);
            if (pType) openScriptType(pType, checker, path, line, objDepth + 1, 0, wrapSteps + 1);
          }
        }
      }
      if ((t.aliasTypeArguments?.length ?? 0) > 0) {
        for (const arg of (t.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
          openScriptType(arg, checker, path, line, objDepth, sigDepth, wrapSteps + 1);
        }
      }
      if (sigDepth < 3) {
        for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
          for (const sig of (checker.getSignaturesOfType(t, kind) ?? []) as AnyNode[]) {
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret)
              openScriptType(ret, checker, path, line, objDepth, sigDepth + 1, wrapSteps + 1);
          }
        }
      }
    } catch {
      exState.partial = true;
    }
  };

  const isStdlibRootKind = (k: StdlibSpecialKind | null): boolean =>
    k === 'stdlib-global-obj' ||
    k === 'stdlib-ns-reflect' ||
    k === 'stdlib-ns-object' ||
    k === 'stdlib-ns-proxy';

  const stdlibHandleCache = new Map<string, StdlibSpecialKind | null>();
  const classifyStdlibHandle = (handle: AnyNode): StdlibSpecialKind | null => {
    if (!handle || fileByCanon.has(String(handle.path))) return null;
    const hKey = `${handle.path}:${handle.index}`;
    const cached = stdlibHandleCache.get(hKey);
    if (cached !== undefined) return cached;
    let result: StdlibSpecialKind | null = null;
    try {
      const d = handle.resolve?.();
      if (d) {
        const p = d.parent;
        const container = p?.kind === SK.ModuleBlock ? p.parent?.name?.text : p?.name?.text;
        const mName = d.name?.text as string | undefined;
        if (
          container === 'FunctionConstructor' ||
          (d.kind === SK.InterfaceDeclaration && mName === 'FunctionConstructor') ||
          (d.kind === SK.VariableDeclaration && mName === 'Function')
        ) {
          result = 'function-ctor';
        } else if (container === 'PropertyDescriptor' && (mName === 'value' || mName === 'get')) {
          result = 'prop-desc-access';
        } else if (container === 'JSON' && mName === 'parse') {
          result = 'json-parse';
        } else if (
          container === 'SymbolConstructor' &&
          (mName === 'hasInstance' || mName === 'toPrimitive')
        ) {
          result = 'reflective-escape';
        } else if (
          (d.kind === SK.InterfaceDeclaration && mName === 'ProxyConstructor') ||
          (d.kind === SK.VariableDeclaration && mName === 'Proxy')
        ) {
          result = 'stdlib-ns-proxy';
        } else if (container === 'ProxyConstructor') {
          if (d.kind === SK.ConstructSignature || mName === 'revocable') {
            result = 'stdlib-ns-proxy';
          }
        } else if (
          (d.kind === SK.ModuleDeclaration || d.kind === SK.VariableDeclaration) &&
          mName === 'Reflect' &&
          (p?.kind === SK.SourceFile || p?.kind === SK.ModuleBlock)
        ) {
          result = 'stdlib-ns-reflect';
        } else if (container === 'Reflect') {
          if (mName === 'get') result = 'reflect-get';
          else if (mName === 'getOwnPropertyDescriptor') result = 'get-own-prop-desc';
          else if (mName === 'ownKeys') result = 'object-enum';
          else if (mName === 'defineProperty') result = 'define-prop';
          else if (mName === 'set') result = 'reflect-set';
          else if (mName === 'setPrototypeOf') result = 'set-proto';
          else if (mName === 'apply') result = 'reflect-apply';
          else if (mName === 'construct') result = 'reflect-construct';
        } else if (
          (d.kind === SK.InterfaceDeclaration && mName === 'ObjectConstructor') ||
          (d.kind === SK.VariableDeclaration &&
            mName === 'Object' &&
            (p?.kind === SK.SourceFile || p?.kind === SK.ModuleBlock))
        ) {
          result = 'stdlib-ns-object';
        } else if (container === 'ObjectConstructor') {
          if (mName === 'getOwnPropertyDescriptor') result = 'get-own-prop-desc';
          else if (mName === 'getOwnPropertyDescriptors') result = 'get-own-prop-descs';
          else if (mName === 'values' || mName === 'entries') result = 'object-enum';
          else if (mName === 'assign') result = 'object-assign';
          else if (mName === 'defineProperty') result = 'define-prop';
          else if (mName === 'defineProperties') result = 'define-props';
          else if (mName === 'setPrototypeOf') result = 'set-proto';
          else if (
            mName === 'create' ||
            mName === 'fromEntries' ||
            mName === 'getOwnPropertyNames' ||
            mName === 'getOwnPropertySymbols'
          ) {
            result = 'reflective-escape';
          }
        } else if (
          (d.kind === SK.ModuleDeclaration && (mName === 'globalThis' || mName === '__global')) ||
          (d.kind === SK.InterfaceDeclaration &&
            (mName === 'Window' ||
              mName === 'Global' ||
              mName === 'WindowOrWorkerGlobalScope' ||
              mName === 'DedicatedWorkerGlobalScope' ||
              mName === 'WorkerGlobalScope')) ||
          (d.kind === SK.VariableDeclaration &&
            GLOBAL_OBJ_NAMES.has(mName ?? '') &&
            (p?.kind === SK.SourceFile || p?.kind === SK.ModuleBlock))
        ) {
          result = 'stdlib-global-obj';
        } else if (
          mName === 'eval' &&
          (p?.kind === SK.SourceFile ||
            container === 'Window' ||
            container === 'WindowOrWorkerGlobalScope' ||
            container === 'Global')
        ) {
          result = 'eval';
        } else if (
          (mName === 'setTimeout' || mName === 'setInterval') &&
          (p?.kind === SK.SourceFile ||
            p?.kind === SK.ModuleBlock ||
            container === 'Window' ||
            container === 'WindowOrWorkerGlobalScope' ||
            container === 'DedicatedWorkerGlobalScope')
        ) {
          result = 'timer';
        }
      }
    } catch {
      result = null;
    }
    stdlibHandleCache.set(hKey, result);
    return result;
  };

  const POSSIBLE_STDLIB_SYMBOL_NAMES = new Set<string>([
    'FunctionConstructor',
    'Function',
    '__call',
    '__new',
    '__type',
    '__object',
    'default',
    'prototype',
    'length',
    'name',
    'caller',
    'arguments',
    'bind',
    'call',
    'value',
    'get',
    'parse',
    'hasInstance',
    'toPrimitive',
    'ProxyConstructor',
    'Proxy',
    'revocable',
    'Reflect',
    'getOwnPropertyDescriptor',
    'ownKeys',
    'apply',
    'construct',
    'defineProperty',
    'set',
    'setPrototypeOf',
    'ObjectConstructor',
    'Object',
    'getOwnPropertyDescriptors',
    'values',
    'entries',
    'assign',
    'defineProperties',
    'create',
    'fromEntries',
    'getOwnPropertyNames',
    'getOwnPropertySymbols',
    'globalThis',
    '__global',
    'Window',
    'Global',
    'WindowOrWorkerGlobalScope',
    'DedicatedWorkerGlobalScope',
    'WorkerGlobalScope',
    'window',
    'self',
    'global',
    'eval',
    'setTimeout',
    'setInterval',
  ]);
  const KNOWN_BENIGN_BUILTIN_CONTAINERS = new Set<string>([
    'Array',
    'ReadonlyArray',
    'ConcatArray',
    'Promise',
    'PromiseLike',
    'Map',
    'ReadonlyMap',
    'WeakMap',
    'Set',
    'ReadonlySet',
    'ReadonlySetLike',
    'WeakSet',
    'RegExp',
    'Date',
    'Error',
    'TypeError',
    'RangeError',
    'SyntaxError',
    'URIError',
    'ReferenceError',
    'ArrayBuffer',
    'Uint8Array',
    'Int32Array',
    'Float32Array',
    'Float64Array',
    'DataView',
    'URL',
    'URLSearchParams',
    'Headers',
    'Request',
    'Response',
    'AbortSignal',
    'AbortController',
    'Blob',
    'File',
    'FormData',
    'HTMLElement',
    'HTMLDivElement',
    'HTMLInputElement',
    'HTMLButtonElement',
    'HTMLCanvasElement',
    'HTMLImageElement',
    'HTMLAnchorElement',
    'HTMLSpanElement',
    'SVGElement',
    'SVGSVGElement',
    'Element',
    'Node',
    'Document',
    'Event',
    'UIEvent',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
    'TouchEvent',
    'FocusEvent',
    'ClipboardEvent',
    'DragEvent',
    'WheelEvent',
    'CSSStyleDeclaration',
    'DOMRect',
    'DOMRectReadOnly',
    'CanvasRenderingContext2D',
  ]);
  const stdlibSymCache = new Map<number, StdlibSpecialKind | null>();
  const classifyStdlibSymbol = (symbol: AnyNode, checker: AnyNode): StdlibSpecialKind | null => {
    if (!symbol) return null;
    const symId = typeof symbol.id === 'number' && symbol.id > 0 ? symbol.id : 0;
    if (symId > 0) {
      const cached = stdlibSymCache.get(symId);
      if (cached !== undefined) return cached;
    }
    let target = symbol;
    if (symbol.flags & SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(symbol) ?? symbol;
      } catch {
        target = symbol;
      }
    }
    const sName = String(target.name ?? '');
    let result: StdlibSpecialKind | null = null;
    if (POSSIBLE_STDLIB_SYMBOL_NAMES.has(sName) || sName.startsWith('__@')) {
      for (const h of (target.declarations ?? []) as AnyNode[]) {
        const k = classifyStdlibHandle(h);
        if (k) {
          result = k;
          break;
        }
      }
    }
    if (symId > 0) stdlibSymCache.set(symId, result);
    return result;
  };

  const stdlibTypeCache = new Map<number, StdlibSpecialKind | null>();
  const classifyStdlibType = (
    given: AnyNode,
    isNew: boolean,
    checker: AnyNode,
    depth = 0,
  ): StdlibSpecialKind | null => {
    const t = effective(given, checker);
    if (!t || depth > 3) return null;
    const cacheKey = t.id * 2 + (isNew ? 1 : 0);
    const cached = stdlibTypeCache.get(cacheKey);
    if (cached !== undefined) return cached;
    stdlibTypeCache.set(cacheKey, null);
    let result: StdlibSpecialKind | null = null;
    try {
      if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
        for (const part of typesOf(t)) {
          const pk = classifyStdlibType(part, isNew, checker, depth + 1);
          if (pk) {
            result = pk;
            break;
          }
        }
      }
      const tSym = t.getSymbol?.();
      if (!result) result = classifyStdlibSymbol(tSym, checker);
      if (
        !result &&
        tSym &&
        (tSym.name === '__global' || tSym.name === 'globalThis') &&
        outsideOnly((tSym.declarations ?? []) as AnyNode[])
      ) {
        result = 'stdlib-global-obj';
      }
      const isKnownBenignBuiltin = Boolean(
        Boolean(t.isTupleType?.()) ||
          (tSym &&
            KNOWN_BENIGN_BUILTIN_CONTAINERS.has(String(tSym.name)) &&
            isBuiltinLibOnly((tSym.declarations ?? []) as AnyNode[])),
      );
      const isProvablyNonStdlibRepoContainer = Boolean(
        tSym &&
          ((tSym.flags ?? 0) &
            (SymbolFlags.Interface | SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral)) !==
            0 &&
          ((tSym.flags ?? 0) &
            ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral)) ===
            0 &&
          ((tSym.declarations ?? []) as AnyNode[]).length > 0 &&
          ((tSym.declarations ?? []) as AnyNode[]).every((h) =>
            nonStdlibNsContainerKeys.has(`${h.path}:${h.index}`),
          ),
      );
      if (
        !result &&
        !isKnownBenignBuiltin &&
        !isProvablyNonStdlibRepoContainer &&
        t.flags & TypeFlags.Object
      ) {
        const kinds = isNew
          ? [SignatureKind.Construct, SignatureKind.Call]
          : [SignatureKind.Call, SignatureKind.Construct];
        for (const sk of kinds) {
          for (const sig of (checker.getSignaturesOfType(t, sk) ?? []) as AnyNode[]) {
            const dk =
              classifyStdlibHandle(sig?.declaration) ??
              classifyStdlibHandle(sig?.getTarget?.()?.declaration);
            if (dk) {
              result = dk;
              break;
            }
          }
          if (result) break;
        }
        if (!result) {
          const evSym = checker.getPropertyOfType(t, 'eval');
          if (classifyStdlibSymbol(evSym, checker) === 'eval') result = 'stdlib-global-obj';
        }
        if (!result) {
          const gSym = checker.getPropertyOfType(t, 'get');
          if (classifyStdlibSymbol(gSym, checker) === 'reflect-get') result = 'stdlib-ns-reflect';
        }
        if (!result) {
          const dSym = checker.getPropertyOfType(t, 'getOwnPropertyDescriptor');
          if (classifyStdlibSymbol(dSym, checker) === 'get-own-prop-desc')
            result = 'stdlib-ns-object';
        }
        if (!result) {
          const rSym = checker.getPropertyOfType(t, 'revocable');
          if (classifyStdlibSymbol(rSym, checker) === 'stdlib-ns-proxy') result = 'stdlib-ns-proxy';
        }
      }
    } catch {
      result = null;
    }
    stdlibTypeCache.set(cacheKey, result);
    return result;
  };

  const preservesStdlibRoot = (
    given: AnyNode,
    sk: StdlibSpecialKind,
    checker: AnyNode,
    depth = 0,
  ): boolean => {
    if (!isStdlibRootKind(sk)) return false;
    const t = effective(given, checker);
    if (!t || depth > 3) return false;
    if (t.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)) return false;
    if (t.flags & TypeFlags.Union) {
      const parts = typesOf(t);
      if (parts.length === 0) return false;
      let hasRoot = false;
      for (const u of parts) {
        if (u.flags & (TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) {
          continue;
        }
        if (!preservesStdlibRoot(u, sk, checker, depth + 1)) return false;
        hasRoot = true;
      }
      return hasRoot;
    }
    if (t.flags & TypeFlags.Intersection) {
      const parts = typesOf(t);
      if (parts.length === 0) return false;
      let hasRoot = false;
      for (const u of parts) {
        if (preservesStdlibRoot(u, sk, checker, depth + 1)) {
          hasRoot = true;
        } else {
          const uSym = u.getSymbol?.();
          if (!uSym || !isBuiltinLibOnly((uSym.declarations ?? []) as AnyNode[])) return false;
        }
      }
      return hasRoot;
    }
    return classifyStdlibType(t, false, checker, depth) === sk;
  };

  const callNarrowsViaPredicate = (
    call: AnyNode,
    arg: AnyNode,
    sk: StdlibSpecialKind,
    checker: AnyNode,
  ): boolean => {
    const sig = getResolvedSig(call, checker);
    if (!sig) return false;
    const index = callArgIndex(call, arg);
    if (index < 0) return false;
    try {
      const pred = checker.getTypePredicateOfSignature?.(sig);
      if (pred && pred.parameterIndex === index) {
        if (!pred.type || !preservesStdlibRoot(pred.type, sk, checker)) return true;
      }
    } catch {
      return true;
    }
    return false;
  };

  const isUnparameterizedBuiltinInterface = (t: AnyNode, checker: AnyNode): boolean => {
    if (!t || !(t.flags & TypeFlags.Object)) return false;
    const sym = t.getSymbol?.();
    if (
      !sym ||
      (sym.flags & SymbolFlags.Interface) === 0 ||
      !isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[])
    ) {
      return false;
    }
    if ((t.aliasTypeArguments?.length ?? 0) > 0) return false;
    if (t.isTypeReference?.() && (checker.getTypeArguments?.(t)?.length ?? 0) > 0) return false;
    return true;
  };

  const NULLISH_FLAGS = TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never;
  const NON_SHAPED_DST_FLAGS =
    TypeFlags.Any |
    TypeFlags.Unknown |
    TypeFlags.NonPrimitive |
    TypeFlags.StringLike |
    TypeFlags.NumberLike |
    TypeFlags.BooleanLike |
    TypeFlags.BigIntLike |
    TypeFlags.ESSymbolLike |
    NULLISH_FLAGS;

  const stripNullishArms = (
    given: AnyNode,
    checker: AnyNode,
    out: AnyNode[],
    depth = 0,
    tpMap?: TpSubstMap | null,
  ): void => {
    const t = effectiveWithTp(given, checker, tpMap);
    if (!t || depth > 8 || (t.flags & NULLISH_FLAGS) !== 0) return;
    if (t.flags & TypeFlags.Union) {
      let parts: AnyNode[] | null = null;
      try {
        parts = typesOf(t);
      } catch {
        exState.typeErrors++;
        out.push(t);
        return;
      }
      for (const u of parts) {
        stripNullishArms(u, checker, out, depth + 1, tpMap);
      }
      return;
    }
    out.push(t);
  };

  const safeBatchSymbolTypes = (checker: AnyNode, syms: AnyNode[]): AnyNode[] => {
    if (syms.length === 0) return [];
    try {
      return checker.getTypeOfSymbol(syms) as AnyNode[];
    } catch {
      exState.typeErrors++;
      return syms.map((s) => {
        try {
          return checker.getTypeOfSymbol(s);
        } catch {
          return undefined;
        }
      });
    }
  };

  const STDLIB_ANY_CARRIER_KEYS = new Set<string>([
    'error',
    'errors',
    'suppressed',
    'reason',
    'detail',
    'details',
    'data',
    'state',
    'value',
    'response',
    'returnValue',
    'opener',
    'info',
    'lower',
    'upper',
    'options',
    'promise',
    'preloadResponse',
    'processorOptions',
    'methodDetails',
    'paymentMethodErrors',
    'externref',
    'getState',
    'json',
    'toJSON',
    'postTask',
    'getArg',
  ]);
  const BUILTIN_ANY_INDEX_INTERFACES = new Set<string>([
    'Storage',
    'HTMLFormElement',
    'IArguments',
  ]);
  const isTupleOrTupleRef = (t: AnyNode): boolean =>
    Boolean(
      t &&
        (t.flags & TypeFlags.Object) !== 0 &&
        (t.isTupleType?.() ||
          t.elementFlags !== undefined ||
          (t.isTypeReference?.() && t.getTarget?.()?.isTupleType?.())),
    );
  const isReadonlyTupleType = (t: AnyNode): boolean =>
    Boolean(t?.readonly || t?.getTarget?.()?.readonly);
  const isPureBuiltinTuple = (
    t: AnyNode,
    tSym: AnyNode | undefined,
    isBuiltinSym: boolean,
  ): boolean => Boolean(isTupleOrTupleRef(t) && (!tSym || isBuiltinSym));
  const getPropSymbolOfType = (t: AnyNode, propName: string, checker: AnyNode): AnyNode => {
    if (propName.startsWith('__@')) {
      return ((checker.getPropertiesOfType(t) ?? []) as AnyNode[]).find(
        (p) => String(p.name) === propName,
      );
    }
    return checker.getPropertyOfType(t, propName);
  };

  const EMPTY_CALLABLE_CAP_BRIDGE: SrcBridgeEntry = {
    directRootProps: new Map(),
    nestedBridgeProps: new Map(),
    setterWriteProps: new Map(),
    bridgeTypeArgs: [],
    bridgeIndexTypes: [],
    isArrayOrTuple: false,
    hasCallSigs: true,
    hasConstructSigs: false,
    predHazard: null,
    hasRepoPred: false,
    hasNonAnyBridge: false,
    hasAnyBridge: false,
    hasMutSlotCap: false,
    hasCallableCap: true,
    hasLateComputedMembers: false,
  };
  const bridgeIsCallableCapOnly = (b: SrcBridgeEntry): boolean =>
    !b.hasNonAnyBridge &&
    !b.hasAnyBridge &&
    !b.hasMutSlotCap &&
    !b.hasRepoPred &&
    !b.predHazard &&
    !b.hasLateComputedMembers &&
    b.hasCallableCap;

  let findForgedTargetHook:
    | ((given: AnyNode, checker: AnyNode, tpMap?: TpSubstMap | null) => StdlibSpecialKind | null)
    | undefined;
  const dtsReadonlyPropCache = new Map<string, boolean>();
  const propSymIsReadonlyFast = (sym: AnyNode): boolean => {
    const cFlags = (sym?.checkFlags ?? 0) as number;
    if ((cFlags & 8) !== 0) return true;
    // Mapped (`CheckFlags.Mapped = 262144`) and synthetic union/intersection (`2`, `256`) symbols
    // compute `CheckFlags.Readonly` (`8`) authoritatively; avoid underlying `-readonly` decls.
    if ((cFlags & (262144 | 2 | 256)) !== 0) return false;
    if (
      (((sym?.flags ?? 0) as number) & SymbolFlags.GetAccessor) !== 0 &&
      (((sym?.flags ?? 0) as number) & SymbolFlags.SetAccessor) === 0
    ) {
      return true;
    }
    const decls = (sym?.declarations ?? []) as AnyNode[];
    if (decls.length === 0) return false;
    for (const h of decls) {
      const hPath = String(h.path);
      const hKey = `${hPath}:${h.index}`;
      if (readonlyPropDeclKeys.has(hKey)) continue;
      if (DECLARATION_FILE.test(hPath)) {
        let isRo = dtsReadonlyPropCache.get(hKey);
        if (isRo === undefined) {
          isRo = Boolean(hasModifier(h.resolve?.(), SK.ReadonlyKeyword));
          dtsReadonlyPropCache.set(hKey, isRo);
        }
        if (isRo) continue;
      }
      return false;
    }
    return true;
  };

  let evalSigUserPred: (
    sig: AnyNode,
    checker: AnyNode,
  ) => { hazard: StdlibSpecialKind | null; hasRepoPred: boolean } = () => ({
    hazard: null,
    hasRepoPred: false,
  });

  const typeHasCallOrConstruct = (t: AnyNode, checker: AnyNode): boolean => {
    try {
      const aSym = t.getSymbol?.();
      if (aSym) {
        const symDecls = (aSym.declarations ?? []) as AnyNode[];
        const sFlags = aSym.flags as number;
        if (
          symDecls.length > 0 &&
          (sFlags & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
          (sFlags & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0 &&
          symDecls.every(
            (h) =>
              nonCallContainerKeys.has(`${h.path}:${h.index}`) &&
              nonCtorContainerKeys.has(`${h.path}:${h.index}`),
          )
        ) {
          return false;
        }
      }
      return (
        (checker.getSignaturesOfType(t, SignatureKind.Call) ?? []).length > 0 ||
        (checker.getSignaturesOfType(t, SignatureKind.Construct) ?? []).length > 0
      );
    } catch {
      return false;
    }
  };
  const isFunctionObjectType = (t: AnyNode): boolean => {
    if (!t || (t.flags & TypeFlags.Object) === 0) return false;
    const sym = t.getSymbol?.();
    if (!sym) return false;
    const sn = String(sym.name ?? '');
    return (
      (sn === 'Function' || sn === 'CallableFunction' || sn === 'NewableFunction') &&
      isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[])
    );
  };

  const COVARIANT_BUILTIN_TYPE_CONTAINERS = new Set<string>([
    'Array',
    'ReadonlyArray',
    'ConcatArray',
    'ArrayLike',
    'Set',
    'ReadonlySet',
    'ReadonlySetLike',
    'WeakSet',
    'Map',
    'ReadonlyMap',
    'WeakMap',
    'Promise',
    'PromiseLike',
    'Iterable',
    'IterableIterator',
    'Iterator',
    'Generator',
    'IteratorObject',
    'ArrayIterator',
    'SetIterator',
    'MapIterator',
    'StringIterator',
    'RegExpStringIterator',
    'AsyncIterable',
    'AsyncIterableIterator',
    'AsyncIterator',
    'AsyncGenerator',
    'AsyncIteratorObject',
    'IteratorYieldResult',
    'IteratorReturnResult',
    'PromiseFulfilledResult',
    'WeakRef',
  ]);
  const builtinContainerGroup = (symName: string): string | null => {
    if (
      symName === 'Array' ||
      symName === 'ReadonlyArray' ||
      symName === 'ConcatArray' ||
      symName === 'ArrayLike'
    ) {
      return 'array';
    }
    if (symName === 'Set' || symName === 'ReadonlySet' || symName === 'ReadonlySetLike')
      return 'set';
    if (symName === 'WeakSet') return 'weakset';
    if (symName === 'Map' || symName === 'ReadonlyMap') return 'map';
    if (symName === 'WeakMap') return 'weakmap';
    if (symName === 'Promise' || symName === 'PromiseLike') return 'promise';
    if (
      symName === 'Iterable' ||
      symName === 'IterableIterator' ||
      symName === 'Iterator' ||
      symName === 'Generator' ||
      symName === 'IteratorObject' ||
      symName === 'ArrayIterator' ||
      symName === 'SetIterator' ||
      symName === 'MapIterator' ||
      symName === 'StringIterator' ||
      symName === 'RegExpStringIterator'
    ) {
      return 'iter';
    }
    if (
      symName === 'AsyncIterable' ||
      symName === 'AsyncIterableIterator' ||
      symName === 'AsyncIterator' ||
      symName === 'AsyncGenerator' ||
      symName === 'AsyncIteratorObject'
    ) {
      return 'aiter';
    }
    if (
      symName === 'IteratorYieldResult' ||
      symName === 'IteratorReturnResult' ||
      symName === 'PromiseFulfilledResult' ||
      symName === 'WeakRef'
    ) {
      return 'result';
    }
    return null;
  };
  const isMutableBuiltinSink = (symName: string): boolean =>
    symName === 'Array' ||
    symName === 'Set' ||
    symName === 'WeakSet' ||
    symName === 'Map' ||
    symName === 'WeakMap' ||
    symName === 'IteratorYieldResult' ||
    symName === 'IteratorReturnResult' ||
    symName === 'PromiseFulfilledResult';
  const builtinContainerArgVariance = (
    symName: string,
    group: string | null,
    argIdx: number,
  ): 'cov' | 'contra' | 'inv' => {
    if (group === 'iter' || group === 'aiter') {
      if (argIdx === 2) return 'contra';
      return 'inv';
    }
    if (group === 'set' || group === 'weakset') return 'inv';
    if (group === 'map' || group === 'weakmap') {
      if (argIdx === 0) return 'inv';
      return symName === 'Map' || symName === 'WeakMap' ? 'inv' : 'cov';
    }
    if (group === 'array') {
      return symName === 'Array' || symName === 'ReadonlyArray' ? 'inv' : 'cov';
    }
    if (group === 'result') {
      return symName === 'WeakRef' ? 'cov' : 'inv';
    }
    return 'cov';
  };

  const BUILTIN_UNIVERSAL_SKIP_PROPS = new Set<string>([
    'toString',
    'toLocaleString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'constructor',
  ]);
  const BUILTIN_FUNCTION_SKIP_PROPS = new Set<string>([
    'apply',
    'bind',
    'call',
    'arguments',
    'caller',
    'prototype',
  ]);
  const MAX_UNION_TRAVERSAL_DEPTH = 16;
  const MAX_UNION_PART_ITEMS = 256;
  const MAX_UNION_SIGS = 32;
  const MAX_UNION_PARAMS = 32;
  const MAX_UNION_MEMBERS = 256;
  const MAX_UNION_LEAVES = 512;
  const sigIsBuiltinDecl = (sig: AnyNode): boolean => {
    const declH = sig?.declaration ?? sig?.getTarget?.()?.declaration;
    return Boolean(declH && !String(declH.path).startsWith(`${VROOT}/`));
  };
  const sigLocalTpIds = (sig: AnyNode, onlyBuiltinDecl: boolean): number[] => {
    const tps = sig?.typeParameters as number[] | undefined;
    if (!tps || tps.length === 0) return [];
    if (onlyBuiltinDecl && !sigIsBuiltinDecl(sig)) return [];
    return tps;
  };
  const sigLocalUnconstrainedTpIds = (sig: AnyNode, checker: AnyNode): number[] => {
    const tps =
      (sig?.typeParameters?.length ?? 0) > 0
        ? ((sig.getTypeParameters?.() ?? []) as AnyNode[])
        : [];
    if (tps.length === 0) return [];
    const out: number[] = [];
    for (const tp of tps) {
      if (!tp || typeof tp.id !== 'number') continue;
      const c = effective(tp, checker);
      if (!c) out.push(tp.id);
    }
    return out;
  };
  const mergeSigIgnoredTpIds = (
    base: ReadonlySet<number> | undefined,
    extra: readonly number[],
  ): ReadonlySet<number> | undefined => {
    if (extra.length === 0) return base;
    const next = new Set<number>(base ?? []);
    for (const id of extra) next.add(id);
    return next;
  };
  const buildSigEqTpPairs = (
    aSig: AnyNode,
    bSig: AnyNode,
    checker: AnyNode,
    outerPairs?: TpPairMap | null,
  ): TpPairMap | null => {
    const aLen = aSig?.typeParameters?.length ?? 0;
    const bLen = bSig?.typeParameters?.length ?? 0;
    if (aLen === 0 || aLen !== bLen) return outerPairs ?? null;
    const aTps = (aSig.getTypeParameters?.() ?? []) as AnyNode[];
    const bTps = (bSig.getTypeParameters?.() ?? []) as AnyNode[];
    if (aTps.length !== aLen || bTps.length !== bLen) return outerPairs ?? null;
    const added: [number, number][] = [];
    for (let i = 0; i < aLen; i++) {
      const at = aTps[i];
      const bt = bTps[i];
      if (!at || !bt || typeof at.id !== 'number' || typeof bt.id !== 'number') continue;
      const ac = effective(at, checker);
      const bc = effective(bt, checker);
      const compat = (!ac && !bc) || (Boolean(ac) && Boolean(bc) && (ac === bc || ac.id === bc.id));
      if (compat) added.push([at.id, bt.id]);
    }
    if (added.length === 0) return outerPairs ?? null;
    const merged = new Map<number, Set<number>>();
    if (outerPairs) {
      for (const [k, s] of outerPairs) merged.set(k, new Set<number>(s));
    }
    const addEdge = (u: number, v: number): void => {
      let s = merged.get(u);
      if (!s) {
        s = new Set<number>();
        merged.set(u, s);
      }
      s.add(v);
    };
    for (const [aId, bId] of added) {
      addEdge(aId, bId);
      addEdge(bId, aId);
    }
    return merged;
  };
  const sigExpandedShapeCache = new WeakMap<
    object,
    Map<
      number,
      {
        positional: AnyNode[];
        tail?: AnyNode;
        tailIsDeferred?: boolean;
        flatTypes: AnyNode[];
        restContainer?: AnyNode;
        overflow: boolean;
      }
    >
  >();
  const getSigExpandedShape = (sig: AnyNode | undefined, checker: AnyNode) => {
    if (!sig) return { positional: [] as AnyNode[], flatTypes: [] as AnyNode[], overflow: false };
    let checkerMap = sigExpandedShapeCache.get(checker);
    const sigId = typeof sig.id === 'number' ? sig.id : -1;
    if (sigId >= 0 && checkerMap) {
      const hit = checkerMap.get(sigId);
      if (hit !== undefined) return hit;
    }
    const pLen = sig.parameters?.length ?? 0;
    if (pLen > MAX_UNION_PARAMS) {
      const ovRes = { positional: [] as AnyNode[], flatTypes: [] as AnyNode[], overflow: true };
      if (sigId >= 0) {
        if (!checkerMap) {
          checkerMap = new Map();
          sigExpandedShapeCache.set(checker, checkerMap);
        }
        if (checkerMap.size < 32_000) checkerMap.set(sigId, ovRes);
      }
      return ovRes;
    }
    if (!sig.hasRestParameter || pLen === 0) {
      const positional: AnyNode[] = [];
      for (let pi = 0; pi < pLen; pi++) {
        const pt = checker.getParameterType?.(sig, pi);
        if (pt) positional.push(pt);
      }
      const res = { positional, flatTypes: positional, overflow: false };
      if (sigId >= 0) {
        if (!checkerMap) {
          checkerMap = new Map();
          sigExpandedShapeCache.set(checker, checkerMap);
        }
        if (checkerMap.size < 32_000) checkerMap.set(sigId, res);
      }
      return res;
    }
    const positional: AnyNode[] = [];
    const flatTypes: AnyNode[] = [];
    const pushFlatUnique = (t: AnyNode | undefined): boolean => {
      if (!t) return true;
      if (!flatTypes.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))) {
        if (flatTypes.length >= MAX_UNION_PARAMS) return false;
        flatTypes.push(t);
      }
      return true;
    };
    let overflow = false;
    for (let pi = 0; pi < pLen - 1; pi++) {
      const pt = checker.getParameterType?.(sig, pi);
      if (pt) {
        positional.push(pt);
        if (!pushFlatUnique(pt)) overflow = true;
      }
    }
    const paramSyms = (sig.getParameters?.() ?? []) as AnyNode[];
    const restSym = paramSyms[pLen - 1];
    const restContainer = restSym
      ? checker.getTypeOfSymbol(restSym)
      : checker.getParameterType?.(sig, pLen - 1);
    let tail: AnyNode | undefined;
    let tailIsDeferred = false;
    const expandFlatRest = (rt: AnyNode | undefined, depth: number, visited: Set<number>): void => {
      if (!rt || overflow) return;
      if (depth > 8) {
        overflow = true;
        return;
      }
      const rid = typeof rt.id === 'number' ? rt.id : -1;
      if (rid >= 0) {
        if (visited.has(rid)) return;
        visited.add(rid);
      }
      if ((rt.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const parts = typesOf(rt);
        if (parts.length > MAX_UNION_PART_ITEMS) {
          overflow = true;
          return;
        }
        for (const part of parts) expandFlatRest(part, depth + 1, visited);
        return;
      }
      if (isTupleOrTupleRef(rt)) {
        const tArgs = (checker.getTypeArguments?.(rt) ?? []) as AnyNode[];
        if (positional.length + tArgs.length > MAX_UNION_PARAMS) {
          overflow = true;
          return;
        }
        const efArr = (rt.elementFlags ?? rt.getTarget?.()?.elementFlags ?? []) as number[];
        for (let ei = 0; ei < tArgs.length; ei++) {
          const ef = efArr[ei] ?? ElementFlags.Required;
          if ((ef & ElementFlags.Variadic) !== 0) {
            expandFlatRest(tArgs[ei], depth + 1, visited);
          } else if (!pushFlatUnique(tArgs[ei])) {
            overflow = true;
            return;
          }
        }
        return;
      }
      if (
        (rt.flags & TypeFlags.Object) !== 0 &&
        (rt.isTypeReference?.() || checker.isArrayType?.(rt))
      ) {
        const rSym = rt.getSymbol?.();
        const rName = String(rSym?.name ?? '');
        const isArrBuiltin = Boolean(
          checker.isArrayType?.(rt) ||
            (rSym &&
              isBuiltinLibOnly((rSym.declarations ?? []) as AnyNode[]) &&
              (rName === 'Array' || rName === 'ReadonlyArray' || rName === 'ConcatArray')),
        );
        if (isArrBuiltin) {
          const tArgs = (checker.getTypeArguments?.(rt) ?? []) as AnyNode[];
          if (tArgs[0]) {
            if (!pushFlatUnique(tArgs[0])) overflow = true;
            return;
          }
        }
      }
      if (!pushFlatUnique(rt)) overflow = true;
    };
    const expandPosSlots = (
      rt: AnyNode | undefined,
      depth: number,
      visited: Set<number>,
      slotOffset = pLen - 1,
    ): { slots: AnyNode[]; tail?: AnyNode; tailIsDeferred?: boolean; closed: boolean } => {
      if (!rt) return { slots: [], closed: true };
      if (depth > 8) {
        overflow = true;
        return { slots: [], closed: false };
      }
      const rid = typeof rt.id === 'number' ? rt.id : -1;
      if (rid >= 0) {
        if (visited.has(rid)) return { slots: [], closed: false };
        visited.add(rid);
      }
      if (isTupleOrTupleRef(rt)) {
        const tArgs = (checker.getTypeArguments?.(rt) ?? []) as AnyNode[];
        if (tArgs.length > MAX_UNION_PARAMS) {
          overflow = true;
          return { slots: [], closed: false };
        }
        const efArr = (rt.elementFlags ?? rt.getTarget?.()?.elementFlags ?? []) as number[];
        const slots: AnyNode[] = [];
        let localTail: AnyNode | undefined;
        let localDeferred = false;
        for (let ei = 0; ei < tArgs.length; ei++) {
          const ef = efArr[ei] ?? ElementFlags.Required;
          if ((ef & ElementFlags.Rest) !== 0) {
            localTail =
              ei < tArgs.length - 1
                ? (checker.getParameterType?.(sig, slotOffset + slots.length) ?? tArgs[ei])
                : tArgs[ei];
            break;
          }
          if ((ef & ElementFlags.Variadic) !== 0) {
            const sub = expandPosSlots(tArgs[ei], depth + 1, visited, slotOffset + slots.length);
            for (const s of sub.slots) {
              if (slots.length >= MAX_UNION_PARAMS) {
                overflow = true;
                break;
              }
              slots.push(s);
            }
            if (sub.tail !== undefined) {
              localTail = sub.tail;
              localDeferred = Boolean(sub.tailIsDeferred);
              break;
            }
            if (!sub.closed) {
              localTail = tArgs[ei];
              localDeferred = true;
              break;
            }
            continue;
          }
          if (slots.length >= MAX_UNION_PARAMS) {
            overflow = true;
            break;
          }
          slots.push(tArgs[ei]!);
        }
        return {
          slots,
          tail: localTail,
          tailIsDeferred: localDeferred,
          closed: localTail === undefined,
        };
      }
      if (
        (rt.flags & TypeFlags.Object) !== 0 &&
        (rt.isTypeReference?.() || checker.isArrayType?.(rt))
      ) {
        const rSym = rt.getSymbol?.();
        const rName = String(rSym?.name ?? '');
        const isArrBuiltin = Boolean(
          checker.isArrayType?.(rt) ||
            (rSym &&
              isBuiltinLibOnly((rSym.declarations ?? []) as AnyNode[]) &&
              (rName === 'Array' || rName === 'ReadonlyArray' || rName === 'ConcatArray')),
        );
        if (isArrBuiltin) {
          const tArgs = (checker.getTypeArguments?.(rt) ?? []) as AnyNode[];
          return { slots: [], tail: tArgs[0], tailIsDeferred: false, closed: false };
        }
      }
      if ((rt.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const parts = typesOf(rt);
        if (parts.length > MAX_UNION_PART_ITEMS) {
          overflow = true;
          return { slots: [], closed: false };
        }
        if (parts.length === 0) return { slots: [], closed: true };
        let maxFixed = 0;
        let allClosed = true;
        let anyTail: AnyNode | undefined;
        let anyDeferred = false;
        const subSlots: AnyNode[][] = [];
        for (const part of parts) {
          const sub = expandPosSlots(part, depth + 1, new Set(visited), slotOffset);
          subSlots.push(sub.slots);
          if (sub.slots.length > maxFixed) maxFixed = sub.slots.length;
          if (!sub.closed) {
            allClosed = false;
            anyTail = sub.tail;
            anyDeferred = Boolean(sub.tailIsDeferred);
          }
        }
        const slots: AnyNode[] = [];
        const count = Math.min(
          maxFixed,
          MAX_UNION_PARAMS - (slotOffset - (pLen - 1)) - positional.length,
        );
        for (let k = 0; k < count; k++) {
          const pt =
            checker.getParameterType?.(sig, slotOffset + k) ??
            subSlots.find((arr) => Boolean(arr[k]))?.[k];
          if (pt) slots.push(pt);
        }
        return {
          slots,
          tail: allClosed ? undefined : (anyTail ?? rt),
          tailIsDeferred: !allClosed && (anyDeferred || anyTail === undefined),
          closed: allClosed,
        };
      }
      return { slots: [], tail: rt, tailIsDeferred: true, closed: false };
    };
    if (restContainer) {
      expandFlatRest(restContainer, 0, new Set<number>());
      const restInfo = expandPosSlots(restContainer, 0, new Set<number>());
      for (const s of restInfo.slots) {
        if (positional.length >= MAX_UNION_PARAMS) {
          overflow = true;
          break;
        }
        positional.push(s);
      }
      tail = restInfo.tail;
      tailIsDeferred = Boolean(restInfo.tailIsDeferred);
    }
    const res = { positional, tail, tailIsDeferred, flatTypes, restContainer, overflow };
    if (sigId >= 0) {
      if (!checkerMap) {
        checkerMap = new Map();
        sigExpandedShapeCache.set(checker, checkerMap);
      }
      if (checkerMap.size < 32_000) checkerMap.set(sigId, res);
    }
    return res;
  };
  const getExpandedSignatureParamTypes = (
    sig: AnyNode | undefined,
    checker: AnyNode,
  ): { types: AnyNode[]; overflow: boolean } => {
    const shape = getSigExpandedShape(sig, checker);
    return { types: shape.flatTypes, overflow: shape.overflow };
  };
  const slotParamAtOrTail = (
    sig: AnyNode | undefined,
    shape: ReturnType<typeof getSigExpandedShape>,
    pi: number,
    checker: AnyNode,
  ): AnyNode | undefined => {
    if (pi < shape.positional.length) return shape.positional[pi];
    if (shape.tail !== undefined) {
      return shape.tailIsDeferred
        ? (checker.getParameterType?.(sig, pi) ?? shape.tail)
        : shape.tail;
    }
    return undefined;
  };
  const getExpandedSignaturePairParams = (
    aSig: AnyNode | undefined,
    bSig: AnyNode | undefined,
    checker: AnyNode,
  ): {
    pairs: [AnyNode, AnyNode][];
    aRestContainer?: AnyNode;
    bRestContainer?: AnyNode;
    overflow: boolean;
  } => {
    const aShape = getSigExpandedShape(aSig, checker);
    const bShape = getSigExpandedShape(bSig, checker);
    if (aShape.overflow || bShape.overflow) {
      return {
        pairs: [],
        aRestContainer: aShape.restContainer,
        bRestContainer: bShape.restContainer,
        overflow: true,
      };
    }
    const pairs: [AnyNode, AnyNode][] = [];
    const maxPos = Math.max(aShape.positional.length, bShape.positional.length);
    if (maxPos > MAX_UNION_PARAMS) {
      return {
        pairs: [],
        aRestContainer: aShape.restContainer,
        bRestContainer: bShape.restContainer,
        overflow: true,
      };
    }
    for (let pi = 0; pi < maxPos; pi++) {
      const aType = slotParamAtOrTail(aSig, aShape, pi, checker);
      const bType = slotParamAtOrTail(bSig, bShape, pi, checker);
      if (!aType || !bType) break;
      pairs.push([aType, bType]);
    }
    if (aShape.tail !== undefined && bShape.tail !== undefined) {
      pairs.push([aShape.tail, bShape.tail]);
    }
    return {
      pairs,
      aRestContainer: aShape.restContainer,
      bRestContainer: bShape.restContainer,
      overflow: false,
    };
  };
  const ownerTpMapCache = new WeakMap<object, Map<number, TpSubstMap | null>>();
  const tpMapConflictCache = new WeakMap<object, Map<number, Set<number>>>();
  const setWriteEntriesCache = new WeakMap<object, Map<string, SetWriteEntry[]>>();
  const collectOwnerTpMap = (
    ownerType: AnyNode | undefined,
    checker: AnyNode,
  ): TpSubstMap | null => {
    if (!ownerType || (ownerType.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0)
      return null;
    let cacheForChecker = ownerTpMapCache.get(checker);
    const oid = typeof ownerType.id === 'number' ? ownerType.id : -1;
    if (cacheForChecker && oid >= 0) {
      const hit = cacheForChecker.get(oid);
      if (hit !== undefined) return hit;
    }
    if (
      !ownerType.isTypeReference?.() &&
      (ownerType.aliasTypeArguments?.length ?? 0) === 0 &&
      (ownerType.flags & TypeFlags.Intersection) === 0 &&
      !(ownerType.isClassOrInterface?.() && checker.getBaseTypes)
    ) {
      return null;
    }
    if (!cacheForChecker) {
      cacheForChecker = new Map<number, TpSubstMap | null>();
      ownerTpMapCache.set(checker, cacheForChecker);
    }
    const tpMap = new Map<number, AnyNode>();
    const seen = new Set<number>();
    const queue: AnyNode[] = [ownerType];
    try {
      while (queue.length > 0 && seen.size < 128) {
        const cur = queue.shift();
        if (!cur) continue;
        const cid = typeof cur.id === 'number' ? cur.id : -1;
        if (cid >= 0) {
          if (seen.has(cid)) continue;
          seen.add(cid);
          if (cid !== oid) {
            const subHit = cacheForChecker.get(cid);
            if (subHit) {
              for (const [k, v] of subHit) {
                if (!tpMap.has(k)) tpMap.set(k, v);
              }
            }
          }
        }
        if ((cur.flags & TypeFlags.Intersection) !== 0) {
          for (const part of typesOf(cur)) queue.push(part);
        }
        if (cur.isClassOrInterface?.() && checker.getBaseTypes) {
          for (const b of (checker.getBaseTypes(cur) ?? []) as AnyNode[]) queue.push(b);
        }
        if (cur.isTypeReference?.()) {
          const tgt = cur.getTarget?.();
          const tps = (tgt?.getTypeParameters?.() ?? []) as AnyNode[];
          const tArgs =
            tps.length > 0 ? ((checker.getTypeArguments?.(cur) ?? []) as AnyNode[]) : [];
          for (let i = 0; i < Math.min(tps.length, tArgs.length); i++) {
            const tp = tps[i];
            const ta = tArgs[i];
            if (tp && ta && typeof tp.id === 'number' && tp.id !== ta.id && !tpMap.has(tp.id)) {
              tpMap.set(tp.id, ta);
            }
          }
          if (tgt && tgt !== cur && tgt.isClassOrInterface?.() && checker.getBaseTypes) {
            for (const b of (checker.getBaseTypes(tgt) ?? []) as AnyNode[]) queue.push(b);
          }
        }
        if ((cur.aliasTypeArguments?.length ?? 0) > 0) {
          const aArgs = (cur.getAliasTypeArguments?.() ?? []) as AnyNode[];
          const aSym = cur.getAliasSymbol?.();
          const aDecls = (aSym?.declarations ?? []) as AnyNode[];
          for (const ad of aDecls) {
            const dn = ad.resolve?.();
            const aTps = (dn?.typeParameters ?? []) as AnyNode[];
            for (let i = 0; i < Math.min(aTps.length, aArgs.length); i++) {
              const tpT = checker.getTypeAtLocation(aTps[i]!);
              if (
                tpT &&
                (tpT.flags & TypeFlags.TypeParameter) !== 0 &&
                typeof tpT.id === 'number' &&
                tpT.id !== aArgs[i]?.id &&
                !tpMap.has(tpT.id)
              ) {
                tpMap.set(tpT.id, aArgs[i]!);
              }
            }
          }
          for (const aa of aArgs) queue.push(aa);
        }
      }
    } catch {
      // Keep exState.partial owner type-parameter map collected so far.
    }
    const res: TpSubstMap | null = tpMap.size > 0 ? tpMap : null;
    if (oid >= 0 && cacheForChecker.size < 32_000) cacheForChecker.set(oid, res);
    return res;
  };
  const getSetAccessorWriteEntries = (
    ownerType: AnyNode | undefined,
    propSym: AnyNode | undefined,
    checker: AnyNode,
  ): SetWriteEntry[] => {
    if (!propSym || (((propSym.flags ?? 0) as number) & SymbolFlags.SetAccessor) === 0) return [];
    let cacheForChecker = setWriteEntriesCache.get(checker);
    if (!cacheForChecker) {
      cacheForChecker = new Map<string, SetWriteEntry[]>();
      setWriteEntriesCache.set(checker, cacheForChecker);
    }
    const oid = typeof ownerType?.id === 'number' ? ownerType.id : -1;
    const pid = typeof propSym.id === 'number' ? propSym.id : -1;
    const cacheKey = oid >= 0 && pid >= 0 ? `${oid}:${pid}` : '';
    if (cacheKey) {
      const hit = cacheForChecker.get(cacheKey);
      if (hit !== undefined) return hit;
    }
    const res: SetWriteEntry[] = [];
    try {
      const tpMap = collectOwnerTpMap(ownerType, checker);
      if ((((propSym.flags ?? 0) as number) & SymbolFlags.GetAccessor) === 0) {
        const wt = checker.getTypeOfSymbol(propSym);
        if (wt) res.push({ writeType: resolveTp(wt, tpMap) ?? wt, tpMap });
      } else {
        for (const h of (propSym.declarations ?? []) as AnyNode[]) {
          if (h.kind !== SK.SetAccessor) continue;
          const dn = h.resolve?.();
          if (!dn) continue;
          const setSig = checker.getSignatureFromDeclaration?.(dn);
          let paramT =
            setSig && ((setSig.parameters?.length ?? 0) > 0 || setSig.hasRestParameter)
              ? checker.getParameterType?.(setSig, 0)
              : undefined;
          if (!paramT && dn.parameters?.[0]) {
            paramT = checker.getTypeAtLocation(dn.parameters[0]);
          }
          if (paramT) {
            const effParam = resolveTp(paramT, tpMap) ?? paramT;
            const entryTp = tpMap;
            if (
              !res.some(
                (x) =>
                  (x.writeType === effParam ||
                    (typeof x.writeType.id === 'number' && x.writeType.id === effParam.id)) &&
                  x.tpMap === entryTp,
              )
            ) {
              res.push({ writeType: effParam, tpMap: entryTp });
            }
          }
        }
      }
    } catch {
      // Ignore optional setter write-type inspection failure.
    }
    if (cacheKey && cacheForChecker.size < 32_000) cacheForChecker.set(cacheKey, res);
    return res;
  };
  const collectUnmappedFreeTps = (
    given: AnyNode | undefined,
    tpMap: TpSubstMap | null | undefined,
    checker: AnyNode,
    boundTpIds?: ReadonlySet<number>,
  ): { ids: Set<number>; overflow: boolean } => {
    const ids = new Set<number>();
    let overflow = false;
    let steps = 0;
    const baseVisited = new Set<number>();
    const mapVisited = new WeakMap<object, Set<number>>();
    const markVisited = (tid: number, curTpMap: TpSubstMap | null | undefined): boolean => {
      if (tid < 0) return false;
      if (!curTpMap || curTpMap.size === 0) {
        if (baseVisited.has(tid)) return true;
        baseVisited.add(tid);
        return false;
      }
      let s = mapVisited.get(curTpMap);
      if (!s) {
        s = new Set<number>();
        mapVisited.set(curTpMap, s);
      }
      if (s.has(tid)) return true;
      s.add(tid);
      return false;
    };
    const walk = (
      node: AnyNode | undefined,
      curTpMap: TpSubstMap | null | undefined,
      depth: number,
      boundIds?: ReadonlySet<number>,
    ): void => {
      if (!node || overflow) return;
      const t = resolveTp(node, curTpMap) ?? node;
      if (depth > 16 || ++steps > 2048) {
        overflow = true;
        return;
      }
      if ((t.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
        if ((t.flags & TypeFlags.TypeParameter) !== 0) {
          if (typeof t.id === 'number' && boundIds?.has(t.id)) return;
          const mapped = Boolean(curTpMap && typeof t.id === 'number' && curTpMap.has(t.id));
          if (!mapped) {
            const effC = effectiveWithTp(t, checker, curTpMap);
            if (!effC || !isPurelyPrimitiveOrNullishType(effC, checker, 0, curTpMap)) {
              if (typeof t.id === 'number') ids.add(t.id);
              else overflow = true;
            }
          }
          return;
        }
        const tid = typeof t.id === 'number' ? t.id : -1;
        if (markVisited(tid, curTpMap)) return;
        if ((t.aliasTypeArguments?.length ?? 0) > 0) {
          const aSym = t.getAliasSymbol?.();
          if (aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[])) {
            for (const aa of (t.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
              walk(aa, curTpMap, depth + 1, boundIds);
            }
            return;
          }
        }
        if (t.isIndexedAccessType?.() || (t.flags & TypeFlags.IndexedAccess) !== 0) {
          walk(t.getObjectType?.(), curTpMap, depth + 1, boundIds);
          walk(t.getIndexType?.(), curTpMap, depth + 1, boundIds);
        } else if (t.isConditionalType?.() || (t.flags & TypeFlags.Conditional) !== 0) {
          walk(t.getCheckType?.(), curTpMap, depth + 1, boundIds);
          walk(t.getExtendsType?.(), curTpMap, depth + 1, boundIds);
          walk(t.getTrueType?.(), curTpMap, depth + 1, boundIds);
          walk(t.getFalseType?.(), curTpMap, depth + 1, boundIds);
          for (const aa of (t.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
            walk(aa, curTpMap, depth + 1, boundIds);
          }
        } else if (t.isSubstitutionType?.() || (t.flags & TypeFlags.Substitution) !== 0) {
          walk(t.getBaseType?.(), curTpMap, depth + 1, boundIds);
          walk(t.getConstraint?.(), curTpMap, depth + 1, boundIds);
        } else if (
          t.isIndexType?.() ||
          t.isStringMappingType?.() ||
          (t.flags & (TypeFlags.Index | TypeFlags.StringMapping)) !== 0
        ) {
          walk(t.getTarget?.(), curTpMap, depth + 1, boundIds);
        } else if (t.isTemplateLiteralType?.() || (t.flags & TypeFlags.TemplateLiteral) !== 0) {
          for (const part of typesOf(t)) walk(part, curTpMap, depth + 1, boundIds);
        } else {
          const effD = effectiveWithTp(t, checker, curTpMap);
          if (effD && effD !== t) walk(effD, curTpMap, depth + 1, boundIds);
          else overflow = true;
        }
        return;
      }
      if (
        (t.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0 ||
        (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0
      ) {
        return;
      }
      const tid = typeof t.id === 'number' ? t.id : -1;
      if (markVisited(tid, curTpMap)) return;
      if ((t.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const parts = typesOf(t);
        if (parts.length > 256) {
          overflow = true;
          return;
        }
        for (const part of parts) walk(part, curTpMap, depth + 1, boundIds);
        return;
      }
      if ((t.flags & TypeFlags.Object) === 0) return;
      try {
        if (t.isTypeReference?.() || isTupleOrTupleRef(t)) {
          const tArgs = (checker.getTypeArguments?.(t) ?? []) as AnyNode[];
          if (tArgs.length > 256) {
            overflow = true;
            return;
          }
          for (const ta of tArgs) walk(ta, curTpMap, depth + 1, boundIds);
        }
        if ((t.aliasTypeArguments?.length ?? 0) > 0) {
          const aArgs = (t.getAliasTypeArguments?.() ?? []) as AnyNode[];
          if (aArgs.length > 256) {
            overflow = true;
            return;
          }
          for (const aa of aArgs) walk(aa, curTpMap, depth + 1, boundIds);
        }
        const tSym = t.getSymbol?.();
        const isBuiltinT = Boolean(
          tSym &&
            isBuiltinLibOnly((tSym.declarations ?? []) as AnyNode[]) &&
            ((tSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const isParamBuiltinT = isBuiltinT && !isUnparameterizedBuiltinInterface(t, checker);
        if (isBuiltinT && !isParamBuiltinT) return;
        if (!isBuiltinT && t.isClassOrInterface?.() && checker.getBaseTypes) {
          for (const b of (checker.getBaseTypes(t) ?? []) as AnyNode[])
            walk(b, curTpMap, depth + 1, boundIds);
        }
        const builtinGroup =
          isBuiltinT && tSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(tSym.name))
            ? builtinContainerGroup(String(tSym.name))
            : null;
        if ((isParamBuiltinT && builtinGroup !== null) || isPureBuiltinTuple(t, tSym, isBuiltinT))
          return;
        if (typeHasCallOrConstruct(t, checker)) {
          for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
            const sigs = (checker.getSignaturesOfType(t, sigKind) ?? []) as AnyNode[];
            if (sigs.length > 32) {
              overflow = true;
              return;
            }
            for (const sig of sigs) {
              const sTps =
                (sig.typeParameters?.length ?? 0) > 0 ? (sig.typeParameters as number[]) : [];
              const nextBound = sTps.length > 0 ? mergeSigIgnoredTpIds(boundIds, sTps) : boundIds;
              walk(checker.getReturnTypeOfSignature(sig), curTpMap, depth + 1, nextBound);
              const th = sig.getThisParameter?.();
              if (th) walk(checker.getTypeOfSymbol(th), curTpMap, depth + 1, nextBound);
              const expParams = getExpandedSignatureParamTypes(sig, checker);
              if (expParams.overflow) {
                overflow = true;
                return;
              }
              for (const pt of expParams.types) walk(pt, curTpMap, depth + 1, nextBound);
            }
          }
        }
        for (const idxInfo of (checker.getIndexInfosOfType?.(t) ?? []) as AnyNode[]) {
          walk(idxInfo?.valueType ?? idxInfo?.type, curTpMap, depth + 1, boundIds);
        }
        const props = (checker.getPropertiesOfType(t) ?? []) as AnyNode[];
        if (props.length > 512 && !isBuiltinT) {
          overflow = true;
          return;
        }
        const candSyms = props
          .filter((ps) => !isBuiltinLibOnly((ps.declarations ?? []) as AnyNode[]))
          .slice(0, 512);
        if (candSyms.length > 0) {
          const pTypes = safeBatchSymbolTypes(checker, candSyms);
          for (let pi = 0; pi < candSyms.length; pi++) {
            const pSym = candSyms[pi]!;
            walk(pTypes[pi], curTpMap, depth + 1, boundIds);
            if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0) {
              for (const we of getSetAccessorWriteEntries(t, pSym, checker)) {
                walk(we.writeType, mergeTpMaps(curTpMap, we.tpMap), depth + 1, boundIds);
              }
            }
          }
        }
      } catch {
        overflow = true;
      }
    };
    walk(given, tpMap, 0, boundTpIds);
    return { ids, overflow };
  };
  const hasMismatchedUnmappedFreeTp = (
    sWt: AnyNode | undefined,
    sTp: TpSubstMap | null | undefined,
    dWt: AnyNode | undefined,
    dTp: TpSubstMap | null | undefined,
    eqPairs: TpPairMap | null | undefined,
    checker: AnyNode,
    sIgnoredTpIds?: ReadonlySet<number>,
    dIgnoredTpIds?: ReadonlySet<number>,
  ): boolean => {
    const sFree = collectUnmappedFreeTps(sWt, sTp, checker);
    const dFree = collectUnmappedFreeTps(dWt, dTp, checker);
    if (sFree.overflow || dFree.overflow) return true;
    if (sFree.ids.size === 0 && dFree.ids.size === 0) return false;
    for (const sid of sFree.ids) {
      if (sIgnoredTpIds?.has(sid)) continue;
      if (dFree.ids.has(sid)) continue;
      const eqSet = eqPairs?.get(sid);
      if (eqSet && [...eqSet].some((eid) => dFree.ids.has(eid))) continue;
      return true;
    }
    for (const did of dFree.ids) {
      if (dIgnoredTpIds?.has(did)) continue;
      if (sFree.ids.has(did)) continue;
      const eqSet = eqPairs?.get(did);
      if (eqSet && [...eqSet].some((eid) => sFree.ids.has(eid))) continue;
      return true;
    }
    return false;
  };

  const declHandleMatchesAstNode = (h: AnyNode, astNode: AnyNode, astSfPath: string): boolean =>
    h === astNode ||
    (typeof h?.resolve === 'function' && h.resolve() === astNode) ||
    (astNode?.index !== undefined &&
      h?.index === astNode.index &&
      (!astSfPath || String(h.path ?? '') === astSfPath));

  const findOwnerPropSymAnyFile = (
    ownerType: AnyNode | undefined,
    memberNode: AnyNode,
    checker: AnyNode,
  ): AnyNode | undefined => {
    if (!ownerType || !memberNode) return undefined;
    const astSfPath = String(memberNode.getSourceFile?.()?.path ?? '');
    try {
      for (const propSym of (checker.getPropertiesOfType(ownerType) ?? []) as AnyNode[]) {
        if (
          ((propSym.declarations ?? []) as AnyNode[]).some((h) =>
            declHandleMatchesAstNode(h, memberNode, astSfPath),
          )
        ) {
          return propSym;
        }
      }
    } catch {
      return undefined;
    }
    return undefined;
  };

  const resolveAliasSymChk = (
    rawSym: AnyNode | undefined,
    checker: AnyNode,
  ): AnyNode | undefined => {
    if (!rawSym) return undefined;
    if (((rawSym.flags ?? 0) & SymbolFlags.Alias) !== 0) {
      try {
        return checker.getAliasedSymbol(rawSym) ?? rawSym;
      } catch {
        return rawSym;
      }
    }
    return rawSym;
  };

  const repoClassTypesByCheckerCache = new WeakMap<
    object,
    WeakMap<
      object,
      { instType: AnyNode | undefined; ctorType: AnyNode | undefined; instTypes: AnyNode[] }
    >
  >();
  const resolveClassInstAndCtorTypes = (
    clsNode: AnyNode,
    checker: AnyNode,
    fallbackSf?: AnyNode,
  ): { instType: AnyNode | undefined; ctorType: AnyNode | undefined; instTypes: AnyNode[] } => {
    if (clsNode && typeof clsNode === 'object' && checker && typeof checker === 'object') {
      const hitMap = repoClassTypesByCheckerCache.get(checker);
      const hit = hitMap?.get(clsNode);
      if (hit !== undefined) return hit;
    }
    let instType: AnyNode;
    let ctorType: AnyNode;
    const instTypes: AnyNode[] = [];
    const addInst = (t: AnyNode | undefined): void => {
      if (t && !t.isErrorType?.() && !instTypes.some((x) => x === t || x.id === t.id)) {
        instTypes.push(t);
        if (!instType) instType = t;
      }
    };
    try {
      let clsSym = clsNode.name
        ? checker.getSymbolAtLocation(clsNode.name)
        : checker.getSymbolAtLocation(clsNode);
      if (
        !clsSym &&
        clsNode.kind === SK.ClassDeclaration &&
        !clsNode.name &&
        hasModifier(clsNode, SK.DefaultKeyword)
      ) {
        const sfNode = clsNode.getSourceFile?.() ?? fallbackSf;
        const sfSym = sfNode ? checker.getSymbolAtLocation(sfNode) : undefined;
        if (sfSym) {
          clsSym = ((checker.getExportsOfModule(sfSym) ?? []) as AnyNode[]).find(
            (s) => String(s.name) === 'default',
          );
        }
      }
      const locT = checker.getTypeAtLocation(clsNode);
      ctorType = clsSym
        ? checker.getTypeOfSymbol(clsSym)
        : clsNode.kind === SK.ClassExpression
          ? locT
          : undefined;
      if (clsSym && checker.getDeclaredTypeOfSymbol) {
        addInst(checker.getDeclaredTypeOfSymbol(clsSym));
      }
      if (clsNode.kind === SK.ClassDeclaration && instTypes.length === 0 && locT) {
        const locSigs = (checker.getSignaturesOfType(locT, SignatureKind.Construct) ??
          []) as AnyNode[];
        if (locSigs.length === 0) addInst(locT);
        else if (!ctorType) ctorType = locT;
      }
      if (ctorType) {
        for (const cs of (checker.getSignaturesOfType(ctorType, SignatureKind.Construct) ??
          []) as AnyNode[]) {
          addInst(checker.getReturnTypeOfSignature(cs));
        }
      }
    } catch {
      instType = undefined;
      ctorType = undefined;
    }
    const res = { instType, ctorType, instTypes };
    if (clsNode && typeof clsNode === 'object' && checker && typeof checker === 'object') {
      let hitMap = repoClassTypesByCheckerCache.get(checker);
      if (!hitMap) {
        hitMap = new WeakMap();
        repoClassTypesByCheckerCache.set(checker, hitMap);
      }
      hitMap.set(clsNode, res);
    }
    return res;
  };

  const classCtorReturnExprsCache = new WeakMap<AnyNode, { exprs: AnyNode[]; overflow: boolean }>();
  const getClassCtorReturnExprs = (
    clsNode: AnyNode | undefined,
  ): { exprs: AnyNode[]; overflow: boolean } => {
    if (!clsNode || typeof clsNode !== 'object') return { exprs: [], overflow: false };
    const hit = classCtorReturnExprsCache.get(clsNode);
    if (hit !== undefined) return hit;
    const exprs: AnyNode[] = [];
    let overflow = false;
    for (const m of (clsNode.members ?? []) as AnyNode[]) {
      if (m.kind !== SK.Constructor || !m.body || overflow) continue;
      const rStack: AnyNode[] = [m.body];
      while (rStack.length > 0) {
        const cur = rStack.pop()!;
        if (
          cur !== m.body &&
          (cur.kind === SK.FunctionDeclaration ||
            cur.kind === SK.FunctionExpression ||
            cur.kind === SK.ArrowFunction ||
            cur.kind === SK.MethodDeclaration ||
            cur.kind === SK.GetAccessor ||
            cur.kind === SK.SetAccessor ||
            cur.kind === SK.Constructor ||
            cur.kind === SK.ClassDeclaration ||
            cur.kind === SK.ClassExpression)
        ) {
          continue;
        }
        if (cur.kind === SK.ReturnStatement && cur.expression) {
          const ru = unwrapNoCastExpr(cur.expression);
          if (ru && ru.kind !== SK.ThisKeyword) {
            if (exprs.length < 128) exprs.push(cur.expression);
            else {
              overflow = true;
              break;
            }
          }
          continue;
        }
        pushChildrenReversed(cur, rStack);
      }
    }
    const res = { exprs, overflow };
    classCtorReturnExprsCache.set(clsNode, res);
    return res;
  };

  const collectExprLateContainers = (
    rootExpr: AnyNode | undefined,
    checker: AnyNode,
  ): AnyNode[] => {
    const containers: AnyNode[] = [];
    const seenNodes = new Set<AnyNode>();
    const seenSymIds = new Set<number>();
    const visitExpr = (e: AnyNode | undefined, depth: number): void => {
      if (!e || depth > 8 || containers.length >= 16) return;
      const u = unwrap(e);
      if (!u || seenNodes.has(u)) return;
      seenNodes.add(u);
      const uk = u.kind as number;
      if (
        uk === SK.ObjectLiteralExpression ||
        uk === SK.ClassExpression ||
        uk === SK.ClassDeclaration
      ) {
        if (!containers.includes(u)) containers.push(u);
        return;
      }
      if (uk === SK.ConditionalExpression) {
        visitExpr(u.whenTrue, depth + 1);
        visitExpr(u.whenFalse, depth + 1);
        return;
      }
      if (uk === SK.BinaryExpression) {
        const op = u.operatorToken?.kind as number | undefined;
        if (
          op === SK.BarBarToken ||
          op === SK.QuestionQuestionToken ||
          op === SK.AmpersandAmpersandToken
        ) {
          visitExpr(u.left, depth + 1);
          visitExpr(u.right, depth + 1);
        } else if (op === SK.CommaToken || op === SK.EqualsToken) {
          visitExpr(u.right, depth + 1);
        }
        return;
      }
      if (uk === SK.Identifier) {
        try {
          const sym = resolveAliasSymChk(checker.getSymbolAtLocation(u), checker);
          const sid = sym && typeof sym.id === 'number' ? sym.id : -1;
          if (sid >= 0) {
            if (seenSymIds.has(sid)) return;
            seenSymIds.add(sid);
          }
          const decls = (sym?.declarations ?? []) as AnyNode[];
          if (decls.length === 1) {
            const dn = typeof decls[0]?.resolve === 'function' ? decls[0].resolve() : decls[0];
            if (
              dn?.kind === SK.VariableDeclaration &&
              dn.initializer &&
              dn.parent?.kind === SK.VariableDeclarationList &&
              ((dn.parent.flags ?? 0) & NodeFlags.Const) !== 0
            ) {
              visitExpr(dn.initializer, depth + 1);
            }
          }
        } catch {
          // Ignore optional symbol lookup failure.
        }
      }
    };
    visitExpr(rootExpr, 0);
    return containers;
  };

  const indexKeyMatchesPropName = (idxInfo: AnyNode, propName: string): boolean => {
    const matchKeyType = (kt: AnyNode | undefined, depth = 0): boolean => {
      if (!kt || depth > 6) return !propName.startsWith('__@');
      const fl = kt.flags ?? 0;
      if ((fl & TypeFlags.Union) !== 0) {
        return typesOf(kt).some((u) => matchKeyType(u, depth + 1));
      }
      if ((fl & TypeFlags.Intersection) !== 0) {
        return typesOf(kt).every((u) => matchKeyType(u, depth + 1));
      }
      if ((fl & TypeFlags.NumberLike) !== 0) return isCanonicalNumericPropertyName(propName);
      if ((fl & TypeFlags.ESSymbolLike) !== 0) return propName.startsWith('__@');
      if ((fl & TypeFlags.UniqueESSymbol) !== 0) {
        const esc = kt.symbol?.escapedName;
        return typeof esc === 'string' && esc.startsWith('__@')
          ? propName === esc
          : propName.startsWith('__@');
      }
      if ((fl & TypeFlags.NumberLiteral) !== 0) return propName === String(kt.value);
      if ((fl & TypeFlags.StringLiteral) !== 0) return propName === String(kt.value);
      if ((fl & TypeFlags.TemplateLiteral) !== 0) {
        if (propName.startsWith('__@')) return false;
        const texts = (kt.texts ?? []) as string[];
        if (texts.length === 0) return true;
        if (texts.length === 2 && texts[0] === '' && texts[1] === '') {
          const inner = (kt.getTypes?.() ?? [])[0];
          if (inner && (inner.flags & TypeFlags.NumberLike) !== 0) {
            return isCanonicalNumericPropertyName(propName);
          }
        }
        if (
          !propName.startsWith(texts[0] ?? '') ||
          !propName.endsWith(texts[texts.length - 1] ?? '')
        ) {
          return false;
        }
        let cursor = (texts[0] ?? '').length;
        const endLimit = propName.length - (texts[texts.length - 1] ?? '').length;
        if (cursor > endLimit) return false;
        for (let ti = 1; ti < texts.length - 1; ti++) {
          const seg = texts[ti] ?? '';
          if (!seg) continue;
          const pos = propName.indexOf(seg, cursor);
          if (pos < 0 || pos + seg.length > endLimit) return false;
          cursor = pos + seg.length;
        }
        return true;
      }
      if ((fl & TypeFlags.StringMapping) !== 0) {
        if (propName.startsWith('__@')) return false;
        const aSymName = String(kt.symbol?.name ?? '');
        if (aSymName === 'Uppercase' && propName !== propName.toUpperCase()) return false;
        if (aSymName === 'Lowercase' && propName !== propName.toLowerCase()) return false;
        if (
          aSymName === 'Capitalize' &&
          propName.length > 0 &&
          propName[0] !== propName[0]!.toUpperCase()
        ) {
          return false;
        }
        if (
          aSymName === 'Uncapitalize' &&
          propName.length > 0 &&
          propName[0] !== propName[0]!.toLowerCase()
        ) {
          return false;
        }
        const tgt = kt.getTarget?.();
        return tgt ? matchKeyType(tgt, depth + 1) : true;
      }
      return !propName.startsWith('__@');
    };
    return matchKeyType(idxInfo?.keyType);
  };

  const indexKeyDomainsOverlap = (
    kTypeA: AnyNode | undefined,
    kTypeB: AnyNode | undefined,
    depth = 0,
  ): boolean => {
    if (!kTypeA || !kTypeB || depth > 6) return true;
    const fa = kTypeA.flags ?? 0;
    const fb = kTypeB.flags ?? 0;
    if ((fa & TypeFlags.Union) !== 0)
      return typesOf(kTypeA).some((u) => indexKeyDomainsOverlap(u, kTypeB, depth + 1));
    if ((fb & TypeFlags.Union) !== 0)
      return typesOf(kTypeB).some((u) => indexKeyDomainsOverlap(kTypeA, u, depth + 1));
    const aSym = (fa & (TypeFlags.ESSymbolLike | TypeFlags.UniqueESSymbol)) !== 0;
    const bSym = (fb & (TypeFlags.ESSymbolLike | TypeFlags.UniqueESSymbol)) !== 0;
    if (aSym || bSym) return aSym && bSym;
    if ((fa & TypeFlags.NumberLiteral) !== 0)
      return indexKeyMatchesPropName({ keyType: kTypeB }, String(kTypeA.value));
    if ((fb & TypeFlags.NumberLiteral) !== 0)
      return indexKeyMatchesPropName({ keyType: kTypeA }, String(kTypeB.value));
    if ((fa & TypeFlags.StringLiteral) !== 0)
      return indexKeyMatchesPropName({ keyType: kTypeB }, String(kTypeA.value));
    if ((fb & TypeFlags.StringLiteral) !== 0)
      return indexKeyMatchesPropName({ keyType: kTypeA }, String(kTypeB.value));
    if ((fa & TypeFlags.NumberLike) !== 0 && (fb & TypeFlags.TemplateLiteral) !== 0) {
      return indexKeyMatchesPropName({ keyType: kTypeB }, '0');
    }
    if ((fb & TypeFlags.NumberLike) !== 0 && (fa & TypeFlags.TemplateLiteral) !== 0) {
      return indexKeyMatchesPropName({ keyType: kTypeA }, '0');
    }
    if ((fa & TypeFlags.TemplateLiteral) !== 0 && (fb & TypeFlags.TemplateLiteral) !== 0) {
      const ta = (kTypeA.texts ?? []) as string[];
      const tb = (kTypeB.texts ?? []) as string[];
      const pa = ta[0] ?? '';
      const pb = tb[0] ?? '';
      if (pa && pb && !pa.startsWith(pb) && !pb.startsWith(pa)) return false;
      const sa = ta[ta.length - 1] ?? '';
      const sb = tb[tb.length - 1] ?? '';
      if (sa && sb && !sa.endsWith(sb) && !sb.endsWith(sa)) return false;
    }
    return true;
  };

  const isDirectClassHeritageRef = (
    exprNode: AnyNode | undefined,
    checker: AnyNode,
  ): AnyNode | null => {
    const u = unwrapNoCastExpr(exprNode);
    if (!u || (u.kind !== SK.Identifier && u.kind !== SK.PropertyAccessExpression)) return null;
    const nsDisallowFlags =
      SymbolFlags.Variable |
      SymbolFlags.Function |
      SymbolFlags.Property |
      SymbolFlags.Method |
      SymbolFlags.GetAccessor |
      SymbolFlags.SetAccessor |
      SymbolFlags.Class |
      SymbolFlags.RegularEnum |
      SymbolFlags.ConstEnum |
      SymbolFlags.EnumMember;
    const clsDisallowFlags =
      SymbolFlags.Variable |
      SymbolFlags.Function |
      SymbolFlags.Property |
      SymbolFlags.Method |
      SymbolFlags.GetAccessor |
      SymbolFlags.SetAccessor |
      SymbolFlags.RegularEnum |
      SymbolFlags.ConstEnum |
      SymbolFlags.EnumMember;
    try {
      if (u.kind === SK.PropertyAccessExpression) {
        let recv: AnyNode | undefined = unwrapNoCastExpr(u.expression);
        while (recv) {
          if (recv.kind !== SK.Identifier && recv.kind !== SK.PropertyAccessExpression) return null;
          const rSym = resolveAliasSymChk(checker.getSymbolAtLocation(recv), checker);
          if (!rSym) return null;
          const rFlags = (rSym.flags ?? 0) as number;
          if ((rFlags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) === 0) return null;
          if ((rFlags & nsDisallowFlags) !== 0) return null;
          const rDecls = (rSym.declarations ?? []) as AnyNode[];
          if (rDecls.length === 0) return null;
          for (const rdh of rDecls) {
            const rdn = typeof rdh.resolve === 'function' ? rdh.resolve() : rdh;
            if (!rdn) continue;
            const rk = rdn.kind as number;
            if (rk !== SK.SourceFile && rk !== SK.ModuleDeclaration) return null;
          }
          recv =
            recv.kind === SK.PropertyAccessExpression
              ? unwrapNoCastExpr(recv.expression)
              : undefined;
        }
      }
      const sym = resolveAliasSymChk(checker.getSymbolAtLocation(u), checker);
      if (!sym) return null;
      const sFlags = (sym.flags ?? 0) as number;
      if ((sFlags & SymbolFlags.Class) === 0) return null;
      if ((sFlags & clsDisallowFlags) !== 0) return null;
      const sDecls = (sym.declarations ?? []) as AnyNode[];
      if (sDecls.length === 0) return null;
      let clsNode: AnyNode = null;
      for (const dh of sDecls) {
        const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
        if (!dn) continue;
        const k = dn.kind as number;
        if (k === SK.ClassDeclaration) {
          if (!clsNode) clsNode = dn;
        } else if (k !== SK.InterfaceDeclaration && k !== SK.ModuleDeclaration) {
          return null;
        }
      }
      return clsNode;
    } catch {
      return null;
    }
  };

  const candidateBaseRefsByHtCache = new WeakMap<
    object,
    Map<string, { refs: { sfCanon: string; nodeIndex: number }[]; overflow: boolean }>
  >();
  const resolveClassDescNode = (sfCanon: string, nodeIndex: number): AnyNode | undefined => {
    if (!activeProgram || !sfCanon) return undefined;
    try {
      const sf = activeProgram.getSourceFile(sfCanon);
      return sf?.getOrCreateNodeAtIndex?.(nodeIndex);
    } catch {
      return undefined;
    }
  };
  const isClosedFreshCtorReturnExpr = (
    exprNode: AnyNode | undefined,
    checker: AnyNode,
    depth = 0,
    seenSymIds = new Set<number>(),
  ): boolean => {
    if (!exprNode || depth > 8) return false;
    const u = unwrapNoCastExpr(exprNode);
    if (!u) return false;
    const uk = u.kind as number;
    if (uk === SK.ThisKeyword) return true;
    if (uk === SK.ObjectLiteralExpression) {
      return !((u.properties ?? []) as AnyNode[]).some((pr) => pr?.kind === SK.SpreadAssignment);
    }
    if (uk === SK.ConditionalExpression) {
      return (
        isClosedFreshCtorReturnExpr(u.whenTrue, checker, depth + 1, seenSymIds) &&
        isClosedFreshCtorReturnExpr(u.whenFalse, checker, depth + 1, seenSymIds)
      );
    }
    if (uk === SK.BinaryExpression) {
      const op = u.operatorToken?.kind as number | undefined;
      if (op === SK.BarBarToken || op === SK.QuestionQuestionToken) {
        return (
          isClosedFreshCtorReturnExpr(u.left, checker, depth + 1, seenSymIds) &&
          isClosedFreshCtorReturnExpr(u.right, checker, depth + 1, seenSymIds)
        );
      }
      if (op === SK.AmpersandAmpersandToken) {
        let leftPrimOnly = false;
        try {
          const lt = checker.getTypeAtLocation(u.left);
          leftPrimOnly = Boolean(lt && isPurelyPrimitiveOrNullishType(lt, checker));
        } catch {
          leftPrimOnly = false;
        }
        return (
          (leftPrimOnly || isClosedFreshCtorReturnExpr(u.left, checker, depth + 1, seenSymIds)) &&
          isClosedFreshCtorReturnExpr(u.right, checker, depth + 1, seenSymIds)
        );
      }
      if (op === SK.CommaToken || op === SK.EqualsToken) {
        return isClosedFreshCtorReturnExpr(u.right, checker, depth + 1, seenSymIds);
      }
      return false;
    }
    if (uk === SK.NewExpression && u.expression) {
      const directCls = isDirectClassHeritageRef(u.expression, checker);
      if (!directCls) return false;
      const visited = new Set<AnyNode>();
      const q: AnyNode[] = [directCls];
      while (q.length > 0) {
        if (visited.size >= 64) return false;
        const cur = q.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        const cr = getClassCtorReturnExprs(cur);
        if (cr.overflow || cr.exprs.length > 0) return false;
        for (const hc of (cur.heritageClauses ?? []) as AnyNode[]) {
          if (hc.token !== SK.ExtendsKeyword) continue;
          for (const ht of (hc.types ?? []) as AnyNode[]) {
            if (!ht.expression) continue;
            const anc = isDirectClassHeritageRef(ht.expression, checker);
            if (!anc) return false;
            q.push(anc);
          }
        }
      }
      return true;
    }
    if (uk === SK.Identifier) {
      try {
        const sym = resolveAliasSymChk(checker.getSymbolAtLocation(u), checker);
        const sid = sym && typeof sym.id === 'number' ? sym.id : -1;
        if (sid >= 0) {
          if (seenSymIds.has(sid)) return false;
          seenSymIds.add(sid);
        }
        const decls = (sym?.declarations ?? []) as AnyNode[];
        if (decls.length === 1) {
          const dn = typeof decls[0]?.resolve === 'function' ? decls[0].resolve() : decls[0];
          if (
            dn?.kind === SK.VariableDeclaration &&
            dn.initializer &&
            dn.parent?.kind === SK.VariableDeclarationList &&
            ((dn.parent.flags ?? 0) & NodeFlags.Const) !== 0
          ) {
            return isClosedFreshCtorReturnExpr(dn.initializer, checker, depth + 1, seenSymIds);
          }
        }
      } catch {
        return false;
      }
    }
    return false;
  };
  const assignableRetClassCacheByChecker = new WeakMap<
    object,
    Map<number, { refs: { sfCanon: string; nodeIndex: number }[]; overflow: boolean }>
  >();
  const assignableRetRiskObjCacheByChecker = new WeakMap<
    object,
    Map<number, { refs: { sfCanon: string; nodeIndex: number }[]; overflow: boolean }>
  >();
  const resolveAssignableRepoInstancesAndLiterals = (
    retT: AnyNode | undefined,
    targetInsts: AnyNode[],
    checker: AnyNode,
  ): { cands: { instType: AnyNode; containerNode: AnyNode }[]; overflow: boolean } => {
    if (
      !retT ||
      !activeProgram ||
      (retT.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
      retT.isErrorType?.()
    ) {
      return { cands: [], overflow: false };
    }
    const retEff = effective(retT, checker);
    if (!retEff || (retEff.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      return { cands: [], overflow: true };
    }
    if ((retEff.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0) {
      return { cands: [], overflow: false };
    }
    const CAND_RET_CLASS_LIMIT = 512;
    const CAND_RET_OBJ_LIMIT = 512;
    const retId = typeof retT.id === 'number' ? retT.id : -1;
    const reqRetPropNames: string[] = [];
    if ((retEff.flags & TypeFlags.Union) === 0) {
      try {
        for (const p of (checker.getPropertiesOfType(retEff) ?? []) as AnyNode[]) {
          if (isBuiltinLibOnly((p.declarations ?? []) as AnyNode[])) continue;
          const pn = String(p.name);
          if (
            pn !== 'prototype' &&
            !pn.startsWith('__@') &&
            ((p.flags ?? 0) & SymbolFlags.Optional) === 0
          ) {
            reqRetPropNames.push(pn);
          }
          if (reqRetPropNames.length >= 16) break;
        }
      } catch {
        // Ignore optional required property pre-filter.
      }
    }
    let classRefs: { sfCanon: string; nodeIndex: number }[] | undefined;
    let classOverflow = false;
    let clsCache = assignableRetClassCacheByChecker.get(checker);
    if (retId >= 0 && clsCache) {
      const hit = clsCache.get(retId);
      if (hit !== undefined) {
        classRefs = hit.refs;
        classOverflow = hit.overflow;
      }
    }
    if (classRefs === undefined) {
      classRefs = [];
      for (const wantRiskFirst of [true, false]) {
        for (const desc of repoClassDescriptors) {
          if (classOverflow) break;
          const isRisk = desc.hasDirectRisk || desc.hasInheritedRisk;
          if (isRisk !== wantRiskFirst) continue;
          if (
            !desc.hasExtends &&
            !desc.hasComputedMembers &&
            !desc.hasCtorReturn &&
            !desc.hasIndexOrGetAccessor &&
            !(
              desc.name &&
              (repoInterfaceDeclNames.has(desc.name) || repoMergedInterfaceNames.has(desc.name))
            ) &&
            reqRetPropNames.length > 0
          ) {
            if (!reqRetPropNames.every((rn) => desc.memberNames.has(rn))) continue;
          }
          const candCls = resolveClassDescNode(desc.sfCanon, desc.nodeIndex);
          if (!candCls) continue;
          const { instTypes: candInstTypes } = resolveClassInstAndCtorTypes(
            candCls,
            checker,
            candCls.getSourceFile?.(),
          );
          let matched = false;
          if (checker.isTypeAssignableTo) {
            try {
              matched = candInstTypes.some((ci) => Boolean(checker.isTypeAssignableTo(ci, retT)));
            } catch {
              matched = false;
            }
          }
          if (matched) {
            if (classRefs.length < CAND_RET_CLASS_LIMIT) {
              classRefs.push({ sfCanon: desc.sfCanon, nodeIndex: desc.nodeIndex });
            } else {
              classOverflow = true;
            }
          }
        }
        if (classOverflow) break;
      }
      if (retId >= 0) {
        if (!clsCache) {
          clsCache = new Map();
          assignableRetClassCacheByChecker.set(checker, clsCache);
        }
        if (clsCache.size < 4096) clsCache.set(retId, { refs: classRefs, overflow: classOverflow });
      }
    }
    let riskObjRefs: { sfCanon: string; nodeIndex: number }[] | undefined;
    let riskObjOverflow = false;
    let riskObjCache = assignableRetRiskObjCacheByChecker.get(checker);
    if (retId >= 0 && riskObjCache) {
      const hit = riskObjCache.get(retId);
      if (hit !== undefined) {
        riskObjRefs = hit.refs;
        riskObjOverflow = hit.overflow;
      }
    }
    if (riskObjRefs === undefined) {
      riskObjRefs = [];
      for (const wantCompFirst of [true, false]) {
        for (const desc of repoRiskObjLitDescriptors) {
          if (riskObjOverflow) break;
          if (!desc.hasComputedOrAccessor && !desc.hasDynamicOrSpread) continue;
          if (desc.hasComputedOrAccessor !== wantCompFirst) continue;
          if (
            !desc.hasDynamicOrSpread &&
            reqRetPropNames.length > 0 &&
            !reqRetPropNames.every((rn) => desc.memberNames.has(rn))
          ) {
            continue;
          }
          const objNode = resolveClassDescNode(desc.sfCanon, desc.nodeIndex);
          if (!objNode) continue;
          let objT: AnyNode | undefined;
          try {
            objT = checker.getTypeAtLocation(objNode);
          } catch {
            objT = undefined;
          }
          if (!objT || objT.isErrorType?.()) continue;
          let matched = false;
          if (checker.isTypeAssignableTo) {
            try {
              matched = Boolean(checker.isTypeAssignableTo(objT, retT));
            } catch {
              matched = false;
            }
          }
          if (matched) {
            if (riskObjRefs.length < CAND_RET_OBJ_LIMIT) {
              riskObjRefs.push({ sfCanon: desc.sfCanon, nodeIndex: desc.nodeIndex });
            } else {
              riskObjOverflow = true;
            }
          }
        }
        if (riskObjOverflow) break;
      }
      if (retId >= 0) {
        if (!riskObjCache) {
          riskObjCache = new Map();
          assignableRetRiskObjCacheByChecker.set(checker, riskObjCache);
        }
        if (riskObjCache.size < 4096)
          riskObjCache.set(retId, { refs: riskObjRefs, overflow: riskObjOverflow });
      }
    }
    const cands: { instType: AnyNode; containerNode: AnyNode }[] = [];
    let overflow = classOverflow || riskObjOverflow;
    for (const ref of classRefs) {
      const candCls = resolveClassDescNode(ref.sfCanon, ref.nodeIndex);
      if (!candCls) continue;
      const { instTypes: candInstTypes } = resolveClassInstAndCtorTypes(
        candCls,
        checker,
        candCls.getSourceFile?.(),
      );
      for (const ci of candInstTypes) {
        try {
          if (!checker.isTypeAssignableTo || checker.isTypeAssignableTo(ci, retT)) {
            cands.push({ instType: ci, containerNode: candCls });
          }
        } catch {
          // Keep conservative on optional check failure.
        }
      }
    }
    let objMatchCount = riskObjRefs.length;
    for (const ref of riskObjRefs) {
      const objNode = resolveClassDescNode(ref.sfCanon, ref.nodeIndex);
      if (!objNode) continue;
      try {
        const objT = checker.getTypeAtLocation(objNode);
        if (objT && !objT.isErrorType?.()) cands.push({ instType: objT, containerNode: objNode });
      } catch {
        // Ignore optional literal type lookup failure.
      }
    }
    if (!overflow) {
      let anyTargetHasIndex = false;
      const targetPropNames = new Set<string>();
      for (const t of [retEff, ...targetInsts]) {
        if (!t) continue;
        const tEff = effective(t, checker);
        if (!tEff) continue;
        try {
          if ((checker.getIndexInfosOfType?.(tEff) ?? []).length > 0) anyTargetHasIndex = true;
          for (const p of (checker.getPropertiesOfType(tEff) ?? []) as AnyNode[]) {
            if (!isBuiltinLibOnly((p.declarations ?? []) as AnyNode[]))
              targetPropNames.add(String(p.name));
          }
        } catch {
          anyTargetHasIndex = true;
        }
      }
      for (const desc of repoRiskObjLitDescriptors) {
        if (overflow) break;
        if (desc.hasComputedOrAccessor || desc.hasDynamicOrSpread) continue;
        if (reqRetPropNames.length > 0 && !reqRetPropNames.every((rn) => desc.memberNames.has(rn)))
          continue;
        if (!anyTargetHasIndex) {
          let overlapsTarget = false;
          for (const mn of desc.memberNames) {
            if (targetPropNames.has(mn)) {
              overlapsTarget = true;
              break;
            }
          }
          if (!overlapsTarget) continue;
        }
        const objNode = resolveClassDescNode(desc.sfCanon, desc.nodeIndex);
        if (!objNode) continue;
        try {
          const objT = checker.getTypeAtLocation(objNode);
          if (!objT || objT.isErrorType?.()) continue;
          if (!checker.isTypeAssignableTo || checker.isTypeAssignableTo(objT, retT)) {
            if (objMatchCount < CAND_RET_OBJ_LIMIT) {
              objMatchCount++;
              cands.push({ instType: objT, containerNode: objNode });
            } else {
              overflow = true;
            }
          }
        } catch {
          // Ignore optional literal type check failure.
        }
      }
    }
    return { cands, overflow };
  };
  const resolveCandidateRuntimeBaseClasses = (
    ht: AnyNode,
    subNode: AnyNode | undefined,
    bCtorT: AnyNode | undefined,
    bInstT: AnyNode | undefined,
    checker: AnyNode,
  ): { classes: AnyNode[]; overflow: boolean } => {
    if (!ht?.expression) return { classes: [], overflow: false };
    const directCls = isDirectClassHeritageRef(ht.expression, checker);
    if (directCls) return { classes: directCls === subNode ? [] : [directCls], overflow: false };
    const htSfPath = String(ht.getSourceFile?.()?.path ?? '');
    const htKey = htSfPath && ht.index !== undefined ? `${htSfPath}:${ht.index}` : '';
    let htCache = candidateBaseRefsByHtCache.get(checker);
    if (htKey && htCache) {
      const cachedEntry = htCache.get(htKey);
      if (cachedEntry !== undefined) {
        const resolved: AnyNode[] = [];
        for (const ref of cachedEntry.refs) {
          const dn = resolveClassDescNode(ref.sfCanon, ref.nodeIndex);
          if (dn && dn !== subNode && !resolved.includes(dn)) resolved.push(dn);
        }
        return { classes: resolved, overflow: cachedEntry.overflow };
      }
    }
    const CAND_CLASS_LIMIT = 512;
    const out: AnyNode[] = [];
    let overflow = false;
    const seenKeys = new Set<string>();
    const pushCandCls = (rawCls: AnyNode | undefined): void => {
      if (overflow) return;
      const dn = rawCls && typeof rawCls.resolve === 'function' ? rawCls.resolve() : rawCls;
      if (!dn || (dn.kind !== SK.ClassDeclaration && dn.kind !== SK.ClassExpression)) return;
      if (dn === subNode) return;
      const sfP = String(dn.getSourceFile?.()?.path ?? '');
      if (
        subNode &&
        dn.index !== undefined &&
        subNode.index !== undefined &&
        sfP === String(subNode.getSourceFile?.()?.path ?? '') &&
        dn.index === subNode.index
      ) {
        return;
      }
      const k = dn.index !== undefined && sfP ? `${sfP}:${dn.index}` : '';
      if (k) {
        if (seenKeys.has(k)) return;
        seenKeys.add(k);
      } else if (out.includes(dn)) {
        return;
      }
      if (out.length < CAND_CLASS_LIMIT) out.push(dn);
      else overflow = true;
    };
    const unwrapContainerExpr = (e: AnyNode | undefined): AnyNode | undefined => {
      let cur = unwrap(e);
      for (let d = 0; cur && d < 4; d++) {
        if (
          cur.kind === SK.CallExpression &&
          (cur.arguments?.length ?? 0) === 1 &&
          cur.expression
        ) {
          const ce = unwrap(cur.expression);
          if (
            ce?.kind === SK.PropertyAccessExpression &&
            unwrap(ce.expression)?.kind === SK.Identifier &&
            String(unwrap(ce.expression).text) === 'Object' &&
            (ce.name?.text === 'freeze' || ce.name?.text === 'seal')
          ) {
            cur = unwrap(cur.arguments[0]);
            continue;
          }
        }
        break;
      }
      return cur;
    };

    // (a) AST Value Flow Tracing of `ht.expression` across initializers, returns, conditionals, exports, and calls.
    const visitedFlowSyms = new Set<string>();
    const visitedFlowExprs = new Map<AnyNode, Set<number>>();
    const traceFnBodyReturns = (fnNode: AnyNode, depth: number, callDepthNeeded: number): void => {
      if (!fnNode || depth > 10 || callDepthNeeded <= 0) return;
      const nextCallDepth = callDepthNeeded - 1;
      if (fnNode.kind === SK.ArrowFunction && fnNode.body && fnNode.body.kind !== SK.Block) {
        traceAstExpr(fnNode.body, depth + 1, nextCallDepth);
        return;
      }
      if (!fnNode.body) return;
      const rStack: AnyNode[] = [fnNode.body];
      while (rStack.length > 0 && !overflow) {
        const cur = rStack.pop()!;
        if (
          cur !== fnNode.body &&
          (cur.kind === SK.FunctionDeclaration ||
            cur.kind === SK.FunctionExpression ||
            cur.kind === SK.ArrowFunction ||
            cur.kind === SK.MethodDeclaration ||
            cur.kind === SK.ClassDeclaration ||
            cur.kind === SK.ClassExpression)
        ) {
          continue;
        }
        if (cur.kind === SK.ReturnStatement && cur.expression) {
          traceAstExpr(cur.expression, depth + 1, nextCallDepth);
          continue;
        }
        pushChildrenReversed(cur, rStack);
      }
    };
    const traceAstSym = (rawSym: AnyNode | undefined, depth: number, callDepthNeeded = 0): void => {
      if (!rawSym || depth > 10 || overflow) return;
      const sym = resolveAliasSymChk(rawSym, checker) ?? rawSym;
      const sid = typeof sym.id === 'number' ? sym.id : -1;
      if (sid >= 0) {
        const vKey = `${sid}:${callDepthNeeded}`;
        if (visitedFlowSyms.has(vKey)) return;
        visitedFlowSyms.add(vKey);
      }
      for (const dh of (sym.declarations ?? []) as AnyNode[]) {
        const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
        if (!dn) continue;
        const dk = dn.kind as number;
        if (callDepthNeeded === 0 && (dk === SK.ClassDeclaration || dk === SK.ClassExpression)) {
          pushCandCls(dn);
        } else if (
          dk === SK.FunctionDeclaration ||
          dk === SK.FunctionExpression ||
          dk === SK.ArrowFunction ||
          dk === SK.MethodDeclaration
        ) {
          if (callDepthNeeded > 0) traceFnBodyReturns(dn, depth + 1, callDepthNeeded);
        } else if (dk === SK.GetAccessor) {
          traceFnBodyReturns(dn, depth + 1, callDepthNeeded + 1);
        } else if (
          (dk === SK.VariableDeclaration ||
            dk === SK.PropertyDeclaration ||
            dk === SK.PropertyAssignment ||
            dk === SK.Parameter) &&
          (dn.initializer || dk === SK.VariableDeclaration || dk === SK.Parameter)
        ) {
          if (dn.initializer) {
            if (callDepthNeeded > 0) {
              const initU = unwrap(dn.initializer);
              if (
                initU &&
                (initU.kind === SK.ArrowFunction || initU.kind === SK.FunctionExpression)
              ) {
                traceFnBodyReturns(initU, depth + 1, callDepthNeeded);
              } else {
                traceAstExpr(dn.initializer, depth + 1, callDepthNeeded);
              }
            } else {
              traceAstExpr(dn.initializer, depth + 1, 0);
            }
          }
          if (
            dk === SK.VariableDeclaration &&
            callDepthNeeded === 0 &&
            dn.name?.kind === SK.Identifier
          ) {
            const varText = String(dn.name.text);
            const declSf = dn.getSourceFile?.();
            if (declSf && varText) {
              const patRefersSym = (pat: AnyNode | undefined, depthPat = 0): boolean => {
                if (!pat || depthPat > 8) return false;
                const pu = unwrap(pat);
                if (!pu) return false;
                if (pu.kind === SK.Identifier) {
                  if (String(pu.text) !== varText) return false;
                  const pSym = resolveAliasSymChk(checker.getSymbolAtLocation(pu), checker);
                  return Boolean(pSym && pSym === sym);
                }
                if (pu.kind === SK.BinaryExpression && pu.operatorToken?.kind === SK.EqualsToken) {
                  return patRefersSym(pu.left, depthPat + 1);
                }
                if (pu.kind === SK.ArrayLiteralExpression) {
                  return ((pu.elements ?? []) as AnyNode[]).some((el) =>
                    patRefersSym(el?.kind === SK.SpreadElement ? el.expression : el, depthPat + 1),
                  );
                }
                if (pu.kind === SK.ObjectLiteralExpression) {
                  return ((pu.properties ?? []) as AnyNode[]).some((pr) =>
                    pr?.kind === SK.ShorthandPropertyAssignment
                      ? patRefersSym(pr.name, depthPat + 1)
                      : pr?.kind === SK.PropertyAssignment
                        ? patRefersSym(pr.initializer, depthPat + 1)
                        : pr?.kind === SK.SpreadAssignment
                          ? patRefersSym(pr.expression, depthPat + 1)
                          : false,
                  );
                }
                return false;
              };
              const scanAssigns = (rootNode: AnyNode): void => {
                const st: AnyNode[] = [rootNode];
                let visitedCount = 0;
                while (st.length > 0 && visitedCount++ < 4096 && !overflow) {
                  const cn = st.pop()!;
                  if (
                    cn.kind === SK.BinaryExpression &&
                    VALUE_ASSIGN_OPS.has(cn.operatorToken?.kind) &&
                    cn.left &&
                    cn.right
                  ) {
                    const lu = unwrap(cn.left);
                    if (lu?.kind === SK.Identifier && String(lu.text) === varText) {
                      const lSym = resolveAliasSymChk(checker.getSymbolAtLocation(lu), checker);
                      if (lSym && lSym === sym) {
                        traceAstExpr(cn.right, depth + 1, 0);
                      }
                    } else if (
                      (lu?.kind === SK.ArrayLiteralExpression ||
                        lu?.kind === SK.ObjectLiteralExpression) &&
                      patRefersSym(lu, 0)
                    ) {
                      traceAstExpr(cn.right, depth + 1, 0);
                    }
                  }
                  pushChildrenReversed(cn, st);
                }
              };
              scanAssigns(declSf);
            }
          }
          if (dk === SK.Parameter && callDepthNeeded === 0 && dn.parent?.parameters) {
            const pIdx = (dn.parent.parameters as AnyNode[]).indexOf(dn);
            const fnNode = dn.parent;
            const fnSf = fnNode.getSourceFile?.();
            if (pIdx >= 0 && fnSf) {
              const fnSym = fnNode.name
                ? resolveAliasSymChk(checker.getSymbolAtLocation(fnNode.name), checker)
                : resolveAliasSymChk(checker.getSymbolAtLocation(fnNode), checker);
              if (fnSym) {
                const st: AnyNode[] = [fnSf];
                let visitedCount = 0;
                while (st.length > 0 && visitedCount++ < 4096 && !overflow) {
                  const cn = st.pop()!;
                  if (
                    cn.kind === SK.CallExpression &&
                    cn.expression &&
                    (cn.arguments?.length ?? 0) > pIdx
                  ) {
                    const cTarget = calleeName(cn.expression) ?? unwrap(cn.expression);
                    const cSym = cTarget
                      ? resolveAliasSymChk(checker.getSymbolAtLocation(cTarget), checker)
                      : undefined;
                    if (cSym && cSym === fnSym) {
                      traceAstExpr(cn.arguments[pIdx], depth + 1, 0);
                    }
                  }
                  pushChildrenReversed(cn, st);
                }
              }
            }
          }
        } else if (
          dk === SK.ShorthandPropertyAssignment &&
          checker.getShorthandAssignmentValueSymbol
        ) {
          traceAstSym(checker.getShorthandAssignmentValueSymbol(dn), depth + 1, callDepthNeeded);
        } else if (dk === SK.ExportAssignment && dn.expression) {
          traceAstExpr(dn.expression, depth + 1, callDepthNeeded);
        } else if (dk === SK.BindingElement && callDepthNeeded === 0) {
          if (dn.initializer) {
            traceAstExpr(dn.initializer, depth + 1, 0);
          }
          const bPat = dn.parent;
          let bAnc = bPat;
          for (let bd = 0; bAnc && bd < 6; bd++) {
            if (
              (bAnc.kind === SK.VariableDeclaration || bAnc.kind === SK.Parameter) &&
              bAnc.initializer
            ) {
              const initContainer = unwrapContainerExpr(bAnc.initializer);
              if (
                bPat?.kind === SK.ArrayBindingPattern &&
                initContainer?.kind === SK.ArrayLiteralExpression
              ) {
                const elems = (initContainer.elements ?? []) as AnyNode[];
                const patElems = (bPat.elements ?? []) as AnyNode[];
                const bIdx = patElems.indexOf(dn);
                const hasSpreadOrRest =
                  Boolean(dn.dotDotDotToken) ||
                  patElems.slice(0, Math.max(0, bIdx)).some((pe) => Boolean(pe?.dotDotDotToken)) ||
                  elems.some((el) => el?.kind === SK.SpreadElement);
                if (!hasSpreadOrRest && bIdx >= 0 && bIdx < elems.length) {
                  traceAstExpr(elems[bIdx], depth + 1, 0);
                } else {
                  for (const el of elems) {
                    traceAstExpr(el?.kind === SK.SpreadElement ? el.expression : el, depth + 1, 0);
                  }
                }
              } else if (
                bPat?.kind === SK.ObjectBindingPattern &&
                initContainer?.kind === SK.ObjectLiteralExpression
              ) {
                const pKey =
                  staticKeyTextOfNode(dn.propertyName ?? dn.name) ??
                  (dn.propertyName?.kind === SK.ComputedPropertyName
                    ? constEvalComputedKey(dn.propertyName.expression)
                    : undefined);
                if (pKey !== undefined) {
                  for (const pr of (initContainer.properties ?? []) as AnyNode[]) {
                    if (staticMemberKeyName(pr) !== pKey) continue;
                    if (pr.kind === SK.PropertyAssignment && pr.initializer)
                      traceAstExpr(pr.initializer, depth + 1, 0);
                    else if (
                      pr.kind === SK.ShorthandPropertyAssignment &&
                      checker.getShorthandAssignmentValueSymbol
                    ) {
                      traceAstSym(checker.getShorthandAssignmentValueSymbol(pr), depth + 1, 0);
                    } else if (pr.kind === SK.GetAccessor) {
                      traceFnBodyReturns(pr, depth + 1, 1);
                    }
                  }
                }
              }
              break;
            }
            bAnc = bAnc.parent;
          }
        }
      }
    };
    const traceAstExpr = (
      exprNode: AnyNode | undefined,
      depth: number,
      callDepthNeeded = 0,
    ): void => {
      if (!exprNode || depth > 10 || overflow) return;
      let u = unwrap(exprNode);
      while (u?.kind === SK.AwaitExpression) u = unwrap(u.expression);
      if (!u) return;
      let seenDepths = visitedFlowExprs.get(u);
      if (seenDepths?.has(callDepthNeeded)) return;
      if (!seenDepths) {
        seenDepths = new Set<number>();
        visitedFlowExprs.set(u, seenDepths);
      }
      seenDepths.add(callDepthNeeded);
      const uk = u.kind as number;
      if (callDepthNeeded === 0 && (uk === SK.ClassExpression || uk === SK.ClassDeclaration)) {
        pushCandCls(u);
        return;
      }
      if (callDepthNeeded > 0 && (uk === SK.ArrowFunction || uk === SK.FunctionExpression)) {
        traceFnBodyReturns(u, depth + 1, callDepthNeeded);
        return;
      }
      if (uk === SK.ConditionalExpression) {
        traceAstExpr(u.whenTrue, depth + 1, callDepthNeeded);
        traceAstExpr(u.whenFalse, depth + 1, callDepthNeeded);
        return;
      }
      if (uk === SK.BinaryExpression) {
        const op = u.operatorToken?.kind as number | undefined;
        if (
          op === SK.BarBarToken ||
          op === SK.QuestionQuestionToken ||
          op === SK.AmpersandAmpersandToken
        ) {
          traceAstExpr(u.left, depth + 1, callDepthNeeded);
          traceAstExpr(u.right, depth + 1, callDepthNeeded);
        } else if (op === SK.CommaToken || op === SK.EqualsToken) {
          traceAstExpr(u.right, depth + 1, callDepthNeeded);
        }
        return;
      }
      if (uk === SK.CallExpression && u.expression) {
        traceAstExpr(u.expression, depth + 1, callDepthNeeded + 1);
        return;
      }
      if (
        uk === SK.Identifier ||
        uk === SK.PropertyAccessExpression ||
        uk === SK.ElementAccessExpression
      ) {
        try {
          const sym = checker.getSymbolAtLocation(u);
          if (sym) traceAstSym(sym, depth + 1, callDepthNeeded);
        } catch {
          // Ignore optional symbol lookup failure.
        }
        if (uk === SK.PropertyAccessExpression && u.expression && u.name?.kind === SK.Identifier) {
          const propTxt = String(u.name.text);
          const recvU = unwrapContainerExpr(u.expression);
          if (recvU?.kind === SK.ObjectLiteralExpression) {
            for (const pr of (recvU.properties ?? []) as AnyNode[]) {
              if (staticMemberKeyName(pr) !== propTxt) continue;
              if (pr.kind === SK.PropertyAssignment && pr.initializer)
                traceAstExpr(pr.initializer, depth + 1, callDepthNeeded);
              else if (
                pr.kind === SK.ShorthandPropertyAssignment &&
                checker.getShorthandAssignmentValueSymbol
              ) {
                traceAstSym(
                  checker.getShorthandAssignmentValueSymbol(pr),
                  depth + 1,
                  callDepthNeeded,
                );
              } else if (pr.kind === SK.GetAccessor) {
                traceFnBodyReturns(pr, depth + 1, callDepthNeeded + 1);
              } else if (callDepthNeeded > 0 && pr.kind === SK.MethodDeclaration) {
                traceFnBodyReturns(pr, depth + 1, callDepthNeeded);
              }
            }
          } else if (recvU?.kind === SK.Identifier) {
            try {
              const rSym = resolveAliasSymChk(checker.getSymbolAtLocation(recvU), checker);
              for (const rdh of (rSym?.declarations ?? []) as AnyNode[]) {
                const rdn = typeof rdh.resolve === 'function' ? rdh.resolve() : rdh;
                if (rdn?.kind === SK.VariableDeclaration && rdn.initializer) {
                  const objU = unwrapContainerExpr(rdn.initializer);
                  if (objU?.kind === SK.ObjectLiteralExpression) {
                    for (const pr of (objU.properties ?? []) as AnyNode[]) {
                      if (staticMemberKeyName(pr) === propTxt) {
                        if (pr.kind === SK.PropertyAssignment && pr.initializer)
                          traceAstExpr(pr.initializer, depth + 1, callDepthNeeded);
                        else if (
                          pr.kind === SK.ShorthandPropertyAssignment &&
                          checker.getShorthandAssignmentValueSymbol
                        ) {
                          traceAstSym(
                            checker.getShorthandAssignmentValueSymbol(pr),
                            depth + 1,
                            callDepthNeeded,
                          );
                        } else if (pr.kind === SK.GetAccessor) {
                          traceFnBodyReturns(pr, depth + 1, callDepthNeeded + 1);
                        } else if (callDepthNeeded > 0 && pr.kind === SK.MethodDeclaration) {
                          traceFnBodyReturns(pr, depth + 1, callDepthNeeded);
                        }
                      }
                    }
                  }
                }
              }
            } catch {
              // Ignore optional receiver property lookup failure.
            }
          }
        } else if (uk === SK.ElementAccessExpression && u.expression) {
          const arrU = unwrapContainerExpr(u.expression);
          const elemKey =
            constEvalComputedKey(u.argumentExpression) ?? staticKeyTextOfNode(u.argumentExpression);
          const inspectContainerNode = (contU: AnyNode | undefined): void => {
            if (!contU) return;
            if (contU.kind === SK.ArrayLiteralExpression) {
              for (const el of (contU.elements ?? []) as AnyNode[]) {
                traceAstExpr(el, depth + 1, callDepthNeeded);
              }
            } else if (contU.kind === SK.ObjectLiteralExpression) {
              for (const pr of (contU.properties ?? []) as AnyNode[]) {
                if (elemKey !== undefined && staticMemberKeyName(pr) !== elemKey) continue;
                if (pr.kind === SK.PropertyAssignment && pr.initializer)
                  traceAstExpr(pr.initializer, depth + 1, callDepthNeeded);
                else if (
                  pr.kind === SK.ShorthandPropertyAssignment &&
                  checker.getShorthandAssignmentValueSymbol
                ) {
                  traceAstSym(
                    checker.getShorthandAssignmentValueSymbol(pr),
                    depth + 1,
                    callDepthNeeded,
                  );
                } else if (pr.kind === SK.GetAccessor) {
                  traceFnBodyReturns(pr, depth + 1, callDepthNeeded + 1);
                } else if (callDepthNeeded > 0 && pr.kind === SK.MethodDeclaration) {
                  traceFnBodyReturns(pr, depth + 1, callDepthNeeded);
                }
              }
            }
          };
          if (
            arrU?.kind === SK.ArrayLiteralExpression ||
            arrU?.kind === SK.ObjectLiteralExpression
          ) {
            inspectContainerNode(arrU);
          } else if (arrU?.kind === SK.Identifier) {
            try {
              const aSym = resolveAliasSymChk(checker.getSymbolAtLocation(arrU), checker);
              for (const adh of (aSym?.declarations ?? []) as AnyNode[]) {
                const adn = typeof adh.resolve === 'function' ? adh.resolve() : adh;
                if (adn?.kind === SK.VariableDeclaration && adn.initializer) {
                  inspectContainerNode(unwrapContainerExpr(adn.initializer));
                }
              }
            } catch {
              // Ignore optional container lookup failure.
            }
          }
        }
      }
    };
    try {
      traceAstExpr(ht.expression, 0, 0);
    } catch {
      // Keep exState.partial AST flow classes collected so far.
    }

    // (b) Transitive repo subclasses and (c) unconditional closed-world assignable repo classes.
    if (repoClassDescriptors.length > 0 && (bCtorT || bInstT) && activeProgram) {
      const targetInstTypes: AnyNode[] = [];
      const targetBaseSymIds = new Set<number>();
      const reqInstPropNames: string[] = [];
      const addTargetInst = (t: AnyNode | undefined): void => {
        if (!t || (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || t.isErrorType?.())
          return;
        if ((t.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
          const eff = effective(t, checker);
          if (eff && eff !== t) addTargetInst(eff);
          return;
        }
        if ((t.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
          for (const part of typesOf(t)) addTargetInst(part);
          return;
        }
        if (!targetInstTypes.some((x) => x === t || x.id === t.id)) targetInstTypes.push(t);
        const sym = resolveAliasSymChk(t.getSymbol?.(), checker);
        if (sym && typeof sym.id === 'number') targetBaseSymIds.add(sym.id);
      };
      addTargetInst(bInstT);
      const ctorCheckTargets: AnyNode[] = [];
      const addCtorTarget = (t: AnyNode | undefined): void => {
        if (!t || (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || t.isErrorType?.())
          return;
        if ((t.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
          const eff = effective(t, checker);
          if (eff && eff !== t) addCtorTarget(eff);
          return;
        }
        if ((t.flags & TypeFlags.Union) !== 0) {
          for (const p of typesOf(t)) addCtorTarget(p);
          return;
        }
        if (!ctorCheckTargets.some((x) => x === t || x.id === t.id)) ctorCheckTargets.push(t);
      };
      if (bCtorT) {
        addCtorTarget(bCtorT);
        for (const ct of ctorCheckTargets) {
          try {
            for (const cs of (checker.getSignaturesOfType(ct, SignatureKind.Construct) ??
              []) as AnyNode[]) {
              addTargetInst(checker.getReturnTypeOfSignature(cs));
            }
          } catch {
            // Ignore optional construct return inspection.
          }
        }
      }
      if (targetInstTypes.length === 1) {
        const t0 = targetInstTypes[0]!;
        try {
          for (const p of (checker.getPropertiesOfType(t0) ?? []) as AnyNode[]) {
            if (isBuiltinLibOnly((p.declarations ?? []) as AnyNode[])) continue;
            const pn = String(p.name);
            if (
              pn !== 'prototype' &&
              !pn.startsWith('__@') &&
              ((p.flags ?? 0) & SymbolFlags.Optional) === 0
            ) {
              reqInstPropNames.push(pn);
            }
            if (reqInstPropNames.length >= 16) break;
          }
        } catch {
          // Ignore optional required property pre-filter.
        }
      }
      const instHasTargetBase = (candInst: AnyNode): boolean => {
        if (!candInst || targetInstTypes.length === 0) return false;
        const q: AnyNode[] = [candInst];
        const visitedIds = new Set<number>();
        while (q.length > 0 && visitedIds.size < 32) {
          const cur = q.shift()!;
          const cid = typeof cur.id === 'number' ? cur.id : -1;
          if (cid >= 0) {
            if (visitedIds.has(cid)) continue;
            visitedIds.add(cid);
          }
          if (targetInstTypes.some((t) => t === cur || t.id === cur.id)) return true;
          const sym = resolveAliasSymChk(cur.getSymbol?.(), checker);
          if (sym && typeof sym.id === 'number' && targetBaseSymIds.has(sym.id)) return true;
          if (cur.isClassOrInterface?.() && checker.getBaseTypes) {
            try {
              for (const bt of (checker.getBaseTypes(cur) ?? []) as AnyNode[]) q.push(bt);
            } catch {
              // Ignore optional base traversal error.
            }
          }
        }
        return false;
      };
      const subSfPath = String(subNode?.getSourceFile?.()?.path ?? '');
      for (const wantRiskFirst of [true, false]) {
        for (const desc of repoClassDescriptors) {
          if (overflow) break;
          const isRiskDesc = desc.hasDirectRisk || desc.hasInheritedRisk;
          if (isRiskDesc !== wantRiskFirst) continue;
          if (subNode && desc.sfCanon === subSfPath && desc.nodeIndex === subNode.index) continue;
          const dKey = `${desc.sfCanon}:${desc.nodeIndex}`;
          if (seenKeys.has(dKey)) continue;
          if (
            !desc.hasExtends &&
            !desc.hasComputedMembers &&
            !desc.hasCtorReturn &&
            !desc.hasIndexOrGetAccessor &&
            !(
              desc.name &&
              (repoInterfaceDeclNames.has(desc.name) || repoMergedInterfaceNames.has(desc.name))
            ) &&
            reqInstPropNames.length > 0
          ) {
            if (!reqInstPropNames.every((rn) => desc.memberNames.has(rn))) continue;
          }
          const candCls = resolveClassDescNode(desc.sfCanon, desc.nodeIndex);
          if (!candCls) continue;
          const { ctorType: candCtorT, instTypes: candInstTypes } = resolveClassInstAndCtorTypes(
            candCls,
            checker,
            candCls.getSourceFile?.(),
          );
          let matches = candInstTypes.some((ci) => instHasTargetBase(ci));
          if (!matches && candCtorT && ctorCheckTargets.length > 0 && checker.isTypeAssignableTo) {
            try {
              matches = ctorCheckTargets.some((ct) =>
                Boolean(checker.isTypeAssignableTo(candCtorT, ct)),
              );
            } catch {
              matches = false;
            }
          }
          if (matches) pushCandCls(candCls);
        }
        if (overflow) break;
      }
    }
    if (htKey) {
      if (!htCache) {
        htCache = new Map();
        candidateBaseRefsByHtCache.set(checker, htCache);
      }
      const refs: { sfCanon: string; nodeIndex: number }[] = [];
      for (const dn of out) {
        const sfP = String(dn.getSourceFile?.()?.path ?? '');
        if (sfP && dn.index !== undefined)
          refs.push({ sfCanon: sfP, nodeIndex: dn.index as number });
      }
      if (htCache.size < 8192) htCache.set(htKey, { refs, overflow });
    }
    return { classes: out, overflow };
  };

  const computedKeyDomainMatchesIndexInfo = (
    domain: ComputedKeyDomain,
    idxInfo: AnyNode,
  ): boolean => {
    const kFlags = idxInfo?.keyType?.flags ?? 0;
    if ((kFlags & TypeFlags.NumberLike) !== 0) return domain.matchesNumIdx;
    if ((kFlags & TypeFlags.ESSymbolLike) !== 0) return domain.matchesSymIdx;
    return domain.matchesStrIdx;
  };

  const computedKeyDomainMatchesPropName = (domain: ComputedKeyDomain, pName: string): boolean => {
    if (domain.exactKeys.has(pName)) return true;
    if (!domain.isDynamic) return false;
    if (pName.startsWith('__@')) return domain.dynMatchesSymProps;
    if (isCanonicalNumericPropertyName(pName)) return domain.dynMatchesNumProps;
    return domain.dynMatchesNonNumStrProps;
  };

  const computedKeyDomainsOverlap = (a: ComputedKeyDomain, b: ComputedKeyDomain): boolean => {
    for (const ak of a.exactKeys) {
      if (computedKeyDomainMatchesPropName(b, ak)) return true;
    }
    for (const bk of b.exactKeys) {
      if (computedKeyDomainMatchesPropName(a, bk)) return true;
    }
    if (!a.isDynamic || !b.isDynamic) return false;
    return (
      (a.dynMatchesSymProps && b.dynMatchesSymProps) ||
      (a.dynMatchesNumProps && b.dynMatchesNumProps) ||
      (a.dynMatchesNonNumStrProps && b.dynMatchesNonNumStrProps)
    );
  };

  const analyzeComputedKeyDomain = (
    keyExpr: AnyNode | undefined,
    checker: AnyNode,
  ): ComputedKeyDomain => {
    const exactKeys = new Set<string>();
    const res: ComputedKeyDomain = {
      exactKeys,
      isDynamic: false,
      matchesNumIdx: false,
      matchesStrIdx: false,
      matchesSymIdx: false,
      dynMatchesNumProps: false,
      dynMatchesNonNumStrProps: false,
      dynMatchesSymProps: false,
    };
    const exact = constEvalComputedKey(keyExpr);
    if (exact !== undefined) {
      exactKeys.add(exact);
      res.matchesNumIdx = isCanonicalNumericPropertyName(exact);
      res.matchesStrIdx = true;
      return res;
    }
    const markAllDynamic = (includeSym: boolean): void => {
      res.isDynamic = true;
      res.matchesStrIdx = true;
      res.matchesNumIdx = true;
      res.dynMatchesNumProps = true;
      res.dynMatchesNonNumStrProps = true;
      if (includeSym) {
        res.matchesSymIdx = true;
        res.dynMatchesSymProps = true;
      }
    };
    if (!keyExpr) {
      markAllDynamic(false);
      return res;
    }
    try {
      const kt = checker.getTypeAtLocation(keyExpr);
      if (!kt) {
        markAllDynamic(false);
        return res;
      }
      const arms: AnyNode[] =
        (kt.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0 ? typesOf(kt) : [kt];
      if (arms.length > 64) {
        markAllDynamic(true);
        return res;
      }
      for (const arm of arms) {
        const fl = arm?.flags ?? 0;
        if ((fl & TypeFlags.StringLiteral) !== 0) {
          const sk = String(arm.value ?? '');
          exactKeys.add(sk);
          res.matchesStrIdx = true;
          if (isCanonicalNumericPropertyName(sk)) res.matchesNumIdx = true;
        } else if ((fl & TypeFlags.NumberLiteral) !== 0) {
          const ns = String(arm.value);
          exactKeys.add(ns);
          res.matchesNumIdx = true;
          res.matchesStrIdx = true;
        } else if ((fl & TypeFlags.UniqueESSymbol) !== 0) {
          const escName =
            arm.symbol?.escapedName ?? checker.getSymbolAtLocation?.(keyExpr)?.escapedName;
          if (typeof escName === 'string' && escName.startsWith('__@')) {
            exactKeys.add(escName);
            res.matchesSymIdx = true;
          } else {
            res.isDynamic = true;
            res.matchesSymIdx = true;
            res.dynMatchesSymProps = true;
          }
        } else if ((fl & TypeFlags.ESSymbolLike) !== 0) {
          res.isDynamic = true;
          res.matchesSymIdx = true;
          res.dynMatchesSymProps = true;
        } else if ((fl & TypeFlags.NumberLike) !== 0) {
          res.isDynamic = true;
          res.matchesNumIdx = true;
          res.matchesStrIdx = true;
          res.dynMatchesNumProps = true;
        } else if ((fl & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) {
          markAllDynamic(true);
        } else {
          markAllDynamic(false);
        }
      }
    } catch {
      markAllDynamic(true);
    }
    if (exactKeys.size === 0 && !res.isDynamic) {
      markAllDynamic(false);
    }
    return res;
  };

  const directComputedMembersByAstCache = new WeakMap<AnyNode, AnyNode[] | null>();
  const getDirectComputedMembers = (containerNode: AnyNode): AnyNode[] | null => {
    if (!containerNode || typeof containerNode !== 'object') return null;
    const hit = directComputedMembersByAstCache.get(containerNode);
    if (hit !== undefined) return hit;
    const rawMembers = (containerNode.members ?? containerNode.properties ?? []) as AnyNode[];
    const out = rawMembers.filter((m) => m?.name?.kind === SK.ComputedPropertyName);
    const cached = out.length > 0 ? out : null;
    directComputedMembersByAstCache.set(containerNode, cached);
    return cached;
  };

  const collectLateBoundComputedMembers = (
    ownerType: AnyNode | undefined,
    explicitIsStatic: boolean | null,
    includeAncestors: boolean,
    checker: AnyNode,
    ownerTpMap?: TpSubstMap | null,
    explicitContainers?: AnyNode[] | null,
    outOverflow?: { overflow: boolean },
  ): LateBoundComputedMember[] => {
    const hasExplicit = Boolean(explicitContainers && explicitContainers.length > 0);
    if (!ownerType && !hasExplicit) return [];
    if (ownerType && !hasExplicit) {
      const oSym = ownerType.getSymbol?.();
      if (
        oSym &&
        isBuiltinLibOnly((oSym.declarations ?? []) as AnyNode[]) &&
        ((oSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0
      ) {
        return [];
      }
    }
    const out: LateBoundComputedMember[] = [];
    const visitedContainers = new Set<string>();
    const queue: {
      container: AnyNode;
      isStatic: boolean | null;
      declOwnerT: AnyNode | undefined;
      tpMap: TpSubstMap | null;
    }[] = [];
    const symStaticGuess = (
      part: AnyNode,
      clsSym: AnyNode | undefined,
      clsNode: AnyNode,
    ): boolean => {
      if (explicitIsStatic !== null) return explicitIsStatic;
      if (clsSym) {
        try {
          const instT = checker.getDeclaredTypeOfSymbol?.(clsSym);
          const tgtT = part?.isTypeReference?.() ? part.getTarget?.() : undefined;
          if (part === instT || (instT && tgtT === instT)) return false;
          const ctorT = checker.getTypeOfSymbol?.(clsSym);
          if (ctorT && (part === ctorT || part.id === ctorT.id)) return true;
        } catch {
          // Ignore optional symbol class static/instance guess failure.
        }
      }
      if (part) {
        try {
          for (const cs of (checker.getSignaturesOfType(part, SignatureKind.Construct) ??
            []) as AnyNode[]) {
            const cdh = cs?.declaration;
            const cd = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
            if (cd === clsNode || cd?.parent === clsNode) return true;
          }
        } catch {
          // Ignore construct signature inspection failure.
        }
      }
      return false;
    };
    const enqueueContainer = (
      rawNode: AnyNode | undefined,
      isStatic: boolean | null,
      declOwnerT: AnyNode | undefined,
      tpMap: TpSubstMap | null,
    ): void => {
      const dn = rawNode && typeof rawNode.resolve === 'function' ? rawNode.resolve() : rawNode;
      if (!dn) return;
      const k = dn.kind as number;
      if (
        k !== SK.ClassDeclaration &&
        k !== SK.ClassExpression &&
        k !== SK.ObjectLiteralExpression &&
        k !== SK.InterfaceDeclaration &&
        k !== SK.TypeLiteral
      ) {
        return;
      }
      const effStatic = k === SK.ClassDeclaration || k === SK.ClassExpression ? isStatic : null;
      const sfP = String(dn.getSourceFile?.()?.path ?? '');
      const key = `${sfP}:${String(dn.index ?? '')}:${effStatic === null ? 'n' : effStatic ? 's' : 'i'}`;
      if (visitedContainers.has(key)) return;
      if (visitedContainers.size >= 256) {
        if (outOverflow) outOverflow.overflow = true;
        return;
      }
      visitedContainers.add(key);
      queue.push({ container: dn, isStatic: effStatic, declOwnerT, tpMap });
    };
    const seedFromType = (part: AnyNode | undefined, baseTp: TpSubstMap | null): void => {
      if (!part || (part.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0) return;
      if ((part.flags & TypeFlags.Intersection) !== 0) {
        for (const subPart of typesOf(part)) seedFromType(subPart, baseTp);
        return;
      }
      const partTp = collectOwnerTpMap(part, checker);
      const effTp = baseTp || partTp ? mergeTpMaps(baseTp, partTp) : null;
      let sym = part.getSymbol?.();
      if (sym && ((sym.flags ?? 0) & SymbolFlags.Alias) !== 0) {
        try {
          sym = checker.getAliasedSymbol(sym) ?? sym;
        } catch {
          // Keep original symbol when alias lookup fails.
        }
      }
      if (sym && !isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[])) {
        for (const dh of (sym.declarations ?? []) as AnyNode[]) {
          const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
          if (!dn) continue;
          if (dn.kind === SK.ClassDeclaration || dn.kind === SK.ClassExpression) {
            const isSt = symStaticGuess(part, sym, dn);
            const refT = isSt
              ? checker.getTypeOfSymbol?.(sym)
              : (checker.getDeclaredTypeOfSymbol?.(sym) ?? part);
            enqueueContainer(dn, isSt, refT ?? part, effTp ?? null);
          } else {
            enqueueContainer(dn, null, part, effTp ?? null);
          }
        }
      }
      if (part.isTypeReference?.()) {
        const tgt = part.getTarget?.();
        if (tgt && tgt !== part) {
          let tSym = tgt.getSymbol?.();
          if (tSym && ((tSym.flags ?? 0) & SymbolFlags.Alias) !== 0) {
            try {
              tSym = checker.getAliasedSymbol(tSym) ?? tSym;
            } catch {
              // Keep target symbol.
            }
          }
          for (const dh of (tSym?.declarations ?? []) as AnyNode[]) {
            const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
            if (dn && (dn.kind === SK.ClassDeclaration || dn.kind === SK.ClassExpression)) {
              enqueueContainer(dn, false, tgt, effTp ?? null);
            }
          }
        }
      }
      try {
        for (const cs of (checker.getSignaturesOfType(part, SignatureKind.Construct) ??
          []) as AnyNode[]) {
          const cdh = cs?.declaration;
          const cd = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
          const clsD = cd?.kind === SK.Constructor ? cd.parent : cd;
          if (clsD && (clsD.kind === SK.ClassDeclaration || clsD.kind === SK.ClassExpression)) {
            enqueueContainer(clsD, true, part, effTp ?? null);
          }
        }
      } catch {
        // Ignore optional construct decl inspection error.
      }
    };
    if (hasExplicit) {
      for (const ec of explicitContainers!) {
        enqueueContainer(ec, explicitIsStatic, ownerType, ownerTpMap ?? null);
      }
    }
    if (ownerType) seedFromType(ownerType, ownerTpMap ?? null);
    while (queue.length > 0) {
      const { container, isStatic, declOwnerT, tpMap: curTp } = queue.shift()!;
      const compMembers = getDirectComputedMembers(container);
      if (compMembers) {
        let effectiveDeclOwnerT = declOwnerT;
        if (!effectiveDeclOwnerT) {
          try {
            effectiveDeclOwnerT = checker.getTypeAtLocation(container);
          } catch {
            effectiveDeclOwnerT = undefined;
          }
        }
        for (const m of compMembers) {
          if (isStatic === true && !hasModifier(m, SK.StaticKeyword)) continue;
          if (isStatic === false && hasModifier(m, SK.StaticKeyword)) continue;
          if (findOwnerPropSymAnyFile(effectiveDeclOwnerT, m, checker)) continue;
          const mk = m.kind as number;
          if (
            mk !== SK.GetAccessor &&
            mk !== SK.SetAccessor &&
            mk !== SK.MethodDeclaration &&
            mk !== SK.MethodSignature &&
            mk !== SK.PropertyDeclaration &&
            mk !== SK.PropertyAssignment &&
            mk !== SK.PropertySignature
          ) {
            continue;
          }
          const domain = analyzeComputedKeyDomain(m.name?.expression, checker);
          let readType: AnyNode | undefined;
          const writeTypes: AnyNode[] = [];
          let isMethod = false;
          let isReadonly = false;
          try {
            if (mk === SK.GetAccessor) {
              isReadonly = true;
              const gSig = checker.getSignatureFromDeclaration?.(m);
              const rawR =
                (gSig ? checker.getReturnTypeOfSignature(gSig) : undefined) ??
                (m.type ? checker.getTypeFromTypeNode?.(m.type) : undefined) ??
                checker.getTypeAtLocation(m);
              readType = rawR ? (resolveTp(rawR, curTp) ?? rawR) : undefined;
            } else if (mk === SK.SetAccessor) {
              const sSig = checker.getSignatureFromDeclaration?.(m);
              let rawW =
                sSig && ((sSig.parameters?.length ?? 0) > 0 || sSig.hasRestParameter)
                  ? checker.getParameterType?.(sSig, 0)
                  : undefined;
              if (!rawW && m.parameters?.[0]) {
                rawW =
                  (m.parameters[0].type
                    ? checker.getTypeFromTypeNode?.(m.parameters[0].type)
                    : undefined) ?? checker.getTypeAtLocation(m.parameters[0]);
              }
              const wResolved = rawW ? (resolveTp(rawW, curTp) ?? rawW) : undefined;
              if (wResolved) writeTypes.push(wResolved);
            } else if (mk === SK.MethodDeclaration || mk === SK.MethodSignature) {
              isMethod = true;
              isReadonly = true;
              const rawM = checker.getTypeAtLocation(m);
              readType = rawM ? (resolveTp(rawM, curTp) ?? rawM) : undefined;
            } else {
              isReadonly = hasModifier(m, SK.ReadonlyKeyword);
              const rawP =
                (m.type ? checker.getTypeFromTypeNode?.(m.type) : undefined) ??
                checker.getTypeAtLocation(m) ??
                (m.initializer ? checker.getTypeAtLocation(m.initializer) : undefined);
              const pResolved = rawP ? (resolveTp(rawP, curTp) ?? rawP) : undefined;
              readType = pResolved;
              if (!isReadonly && pResolved) writeTypes.push(pResolved);
            }
          } catch {
            continue;
          }
          out.push({
            decl: m,
            kind: mk,
            domain,
            isMethod,
            isReadonly,
            readType,
            writeTypes,
            tpMap: curTp,
          });
        }
      }
      if (
        includeAncestors &&
        (container.kind === SK.ClassDeclaration || container.kind === SK.ClassExpression)
      ) {
        for (const hc of (container.heritageClauses ?? []) as AnyNode[]) {
          if (hc.token !== SK.ExtendsKeyword) continue;
          for (const ht of (hc.types ?? []) as AnyNode[]) {
            try {
              if (isStatic) {
                if (!ht.expression) continue;
                const bCtorT = checker.getTypeAtLocation(ht.expression);
                if (bCtorT) seedFromType(bCtorT, null);
                const candStaticRes = resolveCandidateRuntimeBaseClasses(
                  ht,
                  container,
                  bCtorT,
                  undefined,
                  checker,
                );
                if (candStaticRes.overflow && outOverflow) outOverflow.overflow = true;
                for (const candCls of candStaticRes.classes) {
                  const { ctorType: candCtorT } = resolveClassInstAndCtorTypes(
                    candCls,
                    checker,
                    candCls.getSourceFile?.(),
                  );
                  enqueueContainer(candCls, true, candCtorT ?? bCtorT, null);
                }
              } else {
                const bInstT = checker.getTypeFromTypeNode?.(ht);
                if (
                  bInstT &&
                  (bInstT.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
                  !bInstT.isErrorType?.()
                ) {
                  seedFromType(bInstT, curTp);
                }
                const bCtorT = ht.expression ? checker.getTypeAtLocation(ht.expression) : undefined;
                if (bCtorT) {
                  for (const cs of (checker.getSignaturesOfType(bCtorT, SignatureKind.Construct) ??
                    []) as AnyNode[]) {
                    const rInst = checker.getReturnTypeOfSignature(cs);
                    if (rInst && !rInst.isErrorType?.()) seedFromType(rInst, curTp);
                    const cdh = cs?.declaration;
                    const cd = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
                    const clsD = cd?.kind === SK.Constructor ? cd.parent : cd;
                    if (
                      clsD &&
                      (clsD.kind === SK.ClassDeclaration || clsD.kind === SK.ClassExpression)
                    ) {
                      enqueueContainer(clsD, false, rInst ?? undefined, curTp);
                    }
                  }
                }
                const candInstRes = resolveCandidateRuntimeBaseClasses(
                  ht,
                  container,
                  bCtorT,
                  bInstT,
                  checker,
                );
                if (candInstRes.overflow && outOverflow) outOverflow.overflow = true;
                for (const candCls of candInstRes.classes) {
                  const { instType: candInstT } = resolveClassInstAndCtorTypes(
                    candCls,
                    checker,
                    candCls.getSourceFile?.(),
                  );
                  const candTp = mergeTpMaps(
                    curTp,
                    candInstT ? collectOwnerTpMap(candInstT, checker) : null,
                  );
                  enqueueContainer(candCls, false, candInstT ?? bInstT, candTp);
                }
              }
            } catch {
              // Ignore optional ancestor computed-member lookup failure.
            }
          }
        }
      }
    }
    return out;
  };

  const srcBridgeCache = new Map<number, SrcBridgeEntry | null>();
  const computeSrcBridgeInfo = (
    given: AnyNode,
    checker: AnyNode,
    depth: number,
    inProgress: Set<number>,
    tpMap?: TpSubstMap | null,
  ): { entry: SrcBridgeEntry | null; hitCycle: boolean } => {
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const eff = effectiveWithTp(given, checker, tpMap);
    if (!eff || depth >= 64 || !(eff.flags & SHAPED)) return { entry: null, hitCycle: false };
    if (!hasTpMap) {
      const cached = srcBridgeCache.get(eff.id);
      if (cached !== undefined) return { entry: cached, hitCycle: false };
    }
    if (inProgress.has(eff.id)) return { entry: null, hitCycle: true };
    inProgress.add(eff.id);
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms, 0, tpMap);
    if (arms.length === 0) {
      inProgress.delete(eff.id);
      if (!hasTpMap) srcBridgeCache.set(eff.id, null);
      return { entry: null, hitCycle: false };
    }
    const directRootProps = new Map<string, { sk: StdlibSpecialKind; propType: AnyNode }>();
    const nestedBridgeProps = new Map<string, AnyNode>();
    const setterWriteProps = new Map<string, SetWriteEntry[]>();
    const bridgeTypeArgs: SrcBridgeTypeArg[] = [];
    const bridgeIndexTypes: SrcBridgeIndexEntry[] = [];
    let isArrayOrTuple = false;
    let hasCallSigs = false;
    let hasConstructSigs = false;
    let predHazard: StdlibSpecialKind | null = null;
    let hasRepoPred = false;
    let hasNonAnyBridge = false;
    let hasAnyBridge = false;
    let hasMutSlotCap = false;
    let hasCallableCap = false;
    let hasLateComputedMembers = false;
    let sawCycle = false;
    try {
      for (const arm of arms) {
        if ((arm.flags & TypeFlags.Intersection) !== 0) {
          for (const part of typesOf(arm)) {
            const sub = computeSrcBridgeInfo(part, checker, depth + 1, inProgress, tpMap);
            if (sub.hitCycle) sawCycle = true;
            if (sub.entry !== null) {
              for (const [pk, pv] of sub.entry.directRootProps) {
                if (!directRootProps.has(pk)) directRootProps.set(pk, pv);
              }
              for (const [nk, nv] of sub.entry.nestedBridgeProps) {
                if (!nestedBridgeProps.has(nk)) nestedBridgeProps.set(nk, nv);
              }
              if (sub.entry.setterWriteProps) {
                for (const [skKey, swList] of sub.entry.setterWriteProps) {
                  const curList = setterWriteProps.get(skKey) ?? [];
                  for (const wt of swList) {
                    if (
                      !curList.some(
                        (x) =>
                          (x.writeType === wt.writeType ||
                            (typeof x.writeType.id === 'number' &&
                              x.writeType.id === wt.writeType.id)) &&
                          x.tpMap === wt.tpMap,
                      )
                    ) {
                      curList.push(wt);
                    }
                  }
                  setterWriteProps.set(skKey, curList);
                }
              }
              for (const bta of sub.entry.bridgeTypeArgs) {
                if (
                  !bridgeTypeArgs.some(
                    (x) => x.index === bta.index && x.argType.id === bta.argType.id,
                  )
                ) {
                  bridgeTypeArgs.push(bta);
                }
              }
              for (const bit of sub.entry.bridgeIndexTypes) {
                if (!bridgeIndexTypes.some((x) => x.valueType.id === bit.valueType.id)) {
                  bridgeIndexTypes.push(bit);
                }
              }
              if (sub.entry.isArrayOrTuple) isArrayOrTuple = true;
              if (sub.entry.hasCallSigs) hasCallSigs = true;
              if (sub.entry.hasConstructSigs) hasConstructSigs = true;
              if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
              if (sub.entry.hasAnyBridge) hasAnyBridge = true;
              if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
              if (sub.entry.hasCallableCap) hasCallableCap = true;
              if (sub.entry.hasRepoPred) hasRepoPred = true;
              if (sub.entry.hasLateComputedMembers) hasLateComputedMembers = true;
              if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
            }
          }
        }
        const aSym = arm.getSymbol?.();
        const aSymName = String(aSym?.name ?? '');
        const isOutsideSym = Boolean(aSym && outsideOnly((aSym.declarations ?? []) as AnyNode[]));
        const isBuiltinSym = Boolean(
          aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]),
        );
        if (
          isBuiltinSym &&
          (aSymName === 'Function' ||
            aSymName === 'CallableFunction' ||
            aSymName === 'NewableFunction')
        ) {
          hasCallSigs = true;
          hasNonAnyBridge = true;
        }
        const armIsArrOrTup = Boolean(
          isTupleOrTupleRef(arm) ||
            (isBuiltinSym && (aSymName === 'Array' || aSymName === 'ReadonlyArray')),
        );
        if (armIsArrOrTup) isArrayOrTuple = true;
        const armIsMutCollection = Boolean(
          (armIsArrOrTup && checker.getPropertyOfType(arm, 'push')) ||
            (isBuiltinSym && isMutableBuiltinSink(aSymName)),
        );
        if (
          arm.isTypeReference?.() ||
          arm.isTupleType?.() ||
          (arm.aliasTypeArguments?.length ?? 0) > 0
        ) {
          let tArgs: AnyNode[] = [];
          try {
            if (arm.isTypeReference?.() || arm.isTupleType?.())
              tArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
            if (tArgs.length === 0 && (arm.aliasTypeArguments?.length ?? 0) > 0) {
              tArgs = (arm.getAliasTypeArguments?.() ?? []) as AnyNode[];
            }
          } catch {
            tArgs = [];
          }
          const armContainerGroup = isBuiltinSym ? builtinContainerGroup(aSymName) : null;
          if (tArgs.length > 64) {
            hasNonAnyBridge = true;
          }
          for (let ai = 0; ai < Math.min(tArgs.length, 64); ai++) {
            const rawTa = tArgs[ai]!;
            const ta = resolveTp(rawTa, tpMap) ?? rawTa;
            const isIterContraOrInvArg =
              (armContainerGroup === 'iter' || armContainerGroup === 'aiter') &&
              (ai === 1 || ai === 2);
            const taSk = classifyStdlibType(ta, false, checker);
            if (taSk && isStdlibRootKind(taSk)) {
              bridgeTypeArgs.push({ index: ai, argType: ta, sk: taSk });
              hasNonAnyBridge = true;
              if (armIsMutCollection) hasMutSlotCap = true;
            } else if ((ta.flags & TypeFlags.Any) !== 0) {
              bridgeTypeArgs.push({ index: ai, argType: ta, sk: null });
              hasAnyBridge = true;
            } else if ((ta.flags & SHAPED_OR_DEFERRED) !== 0) {
              if (isIterContraOrInvArg) {
                bridgeTypeArgs.push({ index: ai, argType: ta, sk: null });
                hasNonAnyBridge = true;
              } else {
                const sub = computeSrcBridgeInfo(ta, checker, depth + 1, inProgress, tpMap);
                if (sub.hitCycle) sawCycle = true;
                if (sub.entry !== null) {
                  bridgeTypeArgs.push({ index: ai, argType: ta, sk: null });
                  if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
                  if (sub.entry.hasAnyBridge) hasAnyBridge = true;
                  if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
                  if (sub.entry.hasCallableCap) hasCallableCap = true;
                  if (sub.entry.hasRepoPred) hasRepoPred = true;
                  if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
                  if (
                    armIsMutCollection &&
                    !hasMutSlotCap &&
                    findForgedTargetHook &&
                    findForgedTargetHook(ta, checker, tpMap) !== null
                  ) {
                    hasMutSlotCap = true;
                  }
                } else if (
                  armIsMutCollection &&
                  findForgedTargetHook &&
                  findForgedTargetHook(ta, checker, tpMap) !== null
                ) {
                  bridgeTypeArgs.push({ index: ai, argType: ta, sk: null });
                  hasMutSlotCap = true;
                }
              }
            }
          }
        }
        let callSigs: AnyNode[] = [];
        let ctorSigs: AnyNode[] = [];
        let mayHaveCall = !isBuiltinSym || (aSym.flags & SymbolFlags.Interface) === 0;
        let mayHaveConstruct = mayHaveCall;
        if (mayHaveCall && aSym && !isOutsideSym) {
          const symDecls = (aSym.declarations ?? []) as AnyNode[];
          const sFlags = aSym.flags as number;
          if (
            (arm.isClassOrInterface?.() &&
              (sFlags & SymbolFlags.Class) !== 0 &&
              (sFlags & SymbolFlags.Interface) === 0) ||
            ((sFlags & SymbolFlags.ObjectLiteral) !== 0 &&
              (sFlags & (SymbolFlags.Function | SymbolFlags.Method | SymbolFlags.Signature)) ===
                0) ||
            (symDecls.length > 0 &&
              symDecls.every(
                (h) => h.kind === SK.MappedType || h.kind === SK.ObjectLiteralExpression,
              ))
          ) {
            mayHaveCall = false;
            mayHaveConstruct = false;
          } else if (
            symDecls.length > 0 &&
            (sFlags & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
            (sFlags & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0
          ) {
            if (symDecls.every((h) => nonCallContainerKeys.has(`${h.path}:${h.index}`))) {
              mayHaveCall = false;
            }
            if (symDecls.every((h) => nonCtorContainerKeys.has(`${h.path}:${h.index}`))) {
              mayHaveConstruct = false;
            }
          } else if (
            (sFlags & (SymbolFlags.Function | SymbolFlags.Method)) !== 0 &&
            (sFlags & ~(SymbolFlags.Function | SymbolFlags.Method)) === 0 &&
            symDecls.length > 0 &&
            symDecls.every((h) => !/\.[cm]?jsx?$/i.test(String(h.path)))
          ) {
            mayHaveConstruct = false;
          }
        }
        if (mayHaveCall && isOutsideSym && aSym) {
          const outDecls = (aSym.declarations ?? []) as AnyNode[];
          if (outDecls.length > 0 && outDecls.every((h) => h.kind === SK.MappedType)) {
            mayHaveCall = false;
            mayHaveConstruct = false;
          }
        }
        if (mayHaveCall) {
          callSigs = (checker.getSignaturesOfType(arm, SignatureKind.Call) ?? []) as AnyNode[];
          if (exState.repoDeclaresCustomCallApplyBind && callSigs.length > 0) {
            hasCallSigs = true;
            hasCallableCap = true;
          }
          for (const cs of callSigs) {
            const csDeclH = cs.declaration;
            const csKey = csDeclH ? `${csDeclH.path}:${csDeclH.index}` : '';
            if (!isBuiltinSym && (!csDeclH || !nonPredSigKeys.has(csKey))) {
              const predRes = evalSigUserPred(cs, checker);
              if (predRes.hasRepoPred) {
                hasRepoPred = true;
                hasNonAnyBridge = true;
              }
              if (!predHazard && predRes.hazard) {
                predHazard = predRes.hazard;
                hasNonAnyBridge = true;
              }
            }
            if (csKey && primOnlySigKeys.has(csKey)) {
              continue;
            }
            const paramsMayBridge =
              cs.thisParameter !== undefined ||
              cs.hasRestParameter ||
              ((cs.parameters?.length ?? 0) > 0 && !(csKey && primOnlyParamsSigKeys.has(csKey)));
            if (paramsMayBridge) {
              hasCallSigs = true;
              hasNonAnyBridge = true;
            } else {
              const rawRet = checker.getReturnTypeOfSignature(cs);
              const ret = resolveTp(rawRet, tpMap);
              if (ret) {
                const rSk = classifyStdlibType(ret, false, checker);
                if (rSk && isStdlibRootKind(rSk)) {
                  hasCallSigs = true;
                  hasNonAnyBridge = true;
                } else if ((ret.flags & TypeFlags.Any) !== 0) {
                  hasCallSigs = true;
                  hasAnyBridge = true;
                } else if ((ret.flags & SHAPED_OR_DEFERRED) !== 0) {
                  const sub = computeSrcBridgeInfo(ret, checker, depth + 1, inProgress, tpMap);
                  if (sub.hitCycle) sawCycle = true;
                  if (sub.entry !== null && !bridgeIsCallableCapOnly(sub.entry)) {
                    hasCallSigs = true;
                    if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
                    if (sub.entry.hasAnyBridge) hasAnyBridge = true;
                    if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
                    if (sub.entry.hasRepoPred) hasRepoPred = true;
                    if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
                  }
                }
              }
            }
          }
        }
        if (mayHaveConstruct) {
          ctorSigs = (checker.getSignaturesOfType(arm, SignatureKind.Construct) ?? []) as AnyNode[];
          if (exState.repoDeclaresCustomCallApplyBind && ctorSigs.length > 0) {
            hasConstructSigs = true;
            hasCallableCap = true;
          }
          for (const ks of ctorSigs) {
            if (ks.hasRestParameter || (ks.parameters?.length ?? 0) > 0) {
              hasConstructSigs = true;
              hasNonAnyBridge = true;
            }
            const rawRet = checker.getReturnTypeOfSignature(ks);
            const ret = resolveTp(rawRet, tpMap);
            if (ret) {
              const rSk = classifyStdlibType(ret, false, checker);
              if (rSk && isStdlibRootKind(rSk)) {
                hasConstructSigs = true;
                hasNonAnyBridge = true;
              } else if ((ret.flags & TypeFlags.Any) !== 0) {
                hasConstructSigs = true;
                hasAnyBridge = true;
              } else if ((ret.flags & SHAPED_OR_DEFERRED) !== 0) {
                const sub = computeSrcBridgeInfo(ret, checker, depth + 1, inProgress, tpMap);
                if (sub.hitCycle) sawCycle = true;
                if (sub.entry !== null && !bridgeIsCallableCapOnly(sub.entry)) {
                  hasConstructSigs = true;
                  if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
                  if (sub.entry.hasAnyBridge) hasAnyBridge = true;
                  if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
                  if (sub.entry.hasRepoPred) hasRepoPred = true;
                  if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
                }
              }
            }
          }
        }
        if (
          armIsArrOrTup ||
          (callSigs.length > 0 &&
            ctorSigs.length === 0 &&
            (aSym?.flags === SymbolFlags.Function ||
              aSym?.flags === SymbolFlags.Signature ||
              aSym?.flags === SymbolFlags.Method) &&
            !expandoFnCandidateNames.has(aSymName))
        ) {
          continue;
        }
        const armContainerGrp = isBuiltinSym ? builtinContainerGroup(aSymName) : null;
        const armIsParamBuiltin = isBuiltinSym && !isUnparameterizedBuiltinInterface(arm, checker);
        const armIsMapped = (arm.aliasTypeArguments?.length ?? 0) > 0;
        const allRawProps = (checker.getPropertiesOfType(arm) ?? []) as AnyNode[];
        if (allRawProps.length > 2048 && !isBuiltinSym) {
          hasNonAnyBridge = true;
        }
        const rawProps = allRawProps.slice(0, 2048);
        const props = rawProps.filter((pSym) => {
          if (!isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) return true;
          const pn = String(pSym.name);
          if (STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(pn)) return true;
          if (
            !BUILTIN_UNIVERSAL_SKIP_PROPS.has(pn) &&
            !BUILTIN_FUNCTION_SKIP_PROPS.has(pn) &&
            !pn.startsWith('__@hasInstance')
          ) {
            const symMapped = armIsMapped || ((pSym.checkFlags ?? 0) & 262144) !== 0;
            if (symMapped) return true;
            if (
              armIsParamBuiltin &&
              armContainerGrp === null &&
              (((pSym.flags ?? 0) & SymbolFlags.Method) === 0 || bridgeTypeArgs.length > 0)
            ) {
              return true;
            }
          }
          if (!STDLIB_ANY_CARRIER_KEYS.has(pn)) return false;
          if (pn === 'toJSON' && (aSymName === 'Date' || aSymName === 'URL')) return false;
          if (
            pn === 'value' &&
            (aSymName.startsWith('HTML') ||
              aSymName.startsWith('SVG') ||
              aSymName.startsWith('CSS') ||
              aSymName === 'Attr' ||
              aSymName === 'DOMTokenList' ||
              aSymName === 'RadioNodeList')
          ) {
            return false;
          }
          if (
            pn === 'data' &&
            (aSymName === 'Text' ||
              aSymName === 'Comment' ||
              aSymName === 'CharacterData' ||
              aSymName === 'ImageData')
          ) {
            return false;
          }
          return true;
        });
        if (props.length > 0) {
          const pTypes = safeBatchSymbolTypes(checker, props);
          for (let pi = 0; pi < props.length; pi++) {
            const pSym = props[pi]!;
            const rawPt = pTypes[pi];
            if (!rawPt) continue;
            const pt = resolveTp(rawPt, tpMap) ?? rawPt;
            const pName = String(pSym.name);
            const symDeclsList = (pSym.declarations ?? []) as AnyNode[];
            const symIsBuiltinProp = isBuiltinLibOnly(symDeclsList);
            const isMappedOrTrackedBuiltin =
              armIsMapped ||
              ((pSym.checkFlags ?? 0) & 262144) !== 0 ||
              (armIsParamBuiltin && armContainerGrp === null && bridgeTypeArgs.length > 0);
            const isAnyOnlyBuiltinMethod =
              (pSym.flags & SymbolFlags.Method) !== 0 &&
              symIsBuiltinProp &&
              !isMappedOrTrackedBuiltin &&
              !STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(pName);
            const propIsMutableRepo =
              (pSym.flags &
                (SymbolFlags.Method | SymbolFlags.GetAccessor | SymbolFlags.SetAccessor)) ===
                0 && !propSymIsReadonlyFast(pSym);
            if (!symIsBuiltinProp && ((pSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0) {
              const writeEntries = getSetAccessorWriteEntries(arm, pSym, checker);
              const relevantWriteEntries: SetWriteEntry[] = [];
              for (const wEntry of writeEntries) {
                const mergedWTp = mergeTpMaps(tpMap, wEntry.tpMap);
                const wPt = resolveTp(wEntry.writeType, mergedWTp) ?? wEntry.writeType;
                if (!wPt || (wPt.flags & (SHAPED_OR_DEFERRED | TypeFlags.Any)) === 0) continue;
                const unmappedFree = collectUnmappedFreeTps(wPt, mergedWTp, checker);
                const hasUnmappedTp = unmappedFree.overflow || unmappedFree.ids.size > 0;
                const wSub = computeSrcBridgeInfo(wPt, checker, depth + 1, inProgress, mergedWTp);
                if (wSub.hitCycle) sawCycle = true;
                const isStdRoot = (() => {
                  const sk = classifyStdlibType(wPt, false, checker);
                  return Boolean(sk && isStdlibRootKind(sk));
                })();
                if (
                  isStdRoot ||
                  (wPt.flags & TypeFlags.Any) !== 0 ||
                  wSub.entry !== null ||
                  hasUnmappedTp ||
                  (findForgedTargetHook && findForgedTargetHook(wPt, checker, mergedWTp) !== null)
                ) {
                  relevantWriteEntries.push({ writeType: wPt, tpMap: mergedWTp });
                  hasNonAnyBridge = true;
                  hasMutSlotCap = true;
                }
              }
              if (relevantWriteEntries.length > 0) {
                const prevList = setterWriteProps.get(pName) ?? [];
                for (const wt of relevantWriteEntries) {
                  if (
                    !prevList.some(
                      (x) =>
                        (x.writeType === wt.writeType ||
                          (typeof x.writeType.id === 'number' &&
                            x.writeType.id === wt.writeType.id)) &&
                        x.tpMap === wt.tpMap,
                    )
                  ) {
                    prevList.push(wt);
                  }
                }
                setterWriteProps.set(pName, prevList);
              }
            }
            const pSk = classifyStdlibType(pt, false, checker);
            if (pSk && isStdlibRootKind(pSk)) {
              directRootProps.set(pName, { sk: pSk, propType: pt });
              hasNonAnyBridge = true;
              if (propIsMutableRepo) hasMutSlotCap = true;
            } else if ((pt.flags & TypeFlags.Any) !== 0) {
              nestedBridgeProps.set(pName, pt);
              hasAnyBridge = true;
            } else if (isAnyOnlyBuiltinMethod) {
              let methodHasAnyRet = false;
              for (const ms of (checker.getSignaturesOfType(pt, SignatureKind.Call) ??
                []) as AnyNode[]) {
                const rawMRet = checker.getReturnTypeOfSignature(ms);
                const mRet = resolveTp(rawMRet, tpMap);
                if (!mRet) continue;
                if ((mRet.flags & TypeFlags.Any) !== 0) {
                  methodHasAnyRet = true;
                  hasAnyBridge = true;
                } else if ((mRet.flags & SHAPED_OR_DEFERRED) !== 0) {
                  const sub = computeSrcBridgeInfo(mRet, checker, depth + 1, inProgress, tpMap);
                  if (sub.hitCycle) sawCycle = true;
                  if (sub.entry?.hasAnyBridge) {
                    methodHasAnyRet = true;
                    hasAnyBridge = true;
                  }
                }
              }
              if (methodHasAnyRet) nestedBridgeProps.set(pName, pt);
            } else if ((pt.flags & SHAPED_OR_DEFERRED) !== 0) {
              const sub = computeSrcBridgeInfo(pt, checker, depth + 1, inProgress, tpMap);
              if (sub.hitCycle) sawCycle = true;
              if (sub.entry !== null) {
                nestedBridgeProps.set(pName, pt);
                if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
                if (sub.entry.hasAnyBridge) hasAnyBridge = true;
                if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
                if (sub.entry.hasCallableCap) hasCallableCap = true;
                if (sub.entry.hasRepoPred) hasRepoPred = true;
                if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
                if (
                  propIsMutableRepo &&
                  !hasMutSlotCap &&
                  findForgedTargetHook &&
                  findForgedTargetHook(pt, checker, tpMap) !== null
                ) {
                  hasMutSlotCap = true;
                }
              } else if (
                propIsMutableRepo &&
                findForgedTargetHook &&
                findForgedTargetHook(pt, checker, tpMap) !== null
              ) {
                nestedBridgeProps.set(pName, pt);
                hasMutSlotCap = true;
              }
            }
          }
        }
        if (
          (!isBuiltinSym ||
            (aSym &&
              (((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) !== 0 ||
                BUILTIN_ANY_INDEX_INTERFACES.has(aSymName)))) &&
          checker.getIndexInfosOfType
        ) {
          for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
            const rawIv = idxInfo?.valueType ?? idxInfo?.type;
            const iv = resolveTp(rawIv, tpMap) ?? rawIv;
            if (!iv) continue;
            const kFlags = idxInfo?.keyType?.flags ?? 0;
            const keyKind: 'number' | 'symbol' | 'string' =
              (kFlags & TypeFlags.NumberLike) !== 0
                ? 'number'
                : (kFlags & TypeFlags.ESSymbolLike) !== 0
                  ? 'symbol'
                  : 'string';
            const idxIsMut = !idxInfo.isReadonly;
            const ivSk = classifyStdlibType(iv, false, checker);
            if (ivSk && isStdlibRootKind(ivSk)) {
              bridgeIndexTypes.push({ valueType: iv, sk: ivSk, keyKind, idxInfo });
              hasNonAnyBridge = true;
              if (idxIsMut) hasMutSlotCap = true;
            } else if ((iv.flags & TypeFlags.Any) !== 0) {
              bridgeIndexTypes.push({ valueType: iv, sk: null, keyKind, idxInfo });
              hasAnyBridge = true;
            } else if ((iv.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
              bridgeIndexTypes.push({ valueType: iv, sk: null, keyKind, idxInfo });
              if (idxIsMut) hasMutSlotCap = true;
            } else if ((iv.flags & SHAPED_OR_DEFERRED) !== 0) {
              const sub = computeSrcBridgeInfo(iv, checker, depth + 1, inProgress, tpMap);
              if (sub.hitCycle) sawCycle = true;
              if (sub.entry !== null) {
                bridgeIndexTypes.push({ valueType: iv, sk: null, keyKind, idxInfo });
                if (sub.entry.hasNonAnyBridge) hasNonAnyBridge = true;
                if (sub.entry.hasAnyBridge) hasAnyBridge = true;
                if (sub.entry.hasMutSlotCap) hasMutSlotCap = true;
                if (sub.entry.hasCallableCap) hasCallableCap = true;
                if (sub.entry.hasRepoPred) hasRepoPred = true;
                if (!predHazard && sub.entry.predHazard) predHazard = sub.entry.predHazard;
                if (
                  idxIsMut &&
                  !hasMutSlotCap &&
                  findForgedTargetHook &&
                  findForgedTargetHook(iv, checker, tpMap) !== null
                ) {
                  hasMutSlotCap = true;
                }
              } else if (
                idxIsMut &&
                findForgedTargetHook &&
                findForgedTargetHook(iv, checker, tpMap) !== null
              ) {
                bridgeIndexTypes.push({ valueType: iv, sk: null, keyKind, idxInfo });
                hasMutSlotCap = true;
              }
            }
          }
        }
        if (!isBuiltinSym || (aSym && ((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) !== 0)) {
          const lateOv = { overflow: false };
          const lateMembers = collectLateBoundComputedMembers(
            arm,
            null,
            true,
            checker,
            tpMap,
            undefined,
            lateOv,
          );
          if (lateOv.overflow) {
            hasNonAnyBridge = true;
            hasMutSlotCap = true;
            hasLateComputedMembers = true;
            if (!predHazard) predHazard = 'stdlib-global-obj';
          }
          for (const lm of lateMembers) {
            const mergedLTp = mergeTpMaps(tpMap, lm.tpMap);
            for (const rawWt of lm.writeTypes) {
              const wPt = resolveTp(rawWt, mergedLTp) ?? rawWt;
              if (!wPt || (wPt.flags & (SHAPED_OR_DEFERRED | TypeFlags.Any)) === 0) continue;
              const unmappedFree = collectUnmappedFreeTps(wPt, mergedLTp, checker);
              const wSub = computeSrcBridgeInfo(wPt, checker, depth + 1, inProgress, mergedLTp);
              if (wSub.hitCycle) sawCycle = true;
              const wSk = classifyStdlibType(wPt, false, checker);
              if (
                (wSk && isStdlibRootKind(wSk)) ||
                (wPt.flags & TypeFlags.Any) !== 0 ||
                wSub.entry !== null ||
                unmappedFree.overflow ||
                unmappedFree.ids.size > 0 ||
                (findForgedTargetHook && findForgedTargetHook(wPt, checker, mergedLTp) !== null)
              ) {
                hasNonAnyBridge = true;
                hasMutSlotCap = true;
                hasLateComputedMembers = true;
              }
            }
            if (lm.readType) {
              const rPt = resolveTp(lm.readType, mergedLTp) ?? lm.readType;
              const rSk = classifyStdlibType(rPt, false, checker);
              if (rSk && isStdlibRootKind(rSk)) {
                hasNonAnyBridge = true;
                if (!lm.isReadonly && !lm.isMethod) hasMutSlotCap = true;
                hasLateComputedMembers = true;
              } else if ((rPt.flags & TypeFlags.Any) !== 0) {
                hasAnyBridge = true;
                hasLateComputedMembers = true;
              } else if ((rPt.flags & SHAPED_OR_DEFERRED) !== 0) {
                const unmappedR = collectUnmappedFreeTps(rPt, mergedLTp, checker);
                const rSub = computeSrcBridgeInfo(rPt, checker, depth + 1, inProgress, mergedLTp);
                if (rSub.hitCycle) sawCycle = true;
                if (rSub.entry !== null || unmappedR.overflow || unmappedR.ids.size > 0) {
                  hasLateComputedMembers = true;
                  if (rSub.entry?.hasNonAnyBridge || unmappedR.overflow || unmappedR.ids.size > 0)
                    hasNonAnyBridge = true;
                  if (rSub.entry?.hasAnyBridge) hasAnyBridge = true;
                  if (rSub.entry?.hasMutSlotCap) hasMutSlotCap = true;
                  if (rSub.entry?.hasCallableCap) hasCallableCap = true;
                  if (rSub.entry?.hasRepoPred) hasRepoPred = true;
                  if (!predHazard && rSub.entry?.predHazard) predHazard = rSub.entry.predHazard;
                }
              }
            }
          }
        }
      }
    } catch {
      inProgress.delete(eff.id);
      return { entry: null, hitCycle: sawCycle };
    }
    inProgress.delete(eff.id);
    if (
      directRootProps.size === 0 &&
      nestedBridgeProps.size === 0 &&
      setterWriteProps.size === 0 &&
      bridgeTypeArgs.length === 0 &&
      bridgeIndexTypes.length === 0 &&
      !hasCallSigs &&
      !hasConstructSigs &&
      !predHazard &&
      !hasRepoPred &&
      !hasMutSlotCap &&
      !hasCallableCap &&
      !hasLateComputedMembers
    ) {
      if (!hasTpMap && !sawCycle) srcBridgeCache.set(eff.id, null);
      return { entry: null, hitCycle: sawCycle };
    }
    if (
      directRootProps.size === 0 &&
      nestedBridgeProps.size === 0 &&
      setterWriteProps.size === 0 &&
      bridgeTypeArgs.length === 0 &&
      bridgeIndexTypes.length === 0 &&
      !isArrayOrTuple &&
      hasCallSigs &&
      !hasConstructSigs &&
      !predHazard &&
      !hasRepoPred &&
      !hasNonAnyBridge &&
      !hasAnyBridge &&
      !hasMutSlotCap &&
      !hasLateComputedMembers &&
      hasCallableCap
    ) {
      if (!hasTpMap) srcBridgeCache.set(eff.id, EMPTY_CALLABLE_CAP_BRIDGE);
      return { entry: EMPTY_CALLABLE_CAP_BRIDGE, hitCycle: sawCycle };
    }
    const entry: SrcBridgeEntry = {
      directRootProps,
      nestedBridgeProps,
      setterWriteProps,
      bridgeTypeArgs,
      bridgeIndexTypes,
      isArrayOrTuple,
      hasCallSigs,
      hasConstructSigs,
      predHazard,
      hasRepoPred,
      hasNonAnyBridge,
      hasAnyBridge,
      hasMutSlotCap,
      hasCallableCap,
      hasLateComputedMembers,
    };
    if (!hasTpMap) srcBridgeCache.set(eff.id, entry);
    return { entry, hitCycle: sawCycle };
  };

  const getSrcBridgeInfo = (
    given: AnyNode,
    checker: AnyNode,
    tpMap?: TpSubstMap | null,
  ): SrcBridgeEntry | null =>
    computeSrcBridgeInfo(given, checker, 0, new Set<number>(), tpMap).entry;

  let slotCapLostHook:
    | ((
        sValType: AnyNode,
        dValType: AnyNode,
        checker: AnyNode,
        sIgnoredTpIds?: ReadonlySet<number>,
        sTpMap?: TpSubstMap | null,
        dIgnoredTpIds?: ReadonlySet<number>,
        dTpMap?: TpSubstMap | null,
        eqTpPairs?: TpPairMap | null,
      ) => boolean)
    | undefined;
  let unmaskedTopOrNonPrimHook:
    | ((
        sGiven: AnyNode,
        sMaskedTpIds: ReadonlySet<number>,
        sTpMap: TpSubstMap | null | undefined,
        dGiven: AnyNode,
        dMaskedTpIds: ReadonlySet<number>,
        dTpMap: TpSubstMap | null | undefined,
        chk: AnyNode,
      ) => boolean)
    | undefined;
  let droppedPropCarriesForgedOrBridgeHook:
    | ((sValType: AnyNode, checker: AnyNode) => boolean)
    | undefined;
  let unwrapPromiseLikeHook:
    | ((given: AnyNode, out: AnyNode[], tpMap?: TpSubstMap | null) => void)
    | undefined;
  let inspectReexposureHook:
    | ((
        sValType: AnyNode,
        dValType: AnyNode,
        sTpMap?: TpSubstMap | null,
        dTpMap?: TpSubstMap | null,
        eqTpPairs?: TpPairMap | null,
        dIgnoredTpIds?: ReadonlySet<number>,
        sIgnoredTpIds?: ReadonlySet<number>,
        callDepth?: number,
        activePairs?: Set<string>,
      ) => { hazard: StdlibSpecialKind | null; reexposesCap: boolean })
    | undefined;
  let dstReexposureCandHook:
    | ((
        given: AnyNode,
        ignoredTpIds?: ReadonlySet<number>,
        tpMap?: TpSubstMap | null,
      ) => { hasDirectForged: boolean; hasAnyReexpose: boolean })
    | undefined;
  let checkGenericSigInstHook:
    | ((
        dSig: AnyNode,
        sSig: AnyNode,
        checker: AnyNode,
        depth: number,
        activePairs: Set<string>,
        skipDstPred: boolean,
        skipBareTpSlotLoss: boolean,
        dTpMap?: TpSubstMap | null,
        sTpMap?: TpSubstMap | null,
        eqTpPairs?: TpPairMap | null,
        dIgnoredTpIds?: ReadonlySet<number>,
        sIgnoredTpIds?: ReadonlySet<number>,
        unionSelfUnassignableArm?: boolean,
      ) => ErasedFlowResult | null)
    | undefined;
  let evalLateBoundMembersHook:
    | ((
        srcType: AnyNode | undefined,
        dstType: AnyNode | undefined,
        checker: AnyNode,
        opts?: {
          isStaticSrc?: boolean | null;
          isStaticDst?: boolean | null;
          includeSrcAncestors?: boolean;
          includeDstAncestors?: boolean;
          srcExplicitContainers?: AnyNode[] | null;
          dstExplicitContainers?: AnyNode[] | null;
          srcTpMap?: TpSubstMap | null;
          dstTpMap?: TpSubstMap | null;
          eqTpPairs?: TpPairMap | null;
          dstIgnoredTpIds?: ReadonlySet<number>;
          srcIgnoredTpIds?: ReadonlySet<number>;
          overwrittenTopKeys?: ReadonlySet<string>;
          depth?: number;
          activePairs?: Set<string>;
        },
      ) => ErasedFlowResult)
    | undefined;
  let checkIndexVsResolvedPropsHook:
    | ((
        idxOwnerT: AnyNode | undefined,
        propOwnerT: AnyNode | undefined,
        checker: AnyNode,
        opts?: {
          idxTpMap?: TpSubstMap | null;
          propTpMap?: TpSubstMap | null;
          eqTpPairs?: TpPairMap | null;
          idxIgnoredTpIds?: ReadonlySet<number>;
          propIgnoredTpIds?: ReadonlySet<number>;
          overwrittenTopKeys?: ReadonlySet<string>;
          skipIdxToIdx?: boolean;
          skipRead?: boolean;
          writeSetAccessorsOnly?: boolean;
          depth?: number;
          activePairs?: Set<string>;
        },
      ) => ErasedFlowResult)
    | undefined;
  const globalHazardAlreadyFired = (): boolean =>
    globalStringCode.length > 0 && exState.computedAny > 0;
  const opaqueTopTypeCache = new Map<number, boolean>();
  const erasedPairCache = new Map<string, ErasedFlowResult>();
  const ignSetStrCache = new WeakMap<ReadonlySet<number>, string>();
  const formatIgnSet = (s: ReadonlySet<number> | undefined): string => {
    if (!s || s.size === 0) return '';
    let cached = ignSetStrCache.get(s);
    if (cached === undefined) {
      cached = [...s].sort((a, b) => a - b).join(',');
      ignSetStrCache.set(s, cached);
    }
    return cached;
  };
  const ignPairKey = (
    dIgn: ReadonlySet<number> | undefined,
    sIgn: ReadonlySet<number> | undefined,
  ): string => {
    const ds = formatIgnSet(dIgn);
    const ss = formatIgnSet(sIgn);
    return ds || ss ? `|${ds}:${ss}` : '';
  };
  const pairCycleStateMap = new WeakMap<
    Set<string>,
    { idxMap: Map<string, number>; minStack: number[]; hitDepth: boolean }
  >();
  const getPairCycleState = (s: Set<string>) => {
    let st = pairCycleStateMap.get(s);
    if (!st) {
      st = { idxMap: new Map(), minStack: [], hitDepth: false };
      pairCycleStateMap.set(s, st);
    }
    return st;
  };
  const collectRawNonNullishUnionArms = (
    given: AnyNode,
    tpMap: TpSubstMap | null | undefined,
    out: AnyNode[],
    depth = 0,
  ): boolean => {
    if (!given || depth > 8) return false;
    const r = resolveTp(given, tpMap) ?? given;
    if ((r.flags & NULLISH_FLAGS) !== 0) return true;
    if ((r.flags & TypeFlags.Union) !== 0) {
      try {
        return typesOf(r).every((u) => collectRawNonNullishUnionArms(u, tpMap, out, depth + 1));
      } catch {
        return false;
      }
    }
    out.push(r);
    return true;
  };
  const srcOverloadCanImplementDstSig = (
    dSig: AnyNode,
    sSig: AnyNode,
    allSrcSigs: AnyNode[],
    checker: AnyNode,
    dTpMap: TpSubstMap | null | undefined,
    sTpMap: TpSubstMap | null | undefined,
  ): boolean => {
    if (allSrcSigs.length <= 1) return true;
    const sGenLen = sSig?.typeParameters?.length ?? 0;
    const dGenLen = dSig?.typeParameters?.length ?? 0;
    if (sGenLen > 0 || dGenLen === 0) return true;
    if (!allSrcSigs.some((o) => o !== sSig && (o?.typeParameters?.length ?? 0) > 0)) return true;
    if (!checker.isTypeAssignableTo) return true;
    try {
      const dThisSym = dSig.getThisParameter?.();
      const sThisSym = sSig.getThisParameter?.();
      if (dThisSym && sThisSym) {
        const dTh = resolveTp(checker.getTypeOfSymbol(dThisSym), dTpMap);
        const sTh = resolveTp(checker.getTypeOfSymbol(sThisSym), sTpMap);
        if (
          dTh &&
          sTh &&
          (sTh.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0 &&
          !checker.isTypeAssignableTo(dTh, sTh)
        ) {
          return false;
        }
      }
      const pairExp = getExpandedSignaturePairParams(dSig, sSig, checker);
      if (pairExp.overflow) return true;
      for (const [dParamRaw, sParamRaw] of pairExp.pairs) {
        const dPt = resolveTp(dParamRaw, dTpMap) ?? dParamRaw;
        const sPt = resolveTp(sParamRaw, sTpMap) ?? sParamRaw;
        if (
          dPt &&
          sPt &&
          (sPt.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0 &&
          !checker.isTypeAssignableTo(dPt, sPt)
        ) {
          return false;
        }
      }
    } catch {
      return true;
    }
    return true;
  };
  const compareSignaturePair = (
    dSig: AnyNode,
    sSig: AnyNode,
    checker: AnyNode,
    depth = 0,
    activePairs?: Set<string>,
    skipDstPred = false,
    skipBareTpSlotLoss = false,
    dTpMap?: TpSubstMap | null,
    sTpMap?: TpSubstMap | null,
    eqTpPairs?: TpPairMap | null,
    dIgnoredTpIds?: ReadonlySet<number>,
    sIgnoredTpIds?: ReadonlySet<number>,
    unionSelfUnassignableArm = false,
  ): ErasedFlowResult => {
    const pairs = activePairs ?? new Set<string>();
    const sigEqPairs = buildSigEqTpPairs(dSig, sSig, checker, eqTpPairs);
    let sawMutCov = false;
    let sawWidthDrop = false;
    let sawReexposeCap = false;
    if (checkGenericSigInstHook) {
      const gRes = checkGenericSigInstHook(
        dSig,
        sSig,
        checker,
        depth,
        pairs,
        skipDstPred,
        skipBareTpSlotLoss,
        dTpMap,
        sTpMap,
        sigEqPairs,
        dIgnoredTpIds,
        sIgnoredTpIds,
        unionSelfUnassignableArm,
      );
      if (gRes) {
        if (gRes.sawMutCov) sawMutCov = true;
        if (gRes.sawWidthDrop) sawWidthDrop = true;
        if (gRes.sawReexposeCap) sawReexposeCap = true;
        if (gRes.hazard) return { hazard: gRes.hazard, sawMutCov, sawWidthDrop, sawReexposeCap };
        if (gRes.evaluatedSig) return { hazard: null, sawMutCov, sawWidthDrop, sawReexposeCap };
      }
    }
    const checkSigValueFlow = (
      sValType: AnyNode,
      sValSk: StdlibSpecialKind | null,
      dValType: AnyNode | undefined,
      valSrcTp?: TpSubstMap | null,
      valDstTp?: TpSubstMap | null,
      valSrcIgn?: ReadonlySet<number>,
      valDstIgn?: ReadonlySet<number>,
    ): StdlibSpecialKind | null => {
      const sValRes = resolveTp(sValType, valSrcTp) ?? sValType;
      const dValRes = dValType ? (resolveTp(dValType, valDstTp) ?? dValType) : undefined;
      if (
        sigEqPairs &&
        sValRes &&
        dValRes &&
        (sValRes.flags & TypeFlags.TypeParameter) !== 0 &&
        (dValRes.flags & TypeFlags.TypeParameter) !== 0 &&
        sigEqPairs.get(sValRes.id)?.has(dValRes.id)
      ) {
        return null;
      }
      if (sValSk && isStdlibRootKind(sValSk)) {
        if (
          sValRes &&
          dValRes &&
          effectiveWithTp(sValRes, checker, valSrcTp) ===
            effectiveWithTp(dValRes, checker, valDstTp)
        ) {
          return null;
        }
        return !dValRes || !preservesStdlibRoot(dValRes, sValSk, checker) ? sValSk : null;
      }
      if (sValRes && (sValRes.flags & TypeFlags.Any) !== 0) {
        if (!dValRes || (dValRes.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return null;
        return findForgedTargetHook ? findForgedTargetHook(dValRes, checker, valDstTp) : null;
      }
      if (sValRes && dValRes) {
        const sub = findErasedFlow(
          sValRes,
          dValRes,
          checker,
          depth + 1,
          pairs,
          skipDstPred,
          skipBareTpSlotLoss,
          valSrcTp,
          valDstTp,
          sigEqPairs,
          valDstIgn,
          valSrcIgn,
          unionSelfUnassignableArm,
        );
        if (sub.sawMutCov) sawMutCov = true;
        if (sub.sawWidthDrop) sawWidthDrop = true;
        if (sub.sawReexposeCap) sawReexposeCap = true;
        if (sub.hazard) return sub.hazard;
        if (inspectReexposureHook) {
          const rSub = inspectReexposureHook(
            sValRes,
            dValRes,
            valSrcTp,
            valDstTp,
            sigEqPairs,
            valDstIgn,
            valSrcIgn,
            depth + 1,
            pairs,
          );
          if (rSub.reexposesCap) sawReexposeCap = true;
          if (rSub.hazard) return rSub.hazard;
        }
      }
      return null;
    };
    const dThisSym = dSig.getThisParameter?.();
    const sThisSym = sSig.getThisParameter?.();
    if (dThisSym && sThisSym) {
      const flowSrcThis = resolveTp(checker.getTypeOfSymbol(dThisSym), dTpMap);
      const flowDstThis = resolveTp(checker.getTypeOfSymbol(sThisSym), sTpMap);
      if (flowSrcThis && flowDstThis) {
        const thisSk = classifyStdlibType(flowSrcThis, false, checker);
        const foundThis = checkSigValueFlow(
          flowSrcThis,
          thisSk,
          flowDstThis,
          dTpMap,
          sTpMap,
          dIgnoredTpIds,
          sIgnoredTpIds,
        );
        if (foundThis) return { hazard: foundThis, sawMutCov, sawWidthDrop, sawReexposeCap };
      }
    }
    const pairExp = getExpandedSignaturePairParams(dSig, sSig, checker);
    if (pairExp.overflow) {
      return { hazard: 'stdlib-global-obj', sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    for (const [dParamRaw, sParamRaw] of pairExp.pairs) {
      const flowSrc = resolveTp(dParamRaw, dTpMap);
      const flowDst = resolveTp(sParamRaw, sTpMap);
      if (!flowSrc || !flowDst) continue;
      const pSk = classifyStdlibType(flowSrc, false, checker);
      const foundParam = checkSigValueFlow(
        flowSrc,
        pSk,
        flowDst,
        dTpMap,
        sTpMap,
        dIgnoredTpIds,
        sIgnoredTpIds,
      );
      if (foundParam) return { hazard: foundParam, sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    const flowSrcRet = resolveTp(checker.getReturnTypeOfSignature(sSig), sTpMap);
    const flowDstRet = resolveTp(checker.getReturnTypeOfSignature(dSig), dTpMap);
    if (flowSrcRet && flowDstRet) {
      const rSk = classifyStdlibType(flowSrcRet, false, checker);
      const foundRet = checkSigValueFlow(
        flowSrcRet,
        rSk,
        flowDstRet,
        sTpMap,
        dTpMap,
        sIgnoredTpIds,
        dIgnoredTpIds,
      );
      if (foundRet) return { hazard: foundRet, sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    if (!skipDstPred && evalSigUserPred(sSig, checker).hasRepoPred) {
      const dPredHaz = checkSignatureUserTypePredicate(dSig, undefined, checker, true).hazard;
      if (dPredHaz) return { hazard: dPredHaz, sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    return { hazard: null, sawMutCov, sawWidthDrop, sawReexposeCap };
  };

  const dstCustomFnProtoCache = new Map<number, boolean>();
  const dstArmHasCustomCallApplyBind = (dstArm: AnyNode, checker: AnyNode, depth = 0): boolean => {
    if (!dstArm || depth > 4) return false;
    const cached = typeof dstArm.id === 'number' ? dstCustomFnProtoCache.get(dstArm.id) : undefined;
    if (cached !== undefined) return cached;
    let res = false;
    if ((dstArm.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
      res = typesOf(dstArm).some((u) => dstArmHasCustomCallApplyBind(u, checker, depth + 1));
    }
    if (!res && (dstArm.flags & TypeFlags.Object) !== 0) {
      try {
        for (const fnProp of FN_PROTO_THIS_BIND_NAMES) {
          const pSym = checker.getPropertyOfType(dstArm, fnProp);
          if (pSym && !isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) {
            res = true;
            break;
          }
        }
      } catch {
        res = true;
      }
    }
    if (typeof dstArm.id === 'number') dstCustomFnProtoCache.set(dstArm.id, res);
    return res;
  };

  const mayReachCustomFnProtoCache = new Map<number, boolean>();
  const computeMayReachCustomCallApplyBind = (
    given: AnyNode,
    checker: AnyNode,
    depth: number,
    inProgress: Set<number>,
  ): { reach: boolean; hitCycle: boolean } => {
    if (!exState.repoDeclaresCustomCallApplyBind || !given)
      return { reach: false, hitCycle: false };
    if (depth > 12) return { reach: true, hitCycle: false };
    const eff = effective(given, checker);
    if (!eff || !(eff.flags & SHAPED) || (eff.flags & NON_SHAPED_DST_FLAGS) !== 0) {
      return { reach: false, hitCycle: false };
    }
    const effId = typeof eff.id === 'number' ? eff.id : -1;
    if (effId >= 0) {
      const cached = mayReachCustomFnProtoCache.get(effId);
      if (cached !== undefined) return { reach: cached, hitCycle: false };
      if (inProgress.has(effId)) return { reach: false, hitCycle: true };
      inProgress.add(effId);
    }
    let reach = false;
    let sawCycle = false;
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    try {
      for (const arm of arms) {
        if ((arm.flags & NON_SHAPED_DST_FLAGS) !== 0) continue;
        if (dstArmHasCustomCallApplyBind(arm, checker)) {
          reach = true;
          break;
        }
        if ((arm.flags & TypeFlags.Intersection) !== 0) {
          for (const part of typesOf(arm)) {
            const sub = computeMayReachCustomCallApplyBind(part, checker, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) {
              reach = true;
              break;
            }
          }
          if (reach) break;
        }
        const aSym = arm.getSymbol?.();
        const aSymName = String(aSym?.name ?? '');
        const isBuiltinSym = Boolean(
          aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]),
        );
        if (
          arm.isTypeReference?.() ||
          arm.isTupleType?.() ||
          checker.isTupleType?.(arm) ||
          (arm.aliasTypeArguments?.length ?? 0) > 0
        ) {
          let tArgs: AnyNode[] = [];
          if (arm.isTypeReference?.() || arm.isTupleType?.() || checker.isTupleType?.(arm)) {
            tArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
          }
          if (tArgs.length === 0 && (arm.aliasTypeArguments?.length ?? 0) > 0) {
            tArgs = (arm.getAliasTypeArguments?.() ?? []) as AnyNode[];
          }
          for (let ai = 0; ai < Math.min(tArgs.length, 16); ai++) {
            const sub = computeMayReachCustomCallApplyBind(
              tArgs[ai]!,
              checker,
              depth + 1,
              inProgress,
            );
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) {
              reach = true;
              break;
            }
          }
          if (reach) break;
        }
        if (isBuiltinSym && ((aSym?.flags ?? 0) & SymbolFlags.TypeLiteral) === 0) {
          continue;
        }
        let sawCallOrCtorSig = false;
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          if (
            aSym &&
            ((aSym.flags ?? 0) & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
            ((aSym.flags ?? 0) & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0
          ) {
            const declsList = (aSym.declarations ?? []) as AnyNode[];
            if (
              declsList.length > 0 &&
              declsList.every((h) =>
                sigKind === SignatureKind.Call
                  ? nonCallContainerKeys.has(`${h.path}:${h.index}`)
                  : nonCtorContainerKeys.has(`${h.path}:${h.index}`),
              )
            ) {
              continue;
            }
          }
          const rawSigs = (checker.getSignaturesOfType(arm, sigKind) ?? []) as AnyNode[];
          if (rawSigs.length > 0) sawCallOrCtorSig = true;
          if (rawSigs.length > 8) {
            reach = true;
            break;
          }
          for (const sig of rawSigs) {
            const thisSym = sig.getThisParameter?.();
            if (thisSym) {
              const sub = computeMayReachCustomCallApplyBind(
                checker.getTypeOfSymbol(thisSym),
                checker,
                depth + 1,
                inProgress,
              );
              if (sub.hitCycle) sawCycle = true;
              if (sub.reach) {
                reach = true;
                break;
              }
            }
            const expSigParams = getExpandedSignatureParamTypes(sig, checker);
            if (expSigParams.overflow) {
              reach = true;
              break;
            }
            for (const pt of expSigParams.types) {
              if (reach) break;
              const sub = computeMayReachCustomCallApplyBind(pt, checker, depth + 1, inProgress);
              if (sub.hitCycle) sawCycle = true;
              if (sub.reach) reach = true;
            }
            if (reach) break;
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret) {
              const sub = computeMayReachCustomCallApplyBind(ret, checker, depth + 1, inProgress);
              if (sub.hitCycle) sawCycle = true;
              if (sub.reach) {
                reach = true;
                break;
              }
            }
          }
          if (reach) break;
        }
        if (reach) break;
        if (
          sawCallOrCtorSig &&
          (aSym?.flags === SymbolFlags.Function ||
            aSym?.flags === SymbolFlags.Signature ||
            aSym?.flags === SymbolFlags.Method) &&
          !expandoFnCandidateNames.has(aSymName)
        ) {
          continue;
        }
        if (checker.getIndexInfosOfType) {
          for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
            const iv = idxInfo?.valueType ?? idxInfo?.type;
            if (!iv) continue;
            const sub = computeMayReachCustomCallApplyBind(iv, checker, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) {
              reach = true;
              break;
            }
          }
          if (reach) break;
        }
        const allProps = (checker.getPropertiesOfType(arm) ?? []) as AnyNode[];
        if (allProps.length > 256) {
          reach = true;
          break;
        }
        for (const pSym of allProps) {
          if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
          const pt = checker.getTypeOfSymbol(pSym);
          if (!pt) continue;
          const sub = computeMayReachCustomCallApplyBind(pt, checker, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.reach) {
            reach = true;
            break;
          }
        }
        if (reach) break;
      }
    } catch {
      reach = true;
    }
    if (effId >= 0) {
      inProgress.delete(effId);
      if (reach || !sawCycle) mayReachCustomFnProtoCache.set(effId, reach);
    }
    return { reach, hitCycle: sawCycle };
  };
  const typeMayReachCustomCallApplyBind = (given: AnyNode, checker: AnyNode): boolean =>
    computeMayReachCustomCallApplyBind(given, checker, 0, new Set<number>()).reach;
  const typeHasGenCallableCacheByChecker = new WeakMap<object, Map<number, boolean>>();
  const typeHasGenericCallableSig = (given: AnyNode | undefined, checker: AnyNode): boolean => {
    if (
      !given ||
      (given.flags & (TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection)) === 0
    )
      return false;
    let cMap = typeHasGenCallableCacheByChecker.get(checker);
    const gid = typeof given.id === 'number' ? given.id : -1;
    if (cMap && gid >= 0) {
      const hit = cMap.get(gid);
      if (hit !== undefined) return hit;
    }
    let res = false;
    if ((given.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
      try {
        res = typesOf(given).some((u) => typeHasGenericCallableSig(u, checker));
      } catch {
        res = false;
      }
    } else if (typeHasCallOrConstruct(given, checker)) {
      try {
        outerLoop: for (const sk of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(given, sk) ?? []) as AnyNode[];
          for (let si = 0; si < Math.min(sigs.length, MAX_UNION_SIGS); si++) {
            const s = sigs[si]!;
            if ((s.typeParameters?.length ?? 0) > 0) {
              res = true;
              break outerLoop;
            }
            const tgt = s.getTarget?.();
            if (tgt && (tgt.typeParameters?.length ?? 0) > 0) {
              res = true;
              break outerLoop;
            }
            const declH = s.declaration ?? tgt?.declaration;
            if (declH) {
              const dn = typeof declH.resolve === 'function' ? declH.resolve() : declH;
              if ((dn?.typeParameters?.length ?? 0) > 0) {
                res = true;
                break outerLoop;
              }
            }
          }
        }
      } catch {
        res = false;
      }
    }
    if (gid >= 0) {
      if (!cMap) {
        cMap = new Map<number, boolean>();
        typeHasGenCallableCacheByChecker.set(checker, cMap);
      }
      if (cMap.size < 32_000) cMap.set(gid, res);
    }
    return res;
  };

  const findErasedFlow = (
    srcGiven: AnyNode,
    dstGiven: AnyNode,
    checker: AnyNode,
    depth = 0,
    activePairs?: Set<string>,
    skipDstPred = false,
    skipBareTpSlotLoss = false,
    srcTpMap?: TpSubstMap | null,
    dstTpMap?: TpSubstMap | null,
    eqTpPairs?: TpPairMap | null,
    dstIgnoredTpIds?: ReadonlySet<number>,
    srcIgnoredTpIds?: ReadonlySet<number>,
    unionSelfUnassignableArm = false,
  ): ErasedFlowResult => {
    if (!srcGiven || !dstGiven) return { hazard: null, sawMutCov: false };
    if (depth >= 64) {
      if (activePairs) getPairCycleState(activePairs).hitDepth = true;
      return { hazard: null, sawMutCov: false };
    }
    const sRes = resolveTp(srcGiven, srcTpMap) ?? srcGiven;
    const dRes = resolveTp(dstGiven, dstTpMap) ?? dstGiven;
    if (
      eqTpPairs &&
      (sRes.flags & TypeFlags.TypeParameter) !== 0 &&
      (dRes.flags & TypeFlags.TypeParameter) !== 0 &&
      eqTpPairs.get(sRes.id)?.has(dRes.id)
    ) {
      return { hazard: null, sawMutCov: false };
    }
    const effSrc = effectiveWithTp(sRes, checker, srcTpMap);
    const effDst = effectiveWithTp(dRes, checker, dstTpMap);
    if (!effSrc || !effDst || effSrc === effDst) return { hazard: null, sawMutCov: false };
    if (
      eqTpPairs &&
      (effSrc.flags & TypeFlags.TypeParameter) !== 0 &&
      (effDst.flags & TypeFlags.TypeParameter) !== 0 &&
      eqTpPairs.get(effSrc.id)?.has(effDst.id)
    ) {
      return { hazard: null, sawMutCov: false };
    }
    const info = getSrcBridgeInfo(effSrc, checker, srcTpMap);
    if (!info) return { hazard: null, sawMutCov: false };
    if (
      bridgeIsCallableCapOnly(info) &&
      !typeMayReachCustomCallApplyBind(effDst, checker) &&
      !typeHasGenericCallableSig(effSrc, checker)
    ) {
      return { hazard: null, sawMutCov: false };
    }
    const dstArms: AnyNode[] = [];
    stripNullishArms(effDst, checker, dstArms, 0, dstTpMap);
    if (dstArms.length === 0) return { hazard: null, sawMutCov: false };
    const hasTpSubst = Boolean(
      (srcTpMap && srcTpMap.size > 0) ||
        (dstTpMap && dstTpMap.size > 0) ||
        (eqTpPairs && eqTpPairs.size > 0),
    );
    const ignKey = !hasTpSubst ? ignPairKey(dstIgnoredTpIds, srcIgnoredTpIds) : '';
    const pairs = activePairs ?? new Set<string>();
    const cycSt = getPairCycleState(pairs);
    let sawMutCov = false;
    let sawWidthDrop = false;
    let sawReexposeCap = false;
    const allNonNullishArmsIgnoredTps = (
      given: AnyNode,
      ign: ReadonlySet<number> | undefined,
      tpMap: TpSubstMap | null | undefined,
      skipBareTp: boolean,
    ): boolean => {
      if (!skipBareTp && (!ign || ign.size === 0)) return false;
      const arms: AnyNode[] = [];
      if (!collectRawNonNullishUnionArms(given, tpMap, arms)) return false;
      let sawIgnoredTp = false;
      for (const arm of arms) {
        if ((arm.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0) continue;
        if (
          (arm.flags & TypeFlags.TypeParameter) !== 0 &&
          (skipBareTp || Boolean(ign?.has(arm.id)))
        ) {
          sawIgnoredTp = true;
          continue;
        }
        return false;
      }
      return sawIgnoredTp;
    };
    let curDstUnassignableUnionSelf = unionSelfUnassignableArm;
    const slotLosesCapability = (sValType: AnyNode, dValType: AnyNode | undefined): boolean => {
      if (!sValType || !dValType || !slotCapLostHook) return false;
      const dValRes = resolveTp(dValType, dstTpMap) ?? dValType;
      if (allNonNullishArmsIgnoredTps(dValRes, dstIgnoredTpIds, dstTpMap, skipBareTpSlotLoss))
        return false;
      const sValRes = resolveTp(sValType, srcTpMap) ?? sValType;
      if (
        (dValRes.flags & (TypeFlags.Never | TypeFlags.Intersection)) === 0 &&
        isPurelyPrimitiveOrNullishType(dValRes, checker, 0, dstTpMap)
      ) {
        return false;
      }
      if (allNonNullishArmsIgnoredTps(sValRes, srcIgnoredTpIds, srcTpMap, false)) return false;
      if (
        !slotCapLostHook(
          sValRes,
          dValRes,
          checker,
          srcIgnoredTpIds,
          srcTpMap,
          dstIgnoredTpIds,
          dstTpMap,
          eqTpPairs,
        )
      )
        return false;
      if (curDstUnassignableUnionSelf && unmaskedTopOrNonPrimHook) {
        const sFree = collectUnmappedFreeTps(sValRes, srcTpMap, checker);
        const dFree = collectUnmappedFreeTps(dValRes, dstTpMap, checker);
        if (
          !sFree.overflow &&
          sFree.ids.size > 0 &&
          !dFree.overflow &&
          dFree.ids.size > 0 &&
          !unmaskedTopOrNonPrimHook(
            sValRes,
            sFree.ids,
            srcTpMap,
            dValRes,
            dFree.ids,
            dstTpMap,
            checker,
          ) &&
          !unmaskedTopOrNonPrimHook(
            dValRes,
            dFree.ids,
            dstTpMap,
            sValRes,
            sFree.ids,
            srcTpMap,
            checker,
          )
        ) {
          const effSrcIgn = mergeSigIgnoredTpIds(srcIgnoredTpIds, [...sFree.ids]);
          const effDstIgn = mergeSigIgnoredTpIds(dstIgnoredTpIds, [...dFree.ids]);
          if (
            !slotCapLostHook(
              sValRes,
              dValRes,
              checker,
              effSrcIgn,
              srcTpMap,
              effDstIgn,
              dstTpMap,
              eqTpPairs,
            ) &&
            !slotCapLostHook(
              dValRes,
              sValRes,
              checker,
              effDstIgn,
              dstTpMap,
              effSrcIgn,
              srcTpMap,
              flipEqTpPairs(eqTpPairs),
            )
          ) {
            return false;
          }
        }
      }
      return true;
    };
    const srcNonNullArms: AnyNode[] = [];
    stripNullishArms(effSrc, checker, srcNonNullArms, 0, srcTpMap);
    if (
      (effSrc.flags & TypeFlags.Union) !== 0 &&
      srcNonNullArms.length > 1 &&
      srcNonNullArms.length <= MAX_UNION_PART_ITEMS
    ) {
      for (const sa of srcNonNullArms) {
        const sub = findErasedFlow(
          sa,
          effDst,
          checker,
          depth + 1,
          pairs,
          skipDstPred,
          skipBareTpSlotLoss,
          srcTpMap,
          dstTpMap,
          eqTpPairs,
          dstIgnoredTpIds,
          srcIgnoredTpIds,
          unionSelfUnassignableArm,
        );
        if (sub.sawMutCov) sawMutCov = true;
        if (sub.sawWidthDrop) sawWidthDrop = true;
        if (sub.sawReexposeCap) sawReexposeCap = true;
        if (sub.hazard) return { hazard: sub.hazard, sawMutCov, sawWidthDrop, sawReexposeCap };
      }
      return { hazard: null, sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    const dstHasExactSrcArm =
      dstArms.length > 1 &&
      dstArms.some(
        (d) =>
          d === effSrc ||
          d.id === effSrc.id ||
          (Boolean(checker.isTypeAssignableTo) &&
            checker.isTypeAssignableTo(effSrc, d) &&
            checker.isTypeAssignableTo(d, effSrc)),
      );
    for (const dst of dstArms) {
      if (dst === effSrc) continue;
      if ((dst.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
        if (!sawWidthDrop && droppedPropCarriesForgedOrBridgeHook?.(effSrc, checker)) {
          sawWidthDrop = true;
        }
        continue;
      }
      if ((dst.flags & NON_SHAPED_DST_FLAGS) !== 0) continue;
      curDstUnassignableUnionSelf =
        unionSelfUnassignableArm ||
        (dstHasExactSrcArm &&
          Boolean(checker.isTypeAssignableTo) &&
          !checker.isTypeAssignableTo(effSrc, dst));
      const pKey = `${effSrc.id}:${dst.id}:${skipBareTpSlotLoss ? 't' : skipDstPred ? 'b' : ''}${curDstUnassignableUnionSelf ? 'u' : ''}${ignKey}`;
      if (!hasTpSubst) {
        const cached = erasedPairCache.get(pKey);
        if (cached !== undefined) {
          if (cached.sawMutCov) sawMutCov = true;
          if (cached.sawWidthDrop) sawWidthDrop = true;
          if (cached.sawReexposeCap) sawReexposeCap = true;
          if (cached.hazard)
            return { hazard: cached.hazard, sawMutCov, sawWidthDrop, sawReexposeCap };
          continue;
        }
      }
      if (pairs.has(pKey)) {
        const ancIdx = cycSt.idxMap.get(pKey);
        if (ancIdx !== undefined && cycSt.minStack.length > 0) {
          const top = cycSt.minStack.length - 1;
          if (ancIdx < cycSt.minStack[top]!) cycSt.minStack[top] = ancIdx;
        }
        continue;
      }
      const myIdx = cycSt.minStack.length;
      cycSt.idxMap.set(pKey, myIdx);
      cycSt.minStack.push(myIdx);
      pairs.add(pKey);
      let found: StdlibSpecialKind | null = null;
      let pairSawMutCov = false;
      let pairSawWidthDrop = false;
      let pairSawReexposeCap = false;
      const checkValueFlow = (
        sValType: AnyNode,
        sValSk: StdlibSpecialKind | null,
        dValType: AnyNode | undefined,
        valSrcTp?: TpSubstMap | null,
        valDstTp?: TpSubstMap | null,
        isContra = false,
      ): StdlibSpecialKind | null => {
        const vSrcTp = valSrcTp !== undefined ? valSrcTp : isContra ? dstTpMap : srcTpMap;
        const vDstTp = valDstTp !== undefined ? valDstTp : isContra ? srcTpMap : dstTpMap;
        const vEqPairs = isContra ? flipEqTpPairs(eqTpPairs) : eqTpPairs;
        const vDstIgn = isContra ? srcIgnoredTpIds : dstIgnoredTpIds;
        const vSrcIgn = isContra ? dstIgnoredTpIds : srcIgnoredTpIds;
        const sValRes = resolveTp(sValType, vSrcTp) ?? sValType;
        const dValRes = dValType ? (resolveTp(dValType, vDstTp) ?? dValType) : undefined;
        if (
          vEqPairs &&
          sValRes &&
          dValRes &&
          (sValRes.flags & TypeFlags.TypeParameter) !== 0 &&
          (dValRes.flags & TypeFlags.TypeParameter) !== 0 &&
          vEqPairs.get(sValRes.id)?.has(dValRes.id)
        ) {
          return null;
        }
        if (sValSk && isStdlibRootKind(sValSk)) {
          if (
            sValRes &&
            dValRes &&
            effectiveWithTp(sValRes, checker, vSrcTp) === effectiveWithTp(dValRes, checker, vDstTp)
          ) {
            return null;
          }
          return !dValRes || !preservesStdlibRoot(dValRes, sValSk, checker) ? sValSk : null;
        }
        if (sValRes && (sValRes.flags & TypeFlags.Any) !== 0) {
          if (!dValRes || (dValRes.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return null;
          return findForgedTargetHook ? findForgedTargetHook(dValRes, checker, vDstTp) : null;
        }
        if (sValRes && dValRes) {
          const sub = findErasedFlow(
            sValRes,
            dValRes,
            checker,
            depth + 1,
            pairs,
            skipDstPred,
            skipBareTpSlotLoss,
            vSrcTp,
            vDstTp,
            vEqPairs,
            vDstIgn,
            vSrcIgn,
            curDstUnassignableUnionSelf,
          );
          if (sub.sawMutCov) pairSawMutCov = true;
          if (sub.sawWidthDrop) pairSawWidthDrop = true;
          if (sub.sawReexposeCap) pairSawReexposeCap = true;
          return sub.hazard;
        }
        return null;
      };
      try {
        if (
          exState.repoDeclaresCustomCallApplyBind &&
          (info.hasCallSigs ||
            info.hasConstructSigs ||
            isFunctionObjectType(effSrc) ||
            typeHasCallOrConstruct(effSrc, checker)) &&
          dstArmHasCustomCallApplyBind(dst, checker)
        ) {
          found = 'stdlib-global-obj';
        }
        const dstIdxInfos =
          !found && checker.getIndexInfosOfType
            ? ((checker.getIndexInfosOfType(dst) ?? []) as AnyNode[])
            : [];
        if (!found) {
          for (const [propName, propEntry] of info.directRootProps) {
            const dProp = getPropSymbolOfType(dst, propName, checker);
            if (dProp) {
              const dPropType = checker.getTypeOfSymbol(dProp);
              found = checkValueFlow(propEntry.propType, propEntry.sk, dPropType);
              if (found) break;
            } else if (dstIdxInfos.length > 0) {
              for (const idxInfo of dstIdxInfos) {
                found = checkValueFlow(
                  propEntry.propType,
                  propEntry.sk,
                  idxInfo?.valueType ?? idxInfo?.type,
                );
                if (found) break;
              }
              if (found) break;
            } else {
              pairSawWidthDrop = true;
            }
          }
        }
        const propKeyMatchesIndexInfo = (propName: string, idxInfo: AnyNode): boolean =>
          indexKeyMatchesPropName(idxInfo, propName);
        const checkContraSetterWriteFlow = (
          dWriteEntries: SetWriteEntry[],
          sWriteEntries: SetWriteEntry[],
        ): StdlibSpecialKind | null => {
          for (const dWe of dWriteEntries) {
            const dMergedTp = mergeTpMaps(dstTpMap, dWe.tpMap);
            const dWt = resolveTp(dWe.writeType, dMergedTp) ?? dWe.writeType;
            if (!dWt) continue;
            const dSk = classifyStdlibType(dWt, false, checker);
            for (const sWe of sWriteEntries) {
              const sMergedTp = mergeTpMaps(srcTpMap, sWe.tpMap);
              const sWt = resolveTp(sWe.writeType, sMergedTp) ?? sWe.writeType;
              if (!sWt) continue;
              if (
                hasMismatchedUnmappedFreeTp(
                  sWt,
                  sMergedTp,
                  dWt,
                  dMergedTp,
                  flipEqTpPairs(eqTpPairs),
                  checker,
                  srcIgnoredTpIds,
                  dstIgnoredTpIds,
                )
              ) {
                return 'stdlib-global-obj';
              }
              if ((dWt.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
                if (dstReexposureCandHook) {
                  const rc = dstReexposureCandHook(sWt, srcIgnoredTpIds, sMergedTp);
                  if (rc.hasDirectForged) return 'stdlib-global-obj';
                  if (rc.hasAnyReexpose) pairSawReexposeCap = true;
                } else if (
                  findForgedTargetHook &&
                  findForgedTargetHook(sWt, checker, sMergedTp) !== null
                ) {
                  return 'stdlib-global-obj';
                }
                continue;
              }
              if ((dWt.flags & TypeFlags.Any) !== 0) {
                const forged = findForgedTargetHook
                  ? findForgedTargetHook(sWt, checker, sMergedTp)
                  : null;
                if (forged) return forged;
                continue;
              }
              const h1 = checkValueFlow(dWt, dSk, sWt, dMergedTp, sMergedTp, true);
              if (h1) return h1;
              if (inspectReexposureHook) {
                const rSet = inspectReexposureHook(
                  dWt,
                  sWt,
                  dMergedTp,
                  sMergedTp,
                  flipEqTpPairs(eqTpPairs),
                  srcIgnoredTpIds,
                  dstIgnoredTpIds,
                  depth + 1,
                  pairs,
                );
                if (rSet.reexposesCap) pairSawReexposeCap = true;
                if (rSet.hazard) return rSet.hazard;
              }
            }
          }
          return null;
        };
        if (!found && info.nestedBridgeProps.size > 0) {
          for (const [propName, sPropType] of info.nestedBridgeProps) {
            const rawDProp = getPropSymbolOfType(dst, propName, checker);
            const dPropIsBuiltinSkipped = Boolean(
              rawDProp &&
                isBuiltinLibOnly((rawDProp.declarations ?? []) as AnyNode[]) &&
                (BUILTIN_FUNCTION_SKIP_PROPS.has(propName) ||
                  BUILTIN_UNIVERSAL_SKIP_PROPS.has(propName) ||
                  propName.startsWith('__@hasInstance')),
            );
            const dProp = dPropIsBuiltinSkipped ? undefined : rawDProp;
            const sPropSym =
              !dProp || (propName === 'prototype' && info.hasConstructSigs)
                ? getPropSymbolOfType(effSrc, propName, checker)
                : undefined;
            const isSynthClassProto = Boolean(
              propName === 'prototype' &&
                info.hasConstructSigs &&
                sPropSym &&
                ((sPropSym.declarations ?? []) as AnyNode[]).length === 0,
            );
            if (dProp) {
              const dPropType = checker.getTypeOfSymbol(dProp);
              found = checkValueFlow(sPropType, null, dPropType);
              if (!found && !propSymIsReadonlyFast(dProp)) {
                const skipSynthProtoTopSlot =
                  isSynthClassProto &&
                  dPropType &&
                  (dPropType.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0;
                if (
                  !skipSynthProtoTopSlot &&
                  !pairSawMutCov &&
                  slotLosesCapability(sPropType, dPropType)
                ) {
                  pairSawMutCov = true;
                }
                const srcSym = sPropSym ?? getPropSymbolOfType(effSrc, propName, checker);
                const sHasSetter = Boolean(
                  srcSym && ((srcSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0,
                );
                const dHasSetter = ((dProp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0;
                if (!found && (sHasSetter || dHasSetter)) {
                  const sWriteEntries = sHasSetter
                    ? getSetAccessorWriteEntries(effSrc, srcSym, checker)
                    : [];
                  const dWriteEntries = dHasSetter
                    ? getSetAccessorWriteEntries(dst, dProp, checker)
                    : [];
                  found = checkContraSetterWriteFlow(
                    dWriteEntries.length > 0
                      ? dWriteEntries
                      : [{ writeType: dPropType, tpMap: dstTpMap ?? null }],
                    sWriteEntries.length > 0
                      ? sWriteEntries
                      : [{ writeType: sPropType, tpMap: srcTpMap ?? null }],
                  );
                } else if (
                  !found &&
                  ((dProp.flags ?? 0) & (SymbolFlags.Method | SymbolFlags.GetAccessor)) === 0 &&
                  dPropType &&
                  sPropType &&
                  !isPurelyPrimitiveOrNullishType(dPropType, checker, 0, dstTpMap)
                ) {
                  const dPropSk = classifyStdlibType(dPropType, false, checker);
                  found = checkValueFlow(dPropType, dPropSk, sPropType, dstTpMap, srcTpMap, true);
                  if (!found && inspectReexposureHook) {
                    const rProp = inspectReexposureHook(
                      dPropType,
                      sPropType,
                      dstTpMap,
                      srcTpMap,
                      flipEqTpPairs(eqTpPairs),
                      srcIgnoredTpIds,
                      dstIgnoredTpIds,
                      depth + 1,
                      pairs,
                    );
                    if (rProp.reexposesCap) pairSawReexposeCap = true;
                    if (rProp.hazard) found = rProp.hazard;
                  }
                }
              }
              if (found) break;
            } else if (dstIdxInfos.length > 0) {
              for (const idxInfo of dstIdxInfos) {
                if (!propKeyMatchesIndexInfo(propName, idxInfo)) continue;
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                found = checkValueFlow(sPropType, null, iv);
                if (!found && !pairSawMutCov && !idxInfo.isReadonly) {
                  if (slotLosesCapability(sPropType, iv)) pairSawMutCov = true;
                }
                if (found) break;
              }
              if (found) break;
            } else if (
              !isSynthClassProto &&
              !pairSawWidthDrop &&
              droppedPropCarriesForgedOrBridgeHook?.(sPropType, checker)
            ) {
              pairSawWidthDrop = true;
            }
          }
        }
        if (!found && info.setterWriteProps && info.setterWriteProps.size > 0) {
          for (const [propName, sWriteEntries] of info.setterWriteProps) {
            const rawDProp = getPropSymbolOfType(dst, propName, checker);
            const dProp =
              rawDProp &&
              isBuiltinLibOnly((rawDProp.declarations ?? []) as AnyNode[]) &&
              (BUILTIN_FUNCTION_SKIP_PROPS.has(propName) ||
                BUILTIN_UNIVERSAL_SKIP_PROPS.has(propName) ||
                propName.startsWith('__@hasInstance'))
                ? undefined
                : rawDProp;
            if (dProp) {
              if (!propSymIsReadonlyFast(dProp)) {
                const dPropType = checker.getTypeOfSymbol(dProp);
                const dWriteEntries =
                  ((dProp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0
                    ? getSetAccessorWriteEntries(dst, dProp, checker)
                    : [];
                found = checkContraSetterWriteFlow(
                  dWriteEntries.length > 0
                    ? dWriteEntries
                    : dPropType
                      ? [{ writeType: dPropType, tpMap: dstTpMap ?? null }]
                      : [],
                  sWriteEntries,
                );
              }
              if (found) break;
            } else if (dstIdxInfos.length > 0) {
              for (const idxInfo of dstIdxInfos) {
                if (idxInfo.isReadonly || !propKeyMatchesIndexInfo(propName, idxInfo)) continue;
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                if (!iv) continue;
                found = checkContraSetterWriteFlow(
                  [{ writeType: iv, tpMap: dstTpMap ?? null }],
                  sWriteEntries,
                );
                if (found) break;
              }
              if (found) break;
            } else if (!pairSawWidthDrop) {
              for (const sWe of sWriteEntries) {
                const sMergedTp = mergeTpMaps(srcTpMap, sWe.tpMap);
                const resolvedSWt = resolveTp(sWe.writeType, sMergedTp) ?? sWe.writeType;
                const sUnmapped = collectUnmappedFreeTps(resolvedSWt, sMergedTp, checker);
                if (
                  sUnmapped.overflow ||
                  sUnmapped.ids.size > 0 ||
                  droppedPropCarriesForgedOrBridgeHook?.(resolvedSWt, checker)
                ) {
                  pairSawWidthDrop = true;
                  break;
                }
              }
            }
          }
        }
        if (!found && info.bridgeTypeArgs.length > 0) {
          let dArgs: AnyNode[] = [];
          try {
            if (dst.isTypeReference?.() || dst.isTupleType?.()) {
              dArgs = (checker.getTypeArguments?.(dst) ?? []) as AnyNode[];
            }
            if (dArgs.length === 0 && (dst.aliasTypeArguments?.length ?? 0) > 0) {
              dArgs = (dst.getAliasTypeArguments?.() ?? []) as AnyNode[];
            }
          } catch {
            dArgs = [];
          }
          if (dArgs.length > 0) {
            const sSym = effSrc.getSymbol?.();
            const dSym = dst.getSymbol?.();
            const sSymName = String(sSym?.name ?? '');
            const dSymName = String(dSym?.name ?? '');
            const sGroup =
              sSym && isBuiltinLibOnly((sSym.declarations ?? []) as AnyNode[])
                ? builtinContainerGroup(sSymName)
                : null;
            const dGroup =
              dSym && isBuiltinLibOnly((dSym.declarations ?? []) as AnyNode[])
                ? builtinContainerGroup(dSymName)
                : null;
            let mapIterTupleArgs: AnyNode[] | null = null;
            if (
              (sSymName === 'Map' || sSymName === 'ReadonlyMap') &&
              (dGroup === 'iter' ||
                dGroup === 'array' ||
                dGroup === 'set' ||
                isTupleOrTupleRef(dst))
            ) {
              const d0 = effectiveWithTp(dArgs[0], checker, dstTpMap);
              if (d0 && (d0.isTypeReference?.() || d0.isTupleType?.())) {
                mapIterTupleArgs = (checker.getTypeArguments?.(d0) ?? []) as AnyNode[];
              } else if (d0) {
                const p0 = checker.getPropertyOfType(d0, '0');
                const p1 = checker.getPropertyOfType(d0, '1');
                if (p0 || p1) {
                  mapIterTupleArgs = [
                    p0 ? checker.getTypeOfSymbol(p0) : undefined,
                    p1 ? checker.getTypeOfSymbol(p1) : undefined,
                  ];
                }
              }
            }
            const srcIsNonTupleArrToTuple =
              !mapIterTupleArgs &&
              info.isArrayOrTuple &&
              !isTupleOrTupleRef(effSrc) &&
              isTupleOrTupleRef(dst);
            let checkedMutCol = false;
            let dstIsMutCol = false;
            const checkContraArgPair = (
              cSrcArg: AnyNode,
              cDstArg: AnyNode,
            ): StdlibSpecialKind | null => {
              const cSk = classifyStdlibType(cSrcArg, false, checker);
              let cHaz = checkValueFlow(cSrcArg, cSk, cDstArg, dstTpMap, srcTpMap, true);
              if (!cHaz && inspectReexposureHook) {
                const rSub = inspectReexposureHook(
                  cSrcArg,
                  cDstArg,
                  dstTpMap,
                  srcTpMap,
                  flipEqTpPairs(eqTpPairs),
                  srcIgnoredTpIds,
                  dstIgnoredTpIds,
                  depth + 1,
                  pairs,
                );
                if (rSub.reexposesCap) pairSawReexposeCap = true;
                if (rSub.hazard) cHaz = rSub.hazard;
              }
              return cHaz;
            };
            for (const bta of info.bridgeTypeArgs) {
              const dVarMode =
                dGroup !== null ? builtinContainerArgVariance(dSymName, dGroup, bta.index) : 'cov';
              const sameOrIterGroup =
                dGroup !== null &&
                (dGroup === sGroup ||
                  ((sGroup === 'iter' || sGroup === 'aiter') &&
                    (dGroup === 'iter' || dGroup === 'aiter')));
              const tupleWithArrMethod =
                !mapIterTupleArgs &&
                ((isTupleOrTupleRef(effSrc) &&
                  ((dGroup === 'array' && (dSymName === 'Array' || dSymName === 'ReadonlyArray')) ||
                    isTupleOrTupleRef(dst))) ||
                  (info.isArrayOrTuple && isTupleOrTupleRef(dst)));
              const isContraOnly = sameOrIterGroup && dVarMode === 'contra';
              const isInvPair = (sameOrIterGroup && dVarMode === 'inv') || tupleWithArrMethod;
              const targetList = srcIsNonTupleArrToTuple
                ? dArgs
                : [
                    mapIterTupleArgs
                      ? mapIterTupleArgs[bta.index]
                      : bta.index < dArgs.length
                        ? dArgs[bta.index]
                        : info.isArrayOrTuple
                          ? dArgs[0]
                          : undefined,
                  ];
              for (const rawDTa of targetList) {
                if (!rawDTa) continue;
                const dTa = resolveTp(rawDTa, dstTpMap) ?? rawDTa;
                if (isContraOnly) {
                  found = checkContraArgPair(dTa, bta.argType);
                  if (found) break;
                  continue;
                }
                found = checkValueFlow(bta.argType, bta.sk, dTa);
                if (!found && isInvPair) {
                  if (
                    (dGroup === 'aiter' || sGroup === 'aiter') &&
                    bta.index === 1 &&
                    unwrapPromiseLikeHook
                  ) {
                    const dRets: AnyNode[] = [];
                    const sRets: AnyNode[] = [];
                    unwrapPromiseLikeHook(dTa, dRets, dstTpMap);
                    unwrapPromiseLikeHook(bta.argType, sRets, srcTpMap);
                    for (const dr of dRets.length > 0 ? dRets : [dTa]) {
                      for (const sr of sRets.length > 0 ? sRets : [bta.argType]) {
                        found = checkContraArgPair(dr, sr);
                        if (found) break;
                      }
                      if (found) break;
                    }
                  } else {
                    found = checkContraArgPair(dTa, bta.argType);
                  }
                }
                if (!found && !pairSawMutCov && !mapIterTupleArgs) {
                  if (!checkedMutCol) {
                    checkedMutCol = true;
                    dstIsMutCol =
                      (info.isArrayOrTuple && Boolean(checker.getPropertyOfType(dst, 'push'))) ||
                      isMutableBuiltinSink(dSymName);
                  }
                  if (dstIsMutCol && slotLosesCapability(bta.argType, dTa)) {
                    pairSawMutCov = true;
                  }
                }
                if (found) break;
              }
              if (found) break;
            }
          } else {
            if (info.isArrayOrTuple) {
              for (const bta of info.bridgeTypeArgs) {
                const dNumProp = checker.getPropertyOfType(dst, String(bta.index));
                if (dNumProp) {
                  const dNumType = checker.getTypeOfSymbol(dNumProp);
                  found = checkValueFlow(bta.argType, bta.sk, dNumType);
                  if (!found && !pairSawMutCov && !propSymIsReadonlyFast(dNumProp)) {
                    if (slotLosesCapability(bta.argType, dNumType)) pairSawMutCov = true;
                  }
                  if (found) break;
                }
                if (dstIdxInfos.length > 0) {
                  for (const idxInfo of dstIdxInfos) {
                    const iv = idxInfo?.valueType ?? idxInfo?.type;
                    found = checkValueFlow(bta.argType, bta.sk, iv);
                    if (!found && !pairSawMutCov && !idxInfo.isReadonly) {
                      if (slotLosesCapability(bta.argType, iv)) pairSawMutCov = true;
                    }
                    if (found) break;
                  }
                  if (found) break;
                } else if (
                  !dNumProp &&
                  !pairSawWidthDrop &&
                  (bta.sk || droppedPropCarriesForgedOrBridgeHook?.(bta.argType, checker))
                ) {
                  pairSawWidthDrop = true;
                }
              }
            }
            if (!found) {
              const dstSym = dst.getSymbol?.();
              const dstIsBuiltin = Boolean(
                dstSym && isBuiltinLibOnly((dstSym.declarations ?? []) as AnyNode[]),
              );
              const dstIsUnparamBuiltin =
                dstIsBuiltin && isUnparameterizedBuiltinInterface(dst, checker);
              if (!dstIsUnparamBuiltin) {
                const allDstProps = (checker.getPropertiesOfType(dst) ?? []) as AnyNode[];
                if (allDstProps.length > 512 && !dstIsBuiltin) pairSawMutCov = true;
                const dstProps = allDstProps.slice(0, 512);
                for (const dProp of dstProps) {
                  const pName = String(dProp.name);
                  if (
                    dstIsBuiltin &&
                    (BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
                      BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
                      pName.startsWith('__@hasInstance'))
                  ) {
                    continue;
                  }
                  const sProp = getPropSymbolOfType(effSrc, pName, checker);
                  if (!sProp) continue;
                  const sPropType = checker.getTypeOfSymbol(sProp);
                  const dPropType = checker.getTypeOfSymbol(dProp);
                  found = checkValueFlow(sPropType, null, dPropType);
                  if (!found && !pairSawMutCov && !propSymIsReadonlyFast(dProp)) {
                    if (slotLosesCapability(sPropType, dPropType)) pairSawMutCov = true;
                  }
                  if (found) break;
                }
              }
            }
          }
        }
        if (!found && info.bridgeIndexTypes.length > 0) {
          const allDstProps = (checker.getPropertiesOfType(dst) ?? []) as AnyNode[];
          if (allDstProps.length > 512) pairSawMutCov = true;
          const dstProps = allDstProps.slice(0, 512);
          for (const bit of info.bridgeIndexTypes) {
            if (dstIdxInfos.length === 0 && !pairSawWidthDrop) {
              if (bit.sk || droppedPropCarriesForgedOrBridgeHook?.(bit.valueType, checker)) {
                pairSawWidthDrop = true;
              }
            }
            for (const idxInfo of dstIdxInfos) {
              if (
                bit.idxInfo &&
                idxInfo &&
                !indexKeyDomainsOverlap(bit.idxInfo.keyType, idxInfo.keyType)
              )
                continue;
              const iv = idxInfo?.valueType ?? idxInfo?.type;
              found = checkValueFlow(bit.valueType, bit.sk, iv);
              if (!found && !pairSawMutCov && !idxInfo.isReadonly) {
                if (slotLosesCapability(bit.valueType, iv)) pairSawMutCov = true;
              }
              if (found) break;
            }
            if (found) break;
            for (const dProp of dstProps) {
              const pName = String(dProp.name);
              if (bit.idxInfo) {
                if (!indexKeyMatchesPropName(bit.idxInfo, pName)) continue;
              } else {
                if (bit.keyKind === 'number' && !isCanonicalNumericPropertyName(pName)) continue;
                if (bit.keyKind === 'symbol' && !pName.startsWith('__@')) continue;
                if (bit.keyKind === 'string' && pName.startsWith('__@')) continue;
              }
              if (
                BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
                BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
                pName.startsWith('__@hasInstance')
              ) {
                continue;
              }
              const dPropType = checker.getTypeOfSymbol(dProp);
              found = checkValueFlow(bit.valueType, bit.sk, dPropType);
              if (!found && !propSymIsReadonlyFast(dProp)) {
                if (!pairSawMutCov && slotLosesCapability(bit.valueType, dPropType))
                  pairSawMutCov = true;
                if (((dProp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0) {
                  const dWriteEntries = getSetAccessorWriteEntries(dst, dProp, checker);
                  found = checkContraSetterWriteFlow(
                    dWriteEntries.length > 0
                      ? dWriteEntries
                      : dPropType
                        ? [{ writeType: dPropType, tpMap: dstTpMap ?? null }]
                        : [],
                    [{ writeType: bit.valueType, tpMap: srcTpMap ?? null }],
                  );
                }
              }
              if (found) break;
            }
            if (found) break;
          }
          if (!found && checkIndexVsResolvedPropsHook) {
            const idxRes = checkIndexVsResolvedPropsHook(effSrc, dst, checker, {
              idxTpMap: srcTpMap,
              propTpMap: dstTpMap,
              eqTpPairs,
              idxIgnoredTpIds: srcIgnoredTpIds,
              propIgnoredTpIds: dstIgnoredTpIds,
              depth: depth + 1,
              activePairs: pairs,
            });
            if (idxRes.sawMutCov) pairSawMutCov = true;
            if (idxRes.sawWidthDrop) pairSawWidthDrop = true;
            if (idxRes.sawReexposeCap) pairSawReexposeCap = true;
            if (idxRes.hazard) found = idxRes.hazard;
          }
        }
        if (!found && (info.hasCallSigs || info.hasConstructSigs)) {
          const sigKinds: number[] = [];
          if (info.hasCallSigs) sigKinds.push(SignatureKind.Call);
          if (info.hasConstructSigs) sigKinds.push(SignatureKind.Construct);
          let srcArms: AnyNode[] | null = null;
          for (const sigKind of sigKinds) {
            if (found) break;
            const dstSigs = (checker.getSignaturesOfType(dst, sigKind) ?? []) as AnyNode[];
            if (dstSigs.length === 0) {
              if (
                !pairSawWidthDrop &&
                !isFunctionObjectType(dst) &&
                droppedPropCarriesForgedOrBridgeHook?.(effSrc, checker)
              ) {
                pairSawWidthDrop = true;
              }
              continue;
            }
            if (dstSigs.length > MAX_UNION_SIGS) {
              found = 'stdlib-global-obj';
              break;
            }
            if (!srcArms) {
              srcArms = [];
              stripNullishArms(effSrc, checker, srcArms, 0, srcTpMap);
            }
            for (const sArm of srcArms) {
              if (found) break;
              const srcSigs = (checker.getSignaturesOfType(sArm, sigKind) ?? []) as AnyNode[];
              if (srcSigs.length === 0) continue;
              if (srcSigs.length > MAX_UNION_SIGS) {
                found = 'stdlib-global-obj';
                break;
              }
              for (let si = 0; si < dstSigs.length && !found; si++) {
                const dSig = dstSigs[si]!;
                for (let sj = 0; sj < srcSigs.length && !found; sj++) {
                  const sSig = srcSigs[sj]!;
                  if (
                    !srcOverloadCanImplementDstSig(dSig, sSig, srcSigs, checker, dstTpMap, srcTpMap)
                  )
                    continue;
                  const sigRes = compareSignaturePair(
                    dSig,
                    sSig,
                    checker,
                    depth,
                    pairs,
                    skipDstPred,
                    skipBareTpSlotLoss,
                    dstTpMap,
                    srcTpMap,
                    eqTpPairs,
                    dstIgnoredTpIds,
                    srcIgnoredTpIds,
                    curDstUnassignableUnionSelf,
                  );
                  if (sigRes.sawMutCov) pairSawMutCov = true;
                  if (sigRes.sawWidthDrop) pairSawWidthDrop = true;
                  if (sigRes.sawReexposeCap) pairSawReexposeCap = true;
                  found = sigRes.hazard;
                  if (found) break;
                }
              }
            }
          }
        }
        if (!found && evalLateBoundMembersHook) {
          const lateRes = evalLateBoundMembersHook(effSrc, dst, checker, {
            includeSrcAncestors: true,
            includeDstAncestors: true,
            srcTpMap,
            dstTpMap,
            eqTpPairs,
            dstIgnoredTpIds,
            srcIgnoredTpIds,
            depth,
            activePairs: pairs,
          });
          if (lateRes.sawMutCov) pairSawMutCov = true;
          if (lateRes.sawWidthDrop) pairSawWidthDrop = true;
          if (lateRes.sawReexposeCap) pairSawReexposeCap = true;
          if (lateRes.hazard) found = lateRes.hazard;
        }
      } catch {
        found = null;
      }
      pairs.delete(pKey);
      const poppedMin = cycSt.minStack.pop()!;
      cycSt.idxMap.delete(pKey);
      if (cycSt.minStack.length > 0 && poppedMin < cycSt.minStack[cycSt.minStack.length - 1]!) {
        cycSt.minStack[cycSt.minStack.length - 1] = poppedMin;
      }
      if (pairSawMutCov) sawMutCov = true;
      if (pairSawWidthDrop) sawWidthDrop = true;
      if (pairSawReexposeCap) sawReexposeCap = true;
      if (
        !hasTpSubst &&
        !cycSt.hitDepth &&
        (poppedMin >= myIdx || found !== null) &&
        erasedPairCache.size < 256_000
      ) {
        erasedPairCache.set(pKey, {
          hazard: found,
          sawMutCov: pairSawMutCov,
          ...(pairSawWidthDrop ? { sawWidthDrop: true } : {}),
          ...(pairSawReexposeCap ? { sawReexposeCap: true } : {}),
        });
      }
      if (found) return { hazard: found, sawMutCov, sawWidthDrop, sawReexposeCap };
    }
    return { hazard: null, sawMutCov, sawWidthDrop, sawReexposeCap };
  };

  const symMayHavePredCache = new Map<number, boolean>();
  const symbolMayHaveUserTypePredicate = (symbol: AnyNode, checker: AnyNode): boolean => {
    if (!symbol) return false;
    const cached = symMayHavePredCache.get(symbol.id);
    if (cached !== undefined) return cached;
    symMayHavePredCache.set(symbol.id, false);
    let target = symbol;
    if (symbol.flags & SymbolFlags.Alias) {
      try {
        target = checker.getAliasedSymbol(symbol) ?? symbol;
      } catch {
        target = symbol;
      }
    }
    const handles = (target.declarations ?? []) as AnyNode[];
    let result = false;
    let inspectSymbolType = false;
    if (handles.length > 0 && !handles.every((h) => !String(h.path).startsWith(`${VROOT}/`))) {
      for (const h of handles) {
        const hPath = String(h.path);
        if (!hPath.startsWith(`${VROOT}/`)) continue;
        if (!fileByCanon.has(hPath)) {
          inspectSymbolType = true;
          continue;
        }
        const hKey = `${hPath}:${h.index}`;
        if (definitePredDeclKeys.has(hKey)) {
          result = true;
          break;
        }
        if (predFreeDeclKeys.has(hKey)) {
          continue;
        }
        inspectSymbolType = true;
      }
      if (!result && inspectSymbolType) {
        try {
          const symType = checker.getTypeOfSymbol(target);
          const sArms: AnyNode[] = [];
          stripNullishArms(symType, checker, sArms);
          for (const sArm of sArms) {
            for (const sig of (checker.getSignaturesOfType(sArm, SignatureKind.Call) ??
              []) as AnyNode[]) {
              const sDecl = sig.declaration;
              if (sDecl && nonPredSigKeys.has(`${sDecl.path}:${sDecl.index}`)) {
                continue;
              }
              if (checker.getTypePredicateOfSignature?.(sig)) {
                result = true;
                break;
              }
            }
            if (result) break;
          }
        } catch {
          result = true;
        }
      }
    }
    symMayHavePredCache.set(symbol.id, result);
    return result;
  };

  const collectConcreteTypeArms = (
    given: AnyNode,
    out: AnyNode[],
    checker: AnyNode,
    depth = 0,
    tpMap?: TpSubstMap | null,
  ): void => {
    if (!given || depth > 4) return;
    const resolved = tpMap ? (resolveTp(given, tpMap) ?? given) : given;
    const pushUnique = (t: AnyNode): void => {
      if (!out.some((x) => x.id === t.id)) out.push(t);
    };
    if (resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) {
      pushUnique(resolved);
      return;
    }
    if (
      resolved.flags &
      (TypeFlags.Any | TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)
    ) {
      return;
    }
    if (resolved.flags & TypeFlags.Union) {
      let parts: AnyNode[] | null = null;
      try {
        parts = typesOf(resolved);
      } catch {
        exState.typeErrors++;
        pushUnique(resolved);
        return;
      }
      for (const u of parts) {
        collectConcreteTypeArms(u, out, checker, depth + 1, tpMap);
      }
      return;
    }
    pushUnique(resolved);
  };

  const typeHasNonPrimIndexSig = (t: AnyNode, checker: AnyNode): boolean => {
    if (!checker.getIndexInfosOfType) return false;
    try {
      for (const info of (checker.getIndexInfosOfType(t) ?? []) as AnyNode[]) {
        const iv = info?.valueType ?? info?.type;
        if (!iv) return true;
        const effIv = effective(iv, checker);
        if (
          !effIv ||
          (effIv.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0
        ) {
          return true;
        }
        if (typeHasCallOrConstruct(effIv, checker) || effIv.getSymbol?.()?.name === 'Function') {
          return true;
        }
      }
    } catch {
      return false;
    }
    return false;
  };

  const builtinHazardPropMayForge = (propSym: AnyNode, checker: AnyNode): boolean => {
    try {
      const pt = checker.getTypeOfSymbol(propSym);
      if (!pt) return true;
      const eff = checker.getNonNullableType?.(effective(pt, checker)) ?? effective(pt, checker);
      if (!eff) return true;
      if (eff.flags & (TypeFlags.Any | TypeFlags.Unknown)) return true;
      for (const sig of (checker.getSignaturesOfType(eff, SignatureKind.Call) ?? []) as AnyNode[]) {
        const params = (sig.getParameters?.() ?? []) as AnyNode[];
        if (params.length >= 2 || sig.hasRestParameter) return true;
        const ret = checker.getReturnTypeOfSignature(sig);
        if (ret && (ret.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return true;
        if (ret && ret.getSymbol?.()?.name === 'Function') return true;
      }
    } catch {
      return true;
    }
    return false;
  };

  const isOpaqueObjectEnumTarget = (given: AnyNode, checker: AnyNode): boolean => {
    const eff = effective(given, checker);
    if (!eff) return true;
    if ((eff.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0)
      return true;
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    for (const arm of arms) {
      if ((arm.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0)
        return true;
      if ((arm.flags & TypeFlags.Object) === 0) continue;
      try {
        const aSym = arm.getSymbol?.();
        if (aSym?.name === 'Object' && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[])) {
          return true;
        }
        if (
          (checker.getPropertiesOfType(arm) ?? []).length === 0 &&
          (checker.getIndexInfosOfType?.(arm) ?? []).length === 0 &&
          !typeHasCallOrConstruct(arm, checker)
        ) {
          return true;
        }
      } catch {
        return true;
      }
    }
    return false;
  };

  const PURE_PRIMITIVE_OR_NULLISH_FLAGS =
    TypeFlags.StringLike |
    TypeFlags.NumberLike |
    TypeFlags.BooleanLike |
    TypeFlags.BigIntLike |
    TypeFlags.ESSymbolLike |
    TypeFlags.Void |
    TypeFlags.Undefined |
    TypeFlags.Null |
    TypeFlags.Never;

  const purePrimTypeCache = new Map<number, boolean>();
  const isPurelyPrimitiveOrNullishType = (
    given: AnyNode,
    checker: AnyNode,
    depth = 0,
    tpMap?: TpSubstMap | null,
  ): boolean => {
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const gid = !hasTpMap && depth === 0 && typeof given?.id === 'number' ? given.id : -1;
    if (gid >= 0) {
      const cached = purePrimTypeCache.get(gid);
      if (cached !== undefined) return cached;
    }
    const t = effectiveWithTp(given, checker, tpMap);
    let res = false;
    if (t && depth <= 8) {
      if (
        (t.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.NonPrimitive |
            TypeFlags.Object |
            TypeFlags.TypeParameter)) !==
        0
      ) {
        res = false;
      } else if ((t.flags & TypeFlags.Union) !== 0) {
        const parts = typesOf(t);
        res =
          parts.length > 0 &&
          parts.every((u) => isPurelyPrimitiveOrNullishType(u, checker, depth + 1, tpMap));
      } else if ((t.flags & TypeFlags.Intersection) !== 0) {
        const parts = typesOf(t);
        res =
          parts.length > 0 &&
          parts.some((u) => isPurelyPrimitiveOrNullishType(u, checker, depth + 1, tpMap));
      } else {
        res = (t.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0;
      }
    }
    if (gid >= 0 && purePrimTypeCache.size < 32_000) purePrimTypeCache.set(gid, res);
    return res;
  };

  const BUILTIN_FORGING_INTERFACES = new Set<string>([
    'Function',
    'CallableFunction',
    'NewableFunction',
    'PropertyDescriptor',
    'IArguments',
  ]);

  const pureTargetHazardCache = new Map<number, StdlibSpecialKind | null>();
  const computeForgedTargetCapability = (
    given: AnyNode,
    compareArms: AnyNode[],
    tpWitnessArms: AnyNode[],
    inHasAny: boolean,
    checker: AnyNode,
    structDepth: number,
    wrapDepth: number,
    inProgress: Set<number>,
    tpMap?: TpSubstMap | null,
    sIgnoredTpIds?: ReadonlySet<number>,
    cmpTpMap?: TpSubstMap | null,
    cmpIgnoredTpIds?: ReadonlySet<number>,
    eqTpPairs?: TpPairMap | null,
  ): { hazard: StdlibSpecialKind | null; hitCycle: boolean; hitCap: boolean } => {
    const resolved = resolveTp(given, tpMap) ?? given;
    if (!resolved) return { hazard: null, hitCycle: false, hitCap: false };
    if (structDepth > 16 || wrapDepth > 24) return { hazard: null, hitCycle: false, hitCap: true };
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const hasSIgnored = Boolean(sIgnoredTpIds && sIgnoredTpIds.size > 0);
    const hasCmpTpMap = Boolean(cmpTpMap && cmpTpMap.size > 0);
    const hasCmpIgnored = Boolean(cmpIgnoredTpIds && cmpIgnoredTpIds.size > 0);
    const hasEqTpPairs = Boolean(eqTpPairs && eqTpPairs.size > 0);
    const resolveCmp = (t: AnyNode | undefined): AnyNode | undefined =>
      t && cmpTpMap ? (resolveTp(t, cmpTpMap) ?? t) : t;
    const tpWitnessCovers = (wa: AnyNode, srcTp: AnyNode): boolean => {
      const rWa = resolveCmp(wa) ?? wa;
      if (rWa.id === srcTp.id) return true;
      return Boolean(
        (srcTp.flags & TypeFlags.TypeParameter) !== 0 &&
          (rWa.flags & TypeFlags.TypeParameter) !== 0 &&
          eqTpPairs?.get(srcTp.id)?.has(rWa.id),
      );
    };
    if (resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) {
      if (sIgnoredTpIds?.has(resolved.id)) {
        const effConstraint = effective(resolved, checker);
        if (!effConstraint) return { hazard: null, hitCycle: false, hitCap: false };
        return computeForgedTargetCapability(
          effConstraint,
          compareArms,
          tpWitnessArms,
          inHasAny,
          checker,
          structDepth,
          wrapDepth + 1,
          inProgress,
          tpMap,
          sIgnoredTpIds,
          cmpTpMap,
          cmpIgnoredTpIds,
          eqTpPairs,
        );
      }
      if (
        tpWitnessArms.length > 0 &&
        tpWitnessArms.some((wa) => tpWitnessCovers(wa, resolved)) &&
        tpWitnessArms.every(
          (wa) =>
            tpWitnessCovers(wa, resolved) ||
            isPurelyPrimitiveOrNullishType(wa, checker, 0, cmpTpMap),
        )
      ) {
        return { hazard: null, hitCycle: false, hitCap: false };
      }
      let constraint: AnyNode;
      try {
        constraint =
          resolved.flags & TypeFlags.TypeParameter
            ? effectiveWithTp(resolved, checker, tpMap)
            : resolveTp(checker.getBaseConstraintOfType?.(resolved), tpMap);
      } catch {
        constraint = undefined;
      }
      if (constraint && isPurelyPrimitiveOrNullishType(constraint, checker, 0, tpMap)) {
        return { hazard: null, hitCycle: false, hitCap: false };
      }
      return { hazard: 'stdlib-global-obj', hitCycle: false, hitCap: false };
    }
    if (resolved.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      let sawCycle = false;
      let sawCap = false;
      let parts: AnyNode[] = [];
      try {
        parts = typesOf(resolved);
      } catch {
        return { hazard: 'stdlib-global-obj', hitCycle: false, hitCap: false };
      }
      if (
        (resolved.flags & TypeFlags.Union) !== 0 &&
        !inHasAny &&
        !hasSIgnored &&
        compareArms.length > 0
      ) {
        const collectConcreteNonPrimArms = (
          g: AnyNode,
          tpSub: TpSubstMap | null | undefined,
          outList: AnyNode[],
          d: number,
        ): boolean => {
          if (!g || d > 8) return false;
          if (isPurelyPrimitiveOrNullishType(g, checker, 0, tpSub)) return true;
          const e = effectiveWithTp(g, checker, tpSub);
          if (
            !e ||
            (e.flags &
              (TypeFlags.Any |
                TypeFlags.Unknown |
                TypeFlags.NonPrimitive |
                DEFERRED_TYPE_PARAM_FLAGS)) !==
              0
          ) {
            return false;
          }
          if ((e.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0) return true;
          if ((e.flags & TypeFlags.Union) !== 0) {
            return typesOf(e).every((u) => collectConcreteNonPrimArms(u, tpSub, outList, d + 1));
          }
          outList.push(e);
          return true;
        };
        const sNonPrimArms: AnyNode[] = [];
        const sBounded = collectConcreteNonPrimArms(resolved, tpMap, sNonPrimArms, 0);
        const cNonPrimArms: AnyNode[] = [];
        const cBounded =
          sBounded &&
          compareArms.every((a) => collectConcreteNonPrimArms(a, cmpTpMap, cNonPrimArms, 0));
        if (sBounded && cBounded && sNonPrimArms.length > 1 && cNonPrimArms.length > 0) {
          const sIds = new Set(sNonPrimArms.map((a) => a.id));
          const cIds = new Set(cNonPrimArms.map((a) => a.id));
          if (
            !hasTpMap &&
            !hasCmpTpMap &&
            sIds.size === cIds.size &&
            [...sIds].every((id) => cIds.has(id))
          ) {
            return { hazard: null, hitCycle: false, hitCap: false };
          }
          if (cNonPrimArms.length > 1 && wrapDepth < 20) {
            const armShapesMatch = (a: AnyNode, b: AnyNode): boolean => {
              if (!hasTpMap && !hasCmpTpMap && a.id === b.id) return true;
              if (
                (a.flags & TypeFlags.TypeParameter) !== 0 &&
                (b.flags & TypeFlags.TypeParameter) !== 0 &&
                (eqTpPairs?.get(a.id)?.has(b.id) || eqTpPairs?.get(b.id)?.has(a.id))
              ) {
                return true;
              }
              const aCall = typeHasCallOrConstruct(a, checker);
              const bCall = typeHasCallOrConstruct(b, checker);
              if (aCall !== bCall) return false;
              if (aCall) return true;
              const aSym = a.getSymbol?.();
              const bSym = b.getSymbol?.();
              if (aSym && bSym && String(aSym.name) === String(bSym.name)) return true;
              return false;
            };
            const pairsClean = (sa: AnyNode, ca: AnyNode): boolean => {
              if (!armShapesMatch(sa, ca)) return false;
              if (!hasTpMap && !hasCmpTpMap && sa.id === ca.id) return true;
              const fwd = computeForgedTargetCapability(
                sa,
                [ca],
                tpWitnessArms.length > 0 ? [ca] : [],
                false,
                checker,
                structDepth,
                wrapDepth + 1,
                inProgress,
                tpMap,
                sIgnoredTpIds,
                cmpTpMap,
                cmpIgnoredTpIds,
                eqTpPairs,
              );
              if (fwd.hitCycle) sawCycle = true;
              if (fwd.hitCap) sawCap = true;
              if (fwd.hazard || fwd.hitCap) return false;
              const rev = computeForgedTargetCapability(
                ca,
                [sa],
                tpWitnessArms.length > 0 ? [sa] : [],
                false,
                checker,
                structDepth,
                wrapDepth + 1,
                inProgress,
                cmpTpMap,
                cmpIgnoredTpIds,
                tpMap,
                sIgnoredTpIds,
                flipEqTpPairs(eqTpPairs),
              );
              if (rev.hitCycle) sawCycle = true;
              if (rev.hitCap) sawCap = true;
              return !rev.hazard && !rev.hitCap;
            };
            const unmatchedC = new Set(cNonPrimArms.map((_, idx) => idx));
            let allSCovered = true;
            for (const sa of sNonPrimArms) {
              let sOk = false;
              for (let ci = 0; ci < cNonPrimArms.length; ci++) {
                if (pairsClean(sa, cNonPrimArms[ci]!)) {
                  unmatchedC.delete(ci);
                  sOk = true;
                }
              }
              if (!sOk) {
                allSCovered = false;
                break;
              }
            }
            if (allSCovered && unmatchedC.size === 0) {
              return { hazard: null, hitCycle: sawCycle, hitCap: sawCap };
            }
          }
        }
      }
      for (const u of parts) {
        const sub = computeForgedTargetCapability(
          u,
          compareArms,
          tpWitnessArms,
          inHasAny,
          checker,
          structDepth,
          wrapDepth + 1,
          inProgress,
          tpMap,
          sIgnoredTpIds,
          cmpTpMap,
          cmpIgnoredTpIds,
          eqTpPairs,
        );
        if (sub.hitCycle) sawCycle = true;
        if (sub.hitCap) sawCap = true;
        if (sub.hazard) return { hazard: sub.hazard, hitCycle: sawCycle, hitCap: sawCap };
      }
      return { hazard: null, hitCycle: sawCycle, hitCap: sawCap };
    }
    const pArm = effectiveWithTp(resolved, checker, tpMap);
    if (!pArm) return { hazard: null, hitCycle: false, hitCap: false };
    if (
      pArm.flags &
      (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Unknown | TypeFlags.NonPrimitive)
    ) {
      return { hazard: null, hitCycle: false, hitCap: false };
    }
    if (pArm.flags & TypeFlags.Any) {
      return inHasAny
        ? { hazard: null, hitCycle: false, hitCap: false }
        : { hazard: 'stdlib-global-obj', hitCycle: false, hitCap: false };
    }
    const isPureQuery =
      !hasTpMap &&
      !hasSIgnored &&
      !hasCmpTpMap &&
      !hasCmpIgnored &&
      !hasEqTpPairs &&
      compareArms.length === 0 &&
      tpWitnessArms.length === 0 &&
      !inHasAny;
    const cachedPure = !hasTpMap ? pureTargetHazardCache.get(pArm.id) : undefined;
    if (cachedPure === null) return { hazard: null, hitCycle: false, hitCap: false };
    if (isPureQuery && cachedPure !== undefined)
      return { hazard: cachedPure, hitCycle: false, hitCap: false };
    if (!hasTpMap && !isPureQuery && cachedPure === undefined) {
      const pureProbe = computeForgedTargetCapability(
        pArm,
        [],
        [],
        false,
        checker,
        0,
        0,
        new Set<number>(),
      );
      if (pureProbe.hazard === null && !pureProbe.hitCap) {
        return { hazard: null, hitCycle: false, hitCap: false };
      }
    }
    if (inProgress.has(pArm.id)) return { hazard: null, hitCycle: true, hitCap: false };
    inProgress.add(pArm.id);
    let sawCycle = false;
    let sawCap = false;
    const finish = (
      hazard: StdlibSpecialKind | null,
    ): { hazard: StdlibSpecialKind | null; hitCycle: boolean; hitCap: boolean } => {
      inProgress.delete(pArm.id);
      if (isPureQuery && (hazard !== null || ((!sawCycle || inProgress.size === 0) && !sawCap))) {
        pureTargetHazardCache.set(pArm.id, hazard);
      }
      return { hazard, hitCycle: sawCycle, hitCap: sawCap };
    };
    const structCompareArms: AnyNode[] = [];
    if (compareArms.length > 0) {
      let hasUnboundedNonPrimArm = false;
      const pushExpanded = (a: AnyNode, d: number): void => {
        if (!a || d > 8 || hasUnboundedNonPrimArm) return;
        if (isPurelyPrimitiveOrNullishType(a, checker, 0, cmpTpMap)) return;
        const eff = effectiveWithTp(a, checker, cmpTpMap);
        if (!eff || (eff.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
          hasUnboundedNonPrimArm = true;
          return;
        }
        if ((eff.flags & (TypeFlags.Any | PURE_PRIMITIVE_OR_NULLISH_FLAGS)) !== 0) {
          return;
        }
        if (eff.flags & TypeFlags.Union) {
          for (const u of typesOf(eff)) pushExpanded(u, d + 1);
          return;
        }
        structCompareArms.push(eff);
      };
      for (const a of compareArms) pushExpanded(a, 0);
      if (hasUnboundedNonPrimArm) structCompareArms.length = 0;
    }
    const nonPrimTpWitnessArms = tpWitnessArms.filter(
      (wa) => !isPurelyPrimitiveOrNullishType(wa, checker, 0, cmpTpMap),
    );
    try {
      const pSk = classifyStdlibType(pArm, false, checker);
      if (
        pSk &&
        !inHasAny &&
        !(
          structCompareArms.length > 0 &&
          structCompareArms.every((ia) => classifyStdlibType(ia, false, checker) === pSk)
        )
      ) {
        return finish(pSk);
      }
      const aSym = pArm.getSymbol?.();
      const isBuiltinSym = Boolean(
        aSym &&
          isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]) &&
          ((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      if (
        isBuiltinSym &&
        BUILTIN_FORGING_INTERFACES.has(String(aSym.name)) &&
        !inHasAny &&
        !(
          structCompareArms.length > 0 &&
          structCompareArms.every((ia) => ia.getSymbol?.()?.name === aSym.name)
        )
      ) {
        return finish('stdlib-global-obj');
      }
      const armHasCall = typeHasCallOrConstruct(pArm, checker);
      if (armHasCall) {
        if (
          !inHasAny &&
          !(
            structCompareArms.length > 0 &&
            structCompareArms.every((ia) => typeHasCallOrConstruct(ia, checker))
          )
        ) {
          return finish('stdlib-global-obj');
        }
        if (structDepth < 16) {
          for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
            const pSigs = (checker.getSignaturesOfType(pArm, sigKind) ?? []) as AnyNode[];
            if (pSigs.length === 0) continue;
            if (pSigs.length > MAX_UNION_SIGS) {
              if (!inHasAny) return finish('stdlib-global-obj');
              sawCap = true;
              continue;
            }
            const iaSigGroups: AnyNode[][] = [];
            const iaSigMap = new Map<AnyNode, AnyNode[]>();
            const iSigsAll: AnyNode[] = [];
            let allCompareHaveSig = structCompareArms.length > 0;
            if (structCompareArms.length > 0) {
              for (const ia of structCompareArms) {
                const iaSigs = (checker.getSignaturesOfType(ia, sigKind) ?? []) as AnyNode[];
                if (iaSigs.length === 0) {
                  allCompareHaveSig = false;
                  break;
                }
                iaSigGroups.push(iaSigs);
                iaSigMap.set(ia, iaSigs);
                for (const iSig of iaSigs) iSigsAll.push(iSig);
              }
              if (!allCompareHaveSig) iSigsAll.length = 0;
            }
            const wSigsAll: AnyNode[] = [];
            let allHaveWSig = nonPrimTpWitnessArms.length > 0;
            if (nonPrimTpWitnessArms.length > 0) {
              for (const wa of nonPrimTpWitnessArms) {
                const wSigs = (checker.getSignaturesOfType(wa, sigKind) ?? []) as AnyNode[];
                if (wSigs.length === 0) {
                  allHaveWSig = false;
                  break;
                }
                for (const wSig of wSigs) wSigsAll.push(wSig);
              }
              if (!allHaveWSig) wSigsAll.length = 0;
            }
            const evalSigWithCmpSigs = (
              pSig: AnyNode,
              cmpSigs: AnyNode[],
              witSigs: AnyNode[],
              curEqPairs: TpPairMap | null | undefined,
            ): { hazard: StdlibSpecialKind | null; hitCycle: boolean; hitCap: boolean } => {
              let localCycle = false;
              let localCap = false;
              const inRetArms: AnyNode[] = [];
              let inRetHasAny = inHasAny;
              if (cmpSigs.length > 0) {
                let allRetAny = true;
                for (const iSig of cmpSigs) {
                  const iRet = resolveCmp(checker.getReturnTypeOfSignature(iSig));
                  if (iRet) {
                    if ((iRet.flags & TypeFlags.Any) === 0) allRetAny = false;
                    collectConcreteTypeArms(iRet, inRetArms, checker, 0, cmpTpMap);
                  } else {
                    allRetAny = false;
                  }
                }
                if (allRetAny) inRetHasAny = true;
              }
              const inRetTpArms: AnyNode[] = [];
              for (const wSig of witSigs) {
                const wRet = checker.getReturnTypeOfSignature(wSig);
                if (wRet) collectConcreteTypeArms(wRet, inRetTpArms, checker, 0, cmpTpMap);
              }
              const pRet = checker.getReturnTypeOfSignature(pSig);
              if (pRet) {
                const sub = computeForgedTargetCapability(
                  pRet,
                  inRetArms,
                  inRetTpArms,
                  inRetHasAny,
                  checker,
                  structDepth + 1,
                  wrapDepth + 1,
                  inProgress,
                  tpMap,
                  sIgnoredTpIds,
                  cmpTpMap,
                  cmpIgnoredTpIds,
                  curEqPairs,
                );
                if (sub.hitCycle) localCycle = true;
                if (sub.hitCap) localCap = true;
                if (sub.hazard)
                  return { hazard: sub.hazard, hitCycle: localCycle, hitCap: localCap };
              }
              const pThisSym = pSig.getThisParameter?.();
              if (pThisSym) {
                const pThisT = checker.getTypeOfSymbol(pThisSym);
                if (pThisT && !isPurelyPrimitiveOrNullishType(pThisT, checker, 0, tpMap)) {
                  const inThisArms: AnyNode[] = [];
                  const inThisTpArms: AnyNode[] = [];
                  let inThisHasAny = inHasAny;
                  let shouldCheckThis = cmpSigs.length === 0;
                  if (cmpSigs.length > 0) {
                    let allHaveThis = true;
                    let allThisAny = true;
                    for (const iSig of cmpSigs) {
                      const iThisSym = iSig.getThisParameter?.();
                      const iThisT = resolveCmp(
                        iThisSym ? checker.getTypeOfSymbol(iThisSym) : undefined,
                      );
                      if (!iThisT) {
                        allHaveThis = false;
                        break;
                      }
                      if ((iThisT.flags & TypeFlags.Any) === 0) allThisAny = false;
                      collectConcreteTypeArms(iThisT, inThisArms, checker, 0, cmpTpMap);
                    }
                    if (!allHaveThis) {
                      inThisArms.length = 0;
                    } else {
                      shouldCheckThis = true;
                      if (allThisAny) inThisHasAny = true;
                    }
                  }
                  if (witSigs.length > 0) {
                    let allWThis = true;
                    for (const wSig of witSigs) {
                      const wThisSym = wSig.getThisParameter?.();
                      const wThisT = wThisSym ? checker.getTypeOfSymbol(wThisSym) : undefined;
                      if (!wThisT) {
                        allWThis = false;
                        break;
                      }
                      collectConcreteTypeArms(wThisT, inThisTpArms, checker, 0, cmpTpMap);
                    }
                    if (!allWThis) inThisTpArms.length = 0;
                  }
                  if (shouldCheckThis) {
                    const subT = computeForgedTargetCapability(
                      pThisT,
                      inThisArms,
                      inThisTpArms,
                      inThisHasAny,
                      checker,
                      structDepth + 1,
                      wrapDepth + 1,
                      inProgress,
                      tpMap,
                      sIgnoredTpIds,
                      cmpTpMap,
                      cmpIgnoredTpIds,
                      curEqPairs,
                    );
                    if (subT.hitCycle) localCycle = true;
                    if (subT.hitCap) localCap = true;
                    if (subT.hazard)
                      return { hazard: subT.hazard, hitCycle: localCycle, hitCap: localCap };
                  }
                }
              }
              const pShape = getSigExpandedShape(pSig, checker);
              if (pShape.overflow) {
                return {
                  hazard: !inHasAny ? 'stdlib-global-obj' : null,
                  hitCycle: localCycle,
                  hitCap: true,
                };
              }
              const iShapes = cmpSigs.map((is) => getSigExpandedShape(is, checker));
              const wShapes = witSigs.map((ws) => getSigExpandedShape(ws, checker));
              const pSlots =
                pShape.flatTypes.length > pShape.positional.length
                  ? pShape.flatTypes
                  : pShape.positional;
              for (let pi = 0; pi < pSlots.length; pi++) {
                const pPt = pSlots[pi];
                if (!pPt || isPurelyPrimitiveOrNullishType(pPt, checker, 0, tpMap)) continue;
                const inPtArms: AnyNode[] = [];
                const inPtTpArms: AnyNode[] = [];
                let inPtHasAny = inHasAny;
                if (cmpSigs.length > 0) {
                  let allHaveParam = true;
                  let allPtAny = true;
                  for (let si = 0; si < cmpSigs.length; si++) {
                    const iPt = resolveCmp(
                      slotParamAtOrTail(cmpSigs[si], iShapes[si]!, pi, checker),
                    );
                    if (!iPt) {
                      allHaveParam = false;
                      break;
                    }
                    if ((iPt.flags & TypeFlags.Any) === 0) allPtAny = false;
                    collectConcreteTypeArms(iPt, inPtArms, checker, 0, cmpTpMap);
                  }
                  if (!allHaveParam) inPtArms.length = 0;
                  else if (allPtAny) inPtHasAny = true;
                }
                if (witSigs.length > 0) {
                  let allWParam = true;
                  for (let wi = 0; wi < witSigs.length; wi++) {
                    const wPt = slotParamAtOrTail(witSigs[wi], wShapes[wi]!, pi, checker);
                    if (!wPt) {
                      allWParam = false;
                      break;
                    }
                    collectConcreteTypeArms(wPt, inPtTpArms, checker, 0, cmpTpMap);
                  }
                  if (!allWParam) inPtTpArms.length = 0;
                }
                const subP = computeForgedTargetCapability(
                  pPt,
                  inPtArms,
                  inPtTpArms,
                  inPtHasAny,
                  checker,
                  structDepth + 1,
                  wrapDepth + 1,
                  inProgress,
                  tpMap,
                  sIgnoredTpIds,
                  cmpTpMap,
                  cmpIgnoredTpIds,
                  curEqPairs,
                );
                if (subP.hitCycle) localCycle = true;
                if (subP.hitCap) localCap = true;
                if (subP.hazard)
                  return { hazard: subP.hazard, hitCycle: localCycle, hitCap: localCap };
              }
              return { hazard: null, hitCycle: localCycle, hitCap: localCap };
            };
            const witnessCoveredByCompare =
              nonPrimTpWitnessArms.length === 0 ||
              (allHaveWSig && nonPrimTpWitnessArms.every((wa) => iaSigMap.has(wa)));
            for (const pSig of pSigs) {
              const tryPerSigCover =
                allCompareHaveSig &&
                witnessCoveredByCompare &&
                ((pSig.typeParameters?.length ?? 0) > 0 || iaSigGroups.some((g) => g.length > 1));
              if (tryPerSigCover) {
                let allArmsCovered = true;
                let covCycle = false;
                const covCap = false;
                for (const iaSigs of iaSigGroups) {
                  let armCovered = false;
                  for (const iSig of iaSigs.slice(0, 16)) {
                    const pairEq = buildSigEqTpPairs(pSig, iSig, checker, eqTpPairs);
                    const witPair = nonPrimTpWitnessArms.length > 0 ? [iSig] : [];
                    const covRes = evalSigWithCmpSigs(pSig, [iSig], witPair, pairEq);
                    if (!covRes.hazard && !covRes.hitCap) {
                      if (covRes.hitCycle) covCycle = true;
                      armCovered = true;
                      break;
                    }
                  }
                  if (!armCovered) {
                    allArmsCovered = false;
                    break;
                  }
                }
                if (allArmsCovered) {
                  if (covCycle) sawCycle = true;
                  if (covCap) sawCap = true;
                  continue;
                }
              }
              const comb = evalSigWithCmpSigs(pSig, iSigsAll, wSigsAll, eqTpPairs);
              if (comb.hitCycle) sawCycle = true;
              if (comb.hitCap) sawCap = true;
              if (comb.hazard) return finish(comb.hazard);
            }
          }
        }
      }
      if (
        typeHasNonPrimIndexSig(pArm, checker) &&
        !inHasAny &&
        !(
          structCompareArms.length > 0 &&
          structCompareArms.every((ia) => typeHasNonPrimIndexSig(ia, checker))
        )
      ) {
        return finish('stdlib-global-obj');
      }
      const isTupleArm = Boolean(pArm.isTupleType?.());
      const pTupleHasRest = Boolean(isTupleArm && pArm.target?.hasRestElement);
      if (structDepth < 16 && (isBuiltinSym || isTupleArm)) {
        let tArgs: AnyNode[] = [];
        try {
          if (pArm.isTypeReference?.() || isTupleArm) {
            tArgs = (checker.getTypeArguments?.(pArm) ?? []) as AnyNode[];
          }
        } catch {
          tArgs = [];
        }
        if (tArgs.length > 64) {
          if (!inHasAny) return finish('stdlib-global-obj');
          sawCap = true;
        }
        const pGroup = isTupleArm
          ? 'tuple'
          : aSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(aSym.name))
            ? builtinContainerGroup(String(aSym.name))
            : null;
        for (let ai = 0; ai < Math.min(tArgs.length, 64); ai++) {
          const ta = resolveTp(tArgs[ai]!, tpMap) ?? tArgs[ai]!;
          if (!ta || isPurelyPrimitiveOrNullishType(ta, checker, 0, tpMap)) continue;
          if (!hasTpMap && (structCompareArms.length > 0 || nonPrimTpWitnessArms.length > 0)) {
            if (pureTargetHazardCache.get(ta.id) === null) continue;
            if ((ta.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) {
              const pureTa = computeForgedTargetCapability(
                ta,
                [],
                [],
                false,
                checker,
                0,
                0,
                new Set<number>(),
              );
              if (pureTa.hazard === null && !pureTa.hitCap) continue;
            }
          }
          const inTaArms: AnyNode[] = [];
          const inTaTpArms: AnyNode[] = [];
          let inTaHasAny = inHasAny;
          const sameBuiltinNullGroup = pGroup === null && !isTupleArm && Boolean(aSym);
          if ((pGroup !== null && !(isTupleArm && pTupleHasRest)) || sameBuiltinNullGroup) {
            const symMatchesNullGroup = (xSym: AnyNode | undefined): boolean =>
              Boolean(
                xSym &&
                  isBuiltinLibOnly((xSym.declarations ?? []) as AnyNode[]) &&
                  (xSym === aSym || String(xSym.name) === String(aSym!.name)),
              );
            if (structCompareArms.length > 0) {
              let allCompareCompat = true;
              let allTaAny = true;
              for (const ia of structCompareArms) {
                const iaIsTuple = Boolean(ia.isTupleType?.());
                const iaSym = ia.getSymbol?.();
                if (sameBuiltinNullGroup) {
                  if (iaIsTuple || !symMatchesNullGroup(iaSym)) {
                    allCompareCompat = false;
                    break;
                  }
                } else {
                  const iaGroup = iaIsTuple
                    ? 'tuple'
                    : iaSym && isBuiltinLibOnly((iaSym.declarations ?? []) as AnyNode[])
                      ? builtinContainerGroup(String(iaSym.name))
                      : null;
                  if (iaGroup !== pGroup || (iaIsTuple && Boolean(ia.target?.hasRestElement))) {
                    allCompareCompat = false;
                    break;
                  }
                }
                let iaArgs: AnyNode[] = [];
                try {
                  if (ia.isTypeReference?.() || iaIsTuple)
                    iaArgs = (checker.getTypeArguments?.(ia) ?? []) as AnyNode[];
                } catch {
                  iaArgs = [];
                }
                if (
                  ai >= iaArgs.length ||
                  ((iaIsTuple || sameBuiltinNullGroup) && iaArgs.length !== tArgs.length)
                ) {
                  allCompareCompat = false;
                  break;
                }
                const ita = resolveCmp(iaArgs[ai]!);
                if (ita) {
                  if ((ita.flags & TypeFlags.Any) === 0) allTaAny = false;
                  collectConcreteTypeArms(ita, inTaArms, checker, 0, cmpTpMap);
                } else {
                  allTaAny = false;
                }
              }
              if (!allCompareCompat) inTaArms.length = 0;
              else if (allTaAny) inTaHasAny = true;
            }
            if (nonPrimTpWitnessArms.length > 0) {
              let allCompat = true;
              for (const wa of nonPrimTpWitnessArms) {
                const waIsTuple = Boolean(wa.isTupleType?.());
                const waSym = wa.getSymbol?.();
                if (sameBuiltinNullGroup) {
                  if (waIsTuple || !symMatchesNullGroup(waSym)) {
                    allCompat = false;
                    break;
                  }
                } else {
                  const waGroup = waIsTuple
                    ? 'tuple'
                    : waSym && isBuiltinLibOnly((waSym.declarations ?? []) as AnyNode[])
                      ? builtinContainerGroup(String(waSym.name))
                      : null;
                  if (waGroup !== pGroup || (waIsTuple && Boolean(wa.target?.hasRestElement))) {
                    allCompat = false;
                    break;
                  }
                }
                const waArgs = (checker.getTypeArguments?.(wa) ?? []) as AnyNode[];
                if (
                  ai >= waArgs.length ||
                  ((waIsTuple || sameBuiltinNullGroup) && waArgs.length !== tArgs.length)
                ) {
                  allCompat = false;
                  break;
                }
                collectConcreteTypeArms(waArgs[ai], inTaTpArms, checker, 0, cmpTpMap);
              }
              if (!allCompat) inTaTpArms.length = 0;
            }
          }
          const sub = computeForgedTargetCapability(
            ta,
            inTaArms,
            inTaTpArms,
            inTaHasAny,
            checker,
            structDepth + 1,
            wrapDepth + 1,
            inProgress,
            tpMap,
            sIgnoredTpIds,
            cmpTpMap,
            cmpIgnoredTpIds,
            eqTpPairs,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hitCap) sawCap = true;
          if (sub.hazard) return finish(sub.hazard);
        }
      }
      if (structDepth < 16 && !isBuiltinSym && checker.getIndexInfosOfType) {
        const pIdxList = (checker.getIndexInfosOfType(pArm) ?? []) as AnyNode[];
        if (pIdxList.length > 0) {
          const inIdxArms: AnyNode[] = [];
          let inIdxHasAny = inHasAny;
          if (structCompareArms.length > 0) {
            let allCompareHaveIdx = true;
            let allIdxAny = true;
            for (const ia of structCompareArms) {
              const iaInfos = (checker.getIndexInfosOfType(ia) ?? []) as AnyNode[];
              if (iaInfos.length === 0) {
                allCompareHaveIdx = false;
                break;
              }
              for (const iInfo of iaInfos) {
                const iIv = resolveCmp(iInfo?.valueType ?? iInfo?.type);
                if (iIv) {
                  if ((iIv.flags & TypeFlags.Any) === 0) allIdxAny = false;
                  collectConcreteTypeArms(iIv, inIdxArms, checker, 0, cmpTpMap);
                } else {
                  allIdxAny = false;
                }
              }
            }
            if (!allCompareHaveIdx) inIdxArms.length = 0;
            else if (allIdxAny) inIdxHasAny = true;
          }
          const inIdxTpArms: AnyNode[] = [];
          if (nonPrimTpWitnessArms.length > 0) {
            let allHaveIdx = true;
            for (const wa of nonPrimTpWitnessArms) {
              const wInfos = (checker.getIndexInfosOfType(wa) ?? []) as AnyNode[];
              if (wInfos.length === 0) {
                allHaveIdx = false;
                break;
              }
              for (const wInfo of wInfos) {
                const wIv = wInfo?.valueType ?? wInfo?.type;
                if (wIv) collectConcreteTypeArms(wIv, inIdxTpArms, checker, 0, cmpTpMap);
              }
            }
            if (!allHaveIdx) inIdxTpArms.length = 0;
          }
          for (const info of pIdxList) {
            const iv = info?.valueType ?? info?.type;
            if (!iv) continue;
            const sub = computeForgedTargetCapability(
              iv,
              inIdxArms,
              inIdxTpArms,
              inIdxHasAny,
              checker,
              structDepth + 1,
              wrapDepth + 1,
              inProgress,
              tpMap,
              sIgnoredTpIds,
              cmpTpMap,
              cmpIgnoredTpIds,
              eqTpPairs,
            );
            if (sub.hitCycle) sawCycle = true;
            if (sub.hitCap) sawCap = true;
            if (sub.hazard) return finish(sub.hazard);
          }
        }
      }
      if (
        structDepth < 16 &&
        !isBuiltinSym &&
        pArm.isClassOrInterface?.() &&
        checker.getBaseTypes
      ) {
        for (const baseT of (checker.getBaseTypes(pArm) ?? []) as AnyNode[]) {
          if (!baseT || isPurelyPrimitiveOrNullishType(baseT, checker, 0, tpMap)) continue;
          const baseSym = baseT.getSymbol?.();
          const baseIsBuiltin = Boolean(
            baseSym &&
              isBuiltinLibOnly((baseSym.declarations ?? []) as AnyNode[]) &&
              ((baseSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
          );
          if (baseIsBuiltin && isUnparameterizedBuiltinInterface(baseT, checker)) continue;
          const subBase = computeForgedTargetCapability(
            baseT,
            structCompareArms,
            nonPrimTpWitnessArms,
            inHasAny,
            checker,
            structDepth + 1,
            wrapDepth + 1,
            inProgress,
            tpMap,
            sIgnoredTpIds,
            cmpTpMap,
            cmpIgnoredTpIds,
            eqTpPairs,
          );
          if (subBase.hitCycle) sawCycle = true;
          if (subBase.hitCap) sawCap = true;
          if (subBase.hazard) return finish(subBase.hazard);
        }
      }
      const isBuiltinUnparam = isUnparameterizedBuiltinInterface(pArm, checker);
      if (isBuiltinSym && !isBuiltinUnparam) {
        return finish(null);
      }
      let props: AnyNode[] = [];
      try {
        props = (checker.getPropertiesOfType(pArm) ?? []) as AnyNode[];
      } catch {
        return finish('stdlib-global-obj');
      }
      const limit = Math.min(props.length, 512);
      const repoPropsToRecurse: AnyNode[] = [];
      for (let pi = 0; pi < limit; pi++) {
        const pSym = props[pi]!;
        const pName = String(pSym.name);
        const declsOfSym = (pSym.declarations ?? []) as AnyNode[];
        const symIsBuiltin = declsOfSym.length > 0 && isBuiltinLibOnly(declsOfSym);
        const isHazard = STDLIB_HAZARD_MEMBER_NAMES.has(pName);
        const isBridge = STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(pName);
        if ((isHazard || isBridge) && !inHasAny) {
          if (
            !(
              structCompareArms.length > 0 &&
              structCompareArms.every((ia) => Boolean(checker.getPropertyOfType(ia, pName)))
            )
          ) {
            if (isBuiltinUnparam) {
              if (isHazard && pName !== 'constructor' && builtinHazardPropMayForge(pSym, checker)) {
                return finish('stdlib-global-obj');
              }
            } else if (!(pName === 'constructor' && symIsBuiltin)) {
              return finish('stdlib-global-obj');
            }
          }
        }
        const skipSkipBuiltin =
          BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
          BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
          pName.startsWith('__@hasInstance');
        const mappedProp =
          !skipSkipBuiltin &&
          ((pArm.aliasTypeArguments?.length ?? 0) > 0 || ((pSym.checkFlags ?? 0) & 262144) !== 0);
        if (!isBuiltinUnparam && (!symIsBuiltin || mappedProp) && structDepth < 16) {
          repoPropsToRecurse.push(pSym);
        }
      }
      if (props.length > 512 && !isBuiltinUnparam && !inHasAny) {
        for (const keySet of [STDLIB_HAZARD_MEMBER_NAMES, STDLIB_BRIDGE_AND_NAMESPACE_KEYS]) {
          for (const pName of keySet) {
            let pSym: AnyNode;
            try {
              pSym = checker.getPropertyOfType(pArm, pName);
            } catch {
              return finish('stdlib-global-obj');
            }
            if (!pSym) continue;
            if (
              structCompareArms.length > 0 &&
              structCompareArms.every((ia) => Boolean(checker.getPropertyOfType(ia, pName)))
            )
              continue;
            if (pName === 'constructor') {
              const declsOfSym = (pSym.declarations ?? []) as AnyNode[];
              if (declsOfSym.length > 0 && isBuiltinLibOnly(declsOfSym)) continue;
            }
            return finish('stdlib-global-obj');
          }
        }
      }
      if (repoPropsToRecurse.length > 0) {
        const rTypes = safeBatchSymbolTypes(checker, repoPropsToRecurse);
        for (let ri = 0; ri < repoPropsToRecurse.length; ri++) {
          const pSym = repoPropsToRecurse[ri]!;
          const pt = resolveTp(rTypes[ri], tpMap) ?? rTypes[ri];
          if (!pt || isPurelyPrimitiveOrNullishType(pt, checker, 0, tpMap)) continue;
          if (!hasTpMap && (structCompareArms.length > 0 || nonPrimTpWitnessArms.length > 0)) {
            if (pureTargetHazardCache.get(pt.id) === null) continue;
            if ((pt.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) {
              const pureProp = computeForgedTargetCapability(
                pt,
                [],
                [],
                false,
                checker,
                0,
                0,
                new Set<number>(),
              );
              if (pureProp.hazard === null && !pureProp.hitCap) continue;
            }
          }
          const pName = String(pSym.name);
          const inPropArms: AnyNode[] = [];
          let inPropHasAny = inHasAny;
          if (structCompareArms.length > 0) {
            let allCompareHaveProp = true;
            let allPropAny = true;
            for (const ia of structCompareArms) {
              const iaProp = checker.getPropertyOfType(ia, pName);
              if (!iaProp) {
                allCompareHaveProp = false;
                break;
              }
              const iaPt = resolveCmp(checker.getTypeOfSymbol(iaProp));
              if (iaPt) {
                if ((iaPt.flags & TypeFlags.Any) === 0) allPropAny = false;
                collectConcreteTypeArms(iaPt, inPropArms, checker, 0, cmpTpMap);
              } else {
                allPropAny = false;
              }
            }
            if (!allCompareHaveProp) inPropArms.length = 0;
            else if (allPropAny) inPropHasAny = true;
          }
          const inPropTpArms: AnyNode[] = [];
          if (nonPrimTpWitnessArms.length > 0) {
            let allHaveProp = true;
            for (const wa of nonPrimTpWitnessArms) {
              if (
                (wa.flags & TypeFlags.Object) === 0 &&
                (wa.flags & TypeFlags.Intersection) === 0
              ) {
                allHaveProp = false;
                break;
              }
              const waProp = checker.getPropertyOfType(wa, pName);
              if (!waProp) {
                allHaveProp = false;
                break;
              }
              const waPt = checker.getTypeOfSymbol(waProp);
              if (waPt) collectConcreteTypeArms(waPt, inPropTpArms, checker, 0, cmpTpMap);
            }
            if (!allHaveProp) inPropTpArms.length = 0;
          }
          const sub = computeForgedTargetCapability(
            pt,
            inPropArms,
            inPropTpArms,
            inPropHasAny,
            checker,
            structDepth + 1,
            wrapDepth + 1,
            inProgress,
            tpMap,
            sIgnoredTpIds,
            cmpTpMap,
            cmpIgnoredTpIds,
            eqTpPairs,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hitCap) sawCap = true;
          if (sub.hazard) return finish(sub.hazard);
        }
      }
    } catch {
      return finish('stdlib-global-obj');
    }
    return finish(null);
  };

  const findForgedTargetCapability = (
    given: AnyNode,
    inArms: AnyNode[],
    inHasAny: boolean,
    checker: AnyNode,
    tpMap?: TpSubstMap | null,
    cmpTpMap?: TpSubstMap | null,
    cmpIgnoredTpIds?: ReadonlySet<number>,
    eqTpPairs?: TpPairMap | null,
  ): StdlibSpecialKind | null =>
    computeForgedTargetCapability(
      given,
      inArms,
      inArms,
      inHasAny,
      checker,
      0,
      0,
      new Set<number>(),
      tpMap,
      undefined,
      cmpTpMap,
      cmpIgnoredTpIds,
      eqTpPairs,
    ).hazard;
  findForgedTargetHook = (given, chk, tpMap) =>
    findForgedTargetCapability(given, [], false, chk, tpMap);
  slotCapLostHook = (
    sValType,
    dValType,
    chk,
    sIgnoredTpIds,
    sTpMap,
    dIgnoredTpIds,
    dTpMap,
    eqTpPairs,
  ) => {
    const hasEitherTpMap = Boolean((sTpMap && sTpMap.size > 0) || (dTpMap && dTpMap.size > 0));
    if (!hasEitherTpMap && (sValType === dValType || sValType.id === dValType.id)) return false;
    const dCmpArms: AnyNode[] = [];
    collectConcreteTypeArms(dValType, dCmpArms, chk, 0, dTpMap);
    return (
      computeForgedTargetCapability(
        sValType,
        dCmpArms,
        dCmpArms,
        false,
        chk,
        0,
        0,
        new Set<number>(),
        sTpMap,
        sIgnoredTpIds,
        dTpMap,
        dIgnoredTpIds,
        eqTpPairs,
      ).hazard !== null
    );
  };
  unmaskedTopOrNonPrimHook = (sGiven, sMaskedTpIds, sTpMap, dGiven, _dMaskedTpIds, dTpMap, chk) => {
    const visited = new Set<string>();
    const walk = (
      sNode: AnyNode | undefined,
      dNode: AnyNode | undefined,
      depth: number,
    ): boolean => {
      if (!sNode || depth > 10 || visited.size > 4096) return Boolean(sNode);
      const sr = resolveTp(sNode, sTpMap) ?? sNode;
      const dr = dNode ? (resolveTp(dNode, dTpMap) ?? dNode) : undefined;
      if ((sr.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
        const effC = effectiveWithTp(sr, chk, sTpMap);
        if (sMaskedTpIds.has(sr.id)) return effC ? walk(effC, undefined, depth + 1) : false;
        return effC ? walk(effC, undefined, depth + 1) : true;
      }
      if ((sr.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return true;
      if ((sr.flags & TypeFlags.NonPrimitive) !== 0) {
        return !(dr && (dr.flags & TypeFlags.NonPrimitive) !== 0 && (sr === dr || sr.id === dr.id));
      }
      if (isPurelyPrimitiveOrNullishType(sr, chk, 0, sTpMap)) return false;
      const sId = typeof sr.id === 'number' ? sr.id : -1;
      const dId = typeof dr?.id === 'number' ? dr.id : -1;
      if (sId >= 0) {
        const vKey = `${sId}:${dId}`;
        if (visited.has(vKey)) return false;
        visited.add(vKey);
      }
      if ((sr.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const sParts = typesOf(sr);
        const dParts =
          dr && (dr.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0 ? typesOf(dr) : null;
        return sParts.some((sp, idx) => {
          const matchD = dParts
            ? (dParts.find((dp) => dp === sp || dp.id === sp.id) ??
              (dParts.length === sParts.length ? dParts[idx] : undefined))
            : dr;
          return walk(sp, matchD, depth + 1);
        });
      }
      if ((sr.flags & TypeFlags.Object) === 0) return false;
      const rSym = sr.getSymbol?.();
      const dSym = dr?.getSymbol?.();
      if (sr.isTypeReference?.() || isTupleOrTupleRef(sr)) {
        const sArgs = (chk.getTypeArguments?.(sr) ?? []) as AnyNode[];
        const dArgs =
          dr &&
          (dr.isTypeReference?.() || isTupleOrTupleRef(dr)) &&
          (!rSym || !dSym || rSym === dSym || String(rSym.name) === String(dSym.name))
            ? ((chk.getTypeArguments?.(dr) ?? []) as AnyNode[])
            : [];
        if (
          sArgs.length > 64 ||
          sArgs.some((ta, idx) =>
            walk(ta, dArgs.length === sArgs.length ? dArgs[idx] : undefined, depth + 1),
          )
        ) {
          return true;
        }
      }
      const rIsBuiltin = Boolean(
        rSym &&
          isBuiltinLibOnly((rSym.declarations ?? []) as AnyNode[]) &&
          ((rSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      const rIsParamBuiltin = rIsBuiltin && !isUnparameterizedBuiltinInterface(sr, chk);
      const rGroup =
        rIsBuiltin && rSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(rSym.name))
          ? builtinContainerGroup(String(rSym.name))
          : null;
      if ((rIsParamBuiltin && rGroup !== null) || isPureBuiltinTuple(sr, rSym, rIsBuiltin))
        return false;
      if (typeHasCallOrConstruct(sr, chk)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sSigs = (chk.getSignaturesOfType(sr, sigKind) ?? []) as AnyNode[];
          if (sSigs.length > MAX_UNION_SIGS) return true;
          const dSigs = dr ? ((chk.getSignaturesOfType(dr, sigKind) ?? []) as AnyNode[]) : [];
          for (let si = 0; si < sSigs.length; si++) {
            const sSig = sSigs[si]!;
            const dSig = dSigs.length === sSigs.length ? dSigs[si] : undefined;
            if (
              walk(
                chk.getReturnTypeOfSignature(sSig),
                dSig ? chk.getReturnTypeOfSignature(dSig) : undefined,
                depth + 1,
              )
            ) {
              return true;
            }
            const sTh = sSig.getThisParameter?.();
            if (sTh) {
              const dTh = dSig?.getThisParameter?.();
              if (
                walk(
                  chk.getTypeOfSymbol(sTh),
                  dTh ? chk.getTypeOfSymbol(dTh) : undefined,
                  depth + 1,
                )
              )
                return true;
            }
            const sExp = getExpandedSignatureParamTypes(sSig, chk);
            const dExp = dSig ? getExpandedSignatureParamTypes(dSig, chk) : null;
            if (
              sExp.overflow ||
              sExp.types.some((pt, pi) =>
                walk(
                  pt,
                  dExp && !dExp.overflow && pi < dExp.types.length ? dExp.types[pi] : undefined,
                  depth + 1,
                ),
              )
            ) {
              return true;
            }
          }
        }
      }
      const sIdxs = (chk.getIndexInfosOfType?.(sr) ?? []) as AnyNode[];
      const dIdxs = dr ? ((chk.getIndexInfosOfType?.(dr) ?? []) as AnyNode[]) : [];
      for (let ii = 0; ii < sIdxs.length; ii++) {
        const sIv = sIdxs[ii]?.valueType ?? sIdxs[ii]?.type;
        const dIv =
          dIdxs.length === sIdxs.length ? (dIdxs[ii]?.valueType ?? dIdxs[ii]?.type) : undefined;
        if (walk(sIv, dIv, depth + 1)) return true;
      }
      if (rIsParamBuiltin || !rIsBuiltin) {
        const rMapped = (sr.aliasTypeArguments?.length ?? 0) > 0;
        const props = ((chk.getPropertiesOfType(sr) ?? []) as AnyNode[]).filter((pSym) => {
          const pn = String(pSym.name);
          const pIsBuiltin = isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
          if (!pIsBuiltin) return true;
          if (
            BUILTIN_UNIVERSAL_SKIP_PROPS.has(pn) ||
            BUILTIN_FUNCTION_SKIP_PROPS.has(pn) ||
            pn.startsWith('__@hasInstance')
          ) {
            return false;
          }
          return (
            rMapped || ((pSym.checkFlags ?? 0) & 262144) !== 0 || STDLIB_ANY_CARRIER_KEYS.has(pn)
          );
        });
        if (props.length > 512) return true;
        const pTypes = safeBatchSymbolTypes(chk, props);
        for (let pi = 0; pi < props.length; pi++) {
          const pSym = props[pi]!;
          const dpSym = dr ? getPropSymbolOfType(dr, String(pSym.name), chk) : undefined;
          const dPt = dpSym ? chk.getTypeOfSymbol(dpSym) : undefined;
          if (walk(pTypes[pi], dPt, depth + 1)) return true;
        }
      }
      return false;
    };
    return walk(sGiven, dGiven, 0);
  };

  const LATE_ANNEX_B_KEYS = new Set<string>([
    '__proto__',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ]);
  const mergeMemberFlowFlags = (
    ctx: MemberFlowCtx,
    sub: {
      sawMutCov?: boolean;
      sawWidthDrop?: boolean;
      sawReexposeCap?: boolean;
      reexposesCap?: boolean;
    },
  ): void => {
    if (sub.sawMutCov) ctx.flags.sawMutCov = true;
    if (sub.sawWidthDrop) ctx.flags.sawWidthDrop = true;
    if (sub.sawReexposeCap || sub.reexposesCap) ctx.flags.sawReexposeCap = true;
  };
  const expandObjectArms = (
    rawType: AnyNode | undefined,
    checker: AnyNode,
    tpMap: TpSubstMap | null | undefined,
  ): AnyNode[] => {
    if (!rawType) return [];
    const eff = effectiveWithTp(rawType, checker, tpMap);
    if (!eff) return [];
    const tmp: AnyNode[] = [];
    stripNullishArms(eff, checker, tmp, 0, tpMap);
    const flat: AnyNode[] = [];
    for (const a of tmp) {
      if (
        (a.flags &
          (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
            TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.NonPrimitive)) !==
        0
      ) {
        continue;
      }
      if ((a.flags & TypeFlags.Intersection) !== 0) {
        for (const p of typesOf(a)) {
          if ((p.flags & TypeFlags.Object) !== 0) flat.push(p);
        }
      } else if ((a.flags & TypeFlags.Object) !== 0) {
        flat.push(a);
      }
    }
    return flat;
  };
  const evalMemberReadFlow = (
    ctx: MemberFlowCtx,
    sRead: AnyNode,
    sTp: TpSubstMap | null | undefined,
    sIgn: ReadonlySet<number> | undefined,
    dRead: AnyNode,
    dTp: TpSubstMap | null | undefined,
    dIgn: ReadonlySet<number> | undefined,
    eqPairs: TpPairMap | null | undefined,
    dstSlotWritable: boolean,
  ): StdlibSpecialKind | null => {
    const { checker, depth, pairs } = ctx;
    const sR = resolveTp(sRead, sTp) ?? sRead;
    const dR = resolveTp(dRead, dTp) ?? dRead;
    if (!sR || !dR || sR === dR || sR.id === dR.id) return null;
    const sSk = classifyStdlibType(sR, false, checker);
    if (sSk && isStdlibRootKind(sSk)) {
      return !preservesStdlibRoot(dR, sSk, checker) ? sSk : null;
    }
    if ((sR.flags & TypeFlags.Any) !== 0) {
      if ((dR.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return null;
      return findForgedTargetHook ? findForgedTargetHook(dR, checker, dTp) : null;
    }
    const ef = findErasedFlow(
      sR,
      dR,
      checker,
      depth + 1,
      pairs,
      false,
      false,
      sTp,
      dTp,
      eqPairs,
      dIgn,
      sIgn,
    );
    mergeMemberFlowFlags(ctx, ef);
    if (ef.hazard) return ef.hazard;
    if (dstSlotWritable && !ctx.flags.sawMutCov) {
      const dReadArms: AnyNode[] = [];
      stripNullishArms(dR, checker, dReadArms, 0, dTp);
      if (
        dReadArms.some((a) => (a.flags & NON_SHAPED_DST_FLAGS) === 0) &&
        slotCapLostHook?.(sR, dR, checker, sIgn, sTp, dIgn, dTp, eqPairs)
      ) {
        ctx.flags.sawMutCov = true;
      }
    }
    if (inspectReexposureHook) {
      const ir = inspectReexposureHook(sR, dR, sTp, dTp, eqPairs, dIgn, sIgn, depth + 1, pairs);
      mergeMemberFlowFlags(ctx, ir);
      if (ir.hazard) return ir.hazard;
    }
    return null;
  };
  const evalMemberWriteFlow = (
    ctx: MemberFlowCtx,
    dWrite: AnyNode,
    dTp: TpSubstMap | null | undefined,
    dIgn: ReadonlySet<number> | undefined,
    sWrite: AnyNode,
    sTp: TpSubstMap | null | undefined,
    sIgn: ReadonlySet<number> | undefined,
    eqPairs: TpPairMap | null | undefined,
  ): StdlibSpecialKind | null => {
    const { checker, depth, pairs } = ctx;
    const dW = resolveTp(dWrite, dTp) ?? dWrite;
    const sW = resolveTp(sWrite, sTp) ?? sWrite;
    if (!dW || !sW) return null;
    const flippedEq = flipEqTpPairs(eqPairs);
    if (hasMismatchedUnmappedFreeTp(sW, sTp, dW, dTp, flippedEq, checker, sIgn, dIgn)) {
      return 'stdlib-global-obj';
    }
    if ((dW.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
      if (dstReexposureCandHook) {
        const rc = dstReexposureCandHook(sW, sIgn, sTp);
        if (rc.hasDirectForged) return 'stdlib-global-obj';
        if (rc.hasAnyReexpose) ctx.flags.sawReexposeCap = true;
      } else if (findForgedTargetHook && findForgedTargetHook(sW, checker, sTp) !== null) {
        return 'stdlib-global-obj';
      }
      return null;
    }
    if ((dW.flags & TypeFlags.Any) !== 0) {
      return findForgedTargetHook ? findForgedTargetHook(sW, checker, sTp) : null;
    }
    if (dW === sW || dW.id === sW.id) return null;
    const dSk = classifyStdlibType(dW, false, checker);
    if (dSk && isStdlibRootKind(dSk)) {
      return !preservesStdlibRoot(sW, dSk, checker) ? dSk : null;
    }
    const ef = findErasedFlow(
      dW,
      sW,
      checker,
      depth + 1,
      pairs,
      false,
      false,
      dTp,
      sTp,
      flippedEq,
      sIgn,
      dIgn,
    );
    mergeMemberFlowFlags(ctx, ef);
    if (ef.hazard) return ef.hazard;
    if (inspectReexposureHook) {
      const ir = inspectReexposureHook(dW, sW, dTp, sTp, flippedEq, sIgn, dIgn, depth + 1, pairs);
      mergeMemberFlowFlags(ctx, ir);
      if (ir.hazard) return ir.hazard;
    }
    return null;
  };
  const evalLateBoundMembersVsTarget = (
    srcType: AnyNode | undefined,
    dstType: AnyNode | undefined,
    checker: AnyNode,
    opts?: {
      isStaticSrc?: boolean | null;
      isStaticDst?: boolean | null;
      includeSrcAncestors?: boolean;
      includeDstAncestors?: boolean;
      srcExplicitContainers?: AnyNode[] | null;
      dstExplicitContainers?: AnyNode[] | null;
      srcTpMap?: TpSubstMap | null;
      dstTpMap?: TpSubstMap | null;
      eqTpPairs?: TpPairMap | null;
      dstIgnoredTpIds?: ReadonlySet<number>;
      srcIgnoredTpIds?: ReadonlySet<number>;
      overwrittenTopKeys?: ReadonlySet<string>;
      depth?: number;
      activePairs?: Set<string>;
    },
  ): ErasedFlowResult => {
    const depth = opts?.depth ?? 0;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false, sawReexposeCap: true };
    }
    const srcTpMap = opts?.srcTpMap;
    const dstTpMap = opts?.dstTpMap;
    const eqTpPairs = opts?.eqTpPairs;
    const dstIgnoredTpIds = opts?.dstIgnoredTpIds;
    const srcIgnoredTpIds = opts?.srcIgnoredTpIds;
    const overwrittenTopKeys = opts?.overwrittenTopKeys;
    const pairs = opts?.activePairs ?? new Set<string>();
    const srcLateOv = { overflow: false };
    const srcLate = collectLateBoundComputedMembers(
      srcType,
      opts?.isStaticSrc ?? null,
      opts?.includeSrcAncestors ?? true,
      checker,
      srcTpMap,
      opts?.srcExplicitContainers,
      srcLateOv,
    );
    const sameLateArgs =
      srcType === dstType &&
      (opts?.isStaticSrc ?? null) === (opts?.isStaticDst ?? null) &&
      (opts?.includeSrcAncestors ?? true) === (opts?.includeDstAncestors ?? true) &&
      srcTpMap === dstTpMap &&
      (opts?.srcExplicitContainers?.length ?? 0) === (opts?.dstExplicitContainers?.length ?? 0) &&
      (opts?.srcExplicitContainers ?? []).every((c, i) => c === opts?.dstExplicitContainers?.[i]);
    const dstLateOv = { overflow: false };
    const dstLate = sameLateArgs
      ? srcLate
      : collectLateBoundComputedMembers(
          dstType,
          opts?.isStaticDst ?? null,
          opts?.includeDstAncestors ?? true,
          checker,
          dstTpMap,
          opts?.dstExplicitContainers,
          dstLateOv,
        );
    if (srcLateOv.overflow || dstLateOv.overflow) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false, sawReexposeCap: true };
    }
    if (srcLate.length === 0 && dstLate.length === 0) {
      return { hazard: null, sawMutCov: false };
    }
    const ctx: MemberFlowCtx = {
      checker,
      depth,
      pairs,
      flags: { sawMutCov: false, sawWidthDrop: false, sawReexposeCap: false },
    };
    const evalReadFlow = (
      sRead: AnyNode,
      sTp: TpSubstMap | null | undefined,
      dRead: AnyNode,
      dTp: TpSubstMap | null | undefined,
      dstSlotWritable: boolean,
    ): StdlibSpecialKind | null =>
      evalMemberReadFlow(
        ctx,
        sRead,
        sTp,
        srcIgnoredTpIds,
        dRead,
        dTp,
        dstIgnoredTpIds,
        eqTpPairs,
        dstSlotWritable,
      );
    const evalWriteFlow = (
      dWrite: AnyNode,
      dTp: TpSubstMap | null | undefined,
      sWrite: AnyNode,
      sTp: TpSubstMap | null | undefined,
    ): StdlibSpecialKind | null =>
      evalMemberWriteFlow(
        ctx,
        dWrite,
        dTp,
        dstIgnoredTpIds,
        sWrite,
        sTp,
        srcIgnoredTpIds,
        eqTpPairs,
      );
    const dArms = expandObjectArms(dstType, checker, dstTpMap);
    const sArms = expandObjectArms(srcType, checker, srcTpMap);
    const checkMemberAgainstTargetArm = (
      lm: LateBoundComputedMember,
      sMergedTp: TpSubstMap | null | undefined,
      tArm: AnyNode,
      tTpMap: TpSubstMap | null | undefined,
      reverseDirection: boolean,
      matchedRef?: { matched: boolean },
    ): StdlibSpecialKind | null => {
      const tIdxInfos = checker.getIndexInfosOfType
        ? ((checker.getIndexInfosOfType(tArm) ?? []) as AnyNode[])
        : [];
      for (const tIdx of tIdxInfos) {
        if (!computedKeyDomainMatchesIndexInfo(lm.domain, tIdx)) continue;
        if (!reverseDirection && matchedRef) matchedRef.matched = true;
        const rawIv = tIdx?.valueType ?? tIdx?.type;
        const iv = rawIv ? (resolveTp(rawIv, tTpMap) ?? rawIv) : undefined;
        if (!iv) continue;
        if (reverseDirection) {
          if (!tIdx.isReadonly && !lm.isReadonly) {
            for (const dWt of lm.writeTypes) {
              const hazToDst = evalWriteFlow(iv, tTpMap, dWt, sMergedTp);
              if (hazToDst) return hazToDst;
              const hazFromDst = evalWriteFlow(dWt, sMergedTp, iv, tTpMap);
              if (hazFromDst) return hazFromDst;
            }
          }
          const coveredByExactProp =
            !lm.domain.isDynamic &&
            lm.domain.exactKeys.size > 0 &&
            [...lm.domain.exactKeys].every((ek) => Boolean(getPropSymbolOfType(tArm, ek, checker)));
          if (lm.readType && !coveredByExactProp) {
            const haz = evalReadFlow(
              iv,
              tTpMap,
              lm.readType,
              sMergedTp,
              !lm.isReadonly && !lm.isMethod && !tIdx.isReadonly,
            );
            if (haz) return haz;
          }
        } else {
          if (lm.readType) {
            const haz = evalReadFlow(
              lm.readType,
              sMergedTp,
              iv,
              tTpMap,
              !tIdx.isReadonly && !lm.isReadonly && !lm.isMethod,
            );
            if (haz) return haz;
          }
          if (!tIdx.isReadonly) {
            for (const sWt of lm.writeTypes) {
              const haz = evalWriteFlow(iv, tTpMap, sWt, sMergedTp);
              if (haz) return haz;
            }
          }
        }
      }
      const rawTProps = (checker.getPropertiesOfType(tArm) ?? []) as AnyNode[];
      const tArmSym = tArm.getSymbol?.();
      const tArmBuiltin = Boolean(
        tArmSym &&
          isBuiltinLibOnly((tArmSym.declarations ?? []) as AnyNode[]) &&
          ((tArmSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      if (rawTProps.length > 2048 && !tArmBuiltin) return 'stdlib-global-obj';
      const tProps = rawTProps.slice(0, 2048);
      for (const dp of tProps) {
        const pName = String(dp.name);
        if (pName === 'prototype') continue;
        const dpIsBuiltin = isBuiltinLibOnly((dp.declarations ?? []) as AnyNode[]);
        const isAnnexB = LATE_ANNEX_B_KEYS.has(pName);
        if (dpIsBuiltin && !isAnnexB) continue;
        if (!computedKeyDomainMatchesPropName(lm.domain, pName)) continue;
        const exactHit = lm.domain.exactKeys.has(pName);
        const dpFlags = (dp.flags ?? 0) as number;
        const dpIsMethod = (dpFlags & SymbolFlags.Method) !== 0;
        const dpRo = propSymIsReadonlyFast(dp);
        if (!exactHit && !isAnnexB && dpIsMethod && !lm.isMethod) continue;
        if (!exactHit && !isAnnexB && dpRo && lm.writeTypes.length > 0 && !lm.readType) continue;
        if (
          !reverseDirection &&
          matchedRef &&
          !(dpRo && lm.domain.isDynamic && lm.writeTypes.length > 0)
        ) {
          matchedRef.matched = true;
        }
        const dpHasSet = (dpFlags & SymbolFlags.SetAccessor) !== 0;
        const dpHasGet = (dpFlags & SymbolFlags.GetAccessor) !== 0;
        const dpWriteOnly = dpHasSet && !dpHasGet;
        const rawDpT = checker.getTypeOfSymbol(dp);
        const dpType = rawDpT ? (resolveTp(rawDpT, tTpMap) ?? rawDpT) : rawDpT;
        const dpWriteEntries =
          !dpRo && dpHasSet ? getSetAccessorWriteEntries(tArm, dp, checker) : [];
        const effDpWrites: SetWriteEntry[] =
          dpWriteEntries.length > 0
            ? dpWriteEntries
            : dpType
              ? [{ writeType: dpType, tpMap: tTpMap ?? null }]
              : [];
        if (reverseDirection) {
          if (!lm.isReadonly) {
            if (!dpWriteOnly && dpType) {
              for (const dWt of lm.writeTypes) {
                const haz = evalWriteFlow(dWt, sMergedTp, dpType, tTpMap);
                if (haz) return haz;
              }
            }
            if (!dpRo && !dpIsMethod) {
              for (const sWe of effDpWrites) {
                const sWriteMergedTp = mergeTpMaps(tTpMap, sWe.tpMap);
                for (const dWt of lm.writeTypes) {
                  const hazToDst = evalWriteFlow(sWe.writeType, sWriteMergedTp, dWt, sMergedTp);
                  if (hazToDst) return hazToDst;
                  if (dpHasSet) {
                    const hazFromDst = evalWriteFlow(dWt, sMergedTp, sWe.writeType, sWriteMergedTp);
                    if (hazFromDst) return hazFromDst;
                  }
                }
              }
            }
          }
          if (lm.readType && !dpWriteOnly && dpType) {
            if (!exactHit && !isAnnexB && dpIsMethod && lm.isMethod === false) {
              // Skip non-exact dynamic non-method collision against method.
            } else {
              const haz = evalReadFlow(
                dpType,
                tTpMap,
                lm.readType,
                sMergedTp,
                !lm.isReadonly && !lm.isMethod && !dpRo,
              );
              if (haz) return haz;
            }
          }
        } else {
          if (lm.readType && !dpWriteOnly && dpType) {
            const haz = evalReadFlow(
              lm.readType,
              sMergedTp,
              dpType,
              tTpMap,
              !dpRo && !lm.isReadonly && !lm.isMethod,
            );
            if (haz) return haz;
          }
          if (!dpRo && !dpIsMethod && lm.writeTypes.length > 0) {
            for (const dWe of effDpWrites) {
              const dMergedTp = mergeTpMaps(tTpMap, dWe.tpMap);
              for (const sWt of lm.writeTypes) {
                const haz = evalWriteFlow(dWe.writeType, dMergedTp, sWt, sMergedTp);
                if (haz) return haz;
              }
            }
          }
        }
      }
      return null;
    };
    const isSelfTarget = Boolean(
      srcType &&
        dstType &&
        (srcType === dstType || (typeof srcType.id === 'number' && srcType.id === dstType.id)) &&
        (srcTpMap ?? null) === (dstTpMap ?? null),
    );
    for (const lm of srcLate) {
      if (
        !lm.domain.isDynamic &&
        lm.domain.exactKeys.size > 0 &&
        overwrittenTopKeys &&
        [...lm.domain.exactKeys].every((k) => overwrittenTopKeys.has(k))
      ) {
        continue;
      }
      const sMergedTp = mergeTpMaps(srcTpMap, lm.tpMap);
      const matchedRef = { matched: false };
      for (const dArm of dArms) {
        const h = checkMemberAgainstTargetArm(lm, sMergedTp, dArm, dstTpMap, false, matchedRef);
        if (h)
          return {
            hazard: h,
            sawMutCov: ctx.flags.sawMutCov,
            sawWidthDrop: ctx.flags.sawWidthDrop,
            sawReexposeCap: ctx.flags.sawReexposeCap,
          };
      }
      for (const dm of dstLate) {
        if (lm.decl === dm.decl || !computedKeyDomainsOverlap(lm.domain, dm.domain)) continue;
        matchedRef.matched = true;
        const dMergedTp = mergeTpMaps(dstTpMap, dm.tpMap);
        if (lm.readType && dm.readType) {
          const haz = evalReadFlow(
            lm.readType,
            sMergedTp,
            dm.readType,
            dMergedTp,
            !dm.isReadonly && !dm.isMethod,
          );
          if (haz)
            return {
              hazard: haz,
              sawMutCov: ctx.flags.sawMutCov,
              sawWidthDrop: ctx.flags.sawWidthDrop,
              sawReexposeCap: ctx.flags.sawReexposeCap,
            };
        }
        if (!dm.isReadonly && lm.writeTypes.length > 0) {
          const dWrites =
            dm.writeTypes.length > 0 ? dm.writeTypes : dm.readType ? [dm.readType] : [];
          for (const dWt of dWrites) {
            for (const sWt of lm.writeTypes) {
              const haz = evalWriteFlow(dWt, dMergedTp, sWt, sMergedTp);
              if (haz)
                return {
                  hazard: haz,
                  sawMutCov: ctx.flags.sawMutCov,
                  sawWidthDrop: ctx.flags.sawWidthDrop,
                  sawReexposeCap: ctx.flags.sawReexposeCap,
                };
            }
          }
        }
      }
      if (!matchedRef.matched && !isSelfTarget && !ctx.flags.sawWidthDrop) {
        for (const rawWt of lm.writeTypes) {
          const resolvedWt = resolveTp(rawWt, sMergedTp) ?? rawWt;
          const sUnmapped = collectUnmappedFreeTps(resolvedWt, sMergedTp, checker);
          if (
            sUnmapped.overflow ||
            sUnmapped.ids.size > 0 ||
            droppedPropCarriesForgedOrBridgeHook?.(resolvedWt, checker)
          ) {
            ctx.flags.sawWidthDrop = true;
            break;
          }
        }
        if (!ctx.flags.sawWidthDrop && !lm.isMethod && lm.readType) {
          const resolvedRt = resolveTp(lm.readType, sMergedTp) ?? lm.readType;
          const rSk = classifyStdlibType(resolvedRt, false, checker);
          if (
            (rSk && isStdlibRootKind(rSk)) ||
            droppedPropCarriesForgedOrBridgeHook?.(resolvedRt, checker)
          ) {
            ctx.flags.sawWidthDrop = true;
          }
        }
      }
    }
    for (const dm of dstLate) {
      const dMergedTp = mergeTpMaps(dstTpMap, dm.tpMap);
      for (const sArm of sArms) {
        const h = checkMemberAgainstTargetArm(dm, dMergedTp, sArm, srcTpMap, true);
        if (h)
          return {
            hazard: h,
            sawMutCov: ctx.flags.sawMutCov,
            sawWidthDrop: ctx.flags.sawWidthDrop,
            sawReexposeCap: ctx.flags.sawReexposeCap,
          };
      }
    }
    return {
      hazard: null,
      sawMutCov: ctx.flags.sawMutCov,
      sawWidthDrop: ctx.flags.sawWidthDrop,
      sawReexposeCap: ctx.flags.sawReexposeCap,
    };
  };
  evalLateBoundMembersHook = evalLateBoundMembersVsTarget;

  const indexVsPropsCache = new Map<string, ErasedFlowResult>();
  const inProgressIdxPairs = new Set<string>();
  const checkIndexVsResolvedProps = (
    idxOwnerT: AnyNode | undefined,
    propOwnerT: AnyNode | undefined,
    checker: AnyNode,
    opts?: {
      idxTpMap?: TpSubstMap | null;
      propTpMap?: TpSubstMap | null;
      eqTpPairs?: TpPairMap | null;
      idxIgnoredTpIds?: ReadonlySet<number>;
      propIgnoredTpIds?: ReadonlySet<number>;
      overwrittenTopKeys?: ReadonlySet<string>;
      skipIdxToIdx?: boolean;
      skipRead?: boolean;
      writeSetAccessorsOnly?: boolean;
      depth?: number;
      activePairs?: Set<string>;
    },
  ): ErasedFlowResult => {
    if (!idxOwnerT || !propOwnerT) return { hazard: null, sawMutCov: false };
    const depth = opts?.depth ?? 0;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false, sawReexposeCap: true };
    }
    const idxTpMap = opts?.idxTpMap;
    const propTpMap = opts?.propTpMap;
    const eqTpPairs = opts?.eqTpPairs;
    const idxIgn = opts?.idxIgnoredTpIds;
    const propIgn = opts?.propIgnoredTpIds;
    const hasSubst = Boolean(
      (idxTpMap?.size ?? 0) > 0 ||
        (propTpMap?.size ?? 0) > 0 ||
        (eqTpPairs?.size ?? 0) > 0 ||
        (opts?.overwrittenTopKeys?.size ?? 0) > 0,
    );
    const idxId = typeof idxOwnerT.id === 'number' ? idxOwnerT.id : -1;
    const propId = typeof propOwnerT.id === 'number' ? propOwnerT.id : -1;
    const ignKey = !hasSubst ? ignPairKey(propIgn, idxIgn) : '';
    const cacheKey =
      idxId >= 0 && propId >= 0 && !hasSubst
        ? `${idxId}:${propId}:${opts?.skipIdxToIdx ? 1 : 0}:${opts?.skipRead ? 1 : 0}:${opts?.writeSetAccessorsOnly ? 1 : 0}:${ignKey}`
        : '';
    if (cacheKey) {
      const cached = indexVsPropsCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const cycKey = cacheKey || (idxId >= 0 && propId >= 0 ? `${idxId}:${propId}` : '');
    if (cycKey && inProgressIdxPairs.has(cycKey)) {
      return { hazard: null, sawMutCov: false };
    }
    const idxArms = expandObjectArms(idxOwnerT, checker, idxTpMap);
    const propArms = expandObjectArms(propOwnerT, checker, propTpMap);
    if (idxArms.length === 0 || propArms.length === 0) {
      return { hazard: null, sawMutCov: false };
    }
    const ctx: MemberFlowCtx = {
      checker,
      depth,
      pairs: opts?.activePairs ?? new Set<string>(),
      flags: { sawMutCov: false, sawWidthDrop: false, sawReexposeCap: false },
    };
    if (cycKey) inProgressIdxPairs.add(cycKey);
    let foundHazard: StdlibSpecialKind | null = null;
    try {
      const readEq = flipEqTpPairs(eqTpPairs);
      for (const idxArm of idxArms) {
        if (foundHazard) break;
        const idxSym = idxArm.getSymbol?.();
        const idxSymName = String(idxSym?.name ?? '');
        const idxIsBuiltinSym = Boolean(
          idxSym && isBuiltinLibOnly((idxSym.declarations ?? []) as AnyNode[]),
        );
        if (
          idxIsBuiltinSym &&
          (!idxSym ||
            (((idxSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0 &&
              !BUILTIN_ANY_INDEX_INTERFACES.has(idxSymName)))
        ) {
          continue;
        }
        const idxInfos = checker.getIndexInfosOfType
          ? ((checker.getIndexInfosOfType(idxArm) ?? []) as AnyNode[])
          : [];
        if (idxInfos.length === 0) continue;
        for (const propArm of propArms) {
          if (foundHazard) break;
          if (!opts?.skipIdxToIdx && checker.getIndexInfosOfType) {
            const pIdxInfos = (checker.getIndexInfosOfType(propArm) ?? []) as AnyNode[];
            for (const sIdx of idxInfos) {
              if (foundHazard) break;
              const rawSIv = sIdx?.valueType ?? sIdx?.type;
              const sIv = rawSIv ? (resolveTp(rawSIv, idxTpMap) ?? rawSIv) : undefined;
              if (!sIv) continue;
              for (const pIdx of pIdxInfos) {
                if (sIdx === pIdx) continue;
                if (!indexKeyDomainsOverlap(sIdx.keyType, pIdx.keyType)) continue;
                const rawPIv = pIdx?.valueType ?? pIdx?.type;
                const pIv = rawPIv ? (resolveTp(rawPIv, propTpMap) ?? rawPIv) : undefined;
                if (!pIv) continue;
                if (!opts?.skipRead) {
                  foundHazard = evalMemberReadFlow(
                    ctx,
                    pIv,
                    propTpMap,
                    propIgn,
                    sIv,
                    idxTpMap,
                    idxIgn,
                    readEq,
                    !sIdx.isReadonly && !pIdx.isReadonly,
                  );
                  if (foundHazard) break;
                }
                if (!sIdx.isReadonly && !pIdx.isReadonly) {
                  foundHazard = evalMemberWriteFlow(
                    ctx,
                    sIv,
                    idxTpMap,
                    idxIgn,
                    pIv,
                    propTpMap,
                    propIgn,
                    eqTpPairs,
                  );
                  if (foundHazard) break;
                  foundHazard = evalMemberWriteFlow(
                    ctx,
                    pIv,
                    propTpMap,
                    propIgn,
                    sIv,
                    idxTpMap,
                    idxIgn,
                    readEq,
                  );
                  if (foundHazard) break;
                }
              }
            }
            if (foundHazard) break;
          }
          const rawProps = (checker.getPropertiesOfType(propArm) ?? []) as AnyNode[];
          const propSym = propArm.getSymbol?.();
          const propArmBuiltin = Boolean(
            propSym &&
              isBuiltinLibOnly((propSym.declarations ?? []) as AnyNode[]) &&
              ((propSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
          );
          if (rawProps.length > 2048 && !propArmBuiltin) {
            foundHazard = 'stdlib-global-obj';
            break;
          }
          for (const p of rawProps.slice(0, 2048)) {
            if (foundHazard) break;
            const pName = String(p.name);
            if (opts?.overwrittenTopKeys?.has(pName)) continue;
            const pDecls = (p.declarations ?? []) as AnyNode[];
            if (
              pName === 'prototype' &&
              (pDecls.length === 0 ||
                pDecls.every((dh) => {
                  const dk = dh.kind as number;
                  return (
                    dk === SK.ClassDeclaration ||
                    dk === SK.ClassExpression ||
                    dk === SK.InterfaceDeclaration
                  );
                }))
            ) {
              continue;
            }
            if (isBuiltinLibOnly(pDecls)) continue;
            const pFlags = (p.flags ?? 0) as number;
            const pHasSet = (pFlags & SymbolFlags.SetAccessor) !== 0;
            const pHasGet = (pFlags & SymbolFlags.GetAccessor) !== 0;
            const pWriteOnly = pHasSet && !pHasGet;
            const pIsMethod = (pFlags & SymbolFlags.Method) !== 0;
            const pRo = !pHasSet && propSymIsReadonlyFast(p);
            const rawPt = checker.getTypeOfSymbol(p);
            const pReadT = rawPt ? (resolveTp(rawPt, propTpMap) ?? rawPt) : rawPt;
            const pWriteEntries = pHasSet ? getSetAccessorWriteEntries(propArm, p, checker) : [];
            const effPWrites: SetWriteEntry[] =
              pWriteEntries.length > 0
                ? pWriteEntries
                : pReadT
                  ? [{ writeType: pReadT, tpMap: propTpMap ?? null }]
                  : [];
            for (const idxInfo of idxInfos) {
              if (!indexKeyMatchesPropName(idxInfo, pName)) continue;
              const rawIv = idxInfo?.valueType ?? idxInfo?.type;
              const iv = rawIv ? (resolveTp(rawIv, idxTpMap) ?? rawIv) : undefined;
              if (!iv) continue;
              if (!opts?.skipRead && !pWriteOnly && pReadT) {
                foundHazard = evalMemberReadFlow(
                  ctx,
                  pReadT,
                  propTpMap,
                  propIgn,
                  iv,
                  idxTpMap,
                  idxIgn,
                  readEq,
                  !idxInfo.isReadonly && !pIsMethod && !pRo,
                );
                if (foundHazard) break;
              }
              const allowDataWrite = !opts?.writeSetAccessorsOnly && !pIsMethod && !pRo;
              if (!idxInfo.isReadonly && (pHasSet || allowDataWrite)) {
                for (const wEntry of effPWrites) {
                  const pMergedTp = mergeTpMaps(propTpMap, wEntry.tpMap);
                  foundHazard = evalMemberWriteFlow(
                    ctx,
                    iv,
                    idxTpMap,
                    idxIgn,
                    wEntry.writeType,
                    pMergedTp,
                    propIgn,
                    eqTpPairs,
                  );
                  if (foundHazard) break;
                }
                if (foundHazard) break;
              }
            }
          }
        }
      }
    } catch {
      foundHazard = 'stdlib-global-obj';
    } finally {
      if (cycKey) inProgressIdxPairs.delete(cycKey);
    }
    const res: ErasedFlowResult = {
      hazard: foundHazard,
      sawMutCov: ctx.flags.sawMutCov,
      sawWidthDrop: ctx.flags.sawWidthDrop,
      sawReexposeCap: ctx.flags.sawReexposeCap,
    };
    if (
      cacheKey &&
      (foundHazard !== null || inProgressIdxPairs.size === 0) &&
      indexVsPropsCache.size < 32_000
    ) {
      indexVsPropsCache.set(cacheKey, res);
    }
    return res;
  };
  checkIndexVsResolvedPropsHook = checkIndexVsResolvedProps;

  const sigUserPredBaseHazardCache = new Map<
    string,
    { hazard: StdlibSpecialKind | null; hasRepoPred: boolean }
  >();
  const sigUserPredCallCache = new Map<
    string,
    { hazard: StdlibSpecialKind | null; hasRepoPred: boolean }
  >();
  const checkSignatureUserTypePredicate = (
    sig: AnyNode,
    actualArgType: AnyNode | undefined,
    checker: AnyNode,
    ignoreBuiltinDecl = false,
  ): { hazard: StdlibSpecialKind | null; hasRepoPred: boolean } => {
    if (!sig) return { hazard: null, hasRepoPred: false };
    const sigId = typeof sig.id === 'number' ? sig.id : -1;
    const argId = typeof actualArgType?.id === 'number' ? actualArgType.id : -1;
    const callCacheKey =
      sigId >= 0 && (!actualArgType || argId >= 0)
        ? `${sigId}:${argId}:${ignoreBuiltinDecl ? 1 : 0}`
        : '';
    if (callCacheKey) {
      const cached = sigUserPredCallCache.get(callCacheKey);
      if (cached !== undefined) return cached;
    }
    const saveCall = (res: { hazard: StdlibSpecialKind | null; hasRepoPred: boolean }) => {
      if (callCacheKey && sigUserPredCallCache.size < 32_000)
        sigUserPredCallCache.set(callCacheKey, res);
      return res;
    };
    if (!ignoreBuiltinDecl && !actualArgType) {
      const dHandle = sig.declaration;
      if (dHandle && !String(dHandle.path).startsWith(`${VROOT}/`)) {
        return saveCall({ hazard: null, hasRepoPred: false });
      }
    }
    let pred: AnyNode;
    try {
      pred = checker.getTypePredicateOfSignature?.(sig);
    } catch {
      return saveCall({ hazard: 'stdlib-global-obj', hasRepoPred: true });
    }
    if (!pred) return saveCall({ hazard: null, hasRepoPred: false });
    const sigDecl = sig.declaration ?? sig.getTarget?.()?.declaration;
    const isBuiltinPred =
      !ignoreBuiltinDecl && Boolean(sigDecl && !String(sigDecl.path).startsWith(`${VROOT}/`));
    let inParamType: AnyNode;
    if (pred.parameterIndex !== undefined) {
      try {
        inParamType = checker.getParameterType?.(sig, pred.parameterIndex);
      } catch {
        inParamType = undefined;
      }
    } else {
      try {
        const thisSym = sig.getThisParameter?.();
        inParamType = (thisSym ? checker.getTypeOfSymbol(thisSym) : undefined) ?? actualArgType;
      } catch {
        inParamType = actualArgType;
      }
    }
    const effectiveIn = actualArgType ?? inParamType;
    const actualSk = effectiveIn ? classifyStdlibType(effectiveIn, false, checker) : null;
    if (
      actualSk &&
      isStdlibRootKind(actualSk) &&
      (actualArgType
        ? !pred.type || !preservesStdlibRoot(pred.type, actualSk, checker)
        : Boolean(pred.type) && !preservesStdlibRoot(pred.type, actualSk, checker))
    ) {
      return saveCall({ hazard: actualSk, hasRepoPred: !isBuiltinPred });
    }
    if (isBuiltinPred || !pred.type) return saveCall({ hazard: null, hasRepoPred: false });
    const inHasAny = Boolean(
      inParamType &&
        (inParamType.flags & TypeFlags.Any) !== 0 &&
        (!actualArgType || (actualArgType.flags & TypeFlags.Any) !== 0),
    );
    const baseKey =
      sigId >= 0 && pred.parameterIndex !== undefined
        ? `${sigId}:${inHasAny ? 1 : 0}:${ignoreBuiltinDecl ? 1 : 0}`
        : '';
    if (baseKey) {
      const baseHit = sigUserPredBaseHazardCache.get(baseKey);
      if (baseHit !== undefined) return saveCall(baseHit);
    }
    const inArms: AnyNode[] = [];
    if (inParamType) collectConcreteTypeArms(inParamType, inArms, checker);
    const hazard = findForgedTargetCapability(pred.type, inArms, inHasAny, checker);
    const out = { hazard, hasRepoPred: true };
    if (baseKey && sigUserPredBaseHazardCache.size < 16_000)
      sigUserPredBaseHazardCache.set(baseKey, out);
    return saveCall(out);
  };

  const sigPredCache = new Map<
    number,
    { hazard: StdlibSpecialKind | null; hasRepoPred: boolean }
  >();
  evalSigUserPred = (sig, checker) => {
    const cached = sigPredCache.get(sig.id);
    if (cached !== undefined) return cached;
    const res = checkSignatureUserTypePredicate(sig, undefined, checker, false);
    sigPredCache.set(sig.id, res);
    return res;
  };

  const checkCallUserTypePredicate = (
    callNode: AnyNode,
    checker: AnyNode,
  ): StdlibSpecialKind | null => {
    if (callNode?.kind !== SK.CallExpression) return null;
    const sig = getResolvedSig(callNode, checker);
    if (!sig) return null;
    let pred: AnyNode;
    try {
      pred = checker.getTypePredicateOfSignature?.(sig);
    } catch {
      return 'stdlib-global-obj';
    }
    if (!pred) return null;
    let actualArgType: AnyNode;
    if (pred.parameterIndex !== undefined) {
      try {
        const argExpr = (callNode.arguments ?? [])[pred.parameterIndex];
        if (argExpr) actualArgType = checker.getTypeAtLocation(argExpr);
      } catch {
        actualArgType = undefined;
      }
    } else {
      const callExpr = unwrap(callNode.expression);
      if (
        (callExpr?.kind === SK.PropertyAccessExpression ||
          callExpr?.kind === SK.ElementAccessExpression) &&
        callExpr.expression
      ) {
        try {
          actualArgType = checker.getTypeAtLocation(callExpr.expression);
        } catch {
          actualArgType = undefined;
        }
      }
    }
    return checkSignatureUserTypePredicate(sig, actualArgType, checker).hazard;
  };

  const ctxPredTargetCache = new Map<number, StdlibSpecialKind | null>();
  const checkContextualPredTarget = (
    given: AnyNode,
    checker: AnyNode,
  ): StdlibSpecialKind | null => {
    const eff = effective(given, checker);
    if (!eff || !(eff.flags & SHAPED)) return null;
    const cached = ctxPredTargetCache.get(eff.id);
    if (cached !== undefined) return cached;
    ctxPredTargetCache.set(eff.id, null);
    let found: StdlibSpecialKind | null = null;
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    try {
      for (const arm of arms) {
        const aSym = arm.getSymbol?.();
        if (aSym) {
          const symDecls = (aSym.declarations ?? []) as AnyNode[];
          const sFlags = aSym.flags as number;
          if (
            symDecls.length > 0 &&
            (sFlags & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
            (sFlags & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0 &&
            symDecls.every((h) => nonCallContainerKeys.has(`${h.path}:${h.index}`))
          ) {
            continue;
          }
        }
        for (const sig of (checker.getSignaturesOfType(arm, SignatureKind.Call) ??
          []) as AnyNode[]) {
          const r = checkSignatureUserTypePredicate(sig, undefined, checker, true);
          if (r.hazard) {
            found = r.hazard;
            break;
          }
        }
        if (found) break;
      }
    } catch {
      found = null;
    }
    ctxPredTargetCache.set(eff.id, found);
    return found;
  };

  const checkCallableTypeUserPredicates = (
    given: AnyNode,
    checker: AnyNode,
  ): StdlibSpecialKind | null =>
    given && (given.flags & SHAPED_OR_DEFERRED) !== 0
      ? (getSrcBridgeInfo(given, checker)?.predHazard ?? null)
      : null;

  const safeBatchTypes = (checker: AnyNode, nodes: AnyNode[]): AnyNode[] => {
    if (nodes.length === 0) return [];
    try {
      return checker.getTypeAtLocation(nodes) as AnyNode[];
    } catch {
      exState.typeErrors++;
      return nodes.map((n) => {
        try {
          return checker.getTypeAtLocation(n);
        } catch {
          return undefined;
        }
      });
    }
  };

  const symBenignExternalAnyCache = new Map<number, boolean>();
  const selfExplicitThisSigCache = new Map<number, AnyNode[]>();
  const callableExplicitThisSigCache = new Map<number, AnyNode[]>();
  const readonlyEscalateCache = new Map<string, boolean>();
  const symHasConstrainedTpCache = new Map<number, boolean>();
  const symHasHeritageCache = new Map<number, boolean>();
  const checkedInstVisited = new Set<number>();
  const protoOrHiddenForgeCache = new Map<number, { forge: boolean; hasFreeTp: boolean }>();
  const anyVarianceForgeCache = new Map<number, { forge: boolean; hasFreeTp: boolean }>();
  const anyVarianceForgeIgnCache = new Map<string, { forge: boolean; hasFreeTp: boolean }>();
  const droppedCapCache = new Map<number, boolean>();
  const mutSlotCache = new Map<number, boolean>();
  const dstReexposureCandCache = new Map<
    number,
    { hasDirectForged: boolean; hasAnyReexpose: boolean; hasFreeTp: boolean }
  >();
  const dstReexposureCandIgnCache = new Map<
    string,
    { hasDirectForged: boolean; hasAnyReexpose: boolean; hasFreeTp: boolean }
  >();
  const reexposurePairCache = new Map<
    string,
    { hazard: StdlibSpecialKind | null; reexposesCap: boolean }
  >();
  const candMultiUnionCache = new Map<number, boolean>();
  const setAccessorReachCache = new WeakMap<object, Map<number, boolean>>();
  const symTpMapCache = new WeakMap<object, Map<number, TpSubstMap | null>>();
  const recoveredExprMapCache = new WeakMap<object, WeakMap<object, TpSubstMap | null>>();
  const eligibleMembersCacheByChecker = new WeakMap<
    object,
    Map<
      string,
      { entries: { type: AnyNode; isMutableData: boolean }[]; types: AnyNode[]; overflow: boolean }
    >
  >();
  const structuralNestedUnionCacheByChecker = new WeakMap<
    object,
    Map<string, { targets: AnyNode[]; overflow: boolean }>
  >();
  const canContraFlipCacheByChecker = new WeakMap<object, Map<number, boolean>>();
  const contraEntryCacheByChecker = new WeakMap<
    object,
    Map<number, { leaves: AnyNode[]; maxRelDepth: number; overflow: boolean }>
  >();
  const typeContainsAnyTpCacheByChecker = new WeakMap<object, Map<number, boolean>>();
  const callableParamUnionCacheByChecker = new WeakMap<
    object,
    Map<string, { targets: AnyNode[]; overflow: boolean }>
  >();
  const sigInstEvalCacheByChecker = new WeakMap<object, Map<string, ErasedFlowResult>>();
  const symHasGenDeclCacheByChecker = new WeakMap<object, Map<number, boolean>>();
  const getOrCreateCheckerMap = <K, V>(wm: WeakMap<object, Map<K, V>>, chk: object): Map<K, V> => {
    let m = wm.get(chk);
    if (!m) {
      m = new Map<K, V>();
      wm.set(chk, m);
    }
    return m;
  };
  const isCachedOpaqueSlotType = (given: AnyNode, checker: AnyNode): boolean => {
    const eff = effective(given, checker);
    if (!eff) return true;
    if ((eff.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0)
      return true;
    if ((eff.flags & (TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection)) === 0)
      return false;
    const cached = opaqueTopTypeCache.get(eff.id);
    if (cached !== undefined) return cached;
    const res = isOpaqueObjectEnumTarget(eff, checker);
    opaqueTopTypeCache.set(eff.id, res);
    return res;
  };

  const wrappedCheckerByRaw = new WeakMap<object, AnyNode>();
  const wrapProjectChecker = (raw: AnyNode): AnyNode => {
    if (!raw || typeof raw !== 'object') return raw;
    const existing = wrappedCheckerByRaw.get(raw);
    if (existing) return existing;
    const propsCache = new Map<number, AnyNode[]>();
    const propOfCache = new Map<string, AnyNode>();
    const baseTypesCache = new Map<number, AnyNode[]>();
    const sigsCache = new Map<number, AnyNode[]>();
    const idxCache = new Map<number, AnyNode[]>();
    const symTypeCache = new Map<number, AnyNode>();
    const aliasSymCache = new Map<number, AnyNode>();
    const sigRetCache = new Map<number, AnyNode>();
    const sigPredCache = new Map<number, AnyNode>();
    const sigParamCache = new Map<number, AnyNode>();
    const typeArgsCache = new Map<number, AnyNode[]>();
    const nonNullCache = new Map<number, AnyNode>();
    const tpConstraintCache = new Map<number, AnyNode>();
    const boolFlagsCache = new Map<number, number>();
    const assignableCache = new Map<string, boolean>();
    const wrapped = Object.create(raw);
    if (typeof raw.isTypeAssignableTo === 'function') {
      wrapped.isTypeAssignableTo = (srcT: AnyNode, dstT: AnyNode) => {
        const sid = srcT?.id;
        const did = dstT?.id;
        if (typeof sid === 'number' && typeof did === 'number') {
          if (sid === did) return true;
          const key = `${sid}:${did}`;
          const hit = assignableCache.get(key);
          if (hit !== undefined) return hit;
          const res = Boolean(raw.isTypeAssignableTo(srcT, dstT));
          if (assignableCache.size >= 64_000) assignableCache.clear();
          assignableCache.set(key, res);
          return res;
        }
        return raw.isTypeAssignableTo(srcT, dstT);
      };
    }
    if (typeof raw.getBaseTypes === 'function') {
      wrapped.getBaseTypes = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          const hit = baseTypesCache.get(id);
          if (hit !== undefined) return hit;
          const res = raw.getBaseTypes(t);
          if (baseTypesCache.size >= 64_000) baseTypesCache.clear();
          baseTypesCache.set(id, res);
          return res;
        }
        return raw.getBaseTypes(t);
      };
    }
    wrapped.getPropertiesOfType = (t: AnyNode) => {
      const id = t?.id;
      if (typeof id === 'number') {
        const hit = propsCache.get(id);
        if (hit !== undefined) return hit;
        const res = raw.getPropertiesOfType(t);
        if (propsCache.size >= 64_000) propsCache.clear();
        propsCache.set(id, res);
        if (Array.isArray(res) && propOfCache.size + res.length < 384_000) {
          for (const p of res) {
            const pName = p?.name;
            if (typeof pName === 'string' && !pName.startsWith('__@')) {
              const key = `${id}\u0000${pName}`;
              if (!propOfCache.has(key)) propOfCache.set(key, p);
            }
          }
        }
        return res;
      }
      return raw.getPropertiesOfType(t);
    };
    wrapped.getPropertyOfType = (t: AnyNode, name: string) => {
      const id = t?.id;
      if (typeof id === 'number' && typeof name === 'string') {
        const key = `${id}\u0000${name}`;
        if (propOfCache.has(key)) return propOfCache.get(key);
        const res = raw.getPropertyOfType(t, name);
        if (propOfCache.size >= 384_000) propOfCache.clear();
        propOfCache.set(key, res);
        return res;
      }
      return raw.getPropertyOfType(t, name);
    };
    wrapped.getSignaturesOfType = (t: AnyNode, kind: number) => {
      const id = t?.id;
      if (
        typeof id === 'number' &&
        (kind === SignatureKind.Call || kind === SignatureKind.Construct)
      ) {
        const key = id * 2 + (kind === SignatureKind.Construct ? 1 : 0);
        const hit = sigsCache.get(key);
        if (hit !== undefined) return hit;
        const res = raw.getSignaturesOfType(t, kind);
        if (sigsCache.size >= 128_000) sigsCache.clear();
        sigsCache.set(key, res);
        return res;
      }
      return raw.getSignaturesOfType(t, kind);
    };
    if (typeof raw.getIndexInfosOfType === 'function') {
      wrapped.getIndexInfosOfType = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          const hit = idxCache.get(id);
          if (hit !== undefined) return hit;
          const res = raw.getIndexInfosOfType(t);
          if (idxCache.size >= 64_000) idxCache.clear();
          idxCache.set(id, res);
          return res;
        }
        return raw.getIndexInfosOfType(t);
      };
    }
    wrapped.getTypeOfSymbol = (s: AnyNode) => {
      if (Array.isArray(s)) {
        const out = new Array(s.length);
        const missing: AnyNode[] = [];
        const missingIdx: number[] = [];
        for (let i = 0; i < s.length; i++) {
          const sym = s[i];
          const sid = sym?.id;
          if (typeof sid === 'number' && symTypeCache.has(sid)) {
            out[i] = symTypeCache.get(sid);
          } else {
            missing.push(sym);
            missingIdx.push(i);
          }
        }
        if (missing.length === 0) return out;
        const res = raw.getTypeOfSymbol(missing) as AnyNode[];
        if (Array.isArray(res) && res.length === missing.length) {
          if (symTypeCache.size + res.length >= 128_000) symTypeCache.clear();
          for (let j = 0; j < missing.length; j++) {
            const t = res[j];
            out[missingIdx[j]!] = t;
            const sid = missing[j]?.id;
            if (typeof sid === 'number') symTypeCache.set(sid, t);
          }
          return out;
        }
        return raw.getTypeOfSymbol(s);
      }
      const id = s?.id;
      if (typeof id === 'number') {
        if (symTypeCache.has(id)) return symTypeCache.get(id);
        const res = raw.getTypeOfSymbol(s);
        if (symTypeCache.size >= 128_000) symTypeCache.clear();
        symTypeCache.set(id, res);
        return res;
      }
      return raw.getTypeOfSymbol(s);
    };
    wrapped.getAliasedSymbol = (s: AnyNode) => {
      const id = s?.id;
      if (typeof id === 'number') {
        if (aliasSymCache.has(id)) return aliasSymCache.get(id);
        const res = raw.getAliasedSymbol(s);
        if (aliasSymCache.size >= 64_000) aliasSymCache.clear();
        aliasSymCache.set(id, res);
        return res;
      }
      return raw.getAliasedSymbol(s);
    };
    wrapped.getReturnTypeOfSignature = (sig: AnyNode) => {
      const id = sig?.id;
      if (typeof id === 'number') {
        if (sigRetCache.has(id)) return sigRetCache.get(id);
        const res = raw.getReturnTypeOfSignature(sig);
        if (sigRetCache.size >= 64_000) sigRetCache.clear();
        sigRetCache.set(id, res);
        return res;
      }
      return raw.getReturnTypeOfSignature(sig);
    };
    if (typeof raw.getTypePredicateOfSignature === 'function') {
      wrapped.getTypePredicateOfSignature = (sig: AnyNode) => {
        const id = sig?.id;
        if (typeof id === 'number') {
          if (sigPredCache.has(id)) return sigPredCache.get(id);
          const res = raw.getTypePredicateOfSignature(sig);
          if (sigPredCache.size >= 32_000) sigPredCache.clear();
          sigPredCache.set(id, res);
          return res;
        }
        return raw.getTypePredicateOfSignature(sig);
      };
    }
    if (typeof raw.getParameterType === 'function') {
      wrapped.getParameterType = (sig: AnyNode, index: number) => {
        const id = sig?.id;
        if (typeof id === 'number' && index >= 0 && index < 16) {
          const key = id * 16 + index;
          if (sigParamCache.has(key)) return sigParamCache.get(key);
          const res = raw.getParameterType(sig, index);
          if (sigParamCache.size >= 64_000) sigParamCache.clear();
          sigParamCache.set(key, res);
          return res;
        }
        return raw.getParameterType(sig, index);
      };
    }
    if (typeof raw.getTypeArguments === 'function') {
      wrapped.getTypeArguments = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          const hit = typeArgsCache.get(id);
          if (hit !== undefined) return hit;
          const res = raw.getTypeArguments(t);
          if (typeArgsCache.size >= 24_000) typeArgsCache.clear();
          typeArgsCache.set(id, res);
          return res;
        }
        return raw.getTypeArguments(t);
      };
    }
    if (typeof raw.getNonNullableType === 'function') {
      wrapped.getNonNullableType = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          if (nonNullCache.has(id)) return nonNullCache.get(id);
          const res = raw.getNonNullableType(t);
          if (nonNullCache.size >= 24_000) nonNullCache.clear();
          nonNullCache.set(id, res);
          return res;
        }
        return raw.getNonNullableType(t);
      };
    }
    if (typeof raw.getConstraintOfTypeParameter === 'function') {
      wrapped.getConstraintOfTypeParameter = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          if (tpConstraintCache.has(id)) return tpConstraintCache.get(id);
          const res = raw.getConstraintOfTypeParameter(t);
          if (tpConstraintCache.size >= 16_000) tpConstraintCache.clear();
          tpConstraintCache.set(id, res);
          return res;
        }
        return raw.getConstraintOfTypeParameter(t);
      };
    }
    if (typeof raw.isArrayType === 'function') {
      wrapped.isArrayType = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          const cur = boolFlagsCache.get(id) ?? 0;
          if ((cur & 1) !== 0) return (cur & 2) !== 0;
          const res = Boolean(raw.isArrayType(t));
          if (boolFlagsCache.size >= 32_000) boolFlagsCache.clear();
          boolFlagsCache.set(id, cur | 1 | (res ? 2 : 0));
          return res;
        }
        return raw.isArrayType(t);
      };
    }
    if (typeof raw.isTupleType === 'function') {
      wrapped.isTupleType = (t: AnyNode) => {
        const id = t?.id;
        if (typeof id === 'number') {
          const cur = boolFlagsCache.get(id) ?? 0;
          if ((cur & 4) !== 0) return (cur & 8) !== 0;
          const res = Boolean(raw.isTupleType(t));
          if (boolFlagsCache.size >= 32_000) boolFlagsCache.clear();
          boolFlagsCache.set(id, cur | 4 | (res ? 8 : 0));
          return res;
        }
        return raw.isTupleType(t);
      };
    }
    wrappedCheckerByRaw.set(raw, wrapped);
    return wrapped;
  };

  return {
    get activeProgram(): AnyNode {
      return activeProgram;
    },
    set activeProgram(v: AnyNode) {
      activeProgram = v;
    },
    get droppedPropCarriesForgedOrBridgeHook() {
      return droppedPropCarriesForgedOrBridgeHook;
    },
    set droppedPropCarriesForgedOrBridgeHook(v) {
      droppedPropCarriesForgedOrBridgeHook = v;
    },
    get unwrapPromiseLikeHook() {
      return unwrapPromiseLikeHook;
    },
    set unwrapPromiseLikeHook(v) {
      unwrapPromiseLikeHook = v;
    },
    get inspectReexposureHook() {
      return inspectReexposureHook;
    },
    set inspectReexposureHook(v) {
      inspectReexposureHook = v;
    },
    get dstReexposureCandHook() {
      return dstReexposureCandHook;
    },
    set dstReexposureCandHook(v) {
      dstReexposureCandHook = v;
    },
    get checkGenericSigInstHook() {
      return checkGenericSigInstHook;
    },
    set checkGenericSigInstHook(v) {
      checkGenericSigInstHook = v;
    },
    targetsOf,
    moduleFile,
    typesOf,
    effective,
    resolveTp,
    effectiveWithTp,
    mergeTpMaps,
    flipEqTpPairs,
    propsOf,
    outsideOnly,
    isBuiltinLibOnly,
    srcProps,
    ctxOutside,
    topCache,
    topContext,
    resolvedSigCache,
    getResolvedSig,
    resolvedCallParamType,
    resolvedCallHasTsBody,
    resolvedCallBaseUnconstrainedTpIds,
    resolvedBaseCallParamType,
    sigCache,
    genericParameter,
    platformMatch,
    openScriptType,
    isStdlibRootKind,
    classifyStdlibHandle,
    classifyStdlibSymbol,
    classifyStdlibType,
    preservesStdlibRoot,
    callNarrowsViaPredicate,
    isUnparameterizedBuiltinInterface,
    NULLISH_FLAGS,
    NON_SHAPED_DST_FLAGS,
    stripNullishArms,
    safeBatchSymbolTypes,
    STDLIB_ANY_CARRIER_KEYS,
    isTupleOrTupleRef,
    isReadonlyTupleType,
    isPureBuiltinTuple,
    getPropSymbolOfType,
    propSymIsReadonlyFast,
    typeHasCallOrConstruct,
    isFunctionObjectType,
    COVARIANT_BUILTIN_TYPE_CONTAINERS,
    builtinContainerGroup,
    isMutableBuiltinSink,
    builtinContainerArgVariance,
    BUILTIN_UNIVERSAL_SKIP_PROPS,
    BUILTIN_FUNCTION_SKIP_PROPS,
    MAX_UNION_TRAVERSAL_DEPTH,
    MAX_UNION_PART_ITEMS,
    MAX_UNION_SIGS,
    MAX_UNION_PARAMS,
    MAX_UNION_MEMBERS,
    MAX_UNION_LEAVES,
    sigLocalTpIds,
    sigLocalUnconstrainedTpIds,
    mergeSigIgnoredTpIds,
    buildSigEqTpPairs,
    getSigExpandedShape,
    getExpandedSignatureParamTypes,
    slotParamAtOrTail,
    getExpandedSignaturePairParams,
    ownerTpMapCache,
    tpMapConflictCache,
    setWriteEntriesCache,
    collectOwnerTpMap,
    getSetAccessorWriteEntries,
    collectUnmappedFreeTps,
    hasMismatchedUnmappedFreeTp,
    declHandleMatchesAstNode,
    findOwnerPropSymAnyFile,
    resolveClassInstAndCtorTypes,
    getClassCtorReturnExprs,
    collectExprLateContainers,
    indexKeyMatchesPropName,
    isClosedFreshCtorReturnExpr,
    resolveAssignableRepoInstancesAndLiterals,
    resolveCandidateRuntimeBaseClasses,
    computedKeyDomainMatchesPropName,
    analyzeComputedKeyDomain,
    getDirectComputedMembers,
    collectLateBoundComputedMembers,
    srcBridgeCache,
    getSrcBridgeInfo,
    globalHazardAlreadyFired,
    erasedPairCache,
    formatIgnSet,
    ignPairKey,
    getPairCycleState,
    collectRawNonNullishUnionArms,
    srcOverloadCanImplementDstSig,
    compareSignaturePair,
    typeMayReachCustomCallApplyBind,
    typeHasGenericCallableSig,
    findErasedFlow,
    symbolMayHaveUserTypePredicate,
    builtinHazardPropMayForge,
    isOpaqueObjectEnumTarget,
    PURE_PRIMITIVE_OR_NULLISH_FLAGS,
    isPurelyPrimitiveOrNullishType,
    BUILTIN_FORGING_INTERFACES,
    findForgedTargetCapability,
    evalLateBoundMembersVsTarget,
    checkIndexVsResolvedProps,
    checkCallUserTypePredicate,
    checkContextualPredTarget,
    checkCallableTypeUserPredicates,
    safeBatchTypes,
    symBenignExternalAnyCache,
    selfExplicitThisSigCache,
    callableExplicitThisSigCache,
    readonlyEscalateCache,
    symHasConstrainedTpCache,
    symHasHeritageCache,
    checkedInstVisited,
    protoOrHiddenForgeCache,
    anyVarianceForgeCache,
    anyVarianceForgeIgnCache,
    droppedCapCache,
    mutSlotCache,
    dstReexposureCandCache,
    dstReexposureCandIgnCache,
    reexposurePairCache,
    candMultiUnionCache,
    setAccessorReachCache,
    symTpMapCache,
    recoveredExprMapCache,
    eligibleMembersCacheByChecker,
    structuralNestedUnionCacheByChecker,
    canContraFlipCacheByChecker,
    contraEntryCacheByChecker,
    typeContainsAnyTpCacheByChecker,
    callableParamUnionCacheByChecker,
    sigInstEvalCacheByChecker,
    symHasGenDeclCacheByChecker,
    getOrCreateCheckerMap,
    isCachedOpaqueSlotType,
    wrapProjectChecker,
  };
}

export type ProjectResolver = ReturnType<typeof createProjectResolver>;
