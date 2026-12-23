/**
 * Stage 3b analysis pass: per-file generic signature instantiation, mutator/explicit-this
 * verification, hidden property re-exposure, and erased-flow evaluation helpers.
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import { ObjectFlags, SignatureKind, SymbolFlags, TypeFlags } from 'typescript/unstable/sync';
import {
  DEFERRED_TYPE_PARAM_FLAGS,
  hasModifier,
  LITERAL_KEY,
  NOT_A_VALUE,
  SHAPED,
  SHAPED_OR_DEFERRED,
  STDLIB_BRIDGE_AND_NAMESPACE_KEYS,
  STDLIB_HAZARD_MEMBER_NAMES,
  staticMemberKeyName,
  staticNumericLiteralText,
  unwrap,
  unwrapNoCast,
  VALUE_ASSIGN_OPS,
} from './extract-ast.ts';
import type { ProjectResolver } from './extract-resolve-flow.ts';
import type { ExtractState } from './extract-state.ts';
import type {
  AnyNode,
  ErasedFlowResult,
  FileWork,
  SetWriteEntry,
  SrcBridgeEntry,
  StdlibSpecialKind,
  TpPairMap,
  TpSubstMap,
} from './extract-types.ts';
import { VROOT } from './vfs.ts';

export interface FileInstContext {
  work: FileWork;
  checker: AnyNode;
  rawChecker: AnyNode;
  buildPartialAlready: boolean;
  at: (n: AnyNode) => number;
  applyStdlibCallHazard: (kind: StdlibSpecialKind, callNode: AnyNode) => void;
  applyStdlibUncalledHazard: (kind: StdlibSpecialKind, siteNode: AnyNode) => void;
}

export function createFileInstantiator(
  exState: ExtractState,
  resolver: ProjectResolver,
  fileCtx: FileInstContext,
) {
  const { work, checker, buildPartialAlready, at, applyStdlibUncalledHazard } = fileCtx;
  const {
    fileByCanon,

    nonCallContainerKeys,
    nonCtorContainerKeys,
    mutatedContainerVarNames,
    unaliasedConstDeclKeys,
    constUnannotatedVarDeclKeys,
    externalNpmImportDeclSpecs,
    unresolvedExternalImportByFileAndLocal,
    nonImportDeclaredNamesByFile,
    ambientModuleSpecs,

    pushChildrenReversed,
  } = exState;
  const {
    typesOf,
    effective,
    resolveTp,
    effectiveWithTp,
    mergeTpMaps,
    flipEqTpPairs,

    isBuiltinLibOnly,

    getResolvedSig,

    isStdlibRootKind,

    classifyStdlibType,
    preservesStdlibRoot,

    isUnparameterizedBuiltinInterface,
    NULLISH_FLAGS,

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

    resolveClassInstAndCtorTypes,

    indexKeyMatchesPropName,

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

    builtinHazardPropMayForge,

    PURE_PRIMITIVE_OR_NULLISH_FLAGS,
    isPurelyPrimitiveOrNullishType,
    BUILTIN_FORGING_INTERFACES,
    findForgedTargetCapability,
    evalLateBoundMembersVsTarget,
    checkIndexVsResolvedProps,

    checkContextualPredTarget,
    checkCallableTypeUserPredicates,

    symBenignExternalAnyCache,
    selfExplicitThisSigCache,
    callableExplicitThisSigCache,
    readonlyEscalateCache,
    symHasConstrainedTpCache,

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
  } = resolver;
  const resolveValueSymbolAtNode = (identNode: AnyNode, fallbackSym?: AnyNode): AnyNode => {
    if (!identNode) return undefined;
    try {
      if (
        identNode.parent?.kind === SK.ShorthandPropertyAssignment &&
        identNode.parent.name === identNode
      ) {
        return checker.getShorthandAssignmentValueSymbol?.(identNode.parent);
      }
      return fallbackSym !== undefined ? fallbackSym : checker.getSymbolAtLocation(identNode);
    } catch {
      return undefined;
    }
  };

  const OBJECT_PROTO_MEMBER_NAMES = new Set<string>([
    'constructor',
    '__proto__',
    'toString',
    'valueOf',
    'toLocaleString',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
  ]);
  const FN_COMPAT_PROPS = new Set<string>([
    'name',
    'length',
    'apply',
    'call',
    'bind',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    'arguments',
    'caller',
    'prototype',
    'constructor',
  ]);
  const isBenignExternalOrPureJsonAnyExpr = (exprNode: AnyNode, depth = 0): boolean => {
    if (!exprNode || depth > 8) return false;
    let cur = unwrapNoCast(exprNode);
    while (cur?.kind === SK.AwaitExpression) cur = unwrapNoCast(cur.expression);
    if (!cur) return false;
    const branchIsExternalOrNullish = (br: AnyNode): boolean => {
      if (isBenignExternalOrPureJsonAnyExpr(br, depth + 1)) return true;
      try {
        const bt = checker.getTypeAtLocation(br);
        return Boolean(
          bt &&
            (bt.flags &
              (TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) !==
              0 &&
            (bt.flags &
              ~(TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) ===
              0,
        );
      } catch {
        return false;
      }
    };
    if (cur.kind === SK.ConditionalExpression) {
      return branchIsExternalOrNullish(cur.whenTrue) && branchIsExternalOrNullish(cur.whenFalse);
    }
    if (cur.kind === SK.BinaryExpression) {
      const op = cur.operatorToken?.kind as number | undefined;
      if (op === SK.BarBarToken || op === SK.QuestionQuestionToken) {
        return branchIsExternalOrNullish(cur.left) && branchIsExternalOrNullish(cur.right);
      }
      return false;
    }
    if (cur.kind === SK.PropertyAccessExpression && cur.expression) {
      if (OBJECT_PROTO_MEMBER_NAMES.has(String(cur.name?.text ?? ''))) return false;
      return isBenignExternalOrPureJsonAnyExpr(cur.expression, depth + 1);
    }
    if (cur.kind === SK.ElementAccessExpression && cur.expression) {
      const argExpr = unwrapNoCast(cur.argumentExpression);
      if (
        argExpr &&
        LITERAL_KEY.has(argExpr.kind) &&
        OBJECT_PROTO_MEMBER_NAMES.has(String(argExpr.text ?? ''))
      ) {
        return false;
      }
      return isBenignExternalOrPureJsonAnyExpr(cur.expression, depth + 1);
    }
    if ((cur.kind === SK.CallExpression || cur.kind === SK.NewExpression) && cur.expression) {
      if (!isBenignExternalOrPureJsonAnyExpr(cur.expression, depth + 1)) return false;
      const exprIsSuspiciousForExtArg = (valExpr: AnyNode): boolean => {
        const innerVal = unwrapNoCast(valExpr);
        if (!innerVal) return false;
        if (
          NOT_A_VALUE.has(innerVal.kind) &&
          innerVal.kind !== SK.ArrowFunction &&
          innerVal.kind !== SK.FunctionExpression
        ) {
          return false;
        }
        if (innerVal.kind === SK.ArrayLiteralExpression && (innerVal.elements?.length ?? 0) === 0) {
          return false;
        }
        if (innerVal.kind === SK.ArrowFunction || innerVal.kind === SK.FunctionExpression) {
          if (!innerVal.body) return false;
          if (innerVal.body.kind !== SK.Block) return exprIsSuspiciousForExtArg(innerVal.body);
          const retStack: AnyNode[] = [innerVal.body];
          while (retStack.length > 0) {
            const rn = retStack.pop()!;
            if (
              rn !== innerVal.body &&
              (rn.kind === SK.ArrowFunction ||
                rn.kind === SK.FunctionExpression ||
                rn.kind === SK.FunctionDeclaration ||
                rn.kind === SK.ClassDeclaration ||
                rn.kind === SK.ClassExpression)
            ) {
              continue;
            }
            if (
              rn.kind === SK.ReturnStatement &&
              rn.expression &&
              exprIsSuspiciousForExtArg(rn.expression)
            ) {
              return true;
            }
            pushChildrenReversed(rn, retStack);
          }
          return false;
        }
        try {
          const at0 = checker.getTypeAtLocation(valExpr);
          if (!at0) return true;
          if (classifyStdlibType(at0, false, checker) !== null) return true;
          if ((at0.flags & TypeFlags.Any) !== 0) {
            return !isBenignExternalOrPureJsonAnyExpr(valExpr, depth + 1);
          }
          if ((at0.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) return true;
          if (
            (at0.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 &&
            !isPurelyPrimitiveOrNullishType(at0, checker)
          ) {
            return true;
          }
          if ((at0.flags & SHAPED_OR_DEFERRED) !== 0) {
            const ab = getSrcBridgeInfo(at0, checker);
            if (
              ab &&
              (ab.hasNonAnyBridge ||
                ab.hasMutSlotCap ||
                (ab.hasAnyBridge && !isBenignExternalOrPureJsonAnyExpr(valExpr, depth + 1)))
            ) {
              return true;
            }
          }
          return false;
        } catch {
          return true;
        }
      };
      for (const rawArg of (cur.arguments ?? []) as AnyNode[]) {
        const argExpr = rawArg.kind === SK.SpreadElement ? rawArg.expression : rawArg;
        if (argExpr && exprIsSuspiciousForExtArg(argExpr)) return false;
      }
      return true;
    }
    if (cur.kind === SK.TaggedTemplateExpression && cur.tag) {
      return isBenignExternalOrPureJsonAnyExpr(cur.tag, depth + 1);
    }
    const classifyContainerMember = (
      valExpr: AnyNode,
    ): 'external-any' | 'benign-non-any' | 'unsafe' => {
      if (!valExpr) return 'unsafe';
      if (isBenignExternalOrPureJsonAnyExpr(valExpr, depth + 1)) return 'external-any';
      const innerVal = unwrapNoCast(valExpr);
      if (
        innerVal &&
        NOT_A_VALUE.has(innerVal.kind) &&
        innerVal.kind !== SK.ArrowFunction &&
        innerVal.kind !== SK.FunctionExpression
      ) {
        return 'benign-non-any';
      }
      try {
        const vt = checker.getTypeAtLocation(valExpr);
        if (!vt || (vt.flags & (TypeFlags.Any | DEFERRED_TYPE_PARAM_FLAGS)) !== 0) return 'unsafe';
        return getSrcBridgeInfo(vt, checker) === null ? 'benign-non-any' : 'unsafe';
      } catch {
        return 'unsafe';
      }
    };
    if (cur.kind === SK.ArrayLiteralExpression) {
      const elems = (cur.elements ?? []) as AnyNode[];
      if (elems.length === 0) return false;
      let sawExternalAny = false;
      for (const el of elems) {
        if (el.kind === SK.OmittedExpression) continue;
        const elExpr = el.kind === SK.SpreadElement ? el.expression : el;
        const cls = classifyContainerMember(elExpr);
        if (cls === 'unsafe') return false;
        if (cls === 'external-any') sawExternalAny = true;
      }
      return sawExternalAny;
    }
    if (cur.kind === SK.ObjectLiteralExpression) {
      const props = (cur.properties ?? []) as AnyNode[];
      if (props.length === 0) return false;
      let sawExternalAny = false;
      for (const prop of props) {
        if (prop.kind === SK.PropertyAssignment) {
          const kExpr =
            prop.name?.kind === SK.ComputedPropertyName
              ? unwrapNoCast(prop.name.expression)
              : prop.name;
          if (
            !kExpr ||
            !(
              kExpr.kind === SK.Identifier ||
              LITERAL_KEY.has(kExpr.kind) ||
              kExpr.kind === SK.NumericLiteral
            )
          ) {
            return false;
          }
          if (OBJECT_PROTO_MEMBER_NAMES.has(String(kExpr.text ?? ''))) return false;
          const cls = classifyContainerMember(prop.initializer);
          if (cls === 'unsafe') return false;
          if (cls === 'external-any') sawExternalAny = true;
        } else if (prop.kind === SK.ShorthandPropertyAssignment) {
          if (prop.objectAssignmentInitializer || !prop.name) return false;
          if (OBJECT_PROTO_MEMBER_NAMES.has(String(prop.name.text ?? ''))) return false;
          const cls = classifyContainerMember(prop.name);
          if (cls === 'unsafe') return false;
          if (cls === 'external-any') sawExternalAny = true;
        } else if (prop.kind === SK.SpreadAssignment) {
          const cls = classifyContainerMember(prop.expression);
          if (cls === 'unsafe') return false;
          if (cls === 'external-any') sawExternalAny = true;
        } else {
          return false;
        }
      }
      return sawExternalAny;
    }
    if (cur.kind === SK.ArrowFunction) {
      if (
        (cur.parameters?.length ?? 0) === 0 &&
        !cur.type &&
        cur.body &&
        cur.body.kind !== SK.Block
      ) {
        return isBenignExternalOrPureJsonAnyExpr(cur.body, depth + 1);
      }
      return false;
    }
    if (cur.kind !== SK.Identifier) return false;
    if (
      mutatedContainerVarNames.has(
        `${String((work.sf as AnyNode).path)}\u0000${String(cur.text ?? '')}`,
      )
    )
      return false;
    try {
      const sym = resolveValueSymbolAtNode(cur);
      if (!sym) return false;
      const symId = typeof sym.id === 'number' && sym.id > 0 ? sym.id : 0;
      if (symId > 0) {
        const cached = symBenignExternalAnyCache.get(symId);
        if (cached !== undefined) return cached;
        symBenignExternalAnyCache.set(symId, false);
      }
      let res = false;
      const sDecls = (sym.declarations ?? []) as AnyNode[];
      const isImportDecl =
        sDecls.length > 0 &&
        sDecls.every(
          (h) =>
            h.kind === SK.ImportSpecifier ||
            h.kind === SK.ImportClause ||
            h.kind === SK.NamespaceImport ||
            h.kind === SK.ImportEqualsDeclaration,
        );
      if (isImportDecl) {
        const extSpec = externalNpmImportDeclSpecs.get(`${sDecls[0]!.path}:${sDecls[0]!.index}`);
        if (extSpec !== undefined) {
          let hasAmbientDecl = ambientModuleSpecs.has(extSpec);
          if (!hasAmbientDecl && ambientModuleSpecs.size > 0) {
            for (const pat of ambientModuleSpecs) {
              const starIdx = pat.indexOf('*');
              if (
                starIdx >= 0 &&
                extSpec.startsWith(pat.slice(0, starIdx)) &&
                extSpec.endsWith(pat.slice(starIdx + 1))
              ) {
                hasAmbientDecl = true;
                break;
              }
            }
          }
          if (!hasAmbientDecl) res = true;
        }
      } else if (
        sDecls.length === 1 &&
        (sDecls[0]!.kind === SK.VariableDeclaration || sDecls[0]!.kind === SK.BindingElement) &&
        fileByCanon.has(String(sDecls[0]!.path)) &&
        (sDecls[0]!.kind !== SK.VariableDeclaration ||
          constUnannotatedVarDeclKeys.has(`${sDecls[0]!.path}:${sDecls[0]!.index}`))
      ) {
        const dNode = sDecls[0]!.resolve?.();
        if (dNode) {
          let varDecl = dNode;
          let safeDestructChain = true;
          while (
            varDecl &&
            (varDecl.kind === SK.BindingElement ||
              varDecl.kind === SK.ObjectBindingPattern ||
              varDecl.kind === SK.ArrayBindingPattern)
          ) {
            if (varDecl.kind === SK.BindingElement) {
              if (varDecl.initializer) {
                safeDestructChain = false;
                break;
              }
              if (varDecl.parent?.kind === SK.ObjectBindingPattern) {
                const kNode = varDecl.propertyName ?? varDecl.name;
                const kExpr =
                  kNode?.kind === SK.ComputedPropertyName ? unwrapNoCast(kNode.expression) : kNode;
                const kText =
                  kExpr && (kExpr.kind === SK.Identifier || LITERAL_KEY.has(kExpr.kind))
                    ? String(kExpr.text)
                    : '';
                if (!kText || OBJECT_PROTO_MEMBER_NAMES.has(kText)) {
                  safeDestructChain = false;
                  break;
                }
              }
            }
            varDecl = varDecl.parent;
          }
          if (
            safeDestructChain &&
            varDecl?.kind === SK.VariableDeclaration &&
            !varDecl.type &&
            varDecl.initializer &&
            varDecl.parent?.kind === SK.VariableDeclarationList &&
            ((varDecl.parent.flags ?? 0) & NodeFlags.Const) !== 0
          ) {
            const initInner = unwrapNoCast(varDecl.initializer);
            const initIsContainer =
              initInner?.kind === SK.ArrayLiteralExpression ||
              initInner?.kind === SK.ObjectLiteralExpression;
            const containerOk =
              !initIsContainer ||
              (!hasModifier(varDecl.parent.parent, SK.ExportKeyword) &&
                dNode === varDecl &&
                varDecl.index !== undefined &&
                unaliasedConstDeclKeys.has(`${sDecls[0]!.path}:${varDecl.index}`));
            if (containerOk) {
              res = isBenignExternalOrPureJsonAnyExpr(varDecl.initializer, depth + 1);
            }
          }
        }
      }
      if (symId > 0) symBenignExternalAnyCache.set(symId, res);
      return res;
    } catch {
      return false;
    }
  };

  const isUntypedCallableOrAny = (given: AnyNode, depth = 0): boolean => {
    const t = effective(given, checker);
    if (!t || depth > 3) return true;
    if (t.flags & (TypeFlags.Any | TypeFlags.Unknown)) return true;
    if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      return typesOf(t).some((u) => isUntypedCallableOrAny(u, depth + 1));
    }
    return Boolean(t.flags & TypeFlags.Object && t.getSymbol?.()?.name === 'Function');
  };
  const typeCarriesAny = (given: AnyNode, depth = 0): boolean => {
    const eff = effective(given, checker);
    if (!eff || depth > 4) return false;
    if ((eff.flags & TypeFlags.Any) !== 0) return true;
    if (eff.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      return typesOf(eff).some((u) => typeCarriesAny(u, depth + 1));
    }
    return false;
  };
  const PRIMITIVE_OR_EMPTY =
    TypeFlags.StringLike |
    TypeFlags.NumberLike |
    TypeFlags.BooleanLike |
    TypeFlags.BigIntLike |
    TypeFlags.ESSymbolLike |
    TypeFlags.Void |
    TypeFlags.Undefined |
    TypeFlags.Null |
    TypeFlags.Never;
  const canBeFunction = (given: AnyNode, depth = 0, tpMap?: TpSubstMap | null): boolean => {
    const t = effectiveWithTp(given, checker, tpMap);
    if (!t || depth > 8) return true;
    if (
      t.flags &
      (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter | TypeFlags.NonPrimitive)
    )
      return true;
    if (t.flags & TypeFlags.Union) {
      return typesOf(t).some((u) => canBeFunction(u, depth + 1, tpMap));
    }
    if (t.flags & TypeFlags.Intersection) {
      return typesOf(t).every((u) => canBeFunction(u, depth + 1, tpMap));
    }
    return (t.flags & PRIMITIVE_OR_EMPTY) === 0;
  };
  const isProvablyNonCallableDataOnly = (
    given: AnyNode,
    depth = 0,
    seen = new Set<number>(),
    tpMap?: TpSubstMap | null,
  ): boolean => {
    if (!given || depth > 4) return false;
    const t = effectiveWithTp(given, checker, tpMap);
    if (!t) return false;
    if (isPurelyPrimitiveOrNullishType(t, checker, 0, tpMap)) return true;
    if (
      (t.flags &
        (TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive |
          DEFERRED_TYPE_PARAM_FLAGS)) !==
      0
    ) {
      return false;
    }
    if ((t.flags & TypeFlags.Union) !== 0) {
      return typesOf(t).every((u) => isProvablyNonCallableDataOnly(u, depth + 1, seen, tpMap));
    }
    if ((t.flags & TypeFlags.Intersection) !== 0 || (t.flags & TypeFlags.Object) === 0)
      return false;
    const tid = typeof t.id === 'number' ? t.id : -1;
    if (tid >= 0) {
      if (seen.has(tid)) return false;
      seen.add(tid);
    }
    try {
      const tSym = t.getSymbol?.();
      if (!tSym) return false;
      const sFlags = (tSym.flags ?? 0) as number;
      if ((sFlags & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0) return false;
      if ((sFlags & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0) return false;
      const tDecls = (tSym.declarations ?? []) as AnyNode[];
      if (tDecls.length === 0 || isBuiltinLibOnly(tDecls)) return false;
      if (
        !tDecls.every(
          (h) =>
            nonCallContainerKeys.has(`${h.path}:${h.index}`) &&
            nonCtorContainerKeys.has(`${h.path}:${h.index}`),
        )
      ) {
        return false;
      }
      if (typeHasCallOrConstruct(t, checker)) return false;
      if ((checker.getIndexInfosOfType?.(t) ?? []).length > 0) return false;
      const tProps = (checker.getPropertiesOfType(t) ?? []) as AnyNode[];
      if (tProps.length === 0 || tProps.length > 64) return false;
      for (const p of tProps) {
        const pf = (p.flags ?? 0) as number;
        if (
          (pf &
            (SymbolFlags.Method |
              SymbolFlags.GetAccessor |
              SymbolFlags.SetAccessor |
              SymbolFlags.Function |
              SymbolFlags.Signature)) !==
          0
        ) {
          return false;
        }
        if (!propSymIsReadonlyFast(p)) return false;
        const pt = checker.getTypeOfSymbol(p);
        if (!pt || !isProvablyNonCallableDataOnly(pt, depth + 1, seen, tpMap)) return false;
      }
      return true;
    } finally {
      if (tid >= 0) seen.delete(tid);
    }
  };
  const computeContainerCarriesMutableSlot = (
    given: AnyNode,
    depth = 0,
    inProgress = new Set<number>(),
    tpMap?: TpSubstMap | null,
  ): { carries: boolean; hitCycle: boolean } => {
    const resolved = resolveTp(given, tpMap) ?? given;
    if (!resolved || depth > 16) return { carries: Boolean(resolved), hitCycle: false };
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const eff = effectiveWithTp(resolved, checker, tpMap);
    if (!eff)
      return { carries: (resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0, hitCycle: false };
    if (
      (eff.flags &
        (TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive |
          DEFERRED_TYPE_PARAM_FLAGS)) !==
      0
    ) {
      return { carries: true, hitCycle: false };
    }
    if ((eff.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) !== 0) {
      return { carries: false, hitCycle: false };
    }
    if ((eff.flags & TypeFlags.Union) !== 0) {
      let sawCycle = false;
      for (const u of typesOf(eff)) {
        const sub = computeContainerCarriesMutableSlot(u, depth + 1, inProgress, tpMap);
        if (sub.hitCycle) sawCycle = true;
        if (sub.carries) return { carries: true, hitCycle: sawCycle };
      }
      return { carries: false, hitCycle: sawCycle };
    }
    const eId = typeof eff.id === 'number' ? eff.id : -1;
    if (eId >= 0) {
      if (!hasTpMap) {
        const cached = mutSlotCache.get(eId);
        if (cached !== undefined) return { carries: cached, hitCycle: false };
      }
      if (inProgress.has(eId)) return { carries: false, hitCycle: true };
      inProgress.add(eId);
    }
    let sawCycle = false;
    const finish = (carries: boolean): { carries: boolean; hitCycle: boolean } => {
      if (eId >= 0) {
        inProgress.delete(eId);
        if (!hasTpMap && (carries || !sawCycle || inProgress.size === 0))
          mutSlotCache.set(eId, carries);
      }
      return { carries, hitCycle: sawCycle };
    };
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms, 0, tpMap);
    for (const arm of arms) {
      if (
        (arm.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.NonPrimitive |
            DEFERRED_TYPE_PARAM_FLAGS)) !==
        0
      ) {
        return finish(true);
      }
      if ((arm.flags & TypeFlags.Intersection) !== 0) {
        for (const u of typesOf(arm)) {
          const sub = computeContainerCarriesMutableSlot(u, depth + 1, inProgress, tpMap);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
      }
      try {
        const aSym = arm.getSymbol?.();
        const aSymName = String(aSym?.name ?? '');
        const isBuiltinSym = Boolean(
          aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]),
        );
        const isArrOrTup = Boolean(
          isTupleOrTupleRef(arm) ||
            (isBuiltinSym && (aSymName === 'Array' || aSymName === 'ReadonlyArray')),
        );
        if (arm.isTypeReference?.() || isTupleOrTupleRef(arm)) {
          const isMutCol = Boolean(
            (isArrOrTup && checker.getPropertyOfType(arm, 'push')) ||
              (isBuiltinSym && isMutableBuiltinSink(aSymName)),
          );
          for (const rawTa of (checker.getTypeArguments?.(arm) ?? []) as AnyNode[]) {
            const ta = resolveTp(rawTa, tpMap) ?? rawTa;
            if (!ta) continue;
            if (isMutCol && !isPurelyPrimitiveOrNullishType(ta, checker, 0, tpMap))
              return finish(true);
            if ((ta.flags & SHAPED_OR_DEFERRED) !== 0) {
              const sub = computeContainerCarriesMutableSlot(ta, depth + 1, inProgress, tpMap);
              if (sub.hitCycle) sawCycle = true;
              if (sub.carries) return finish(true);
            }
          }
        }
        if ((arm.aliasTypeArguments?.length ?? 0) > 0) {
          for (const rawAa of (arm.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
            const aa = resolveTp(rawAa, tpMap) ?? rawAa;
            if (!aa || (aa.flags & SHAPED_OR_DEFERRED) === 0) continue;
            const sub = computeContainerCarriesMutableSlot(aa, depth + 1, inProgress, tpMap);
            if (sub.hitCycle) sawCycle = true;
            if (sub.carries) return finish(true);
          }
        }
        if (checker.getIndexInfosOfType) {
          for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
            const rawIv = idxInfo?.valueType ?? idxInfo?.type;
            const iv = resolveTp(rawIv, tpMap) ?? rawIv;
            if (!idxInfo.isReadonly) {
              if (!iv || !isPurelyPrimitiveOrNullishType(iv, checker, 0, tpMap))
                return finish(true);
            } else if (iv && (iv.flags & SHAPED_OR_DEFERRED) !== 0) {
              const sub = computeContainerCarriesMutableSlot(iv, depth + 1, inProgress, tpMap);
              if (sub.hitCycle) sawCycle = true;
              if (sub.carries) return finish(true);
            }
          }
        }
        if (
          !isArrOrTup &&
          !(
            isBuiltinSym &&
            (aSymName === 'Set' ||
              aSymName === 'ReadonlySet' ||
              aSymName === 'WeakSet' ||
              aSymName === 'Map' ||
              aSymName === 'ReadonlyMap' ||
              aSymName === 'WeakMap')
          ) &&
          !(isBuiltinSym && isUnparameterizedBuiltinInterface(arm, checker))
        ) {
          const props = (checker.getPropertiesOfType(arm) ?? []) as AnyNode[];
          if (props.length > 512 && !isBuiltinSym) return finish(true);
          for (const pSym of props.slice(0, 512)) {
            const pName = String(pSym.name);
            const symIsBuiltinProp = isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
            if (
              symIsBuiltinProp &&
              (BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
                BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
                pName.startsWith('__@hasInstance') ||
                ((pSym.flags ?? 0) & SymbolFlags.Method) !== 0)
            ) {
              continue;
            }
            const rawPt = checker.getTypeOfSymbol(pSym);
            const pt = resolveTp(rawPt, tpMap) ?? rawPt;
            if (!propSymIsReadonlyFast(pSym)) {
              if (!pt || !isPurelyPrimitiveOrNullishType(pt, checker, 0, tpMap))
                return finish(true);
            } else if (pt && (pt.flags & SHAPED_OR_DEFERRED) !== 0) {
              const sub = computeContainerCarriesMutableSlot(pt, depth + 1, inProgress, tpMap);
              if (sub.hitCycle) sawCycle = true;
              if (sub.carries) return finish(true);
            }
          }
        }
      } catch {
        return finish(true);
      }
    }
    return finish(false);
  };
  const containerCarriesMutableSlot = (given: AnyNode, tpMap?: TpSubstMap | null): boolean =>
    computeContainerCarriesMutableSlot(given, 0, new Set<number>(), tpMap).carries;
  const propTypeMayBeCallable = (given: AnyNode, depth = 0): boolean => {
    const t = effective(given, checker);
    if (!t || depth > 4) return true;
    if (
      t.flags &
      (TypeFlags.Any | TypeFlags.Unknown | DEFERRED_TYPE_PARAM_FLAGS | TypeFlags.NonPrimitive)
    ) {
      return true;
    }
    if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      return typesOf(t).some((u) => propTypeMayBeCallable(u, depth + 1));
    }
    if ((t.flags & TypeFlags.Object) === 0) return false;
    if (t.getSymbol?.()?.name === 'Function') return true;
    return typeHasCallOrConstruct(t, checker);
  };
  const inspectMutatorMember = (
    recvType: AnyNode,
    keyText: string,
  ): { mayBeCallable: boolean; isBuiltinMutator: boolean } => {
    const eff = effective(recvType, checker);
    if (!eff) return { mayBeCallable: true, isBuiltinMutator: true };
    if (
      eff.flags &
      (TypeFlags.Any | TypeFlags.Unknown | DEFERRED_TYPE_PARAM_FLAGS | TypeFlags.NonPrimitive)
    ) {
      return { mayBeCallable: true, isBuiltinMutator: true };
    }
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    let mayBeCallable = false;
    let isBuiltinMutator = false;
    for (const arm of arms) {
      if (
        arm.flags &
        (TypeFlags.Any | TypeFlags.Unknown | DEFERRED_TYPE_PARAM_FLAGS | TypeFlags.NonPrimitive)
      ) {
        return { mayBeCallable: true, isBuiltinMutator: true };
      }
      try {
        const pSym = checker.getPropertyOfType(arm, keyText);
        if (pSym) {
          const pt = checker.getTypeOfSymbol(pSym);
          if (!pt || propTypeMayBeCallable(pt)) {
            mayBeCallable = true;
            if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) {
              isBuiltinMutator = true;
            }
          }
        } else if (checker.getIndexInfosOfType) {
          for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
            const iv = idxInfo?.valueType ?? idxInfo?.type;
            if (!iv || propTypeMayBeCallable(iv)) {
              mayBeCallable = true;
              break;
            }
          }
        }
      } catch {
        return { mayBeCallable: true, isBuiltinMutator: true };
      }
    }
    return { mayBeCallable, isBuiltinMutator };
  };
  const ANNEX_B_PROTO_KEYS = new Set<string>([
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
    '__proto__',
  ]);
  const extractClosedOwnKeyFromProp = (
    pr: AnyNode,
    allowMethodAndAccessor = true,
    allowSetAccessor = false,
  ): string | undefined => {
    const k = pr?.kind as number | undefined;
    if (
      k !== SK.PropertyAssignment &&
      k !== SK.ShorthandPropertyAssignment &&
      (!allowMethodAndAccessor ||
        (k !== SK.MethodDeclaration &&
          k !== SK.GetAccessor &&
          (!allowSetAccessor || k !== SK.SetAccessor)))
    ) {
      return undefined;
    }
    const nm = pr.name;
    if (!nm) return undefined;
    let keyTxt: string | undefined;
    if (nm.kind === SK.Identifier || LITERAL_KEY.has(nm.kind)) {
      keyTxt = String(nm.text ?? '');
    } else {
      const directNum = staticNumericLiteralText(nm);
      if (directNum !== undefined) {
        keyTxt = directNum;
      } else if (nm.kind === SK.ComputedPropertyName && nm.expression) {
        const ke = unwrapNoCast(nm.expression);
        const compNum = staticNumericLiteralText(ke);
        if (ke && LITERAL_KEY.has(ke.kind)) {
          keyTxt = String(ke.text ?? '');
        } else if (compNum !== undefined) {
          keyTxt = compNum;
        }
      }
    }
    if (keyTxt === undefined || ANNEX_B_PROTO_KEYS.has(keyTxt)) return undefined;
    return keyTxt;
  };
  const isClosedKeyObjectLiteral = (exprNode: AnyNode, allowAccessors = false): boolean => {
    const u = unwrapNoCast(exprNode);
    if (!u || u.kind !== SK.ObjectLiteralExpression) return false;
    return ((u.properties ?? []) as AnyNode[]).every(
      (pr) =>
        (allowAccessors || pr.kind !== SK.GetAccessor) &&
        extractClosedOwnKeyFromProp(pr, true, allowAccessors) !== undefined,
    );
  };
  const isPlainDataObjectLiteral = (exprNode: AnyNode): boolean => {
    const u = unwrapNoCast(exprNode);
    if (!u || u.kind !== SK.ObjectLiteralExpression) return false;
    return ((u.properties ?? []) as AnyNode[]).every(
      (pr) => extractClosedOwnKeyFromProp(pr, false) !== undefined,
    );
  };
  const exprHasNoWidthDroppedProps = (
    exprNode: AnyNode | null,
    depth = 0,
    allowAccessors = false,
  ): boolean => {
    if (!exprNode || depth > 6) return false;
    const u = unwrapNoCast(exprNode);
    if (!u) return false;
    if (isClosedKeyObjectLiteral(u, allowAccessors)) return true;
    if (u.kind === SK.ArrowFunction || (u.kind === SK.FunctionExpression && !u.name)) return true;
    if (u.kind === SK.ConditionalExpression) {
      return (
        exprHasNoWidthDroppedProps(u.whenTrue, depth + 1, allowAccessors) &&
        exprHasNoWidthDroppedProps(u.whenFalse, depth + 1, allowAccessors)
      );
    }
    if (u.kind === SK.BinaryExpression) {
      const op = u.operatorToken?.kind as number | undefined;
      if (op === SK.BarBarToken || op === SK.QuestionQuestionToken) {
        return (
          exprHasNoWidthDroppedProps(u.left, depth + 1, allowAccessors) &&
          exprHasNoWidthDroppedProps(u.right, depth + 1, allowAccessors)
        );
      }
      if (op === SK.AmpersandAmpersandToken || op === SK.CommaToken) {
        return exprHasNoWidthDroppedProps(u.right, depth + 1, allowAccessors);
      }
    }
    return false;
  };
  const computeTypeCanForgeFromProtoOrHiddenFn = (
    given: AnyNode,
    depth = 0,
    inProgress = new Set<number>(),
    ignoredTpIds?: ReadonlySet<number>,
    tpMap?: TpSubstMap | null,
  ): { forge: boolean; hitCycle: boolean; hasFreeTp: boolean } => {
    const resolved = resolveTp(given, tpMap) ?? given;
    if (!resolved || depth > 16)
      return { forge: Boolean(resolved), hitCycle: false, hasFreeTp: false };
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const hasIgnored = Boolean(ignoredTpIds && ignoredTpIds.size > 0);
    if ((resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      if (ignoredTpIds?.has(resolved.id)) {
        const effConstraint = effective(resolved, checker);
        if (!effConstraint) return { forge: false, hitCycle: false, hasFreeTp: true };
        const sub = computeTypeCanForgeFromProtoOrHiddenFn(
          effConstraint,
          depth + 1,
          inProgress,
          ignoredTpIds,
          tpMap,
        );
        return { forge: sub.forge, hitCycle: sub.hitCycle, hasFreeTp: true };
      }
      const eff = effectiveWithTp(resolved, checker, tpMap);
      return {
        forge: !eff || !isPurelyPrimitiveOrNullishType(eff, checker, 0, tpMap),
        hitCycle: false,
        hasFreeTp: true,
      };
    }
    if (
      (resolved.flags &
        (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
          TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive)) !==
      0
    ) {
      return { forge: false, hitCycle: false, hasFreeTp: false };
    }
    if ((resolved.flags & TypeFlags.Union) !== 0) {
      let sawCycle = false;
      let unionFreeTp = false;
      for (const u of typesOf(resolved)) {
        const sub = computeTypeCanForgeFromProtoOrHiddenFn(
          u,
          depth + 1,
          inProgress,
          ignoredTpIds,
          tpMap,
        );
        if (sub.hitCycle) sawCycle = true;
        if (sub.hasFreeTp) unionFreeTp = true;
        if (sub.forge) return { forge: true, hitCycle: sawCycle, hasFreeTp: unionFreeTp };
      }
      return { forge: false, hitCycle: sawCycle, hasFreeTp: unionFreeTp };
    }
    const gId = typeof resolved.id === 'number' ? resolved.id : -1;
    if (gId >= 0) {
      if (!hasTpMap) {
        const cached = protoOrHiddenForgeCache.get(gId);
        if (cached !== undefined && (!hasIgnored || !cached.hasFreeTp)) {
          return { forge: cached.forge, hitCycle: false, hasFreeTp: cached.hasFreeTp };
        }
      }
      if (inProgress.has(gId)) return { forge: false, hitCycle: true, hasFreeTp: false };
      inProgress.add(gId);
    }
    let sawCycle = false;
    let hasFreeTp = false;
    const finish = (forge: boolean): { forge: boolean; hitCycle: boolean; hasFreeTp: boolean } => {
      if (gId >= 0) inProgress.delete(gId);
      const effFreeTp = hasFreeTp || (sawCycle && inProgress.size > 0);
      if (
        gId >= 0 &&
        !hasTpMap &&
        (!hasIgnored || !effFreeTp) &&
        (forge || !sawCycle || inProgress.size === 0)
      ) {
        protoOrHiddenForgeCache.set(gId, { forge, hasFreeTp: effFreeTp });
      }
      return { forge, hitCycle: sawCycle, hasFreeTp: effFreeTp };
    };
    try {
      if (classifyStdlibType(resolved, false, checker) !== null) return finish(true);
      if (checkCallableTypeUserPredicates(resolved, checker) !== null) return finish(true);
      if (
        exState.repoDeclaresCustomCallApplyBind &&
        typeMayReachCustomCallApplyBind(resolved, checker)
      )
        return finish(true);
      if (
        exState.repoHasExplicitThisCallable &&
        (collectExplicitThisSigsOnCallableType(resolved).length > 0 ||
          collectExplicitThisSigsOnObjectProps(resolved).length > 0)
      ) {
        return finish(true);
      }
      if ((resolved.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(resolved)) {
          const sub = computeTypeCanForgeFromProtoOrHiddenFn(
            part,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if ((resolved.flags & TypeFlags.Object) === 0) return finish(false);
      const aSym = resolved.getSymbol?.();
      const isBuiltinNonMapped = Boolean(
        aSym &&
          isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]) &&
          ((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      if (isBuiltinNonMapped && BUILTIN_FORGING_INTERFACES.has(String(aSym?.name ?? ''))) {
        return finish(true);
      }
      if (typeHasCallOrConstruct(resolved, checker)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(resolved, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) return finish(true);
          for (const sig of sigs) {
            const sigIgnored = mergeSigIgnoredTpIds(ignoredTpIds, sigLocalTpIds(sig, true));
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret) {
              const sub = computeTypeCanForgeFromProtoOrHiddenFn(
                ret,
                depth + 1,
                inProgress,
                sigIgnored,
                tpMap,
              );
              if (sub.hitCycle) sawCycle = true;
              if (sub.hasFreeTp) hasFreeTp = true;
              if (sub.forge) return finish(true);
            }
          }
        }
      }
      if (checker.getIndexInfosOfType && !isBuiltinNonMapped) {
        for (const info of (checker.getIndexInfosOfType(resolved) ?? []) as AnyNode[]) {
          const iv = info?.valueType ?? info?.type;
          if (!iv) return finish(true);
          const effIv = effectiveWithTp(iv, checker, tpMap);
          if (!effIv) return finish(true);
          if ((effIv.flags & TypeFlags.Any) !== 0) continue;
          if ((effIv.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0)
            return finish(true);
          if (typeHasCallOrConstruct(effIv, checker) || effIv.getSymbol?.()?.name === 'Function') {
            return finish(true);
          }
          const sub = computeTypeCanForgeFromProtoOrHiddenFn(
            iv,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      const isTuple = Boolean(resolved.isTupleType?.() || isTupleOrTupleRef(resolved));
      if (resolved.isTypeReference?.() || isTuple) {
        const tArgs = (checker.getTypeArguments?.(resolved) ?? []) as AnyNode[];
        if (tArgs.length > 64) return finish(true);
        for (const ta of tArgs) {
          const sub = computeTypeCanForgeFromProtoOrHiddenFn(
            ta,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if ((resolved.aliasTypeArguments?.length ?? 0) > 0) {
        const aArgs = (resolved.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (aArgs.length > 64) return finish(true);
        for (const aa of aArgs) {
          const sub = computeTypeCanForgeFromProtoOrHiddenFn(
            aa,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if (!isBuiltinNonMapped && resolved.isClassOrInterface?.() && checker.getBaseTypes) {
        for (const baseT of (checker.getBaseTypes(resolved) ?? []) as AnyNode[]) {
          if (!baseT || isPurelyPrimitiveOrNullishType(baseT, checker, 0, tpMap)) continue;
          const baseSym = baseT.getSymbol?.();
          const baseIsBuiltin = Boolean(
            baseSym &&
              isBuiltinLibOnly((baseSym.declarations ?? []) as AnyNode[]) &&
              ((baseSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
          );
          if (baseIsBuiltin && isUnparameterizedBuiltinInterface(baseT, checker)) continue;
          const subB = computeTypeCanForgeFromProtoOrHiddenFn(
            baseT,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (subB.hitCycle) sawCycle = true;
          if (subB.hasFreeTp) hasFreeTp = true;
          if (subB.forge) return finish(true);
        }
      }
      if (isBuiltinNonMapped && !isUnparameterizedBuiltinInterface(resolved, checker)) {
        return finish(false);
      }
      const isBuiltinUnparam =
        isBuiltinNonMapped && isUnparameterizedBuiltinInterface(resolved, checker);
      const props = (checker.getPropertiesOfType(resolved) ?? []) as AnyNode[];
      if (props.length > 512 && !isBuiltinUnparam) return finish(true);
      const repoProps: AnyNode[] = [];
      for (const pSym of props.slice(0, 512)) {
        const pName = String(pSym.name);
        const declsOfSym = (pSym.declarations ?? []) as AnyNode[];
        const symIsBuiltin = declsOfSym.length > 0 && isBuiltinLibOnly(declsOfSym);
        const isHazard = STDLIB_HAZARD_MEMBER_NAMES.has(pName);
        const isBridge = STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(pName);
        if (isHazard || isBridge) {
          if (isBuiltinUnparam) {
            if (isHazard && pName !== 'constructor' && builtinHazardPropMayForge(pSym, checker)) {
              return finish(true);
            }
          } else if (!(pName === 'constructor' && symIsBuiltin)) {
            return finish(true);
          }
        }
        if (!isBuiltinUnparam && !symIsBuiltin) {
          repoProps.push(pSym);
        }
      }
      if (repoProps.length > 256) return finish(true);
      if (repoProps.length > 0) {
        const rTypes = safeBatchSymbolTypes(checker, repoProps);
        for (const pt of rTypes) {
          if (!pt) continue;
          const sub = computeTypeCanForgeFromProtoOrHiddenFn(
            pt,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
    } catch {
      return finish(true);
    }
    return finish(false);
  };
  const typeCanForgeFromProtoOrHiddenFn = (
    given: AnyNode,
    ignoredTpIds?: ReadonlySet<number>,
    tpMap?: TpSubstMap | null,
  ): boolean =>
    computeTypeCanForgeFromProtoOrHiddenFn(given, 0, new Set<number>(), ignoredTpIds, tpMap).forge;
  const unwrapPromiseLike = (
    given: AnyNode,
    out: AnyNode[],
    depth = 0,
    tpMap?: TpSubstMap | null,
  ): void => {
    const eff = effectiveWithTp(given, checker, tpMap);
    if (!eff || depth > MAX_UNION_TRAVERSAL_DEPTH) return;
    const pushUnique = (t: AnyNode): void => {
      if (t && !out.some((x) => x.id === t.id)) out.push(t);
    };
    if (eff.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      for (const u of typesOf(eff)) {
        unwrapPromiseLike(u, out, depth + 1, tpMap);
      }
      return;
    }
    try {
      if (eff.isTypeReference?.()) {
        const sym = eff.getSymbol?.();
        const symName = String(sym?.name ?? '');
        if (
          sym &&
          isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[]) &&
          (symName === 'Promise' || symName === 'PromiseLike')
        ) {
          const tArgs = (checker.getTypeArguments?.(eff) ?? []) as AnyNode[];
          if (tArgs[0]) {
            unwrapPromiseLike(tArgs[0], out, depth + 1, tpMap);
            return;
          }
        }
      }
      if ((eff.flags & TypeFlags.Object) !== 0) {
        const thenSym = checker.getPropertyOfType(eff, 'then');
        const thenType = thenSym ? checker.getTypeOfSymbol(thenSym) : undefined;
        if (thenType) {
          let foundThenVal = false;
          for (const tSig of (checker.getSignaturesOfType(thenType, SignatureKind.Call) ??
            []) as AnyNode[]) {
            const onFulfilled = slotParamAtOrTail(
              tSig,
              getSigExpandedShape(tSig, checker),
              0,
              checker,
            );
            if (!onFulfilled) continue;
            const cbArms: AnyNode[] = [];
            stripNullishArms(onFulfilled, checker, cbArms, 0, tpMap);
            for (const cbArm of cbArms) {
              for (const cbSig of (checker.getSignaturesOfType(cbArm, SignatureKind.Call) ??
                []) as AnyNode[]) {
                const valType = slotParamAtOrTail(
                  cbSig,
                  getSigExpandedShape(cbSig, checker),
                  0,
                  checker,
                );
                if (valType) {
                  foundThenVal = true;
                  unwrapPromiseLike(valType, out, depth + 1, tpMap);
                }
              }
            }
          }
          if (foundThenVal) return;
        }
      }
    } catch {
      // Keep eff fallback.
    }
    pushUnique(eff);
  };
  const collectIterableElementTypes = (
    iterType: AnyNode,
    out: AnyNode[],
    allowAsync = false,
    depth = 0,
  ): void => {
    const eff = effective(iterType, checker);
    if (!eff || depth > MAX_UNION_TRAVERSAL_DEPTH) return;
    const pushElemUnique = (et: AnyNode): void => {
      if (et && !out.some((x) => x.id === et.id)) out.push(et);
    };
    const pushYielded = (et: AnyNode, unwrapAsyncElem: boolean): void => {
      if (!et) return;
      if (unwrapAsyncElem) unwrapPromiseLike(et, out);
      else pushElemUnique(et);
    };
    if (eff.flags & TypeFlags.Any) {
      pushElemUnique(eff);
      return;
    }
    if (eff.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
      for (const u of typesOf(eff)) {
        collectIterableElementTypes(u, out, allowAsync, depth + 1);
      }
      return;
    }
    try {
      if (isTupleOrTupleRef(eff)) {
        for (const ta of (checker.getTypeArguments?.(eff) ?? []) as AnyNode[]) {
          pushYielded(ta, allowAsync);
        }
        return;
      }
      const eSym = eff.getSymbol?.();
      const eSymName = String(eSym?.name ?? '');
      if (
        eff.isTypeReference?.() &&
        eSym &&
        isBuiltinLibOnly((eSym.declarations ?? []) as AnyNode[]) &&
        (eSymName === 'Array' ||
          eSymName === 'ReadonlyArray' ||
          eSymName === 'ConcatArray' ||
          eSymName === 'Set' ||
          eSymName === 'ReadonlySet' ||
          eSymName === 'Iterable' ||
          eSymName === 'IterableIterator' ||
          eSymName === 'Iterator' ||
          eSymName === 'Generator' ||
          eSymName === 'IteratorObject' ||
          eSymName === 'ArrayIterator' ||
          eSymName === 'SetIterator' ||
          eSymName === 'MapIterator' ||
          eSymName === 'StringIterator' ||
          eSymName === 'RegExpStringIterator' ||
          (allowAsync &&
            (eSymName === 'AsyncIterable' ||
              eSymName === 'AsyncIterableIterator' ||
              eSymName === 'AsyncIterator' ||
              eSymName === 'AsyncGenerator' ||
              eSymName === 'AsyncIteratorObject')))
      ) {
        const tArgs = (checker.getTypeArguments?.(eff) ?? []) as AnyNode[];
        if (tArgs[0]) {
          const isSyncContainer = !eSymName.startsWith('Async');
          pushYielded(tArgs[0], allowAsync && isSyncContainer);
        }
        return;
      }
      const iterProps = ((checker.getPropertiesOfType(eff) ?? []) as AnyNode[]).filter((p) => {
        const pn = String(p.name);
        return pn.startsWith('__@iterator') || (allowAsync && pn.startsWith('__@asyncIterator'));
      });
      for (const iterSym of iterProps) {
        const isAsyncProp = String(iterSym.name).startsWith('__@asyncIterator');
        const iterFnType = checker.getTypeOfSymbol(iterSym);
        for (const sig of (checker.getSignaturesOfType(iterFnType, SignatureKind.Call) ??
          []) as AnyNode[]) {
          const itObj = checker.getReturnTypeOfSignature(sig);
          if (!itObj) continue;
          const itArms: AnyNode[] = [];
          stripNullishArms(itObj, checker, itArms);
          for (const itArm of itArms) {
            const nextSym = checker.getPropertyOfType(itArm, 'next');
            const nextType = nextSym ? checker.getTypeOfSymbol(nextSym) : undefined;
            if (!nextType) continue;
            for (const nSig of (checker.getSignaturesOfType(nextType, SignatureKind.Call) ??
              []) as AnyNode[]) {
              const rawResType = checker.getReturnTypeOfSignature(nSig);
              if (!rawResType) continue;
              const unwrappedResList: AnyNode[] = [];
              if (isAsyncProp || allowAsync) unwrapPromiseLike(rawResType, unwrappedResList);
              else unwrappedResList.push(rawResType);
              for (const uRes of unwrappedResList) {
                const resArms: AnyNode[] = [];
                stripNullishArms(uRes, checker, resArms);
                for (const resArm of resArms) {
                  const doneSym = checker.getPropertyOfType(resArm, 'done');
                  if (doneSym && (doneSym.flags & SymbolFlags.Optional) === 0) {
                    const doneType = checker.getTypeOfSymbol(doneSym);
                    if (
                      doneType &&
                      (doneType.flags & TypeFlags.BooleanLiteral) !== 0 &&
                      (doneType.flags & TypeFlags.Boolean) === 0 &&
                      checker.typeToString?.(doneType) === 'true'
                    ) {
                      continue;
                    }
                  }
                  const valSym = checker.getPropertyOfType(resArm, 'value');
                  const valType = valSym ? checker.getTypeOfSymbol(valSym) : undefined;
                  if (valType) {
                    pushYielded(valType, allowAsync && !isAsyncProp);
                  }
                }
              }
            }
          }
        }
      }
    } catch {
      // Ignore optional iterator inspection failure.
    }
  };
  const computeTypeCarriesForgeAnyVariance = (
    given: AnyNode,
    depth = 0,
    inProgress = new Set<number>(),
    ignoredTpIds?: ReadonlySet<number>,
    tpMap?: TpSubstMap | null,
  ): { forge: boolean; hitCycle: boolean; hasFreeTp: boolean } => {
    const resolved = resolveTp(given, tpMap) ?? given;
    if (!resolved || depth > 32)
      return { forge: Boolean(resolved), hitCycle: false, hasFreeTp: false };
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const hasIgnored = Boolean(ignoredTpIds && ignoredTpIds.size > 0);
    if ((resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      if (ignoredTpIds?.has(resolved.id)) {
        const effConstraint = effective(resolved, checker);
        if (!effConstraint) return { forge: false, hitCycle: false, hasFreeTp: true };
        const sub = computeTypeCarriesForgeAnyVariance(
          effConstraint,
          depth + 1,
          inProgress,
          ignoredTpIds,
          tpMap,
        );
        return { forge: sub.forge, hitCycle: sub.hitCycle, hasFreeTp: true };
      }
      const eff = effectiveWithTp(resolved, checker, tpMap);
      return {
        forge: !eff || !isPurelyPrimitiveOrNullishType(eff, checker, 0, tpMap),
        hitCycle: false,
        hasFreeTp: true,
      };
    }
    if (
      (resolved.flags &
        (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
          TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive)) !==
      0
    ) {
      return { forge: false, hitCycle: false, hasFreeTp: false };
    }
    if ((resolved.flags & TypeFlags.Union) !== 0) {
      let sawCycle = false;
      let unionHasFreeTp = false;
      for (const u of typesOf(resolved)) {
        const sub = computeTypeCarriesForgeAnyVariance(
          u,
          depth + 1,
          inProgress,
          ignoredTpIds,
          tpMap,
        );
        if (sub.hitCycle) sawCycle = true;
        if (sub.hasFreeTp) unionHasFreeTp = true;
        if (sub.forge) return { forge: true, hitCycle: sawCycle, hasFreeTp: unionHasFreeTp };
      }
      return { forge: false, hitCycle: sawCycle, hasFreeTp: unionHasFreeTp };
    }
    const gId = typeof resolved.id === 'number' ? resolved.id : -1;
    const avIgnKey =
      gId >= 0 && !hasTpMap && hasIgnored ? `${gId}:${depth}:${formatIgnSet(ignoredTpIds)}` : '';
    if (gId >= 0) {
      if (!hasTpMap) {
        const cached = anyVarianceForgeCache.get(gId);
        if (cached !== undefined && (!hasIgnored || !cached.hasFreeTp)) {
          return { forge: cached.forge, hitCycle: false, hasFreeTp: cached.hasFreeTp };
        }
        if (avIgnKey) {
          const cachedIgn = anyVarianceForgeIgnCache.get(avIgnKey);
          if (cachedIgn !== undefined) {
            return { forge: cachedIgn.forge, hitCycle: false, hasFreeTp: cachedIgn.hasFreeTp };
          }
        }
      }
      if (inProgress.has(gId)) return { forge: false, hitCycle: true, hasFreeTp: false };
      inProgress.add(gId);
    }
    let sawCycle = false;
    let hasFreeTp = false;
    const finish = (forge: boolean): { forge: boolean; hitCycle: boolean; hasFreeTp: boolean } => {
      const effFreeTp = hasFreeTp || (sawCycle && inProgress.size > 1);
      if (gId >= 0) {
        inProgress.delete(gId);
        if (!hasTpMap && (forge || !sawCycle || inProgress.size === 0)) {
          if (!hasIgnored || !effFreeTp) {
            anyVarianceForgeCache.set(gId, { forge, hasFreeTp: effFreeTp });
          } else if (avIgnKey && anyVarianceForgeIgnCache.size < 64_000) {
            anyVarianceForgeIgnCache.set(avIgnKey, { forge, hasFreeTp: effFreeTp });
          }
        }
      }
      return { forge, hitCycle: sawCycle, hasFreeTp: effFreeTp };
    };
    try {
      const protoSub = computeTypeCanForgeFromProtoOrHiddenFn(
        resolved,
        0,
        new Set<number>(),
        ignoredTpIds,
        tpMap,
      );
      if (protoSub.hasFreeTp) hasFreeTp = true;
      if (protoSub.forge) return finish(true);
      if ((resolved.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(resolved)) {
          const sub = computeTypeCarriesForgeAnyVariance(
            part,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if ((resolved.flags & TypeFlags.Object) === 0) return finish(false);
      const aSym = resolved.getSymbol?.();
      const isBuiltinNonMapped = Boolean(
        aSym &&
          isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]) &&
          ((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      if (typeHasCallOrConstruct(resolved, checker)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(resolved, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) return finish(true);
          for (const sig of sigs) {
            const sigIgnored = mergeSigIgnoredTpIds(ignoredTpIds, sigLocalTpIds(sig, true));
            const thisSym = sig.getThisParameter?.() ?? sig.thisParameter;
            if (thisSym) {
              const thisT = checker.getTypeOfSymbol(thisSym);
              if (thisT) {
                const subT = computeTypeCarriesForgeAnyVariance(
                  thisT,
                  depth + 1,
                  inProgress,
                  sigIgnored,
                  tpMap,
                );
                if (subT.hitCycle) sawCycle = true;
                if (subT.hasFreeTp) hasFreeTp = true;
                if (subT.forge) return finish(true);
              }
            }
            const expSigParams = getExpandedSignatureParamTypes(sig, checker);
            if (expSigParams.overflow) return finish(true);
            for (const pt of expSigParams.types) {
              const subP = computeTypeCarriesForgeAnyVariance(
                pt,
                depth + 1,
                inProgress,
                sigIgnored,
                tpMap,
              );
              if (subP.hitCycle) sawCycle = true;
              if (subP.hasFreeTp) hasFreeTp = true;
              if (subP.forge) return finish(true);
            }
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret) {
              const subR = computeTypeCarriesForgeAnyVariance(
                ret,
                depth + 1,
                inProgress,
                sigIgnored,
                tpMap,
              );
              if (subR.hitCycle) sawCycle = true;
              if (subR.hasFreeTp) hasFreeTp = true;
              if (subR.forge) return finish(true);
            }
          }
        }
      }
      const isTuple = Boolean(resolved.isTupleType?.() || isTupleOrTupleRef(resolved));
      if (resolved.isTypeReference?.() || isTuple) {
        const tArgs = (checker.getTypeArguments?.(resolved) ?? []) as AnyNode[];
        if (tArgs.length > 64) return finish(true);
        for (const ta of tArgs) {
          const sub = computeTypeCarriesForgeAnyVariance(
            ta,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if ((resolved.aliasTypeArguments?.length ?? 0) > 0) {
        const aArgs = (resolved.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (aArgs.length > 64) return finish(true);
        for (const aa of aArgs) {
          const sub = computeTypeCarriesForgeAnyVariance(
            aa,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if (!isBuiltinNonMapped && checker.getIndexInfosOfType) {
        for (const info of (checker.getIndexInfosOfType(resolved) ?? []) as AnyNode[]) {
          const iv = info?.valueType ?? info?.type;
          if (!iv) return finish(true);
          const sub = computeTypeCarriesForgeAnyVariance(
            iv,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
      if (!isBuiltinNonMapped && resolved.isClassOrInterface?.() && checker.getBaseTypes) {
        for (const baseT of (checker.getBaseTypes(resolved) ?? []) as AnyNode[]) {
          if (!baseT || isPurelyPrimitiveOrNullishType(baseT, checker, 0, tpMap)) continue;
          const baseSym = baseT.getSymbol?.();
          const baseIsBuiltin = Boolean(
            baseSym &&
              isBuiltinLibOnly((baseSym.declarations ?? []) as AnyNode[]) &&
              ((baseSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
          );
          if (baseIsBuiltin && isUnparameterizedBuiltinInterface(baseT, checker)) continue;
          const subB = computeTypeCarriesForgeAnyVariance(
            baseT,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (subB.hitCycle) sawCycle = true;
          if (subB.hasFreeTp) hasFreeTp = true;
          if (subB.forge) return finish(true);
        }
      }
      if (!isBuiltinNonMapped && getPropSymbolOfType(resolved, 'then', checker)) {
        const uVals: AnyNode[] = [];
        unwrapPromiseLike(resolved, uVals, 0, tpMap);
        for (const uv of uVals) {
          if (
            uv === resolved ||
            uv.id === resolved.id ||
            isPurelyPrimitiveOrNullishType(uv, checker, 0, tpMap)
          )
            continue;
          const subU = computeTypeCarriesForgeAnyVariance(
            uv,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (subU.hitCycle) sawCycle = true;
          if (subU.hasFreeTp) hasFreeTp = true;
          if (subU.forge) return finish(true);
        }
      }
      const builtinVarGroup =
        isBuiltinNonMapped && aSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(aSym.name))
          ? builtinContainerGroup(String(aSym.name))
          : null;
      const isParamBuiltinIface =
        isBuiltinNonMapped && !isUnparameterizedBuiltinInterface(resolved, checker);
      if (
        (isParamBuiltinIface && builtinVarGroup !== null) ||
        isPureBuiltinTuple(resolved, aSym, isBuiltinNonMapped)
      ) {
        return finish(false);
      }
      const isBuiltinUnparam =
        isBuiltinNonMapped && isUnparameterizedBuiltinInterface(resolved, checker);
      const allowInheritedBuiltinProps = isParamBuiltinIface || !isBuiltinNonMapped;
      const props = (checker.getPropertiesOfType(resolved) ?? []) as AnyNode[];
      if (props.length > 2048 && !isBuiltinUnparam) return finish(true);
      const repoProps: AnyNode[] = [];
      for (const pSym of props.slice(0, 2048)) {
        const pName = String(pSym.name);
        const declsOfSym = (pSym.declarations ?? []) as AnyNode[];
        const symIsBuiltin = declsOfSym.length > 0 && isBuiltinLibOnly(declsOfSym);
        if (ANNEX_B_PROTO_KEYS.has(pName)) return finish(true);
        if (symIsBuiltin) {
          if (
            !allowInheritedBuiltinProps ||
            isBuiltinUnparam ||
            BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
            BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
            pName.startsWith('__@hasInstance')
          ) {
            continue;
          }
        }
        if (!isBuiltinUnparam) {
          repoProps.push(pSym);
        }
      }
      if (repoProps.length > 512 && !isBuiltinNonMapped) return finish(true);
      if (repoProps.length > 0) {
        const rTypes = safeBatchSymbolTypes(checker, repoProps);
        for (let ri = 0; ri < repoProps.length; ri++) {
          const pt = rTypes[ri];
          if (!pt || isPurelyPrimitiveOrNullishType(pt, checker, 0, tpMap)) continue;
          const sub = computeTypeCarriesForgeAnyVariance(
            pt,
            depth + 1,
            inProgress,
            ignoredTpIds,
            tpMap,
          );
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.forge) return finish(true);
        }
      }
    } catch {
      return finish(true);
    }
    return finish(false);
  };
  const typeCarriesForgeAnyVariance = (
    given: AnyNode,
    ignoredTpIds?: ReadonlySet<number>,
    tpMap?: TpSubstMap | null,
  ): boolean =>
    computeTypeCarriesForgeAnyVariance(given, 0, new Set<number>(), ignoredTpIds, tpMap).forge;
  const computeDroppedPropCarriesForgedOrBridge = (
    given: AnyNode,
    depth = 0,
    inProgress = new Set<number>(),
  ): { carries: boolean; hitCycle: boolean } => {
    if (!given || depth > 32) return { carries: Boolean(given), hitCycle: false };
    const eff = effective(given, checker);
    if (
      !eff ||
      (eff.flags &
        (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
          TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive)) !==
        0
    ) {
      return { carries: false, hitCycle: false };
    }
    if ((eff.flags & TypeFlags.Union) !== 0) {
      let sawCycle = false;
      for (const u of typesOf(eff)) {
        const sub = computeDroppedPropCarriesForgedOrBridge(u, depth + 1, inProgress);
        if (sub.hitCycle) sawCycle = true;
        if (sub.carries) return { carries: true, hitCycle: sawCycle };
      }
      return { carries: false, hitCycle: sawCycle };
    }
    const eId = typeof eff.id === 'number' ? eff.id : -1;
    if (eId >= 0) {
      const cached = droppedCapCache.get(eId);
      if (cached !== undefined) return { carries: cached, hitCycle: false };
      if (inProgress.has(eId)) return { carries: false, hitCycle: true };
      inProgress.add(eId);
    }
    let sawCycle = false;
    const finish = (carries: boolean): { carries: boolean; hitCycle: boolean } => {
      if (eId >= 0) {
        inProgress.delete(eId);
        if (carries || !sawCycle || inProgress.size === 0) droppedCapCache.set(eId, carries);
      }
      return { carries, hitCycle: sawCycle };
    };
    try {
      if (typeCarriesForgeAnyVariance(eff)) return finish(true);
      const b = getSrcBridgeInfo(eff, checker);
      if (b && (b.directRootProps.size > 0 || b.hasRepoPred || Boolean(b.predHazard))) {
        return finish(true);
      }
      if ((eff.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(eff)) {
          const sub = computeDroppedPropCarriesForgedOrBridge(part, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
      }
      if ((eff.flags & TypeFlags.Object) === 0) return finish(false);
      if (typeHasCallOrConstruct(eff, checker)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(eff, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) return finish(true);
          for (const sig of sigs) {
            const thisSym = sig.getThisParameter?.();
            if (thisSym) {
              const thisT = checker.getTypeOfSymbol(thisSym);
              if (thisT) {
                const subT = computeDroppedPropCarriesForgedOrBridge(thisT, depth + 1, inProgress);
                if (subT.hitCycle) sawCycle = true;
                if (subT.carries) return finish(true);
              }
            }
            const expSigParams = getExpandedSignatureParamTypes(sig, checker);
            if (expSigParams.overflow) return finish(true);
            for (const pt of expSigParams.types) {
              const subP = computeDroppedPropCarriesForgedOrBridge(pt, depth + 1, inProgress);
              if (subP.hitCycle) sawCycle = true;
              if (subP.carries) return finish(true);
            }
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret) {
              const sub = computeDroppedPropCarriesForgedOrBridge(ret, depth + 1, inProgress);
              if (sub.hitCycle) sawCycle = true;
              if (sub.carries) return finish(true);
            }
          }
        }
      }
      if (
        b &&
        (b.nestedBridgeProps.size > 0 ||
          b.bridgeTypeArgs.length > 0 ||
          b.bridgeIndexTypes.length > 0 ||
          (b.setterWriteProps && b.setterWriteProps.size > 0))
      ) {
        for (const pt of b.nestedBridgeProps.values()) {
          const sub = computeDroppedPropCarriesForgedOrBridge(pt, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
        for (const bta of b.bridgeTypeArgs) {
          const sub = computeDroppedPropCarriesForgedOrBridge(bta.argType, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
        for (const bit of b.bridgeIndexTypes) {
          const sub = computeDroppedPropCarriesForgedOrBridge(bit.valueType, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
        if (b.setterWriteProps) {
          for (const swList of b.setterWriteProps.values()) {
            for (const sWe of swList) {
              const wPt = resolveTp(sWe.writeType, sWe.tpMap) ?? sWe.writeType;
              const unm = collectUnmappedFreeTps(wPt, sWe.tpMap, checker);
              if (unm.overflow || unm.ids.size > 0) return finish(true);
              const sub = computeDroppedPropCarriesForgedOrBridge(wPt, depth + 1, inProgress);
              if (sub.hitCycle) sawCycle = true;
              if (sub.carries) return finish(true);
            }
          }
        }
      }
      const lateOv = { overflow: false };
      for (const lm of collectLateBoundComputedMembers(
        eff,
        null,
        true,
        checker,
        undefined,
        undefined,
        lateOv,
      )) {
        const lTp = lm.tpMap;
        for (const rawWt of lm.writeTypes) {
          const wPt = resolveTp(rawWt, lTp) ?? rawWt;
          const unm = collectUnmappedFreeTps(wPt, lTp, checker);
          if (unm.overflow || unm.ids.size > 0) return finish(true);
          const sub = computeDroppedPropCarriesForgedOrBridge(wPt, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
        if (!lm.isMethod && lm.readType) {
          const rPt = resolveTp(lm.readType, lTp) ?? lm.readType;
          const sub = computeDroppedPropCarriesForgedOrBridge(rPt, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.carries) return finish(true);
        }
      }
      if (lateOv.overflow) return finish(true);
    } catch {
      return finish(true);
    }
    return finish(false);
  };
  resolver.droppedPropCarriesForgedOrBridgeHook = (sValType) =>
    computeDroppedPropCarriesForgedOrBridge(sValType, 0, new Set<number>()).carries;
  const computeDstReexposureCand = (
    given: AnyNode,
    depth = 0,
    inProgress = new Set<number>(),
    ignoredTpIds?: ReadonlySet<number>,
    tpMap?: TpSubstMap | null,
  ): {
    hasDirectForged: boolean;
    hasAnyReexpose: boolean;
    hitCycle: boolean;
    hasFreeTp: boolean;
  } => {
    const resolved = resolveTp(given, tpMap) ?? given;
    if (!resolved || depth > MAX_UNION_TRAVERSAL_DEPTH) {
      const v = Boolean(resolved);
      return { hasDirectForged: v, hasAnyReexpose: v, hitCycle: false, hasFreeTp: false };
    }
    const hasTpMap = Boolean(tpMap && tpMap.size > 0);
    const hasIgnored = Boolean(ignoredTpIds && ignoredTpIds.size > 0);
    if ((resolved.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      if (ignoredTpIds?.has(resolved.id)) {
        const effConstraint = effective(resolved, checker);
        if (!effConstraint)
          return {
            hasDirectForged: false,
            hasAnyReexpose: false,
            hitCycle: false,
            hasFreeTp: true,
          };
        const sub = computeDstReexposureCand(
          effConstraint,
          depth + 1,
          inProgress,
          ignoredTpIds,
          tpMap,
        );
        return { ...sub, hasFreeTp: true };
      }
      const eff = effectiveWithTp(resolved, checker, tpMap);
      const nonPrim = !eff || !isPurelyPrimitiveOrNullishType(eff, checker, 0, tpMap);
      return {
        hasDirectForged: nonPrim,
        hasAnyReexpose: nonPrim,
        hitCycle: false,
        hasFreeTp: true,
      };
    }
    if (
      (resolved.flags &
        (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
          TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive)) !==
      0
    ) {
      return { hasDirectForged: false, hasAnyReexpose: false, hitCycle: false, hasFreeTp: false };
    }
    if ((resolved.flags & TypeFlags.Union) !== 0) {
      let hasDirectForged = false;
      let hasAnyReexpose = false;
      let sawCycle = false;
      let unionFreeTp = false;
      for (const u of typesOf(resolved)) {
        const sub = computeDstReexposureCand(u, depth + 1, inProgress, ignoredTpIds, tpMap);
        if (sub.hitCycle) sawCycle = true;
        if (sub.hasFreeTp) unionFreeTp = true;
        if (sub.hasDirectForged) hasDirectForged = true;
        if (sub.hasAnyReexpose) hasAnyReexpose = true;
        if (hasDirectForged && hasAnyReexpose) break;
      }
      return { hasDirectForged, hasAnyReexpose, hitCycle: sawCycle, hasFreeTp: unionFreeTp };
    }
    const gId = typeof resolved.id === 'number' ? resolved.id : -1;
    const candIgnKey =
      gId >= 0 && !hasTpMap && hasIgnored ? `${gId}:${depth}:${formatIgnSet(ignoredTpIds)}` : '';
    if (gId >= 0) {
      if (!hasTpMap) {
        const cached = dstReexposureCandCache.get(gId);
        if (cached !== undefined && (!hasIgnored || !cached.hasFreeTp)) {
          return {
            hasDirectForged: cached.hasDirectForged,
            hasAnyReexpose: cached.hasAnyReexpose,
            hitCycle: false,
            hasFreeTp: cached.hasFreeTp,
          };
        }
        if (candIgnKey) {
          const cachedIgn = dstReexposureCandIgnCache.get(candIgnKey);
          if (cachedIgn !== undefined) {
            return {
              hasDirectForged: cachedIgn.hasDirectForged,
              hasAnyReexpose: cachedIgn.hasAnyReexpose,
              hitCycle: false,
              hasFreeTp: cachedIgn.hasFreeTp,
            };
          }
        }
      }
      if (inProgress.has(gId))
        return { hasDirectForged: false, hasAnyReexpose: false, hitCycle: true, hasFreeTp: false };
      inProgress.add(gId);
    }
    let hasDirectForged = false;
    let hasAnyReexpose = false;
    let sawCycle = false;
    let hasFreeTp = false;
    const finish = () => {
      const effFreeTp = hasFreeTp || (sawCycle && inProgress.size > 1);
      if (gId >= 0) {
        inProgress.delete(gId);
        if (
          !hasTpMap &&
          ((hasDirectForged && hasAnyReexpose) || !sawCycle || inProgress.size === 0)
        ) {
          if (!hasIgnored || !effFreeTp) {
            dstReexposureCandCache.set(gId, {
              hasDirectForged,
              hasAnyReexpose,
              hasFreeTp: effFreeTp,
            });
          } else if (candIgnKey && dstReexposureCandIgnCache.size < 64_000) {
            dstReexposureCandIgnCache.set(candIgnKey, {
              hasDirectForged,
              hasAnyReexpose,
              hasFreeTp: effFreeTp,
            });
          }
        }
      }
      return { hasDirectForged, hasAnyReexpose, hitCycle: sawCycle, hasFreeTp: effFreeTp };
    };
    const checkAnyVar = (
      t: AnyNode,
      ign: ReadonlySet<number> | undefined,
      tm: TpSubstMap | null | undefined,
    ): boolean => {
      const r = computeTypeCarriesForgeAnyVariance(t, 0, new Set<number>(), ign, tm);
      if (r.hasFreeTp) hasFreeTp = true;
      return r.forge;
    };
    try {
      if ((resolved.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(resolved)) {
          const sub = computeDstReexposureCand(part, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.hasDirectForged) hasDirectForged = true;
          if (sub.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      if ((resolved.flags & TypeFlags.Object) === 0) return finish();
      const aSym = resolved.getSymbol?.();
      const isBuiltinNonMapped = Boolean(
        aSym &&
          isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]) &&
          ((aSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      const isBuiltinCallable = Boolean(
        isBuiltinNonMapped &&
          aSym &&
          ((aSym.flags ?? 0) &
            (SymbolFlags.Function | SymbolFlags.Method | SymbolFlags.Signature)) !==
            0 &&
          ((aSym.flags ?? 0) & (SymbolFlags.Interface | SymbolFlags.Class)) === 0,
      );
      const isTuple = Boolean(resolved.isTupleType?.() || isTupleOrTupleRef(resolved));
      if (isFunctionObjectType(resolved)) {
        hasDirectForged = true;
        hasAnyReexpose = true;
      } else if (
        (!isBuiltinNonMapped || isBuiltinCallable) &&
        typeHasCallOrConstruct(resolved, checker)
      ) {
        hasAnyReexpose = true;
        if (checkAnyVar(resolved, ignoredTpIds, tpMap)) hasDirectForged = true;
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(resolved, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) {
            hasDirectForged = true;
            return finish();
          }
          for (const sig of sigs) {
            const sigIgnored = mergeSigIgnoredTpIds(ignoredTpIds, sigLocalTpIds(sig, true));
            const rawRet = checker.getReturnTypeOfSignature(sig);
            const ret = resolveTp(rawRet, tpMap);
            if (ret && !isPurelyPrimitiveOrNullishType(ret, checker, 0, tpMap)) {
              if (checkAnyVar(ret, sigIgnored, tpMap)) hasDirectForged = true;
              if (canBeFunction(ret, 0, tpMap) || containerCarriesMutableSlot(ret, tpMap))
                hasAnyReexpose = true;
              const subR = computeDstReexposureCand(ret, depth + 1, inProgress, sigIgnored, tpMap);
              if (subR.hitCycle) sawCycle = true;
              if (subR.hasFreeTp) hasFreeTp = true;
              if (subR.hasDirectForged) hasDirectForged = true;
              if (subR.hasAnyReexpose) hasAnyReexpose = true;
            }
          }
        }
      }
      if (!isBuiltinNonMapped && checker.getIndexInfosOfType) {
        for (const info of (checker.getIndexInfosOfType(resolved) ?? []) as AnyNode[]) {
          const rawIv = info?.valueType ?? info?.type;
          const iv = resolveTp(rawIv, tpMap) ?? rawIv;
          if (!iv || isPurelyPrimitiveOrNullishType(iv, checker, 0, tpMap)) continue;
          if (checkAnyVar(iv, ignoredTpIds, tpMap)) hasDirectForged = true;
          if (canBeFunction(iv, 0, tpMap) || containerCarriesMutableSlot(iv, tpMap))
            hasAnyReexpose = true;
          const sub = computeDstReexposureCand(iv, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.hasDirectForged) hasDirectForged = true;
          if (sub.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      const builtinParamGroup =
        isBuiltinNonMapped && aSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(aSym.name))
          ? builtinContainerGroup(String(aSym.name))
          : null;
      if (resolved.isTypeReference?.() || isTuple) {
        const pGroup = isTuple ? 'tuple' : builtinParamGroup;
        const tArgs = (checker.getTypeArguments?.(resolved) ?? []) as AnyNode[];
        if (tArgs.length > 64) {
          hasDirectForged = true;
          hasAnyReexpose = true;
          return finish();
        }
        for (let ai = 0; ai < tArgs.length; ai++) {
          const ta = resolveTp(tArgs[ai]!, tpMap) ?? tArgs[ai]!;
          if (
            (pGroup === 'iter' || pGroup === 'aiter') &&
            ai === 2 &&
            ta &&
            (ta.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
            !isPurelyPrimitiveOrNullishType(ta, checker, 0, tpMap)
          ) {
            hasDirectForged = true;
            hasAnyReexpose = true;
          }
          if (ta && !isPurelyPrimitiveOrNullishType(ta, checker, 0, tpMap)) {
            if (checkAnyVar(ta, ignoredTpIds, tpMap)) hasDirectForged = true;
            if (canBeFunction(ta, 0, tpMap) || containerCarriesMutableSlot(ta, tpMap))
              hasAnyReexpose = true;
          }
          const sub = computeDstReexposureCand(ta, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.hasDirectForged) hasDirectForged = true;
          if (sub.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      if ((resolved.aliasTypeArguments?.length ?? 0) > 0) {
        const aArgs = (resolved.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (aArgs.length > 64) {
          hasDirectForged = true;
          hasAnyReexpose = true;
          return finish();
        }
        for (const rawAa of aArgs) {
          const aa = resolveTp(rawAa, tpMap) ?? rawAa;
          if (aa && !isPurelyPrimitiveOrNullishType(aa, checker, 0, tpMap)) {
            if (checkAnyVar(aa, ignoredTpIds, tpMap)) hasDirectForged = true;
            if (canBeFunction(aa, 0, tpMap) || containerCarriesMutableSlot(aa, tpMap))
              hasAnyReexpose = true;
          }
          const sub = computeDstReexposureCand(aa, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (sub.hitCycle) sawCycle = true;
          if (sub.hasFreeTp) hasFreeTp = true;
          if (sub.hasDirectForged) hasDirectForged = true;
          if (sub.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      if (!isBuiltinNonMapped && resolved.isClassOrInterface?.() && checker.getBaseTypes) {
        for (const baseT of (checker.getBaseTypes(resolved) ?? []) as AnyNode[]) {
          if (!baseT || isPurelyPrimitiveOrNullishType(baseT, checker, 0, tpMap)) continue;
          const subB = computeDstReexposureCand(baseT, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (subB.hitCycle) sawCycle = true;
          if (subB.hasFreeTp) hasFreeTp = true;
          if (subB.hasDirectForged) hasDirectForged = true;
          if (subB.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      if (!isBuiltinNonMapped && getPropSymbolOfType(resolved, 'then', checker)) {
        const unwrapped: AnyNode[] = [];
        unwrapPromiseLike(resolved, unwrapped, 0, tpMap);
        for (const uv of unwrapped) {
          if (
            !uv ||
            uv === resolved ||
            uv.id === resolved.id ||
            isPurelyPrimitiveOrNullishType(uv, checker, 0, tpMap)
          ) {
            continue;
          }
          if (checkAnyVar(uv, ignoredTpIds, tpMap)) hasDirectForged = true;
          if (canBeFunction(uv, 0, tpMap) || containerCarriesMutableSlot(uv, tpMap))
            hasAnyReexpose = true;
          const subU = computeDstReexposureCand(uv, depth + 1, inProgress, ignoredTpIds, tpMap);
          if (subU.hitCycle) sawCycle = true;
          if (subU.hasFreeTp) hasFreeTp = true;
          if (subU.hasDirectForged) hasDirectForged = true;
          if (subU.hasAnyReexpose) hasAnyReexpose = true;
        }
      }
      const isParamBuiltinIface =
        isBuiltinNonMapped && !isUnparameterizedBuiltinInterface(resolved, checker);
      if (
        (isParamBuiltinIface && builtinParamGroup !== null) ||
        isPureBuiltinTuple(resolved, aSym, isBuiltinNonMapped)
      ) {
        return finish();
      }
      const allowInheritedBuiltinProps = isParamBuiltinIface || !isBuiltinNonMapped;
      const props = (checker.getPropertiesOfType(resolved) ?? []) as AnyNode[];
      if (props.length > 2048 && !isBuiltinNonMapped) {
        hasDirectForged = true;
        hasAnyReexpose = true;
        return finish();
      }
      const candSyms: AnyNode[] = [];
      for (const pSym of props.slice(0, 2048)) {
        const pName = String(pSym.name);
        const symIsBuiltin = isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
        if (symIsBuiltin && !ANNEX_B_PROTO_KEYS.has(pName)) {
          if (
            !allowInheritedBuiltinProps ||
            BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
            BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
            pName.startsWith('__@hasInstance')
          ) {
            continue;
          }
        }
        candSyms.push(pSym);
      }
      if (candSyms.length > 512 && !isBuiltinNonMapped) {
        hasDirectForged = true;
        hasAnyReexpose = true;
        return finish();
      }
      if (candSyms.length > 0) {
        const pTypes = safeBatchSymbolTypes(checker, candSyms);
        for (let pi = 0; pi < candSyms.length; pi++) {
          const pSym = candSyms[pi]!;
          const rawPt = pTypes[pi];
          const pt = resolveTp(rawPt, tpMap) ?? rawPt;
          const pName = String(pSym.name);
          const symIsBuiltin = isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
          if (!symIsBuiltin && ((pSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0) {
            for (const wEntry of getSetAccessorWriteEntries(resolved, pSym, checker)) {
              const mergedWTp = mergeTpMaps(tpMap, wEntry.tpMap);
              const wPt = resolveTp(wEntry.writeType, mergedWTp) ?? wEntry.writeType;
              if (!wPt || isPurelyPrimitiveOrNullishType(wPt, checker, 0, mergedWTp)) continue;
              if (checkAnyVar(wPt, ignoredTpIds, mergedWTp)) hasDirectForged = true;
              if (canBeFunction(wPt, 0, mergedWTp) || containerCarriesMutableSlot(wPt, mergedWTp))
                hasAnyReexpose = true;
              if ((wPt.flags & SHAPED_OR_DEFERRED) !== 0) {
                const subW = computeDstReexposureCand(
                  wPt,
                  depth + 1,
                  inProgress,
                  ignoredTpIds,
                  mergedWTp,
                );
                if (subW.hitCycle) sawCycle = true;
                if (subW.hasFreeTp) hasFreeTp = true;
                if (subW.hasDirectForged) hasDirectForged = true;
                if (subW.hasAnyReexpose) hasAnyReexpose = true;
              }
            }
          }
          if (!pt || isPurelyPrimitiveOrNullishType(pt, checker, 0, tpMap)) continue;
          if (ANNEX_B_PROTO_KEYS.has(pName)) {
            hasDirectForged = true;
            hasAnyReexpose = true;
          } else {
            if (checkAnyVar(pt, ignoredTpIds, tpMap)) hasDirectForged = true;
            if (canBeFunction(pt, 0, tpMap) || containerCarriesMutableSlot(pt, tpMap))
              hasAnyReexpose = true;
          }
          if ((pt.flags & SHAPED_OR_DEFERRED) !== 0) {
            const sub = computeDstReexposureCand(pt, depth + 1, inProgress, ignoredTpIds, tpMap);
            if (sub.hitCycle) sawCycle = true;
            if (sub.hasFreeTp) hasFreeTp = true;
            if (sub.hasDirectForged) hasDirectForged = true;
            if (sub.hasAnyReexpose) hasAnyReexpose = true;
          }
        }
      }
      if (!isBuiltinNonMapped) {
        const inspectLateCandType = (
          rawT: AnyNode,
          mergedLTp: TpSubstMap | null | undefined,
          checkFreeTp: boolean,
        ): void => {
          const tPt = resolveTp(rawT, mergedLTp) ?? rawT;
          if (!tPt) return;
          if ((tPt.flags & TypeFlags.Any) !== 0) {
            hasDirectForged = true;
            hasAnyReexpose = true;
            return;
          }
          if (checkFreeTp) {
            const unm = collectUnmappedFreeTps(tPt, mergedLTp, checker);
            if (unm.overflow || unm.ids.size > 0) {
              hasDirectForged = true;
              hasAnyReexpose = true;
              hasFreeTp = true;
            }
          }
          if (isPurelyPrimitiveOrNullishType(tPt, checker, 0, mergedLTp)) return;
          if (checkAnyVar(tPt, ignoredTpIds, mergedLTp)) hasDirectForged = true;
          if (canBeFunction(tPt, 0, mergedLTp) || containerCarriesMutableSlot(tPt, mergedLTp)) {
            hasAnyReexpose = true;
          }
          if ((tPt.flags & SHAPED_OR_DEFERRED) !== 0) {
            const subL = computeDstReexposureCand(
              tPt,
              depth + 1,
              inProgress,
              ignoredTpIds,
              mergedLTp,
            );
            if (subL.hitCycle) sawCycle = true;
            if (subL.hasFreeTp) hasFreeTp = true;
            if (subL.hasDirectForged) hasDirectForged = true;
            if (subL.hasAnyReexpose) hasAnyReexpose = true;
          }
        };
        const lateOv = { overflow: false };
        const lateMembers = collectLateBoundComputedMembers(
          resolved,
          null,
          true,
          checker,
          tpMap,
          undefined,
          lateOv,
        );
        if (lateOv.overflow) {
          hasDirectForged = true;
          hasAnyReexpose = true;
        }
        for (const lm of lateMembers) {
          const mergedLTp = mergeTpMaps(tpMap, lm.tpMap);
          for (const rawW of lm.writeTypes) inspectLateCandType(rawW, mergedLTp, true);
          if (lm.readType) inspectLateCandType(lm.readType, mergedLTp, false);
        }
      }
    } catch {
      hasDirectForged = true;
      hasAnyReexpose = true;
    }
    return finish();
  };
  resolver.dstReexposureCandHook = (given, ignoredTpIds, tpMap) =>
    computeDstReexposureCand(given, 0, new Set<number>(), ignoredTpIds, tpMap);
  const inspectPairReexposure = (
    sGiven: AnyNode,
    dGiven: AnyNode,
    srcClosed: boolean,
    srcLitNode: AnyNode | null,
    depth = 0,
    activePairs = new Set<string>(),
    overwrittenTopKeys?: ReadonlySet<string>,
    sTpMap?: TpSubstMap | null,
    dTpMap?: TpSubstMap | null,
    eqTpPairs?: TpPairMap | null,
    dIgnoredTpIds?: ReadonlySet<number>,
    sIgnoredTpIds?: ReadonlySet<number>,
    skipMissingInheritProp = false,
  ): { hazard: StdlibSpecialKind | null; reexposesCap: boolean } => {
    const sIn = resolveTp(sGiven, sTpMap) ?? sGiven;
    const dIn = resolveTp(dGiven, dTpMap) ?? dGiven;
    if (!sIn || !dIn) return { hazard: null, reexposesCap: false };
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      getPairCycleState(activePairs).hitDepth = true;
      return { hazard: 'stdlib-global-obj', reexposesCap: true };
    }
    if (sIn === dIn || sIn.id === dIn.id) return { hazard: null, reexposesCap: false };
    if (
      eqTpPairs &&
      (sIn.flags & TypeFlags.TypeParameter) !== 0 &&
      (dIn.flags & TypeFlags.TypeParameter) !== 0 &&
      eqTpPairs.get(sIn.id)?.has(dIn.id)
    ) {
      return { hazard: null, reexposesCap: false };
    }
    if (
      isPurelyPrimitiveOrNullishType(sIn, checker, 0, sTpMap) ||
      isPurelyPrimitiveOrNullishType(dIn, checker, 0, dTpMap)
    ) {
      return { hazard: null, reexposesCap: false };
    }
    if ((dIn.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 && !srcClosed) {
      const dEff0 = effectiveWithTp(dIn, checker, dTpMap);
      if (!dEff0) return { hazard: null, reexposesCap: false };
    }
    if (
      (sIn.flags & TypeFlags.TypeParameter) !== 0 &&
      sIgnoredTpIds?.has(sIn.id) &&
      !effectiveWithTp(sIn, checker, sTpMap)
    ) {
      return { hazard: null, reexposesCap: false };
    }
    const srcLitHasLate = Boolean(
      depth === 0 &&
        srcLitNode?.kind === SK.ObjectLiteralExpression &&
        getDirectComputedMembers(srcLitNode),
    );
    const cand = computeDstReexposureCand(dIn, 0, new Set<number>(), dIgnoredTpIds, dTpMap);
    if (
      !srcLitHasLate &&
      !cand.hasDirectForged &&
      (!cand.hasAnyReexpose || exState.projectReexposedWidthCapSite !== null)
    ) {
      const sCand = computeDstReexposureCand(sIn, 0, new Set<number>(), sIgnoredTpIds, sTpMap);
      const sHasGenCall = typeHasGenericCallableSig(sIn, checker);
      if (
        !sCand.hasDirectForged &&
        !(sHasGenCall && sCand.hasAnyReexpose && exState.projectReexposedWidthCapSite === null) &&
        !(sHasGenCall && cand.hasAnyReexpose && exState.projectCovariantMutableOpaqueSite === null)
      ) {
        return { hazard: null, reexposesCap: false };
      }
    }
    const sEff = effectiveWithTp(sIn, checker, sTpMap);
    const dEff = effectiveWithTp(dIn, checker, dTpMap);
    if (!sEff || !dEff || sEff === dEff || sEff.id === dEff.id) {
      return { hazard: null, reexposesCap: false };
    }
    if (
      eqTpPairs &&
      (sEff.flags & TypeFlags.TypeParameter) !== 0 &&
      (dEff.flags & TypeFlags.TypeParameter) !== 0 &&
      eqTpPairs.get(sEff.id)?.has(dEff.id)
    ) {
      return { hazard: null, reexposesCap: false };
    }
    const hasTpSubst = Boolean(
      (sTpMap && sTpMap.size > 0) ||
        (dTpMap && dTpMap.size > 0) ||
        (eqTpPairs && eqTpPairs.size > 0),
    );
    const hasOverwrittenKeys = Boolean(
      depth === 0 && overwrittenTopKeys && overwrittenTopKeys.size > 0,
    );
    const canUseCache =
      !hasTpSubst &&
      !srcLitNode &&
      !hasOverwrittenKeys &&
      typeof sEff.id === 'number' &&
      typeof dEff.id === 'number';
    const inheritClosedTop = Boolean(skipMissingInheritProp);
    const pairKey = canUseCache
      ? `${sEff.id}:${dEff.id}:${srcClosed ? 1 : 0}${inheritClosedTop ? ':i' : ''}${ignPairKey(dIgnoredTpIds, sIgnoredTpIds)}`
      : '';
    const cycSt = canUseCache ? getPairCycleState(activePairs) : null;
    let myIdx = -1;
    if (canUseCache && cycSt) {
      const cached = reexposurePairCache.get(pairKey);
      if (cached !== undefined) return cached;
      if (activePairs.has(pairKey)) {
        const ancIdx = cycSt.idxMap.get(pairKey);
        if (ancIdx !== undefined && cycSt.minStack.length > 0) {
          const top = cycSt.minStack.length - 1;
          if (ancIdx < cycSt.minStack[top]!) cycSt.minStack[top] = ancIdx;
        }
        return { hazard: null, reexposesCap: false };
      }
      myIdx = cycSt.minStack.length;
      cycSt.idxMap.set(pairKey, myIdx);
      cycSt.minStack.push(myIdx);
      activePairs.add(pairKey);
    }
    let reexposesCap = false;
    const finish = (hazard: StdlibSpecialKind | null) => {
      const res = { hazard, reexposesCap };
      if (canUseCache && cycSt) {
        activePairs.delete(pairKey);
        const poppedMin = cycSt.minStack.pop()!;
        cycSt.idxMap.delete(pairKey);
        if (cycSt.minStack.length > 0 && poppedMin < cycSt.minStack[cycSt.minStack.length - 1]!) {
          cycSt.minStack[cycSt.minStack.length - 1] = poppedMin;
        }
        if (
          !cycSt.hitDepth &&
          (hazard !== null || poppedMin >= myIdx) &&
          reexposurePairCache.size < 256_000
        ) {
          reexposurePairCache.set(pairKey, res);
        }
      }
      return res;
    };
    const checkContraFlowInReexposure = (
      contraSrc: AnyNode | undefined,
      contraDst: AnyNode | undefined,
      cSrcTp: TpSubstMap | null | undefined = dTpMap,
      cDstTp: TpSubstMap | null | undefined = sTpMap,
      cEqPairs: TpPairMap | null | undefined = eqTpPairs,
      cSrcIgn: ReadonlySet<number> | undefined = dIgnoredTpIds,
      cDstIgn: ReadonlySet<number> | undefined = sIgnoredTpIds,
    ): StdlibSpecialKind | null => {
      const cSrc = contraSrc ? (resolveTp(contraSrc, cSrcTp) ?? contraSrc) : undefined;
      const cDst = contraDst ? (resolveTp(contraDst, cDstTp) ?? contraDst) : undefined;
      if (!cSrc || !cDst) return null;
      if (cDstIgn && cDstIgn.size > 0) {
        const cDstArms: AnyNode[] = [];
        if (
          collectRawNonNullishUnionArms(cDst, cDstTp, cDstArms) &&
          cDstArms.length > 0 &&
          cDstArms.every((a) => (a.flags & TypeFlags.TypeParameter) !== 0 && cDstIgn.has(a.id))
        ) {
          return null;
        }
      }
      if (
        cEqPairs &&
        (cSrc.flags & TypeFlags.TypeParameter) !== 0 &&
        (cDst.flags & TypeFlags.TypeParameter) !== 0 &&
        cEqPairs.get(cSrc.id)?.has(cDst.id)
      ) {
        return null;
      }
      const cSk = classifyStdlibType(cSrc, false, checker);
      if (cSk && isStdlibRootKind(cSk)) {
        if (!preservesStdlibRoot(cDst, cSk, checker)) return cSk;
      } else if ((cSrc.flags & TypeFlags.Any) !== 0) {
        if ((cDst.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
          const f = findForgedTargetCapability(cDst, [], false, checker, cDstTp);
          if (f) return f;
        }
      } else if ((cSrc.flags & SHAPED_OR_DEFERRED) !== 0) {
        const ef = findErasedFlow(
          cSrc,
          cDst,
          checker,
          depth + 1,
          new Set<string>(),
          false,
          false,
          cSrcTp,
          cDstTp,
          cEqPairs,
          cDstIgn,
          cSrcIgn,
        );
        if (!ef.hazard) {
          if (ef.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
            exState.projectCovariantMutableOpaqueSite = { path: work.path, line: 1 };
          }
          if (ef.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
            exState.projectDroppedWidthCapSite = { path: work.path, line: 1 };
          }
          if (ef.sawReexposeCap) reexposesCap = true;
        } else {
          return ef.hazard;
        }
      }
      const sub = inspectPairReexposure(
        cSrc,
        cDst,
        false,
        null,
        depth + 1,
        activePairs,
        undefined,
        cSrcTp,
        cDstTp,
        cEqPairs,
        cDstIgn,
        cSrcIgn,
      );
      if (sub.reexposesCap) reexposesCap = true;
      return sub.hazard;
    };
    const sRawArms: AnyNode[] = [];
    stripNullishArms(sEff, checker, sRawArms, 0, sTpMap);
    const sObjArms = sRawArms.filter(
      (a) =>
        !isPurelyPrimitiveOrNullishType(a, checker, 0, sTpMap) &&
        (a.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0,
    );
    if (sObjArms.length === 0) return finish(null);
    const dArms: AnyNode[] = [];
    stripNullishArms(dEff, checker, dArms, 0, dTpMap);
    try {
      for (const dArm of dArms) {
        if (
          (dArm.flags &
            (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
              TypeFlags.Any |
              TypeFlags.Unknown |
              TypeFlags.NonPrimitive)) !==
          0
        ) {
          continue;
        }
        if ((dArm.flags & TypeFlags.Intersection) !== 0) {
          for (const part of typesOf(dArm)) {
            const sub = inspectPairReexposure(
              sEff,
              part,
              srcClosed,
              srcLitNode,
              depth + 1,
              activePairs,
              depth === 0 ? overwrittenTopKeys : undefined,
              sTpMap,
              dTpMap,
              eqTpPairs,
              dIgnoredTpIds,
              sIgnoredTpIds,
              inheritClosedTop,
            );
            if (sub.reexposesCap) reexposesCap = true;
            if (sub.hazard) return finish(sub.hazard);
          }
          continue;
        }
        if ((dArm.flags & TypeFlags.Object) === 0) continue;
        const dSym = dArm.getSymbol?.();
        const isBuiltinNonMapped = Boolean(
          dSym &&
            isBuiltinLibOnly((dSym.declarations ?? []) as AnyNode[]) &&
            ((dSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const dIsBuiltinCallable = Boolean(
          isBuiltinNonMapped &&
            dSym &&
            ((dSym.flags ?? 0) &
              (SymbolFlags.Function | SymbolFlags.Method | SymbolFlags.Signature)) !==
              0 &&
            ((dSym.flags ?? 0) & (SymbolFlags.Interface | SymbolFlags.Class)) === 0,
        );
        const dIsTuple = Boolean(dArm.isTupleType?.() || isTupleOrTupleRef(dArm));
        if (isFunctionObjectType(dArm)) {
          const allSrcCallable = sObjArms.every(
            (sa) => typeHasCallOrConstruct(sa, checker) || isFunctionObjectType(sa),
          );
          if (!allSrcCallable && !srcClosed && !inheritClosedTop) {
            return finish('stdlib-global-obj');
          }
        } else if (
          (!isBuiltinNonMapped || dIsBuiltinCallable) &&
          typeHasCallOrConstruct(dArm, checker)
        ) {
          const allSrcCallable = sObjArms.every(
            (sa) => typeHasCallOrConstruct(sa, checker) || isFunctionObjectType(sa),
          );
          if (!allSrcCallable && !srcClosed && !inheritClosedTop) {
            if (typeCarriesForgeAnyVariance(dArm, dIgnoredTpIds, dTpMap)) {
              return finish('stdlib-global-obj');
            }
            reexposesCap = true;
          }
          for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
            const dSigs = (checker.getSignaturesOfType(dArm, sigKind) ?? []) as AnyNode[];
            if (dSigs.length === 0) continue;
            if (dSigs.length > MAX_UNION_SIGS) return finish('stdlib-global-obj');
            for (const sa of sObjArms) {
              const sSigs = (checker.getSignaturesOfType(sa, sigKind) ?? []) as AnyNode[];
              if (sSigs.length === 0) continue;
              if (sSigs.length > MAX_UNION_SIGS) return finish('stdlib-global-obj');
              for (const dSig of dSigs) {
                const dRet = checker.getReturnTypeOfSignature(dSig);
                const dThisSym = dSig.getThisParameter?.();
                const dThis = dThisSym ? checker.getTypeOfSymbol(dThisSym) : undefined;
                for (const sSig of sSigs) {
                  if (!srcOverloadCanImplementDstSig(dSig, sSig, sSigs, checker, dTpMap, sTpMap))
                    continue;
                  const sigEqPairs = buildSigEqTpPairs(dSig, sSig, checker, eqTpPairs);
                  if (resolver.checkGenericSigInstHook) {
                    const gRes = resolver.checkGenericSigInstHook(
                      dSig,
                      sSig,
                      checker,
                      depth,
                      activePairs,
                      false,
                      false,
                      dTpMap,
                      sTpMap,
                      sigEqPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                      false,
                    );
                    if (gRes) {
                      if (gRes.sawReexposeCap) reexposesCap = true;
                      if (gRes.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
                        exState.projectCovariantMutableOpaqueSite = { path: work.path, line: 1 };
                      }
                      if (gRes.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
                        exState.projectDroppedWidthCapSite = { path: work.path, line: 1 };
                      }
                      if (gRes.hazard) return finish(gRes.hazard);
                    }
                  }
                  const sRet = checker.getReturnTypeOfSignature(sSig);
                  if (sRet && dRet) {
                    const subR = inspectPairReexposure(
                      sRet,
                      dRet,
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      sigEqPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (subR.reexposesCap) reexposesCap = true;
                    if (subR.hazard) return finish(subR.hazard);
                  }
                  const localUnconstrained = sigLocalUnconstrainedTpIds(sSig, checker).filter(
                    (id) => !sTpMap?.has(id),
                  );
                  const sigDstIgn = mergeSigIgnoredTpIds(sIgnoredTpIds, localUnconstrained);
                  const sThisSym = sSig.getThisParameter?.();
                  if (dThis && sThisSym) {
                    const sThis = checker.getTypeOfSymbol(sThisSym);
                    const thHaz = checkContraFlowInReexposure(
                      dThis,
                      sThis,
                      dTpMap,
                      sTpMap,
                      sigEqPairs,
                      dIgnoredTpIds,
                      sigDstIgn,
                    );
                    if (thHaz) return finish(thHaz);
                  }
                  const pairExp = getExpandedSignaturePairParams(dSig, sSig, checker);
                  if (pairExp.overflow) return finish('stdlib-global-obj');
                  for (const [dParam, sParam] of pairExp.pairs) {
                    const pHaz = checkContraFlowInReexposure(
                      dParam,
                      sParam,
                      dTpMap,
                      sTpMap,
                      sigEqPairs,
                      dIgnoredTpIds,
                      sigDstIgn,
                    );
                    if (pHaz) return finish(pHaz);
                  }
                }
              }
            }
          }
        }
        const dPropMatchesIndexInfo = (propName: string, idxInfo: AnyNode): boolean =>
          indexKeyMatchesPropName(idxInfo, propName);
        if (!isBuiltinNonMapped && checker.getIndexInfosOfType) {
          const dIdxList = (checker.getIndexInfosOfType(dArm) ?? []) as AnyNode[];
          for (const dIdx of dIdxList) {
            const rawIv = dIdx?.valueType ?? dIdx?.type;
            const iv = resolveTp(rawIv, dTpMap) ?? rawIv;
            if (!iv || isPurelyPrimitiveOrNullishType(iv, checker, 0, dTpMap)) continue;
            const isStringIdx = !dIdx.keyType || (dIdx.keyType.flags & TypeFlags.NumberLike) === 0;
            if (isStringIdx && typeCanForgeFromProtoOrHiddenFn(iv, dIgnoredTpIds, dTpMap)) {
              const allSrcAlreadyForgeIdx = sObjArms.every((sa) =>
                ((checker.getIndexInfosOfType(sa) ?? []) as AnyNode[]).some((si) => {
                  const rawSiv = si?.valueType ?? si?.type;
                  const siv = resolveTp(rawSiv, sTpMap) ?? rawSiv;
                  return Boolean(
                    siv &&
                      (siv.id === iv.id ||
                        typeCanForgeFromProtoOrHiddenFn(siv, sIgnoredTpIds, sTpMap)),
                  );
                }),
              );
              if (!allSrcAlreadyForgeIdx) return finish('stdlib-global-obj');
            }
            const allSrcHaveIdx = sObjArms.every(
              (sa) => ((checker.getIndexInfosOfType(sa) ?? []) as AnyNode[]).length > 0,
            );
            if (!allSrcHaveIdx && !srcClosed && !inheritClosedTop) {
              if (typeCarriesForgeAnyVariance(iv, dIgnoredTpIds, dTpMap)) {
                return finish('stdlib-global-obj');
              }
              if (canBeFunction(iv, 0, dTpMap) || containerCarriesMutableSlot(iv, dTpMap))
                reexposesCap = true;
            }
            for (const sa of sObjArms) {
              for (const si of (checker.getIndexInfosOfType(sa) ?? []) as AnyNode[]) {
                const siv = si?.valueType ?? si?.type;
                if (siv) {
                  const sub = inspectPairReexposure(
                    siv,
                    iv,
                    false,
                    null,
                    depth + 1,
                    activePairs,
                    undefined,
                    sTpMap,
                    dTpMap,
                    eqTpPairs,
                    dIgnoredTpIds,
                    sIgnoredTpIds,
                  );
                  if (sub.reexposesCap) reexposesCap = true;
                  if (sub.hazard) return finish(sub.hazard);
                }
              }
              if (!dIdx.isReadonly) {
                const ivIsUnknown = (iv.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0;
                const ivIsAny = (iv.flags & TypeFlags.Any) !== 0;
                const saProps = (checker.getPropertiesOfType(sa) ?? []) as AnyNode[];
                if (saProps.length > 2048) return finish('stdlib-global-obj');
                for (const sp of saProps) {
                  if (((sp.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
                  const spName = String(sp.name);
                  if (!dPropMatchesIndexInfo(spName, dIdx)) continue;
                  for (const sWe of getSetAccessorWriteEntries(sa, sp, checker)) {
                    const sMergedTp = mergeTpMaps(sTpMap, sWe.tpMap);
                    const sWt = resolveTp(sWe.writeType, sMergedTp) ?? sWe.writeType;
                    if (!sWt) continue;
                    if (
                      hasMismatchedUnmappedFreeTp(
                        sWt,
                        sMergedTp,
                        iv,
                        dTpMap,
                        flipEqTpPairs(eqTpPairs),
                        checker,
                        sIgnoredTpIds,
                        dIgnoredTpIds,
                      )
                    ) {
                      return finish('stdlib-global-obj');
                    }
                    if (ivIsUnknown) {
                      const sCand = computeDstReexposureCand(
                        sWt,
                        0,
                        new Set<number>(),
                        sIgnoredTpIds,
                        sMergedTp,
                      );
                      if (sCand.hasDirectForged) return finish('stdlib-global-obj');
                      if (sCand.hasAnyReexpose) reexposesCap = true;
                    } else if (ivIsAny) {
                      const forged = findForgedTargetCapability(sWt, [], false, checker, sMergedTp);
                      if (forged) return finish(forged);
                    } else {
                      const setHaz = checkContraFlowInReexposure(
                        iv,
                        sWt,
                        dTpMap,
                        sMergedTp,
                        flipEqTpPairs(eqTpPairs),
                      );
                      if (setHaz) return finish(setHaz);
                    }
                  }
                }
              }
            }
          }
        }
        if (!isBuiltinNonMapped && dArm.isClassOrInterface?.() && checker.getBaseTypes) {
          for (const baseT of (checker.getBaseTypes(dArm) ?? []) as AnyNode[]) {
            if (!baseT || isPurelyPrimitiveOrNullishType(baseT, checker, 0, dTpMap)) continue;
            const subBase = inspectPairReexposure(
              sEff,
              baseT,
              srcClosed,
              srcLitNode,
              depth + 1,
              activePairs,
              undefined,
              sTpMap,
              dTpMap,
              eqTpPairs,
              dIgnoredTpIds,
              sIgnoredTpIds,
              inheritClosedTop,
            );
            if (subBase.reexposesCap) reexposesCap = true;
            if (subBase.hazard) return finish(subBase.hazard);
          }
        }
        const isParamBuiltinDst =
          isBuiltinNonMapped && !isUnparameterizedBuiltinInterface(dArm, checker);
        let compatSaSubset: AnyNode[] | null = null;
        if (isBuiltinNonMapped || dIsTuple) {
          const pGroup = dIsTuple
            ? 'tuple'
            : dSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(dSym.name))
              ? builtinContainerGroup(String(dSym.name))
              : null;
          // removed unused local allCompatSaPureBuiltin
          if (pGroup !== null) {
            const dArgs = (checker.getTypeArguments?.(dArm) ?? []) as AnyNode[];
            if (dArgs.length > 256) return finish('stdlib-global-obj');
            const expandedSaList: AnyNode[] = [];
            for (const rawSa of sObjArms) {
              if ((rawSa.flags & TypeFlags.Intersection) !== 0) {
                for (const part of typesOf(rawSa)) {
                  if (!isPurelyPrimitiveOrNullishType(part, checker, 0, sTpMap))
                    expandedSaList.push(part);
                }
              } else {
                expandedSaList.push(rawSa);
              }
            }
            // Write-only tracking flag removed (no consumers in this branch).
            for (const sa of expandedSaList) {
              const saIsTuple = Boolean(sa.isTupleType?.() || isTupleOrTupleRef(sa));
              const saSym = sa.getSymbol?.();
              const saSymName = String(saSym?.name ?? '');
              const saIsBuiltin = Boolean(
                saSym &&
                  isBuiltinLibOnly((saSym.declarations ?? []) as AnyNode[]) &&
                  ((saSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
              );
              const saGroup = saIsTuple
                ? 'tuple'
                : saIsBuiltin && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(saSymName)
                  ? builtinContainerGroup(saSymName)
                  : null;
              if (saGroup === null) {
                const hasTpSubst = Boolean(
                  (sTpMap && sTpMap.size > 0) || (dTpMap && dTpMap.size > 0),
                );
                const mayInhabitDst =
                  hasTpSubst ||
                  !checker.isTypeAssignableTo ||
                  Boolean(checker.isTypeAssignableTo(sa, dArm));
                if (mayInhabitDst) {
                  // Compatible non-builtin arm observed.
                }
              }
              if (pGroup === 'promise') {
                const da0 = dArgs[0];
                if (da0) {
                  if (saGroup === 'promise') {
                    const sArgs = (checker.getTypeArguments?.(sa) ?? []) as AnyNode[];
                    if (sArgs[0]) {
                      const sub = inspectPairReexposure(
                        sArgs[0],
                        da0,
                        false,
                        null,
                        depth + 1,
                        activePairs,
                        undefined,
                        sTpMap,
                        dTpMap,
                        eqTpPairs,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      );
                      if (sub.reexposesCap) reexposesCap = true;
                      if (sub.hazard) return finish(sub.hazard);
                    }
                  } else {
                    const unwrapped: AnyNode[] = [];
                    unwrapPromiseLike(sa, unwrapped, 0, sTpMap);
                    for (const uv of unwrapped) {
                      if (uv === sa || uv.id === sa.id) continue;
                      const sub = inspectPairReexposure(
                        uv,
                        da0,
                        false,
                        null,
                        depth + 1,
                        activePairs,
                        undefined,
                        sTpMap,
                        dTpMap,
                        eqTpPairs,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      );
                      if (sub.reexposesCap) reexposesCap = true;
                      if (sub.hazard) return finish(sub.hazard);
                    }
                  }
                }
                continue;
              }
              if (pGroup === 'result') {
                const da0 = dArgs[0];
                const resultIsMut = dSym && isMutableBuiltinSink(String(dSym.name));
                if (da0) {
                  if (saGroup === 'result') {
                    const sArgs = (checker.getTypeArguments?.(sa) ?? []) as AnyNode[];
                    if (sArgs[0]) {
                      const sub = inspectPairReexposure(
                        sArgs[0],
                        da0,
                        false,
                        null,
                        depth + 1,
                        activePairs,
                        undefined,
                        sTpMap,
                        dTpMap,
                        eqTpPairs,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      );
                      if (sub.reexposesCap) reexposesCap = true;
                      if (sub.hazard) return finish(sub.hazard);
                      if (resultIsMut) {
                        const rHaz = checkContraFlowInReexposure(
                          da0,
                          sArgs[0],
                          dTpMap,
                          sTpMap,
                          eqTpPairs,
                        );
                        if (rHaz) return finish(rHaz);
                      }
                    }
                  } else if (String(dSym?.name ?? '') === 'WeakRef') {
                    const dSymRef = getPropSymbolOfType(sa, 'deref', checker);
                    const dT = dSymRef ? checker.getTypeOfSymbol(dSymRef) : undefined;
                    if (dT) {
                      for (const dSig of (checker.getSignaturesOfType(dT, SignatureKind.Call) ??
                        []) as AnyNode[]) {
                        const dRet = checker.getReturnTypeOfSignature(dSig);
                        if (dRet) {
                          const subD = inspectPairReexposure(
                            dRet,
                            da0,
                            false,
                            null,
                            depth + 1,
                            activePairs,
                            undefined,
                            sTpMap,
                            dTpMap,
                            eqTpPairs,
                            dIgnoredTpIds,
                            sIgnoredTpIds,
                          );
                          if (subD.reexposesCap) reexposesCap = true;
                          if (subD.hazard) return finish(subD.hazard);
                        }
                      }
                    }
                  } else {
                    const vSym = getPropSymbolOfType(sa, 'value', checker);
                    const svt = vSym ? checker.getTypeOfSymbol(vSym) : undefined;
                    if (svt) {
                      const sub = inspectPairReexposure(
                        svt,
                        da0,
                        false,
                        null,
                        depth + 1,
                        activePairs,
                        undefined,
                        sTpMap,
                        dTpMap,
                        eqTpPairs,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      );
                      if (sub.reexposesCap) reexposesCap = true;
                      if (sub.hazard) return finish(sub.hazard);
                      if (resultIsMut) {
                        const rHaz = checkContraFlowInReexposure(
                          da0,
                          svt,
                          dTpMap,
                          sTpMap,
                          eqTpPairs,
                          dIgnoredTpIds,
                          sIgnoredTpIds,
                        );
                        if (rHaz) return finish(rHaz);
                      }
                    }
                    if (
                      resultIsMut &&
                      vSym &&
                      ((vSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0
                    ) {
                      for (const we of getSetAccessorWriteEntries(sa, vSym, checker)) {
                        const wMerged = mergeTpMaps(sTpMap, we.tpMap);
                        const wPt = resolveTp(we.writeType, wMerged) ?? we.writeType;
                        const wHaz = checkContraFlowInReexposure(
                          da0,
                          wPt,
                          dTpMap,
                          wMerged,
                          eqTpPairs,
                          dIgnoredTpIds,
                          sIgnoredTpIds,
                        );
                        if (wHaz) return finish(wHaz);
                      }
                    }
                  }
                }
                continue;
              }
              const checkContraAsyncValues = (
                dVal: AnyNode | undefined,
                sVal: AnyNode | undefined,
                allowAsyncWrap: boolean,
                cSrcIgn: ReadonlySet<number> | undefined = dIgnoredTpIds,
                cDstIgn: ReadonlySet<number> | undefined = sIgnoredTpIds,
              ): StdlibSpecialKind | null => {
                if (!dVal || !sVal) return null;
                if (!allowAsyncWrap) {
                  return checkContraFlowInReexposure(
                    dVal,
                    sVal,
                    dTpMap,
                    sTpMap,
                    eqTpPairs,
                    cSrcIgn,
                    cDstIgn,
                  );
                }
                const dUnwrapped: AnyNode[] = [];
                const sUnwrapped: AnyNode[] = [];
                unwrapPromiseLike(dVal, dUnwrapped, 0, dTpMap);
                unwrapPromiseLike(sVal, sUnwrapped, 0, sTpMap);
                for (const du of dUnwrapped.length > 0 ? dUnwrapped : [dVal]) {
                  for (const su of sUnwrapped.length > 0 ? sUnwrapped : [sVal]) {
                    const hz = checkContraFlowInReexposure(
                      du,
                      su,
                      dTpMap,
                      sTpMap,
                      eqTpPairs,
                      cSrcIgn,
                      cDstIgn,
                    );
                    if (hz) return hz;
                  }
                }
                return null;
              };
              const checkSaMethodParamsContra = (
                recvObj: AnyNode,
                methodNames: readonly string[],
                dTargetArg: AnyNode | undefined,
                paramIdx = -1,
                allowAsyncWrap = false,
                restFromIdx = false,
                unwrapConcatArrayArg = false,
              ): StdlibSpecialKind | null => {
                if (!dTargetArg) return null;
                for (const mName of methodNames) {
                  const mSym = getPropSymbolOfType(recvObj, mName, checker);
                  const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                  if (!mT) continue;
                  for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                    []) as AnyNode[]) {
                    const expM = getExpandedSignatureParamTypes(mSig, checker);
                    if (expM.overflow) return 'stdlib-global-obj';
                    const sigDstIgn = mergeSigIgnoredTpIds(
                      sIgnoredTpIds,
                      sigLocalUnconstrainedTpIds(mSig, checker),
                    );
                    const checkTypes =
                      paramIdx < 0
                        ? expM.types
                        : restFromIdx
                          ? expM.types.slice(paramIdx)
                          : paramIdx < expM.types.length
                            ? [expM.types[paramIdx]!]
                            : [];
                    for (const mParam of checkTypes) {
                      if (unwrapConcatArrayArg) {
                        const pArms: AnyNode[] = [];
                        stripNullishArms(mParam, checker, pArms, 0, sTpMap);
                        for (const pa of pArms) {
                          const paSym = pa.getSymbol?.();
                          const paIsArr =
                            paSym &&
                            isBuiltinLibOnly((paSym.declarations ?? []) as AnyNode[]) &&
                            builtinContainerGroup(String(paSym.name)) === 'array';
                          const innerTarget = paIsArr
                            ? ((checker.getTypeArguments?.(pa) ?? []) as AnyNode[])[0]
                            : pa;
                          if (innerTarget) {
                            const cHaz = checkContraAsyncValues(
                              dTargetArg,
                              innerTarget,
                              allowAsyncWrap,
                              dIgnoredTpIds,
                              sigDstIgn,
                            );
                            if (cHaz) return cHaz;
                          }
                        }
                        continue;
                      }
                      const mHaz = checkContraAsyncValues(
                        dTargetArg,
                        mParam,
                        allowAsyncWrap,
                        dIgnoredTpIds,
                        sigDstIgn,
                      );
                      if (mHaz) return mHaz;
                    }
                  }
                }
                return null;
              };
              const checkCovPair = (
                sElem: AnyNode | undefined,
                dElem: AnyNode | undefined,
                cSIgn: ReadonlySet<number> | undefined = sIgnoredTpIds,
              ): StdlibSpecialKind | null => {
                if (!sElem || !dElem) return null;
                const sub = inspectPairReexposure(
                  sElem,
                  dElem,
                  false,
                  null,
                  depth + 1,
                  activePairs,
                  undefined,
                  sTpMap,
                  dTpMap,
                  eqTpPairs,
                  dIgnoredTpIds,
                  cSIgn,
                );
                if (sub.reexposesCap) reexposesCap = true;
                return sub.hazard;
              };
              const collectMethodReturnIterElems = (
                recvObj: AnyNode,
                methodName: string,
                outElems: AnyNode[],
                allowAsyncIter = false,
              ): void => {
                const mSym = getPropSymbolOfType(recvObj, methodName, checker);
                const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                if (!mT) return;
                for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                  []) as AnyNode[]) {
                  const mRet = checker.getReturnTypeOfSignature(mSig);
                  if (mRet) collectIterableElementTypes(mRet, outElems, allowAsyncIter);
                }
              };
              const checkMethodReturnIterElemsCov = (
                recvObj: AnyNode,
                methodNames: readonly string[],
                dElemTarget: AnyNode | undefined,
                allowAsyncIter = false,
              ): StdlibSpecialKind | null => {
                if (!dElemTarget) return null;
                for (const mn of methodNames) {
                  const mSym = getPropSymbolOfType(recvObj, mn, checker);
                  const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                  if (!mT) continue;
                  for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                    []) as AnyNode[]) {
                    const mRet = checker.getReturnTypeOfSignature(mSig);
                    if (!mRet) continue;
                    const sigIgn = mergeSigIgnoredTpIds(
                      sIgnoredTpIds,
                      sigLocalUnconstrainedTpIds(mSig, checker),
                    );
                    const retElems: AnyNode[] = [];
                    collectIterableElementTypes(mRet, retElems, allowAsyncIter);
                    for (const re of retElems) {
                      const hz = checkCovPair(re, dElemTarget, sigIgn);
                      if (hz) return hz;
                    }
                  }
                }
                return null;
              };
              const checkMethodDirectReturnCov = (
                recvObj: AnyNode,
                methodNames: readonly string[],
                dElemTarget: AnyNode | undefined,
                allowAsyncWrap = false,
              ): StdlibSpecialKind | null => {
                if (!dElemTarget) return null;
                for (const mn of methodNames) {
                  const mSym = getPropSymbolOfType(recvObj, mn, checker);
                  const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                  if (!mT) continue;
                  for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                    []) as AnyNode[]) {
                    const mRet = checker.getReturnTypeOfSignature(mSig);
                    if (!mRet) continue;
                    const sigIgn = mergeSigIgnoredTpIds(
                      sIgnoredTpIds,
                      sigLocalUnconstrainedTpIds(mSig, checker),
                    );
                    const rets: AnyNode[] = [];
                    if (allowAsyncWrap) unwrapPromiseLike(mRet, rets, 0, sTpMap);
                    else rets.push(mRet);
                    for (const rt of rets.length > 0 ? rets : [mRet]) {
                      const hz = checkCovPair(rt, dElemTarget, sigIgn);
                      if (hz) return hz;
                    }
                  }
                }
                return null;
              };
              const checkSaTupleIterElems = (
                iterElems: AnyNode[],
                dFirst: AnyNode | undefined,
                dSecond: AnyNode | undefined,
              ): StdlibSpecialKind | null => {
                for (const sElem of iterElems) {
                  const tupleArms: AnyNode[] = [];
                  stripNullishArms(sElem, checker, tupleArms);
                  for (const ta of tupleArms) {
                    let kvArgs: AnyNode[] = [];
                    if (ta.isTypeReference?.() || ta.isTupleType?.()) {
                      kvArgs = (checker.getTypeArguments?.(ta) ?? []) as AnyNode[];
                    } else {
                      const p0 = checker.getPropertyOfType(ta, '0');
                      const p1 = checker.getPropertyOfType(ta, '1');
                      if (p0 || p1) {
                        kvArgs = [
                          p0 ? checker.getTypeOfSymbol(p0) : undefined,
                          p1 ? checker.getTypeOfSymbol(p1) : undefined,
                        ];
                      }
                    }
                    const h0 = checkCovPair(kvArgs[0], dFirst);
                    if (h0) return h0;
                    const h1 = checkCovPair(kvArgs[1], dSecond);
                    if (h1) return h1;
                  }
                }
                return null;
              };
              const checkMethodCbParamsCov = (
                recvObj: AnyNode,
                methodNames: readonly string[],
                cbTargets: readonly (AnyNode | undefined)[],
                cbArgIdx = 0,
                cbRetContraTarget?: AnyNode,
              ): StdlibSpecialKind | null => {
                for (const mn of methodNames) {
                  const mSym = getPropSymbolOfType(recvObj, mn, checker);
                  const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                  if (!mT) continue;
                  for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                    []) as AnyNode[]) {
                    const expM = getExpandedSignatureParamTypes(mSig, checker);
                    if (expM.overflow) return 'stdlib-global-obj';
                    const cbParam = cbArgIdx < expM.types.length ? expM.types[cbArgIdx] : undefined;
                    if (!cbParam) continue;
                    const sigIgn = mergeSigIgnoredTpIds(
                      sIgnoredTpIds,
                      sigLocalUnconstrainedTpIds(mSig, checker),
                    );
                    const cbArms: AnyNode[] = [];
                    stripNullishArms(cbParam, checker, cbArms);
                    for (const cbArm of cbArms) {
                      for (const cbSig of (checker.getSignaturesOfType(cbArm, SignatureKind.Call) ??
                        []) as AnyNode[]) {
                        const expCb = getExpandedSignatureParamTypes(cbSig, checker);
                        if (expCb.overflow) return 'stdlib-global-obj';
                        for (
                          let pi = 0;
                          pi < Math.min(expCb.types.length, cbTargets.length);
                          pi++
                        ) {
                          const hz = checkCovPair(expCb.types[pi], cbTargets[pi], sigIgn);
                          if (hz) return hz;
                        }
                        if (cbRetContraTarget) {
                          const cbRet = checker.getReturnTypeOfSignature(cbSig);
                          if (cbRet) {
                            const rHaz = checkContraFlowInReexposure(
                              cbRetContraTarget,
                              cbRet,
                              dTpMap,
                              sTpMap,
                              eqTpPairs,
                              dIgnoredTpIds,
                              sigIgn,
                            );
                            if (rHaz) return rHaz;
                          }
                        }
                      }
                    }
                  }
                }
                return null;
              };
              if (saGroup === null) {
                const dSymName = String(dSym?.name ?? '');
                if (
                  pGroup === 'array' ||
                  pGroup === 'set' ||
                  pGroup === 'weakset' ||
                  pGroup === 'map' ||
                  pGroup === 'weakmap' ||
                  pGroup === 'iter' ||
                  pGroup === 'aiter' ||
                  pGroup === 'tuple'
                ) {
                  const allowAsync = pGroup === 'aiter';
                  const saIterElems: AnyNode[] = [];
                  collectIterableElementTypes(sa, saIterElems, allowAsync);
                  if (pGroup === 'array') {
                    const saProps = (checker.getPropertiesOfType(sa) ?? []) as AnyNode[];
                    if (saProps.length > 2048) return finish('stdlib-global-obj');
                    for (const sp of saProps) {
                      if (/^\d+$/.test(String(sp.name))) {
                        const numPt = checker.getTypeOfSymbol(sp);
                        if (numPt) saIterElems.push(numPt);
                      }
                    }
                    for (const si of (checker.getIndexInfosOfType?.(sa) ?? []) as AnyNode[]) {
                      const siv = si?.valueType ?? si?.type;
                      if (siv) saIterElems.push(siv);
                    }
                  }
                  if (pGroup === 'map' || pGroup === 'weakmap') {
                    const mapIterHaz = checkSaTupleIterElems(saIterElems, dArgs[0], dArgs[1]);
                    if (mapIterHaz) return finish(mapIterHaz);
                    const mapEntriesElems: AnyNode[] = [];
                    collectMethodReturnIterElems(sa, 'entries', mapEntriesElems);
                    const mapEntHaz = checkSaTupleIterElems(mapEntriesElems, dArgs[0], dArgs[1]);
                    if (mapEntHaz) return finish(mapEntHaz);
                    const mapKeyHaz = checkMethodReturnIterElemsCov(sa, ['keys'], dArgs[0]);
                    if (mapKeyHaz) return finish(mapKeyHaz);
                    const mapValHaz = checkMethodReturnIterElemsCov(sa, ['values'], dArgs[1]);
                    if (mapValHaz) return finish(mapValHaz);
                    const mapRetHaz = checkMethodDirectReturnCov(
                      sa,
                      ['get', 'getOrInsert', 'getOrInsertComputed'],
                      dArgs[1],
                    );
                    if (mapRetHaz) return finish(mapRetHaz);
                    const mapFeHaz = checkMethodCbParamsCov(
                      sa,
                      ['forEach'],
                      [dArgs[1], dArgs[0], dArm],
                    );
                    if (mapFeHaz) return finish(mapFeHaz);
                    const mapContraK = checkSaMethodParamsContra(
                      sa,
                      ['get', 'has', 'delete', 'set', 'getOrInsert', 'getOrInsertComputed'],
                      dArgs[0],
                      0,
                    );
                    if (mapContraK) return finish(mapContraK);
                    if (dSymName === 'Map' || dSymName === 'WeakMap') {
                      const mapContraV = checkSaMethodParamsContra(
                        sa,
                        ['set', 'getOrInsert'],
                        dArgs[1],
                        1,
                      );
                      if (mapContraV) return finish(mapContraV);
                      const mapInsCompHaz = checkMethodCbParamsCov(
                        sa,
                        ['getOrInsertComputed'],
                        [dArgs[0]],
                        1,
                        dArgs[1],
                      );
                      if (mapInsCompHaz) return finish(mapInsCompHaz);
                    }
                  } else {
                    const elemTargets = pGroup === 'tuple' ? dArgs : dArgs[0] ? [dArgs[0]] : [];
                    for (const sElem of saIterElems) {
                      for (const da of elemTargets) {
                        const eh = checkCovPair(sElem, da);
                        if (eh) return finish(eh);
                      }
                    }
                    if (pGroup === 'set' || pGroup === 'weakset') {
                      const setRetM =
                        dSymName === 'Set' || dSymName === 'ReadonlySet'
                          ? [
                              'values',
                              'keys',
                              'difference',
                              'union',
                              'intersection',
                              'symmetricDifference',
                            ]
                          : ['values', 'keys'];
                      const setIterHaz = checkMethodReturnIterElemsCov(sa, setRetM, dArgs[0]);
                      if (setIterHaz) return finish(setIterHaz);
                      const sEntElems: AnyNode[] = [];
                      collectMethodReturnIterElems(sa, 'entries', sEntElems);
                      const setEntHaz = checkSaTupleIterElems(sEntElems, dArgs[0], dArgs[0]);
                      if (setEntHaz) return finish(setEntHaz);
                      const setFeHaz = checkMethodCbParamsCov(
                        sa,
                        ['forEach'],
                        [dArgs[0], dArgs[0], dArm],
                      );
                      if (setFeHaz) return finish(setFeHaz);
                      const setContra = checkSaMethodParamsContra(
                        sa,
                        ['has', 'add', 'delete'],
                        dArgs[0],
                        0,
                      );
                      if (setContra) return finish(setContra);
                    } else if (pGroup === 'array') {
                      if (dSymName === 'ConcatArray') {
                        const cSliceHaz = checkMethodReturnIterElemsCov(sa, ['slice'], dArgs[0]);
                        if (cSliceHaz) return finish(cSliceHaz);
                      } else if (dSymName === 'Array' || dSymName === 'ReadonlyArray') {
                        const isMutArrDst = dSymName === 'Array';
                        const arrCbCov = checkMethodCbParamsCov(
                          sa,
                          [
                            'forEach',
                            'map',
                            'filter',
                            'find',
                            'findLast',
                            'findIndex',
                            'findLastIndex',
                            'every',
                            'some',
                            'flatMap',
                          ],
                          [dArgs[0], undefined, dArm],
                        );
                        if (arrCbCov) return finish(arrCbCov);
                        const arrSortCbCov = checkMethodCbParamsCov(
                          sa,
                          isMutArrDst ? ['sort', 'toSorted'] : ['toSorted'],
                          [dArgs[0], dArgs[0]],
                        );
                        if (arrSortCbCov) return finish(arrSortCbCov);
                        const arrRedCbCov = checkMethodCbParamsCov(
                          sa,
                          ['reduce', 'reduceRight'],
                          [dArgs[0], dArgs[0], undefined, dArm],
                        );
                        if (arrRedCbCov) return finish(arrRedCbCov);
                        const arrRetIterCov = checkMethodReturnIterElemsCov(
                          sa,
                          isMutArrDst
                            ? [
                                'values',
                                'slice',
                                'concat',
                                'filter',
                                'flat',
                                'toReversed',
                                'toSpliced',
                                'toSorted',
                                'with',
                                'reverse',
                                'splice',
                                'sort',
                                'copyWithin',
                                'fill',
                              ]
                            : [
                                'values',
                                'slice',
                                'concat',
                                'filter',
                                'flat',
                                'toReversed',
                                'toSpliced',
                                'toSorted',
                                'with',
                              ],
                          dArgs[0],
                        );
                        if (arrRetIterCov) return finish(arrRetIterCov);
                        const arrEntElems: AnyNode[] = [];
                        collectMethodReturnIterElems(sa, 'entries', arrEntElems);
                        const arrEntHaz = checkSaTupleIterElems(arrEntElems, undefined, dArgs[0]);
                        if (arrEntHaz) return finish(arrEntHaz);
                        const arrDirRetCov = checkMethodDirectReturnCov(
                          sa,
                          isMutArrDst
                            ? ['at', 'find', 'findLast', 'pop', 'shift', 'reduce', 'reduceRight']
                            : ['at', 'find', 'findLast', 'reduce', 'reduceRight'],
                          dArgs[0],
                        );
                        if (arrDirRetCov) return finish(arrDirRetCov);
                        const p0Methods = isMutArrDst
                          ? ['includes', 'indexOf', 'lastIndexOf', 'fill']
                          : ['includes', 'indexOf', 'lastIndexOf'];
                        const h0 = checkSaMethodParamsContra(sa, p0Methods, dArgs[0], 0);
                        if (h0) return finish(h0);
                        const h1 = checkSaMethodParamsContra(
                          sa,
                          ['with', 'reduce', 'reduceRight'],
                          dArgs[0],
                          1,
                        );
                        if (h1) return finish(h1);
                        const hRest2 = checkSaMethodParamsContra(
                          sa,
                          isMutArrDst ? ['toSpliced', 'splice'] : ['toSpliced'],
                          dArgs[0],
                          2,
                          false,
                          true,
                        );
                        if (hRest2) return finish(hRest2);
                        const hConcat = checkSaMethodParamsContra(
                          sa,
                          ['concat'],
                          dArgs[0],
                          0,
                          false,
                          true,
                          true,
                        );
                        if (hConcat) return finish(hConcat);
                        if (isMutArrDst) {
                          const hPush = checkSaMethodParamsContra(
                            sa,
                            ['push', 'unshift'],
                            dArgs[0],
                            0,
                            false,
                            true,
                          );
                          if (hPush) return finish(hPush);
                          for (const si of (checker.getIndexInfosOfType?.(sa) ?? []) as AnyNode[]) {
                            if (si.isReadonly) continue;
                            const siv = si?.valueType ?? si?.type;
                            if (siv && dArgs[0]) {
                              const idxHaz = checkContraFlowInReexposure(
                                dArgs[0],
                                siv,
                                dTpMap,
                                sTpMap,
                                eqTpPairs,
                                dIgnoredTpIds,
                                sIgnoredTpIds,
                              );
                              if (idxHaz) return finish(idxHaz);
                            }
                          }
                        }
                      }
                    }
                  }
                  if (pGroup === 'iter' || pGroup === 'aiter') {
                    const iterObjs: AnyNode[] = [];
                    if (getPropSymbolOfType(sa, 'next', checker)) iterObjs.push(sa);
                    for (const pSym of (checker.getPropertiesOfType(sa) ?? []) as AnyNode[]) {
                      const pn = String(pSym.name);
                      if (
                        pn.startsWith('__@iterator') ||
                        (allowAsync && pn.startsWith('__@asyncIterator'))
                      ) {
                        const fnT = checker.getTypeOfSymbol(pSym);
                        for (const sig of (checker.getSignaturesOfType(fnT, SignatureKind.Call) ??
                          []) as AnyNode[]) {
                          const itRet = checker.getReturnTypeOfSignature(sig);
                          if (itRet) stripNullishArms(itRet, checker, iterObjs);
                        }
                      }
                    }
                    for (const itArm of iterObjs) {
                      const itSym = itArm.getSymbol?.();
                      const itSymName = String(itSym?.name ?? '');
                      const itIsBuiltin = Boolean(
                        itSym &&
                          isBuiltinLibOnly((itSym.declarations ?? []) as AnyNode[]) &&
                          COVARIANT_BUILTIN_TYPE_CONTAINERS.has(itSymName),
                      );
                      if (itIsBuiltin && itArm.isTypeReference?.()) {
                        const itArgs = (checker.getTypeArguments?.(itArm) ?? []) as AnyNode[];
                        const itIsAsync = builtinContainerGroup(itSymName) === 'aiter';
                        if (itArgs[0] && dArgs[0]) {
                          const sub0 = checkCovPair(itArgs[0], dArgs[0]);
                          if (sub0) return finish(sub0);
                          const c0Haz = checkContraFlowInReexposure(
                            dArgs[0],
                            itArgs[0],
                            dTpMap,
                            sTpMap,
                            eqTpPairs,
                            dIgnoredTpIds,
                            sIgnoredTpIds,
                          );
                          if (c0Haz) return finish(c0Haz);
                        }
                        if (itArgs[1] && dArgs[1]) {
                          const sub1 = checkCovPair(itArgs[1], dArgs[1]);
                          if (sub1) return finish(sub1);
                          const c1Haz = checkContraAsyncValues(
                            dArgs[1],
                            itArgs[1],
                            allowAsync || itIsAsync,
                          );
                          if (c1Haz) return finish(c1Haz);
                        }
                        if (itArgs[2] && dArgs[2]) {
                          const nHaz = checkContraFlowInReexposure(
                            dArgs[2],
                            itArgs[2],
                            dTpMap,
                            sTpMap,
                            eqTpPairs,
                            dIgnoredTpIds,
                            sIgnoredTpIds,
                          );
                          if (nHaz) return finish(nHaz);
                        }
                        continue;
                      }
                      const checkIterResultArms = (
                        uResList: AnyNode[],
                      ): StdlibSpecialKind | null => {
                        for (const uRes of uResList) {
                          const rArms: AnyNode[] = [];
                          stripNullishArms(uRes, checker, rArms);
                          for (const rArm of rArms) {
                            const valSym = getPropSymbolOfType(rArm, 'value', checker);
                            const vt = valSym ? checker.getTypeOfSymbol(valSym) : undefined;
                            if (!vt) continue;
                            const doneSym = getPropSymbolOfType(rArm, 'done', checker);
                            const doneT = doneSym ? checker.getTypeOfSymbol(doneSym) : undefined;
                            const doneStr =
                              doneT &&
                              (doneSym.flags & SymbolFlags.Optional) === 0 &&
                              (doneT.flags & TypeFlags.BooleanLiteral) !== 0 &&
                              (doneT.flags & TypeFlags.Boolean) === 0
                                ? checker.typeToString?.(doneT)
                                : undefined;
                            const valWritable = !propSymIsReadonlyFast(valSym);
                            const valSetEntries =
                              valWritable &&
                              valSym &&
                              ((valSym.flags ?? 0) & SymbolFlags.SetAccessor) !== 0
                                ? getSetAccessorWriteEntries(rArm, valSym, checker)
                                : [];
                            if (doneStr !== 'true' && dArgs[0]) {
                              const subY = checkCovPair(vt, dArgs[0]);
                              if (subY) return subY;
                              if (valWritable) {
                                const yContra = checkContraFlowInReexposure(
                                  dArgs[0],
                                  vt,
                                  dTpMap,
                                  sTpMap,
                                  eqTpPairs,
                                  dIgnoredTpIds,
                                  sIgnoredTpIds,
                                );
                                if (yContra) return yContra;
                                for (const we of valSetEntries) {
                                  const wMerged = mergeTpMaps(sTpMap, we.tpMap);
                                  const wPt = resolveTp(we.writeType, wMerged) ?? we.writeType;
                                  const wY = checkContraFlowInReexposure(
                                    dArgs[0],
                                    wPt,
                                    dTpMap,
                                    wMerged,
                                    eqTpPairs,
                                    dIgnoredTpIds,
                                    sIgnoredTpIds,
                                  );
                                  if (wY) return wY;
                                }
                              }
                            }
                            if (doneStr !== 'false' && dArgs[1]) {
                              const subRet = checkCovPair(vt, dArgs[1]);
                              if (subRet) return subRet;
                              if (valWritable) {
                                const retContra = checkContraFlowInReexposure(
                                  dArgs[1],
                                  vt,
                                  dTpMap,
                                  sTpMap,
                                  eqTpPairs,
                                  dIgnoredTpIds,
                                  sIgnoredTpIds,
                                );
                                if (retContra) return retContra;
                                for (const we of valSetEntries) {
                                  const wMerged = mergeTpMaps(sTpMap, we.tpMap);
                                  const wPt = resolveTp(we.writeType, wMerged) ?? we.writeType;
                                  const wR = checkContraFlowInReexposure(
                                    dArgs[1],
                                    wPt,
                                    dTpMap,
                                    wMerged,
                                    eqTpPairs,
                                    dIgnoredTpIds,
                                    sIgnoredTpIds,
                                  );
                                  if (wR) return wR;
                                }
                              }
                            }
                          }
                        }
                        return null;
                      };
                      const checkIterMethodResult = (
                        methodName: string,
                      ): StdlibSpecialKind | null => {
                        const mSym = getPropSymbolOfType(itArm, methodName, checker);
                        const mT = mSym ? checker.getTypeOfSymbol(mSym) : undefined;
                        if (!mT) return null;
                        for (const mSig of (checker.getSignaturesOfType(mT, SignatureKind.Call) ??
                          []) as AnyNode[]) {
                          const rawMRes = checker.getReturnTypeOfSignature(mSig);
                          if (!rawMRes) continue;
                          const uMResList: AnyNode[] = [];
                          if (allowAsync) unwrapPromiseLike(rawMRes, uMResList);
                          else uMResList.push(rawMRes);
                          const mResHaz = checkIterResultArms(uMResList);
                          if (mResHaz) return mResHaz;
                        }
                        return null;
                      };
                      if (dArgs[1]) {
                        const rContra = checkSaMethodParamsContra(
                          itArm,
                          ['return'],
                          dArgs[1],
                          -1,
                          allowAsync,
                        );
                        if (rContra) return finish(rContra);
                        const rResHaz = checkIterMethodResult('return');
                        if (rResHaz) return finish(rResHaz);
                      }
                      if (dArgs[0] || dArgs[1]) {
                        const tResHaz = checkIterMethodResult('throw');
                        if (tResHaz) return finish(tResHaz);
                      }
                      if ((pGroup === 'iter' || pGroup === 'aiter') && dArgs[0]) {
                        const ioRed = checkSaMethodParamsContra(
                          itArm,
                          ['reduce'],
                          dArgs[0],
                          1,
                          allowAsync,
                        );
                        if (ioRed) return finish(ioRed);
                        const ioCbCov = checkMethodCbParamsCov(
                          itArm,
                          ['forEach', 'map', 'filter', 'some', 'every', 'find', 'flatMap'],
                          [dArgs[0]],
                        );
                        if (ioCbCov) return finish(ioCbCov);
                        const ioRedCbCov = checkMethodCbParamsCov(
                          itArm,
                          ['reduce'],
                          [dArgs[0], dArgs[0]],
                        );
                        if (ioRedCbCov) return finish(ioRedCbCov);
                        const ioRetIter = checkMethodReturnIterElemsCov(
                          itArm,
                          ['filter', 'take', 'drop', 'flatMap', 'toArray', 'map'],
                          dArgs[0],
                          allowAsync,
                        );
                        if (ioRetIter) return finish(ioRetIter);
                        const ioDirRet = checkMethodDirectReturnCov(
                          itArm,
                          ['find', 'reduce'],
                          dArgs[0],
                          allowAsync,
                        );
                        if (ioDirRet) return finish(ioDirRet);
                      }
                      const nextSym = getPropSymbolOfType(itArm, 'next', checker);
                      const nextT = nextSym ? checker.getTypeOfSymbol(nextSym) : undefined;
                      if (!nextT) continue;
                      for (const nSig of (checker.getSignaturesOfType(nextT, SignatureKind.Call) ??
                        []) as AnyNode[]) {
                        if (dArgs[2]) {
                          const expNext = getExpandedSignatureParamTypes(nSig, checker);
                          if (expNext.overflow) return finish('stdlib-global-obj');
                          const sigNextIgn = mergeSigIgnoredTpIds(
                            sIgnoredTpIds,
                            sigLocalUnconstrainedTpIds(nSig, checker),
                          );
                          for (const sNextParam of expNext.types) {
                            const nHaz = checkContraFlowInReexposure(
                              dArgs[2],
                              sNextParam,
                              dTpMap,
                              sTpMap,
                              eqTpPairs,
                              dIgnoredTpIds,
                              sigNextIgn,
                            );
                            if (nHaz) return finish(nHaz);
                          }
                        }
                        const rawRes = checker.getReturnTypeOfSignature(nSig);
                        if (!rawRes) continue;
                        const uResList: AnyNode[] = [];
                        if (allowAsync) unwrapPromiseLike(rawRes, uResList);
                        else uResList.push(rawRes);
                        const nResHaz = checkIterResultArms(uResList);
                        if (nResHaz) return finish(nResHaz);
                      }
                    }
                  }
                }
                continue;
              }
              const sArgs = (checker.getTypeArguments?.(sa) ?? []) as AnyNode[];
              if (sArgs.length > 256) return finish('stdlib-global-obj');
              if (
                (saSymName === 'Map' || saSymName === 'ReadonlyMap') &&
                pGroup !== 'map' &&
                pGroup !== 'weakmap' &&
                sArgs.length >= 2
              ) {
                const saIterElems: AnyNode[] = [];
                collectIterableElementTypes(sa, saIterElems, pGroup === 'aiter');
                const elemTargets = dIsTuple ? dArgs : dArgs[0] ? [dArgs[0]] : [];
                for (const sElem of saIterElems) {
                  for (const da of elemTargets) {
                    const sub = inspectPairReexposure(
                      sElem,
                      da,
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sub.reexposesCap) reexposesCap = true;
                    if (sub.hazard) return finish(sub.hazard);
                  }
                }
                continue;
              }
              if (saGroup === 'tuple' && !dIsTuple) {
                const da0 = dArgs[0];
                if (da0) {
                  const dSymName = String(dSym?.name ?? '');
                  const dstArrHasContra = dSymName === 'Array' || dSymName === 'ReadonlyArray';
                  for (const saArg of sArgs) {
                    const sub = inspectPairReexposure(
                      saArg,
                      da0,
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sub.reexposesCap) reexposesCap = true;
                    if (sub.hazard) return finish(sub.hazard);
                    if (dstArrHasContra) {
                      const cTupHaz = checkContraFlowInReexposure(
                        da0,
                        saArg,
                        dTpMap,
                        sTpMap,
                        eqTpPairs,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      );
                      if (cTupHaz) return finish(cTupHaz);
                    }
                  }
                }
                continue;
              }
              if (
                (saGroup === 'iter' || saGroup === 'aiter') &&
                (pGroup === 'array' || pGroup === 'set' || pGroup === 'tuple')
              ) {
                const sa0 = sArgs[0];
                if (sa0) {
                  const elemTargets = dIsTuple ? dArgs : dArgs[0] ? [dArgs[0]] : [];
                  for (const da of elemTargets) {
                    const sub = inspectPairReexposure(
                      sa0,
                      da,
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sub.reexposesCap) reexposesCap = true;
                    if (sub.hazard) return finish(sub.hazard);
                  }
                }
                continue;
              }
              if (
                (pGroup === 'iter' || pGroup === 'aiter') &&
                (saGroup === 'iter' || saGroup === 'aiter')
              ) {
                const wrapSyncForAsync = saGroup === 'iter' && pGroup === 'aiter';
                const eitherAsync = saGroup === 'aiter' || pGroup === 'aiter';
                if (sArgs[0] && dArgs[0]) {
                  const sYields: AnyNode[] = [];
                  if (wrapSyncForAsync) unwrapPromiseLike(sArgs[0], sYields);
                  else sYields.push(sArgs[0]);
                  for (const sy of sYields) {
                    const sub0 = inspectPairReexposure(
                      sy,
                      dArgs[0],
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sub0.reexposesCap) reexposesCap = true;
                    if (sub0.hazard) return finish(sub0.hazard);
                    const c0Haz = checkContraFlowInReexposure(
                      dArgs[0],
                      sy,
                      dTpMap,
                      sTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (c0Haz) return finish(c0Haz);
                  }
                }
                if (sArgs[1] && dArgs[1]) {
                  const sRets: AnyNode[] = [];
                  if (wrapSyncForAsync) unwrapPromiseLike(sArgs[1], sRets);
                  else sRets.push(sArgs[1]);
                  for (const sr of sRets) {
                    const sub1 = inspectPairReexposure(
                      sr,
                      dArgs[1],
                      false,
                      null,
                      depth + 1,
                      activePairs,
                      undefined,
                      sTpMap,
                      dTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sub1.reexposesCap) reexposesCap = true;
                    if (sub1.hazard) return finish(sub1.hazard);
                  }
                  const c1Haz = checkContraAsyncValues(dArgs[1], sArgs[1], eitherAsync);
                  if (c1Haz) return finish(c1Haz);
                }
                if (sArgs[2] && dArgs[2]) {
                  const nHaz = checkContraFlowInReexposure(
                    dArgs[2],
                    sArgs[2],
                    dTpMap,
                    sTpMap,
                    eqTpPairs,
                    dIgnoredTpIds,
                    sIgnoredTpIds,
                  );
                  if (nHaz) return finish(nHaz);
                }
                continue;
              }
              const dSymNamePair = String(dSym?.name ?? '');
              for (let ai = 0; ai < dArgs.length; ai++) {
                const da = dArgs[ai]!;
                const saArg =
                  ai < sArgs.length ? sArgs[ai] : saGroup === 'array' ? sArgs[0] : undefined;
                if (saArg) {
                  const sub = inspectPairReexposure(
                    saArg,
                    da,
                    false,
                    null,
                    depth + 1,
                    activePairs,
                    undefined,
                    sTpMap,
                    dTpMap,
                    eqTpPairs,
                    dIgnoredTpIds,
                    sIgnoredTpIds,
                  );
                  if (sub.reexposesCap) reexposesCap = true;
                  if (sub.hazard) return finish(sub.hazard);
                  const dVar = builtinContainerArgVariance(dSymNamePair, pGroup, ai);
                  if (dVar === 'inv' || dIsTuple) {
                    const invHaz = checkContraFlowInReexposure(
                      da,
                      saArg,
                      dTpMap,
                      sTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (invHaz) return finish(invHaz);
                  }
                }
              }
            }
          }
          const isPureBuiltinTup = isPureBuiltinTuple(dArm, dSym, isBuiltinNonMapped);
          if ((isParamBuiltinDst || isPureBuiltinTup) && pGroup !== null) {
            continue;
          }
          if (
            (isParamBuiltinDst || isPureBuiltinTup) &&
            !cand.hasDirectForged &&
            checker.isTypeAssignableTo
          ) {
            const assignableArms = sObjArms.filter((sa) =>
              Boolean(checker.isTypeAssignableTo(sa, dArm)),
            );
            if (assignableArms.length > 0) compatSaSubset = assignableArms;
          }
        }
        const allowInheritedBuiltinProps = isParamBuiltinDst || !isBuiltinNonMapped;
        const propCheckSaList = compatSaSubset ?? sObjArms;
        if (!isBuiltinNonMapped && getPropSymbolOfType(dArm, 'then', checker)) {
          const dThenVals: AnyNode[] = [];
          unwrapPromiseLike(dArm, dThenVals, 0, dTpMap);
          for (const dTv of dThenVals) {
            if (!dTv || dTv === dArm || dTv.id === dArm.id) continue;
            for (const sa of propCheckSaList) {
              if (!getPropSymbolOfType(sa, 'then', checker)) continue;
              const sThenVals: AnyNode[] = [];
              unwrapPromiseLike(sa, sThenVals, 0, sTpMap);
              for (const sTv of sThenVals) {
                if (!sTv || sTv === sa || sTv.id === sa.id) continue;
                const subThen = inspectPairReexposure(
                  sTv,
                  dTv,
                  false,
                  null,
                  depth + 1,
                  activePairs,
                  undefined,
                  sTpMap,
                  dTpMap,
                  eqTpPairs,
                  dIgnoredTpIds,
                  sIgnoredTpIds,
                );
                if (subThen.reexposesCap) reexposesCap = true;
                if (subThen.hazard) return finish(subThen.hazard);
              }
            }
          }
        }
        const dProps = (checker.getPropertiesOfType(dArm) ?? []) as AnyNode[];
        if (dProps.length > 2048 && !isBuiltinNonMapped) return finish('stdlib-global-obj');
        for (const dProp of dProps.slice(0, 2048)) {
          const pName = String(dProp.name);
          const isAnnexB = ANNEX_B_PROTO_KEYS.has(pName);
          if (!isAnnexB && hasOverwrittenKeys && overwrittenTopKeys!.has(pName)) continue;
          const symIsBuiltin = isBuiltinLibOnly((dProp.declarations ?? []) as AnyNode[]);
          if (symIsBuiltin && !isAnnexB) {
            if (
              !allowInheritedBuiltinProps ||
              BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
              BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
              pName.startsWith('__@hasInstance')
            ) {
              continue;
            }
          }
          const rawDPt = checker.getTypeOfSymbol(dProp);
          const dPt = rawDPt ? (resolveTp(rawDPt, dTpMap) ?? rawDPt) : rawDPt;
          const dHasSetter = ((dProp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0;
          if (!dPt && !dHasSetter) continue;
          const dPtNonPrim = Boolean(
            dPt && !isPurelyPrimitiveOrNullishType(dPt, checker, 0, dTpMap),
          );
          if (!dPtNonPrim && !dHasSetter) continue;
          const dPropRo = propSymIsReadonlyFast(dProp);
          const dWriteEntries =
            !dPropRo && dHasSetter ? getSetAccessorWriteEntries(dArm, dProp, checker) : [];
          const effDWriteEntries: SetWriteEntry[] =
            dWriteEntries.length > 0
              ? dWriteEntries
              : dPt
                ? [{ writeType: dPt, tpMap: dTpMap ?? null }]
                : [];
          let allSrcHaveProp = true;
          const sPropTypes: AnyNode[] = [];
          let sawPropSetterWrite = dHasSetter;
          for (const sa of propCheckSaList) {
            const sp = getPropSymbolOfType(sa, pName, checker);
            if (!isAnnexB && checker.getIndexInfosOfType) {
              for (const si of (checker.getIndexInfosOfType(sa) ?? []) as AnyNode[]) {
                if (!dPropMatchesIndexInfo(pName, si)) continue;
                const rawSiv = si?.valueType ?? si?.type;
                const siv = rawSiv ? (resolveTp(rawSiv, sTpMap) ?? rawSiv) : undefined;
                if (!siv) continue;
                if (!sp && dPtNonPrim) {
                  const skipInheritMissingMethod =
                    inheritClosedTop &&
                    (Boolean(si.isReadonly) ||
                      (!dHasSetter &&
                        ((dProp.flags ?? 0) & SymbolFlags.Method) !== 0 &&
                        isProvablyNonCallableDataOnly(siv, 0, new Set<number>(), sTpMap) &&
                        ((checker.getPropertiesOfType(dPt) ?? []) as AnyNode[]).every((mp) =>
                          isBuiltinLibOnly((mp.declarations ?? []) as AnyNode[]),
                        )));
                  if (!skipInheritMissingMethod) sPropTypes.push(siv);
                }
                if (!si.isReadonly && !dPropRo && dHasSetter) {
                  for (const dWe of effDWriteEntries) {
                    const dMergedTp = mergeTpMaps(dTpMap, dWe.tpMap);
                    const dWt = resolveTp(dWe.writeType, dMergedTp) ?? dWe.writeType;
                    if (!dWt) continue;
                    if (
                      hasMismatchedUnmappedFreeTp(
                        dWt,
                        dMergedTp,
                        siv,
                        sTpMap,
                        eqTpPairs,
                        checker,
                        dIgnoredTpIds,
                        sIgnoredTpIds,
                      )
                    ) {
                      return finish('stdlib-global-obj');
                    }
                    const sIdxHaz = checkContraFlowInReexposure(
                      dWt,
                      siv,
                      dMergedTp,
                      sTpMap,
                      eqTpPairs,
                      dIgnoredTpIds,
                      sIgnoredTpIds,
                    );
                    if (sIdxHaz) return finish(sIdxHaz);
                    if ((siv.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
                      const dCand = computeDstReexposureCand(
                        dWt,
                        0,
                        new Set<number>(),
                        dIgnoredTpIds,
                        dMergedTp,
                      );
                      if (dCand.hasDirectForged) return finish('stdlib-global-obj');
                      if (dCand.hasAnyReexpose) reexposesCap = true;
                    } else if ((siv.flags & TypeFlags.Any) !== 0) {
                      const forged = findForgedTargetCapability(dWt, [], false, checker, dMergedTp);
                      if (forged) return finish(forged);
                    } else {
                      const revHaz = checkContraFlowInReexposure(
                        siv,
                        dWt,
                        sTpMap,
                        dMergedTp,
                        flipEqTpPairs(eqTpPairs),
                        sIgnoredTpIds,
                        dIgnoredTpIds,
                      );
                      if (revHaz) return finish(revHaz);
                    }
                  }
                }
              }
            }
            if (!sp) {
              allSrcHaveProp = false;
              continue;
            }
            const spt = checker.getTypeOfSymbol(sp);
            if (spt && dPtNonPrim) sPropTypes.push(spt);
            const sHasSetter = ((sp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0;
            if (sHasSetter) sawPropSetterWrite = true;
            if (!dPropRo && (sHasSetter || dHasSetter)) {
              const sWriteEntries = sHasSetter ? getSetAccessorWriteEntries(sa, sp, checker) : [];
              const effSWriteEntries: SetWriteEntry[] =
                sWriteEntries.length > 0
                  ? sWriteEntries
                  : spt
                    ? [{ writeType: spt, tpMap: sTpMap ?? null }]
                    : [];
              for (const dWe of effDWriteEntries) {
                const dMergedTp = mergeTpMaps(dTpMap, dWe.tpMap);
                const dWt = resolveTp(dWe.writeType, dMergedTp) ?? dWe.writeType;
                for (const sWe of effSWriteEntries) {
                  const sMergedTp = mergeTpMaps(sTpMap, sWe.tpMap);
                  const sWt = resolveTp(sWe.writeType, sMergedTp) ?? sWe.writeType;
                  if (
                    hasMismatchedUnmappedFreeTp(
                      sWt,
                      sMergedTp,
                      dWt,
                      dMergedTp,
                      flipEqTpPairs(eqTpPairs),
                      checker,
                      sIgnoredTpIds,
                      dIgnoredTpIds,
                    )
                  ) {
                    return finish('stdlib-global-obj');
                  }
                  const swHaz = checkContraFlowInReexposure(
                    dWt,
                    sWt,
                    dMergedTp,
                    sMergedTp,
                    flipEqTpPairs(eqTpPairs),
                    dIgnoredTpIds,
                    sIgnoredTpIds,
                  );
                  if (swHaz) return finish(swHaz);
                }
              }
            }
          }
          if (!dPtNonPrim && !sawPropSetterWrite) continue;
          if (!allSrcHaveProp && dPtNonPrim) {
            if (isAnnexB) {
              return finish('stdlib-global-obj');
            }
            if (!srcClosed && !inheritClosedTop) {
              if (typeCarriesForgeAnyVariance(dPt, dIgnoredTpIds, dTpMap)) {
                return finish('stdlib-global-obj');
              }
              if (canBeFunction(dPt, 0, dTpMap) || containerCarriesMutableSlot(dPt, dTpMap))
                reexposesCap = true;
            }
          }
          if (dPtNonPrim && sPropTypes.length > 0 && (dPt.flags & SHAPED_OR_DEFERRED) !== 0) {
            let childLit: AnyNode | null = null;
            let childClosed = false;
            if (srcLitNode?.kind === SK.ObjectLiteralExpression) {
              const matchPr = ((srcLitNode.properties ?? []) as AnyNode[]).find((pr) => {
                if (pr.kind !== SK.PropertyAssignment) return false;
                const nm = pr.name;
                if (nm?.kind !== SK.ComputedPropertyName && String(nm?.text ?? '') === '__proto__')
                  return false;
                const ke = nm?.kind === SK.ComputedPropertyName ? unwrapNoCast(nm.expression) : nm;
                return Boolean(ke && String(ke.text ?? '') === pName);
              });
              if (matchPr?.initializer) {
                childClosed = exprHasNoWidthDroppedProps(matchPr.initializer);
                const uChild = unwrapNoCast(matchPr.initializer);
                if (uChild?.kind === SK.ObjectLiteralExpression && childClosed) childLit = uChild;
              }
            }
            for (const spt of sPropTypes) {
              const sub = inspectPairReexposure(
                spt,
                dPt,
                childClosed,
                childLit,
                depth + 1,
                activePairs,
                undefined,
                sTpMap,
                dTpMap,
                eqTpPairs,
                dIgnoredTpIds,
                sIgnoredTpIds,
              );
              if (sub.reexposesCap) reexposesCap = true;
              if (sub.hazard) return finish(sub.hazard);
              if (
                !dPropRo &&
                !sawPropSetterWrite &&
                ((dProp.flags ?? 0) & (SymbolFlags.Method | SymbolFlags.GetAccessor)) === 0
              ) {
                const wHaz = checkContraFlowInReexposure(
                  dPt,
                  spt,
                  dTpMap,
                  sTpMap,
                  flipEqTpPairs(eqTpPairs),
                  dIgnoredTpIds,
                  sIgnoredTpIds,
                );
                if (wHaz) return finish(wHaz);
              }
            }
          }
        }
        if (!isBuiltinNonMapped) {
          for (const sa of propCheckSaList) {
            const lateRes = evalLateBoundMembersVsTarget(sa, dArm, checker, {
              includeSrcAncestors: true,
              includeDstAncestors: true,
              srcExplicitContainers: depth === 0 && srcLitNode ? [srcLitNode] : null,
              srcTpMap: sTpMap,
              dstTpMap: dTpMap,
              eqTpPairs,
              dstIgnoredTpIds: dIgnoredTpIds,
              srcIgnoredTpIds: sIgnoredTpIds,
              overwrittenTopKeys: depth === 0 ? overwrittenTopKeys : undefined,
              depth,
              activePairs,
            });
            if (lateRes.sawReexposeCap) reexposesCap = true;
            if (lateRes.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
              exState.projectCovariantMutableOpaqueSite = { path: work.path, line: 1 };
            }
            if (lateRes.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
              exState.projectDroppedWidthCapSite = { path: work.path, line: 1 };
            }
            if (lateRes.hazard) return finish(lateRes.hazard);
            const idxRes = checkIndexVsResolvedProps(sa, dArm, checker, {
              idxTpMap: sTpMap,
              propTpMap: dTpMap,
              eqTpPairs,
              idxIgnoredTpIds: sIgnoredTpIds,
              propIgnoredTpIds: dIgnoredTpIds,
              overwrittenTopKeys: depth === 0 ? overwrittenTopKeys : undefined,
              skipIdxToIdx: true,
              depth,
              activePairs,
            });
            if (idxRes.sawReexposeCap) reexposesCap = true;
            if (idxRes.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
              exState.projectCovariantMutableOpaqueSite = { path: work.path, line: 1 };
            }
            if (idxRes.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
              exState.projectDroppedWidthCapSite = { path: work.path, line: 1 };
            }
            if (idxRes.hazard) return finish(idxRes.hazard);
          }
        }
      }
    } catch {
      return finish('stdlib-global-obj');
    }
    return finish(null);
  };
  resolver.unwrapPromiseLikeHook = (given, out, tpMap) => unwrapPromiseLike(given, out, 0, tpMap);
  resolver.inspectReexposureHook = (
    sValType,
    dValType,
    sTpMap,
    dTpMap,
    eqTpPairs,
    dIgnoredTpIds,
    sIgnoredTpIds,
    callDepth = 0,
    activePairs,
  ) =>
    inspectPairReexposure(
      sValType,
      dValType,
      false,
      null,
      callDepth,
      activePairs ?? new Set<string>(),
      undefined,
      sTpMap,
      dTpMap,
      eqTpPairs,
      dIgnoredTpIds,
      sIgnoredTpIds,
    );
  const checkHiddenPropReexposure = (
    srcExpr: AnyNode | null,
    srcType: AnyNode | undefined,
    dstType: AnyNode | undefined,
    siteNode: AnyNode,
    overwrittenTopKeys?: ReadonlySet<string>,
    dIgnoredTpIds?: ReadonlySet<number>,
    dTpMap?: TpSubstMap | null,
    skipMissingInheritProp = false,
  ): StdlibSpecialKind | null => {
    if (!srcType || !dstType || globalHazardAlreadyFired()) return null;
    if (
      (srcType.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) !==
      0
    )
      return null;
    if (
      (dstType.flags &
        (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
          TypeFlags.Any |
          TypeFlags.Unknown |
          TypeFlags.NonPrimitive)) !==
      0
    ) {
      return null;
    }
    const uSrc = srcExpr ? unwrapNoCast(srcExpr) : null;
    const srcObjLitHasLate = Boolean(
      uSrc?.kind === SK.ObjectLiteralExpression && getDirectComputedMembers(uSrc),
    );
    if (srcType === dstType || srcType.id === dstType.id) {
      if (srcObjLitHasLate && uSrc) {
        const lateRes = evalLateBoundMembersVsTarget(srcType, dstType, checker, {
          srcExplicitContainers: [uSrc],
          includeSrcAncestors: true,
          includeDstAncestors: true,
          dstTpMap: dTpMap,
          dstIgnoredTpIds: dIgnoredTpIds,
          overwrittenTopKeys,
        });
        if (!lateRes.hazard && lateRes.sawReexposeCap && !exState.projectReexposedWidthCapSite) {
          exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
        }
        if (lateRes.hazard) return lateRes.hazard;
      }
      return null;
    }
    const srcClosed = exprHasNoWidthDroppedProps(srcExpr, 0, true);
    const srcLitNode = srcClosed && isClosedKeyObjectLiteral(srcExpr, false) ? uSrc : null;
    const res = inspectPairReexposure(
      srcType,
      dstType,
      srcClosed,
      srcLitNode,
      0,
      new Set<string>(),
      overwrittenTopKeys,
      undefined,
      dTpMap,
      undefined,
      dIgnoredTpIds,
      undefined,
      skipMissingInheritProp,
    );
    if (!res.hazard && srcObjLitHasLate && !srcLitNode && uSrc) {
      const lateObjRes = evalLateBoundMembersVsTarget(srcType, dstType, checker, {
        srcExplicitContainers: [uSrc],
        includeSrcAncestors: true,
        includeDstAncestors: true,
        dstTpMap: dTpMap,
        dstIgnoredTpIds: dIgnoredTpIds,
        overwrittenTopKeys,
      });
      if (
        !lateObjRes.hazard &&
        lateObjRes.sawReexposeCap &&
        !exState.projectReexposedWidthCapSite
      ) {
        exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
      if (lateObjRes.hazard) return lateObjRes.hazard;
    }
    if (!res.hazard && res.reexposesCap && !exState.projectReexposedWidthCapSite) {
      exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
    }
    return res.hazard;
  };
  const checkErasedFlowAt = (
    src: AnyNode,
    dst: AnyNode,
    siteNode: AnyNode,
    dTpMap?: TpSubstMap | null,
    sTpMap?: TpSubstMap | null,
  ): StdlibSpecialKind | null => {
    const res = findErasedFlow(
      src,
      dst,
      checker,
      0,
      new Set<string>(),
      false,
      false,
      sTpMap,
      dTpMap,
    );
    if (!res.hazard) {
      if (res.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
        exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
        exState.projectDroppedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawReexposeCap && !exState.projectReexposedWidthCapSite) {
        exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
    }
    return res.hazard;
  };
  const bridgeNeedsGeneralFlow = (b: SrcBridgeEntry, expr: AnyNode | null): boolean =>
    b.hasNonAnyBridge ||
    b.hasMutSlotCap ||
    b.hasRepoPred ||
    Boolean(b.predHazard) ||
    (b.hasAnyBridge && (!expr || !isBenignExternalOrPureJsonAnyExpr(expr)));
  const checkSigPairAt = (
    dSig: AnyNode,
    sSig: AnyNode,
    siteNode: AnyNode,
    dTpMap?: TpSubstMap | null,
    sTpMap?: TpSubstMap | null,
  ): StdlibSpecialKind | null => {
    const res = compareSignaturePair(
      dSig,
      sSig,
      checker,
      0,
      new Set<string>(),
      false,
      false,
      dTpMap,
      sTpMap,
    );
    if (!res.hazard) {
      if (res.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
        exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
        exState.projectDroppedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawReexposeCap && !exState.projectReexposedWidthCapSite) {
        exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
    }
    return res.hazard;
  };
  const checkBaseParamErasedFlow = (
    argType: AnyNode,
    declParam: AnyNode | undefined,
    instParam: AnyNode | undefined,
    siteNode: AnyNode,
    skipBareTp = false,
    dstIgnoredTpIds?: ReadonlySet<number>,
  ): StdlibSpecialKind | null => {
    if (!argType || !declParam || declParam === instParam) return null;
    const target =
      (declParam.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0
        ? effective(declParam, checker)
        : declParam;
    if (!target) return null;
    const res = findErasedFlow(
      argType,
      target,
      checker,
      0,
      new Set<string>(),
      true,
      skipBareTp,
      undefined,
      undefined,
      undefined,
      dstIgnoredTpIds,
    );
    if (!res.hazard) {
      if (res.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
        exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
        exState.projectDroppedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
      if (res.sawReexposeCap && !exState.projectReexposedWidthCapSite) {
        exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
      }
    }
    return res.hazard;
  };
  const typeHasUnresolvedDeferredArm = (given: AnyNode, depth = 0): boolean => {
    if (!given || depth > 6) return false;
    if ((given.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      const eff = effective(given, checker);
      return !eff || !isPurelyPrimitiveOrNullishType(eff, checker);
    }
    if ((given.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
      return typesOf(given).some((u) => typeHasUnresolvedDeferredArm(u, depth + 1));
    }
    return false;
  };
  const candThisHasMissingOrDeferredCap = (
    candThis: AnyNode,
    srcEff: AnyNode | undefined,
    srcHasDeferred: boolean,
    depth = 0,
  ): boolean => {
    if (!candThis || depth > 4) return false;
    const cEff = effective(candThis, checker);
    if (!cEff || isPurelyPrimitiveOrNullishType(cEff, checker)) return false;
    if (checkContextualPredTarget(cEff, checker) !== null) return true;
    const cArms: AnyNode[] = [];
    stripNullishArms(cEff, checker, cArms);
    for (const cArm of cArms) {
      const cSk = classifyStdlibType(cArm, false, checker);
      if (cSk && (!srcEff || !preservesStdlibRoot(srcEff, cSk, checker))) return true;
      if ((cArm.flags & TypeFlags.Intersection) !== 0) {
        if (
          typesOf(cArm).some((u) =>
            candThisHasMissingOrDeferredCap(u, srcEff, srcHasDeferred, depth + 1),
          )
        ) {
          return true;
        }
      }
      if ((cArm.flags & TypeFlags.Object) === 0) continue;
      try {
        if (checker.getIndexInfosOfType) {
          const cIdx = (checker.getIndexInfosOfType(cArm) ?? []) as AnyNode[];
          if (
            cIdx.length > 0 &&
            (srcHasDeferred || !srcEff || (checker.getIndexInfosOfType(srcEff) ?? []).length === 0)
          ) {
            for (const idxInfo of cIdx) {
              const iv = idxInfo?.valueType ?? idxInfo?.type;
              if (!iv || !isPurelyPrimitiveOrNullishType(iv, checker)) return true;
            }
          }
        }
        const cProps = ((checker.getPropertiesOfType(cArm) ?? []) as AnyNode[]).slice(0, 256);
        for (const pSym of cProps) {
          const pName = String(pSym.name);
          if (
            isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]) &&
            !STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(pName) &&
            !STDLIB_ANY_CARRIER_KEYS.has(pName)
          ) {
            continue;
          }
          const pt = checker.getTypeOfSymbol(pSym);
          if (pt && isPurelyPrimitiveOrNullishType(pt, checker)) continue;
          const sProp = srcEff ? getPropSymbolOfType(srcEff, pName, checker) : undefined;
          if (!sProp) return true;
          if (pt && (pt.flags & SHAPED_OR_DEFERRED) !== 0) {
            const sPt = checker.getTypeOfSymbol(sProp);
            if (
              candThisHasMissingOrDeferredCap(
                pt,
                sPt ? effective(sPt, checker) : undefined,
                srcHasDeferred || typeHasUnresolvedDeferredArm(sPt),
                depth + 1,
              )
            ) {
              return true;
            }
          }
        }
      } catch {
        return true;
      }
    }
    return false;
  };
  const checkArmPairReadonlyEscalation = (
    cArm: AnyNode,
    sArm: AnyNode,
    depth: number,
    inProgress: Set<string>,
  ): boolean => {
    if (depth > 16) return true;
    if (!cArm || !sArm || cArm === sArm || cArm.id === sArm.id) return false;
    if (isPurelyPrimitiveOrNullishType(cArm, checker)) return false;
    const pairKey = `${cArm.id}:${sArm.id}`;
    const cached = readonlyEscalateCache.get(pairKey);
    if (cached !== undefined) return cached;
    if (inProgress.has(pairKey)) return false;
    inProgress.add(pairKey);
    let res = false;
    try {
      const cSym = cArm.getSymbol?.();
      const sSym = sArm.getSymbol?.();
      const cSymName = String(cSym?.name ?? '');
      const sSymName = String(sSym?.name ?? '');
      const cIsBuiltin = Boolean(cSym && isBuiltinLibOnly((cSym.declarations ?? []) as AnyNode[]));
      const sIsBuiltin = Boolean(sSym && isBuiltinLibOnly((sSym.declarations ?? []) as AnyNode[]));
      const cIsTup = Boolean(checker.isTupleType?.(cArm) || isTupleOrTupleRef(cArm));
      const sIsTup = Boolean(checker.isTupleType?.(sArm) || isTupleOrTupleRef(sArm));
      const cIsArr = Boolean(
        checker.isArrayType?.(cArm) ||
          (cIsBuiltin &&
            (cSymName === 'Array' || cSymName === 'ReadonlyArray' || cSymName === 'ConcatArray')),
      );
      const sIsArr = Boolean(
        checker.isArrayType?.(sArm) ||
          (sIsBuiltin &&
            (sSymName === 'Array' || sSymName === 'ReadonlyArray' || sSymName === 'ConcatArray')),
      );
      if ((cIsArr || cIsTup) && (sIsArr || sIsTup)) {
        const cMutArr = Boolean(
          checker.getPropertyOfType(cArm, 'push') ||
            (cIsTup &&
              (() => {
                const p0 = checker.getPropertyOfType(cArm, '0');
                return p0 ? !propSymIsReadonlyFast(p0) : false;
              })()),
        );
        const sMutArr = Boolean(
          checker.getPropertyOfType(sArm, 'push') ||
            (sIsTup &&
              (() => {
                const p0 = checker.getPropertyOfType(sArm, '0');
                return p0 ? !propSymIsReadonlyFast(p0) : false;
              })()),
        );
        if (cMutArr && !sMutArr) {
          res = true;
        }
      }
      if (!res && cIsBuiltin && sIsBuiltin) {
        if (
          (cSymName === 'Set' && sSymName === 'ReadonlySet') ||
          (cSymName === 'Map' && sSymName === 'ReadonlyMap')
        ) {
          res = true;
        }
      }
      if (!res && (cIsTup || sIsTup || cArm.isTypeReference?.() || sArm.isTypeReference?.())) {
        const cArgs = (checker.getTypeArguments?.(cArm) ?? []) as AnyNode[];
        const sArgs = (checker.getTypeArguments?.(sArm) ?? []) as AnyNode[];
        if (cArgs.length > 0 && sArgs.length > 0) {
          for (let k = 0; k < Math.min(cArgs.length, 16) && !res; k++) {
            const ca = cArgs[k];
            const sa = k < sArgs.length ? sArgs[k] : sArgs[0];
            if (ca && sa && candThisEscalatesReadonlyOnSrc(ca, sa, depth + 1, inProgress)) {
              res = true;
            }
          }
        }
      }
      if (!res && checker.getIndexInfosOfType) {
        const cIdxs = (checker.getIndexInfosOfType(cArm) ?? []) as AnyNode[];
        const sIdxs = (checker.getIndexInfosOfType(sArm) ?? []) as AnyNode[];
        for (const cIdx of cIdxs) {
          const cIv = cIdx?.valueType ?? cIdx?.type;
          if (cIv && isPurelyPrimitiveOrNullishType(cIv, checker)) continue;
          const matchSIdx = sIdxs.find((si) => si?.keyType === cIdx?.keyType) ?? sIdxs[0];
          if (!cIdx.isReadonly && (!matchSIdx || Boolean(matchSIdx.isReadonly))) {
            res = true;
            break;
          }
          const sIv = matchSIdx?.valueType ?? matchSIdx?.type;
          if (cIv && sIv && candThisEscalatesReadonlyOnSrc(cIv, sIv, depth + 1, inProgress)) {
            res = true;
            break;
          }
        }
      }
      if (
        !res &&
        !cIsArr &&
        !(
          cIsBuiltin &&
          (cSymName === 'Set' ||
            cSymName === 'ReadonlySet' ||
            cSymName === 'WeakSet' ||
            cSymName === 'Map' ||
            cSymName === 'ReadonlyMap' ||
            cSymName === 'WeakMap')
        )
      ) {
        const allCProps = (checker.getPropertiesOfType(cArm) ?? []) as AnyNode[];
        if (allCProps.length > 256 && !cIsBuiltin) {
          res = true;
        } else {
          for (const pSym of allCProps.slice(0, 256)) {
            if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
            const pt = checker.getTypeOfSymbol(pSym);
            if (pt && isPurelyPrimitiveOrNullishType(pt, checker)) continue;
            const pName = String(pSym.name);
            const sProp = getPropSymbolOfType(sArm, pName, checker);
            if (!sProp) continue;
            const cRo = propSymIsReadonlyFast(pSym);
            const sRo = propSymIsReadonlyFast(sProp);
            if (!cRo && sRo) {
              res = true;
              break;
            }
            const sPt = checker.getTypeOfSymbol(sProp);
            if (pt && sPt && candThisEscalatesReadonlyOnSrc(pt, sPt, depth + 1, inProgress)) {
              res = true;
              break;
            }
          }
        }
      }
      if (!res) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          if (
            !cIsBuiltin &&
            cSym &&
            ((cSym.flags ?? 0) & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
            ((cSym.flags ?? 0) & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0
          ) {
            const cDecls = (cSym.declarations ?? []) as AnyNode[];
            if (
              cDecls.length > 0 &&
              cDecls.every((h) =>
                sigKind === SignatureKind.Call
                  ? nonCallContainerKeys.has(`${h.path}:${h.index}`)
                  : nonCtorContainerKeys.has(`${h.path}:${h.index}`),
              )
            ) {
              continue;
            }
          }
          const cSigs = (checker.getSignaturesOfType(cArm, sigKind) ?? []) as AnyNode[];
          if (cSigs.length === 0) continue;
          const sSigs = (checker.getSignaturesOfType(sArm, sigKind) ?? []) as AnyNode[];
          if (sSigs.length === 0) {
            for (const cSig of cSigs) {
              const cRet = checker.getReturnTypeOfSignature(cSig);
              if (cRet && containerCarriesMutableSlot(cRet)) {
                res = true;
                break;
              }
              const expCParams = getExpandedSignatureParamTypes(cSig, checker);
              if (expCParams.overflow) {
                res = true;
                break;
              }
              for (const cp of expCParams.types) {
                if (cp && containerCarriesMutableSlot(cp)) {
                  res = true;
                  break;
                }
              }
              if (res) break;
            }
            if (res) break;
            continue;
          }
          if (cSigs.length > 8 || sSigs.length > 8) {
            res = true;
            break;
          }
          for (const cSig of cSigs) {
            if (res) break;
            const cRet = checker.getReturnTypeOfSignature(cSig);
            const cThisSym = cSig.getThisParameter?.();
            const cThis = cThisSym ? checker.getTypeOfSymbol(cThisSym) : undefined;
            for (const sSig of sSigs) {
              const sRet = checker.getReturnTypeOfSignature(sSig);
              if (
                cRet &&
                sRet &&
                candThisEscalatesReadonlyOnSrc(cRet, sRet, depth + 1, inProgress)
              ) {
                res = true;
                break;
              }
              const sThisSym = sSig.getThisParameter?.();
              if (cThisSym && sThisSym) {
                const sThis = checker.getTypeOfSymbol(sThisSym);
                if (
                  cThis &&
                  sThis &&
                  (candThisEscalatesReadonlyOnSrc(cThis, sThis, depth + 1, inProgress) ||
                    candThisEscalatesReadonlyOnSrc(sThis, cThis, depth + 1, inProgress))
                ) {
                  res = true;
                  break;
                }
              } else if (Boolean(cThisSym) !== Boolean(sThisSym)) {
                const onlyThis =
                  cThis ?? (sThisSym ? checker.getTypeOfSymbol(sThisSym) : undefined);
                if (onlyThis && containerCarriesMutableSlot(onlyThis)) {
                  res = true;
                  break;
                }
              }
              const pairExp = getExpandedSignaturePairParams(cSig, sSig, checker);
              if (pairExp.overflow) {
                res = true;
                break;
              }
              for (const [cParam, sParam] of pairExp.pairs) {
                if (
                  candThisEscalatesReadonlyOnSrc(cParam, sParam, depth + 1, inProgress) ||
                  candThisEscalatesReadonlyOnSrc(sParam, cParam, depth + 1, inProgress)
                ) {
                  res = true;
                  break;
                }
              }
              if (res) break;
            }
          }
          if (res) break;
        }
      }
    } catch {
      res = true;
    }
    inProgress.delete(pairKey);
    if (res || inProgress.size === 0) readonlyEscalateCache.set(pairKey, res);
    return res;
  };
  const candThisEscalatesReadonlyOnSrc = (
    candThis: AnyNode,
    srcGiven: AnyNode | undefined,
    depth = 0,
    inProgress = new Set<string>(),
  ): boolean => {
    if (depth > 16) return true;
    if (!candThis) return false;
    const cEff = effective(candThis, checker);
    if (!cEff || isPurelyPrimitiveOrNullishType(cEff, checker)) return false;
    const sEff = srcGiven ? effective(srcGiven, checker) : undefined;
    if (!sEff) return containerCarriesMutableSlot(cEff);
    if (cEff === sEff || cEff.id === sEff.id) return false;
    const cArms: AnyNode[] = [];
    stripNullishArms(cEff, checker, cArms);
    if (cArms.length === 0) return false;
    const sArms: AnyNode[] = [];
    stripNullishArms(sEff, checker, sArms);
    if (sArms.length === 0) return containerCarriesMutableSlot(cEff);
    for (const cArm of cArms) {
      if ((cArm.flags & TypeFlags.Intersection) !== 0) {
        if (
          typesOf(cArm).some((u) => candThisEscalatesReadonlyOnSrc(u, sEff, depth + 1, inProgress))
        ) {
          return true;
        }
      }
      for (const sArm of sArms) {
        if (checkArmPairReadonlyEscalation(cArm, sArm, depth, inProgress)) {
          return true;
        }
      }
    }
    return false;
  };
  const checkExprFlowToExplicitThis = (
    srcExpr: AnyNode,
    srcType: AnyNode | undefined,
    sig: AnyNode,
    siteNode: AnyNode,
  ): void => {
    if (!sig || !srcExpr || globalHazardAlreadyFired()) return;
    const baseSig = sig.getTarget?.() ?? sig;
    const sDecl = sig.declaration ?? baseSig?.declaration;
    if (sDecl && isBuiltinLibOnly([sDecl])) return;
    const instThisSym = sig.getThisParameter?.();
    const baseThisSym = baseSig !== sig ? baseSig?.getThisParameter?.() : undefined;
    if (!instThisSym && !baseThisSym) return;
    let instThisType: AnyNode;
    let baseThisType: AnyNode;
    try {
      if (instThisSym) instThisType = checker.getTypeOfSymbol(instThisSym);
      if (baseThisSym) baseThisType = checker.getTypeOfSymbol(baseThisSym);
    } catch {
      applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
      return;
    }
    const primaryThis = instThisType ?? baseThisType;
    if (!srcType) {
      applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
      return;
    }
    const srcSk = classifyStdlibType(srcType, false, checker);
    if (srcSk) {
      if (!isStdlibRootKind(srcSk)) {
        applyStdlibUncalledHazard(srcSk, siteNode);
        return;
      }
      const lostInst = !primaryThis || !preservesStdlibRoot(primaryThis, srcSk, checker);
      const lostBase = Boolean(
        baseThisType &&
          ((baseThisType.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ||
            !preservesStdlibRoot(baseThisType, srcSk, checker)),
      );
      if (lostInst || lostBase) {
        applyStdlibUncalledHazard(srcSk, siteNode);
        return;
      }
    }
    if ((srcType.flags & TypeFlags.Any) !== 0) {
      if (!isBenignExternalOrPureJsonAnyExpr(srcExpr)) {
        for (const candThis of [
          primaryThis,
          baseThisType !== primaryThis ? baseThisType : undefined,
        ]) {
          if (candThis && (candThis.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
            const forged = findForgedTargetCapability(candThis, [], false, checker);
            if (forged) {
              applyStdlibUncalledHazard(forged, siteNode);
              return;
            }
          }
        }
      }
      return;
    }
    if ((srcType.flags & SHAPED_OR_DEFERRED) !== 0) {
      const srcHasDeferred = typeHasUnresolvedDeferredArm(srcType);
      const srcEff = effective(srcType, checker);
      for (const candThis of [
        primaryThis,
        baseThisType !== primaryThis ? baseThisType : undefined,
      ]) {
        if (!candThis || candThis === srcType || candThis.id === srcType.id) continue;
        if (isPurelyPrimitiveOrNullishType(candThis, checker)) continue;
        if (
          srcHasDeferred &&
          containerCarriesMutableSlot(candThis) &&
          !exState.projectCovariantMutableOpaqueSite
        ) {
          exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
        }
        const missingOrDeferred = candThisHasMissingOrDeferredCap(candThis, srcEff, srcHasDeferred);
        const escalatesReadonly =
          !missingOrDeferred && candThisEscalatesReadonlyOnSrc(candThis, srcEff);
        if (missingOrDeferred || escalatesReadonly) {
          if (
            (escalatesReadonly || containerCarriesMutableSlot(candThis)) &&
            !exState.projectCovariantMutableOpaqueSite
          ) {
            exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
          }
          applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
          return;
        }
        const reexpThisSk = checkHiddenPropReexposure(srcExpr, srcType, candThis, siteNode);
        if (reexpThisSk) {
          applyStdlibUncalledHazard(reexpThisSk, siteNode);
          return;
        }
      }
      const srcBridge = getSrcBridgeInfo(srcType, checker);
      if (srcBridge?.predHazard) {
        applyStdlibUncalledHazard(srcBridge.predHazard, siteNode);
        return;
      }
      if (srcBridge) {
        const needsGen = bridgeNeedsGeneralFlow(srcBridge, srcExpr);
        if (needsGen || srcBridge.hasCallableCap) {
          for (const candThis of [
            primaryThis,
            baseThisType !== primaryThis ? baseThisType : undefined,
          ]) {
            if (!candThis) continue;
            if (!needsGen && !typeMayReachCustomCallApplyBind(candThis, checker)) continue;
            const propSk =
              checkErasedFlowAt(srcType, candThis, siteNode) ??
              (srcBridge.hasRepoPred ? checkContextualPredTarget(candThis, checker) : null);
            if (propSk) {
              applyStdlibUncalledHazard(propSk, siteNode);
              return;
            }
          }
        }
      }
    }
  };
  const resolveClassInstanceAndCtorTypes = (
    clsNode: AnyNode,
  ): { instType: AnyNode | undefined; ctorType: AnyNode | undefined; instTypes: AnyNode[] } =>
    resolveClassInstAndCtorTypes(clsNode, checker, work.sf);
  const declHandleMatchesNode = (h: AnyNode, astNode: AnyNode): boolean =>
    declHandleMatchesAstNode(h, astNode, String((astNode?.getSourceFile?.() ?? work.sf).path));
  const findOwnerPropSymForMember = (
    ownerType: AnyNode | undefined,
    memberNode: AnyNode,
  ): AnyNode | undefined => {
    if (!ownerType) return undefined;
    for (const propSym of (checker.getPropertiesOfType(ownerType) ?? []) as AnyNode[]) {
      if (
        ((propSym.declarations ?? []) as AnyNode[]).some((h) =>
          declHandleMatchesNode(h, memberNode),
        )
      ) {
        return propSym;
      }
    }
    return undefined;
  };
  const resolveMemberPropKey = (memberNode: AnyNode): string | undefined => {
    const staticKey = staticMemberKeyName(memberNode);
    if (staticKey !== undefined) return staticKey;
    const parent = memberNode?.parent;
    if (!parent) return undefined;
    try {
      if (parent.kind === SK.ObjectLiteralExpression) {
        const pSym = findOwnerPropSymForMember(checker.getTypeAtLocation(parent), memberNode);
        if (pSym?.name !== undefined) return String(pSym.name);
      } else if (parent.kind === SK.ClassDeclaration || parent.kind === SK.ClassExpression) {
        const { ctorType, instTypes } = resolveClassInstanceAndCtorTypes(parent);
        const ownerTypes = hasModifier(memberNode, SK.StaticKeyword)
          ? ctorType
            ? [ctorType]
            : []
          : instTypes;
        for (const ot of ownerTypes) {
          const pSym = findOwnerPropSymForMember(ot, memberNode);
          if (pSym?.name !== undefined) return String(pSym.name);
        }
      }
      const mSym = checker.getSymbolAtLocation(memberNode);
      if (mSym?.name !== undefined) return String(mSym.name);
    } catch {
      return undefined;
    }
    return undefined;
  };
  const resolveSuperReceiverType = (
    superNode: AnyNode,
  ): { selfExpr: AnyNode; selfType: AnyNode | undefined } => {
    let cur = superNode?.parent;
    while (cur) {
      const ck = cur.kind as number;
      if (
        ck === SK.MethodDeclaration ||
        ck === SK.GetAccessor ||
        ck === SK.SetAccessor ||
        ck === SK.Constructor ||
        ck === SK.PropertyDeclaration ||
        ck === SK.ClassStaticBlockDeclaration
      ) {
        const owner = cur.parent;
        if (owner?.kind === SK.ClassDeclaration || owner?.kind === SK.ClassExpression) {
          const isStatic =
            ck === SK.ClassStaticBlockDeclaration || hasModifier(cur, SK.StaticKeyword);
          const { instType, ctorType } = resolveClassInstanceAndCtorTypes(owner);
          return { selfExpr: owner, selfType: isStatic ? ctorType : instType };
        }
        if (owner?.kind === SK.ObjectLiteralExpression) {
          try {
            return { selfExpr: owner, selfType: checker.getTypeAtLocation(owner) };
          } catch {
            return { selfExpr: owner, selfType: undefined };
          }
        }
        break;
      }
      if (ck === SK.FunctionDeclaration || ck === SK.FunctionExpression) {
        break;
      }
      cur = cur.parent;
    }
    return { selfExpr: superNode, selfType: undefined };
  };
  const collectExplicitThisSigsOnCallableType = (given: AnyNode, depth = 0): AnyNode[] => {
    const eff = effective(given, checker);
    if (!eff || depth > 4 || !(eff.flags & SHAPED)) return [];
    const cached = callableExplicitThisSigCache.get(eff.id);
    if (cached !== undefined) return cached;
    callableExplicitThisSigCache.set(eff.id, []);
    const out: AnyNode[] = [];
    const pushSigUnique = (sig: AnyNode): void => {
      if (sig && !out.includes(sig)) out.push(sig);
    };
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    for (const arm of arms) {
      if ((arm.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(arm)) {
          for (const ps of collectExplicitThisSigsOnCallableType(part, depth + 1))
            pushSigUnique(ps);
        }
      }
      try {
        for (const sig of (checker.getSignaturesOfType(arm, SignatureKind.Call) ??
          []) as AnyNode[]) {
          const baseSig = sig.getTarget?.() ?? sig;
          const sDecl = sig.declaration ?? baseSig?.declaration;
          if (sDecl?.kind === SK.ArrowFunction || (sDecl && isBuiltinLibOnly([sDecl]))) continue;
          if (sig.getThisParameter?.() || baseSig?.getThisParameter?.()) {
            pushSigUnique(sig);
          }
        }
      } catch {
        // Ignore optional callable signature inspection failure.
      }
    }
    callableExplicitThisSigCache.set(eff.id, out);
    return out;
  };
  const collectExplicitThisSigsOnObjectProps = (given: AnyNode, depth = 0): AnyNode[] => {
    const eff = effective(given, checker);
    if (!eff || depth > 4 || !(eff.flags & SHAPED)) return [];
    const cached = selfExplicitThisSigCache.get(eff.id);
    if (cached !== undefined) return cached;
    selfExplicitThisSigCache.set(eff.id, []);
    const out: AnyNode[] = [];
    const pushSigUnique = (sig: AnyNode): void => {
      if (sig && !out.includes(sig)) out.push(sig);
    };
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    for (const arm of arms) {
      if ((arm.flags & TypeFlags.Intersection) !== 0) {
        for (const part of typesOf(arm)) {
          for (const ps of collectExplicitThisSigsOnObjectProps(part, depth + 1)) pushSigUnique(ps);
        }
      }
      try {
        const aSym = arm.getSymbol?.();
        if (
          aSym &&
          isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]) &&
          (aSym.flags & SymbolFlags.TypeLiteral) === 0
        ) {
          continue;
        }
        const props = ((checker.getPropertiesOfType(arm) ?? []) as AnyNode[]).slice(0, 512);
        for (const pSym of props) {
          const pDecls = (pSym.declarations ?? []) as AnyNode[];
          if (isBuiltinLibOnly(pDecls)) continue;
          if (((pSym.flags ?? 0) & (SymbolFlags.GetAccessor | SymbolFlags.SetAccessor)) !== 0) {
            for (const h of pDecls) {
              if (
                (h.kind !== SK.GetAccessor && h.kind !== SK.SetAccessor) ||
                !fileByCanon.has(String(h.path))
              )
                continue;
              const dNode = h.resolve?.();
              const accSig = dNode ? checker.getSignatureFromDeclaration?.(dNode) : undefined;
              if (
                accSig &&
                (accSig.getThisParameter?.() || accSig.getTarget?.()?.getThisParameter?.())
              ) {
                pushSigUnique(accSig);
              }
            }
          }
          const pt = checker.getTypeOfSymbol(pSym);
          if (pt && (pt.flags & SHAPED_OR_DEFERRED) !== 0) {
            for (const cs of collectExplicitThisSigsOnCallableType(pt)) pushSigUnique(cs);
          }
        }
      } catch {
        // Ignore optional property explicit-this inspection failure.
      }
    }
    selfExplicitThisSigCache.set(eff.id, out);
    return out;
  };
  const checkSelfExplicitThisOnType = (
    selfExpr: AnyNode,
    selfType: AnyNode | undefined,
    siteNode: AnyNode,
  ): void => {
    if (!selfType || globalHazardAlreadyFired()) return;
    const sigs = collectExplicitThisSigsOnObjectProps(selfType);
    for (const sig of sigs) {
      checkExprFlowToExplicitThis(selfExpr, selfType, sig, siteNode);
      if (globalHazardAlreadyFired()) return;
    }
  };
  const inspectFnProtoMember = (
    recvType: AnyNode,
    keyText: string,
    allowOpaqueOrAny: boolean,
    depth = 0,
  ): boolean => {
    if (depth > 4) return true;
    if (!recvType) return allowOpaqueOrAny;
    const eff = effective(recvType, checker);
    if (!eff) return allowOpaqueOrAny || (recvType.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0;
    if (
      eff.flags &
      (TypeFlags.Any | TypeFlags.Unknown | DEFERRED_TYPE_PARAM_FLAGS | TypeFlags.NonPrimitive)
    ) {
      return allowOpaqueOrAny;
    }
    const arms: AnyNode[] = [];
    stripNullishArms(eff, checker, arms);
    for (const arm of arms) {
      if (
        arm.flags &
        (TypeFlags.Any | TypeFlags.Unknown | DEFERRED_TYPE_PARAM_FLAGS | TypeFlags.NonPrimitive)
      ) {
        if (allowOpaqueOrAny) return true;
        continue;
      }
      if ((arm.flags & TypeFlags.Intersection) !== 0) {
        if (
          typesOf(arm).some((u) => inspectFnProtoMember(u, keyText, allowOpaqueOrAny, depth + 1))
        ) {
          return true;
        }
      }
      if ((arm.flags & TypeFlags.Object) === 0) continue;
      try {
        if (isFunctionObjectType(arm) || typeHasCallOrConstruct(arm, checker)) return true;
        const pSym = checker.getPropertyOfType(arm, keyText);
        if (pSym && isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  const checkMemberCallExplicitThis = (
    recvExpr: AnyNode | undefined,
    callOrTagNode: AnyNode,
  ): void => {
    if (!recvExpr || globalHazardAlreadyFired()) return;
    const sig = getResolvedSig(callOrTagNode, checker);
    if (!sig) return;
    const baseSig = sig.getTarget?.() ?? sig;
    if (!sig.getThisParameter?.() && !baseSig?.getThisParameter?.()) return;
    const sDecl = sig.declaration ?? baseSig?.declaration;
    if (sDecl && isBuiltinLibOnly([sDecl])) return;
    try {
      if (recvExpr.kind === SK.SuperKeyword) {
        const { selfExpr, selfType } = resolveSuperReceiverType(recvExpr);
        checkExprFlowToExplicitThis(selfExpr, selfType, sig, callOrTagNode);
      } else {
        const recvType = checker.getTypeAtLocation(recvExpr);
        checkExprFlowToExplicitThis(recvExpr, recvType, sig, callOrTagNode);
      }
    } catch {
      applyStdlibUncalledHazard('stdlib-global-obj', callOrTagNode);
    }
  };
  const checkExplicitThisSpoofOnCall = (
    fnType: AnyNode,
    fnExpr: AnyNode | undefined,
    thisArgExpr: AnyNode | undefined,
    callNode: AnyNode,
  ): void => {
    if (!thisArgExpr || globalHazardAlreadyFired()) return;
    let isSameReceiver = false;
    const uThis = unwrap(thisArgExpr);
    const isNullishThis = Boolean(
      !uThis ||
        uThis.kind === SK.NullKeyword ||
        uThis.kind === SK.UndefinedKeyword ||
        uThis.kind === SK.VoidExpression,
    );
    if (!isNullishThis && fnExpr && uThis) {
      const uFn = unwrap(fnExpr);
      if (
        (uFn?.kind === SK.PropertyAccessExpression || uFn?.kind === SK.ElementAccessExpression) &&
        uFn.expression
      ) {
        const uRecv = unwrap(uFn.expression);
        if (uThis.kind === SK.ThisKeyword && uRecv?.kind === SK.ThisKeyword) {
          isSameReceiver = true;
        } else if (
          uThis.kind === SK.Identifier &&
          uRecv?.kind === SK.Identifier &&
          uThis.text === uRecv.text
        ) {
          const sThis = resolveValueSymbolAtNode(uThis);
          if (sThis && sThis === resolveValueSymbolAtNode(uRecv)) isSameReceiver = true;
        }
      }
    }
    try {
      if (isUntypedCallableOrAny(fnType)) {
        if (!isNullishThis && !isSameReceiver) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        }
        return;
      }
      const fnArms: AnyNode[] = [];
      stripNullishArms(fnType, checker, fnArms);
      let hasUncheckedRepoSig = false;
      const explicitThisSigs: AnyNode[] = [];
      for (const fArm of fnArms) {
        for (const sig of (checker.getSignaturesOfType(fArm, SignatureKind.Call) ??
          []) as AnyNode[]) {
          const baseSig = sig.getTarget?.() ?? sig;
          const sDecl = sig.declaration ?? baseSig?.declaration;
          if (sDecl?.kind === SK.ArrowFunction) continue;
          if (sDecl && isBuiltinLibOnly([sDecl])) continue;
          if (sig.getThisParameter?.() || baseSig?.getThisParameter?.()) {
            explicitThisSigs.push(sig);
            continue;
          }
          hasUncheckedRepoSig = true;
        }
      }
      if (
        explicitThisSigs.length === 0 &&
        (!hasUncheckedRepoSig || isNullishThis || isSameReceiver)
      )
        return;
      const thisArgType = checker.getTypeAtLocation(thisArgExpr);
      for (const eSig of explicitThisSigs) {
        checkExprFlowToExplicitThis(thisArgExpr, thisArgType, eSig, callNode);
        if (globalHazardAlreadyFired()) return;
      }
      if (!hasUncheckedRepoSig || isNullishThis || isSameReceiver) return;
      if (thisArgType && isPurelyPrimitiveOrNullishType(thisArgType, checker)) return;
      if (
        !thisArgType ||
        (thisArgType.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.NonPrimitive |
            DEFERRED_TYPE_PARAM_FLAGS)) !==
          0 ||
        getSrcBridgeInfo(thisArgType, checker) !== null ||
        findForgedTargetCapability(thisArgType, [], false, checker) !== null
      ) {
        applyStdlibUncalledHazard('stdlib-global-obj', callNode);
      }
    } catch {
      applyStdlibUncalledHazard('stdlib-global-obj', callNode);
    }
  };

  const pendingStdlibCallNodes: AnyNode[] = [...work.dynamicCallNodes];
  const instCheckCallNodes: AnyNode[] = exState.repoHasConstrainedTypeParams
    ? [...work.dynamicCallNodes, ...work.taggedTemplateNodes]
    : [];
  const genericUnionCandCalls: AnyNode[] = [...work.dynamicCallNodes, ...work.taggedTemplateNodes];
  const isUnresolvedExternalImportSym = (sym: AnyNode): boolean => {
    if (!sym) return false;
    const sDecls = (sym.declarations ?? []) as AnyNode[];
    if (
      sDecls.length === 0 ||
      !sDecls.every(
        (h) =>
          h.kind === SK.ImportSpecifier ||
          h.kind === SK.ImportClause ||
          h.kind === SK.NamespaceImport ||
          h.kind === SK.ImportEqualsDeclaration,
      )
    ) {
      return false;
    }
    const extSpec = externalNpmImportDeclSpecs.get(`${sDecls[0]!.path}:${sDecls[0]!.index}`);
    if (extSpec === undefined) return false;
    if (ambientModuleSpecs.has(extSpec)) return false;
    if (ambientModuleSpecs.size > 0) {
      for (const pat of ambientModuleSpecs) {
        const starIdx = pat.indexOf('*');
        if (
          starIdx >= 0 &&
          extSpec.startsWith(pat.slice(0, starIdx)) &&
          extSpec.endsWith(pat.slice(starIdx + 1))
        ) {
          return false;
        }
      }
    }
    return true;
  };
  const isSyntacticUnresolvedExternalImportIdent = (identNode: AnyNode): boolean => {
    if (identNode?.kind !== SK.Identifier) return false;
    const sfPath = String((identNode.getSourceFile?.() ?? work.sf).path);
    const key = `${sfPath}\u0000${String(identNode.text ?? '')}`;
    if (nonImportDeclaredNamesByFile.has(key)) return false;
    const extSpec = unresolvedExternalImportByFileAndLocal.get(key);
    if (extSpec === undefined) return false;
    if (ambientModuleSpecs.has(extSpec)) return false;
    if (ambientModuleSpecs.size > 0) {
      for (const pat of ambientModuleSpecs) {
        const starIdx = pat.indexOf('*');
        if (
          starIdx >= 0 &&
          extSpec.startsWith(pat.slice(0, starIdx)) &&
          extSpec.endsWith(pat.slice(starIdx + 1))
        ) {
          return false;
        }
      }
    }
    return true;
  };
  const hasUnresolvedExternalImportRoot = (calleeExpr: AnyNode): boolean => {
    let cur = unwrapNoCast(calleeExpr);
    for (let steps = 0; cur && steps < 16; steps++) {
      if (
        cur.kind === SK.PropertyAccessExpression ||
        cur.kind === SK.ElementAccessExpression ||
        cur.kind === SK.CallExpression
      ) {
        cur = unwrapNoCast(cur.expression);
        continue;
      }
      break;
    }
    if (isSyntacticUnresolvedExternalImportIdent(cur)) return true;
    if (cur?.kind === SK.Identifier) {
      try {
        const sym = checker.getSymbolAtLocation(cur);
        if (sym && isUnresolvedExternalImportSym(sym)) return true;
      } catch {
        // Ignore optional cross-file import symbol lookup error.
      }
    }
    return false;
  };
  const MAX_TP_CONFLICT_CANDIDATES = 16;
  const bindTpIntoMap = (
    outMap: Map<number, AnyNode>,
    conflicts: Set<number>,
    tpId: number,
    instType: AnyNode | undefined,
    allCandidatesByTp?: Map<number, AnyNode[]>,
    conflictOverflowRef?: { overflow: boolean },
  ): void => {
    if (!instType || tpId === instType.id) return;
    if (allCandidatesByTp) {
      const list = allCandidatesByTp.get(tpId);
      if (!list) {
        allCandidatesByTp.set(tpId, [instType]);
      } else if (
        !list.some((x) => x === instType || (typeof x.id === 'number' && x.id === instType.id))
      ) {
        if (list.length >= MAX_TP_CONFLICT_CANDIDATES) {
          if (conflictOverflowRef) conflictOverflowRef.overflow = true;
        } else {
          list.push(instType);
        }
      }
    }
    if (conflicts.has(tpId)) return;
    const prev = outMap.get(tpId);
    if (!prev) {
      outMap.set(tpId, instType);
    } else if (prev !== instType && prev.id !== instType.id) {
      conflicts.add(tpId);
      outMap.delete(tpId);
    }
  };
  const matchTpBinding = (
    baseT: AnyNode | undefined,
    instT: AnyNode | undefined,
    targetTpIds: ReadonlySet<number> | null,
    outMap: Map<number, AnyNode>,
    conflicts: Set<number>,
    depth = 0,
    visitedPairs = new Set<string>(),
    instTpMap?: TpSubstMap | null,
    baseTpMap?: TpSubstMap | null,
    allCandidatesByTp?: Map<number, AnyNode[]>,
    conflictOverflowRef?: { overflow: boolean },
  ): void => {
    if (!baseT || !instT || depth > 10) return;
    const resInst = instTpMap ? (resolveTp(instT, instTpMap) ?? instT) : instT;
    if ((baseT.flags & TypeFlags.TypeParameter) !== 0) {
      if (!targetTpIds || targetTpIds.has(baseT.id)) {
        bindTpIntoMap(outMap, conflicts, baseT.id, resInst, allCandidatesByTp, conflictOverflowRef);
        return;
      }
    }
    const resBase =
      baseTpMap && (!targetTpIds || !targetTpIds.has(baseT.id))
        ? (resolveTp(baseT, baseTpMap) ?? baseT)
        : baseT;
    if (resBase === resInst || resBase.id === resInst.id) return;
    const bId = typeof resBase.id === 'number' ? resBase.id : -1;
    const iId = typeof resInst.id === 'number' ? resInst.id : -1;
    if (bId >= 0 && iId >= 0) {
      const pk = `${bId}:${iId}`;
      if (visitedPairs.has(pk)) return;
      visitedPairs.add(pk);
    }
    const matchMultiParts = (bParts: AnyNode[], iParts: AnyNode[]): void => {
      const bIdSet = new Set<number>(
        bParts.map((p) => (typeof p?.id === 'number' ? p.id : -1)).filter((id) => id >= 0),
      );
      const iIdSet = new Set<number>(
        iParts.map((p) => (typeof p?.id === 'number' ? p.id : -1)).filter((id) => id >= 0),
      );
      const remB = bParts.filter((p) => typeof p?.id !== 'number' || !iIdSet.has(p.id));
      const remI = iParts.filter((p) => typeof p?.id !== 'number' || !bIdSet.has(p.id));
      if (remB.length === 1 && remI.length === 1) {
        matchTpBinding(
          remB[0],
          remI[0],
          targetTpIds,
          outMap,
          conflicts,
          depth + 1,
          visitedPairs,
          instTpMap,
          baseTpMap,
          allCandidatesByTp,
          conflictOverflowRef,
        );
      } else if (
        remB.length > 0 &&
        remB.length === remI.length &&
        remB.every((p) => (p.flags & TypeFlags.TypeParameter) === 0)
      ) {
        for (let i = 0; i < remB.length; i++) {
          matchTpBinding(
            remB[i],
            remI[i],
            targetTpIds,
            outMap,
            conflicts,
            depth + 1,
            visitedPairs,
            instTpMap,
            baseTpMap,
            allCandidatesByTp,
            conflictOverflowRef,
          );
        }
      }
    };
    if ((resBase.flags & TypeFlags.Union) !== 0) {
      const bParts = typesOf(resBase);
      const bNonNull = bParts.filter((p) => (p.flags & NULLISH_FLAGS) === 0);
      if (bNonNull.length === 1 && bNonNull.length < bParts.length) {
        const iNonNull = checker.getNonNullableType?.(resInst) ?? resInst;
        matchTpBinding(
          bNonNull[0],
          iNonNull,
          targetTpIds,
          outMap,
          conflicts,
          depth + 1,
          visitedPairs,
          instTpMap,
          baseTpMap,
          allCandidatesByTp,
          conflictOverflowRef,
        );
        return;
      }
      if ((resInst.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) === 0) {
        const bNonPrim = bParts.filter((p) => (p.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) === 0);
        if (bNonPrim.length === 1) {
          if ((resInst.flags & TypeFlags.Union) === 0) {
            matchTpBinding(
              bNonPrim[0],
              resInst,
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
            return;
          }
          const iNonPrim = typesOf(resInst).filter(
            (p) => (p.flags & PURE_PRIMITIVE_OR_NULLISH_FLAGS) === 0,
          );
          if (iNonPrim.length === 1) {
            matchTpBinding(
              bNonPrim[0],
              iNonPrim[0],
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
            return;
          }
        }
      }
      if ((resInst.flags & TypeFlags.Union) !== 0) {
        matchMultiParts(bParts, typesOf(resInst));
      }
      return;
    }
    if (
      (resBase.flags & TypeFlags.Intersection) !== 0 &&
      (resInst.flags & TypeFlags.Intersection) !== 0
    ) {
      matchMultiParts(typesOf(resBase), typesOf(resInst));
      return;
    }
    if ((resBase.flags & TypeFlags.Object) === 0 || (resInst.flags & TypeFlags.Object) === 0)
      return;
    try {
      if (
        (resBase.isTypeReference?.() || isTupleOrTupleRef(resBase)) &&
        (resInst.isTypeReference?.() || isTupleOrTupleRef(resInst))
      ) {
        const bArgs = (checker.getTypeArguments?.(resBase) ?? []) as AnyNode[];
        const iArgs = (checker.getTypeArguments?.(resInst) ?? []) as AnyNode[];
        if (bArgs.length === iArgs.length) {
          for (let i = 0; i < bArgs.length; i++) {
            matchTpBinding(
              bArgs[i],
              iArgs[i],
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
          }
        }
      }
      if (
        (resBase.aliasTypeArguments?.length ?? 0) > 0 &&
        (resInst.aliasTypeArguments?.length ?? 0) > 0
      ) {
        const bArgs = (resBase.getAliasTypeArguments?.() ?? []) as AnyNode[];
        const iArgs = (resInst.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (bArgs.length === iArgs.length) {
          for (let i = 0; i < bArgs.length; i++) {
            matchTpBinding(
              bArgs[i],
              iArgs[i],
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
          }
        }
      }
      for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
        const bSigs = (checker.getSignaturesOfType(resBase, sigKind) ?? []) as AnyNode[];
        const iSigs = (checker.getSignaturesOfType(resInst, sigKind) ?? []) as AnyNode[];
        if (bSigs.length > 0 && bSigs.length === iSigs.length) {
          for (let si = 0; si < Math.min(bSigs.length, 32); si++) {
            const bs = bSigs[si]!;
            const is = iSigs[si]!;
            matchTpBinding(
              checker.getReturnTypeOfSignature(bs),
              checker.getReturnTypeOfSignature(is),
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
            const bTh = bs.getThisParameter?.();
            const iTh = is.getThisParameter?.();
            if (bTh && iTh) {
              matchTpBinding(
                checker.getTypeOfSymbol(bTh),
                checker.getTypeOfSymbol(iTh),
                targetTpIds,
                outMap,
                conflicts,
                depth + 1,
                visitedPairs,
                instTpMap,
                baseTpMap,
                allCandidatesByTp,
                conflictOverflowRef,
              );
            }
            const pairExp = getExpandedSignaturePairParams(bs, is, checker);
            if (!pairExp.overflow) {
              for (const [bPt, iPt] of pairExp.pairs) {
                matchTpBinding(
                  bPt,
                  iPt,
                  targetTpIds,
                  outMap,
                  conflicts,
                  depth + 1,
                  visitedPairs,
                  instTpMap,
                  baseTpMap,
                  allCandidatesByTp,
                  conflictOverflowRef,
                );
              }
              if (pairExp.aRestContainer && pairExp.bRestContainer) {
                matchTpBinding(
                  pairExp.aRestContainer,
                  pairExp.bRestContainer,
                  targetTpIds,
                  outMap,
                  conflicts,
                  depth + 1,
                  visitedPairs,
                  instTpMap,
                  baseTpMap,
                  allCandidatesByTp,
                  conflictOverflowRef,
                );
              }
            }
          }
        }
      }
      const bIdxList = (checker.getIndexInfosOfType?.(resBase) ?? []) as AnyNode[];
      const iIdxList = (checker.getIndexInfosOfType?.(resInst) ?? []) as AnyNode[];
      for (const bIdx of bIdxList) {
        const bKind =
          (bIdx?.keyType?.flags ?? 0) &
          (TypeFlags.NumberLike | TypeFlags.ESSymbolLike | TypeFlags.StringLike);
        for (const iIdx of iIdxList) {
          const iKind =
            (iIdx?.keyType?.flags ?? 0) &
            (TypeFlags.NumberLike | TypeFlags.ESSymbolLike | TypeFlags.StringLike);
          if (bKind === iKind) {
            matchTpBinding(
              bIdx?.valueType ?? bIdx?.type,
              iIdx?.valueType ?? iIdx?.type,
              targetTpIds,
              outMap,
              conflicts,
              depth + 1,
              visitedPairs,
              instTpMap,
              baseTpMap,
              allCandidatesByTp,
              conflictOverflowRef,
            );
          }
        }
      }
      const bProps = ((checker.getPropertiesOfType(resBase) ?? []) as AnyNode[])
        .filter((p) => !isBuiltinLibOnly((p.declarations ?? []) as AnyNode[]))
        .slice(0, 128);
      for (const bp of bProps) {
        const ip = getPropSymbolOfType(resInst, String(bp.name), checker);
        if (!ip) continue;
        matchTpBinding(
          checker.getTypeOfSymbol(bp),
          checker.getTypeOfSymbol(ip),
          targetTpIds,
          outMap,
          conflicts,
          depth + 1,
          visitedPairs,
          instTpMap,
          baseTpMap,
          allCandidatesByTp,
          conflictOverflowRef,
        );
      }
    } catch {
      // Keep exState.partial bindings collected so far.
    }
  };
  const matchSigTpBindings = (
    baseSig: AnyNode,
    instSig: AnyNode,
    targetTpIds: ReadonlySet<number> | null,
    instTpMap: TpSubstMap | null | undefined,
    baseTpMap: TpSubstMap | null | undefined,
    outMap: Map<number, AnyNode>,
    conflicts: Set<number>,
    allCandidatesByTp?: Map<number, AnyNode[]>,
    conflictOverflowRef?: { overflow: boolean },
  ): void => {
    const bThisSym = baseSig.getThisParameter?.();
    const iThisSym = instSig.getThisParameter?.();
    if (bThisSym && iThisSym) {
      matchTpBinding(
        checker.getTypeOfSymbol(bThisSym),
        checker.getTypeOfSymbol(iThisSym),
        targetTpIds,
        outMap,
        conflicts,
        0,
        new Set<string>(),
        instTpMap,
        baseTpMap,
        allCandidatesByTp,
        conflictOverflowRef,
      );
    }
    const pairExp = getExpandedSignaturePairParams(baseSig, instSig, checker);
    if (!pairExp.overflow) {
      for (const [bPt, iPt] of pairExp.pairs) {
        matchTpBinding(
          bPt,
          iPt,
          targetTpIds,
          outMap,
          conflicts,
          0,
          new Set<string>(),
          instTpMap,
          baseTpMap,
          allCandidatesByTp,
          conflictOverflowRef,
        );
      }
      if (pairExp.aRestContainer && pairExp.bRestContainer) {
        matchTpBinding(
          pairExp.aRestContainer,
          pairExp.bRestContainer,
          targetTpIds,
          outMap,
          conflicts,
          0,
          new Set<string>(),
          instTpMap,
          baseTpMap,
          allCandidatesByTp,
          conflictOverflowRef,
        );
      }
    }
    const retMap = new Map<number, AnyNode>();
    const retConflicts = new Set<number>();
    const retCands = allCandidatesByTp ? new Map<number, AnyNode[]>() : undefined;
    matchTpBinding(
      checker.getReturnTypeOfSignature(baseSig),
      checker.getReturnTypeOfSignature(instSig),
      targetTpIds,
      retMap,
      retConflicts,
      0,
      new Set<string>(),
      instTpMap,
      baseTpMap,
      retCands,
      conflictOverflowRef,
    );
    if (allCandidatesByTp && retCands) {
      for (const [tpId, rList] of retCands) {
        const existing = allCandidatesByTp.get(tpId);
        const usable =
          existing && existing.length > 0
            ? rList.filter(
                (c) =>
                  (c.flags &
                    (TypeFlags.Void | TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Never)) ===
                  0,
              )
            : rList;
        for (const rVal of usable) {
          bindTpIntoMap(outMap, conflicts, tpId, rVal, allCandidatesByTp, conflictOverflowRef);
        }
      }
    } else {
      for (const [tpId, rVal] of retMap) {
        if (!outMap.has(tpId) && !conflicts.has(tpId)) {
          outMap.set(tpId, rVal);
        }
      }
      for (const cId of retConflicts) {
        if (!outMap.has(cId)) conflicts.add(cId);
      }
    }
  };
  if (
    exState.repoHasGenericSetAccessor &&
    !buildPartialAlready &&
    exState.stringCode === 0 &&
    !globalHazardAlreadyFired()
  ) {
    let reachCacheForChecker = setAccessorReachCache.get(checker);
    if (!reachCacheForChecker) {
      reachCacheForChecker = new Map<number, boolean>();
      setAccessorReachCache.set(checker, reachCacheForChecker);
    }
    let symTpCacheForChecker = symTpMapCache.get(checker);
    if (!symTpCacheForChecker) {
      symTpCacheForChecker = new Map<number, TpSubstMap | null>();
      symTpMapCache.set(checker, symTpCacheForChecker);
    }
    let exprTpCacheForChecker = recoveredExprMapCache.get(checker);
    if (!exprTpCacheForChecker) {
      exprTpCacheForChecker = new WeakMap<object, TpSubstMap | null>();
      recoveredExprMapCache.set(checker, exprTpCacheForChecker);
    }
    const recordOwnerTpMap = (
      ownerType: AnyNode | undefined,
      newMap: TpSubstMap | null | undefined,
    ): boolean => {
      if (
        !ownerType ||
        typeof ownerType.id !== 'number' ||
        ownerType.id < 0 ||
        !newMap ||
        newMap.size === 0
      ) {
        return false;
      }
      let cacheForChecker = ownerTpMapCache.get(checker);
      if (!cacheForChecker) {
        cacheForChecker = new Map<number, TpSubstMap | null>();
        ownerTpMapCache.set(checker, cacheForChecker);
      }
      let conflictsForChecker = tpMapConflictCache.get(checker);
      if (!conflictsForChecker) {
        conflictsForChecker = new Map<number, Set<number>>();
        tpMapConflictCache.set(checker, conflictsForChecker);
      }
      const oid = ownerType.id;
      let conflicts = conflictsForChecker.get(oid);
      const prev = cacheForChecker.get(oid);
      const merged = new Map<number, AnyNode>();
      if (prev) {
        for (const [k, v] of prev) {
          if (!conflicts?.has(k)) merged.set(k, v);
        }
      }
      let changed = prev === undefined;
      for (const [k, v] of newMap) {
        if (!v || k === v.id || conflicts?.has(k)) continue;
        const ex = merged.get(k);
        if (!ex) {
          merged.set(k, v);
          changed = true;
        } else if (ex !== v && ex.id !== v.id) {
          if (!conflicts) {
            conflicts = new Set<number>();
            conflictsForChecker.set(oid, conflicts);
          }
          conflicts.add(k);
          merged.delete(k);
          changed = true;
        }
      }
      if (!changed) return false;
      const nextVal: TpSubstMap | null = merged.size > 0 ? merged : null;
      if (cacheForChecker.size < 32_000 || prev !== undefined) {
        cacheForChecker.set(oid, nextVal);
      }
      const setCache = setWriteEntriesCache.get(checker);
      if (setCache) {
        const prefix = `${oid}:`;
        for (const key of [...setCache.keys()]) {
          if (key.startsWith(prefix)) setCache.delete(key);
        }
      }
      srcBridgeCache.delete(oid);
      dstReexposureCandCache.delete(oid);
      mutSlotCache.delete(oid);
      const pat = `${oid}:`;
      for (const ak of [...anyVarianceForgeIgnCache.keys()]) {
        if (ak.startsWith(pat)) anyVarianceForgeIgnCache.delete(ak);
      }
      for (const ck of [...dstReexposureCandIgnCache.keys()]) {
        if (ck.startsWith(pat)) dstReexposureCandIgnCache.delete(ck);
      }
      if (prev !== undefined) {
        const patMid = `:${oid}:`;
        for (const ek of [...erasedPairCache.keys()]) {
          if (ek.startsWith(pat) || ek.includes(patMid)) erasedPairCache.delete(ek);
        }
        for (const rk of [...reexposurePairCache.keys()]) {
          if (rk.startsWith(pat) || rk.includes(patMid)) reexposurePairCache.delete(rk);
        }
      }
      return true;
    };
    const computeTypeHasRepoSetAccessor = (
      given: AnyNode | undefined,
      depth = 0,
      inProgress = new Set<number>(),
    ): { reach: boolean; hitCycle: boolean } => {
      const t =
        given && (given.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0
          ? effective(given, checker)
          : given;
      if (!t || isPurelyPrimitiveOrNullishType(t, checker))
        return { reach: false, hitCycle: false };
      if ((t.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || depth > 10) {
        return { reach: false, hitCycle: false };
      }
      const tid = typeof t.id === 'number' ? t.id : -1;
      if (tid >= 0) {
        const hit = reachCacheForChecker!.get(tid);
        if (hit !== undefined) return { reach: hit, hitCycle: false };
        if (inProgress.has(tid)) return { reach: false, hitCycle: true };
        inProgress.add(tid);
      }
      let reach = false;
      let sawCycle = false;
      const finishReach = (r: boolean): { reach: boolean; hitCycle: boolean } => {
        if (tid >= 0) {
          inProgress.delete(tid);
          if ((r || !sawCycle || inProgress.size === 0) && reachCacheForChecker!.size < 32_000) {
            reachCacheForChecker!.set(tid, r);
          }
        }
        return { reach: r, hitCycle: sawCycle };
      };
      try {
        if ((t.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
          for (const part of typesOf(t)) {
            const sub = computeTypeHasRepoSetAccessor(part, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) return finishReach(true);
          }
          return finishReach(false);
        }
        if ((t.flags & TypeFlags.Object) === 0) return finishReach(false);
        const tSym = t.getSymbol?.();
        const isBuiltinT = Boolean(
          tSym &&
            isBuiltinLibOnly((tSym.declarations ?? []) as AnyNode[]) &&
            ((tSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const isParamBuiltinT = isBuiltinT && !isUnparameterizedBuiltinInterface(t, checker);
        if (isBuiltinT && !isParamBuiltinT) return finishReach(false);
        if (t.isTypeReference?.() || isTupleOrTupleRef(t)) {
          for (const ta of (checker.getTypeArguments?.(t) ?? []) as AnyNode[]) {
            const sub = computeTypeHasRepoSetAccessor(ta, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) return finishReach(true);
          }
        }
        if ((t.aliasTypeArguments?.length ?? 0) > 0) {
          for (const aa of (t.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
            const sub = computeTypeHasRepoSetAccessor(aa, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) return finishReach(true);
          }
        }
        if (!isBuiltinT && t.isClassOrInterface?.() && checker.getBaseTypes) {
          for (const b of (checker.getBaseTypes(t) ?? []) as AnyNode[]) {
            const sub = computeTypeHasRepoSetAccessor(b, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) return finishReach(true);
          }
        }
        const bGroup =
          isBuiltinT && tSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(tSym.name))
            ? builtinContainerGroup(String(tSym.name))
            : null;
        if (isParamBuiltinT && bGroup !== null) return finishReach(false);
        if (typeHasCallOrConstruct(t, checker)) {
          for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
            const sigs = (checker.getSignaturesOfType(t, sigKind) ?? []) as AnyNode[];
            for (const sig of sigs.slice(0, 32)) {
              const ret = checker.getReturnTypeOfSignature(sig);
              if (ret) {
                const sub = computeTypeHasRepoSetAccessor(ret, depth + 1, inProgress);
                if (sub.hitCycle) sawCycle = true;
                if (sub.reach) return finishReach(true);
              }
            }
          }
        }
        for (const idxInfo of (checker.getIndexInfosOfType?.(t) ?? []) as AnyNode[]) {
          const iv = idxInfo?.valueType ?? idxInfo?.type;
          const sub = computeTypeHasRepoSetAccessor(iv, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.reach) return finishReach(true);
        }
        const props = (checker.getPropertiesOfType(t) ?? []) as AnyNode[];
        const candProps = props.filter((p) => {
          if (
            ((p.flags ?? 0) & SymbolFlags.SetAccessor) !== 0 &&
            !isBuiltinLibOnly((p.declarations ?? []) as AnyNode[])
          ) {
            reach = true;
            return true;
          }
          return !isBuiltinLibOnly((p.declarations ?? []) as AnyNode[]);
        });
        if (reach) return finishReach(true);
        if (candProps.length > 0) {
          const pTypes = safeBatchSymbolTypes(checker, candProps.slice(0, 512));
          for (const pt of pTypes) {
            const sub = computeTypeHasRepoSetAccessor(pt, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.reach) return finishReach(true);
          }
        }
      } catch {
        return finishReach(false);
      }
      return finishReach(reach);
    };
    const typeHasRepoSetAccessor = (given: AnyNode | undefined): boolean =>
      computeTypeHasRepoSetAccessor(given, 0, new Set<number>()).reach;
    const propagateTpMapToTypeTree = (
      rootType: AnyNode | undefined,
      tpMap: TpSubstMap | null | undefined,
      depth = 0,
      visited = new Set<number>(),
    ): void => {
      if (!rootType || !tpMap || tpMap.size === 0 || depth > 10) return;
      if ((rootType.flags & (TypeFlags.Object | TypeFlags.Intersection | TypeFlags.Union)) === 0)
        return;
      if (!typeHasRepoSetAccessor(rootType)) return;
      const rid = typeof rootType.id === 'number' ? rootType.id : -1;
      if (rid >= 0) {
        if (visited.has(rid)) return;
        visited.add(rid);
      }
      if ((rootType.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
        const ownerExisting = collectOwnerTpMap(rootType, checker);
        const effMap = ownerExisting ? mergeTpMaps(ownerExisting, tpMap) : tpMap;
        recordOwnerTpMap(rootType, effMap);
      }
      try {
        if ((rootType.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
          for (const part of typesOf(rootType)) {
            propagateTpMapToTypeTree(part, tpMap, depth + 1, visited);
          }
          return;
        }
        const rSym = rootType.getSymbol?.();
        const isBuiltinR = Boolean(
          rSym &&
            isBuiltinLibOnly((rSym.declarations ?? []) as AnyNode[]) &&
            ((rSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const isParamBuiltinR = isBuiltinR && !isUnparameterizedBuiltinInterface(rootType, checker);
        if (isBuiltinR && !isParamBuiltinR) return;
        if (rootType.isTypeReference?.() || isTupleOrTupleRef(rootType)) {
          for (const ta of (checker.getTypeArguments?.(rootType) ?? []) as AnyNode[]) {
            propagateTpMapToTypeTree(ta, tpMap, depth + 1, visited);
          }
        }
        if ((rootType.aliasTypeArguments?.length ?? 0) > 0) {
          for (const aa of (rootType.getAliasTypeArguments?.() ?? []) as AnyNode[]) {
            propagateTpMapToTypeTree(aa, tpMap, depth + 1, visited);
          }
        }
        const bGroup =
          isBuiltinR && rSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(rSym.name))
            ? builtinContainerGroup(String(rSym.name))
            : null;
        if (isParamBuiltinR && bGroup !== null) return;
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          for (const sig of (
            (checker.getSignaturesOfType(rootType, sigKind) ?? []) as AnyNode[]
          ).slice(0, 32)) {
            propagateTpMapToTypeTree(
              checker.getReturnTypeOfSignature(sig),
              tpMap,
              depth + 1,
              visited,
            );
          }
        }
        for (const idxInfo of (checker.getIndexInfosOfType?.(rootType) ?? []) as AnyNode[]) {
          propagateTpMapToTypeTree(idxInfo?.valueType ?? idxInfo?.type, tpMap, depth + 1, visited);
        }
        const candProps = ((checker.getPropertiesOfType(rootType) ?? []) as AnyNode[])
          .filter((p) => !isBuiltinLibOnly((p.declarations ?? []) as AnyNode[]))
          .slice(0, 256);
        if (candProps.length > 0) {
          const pTypes = safeBatchSymbolTypes(checker, candProps);
          for (const pt of pTypes) {
            propagateTpMapToTypeTree(pt, tpMap, depth + 1, visited);
          }
        }
      } catch {
        // Keep exState.partial type-tree propagation completed so far.
      }
    };
    const inferCallSiteOwnTpMap = (siteNode: AnyNode): TpSubstMap | null => {
      try {
        const sig = getResolvedSig(siteNode, checker);
        if (!sig) return null;
        const baseSig = sig.getTarget?.() ?? sig;
        const hasExplicitTa = (siteNode.typeArguments?.length ?? 0) > 0;
        const baseTpLen = baseSig?.typeParameters?.length ?? 0;
        if (!hasExplicitTa && sig === baseSig && baseTpLen === 0) return null;
        const outMap = new Map<number, AnyNode>();
        const conflicts = new Set<number>();
        const baseTps = (baseTpLen > 0 ? (baseSig.getTypeParameters?.() ?? []) : []) as AnyNode[];
        const targetTpIds = new Set<number>(
          baseTps.map((t) => t?.id).filter((id): id is number => typeof id === 'number'),
        );
        const rawDeclH = baseSig?.declaration ?? sig?.declaration;
        let tpDecls: AnyNode[] = [];
        if (rawDeclH && String(rawDeclH.path ?? '').startsWith(`${VROOT}/`)) {
          const dNode = typeof rawDeclH.resolve === 'function' ? rawDeclH.resolve() : rawDeclH;
          const ownerDecl = dNode?.kind === SK.Constructor ? dNode.parent : dNode;
          tpDecls = (ownerDecl?.typeParameters ?? []) as AnyNode[];
          for (const td of tpDecls) {
            const tpType = checker.getTypeAtLocation(td);
            if (tpType && typeof tpType.id === 'number') targetTpIds.add(tpType.id);
          }
        }
        const explicitTaNodes = (siteNode.typeArguments ?? []) as AnyNode[];
        for (let i = 0; i < explicitTaNodes.length; i++) {
          const taType = checker.getTypeFromTypeNode(explicitTaNodes[i]!);
          const tpObj =
            baseTps[i] ?? (tpDecls[i] ? checker.getTypeAtLocation(tpDecls[i]!) : undefined);
          if (tpObj && typeof tpObj.id === 'number')
            bindTpIntoMap(outMap, conflicts, tpObj.id, taType);
        }
        for (let i = explicitTaNodes.length; i < tpDecls.length; i++) {
          const defNode = tpDecls[i]?.defaultType ?? tpDecls[i]?.default;
          if (!defNode) continue;
          const defType = checker.getTypeFromTypeNode(defNode);
          const tpObj = baseTps[i] ?? checker.getTypeAtLocation(tpDecls[i]!);
          if (tpObj && typeof tpObj.id === 'number')
            bindTpIntoMap(outMap, conflicts, tpObj.id, defType);
        }
        if (sig !== baseSig) {
          const effTargetIds = targetTpIds.size > 0 ? targetTpIds : null;
          matchSigTpBindings(baseSig, sig, effTargetIds, null, null, outMap, conflicts);
        }
        return outMap.size > 0 ? outMap : null;
      } catch {
        return null;
      }
    };
    const mergeRecoveredMaps = (
      a?: TpSubstMap | null,
      b?: TpSubstMap | null,
    ): TpSubstMap | null => {
      if (!a || a.size === 0) return b && b.size > 0 ? b : null;
      if (!b || b.size === 0) return a;
      const out = new Map<number, AnyNode>(a);
      for (const [k, v] of b) {
        const ex = out.get(k);
        if (!ex) out.set(k, v);
        else if (ex !== v && ex.id !== v.id) out.delete(k);
      }
      return out.size > 0 ? out : null;
    };
    const recoverExprTpMap = (
      rawExpr: AnyNode | undefined,
      depth = 0,
      seenSymIds = new Set<number>(),
    ): TpSubstMap | null => {
      if (!rawExpr || depth > 8) return null;
      const u = unwrapNoCast(rawExpr) ?? rawExpr;
      if (exprTpCacheForChecker!.has(u)) {
        return exprTpCacheForChecker!.get(u) ?? null;
      }
      exprTpCacheForChecker!.set(u, null);
      let recovered: TpSubstMap | null = null;
      try {
        if (u.kind === SK.AsExpression || u.kind === SK.TypeAssertionExpression) {
          recoverExprTpMap(u.expression, depth + 1, seenSymIds);
          return null;
        }
        if (
          u.kind === SK.CallExpression ||
          u.kind === SK.NewExpression ||
          u.kind === SK.TaggedTemplateExpression
        ) {
          const retT = checker.getTypeAtLocation(u);
          if (!typeHasRepoSetAccessor(retT)) return null;
          const rawCallee = u.kind === SK.TaggedTemplateExpression ? u.tag : u.expression;
          const calleeMap = recoverExprTpMap(rawCallee, depth + 1, seenSymIds);
          const calleeType = rawCallee ? checker.getTypeAtLocation(rawCallee) : undefined;
          const ownerCalleeMap = collectOwnerTpMap(calleeType, checker);
          const siteMap = inferCallSiteOwnTpMap(u);
          const retOwnerMap = collectOwnerTpMap(retT, checker);
          recovered = mergeRecoveredMaps(
            mergeRecoveredMaps(siteMap, retOwnerMap),
            mergeRecoveredMaps(calleeMap, ownerCalleeMap),
          );
          if (recovered) {
            propagateTpMapToTypeTree(retT, recovered);
          }
        } else if (u.kind === SK.JsxOpeningElement || u.kind === SK.JsxSelfClosingElement) {
          const jsxNode =
            u.kind === SK.JsxOpeningElement && u.parent?.kind === SK.JsxElement ? u.parent : u;
          const retT = checker.getTypeAtLocation(jsxNode);
          if (!typeHasRepoSetAccessor(retT)) return null;
          recovered = inferCallSiteOwnTpMap(u);
          if (recovered) {
            propagateTpMapToTypeTree(retT, recovered);
          }
        } else if (
          u.kind === SK.PropertyAccessExpression ||
          u.kind === SK.ElementAccessExpression
        ) {
          const propT = checker.getTypeAtLocation(u);
          if (!typeHasRepoSetAccessor(propT)) return null;
          const recvMap = recoverExprTpMap(u.expression, depth + 1, seenSymIds);
          const recvType = checker.getTypeAtLocation(u.expression);
          const recvOwnerMap = collectOwnerTpMap(recvType, checker);
          const propOwnerMap = collectOwnerTpMap(propT, checker);
          recovered = mergeRecoveredMaps(propOwnerMap, mergeRecoveredMaps(recvMap, recvOwnerMap));
          if (recovered) {
            propagateTpMapToTypeTree(propT, recovered);
          }
        } else if (u.kind === SK.Identifier || u.kind === SK.ShorthandPropertyAssignment) {
          const exprT = checker.getTypeAtLocation(u);
          if (!typeHasRepoSetAccessor(exprT)) return null;
          const idNode = u.kind === SK.ShorthandPropertyAssignment ? u.name : u;
          const vSym = idNode ? resolveValueSymbolAtNode(idNode) : undefined;
          const sid = typeof vSym?.id === 'number' ? vSym.id : -1;
          if (sid >= 0) {
            const symHit = symTpCacheForChecker!.get(sid);
            if (symHit !== undefined) {
              recovered = symHit;
            } else if (!seenSymIds.has(sid)) {
              seenSymIds.add(sid);
              let sMap: TpSubstMap | null = null;
              for (const h of (vSym.declarations ?? []) as AnyNode[]) {
                const dn = typeof h.resolve === 'function' ? h.resolve() : h;
                if (!dn) continue;
                if (
                  (dn.kind === SK.VariableDeclaration ||
                    dn.kind === SK.PropertyDeclaration ||
                    dn.kind === SK.Parameter) &&
                  dn.initializer
                ) {
                  const initMap = recoverExprTpMap(dn.initializer, depth + 1, seenSymIds);
                  sMap = mergeRecoveredMaps(sMap, initMap);
                } else if (dn.kind === SK.BindingElement) {
                  let bAnc = dn.parent;
                  for (let bd = 0; bAnc && bd < 6; bd++) {
                    if (bAnc.kind === SK.VariableDeclaration || bAnc.kind === SK.Parameter) {
                      if (bAnc.initializer) {
                        const initMap = recoverExprTpMap(bAnc.initializer, depth + 1, seenSymIds);
                        sMap = mergeRecoveredMaps(sMap, initMap);
                      }
                      break;
                    }
                    bAnc = bAnc.parent;
                  }
                }
              }
              if (symTpCacheForChecker!.size < 32_000) symTpCacheForChecker!.set(sid, sMap);
              recovered = sMap;
            }
          }
          const exprOwnerMap = collectOwnerTpMap(exprT, checker);
          const fullSymMap = mergeRecoveredMaps(exprOwnerMap, recovered);
          recovered = fullSymMap;
          const symDeclHasExplicitAnnotation = Boolean(
            vSym &&
              ((vSym.declarations ?? []) as AnyNode[]).some((h) => {
                const dn = typeof h.resolve === 'function' ? h.resolve() : h;
                return Boolean(dn?.type);
              }),
          );
          if (fullSymMap && !symDeclHasExplicitAnnotation) {
            propagateTpMapToTypeTree(exprT, fullSymMap);
          }
        } else if (u.kind === SK.AwaitExpression) {
          const exprT = checker.getTypeAtLocation(u);
          if (!typeHasRepoSetAccessor(exprT)) return null;
          const innerMap = recoverExprTpMap(u.expression, depth + 1, seenSymIds);
          const exprOwnerMap = collectOwnerTpMap(exprT, checker);
          recovered = mergeRecoveredMaps(exprOwnerMap, innerMap);
          if (recovered) {
            propagateTpMapToTypeTree(exprT, recovered);
          }
        } else if (u.kind === SK.ConditionalExpression) {
          recoverExprTpMap(u.whenTrue, depth + 1, seenSymIds);
          recoverExprTpMap(u.whenFalse, depth + 1, seenSymIds);
        } else if (u.kind === SK.BinaryExpression) {
          const op = u.operatorToken?.kind as number | undefined;
          if (op !== undefined && VALUE_ASSIGN_OPS.has(op)) {
            recoverExprTpMap(u.right, depth + 1, seenSymIds);
          } else if (
            op === SK.BarBarToken ||
            op === SK.QuestionQuestionToken ||
            op === SK.AmpersandAmpersandToken ||
            op === SK.CommaToken
          ) {
            recoverExprTpMap(u.left, depth + 1, seenSymIds);
            recoverExprTpMap(u.right, depth + 1, seenSymIds);
          }
        } else if (u.kind === SK.ObjectLiteralExpression) {
          if (!typeHasRepoSetAccessor(checker.getTypeAtLocation(u))) return null;
          for (const pr of ((u.properties ?? []) as AnyNode[]).slice(0, 128)) {
            if (pr.kind === SK.PropertyAssignment && pr.initializer)
              recoverExprTpMap(pr.initializer, depth + 1, seenSymIds);
            else if (pr.kind === SK.ShorthandPropertyAssignment && pr.name)
              recoverExprTpMap(pr.name, depth + 1, seenSymIds);
            else if (pr.kind === SK.SpreadAssignment && pr.expression)
              recoverExprTpMap(pr.expression, depth + 1, seenSymIds);
          }
        } else if (u.kind === SK.ArrayLiteralExpression) {
          if (!typeHasRepoSetAccessor(checker.getTypeAtLocation(u))) return null;
          for (const el of ((u.elements ?? []) as AnyNode[]).slice(0, 128)) {
            const innerEl = el.kind === SK.SpreadElement ? el.expression : el;
            if (innerEl) recoverExprTpMap(innerEl, depth + 1, seenSymIds);
          }
        }
      } catch {
        // Ignore optional expression tpMap recovery error.
      }
      exprTpCacheForChecker!.set(u, recovered);
      return recovered;
    };
    for (const cn of work.callNodes) if (cn) recoverExprTpMap(cn);
    for (const dn of work.dynamicCallNodes) recoverExprTpMap(dn);
    for (const tt of work.taggedTemplateNodes) recoverExprTpMap(tt);
    for (const jn of work.jsxCompNodes) recoverExprTpMap(jn);
    for (const item of work.stdlibWideningNodes) recoverExprTpMap(item.expr);
    for (const en of work.escapedStdlibExprNodes) recoverExprTpMap(en);
    for (const cn of work.contextNodes) recoverExprTpMap(cn);
    for (const jn of work.jsxSpreadNodes) recoverExprTpMap(jn.expr);
    for (const fn of work.forOfAssignNodes) recoverExprTpMap(fn.rhs);
    for (const ec of work.evolvingWriteCands) recoverExprTpMap(ec.rhsExpr);
    for (const hw of work.heapSlotWrites) {
      if (hw.containerExpr) recoverExprTpMap(hw.containerExpr);
      for (const ve of hw.valueExprs) recoverExprTpMap(ve);
    }
    for (const cn of work.computedNodes) recoverExprTpMap(cn);
    for (const gn of work.globalEnumNodes) recoverExprTpMap(gn);
    for (const mr of work.stdlibMemberReads) recoverExprTpMap(mr.receiverExpr);
    for (const dr of work.stdlibDestructReads) recoverExprTpMap(dr.srcExpr);
    for (const um of work.uncalledMutatorReads) recoverExprTpMap(um.receiverExpr);
    for (const uf of work.uncalledFnProtoReads) recoverExprTpMap(uf.receiverExpr);
    for (const et of work.explicitThisAccessorSites) recoverExprTpMap(et.receiverExpr);
    for (const ex of work.exportedValueNodes) recoverExprTpMap(ex);
  }
  const eligibleMembersCache = getOrCreateCheckerMap<
    string,
    { entries: { type: AnyNode; isMutableData: boolean }[]; types: AnyNode[]; overflow: boolean }
  >(eligibleMembersCacheByChecker, checker);
  const structuralNestedUnionCache = getOrCreateCheckerMap<
    string,
    { targets: AnyNode[]; overflow: boolean }
  >(structuralNestedUnionCacheByChecker, checker);
  const canContraFlipCache = getOrCreateCheckerMap<number, boolean>(
    canContraFlipCacheByChecker,
    checker,
  );
  const contraEntryCache = getOrCreateCheckerMap<
    number,
    { leaves: AnyNode[]; maxRelDepth: number; overflow: boolean }
  >(contraEntryCacheByChecker, checker);
  const typeContainsAnyTpCache = getOrCreateCheckerMap<number, boolean>(
    typeContainsAnyTpCacheByChecker,
    checker,
  );
  const callableParamUnionCache = getOrCreateCheckerMap<
    string,
    { targets: AnyNode[]; overflow: boolean }
  >(callableParamUnionCacheByChecker, checker);
  const sigInstEvalCache = getOrCreateCheckerMap<string, ErasedFlowResult>(
    sigInstEvalCacheByChecker,
    checker,
  );
  const symHasGenDeclCache = getOrCreateCheckerMap<number, boolean>(
    symHasGenDeclCacheByChecker,
    checker,
  );
  const recordErasedFlowFlags = (res: ErasedFlowResult, siteNode: AnyNode): void => {
    if (res.hazard) return;
    if (res.sawMutCov && !exState.projectCovariantMutableOpaqueSite) {
      exState.projectCovariantMutableOpaqueSite = { path: work.path, line: at(siteNode) };
    }
    if (res.sawWidthDrop && !exState.projectDroppedWidthCapSite) {
      exState.projectDroppedWidthCapSite = { path: work.path, line: at(siteNode) };
    }
    if (res.sawReexposeCap && !exState.projectReexposedWidthCapSite) {
      exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
    }
  };
  const recordOrFireLateRes = (res: ErasedFlowResult, siteNode: AnyNode): boolean => {
    if (res.hazard) {
      applyStdlibUncalledHazard(res.hazard, siteNode);
      return true;
    }
    recordErasedFlowFlags(res, siteNode);
    return false;
  };
  const mergeErasedFlowRes = (acc: ErasedFlowResult, next: ErasedFlowResult): ErasedFlowResult => ({
    hazard: acc.hazard ?? next.hazard,
    sawMutCov: acc.sawMutCov || next.sawMutCov,
    ...(acc.sawWidthDrop || next.sawWidthDrop ? { sawWidthDrop: true } : {}),
    ...(acc.sawReexposeCap || next.sawReexposeCap ? { sawReexposeCap: true } : {}),
  });
  const resolveUnaliasedSym = (rawSym: AnyNode): AnyNode => {
    if (!rawSym) return null;
    if ((rawSym.flags & SymbolFlags.Alias) !== 0) {
      try {
        return checker.getAliasedSymbol(rawSym) ?? rawSym;
      } catch {
        return rawSym;
      }
    }
    return rawSym;
  };
  const collectConstrainedTpDeclsFromSym = (rawSym: AnyNode): AnyNode[] | null => {
    const sym = resolveUnaliasedSym(rawSym);
    if (!sym) return null;
    const sDecls = (sym.declarations ?? []) as AnyNode[];
    if (sDecls.length === 0 || isBuiltinLibOnly(sDecls)) return null;
    const symId = typeof sym.id === 'number' && sym.id > 0 ? sym.id : 0;
    if (symId > 0 && symHasConstrainedTpCache.get(symId) === false) {
      return null;
    }
    let foundDecls: AnyNode[] | null = null;
    for (const h of sDecls) {
      if (!String(h.path).startsWith(`${VROOT}/`)) continue;
      const dNode = typeof h.resolve === 'function' ? h.resolve() : h;
      const tps = (dNode?.typeParameters ?? []) as AnyNode[];
      if (tps.length > 0 && tps.some((tp) => Boolean(tp?.constraint))) {
        foundDecls = tps;
        break;
      }
    }
    if (symId > 0) symHasConstrainedTpCache.set(symId, foundDecls !== null);
    return foundDecls;
  };
  const extractTpDeclsFromSigDecl = (sDeclH: AnyNode): AnyNode[] | null => {
    if (!sDeclH || !String(sDeclH.path ?? '').startsWith(`${VROOT}/`)) return null;
    const dNode = typeof sDeclH.resolve === 'function' ? sDeclH.resolve() : sDeclH;
    const ownerNode = dNode?.kind === SK.Constructor ? dNode.parent : dNode;
    const tps = (ownerNode?.typeParameters ?? []) as AnyNode[];
    return tps.length > 0 && tps.some((tp) => Boolean(tp?.constraint)) ? tps : null;
  };
  const buildSiblingTpMap = (
    tpDecls: AnyNode[],
    instArgs: AnyNode[],
    siblingTpTypes?: AnyNode[] | null,
  ): { sibTypes: AnyNode[]; tpMap: TpSubstMap | null } => {
    const sibTypes = siblingTpTypes ?? tpDecls.map((tp) => checker.getTypeAtLocation(tp));
    const map = new Map<number, AnyNode>();
    const lim = Math.min(sibTypes.length, instArgs.length);
    for (let j = 0; j < lim; j++) {
      const tp = sibTypes[j];
      const ia = instArgs[j];
      if (tp && typeof tp.id === 'number' && ia) map.set(tp.id, ia);
    }
    return { sibTypes, tpMap: map.size > 0 ? map : null };
  };
  const evalTypeArgAgainstConstraint = (
    argType: AnyNode | undefined,
    constraintType: AnyNode | undefined,
    cTpMap: TpSubstMap | null | undefined,
    depth: number,
    activePairs: Set<string>,
    aTpMap?: TpSubstMap | null,
  ): ErasedFlowResult => {
    let resAcc: ErasedFlowResult = { hazard: null, sawMutCov: false };
    const effArgType = argType ? (resolveTp(argType, aTpMap) ?? argType) : undefined;
    if (!effArgType || !constraintType) return resAcc;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false };
    }
    const argSk = classifyStdlibType(effArgType, false, checker);
    if (argSk) {
      if (!isStdlibRootKind(argSk) || !preservesStdlibRoot(constraintType, argSk, checker)) {
        resAcc.hazard = argSk;
      }
      return resAcc;
    }
    const effArgConstraint =
      (effArgType.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0
        ? effectiveWithTp(effArgType, checker, aTpMap)
        : effArgType;
    if (
      (effArgType.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
      !effArgConstraint ||
      (effArgConstraint.flags & TypeFlags.Unknown) !== 0
    ) {
      if ((constraintType.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
        const forged = findForgedTargetCapability(constraintType, [], false, checker, cTpMap);
        if (forged) resAcc.hazard = forged;
      }
      return resAcc;
    }
    if ((effArgType.flags & SHAPED_OR_DEFERRED) === 0) return resAcc;
    const argBridge = getSrcBridgeInfo(effArgType, checker, aTpMap);
    if (argBridge?.predHazard) {
      resAcc.hazard = argBridge.predHazard;
      return resAcc;
    }
    if (argBridge) {
      const needsGen =
        argBridge.hasNonAnyBridge ||
        argBridge.hasMutSlotCap ||
        argBridge.hasAnyBridge ||
        argBridge.hasRepoPred;
      const needsCall =
        argBridge.hasCallableCap && typeMayReachCustomCallApplyBind(constraintType, checker);
      if (needsGen || needsCall || typeHasGenericCallableSig(effArgType, checker)) {
        const ef = findErasedFlow(
          effArgType,
          constraintType,
          checker,
          depth,
          activePairs,
          false,
          false,
          aTpMap,
          cTpMap,
        );
        resAcc = mergeErasedFlowRes(resAcc, ef);
        if (resAcc.hazard) return resAcc;
        if (argBridge.hasRepoPred) {
          const pHaz = checkContextualPredTarget(constraintType, checker);
          if (pHaz) {
            resAcc.hazard = pHaz;
            return resAcc;
          }
        }
      }
    }
    if (
      (effArgType.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
      0
    ) {
      const rRes = inspectPairReexposure(
        effArgType,
        constraintType,
        false,
        null,
        depth,
        activePairs,
        undefined,
        aTpMap,
        cTpMap,
      );
      if (rRes.reexposesCap) resAcc.sawReexposeCap = true;
      if (rRes.hazard) resAcc.hazard = rRes.hazard;
    }
    return resAcc;
  };
  const checkTypeArgAgainstConstraint = (
    argType: AnyNode | undefined,
    constraintType: AnyNode | undefined,
    siteNode: AnyNode,
    cTpMap?: TpSubstMap | null,
  ): void => {
    if (!argType || !constraintType || globalHazardAlreadyFired()) return;
    const res = evalTypeArgAgainstConstraint(argType, constraintType, cTpMap, 0, new Set<string>());
    recordErasedFlowFlags(res, siteNode);
    if (res.hazard) applyStdlibUncalledHazard(res.hazard, siteNode);
  };
  const validateArgsAgainstTpDecls = (
    instArgs: AnyNode[],
    tpDecls: AnyNode[],
    siteNode: AnyNode,
    argSiteNodes?: AnyNode[],
  ): void => {
    let siblingTpTypes: AnyNode[] | null = null;
    let siblingTpMap: TpSubstMap | null | undefined;
    const limit = Math.min(instArgs.length, tpDecls.length);
    for (let k = 0; k < limit; k++) {
      if (globalHazardAlreadyFired()) break;
      const tpDecl = tpDecls[k];
      if (!tpDecl?.constraint) continue;
      if (siblingTpMap === undefined) {
        const built = buildSiblingTpMap(tpDecls, instArgs);
        siblingTpTypes = built.sibTypes;
        siblingTpMap = built.tpMap;
      }
      let cType = checker.getTypeFromTypeNode(tpDecl.constraint);
      if (cType && (cType.flags & TypeFlags.TypeParameter) !== 0 && siblingTpTypes) {
        const sibIdx = siblingTpTypes.indexOf(cType);
        cType = sibIdx >= 0 && instArgs[sibIdx] ? instArgs[sibIdx] : effective(cType, checker);
      }
      checkTypeArgAgainstConstraint(
        instArgs[k],
        cType,
        argSiteNodes?.[k] ?? siteNode,
        siblingTpMap,
      );
    }
  };
  const isUnparamBuiltinNamespace = (given: AnyNode): boolean => {
    if (!given || (given.flags & TypeFlags.Object) === 0) return false;
    if (given.isTypeReference?.() || (given.aliasTypeArguments?.length ?? 0) > 0) return false;
    const sym = given.getSymbol?.();
    if (!sym || (sym.flags & SymbolFlags.ValueModule) === 0) return false;
    const decls = (sym.declarations ?? []) as AnyNode[];
    return isBuiltinLibOnly(decls) || (String(sym.name) === 'globalThis' && decls.length === 0);
  };
  const getEligibleMemberEntriesForTraversal = (
    given: AnyNode,
    isBuiltinG: boolean,
    isParamBuiltin: boolean,
    onOverflow?: () => void,
  ): { type: AnyNode; isMutableData: boolean }[] => {
    const allowInheritedBuiltinProps = isParamBuiltin || !isBuiltinG;
    if (!allowInheritedBuiltinProps) return [];
    const gid = typeof given.id === 'number' ? given.id : -1;
    const mKey = gid >= 0 ? `${gid}:${isBuiltinG ? 1 : 0}:${isParamBuiltin ? 1 : 0}` : '';
    if (mKey) {
      const hit = eligibleMembersCache.get(mKey);
      if (hit !== undefined) {
        if (hit.overflow) onOverflow?.();
        return hit.entries;
      }
    }
    const skipAllBuiltinMembers = isUnparamBuiltinNamespace(given);
    const gProps = (checker.getPropertiesOfType(given) ?? []) as AnyNode[];
    const candSyms: AnyNode[] = [];
    for (const pSym of gProps) {
      const pName = String(pSym.name);
      const symIsBuiltin = isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
      if (
        symIsBuiltin &&
        (skipAllBuiltinMembers ||
          BUILTIN_UNIVERSAL_SKIP_PROPS.has(pName) ||
          BUILTIN_FUNCTION_SKIP_PROPS.has(pName) ||
          pName.startsWith('__@hasInstance'))
      ) {
        continue;
      }
      candSyms.push(pSym);
    }
    if (candSyms.length > 2048) {
      if (mKey && eligibleMembersCache.size < 16_000) {
        eligibleMembersCache.set(mKey, { entries: [], types: [], overflow: true });
      }
      onOverflow?.();
      return [];
    }
    if (candSyms.length === 0) {
      if (mKey && eligibleMembersCache.size < 16_000) {
        eligibleMembersCache.set(mKey, { entries: [], types: [], overflow: false });
      }
      return [];
    }
    const pTypes = safeBatchSymbolTypes(checker, candSyms);
    const outEntries: { type: AnyNode; isMutableData: boolean }[] = [];
    const outTypes: AnyNode[] = [];
    let hitOv = false;
    for (let pi = 0; pi < candSyms.length; pi++) {
      const pSym = candSyms[pi]!;
      const pt = pTypes[pi];
      if (!pt || isPurelyPrimitiveOrNullishType(pt, checker)) continue;
      const pFlags = (pSym.flags ?? 0) as number;
      const isMutableData =
        (pFlags & SymbolFlags.Method) === 0 &&
        (pFlags & (SymbolFlags.GetAccessor | SymbolFlags.SetAccessor)) === 0 &&
        !propSymIsReadonlyFast(pSym);
      outEntries.push({ type: pt, isMutableData });
      outTypes.push(pt);
      if (outTypes.length > MAX_UNION_MEMBERS) {
        hitOv = true;
        onOverflow?.();
        break;
      }
    }
    if (mKey && eligibleMembersCache.size < 16_000) {
      eligibleMembersCache.set(mKey, { entries: outEntries, types: outTypes, overflow: hitOv });
    }
    return outEntries;
  };
  const getEligibleMemberTypesForTraversal = (
    given: AnyNode,
    isBuiltinG: boolean,
    isParamBuiltin: boolean,
    onOverflow?: () => void,
  ): AnyNode[] => {
    const allowInheritedBuiltinProps = isParamBuiltin || !isBuiltinG;
    if (!allowInheritedBuiltinProps) return [];
    const gid = typeof given.id === 'number' ? given.id : -1;
    const mKey = gid >= 0 ? `${gid}:${isBuiltinG ? 1 : 0}:${isParamBuiltin ? 1 : 0}` : '';
    if (mKey) {
      const hit = eligibleMembersCache.get(mKey);
      if (hit !== undefined) {
        if (hit.overflow) onOverflow?.();
        return hit.types;
      }
    }
    getEligibleMemberEntriesForTraversal(given, isBuiltinG, isParamBuiltin, onOverflow);
    return mKey ? (eligibleMembersCache.get(mKey)?.types ?? []) : [];
  };
  const typeContainsAnyDeferredTp = (
    given: AnyNode | undefined,
    tpIds: ReadonlySet<number> | null,
    depth = 0,
    visited = new Set<number>(),
    onOverflow?: () => void,
    failClosedOnOverflow = true,
  ): boolean => {
    if (
      !given ||
      (tpIds !== null && tpIds.size === 0) ||
      isPurelyPrimitiveOrNullishType(given, checker)
    ) {
      return false;
    }
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      onOverflow?.();
      return failClosedOnOverflow;
    }
    if ((given.flags & TypeFlags.TypeParameter) !== 0) {
      if (tpIds === null || tpIds.has(given.id)) return true;
      const effG = effective(given, checker);
      return Boolean(
        effG &&
          effG !== given &&
          typeContainsAnyDeferredTp(
            effG,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          ),
      );
    }
    const gid = typeof given.id === 'number' ? given.id : -1;
    if (gid >= 0) {
      if (visited.has(gid)) return false;
      visited.add(gid);
    }
    if (
      (given.flags & (TypeFlags.Union | TypeFlags.Intersection | TypeFlags.TemplateLiteral)) !==
      0
    ) {
      const parts = typesOf(given);
      if (parts.length > MAX_UNION_PART_ITEMS) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      return parts.some((p) =>
        typeContainsAnyDeferredTp(p, tpIds, depth + 1, visited, onOverflow, failClosedOnOverflow),
      );
    }
    if (
      (given.flags & (TypeFlags.IndexedAccess | TypeFlags.Conditional | TypeFlags.Substitution)) !==
        0 &&
      (given.aliasTypeArguments?.length ?? 0) > 0
    ) {
      const aSym = given.getAliasSymbol?.();
      if (aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[])) {
        const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (aArgs.length > MAX_UNION_PART_ITEMS) {
          onOverflow?.();
          return failClosedOnOverflow;
        }
        return aArgs.some((aa) =>
          typeContainsAnyDeferredTp(
            aa,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          ),
        );
      }
    }
    if (given.isIndexedAccessType?.() || (given.flags & TypeFlags.IndexedAccess) !== 0) {
      const ot = given.getObjectType?.();
      const it = given.getIndexType?.();
      if (!ot && !it) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      return Boolean(
        (ot &&
          typeContainsAnyDeferredTp(
            ot,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          )) ||
          (it &&
            typeContainsAnyDeferredTp(
              it,
              tpIds,
              depth + 1,
              visited,
              onOverflow,
              failClosedOnOverflow,
            )),
      );
    }
    if (given.isConditionalType?.() || (given.flags & TypeFlags.Conditional) !== 0) {
      const cParts = [
        given.getCheckType?.(),
        given.getExtendsType?.(),
        given.getTrueType?.(),
        given.getFalseType?.(),
        ...((given.getAliasTypeArguments?.() ?? []) as AnyNode[]),
      ].filter(Boolean);
      if (cParts.length === 0) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      return cParts.some((cp) =>
        typeContainsAnyDeferredTp(cp, tpIds, depth + 1, visited, onOverflow, failClosedOnOverflow),
      );
    }
    if (given.isSubstitutionType?.() || (given.flags & TypeFlags.Substitution) !== 0) {
      const bt = given.getBaseType?.();
      const ct = given.getConstraint?.();
      if (!bt && !ct) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      return Boolean(
        (bt &&
          typeContainsAnyDeferredTp(
            bt,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          )) ||
          (ct &&
            typeContainsAnyDeferredTp(
              ct,
              tpIds,
              depth + 1,
              visited,
              onOverflow,
              failClosedOnOverflow,
            )),
      );
    }
    if (
      given.isIndexType?.() ||
      given.isStringMappingType?.() ||
      (given.flags & (TypeFlags.Index | TypeFlags.StringMapping)) !== 0
    ) {
      const tgt = given.getTarget?.();
      if (!tgt) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      return typeContainsAnyDeferredTp(
        tgt,
        tpIds,
        depth + 1,
        visited,
        onOverflow,
        failClosedOnOverflow,
      );
    }
    if ((given.flags & TypeFlags.Instantiable) !== 0) {
      onOverflow?.();
      return failClosedOnOverflow;
    }
    if ((given.flags & TypeFlags.Object) === 0) return false;
    if (given.isTypeReference?.() || isTupleOrTupleRef(given)) {
      const tArgs = (checker.getTypeArguments?.(given) ?? []) as AnyNode[];
      if (tArgs.length > MAX_UNION_PART_ITEMS) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      if (
        tArgs.some((ta) =>
          typeContainsAnyDeferredTp(
            ta,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          ),
        )
      ) {
        return true;
      }
    }
    if ((given.aliasTypeArguments?.length ?? 0) > 0) {
      const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
      if (aArgs.length > MAX_UNION_PART_ITEMS) {
        onOverflow?.();
        return failClosedOnOverflow;
      }
      if (
        aArgs.some((aa) =>
          typeContainsAnyDeferredTp(
            aa,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          ),
        )
      ) {
        return true;
      }
    }
    const gSym = given.getSymbol?.();
    const isBuiltinG = Boolean(
      gSym &&
        isBuiltinLibOnly((gSym.declarations ?? []) as AnyNode[]) &&
        ((gSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
    );
    const isParamBuiltin = isBuiltinG && !isUnparameterizedBuiltinInterface(given, checker);
    if (isParamBuiltin || !isBuiltinG) {
      if (!isBuiltinG && ((given.objectFlags ?? 0) & ObjectFlags.Mapped) !== 0) {
        const tgt = given.target !== undefined ? given.getTarget?.() : undefined;
        if (
          tgt &&
          tgt !== given &&
          typeContainsAnyDeferredTp(
            tgt,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          )
        ) {
          return true;
        }
        for (const declH of (gSym?.declarations ?? []) as AnyNode[]) {
          const dn = declH.kind === SK.MappedType ? declH : declH.resolve?.();
          if (dn?.kind !== SK.MappedType) continue;
          const mappedAstTypes = [
            dn.typeParameter?.constraint
              ? checker.getTypeAtLocation(dn.typeParameter.constraint)
              : undefined,
            dn.type ? checker.getTypeAtLocation(dn.type) : undefined,
            dn.nameType ? checker.getTypeAtLocation(dn.nameType) : undefined,
          ];
          if (
            mappedAstTypes.some(
              (mt) =>
                mt &&
                typeContainsAnyDeferredTp(
                  mt,
                  tpIds,
                  depth + 1,
                  visited,
                  onOverflow,
                  failClosedOnOverflow,
                ),
            )
          ) {
            return true;
          }
        }
      }
      if (!isBuiltinG && given.isClassOrInterface?.() && checker.getBaseTypes) {
        for (const baseT of (checker.getBaseTypes(given) ?? []) as AnyNode[]) {
          if (
            typeContainsAnyDeferredTp(
              baseT,
              tpIds,
              depth + 1,
              visited,
              onOverflow,
              failClosedOnOverflow,
            )
          )
            return true;
        }
      }
      if (!isBuiltinG && getPropSymbolOfType(given, 'then', checker)) {
        const uThenVals: AnyNode[] = [];
        unwrapPromiseLike(given, uThenVals);
        for (const uv of uThenVals) {
          if (
            uv &&
            uv !== given &&
            uv.id !== given.id &&
            typeContainsAnyDeferredTp(
              uv,
              tpIds,
              depth + 1,
              visited,
              onOverflow,
              failClosedOnOverflow,
            )
          ) {
            return true;
          }
        }
      }
      if (typeHasCallOrConstruct(given, checker)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(given, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) {
            onOverflow?.();
            return failClosedOnOverflow;
          }
          for (const s of sigs) {
            if (
              typeContainsAnyDeferredTp(
                checker.getReturnTypeOfSignature(s),
                tpIds,
                depth + 1,
                visited,
                onOverflow,
                failClosedOnOverflow,
              )
            ) {
              return true;
            }
            const sThisSym = s.getThisParameter?.();
            if (sThisSym) {
              const sThisT = checker.getTypeOfSymbol(sThisSym);
              if (
                sThisT &&
                typeContainsAnyDeferredTp(
                  sThisT,
                  tpIds,
                  depth + 1,
                  visited,
                  onOverflow,
                  failClosedOnOverflow,
                )
              ) {
                return true;
              }
            }
            const expSigParams = getExpandedSignatureParamTypes(s, checker);
            if (expSigParams.overflow) {
              onOverflow?.();
              return failClosedOnOverflow;
            }
            for (const pt of expSigParams.types) {
              if (
                typeContainsAnyDeferredTp(
                  pt,
                  tpIds,
                  depth + 1,
                  visited,
                  onOverflow,
                  failClosedOnOverflow,
                )
              ) {
                return true;
              }
            }
          }
        }
      }
      for (const idxInfo of (checker.getIndexInfosOfType?.(given) ?? []) as AnyNode[]) {
        if (
          typeContainsAnyDeferredTp(
            idxInfo?.valueType ?? idxInfo?.type,
            tpIds,
            depth + 1,
            visited,
            onOverflow,
            failClosedOnOverflow,
          )
        ) {
          return true;
        }
      }
      const builtinGroup =
        isBuiltinG && gSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(gSym.name))
          ? builtinContainerGroup(String(gSym.name))
          : null;
      if (
        !((isParamBuiltin && builtinGroup !== null) || isPureBuiltinTuple(given, gSym, isBuiltinG))
      ) {
        if (!isBuiltinG && exState.repoHasSetAccessor) {
          for (const pSym of (checker.getPropertiesOfType(given) ?? []) as AnyNode[]) {
            if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
            if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
            for (const we of getSetAccessorWriteEntries(given, pSym, checker)) {
              const wPt = resolveTp(we.writeType, we.tpMap) ?? we.writeType;
              if (
                wPt &&
                typeContainsAnyDeferredTp(
                  wPt,
                  tpIds,
                  depth + 1,
                  visited,
                  onOverflow,
                  failClosedOnOverflow,
                )
              ) {
                return true;
              }
            }
          }
        }
        let memberOverflow = false;
        const memberTypes = getEligibleMemberTypesForTraversal(
          given,
          isBuiltinG,
          isParamBuiltin,
          () => {
            memberOverflow = true;
            onOverflow?.();
          },
        );
        if (memberOverflow && failClosedOnOverflow) return true;
        for (const pt of memberTypes) {
          if (
            typeContainsAnyDeferredTp(
              pt,
              tpIds,
              depth + 1,
              visited,
              onOverflow,
              failClosedOnOverflow,
            )
          )
            return true;
        }
      }
    }
    return false;
  };
  const typeMentionsAnyTpId = (
    given: AnyNode | undefined,
    tpIds: ReadonlySet<number>,
    depth = 0,
    visited = new Set<number>(),
    onOverflow?: () => void,
  ): boolean => typeContainsAnyDeferredTp(given, tpIds, depth, visited, onOverflow, false);
  const isStructuralMultiArmUnion = (
    uType: AnyNode,
    ignoredUnionTpIds?: ReadonlySet<number>,
  ): boolean => {
    if (
      !uType ||
      (uType.flags & (TypeFlags.Union | TypeFlags.Intersection)) === 0 ||
      (uType.flags & TypeFlags.Boolean) !== 0
    ) {
      return false;
    }
    const hasIgnored = Boolean(ignoredUnionTpIds && ignoredUnionTpIds.size > 0);
    const uid = !hasIgnored && typeof uType.id === 'number' ? uType.id : -1;
    const cached = uid >= 0 ? candMultiUnionCache.get(uid) : undefined;
    if (cached !== undefined) return cached;
    const uArms: AnyNode[] = [];
    if ((uType.flags & TypeFlags.Union) !== 0) {
      stripNullishArms(uType, checker, uArms);
    } else {
      for (const part of typesOf(uType)) {
        stripNullishArms(part, checker, uArms);
      }
    }
    let shapedCount = 0;
    for (const ua of uArms) {
      if (
        (ua.flags & SHAPED_OR_DEFERRED) !== 0 &&
        (ua.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
        !isPurelyPrimitiveOrNullishType(ua, checker) &&
        !(hasIgnored && typeMentionsAnyTpId(ua, ignoredUnionTpIds!))
      ) {
        shapedCount++;
        if (shapedCount >= 2) break;
      }
    }
    let structuralOk = false;
    if (shapedCount >= 2) {
      const cand = computeDstReexposureCand(uType, 0, new Set<number>(), ignoredUnionTpIds);
      structuralOk =
        cand.hasDirectForged ||
        cand.hasAnyReexpose ||
        (!hasIgnored && containerCarriesMutableSlot(uType));
    }
    if (uid >= 0) candMultiUnionCache.set(uid, structuralOk);
    return structuralOk;
  };
  const isCandidateMultiArmUnion = (
    uType: AnyNode,
    ignoredUnionTpIds?: ReadonlySet<number>,
  ): boolean => {
    if (!isStructuralMultiArmUnion(uType, ignoredUnionTpIds)) return false;
    const cand = computeDstReexposureCand(uType, 0, new Set<number>(), ignoredUnionTpIds);
    return (
      cand.hasDirectForged ||
      (cand.hasAnyReexpose && exState.projectReexposedWidthCapSite === null) ||
      (exState.projectCovariantMutableOpaqueSite === null &&
        !(ignoredUnionTpIds && ignoredUnionTpIds.size > 0) &&
        containerCarriesMutableSlot(uType))
    );
  };
  const isBuiltinPureTpAliasDeferred = (
    given: AnyNode,
    ignoredTpIds?: ReadonlySet<number>,
  ): boolean => {
    if ((given.aliasTypeArguments?.length ?? 0) === 0) return false;
    const aSym = given.getAliasSymbol?.();
    if (!aSym || !isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[])) return false;
    const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
    if (aArgs.length === 0) return false;
    return aArgs.every((aa) => {
      if (!aa) return false;
      if (isPurelyPrimitiveOrNullishType(aa, checker)) return true;
      if ((aa.flags & TypeFlags.TypeParameter) !== 0) {
        if (ignoredTpIds?.has(aa.id)) return true;
        const c = effective(aa, checker);
        return Boolean(!c || isPurelyPrimitiveOrNullishType(c, checker));
      }
      return false;
    });
  };
  const visitDeferredUnionBranches = (
    given: AnyNode,
    ignoredTpIds: ReadonlySet<number> | undefined,
    localState: { overflow: boolean },
    recurse: (subT: AnyNode) => void,
  ): boolean => {
    if ((given.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
      const parts = typesOf(given);
      if (parts.length > MAX_UNION_PART_ITEMS) {
        localState.overflow = true;
      } else {
        for (const part of parts) recurse(part);
      }
      return true;
    }
    if (given.isIndexedAccessType?.() || (given.flags & TypeFlags.IndexedAccess) !== 0) {
      if (!isBuiltinPureTpAliasDeferred(given, ignoredTpIds)) {
        const ot = given.getObjectType?.();
        if (ot) recurse(ot);
        else localState.overflow = true;
      }
      return true;
    }
    if (given.isConditionalType?.() || (given.flags & TypeFlags.Conditional) !== 0) {
      if (!isBuiltinPureTpAliasDeferred(given, ignoredTpIds)) {
        const tt = given.getTrueType?.();
        const ft = given.getFalseType?.();
        if (!tt && !ft) {
          localState.overflow = true;
        } else {
          if (tt) recurse(tt);
          if (ft) recurse(ft);
        }
        for (const aa of (given.getAliasTypeArguments?.() ?? []) as AnyNode[]) recurse(aa);
      }
      return true;
    }
    if (given.isSubstitutionType?.() || (given.flags & TypeFlags.Substitution) !== 0) {
      const bt = given.getBaseType?.();
      const ct = given.getConstraint?.();
      if (bt) recurse(bt);
      if (ct) recurse(ct);
      return true;
    }
    return false;
  };
  const visitUnreducedMappedTypes = (
    given: AnyNode,
    gSym: AnyNode | undefined,
    isBuiltinG: boolean,
    recurse: (subT: AnyNode) => void,
  ): void => {
    if (
      isBuiltinG ||
      ((given.objectFlags ?? 0) & ObjectFlags.Mapped) === 0 ||
      (given.aliasTypeArguments?.length ?? 0) > 0 ||
      (checker.getPropertiesOfType(given) ?? []).length > 0 ||
      (checker.getIndexInfosOfType?.(given) ?? []).length > 0
    ) {
      return;
    }
    const mTgt = given.target !== undefined ? given.getTarget?.() : undefined;
    if (mTgt && mTgt !== given) recurse(mTgt);
    for (const declH of (gSym?.declarations ?? []) as AnyNode[]) {
      const dn = declH.kind === SK.MappedType ? declH : declH.resolve?.();
      if (dn?.kind === SK.MappedType && dn.type) {
        const vt = checker.getTypeAtLocation(dn.type);
        if (vt) recurse(vt);
      }
    }
  };
  const collectStructuralNestedUnionTargets = (
    given: AnyNode | undefined,
    out: AnyNode[],
    includeContraParams: boolean,
    state: { overflow: boolean } = { overflow: false },
    depth = 0,
    visited = new Set<number>(),
    ignoredUnionTpIds?: ReadonlySet<number>,
  ): void => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      state.overflow = true;
      return;
    }
    const hasIgnored = Boolean(ignoredUnionTpIds && ignoredUnionTpIds.size > 0);
    const gid = typeof given.id === 'number' ? given.id : -1;
    const cacheKey =
      depth === 0 && gid >= 0 && !hasIgnored ? `${gid}:${includeContraParams ? 1 : 0}` : '';
    if (cacheKey) {
      const hit = structuralNestedUnionCache.get(cacheKey);
      if (hit !== undefined) {
        if (hit.overflow) state.overflow = true;
        for (const u of hit.targets) {
          if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
        }
        return;
      }
    }
    const localState = cacheKey ? { overflow: false } : state;
    const targetOut = cacheKey ? [] : out;
    if (isStructuralMultiArmUnion(given, ignoredUnionTpIds)) {
      if (!targetOut.some((x) => x === given || (typeof x.id === 'number' && x.id === given.id))) {
        targetOut.push(given);
      }
    }
    if (gid >= 0) {
      if (visited.has(gid)) {
        if (cacheKey) {
          if (localState.overflow) state.overflow = true;
          for (const u of targetOut) {
            if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id)))
              out.push(u);
          }
        }
        return;
      }
      visited.add(gid);
    }
    if (
      visitDeferredUnionBranches(given, ignoredUnionTpIds, localState, (subT) => {
        collectStructuralNestedUnionTargets(
          subT,
          targetOut,
          includeContraParams,
          localState,
          depth + 1,
          visited,
          ignoredUnionTpIds,
        );
      })
    ) {
      // Handled union/intersection/deferred branches cleanly.
    } else if ((given.flags & TypeFlags.Object) !== 0) {
      try {
        const gSym = given.getSymbol?.();
        const isBuiltinG = Boolean(
          gSym &&
            isBuiltinLibOnly((gSym.declarations ?? []) as AnyNode[]) &&
            ((gSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const isParamBuiltin = isBuiltinG && !isUnparameterizedBuiltinInterface(given, checker);
        const builtinGroup =
          isBuiltinG && gSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(gSym.name))
            ? builtinContainerGroup(String(gSym.name))
            : null;
        const allowInheritedBuiltinProps = isParamBuiltin || !isBuiltinG;
        if (given.isTypeReference?.() || isTupleOrTupleRef(given)) {
          const tArgs = (checker.getTypeArguments?.(given) ?? []) as AnyNode[];
          if (tArgs.length > MAX_UNION_PART_ITEMS) {
            localState.overflow = true;
          } else {
            for (let ai = 0; ai < tArgs.length; ai++) {
              const ta = tArgs[ai]!;
              const varMode =
                isParamBuiltin && gSym && builtinGroup !== null
                  ? builtinContainerArgVariance(String(gSym.name), builtinGroup, ai)
                  : 'cov';
              const nextInclude =
                varMode !== 'cov' || isTupleOrTupleRef(given) ? true : includeContraParams;
              collectStructuralNestedUnionTargets(
                ta,
                targetOut,
                nextInclude,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
              );
            }
          }
        }
        if ((given.aliasTypeArguments?.length ?? 0) > 0) {
          const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
          if (aArgs.length > MAX_UNION_PART_ITEMS) {
            localState.overflow = true;
          } else {
            for (const aa of aArgs) {
              collectStructuralNestedUnionTargets(
                aa,
                targetOut,
                includeContraParams,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
              );
            }
          }
        }
        if (allowInheritedBuiltinProps) {
          if (!isBuiltinG && given.isClassOrInterface?.() && checker.getBaseTypes) {
            for (const baseT of (checker.getBaseTypes(given) ?? []) as AnyNode[]) {
              collectStructuralNestedUnionTargets(
                baseT,
                targetOut,
                includeContraParams,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
              );
            }
          }
          if (!isBuiltinG && getPropSymbolOfType(given, 'then', checker)) {
            const uThenVals: AnyNode[] = [];
            unwrapPromiseLike(given, uThenVals);
            for (const uv of uThenVals) {
              if (uv && uv !== given && uv.id !== given.id) {
                collectStructuralNestedUnionTargets(
                  uv,
                  targetOut,
                  includeContraParams,
                  localState,
                  depth + 1,
                  visited,
                  ignoredUnionTpIds,
                );
              }
            }
          }
          if (
            !(
              (isParamBuiltin && builtinGroup !== null) ||
              isPureBuiltinTuple(given, gSym, isBuiltinG)
            )
          ) {
            if (typeHasCallOrConstruct(given, checker)) {
              for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
                const sigs = (checker.getSignaturesOfType(given, sigKind) ?? []) as AnyNode[];
                if (sigs.length > MAX_UNION_SIGS) {
                  localState.overflow = true;
                  continue;
                }
                for (const sig of sigs) {
                  const sigIgnored = mergeSigIgnoredTpIds(
                    ignoredUnionTpIds,
                    sigLocalUnconstrainedTpIds(sig, checker),
                  );
                  const sRet = checker.getReturnTypeOfSignature(sig);
                  if (sRet) {
                    collectStructuralNestedUnionTargets(
                      sRet,
                      targetOut,
                      includeContraParams,
                      localState,
                      depth + 1,
                      visited,
                      sigIgnored,
                    );
                  }
                  if (includeContraParams) {
                    const thisSym = sig.getThisParameter?.();
                    if (thisSym) {
                      const thisT = checker.getTypeOfSymbol(thisSym);
                      if (thisT) {
                        collectStructuralNestedUnionTargets(
                          thisT,
                          targetOut,
                          true,
                          localState,
                          depth + 1,
                          visited,
                          sigIgnored,
                        );
                      }
                    }
                    const expSigParams = getExpandedSignatureParamTypes(sig, checker);
                    if (expSigParams.overflow) {
                      localState.overflow = true;
                    } else {
                      for (const pt of expSigParams.types) {
                        collectStructuralNestedUnionTargets(
                          pt,
                          targetOut,
                          true,
                          localState,
                          depth + 1,
                          visited,
                          sigIgnored,
                        );
                      }
                    }
                  }
                }
              }
            }
            if (checker.getIndexInfosOfType) {
              for (const idxInfo of (checker.getIndexInfosOfType(given) ?? []) as AnyNode[]) {
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                if (iv) {
                  collectStructuralNestedUnionTargets(
                    iv,
                    targetOut,
                    includeContraParams,
                    localState,
                    depth + 1,
                    visited,
                    ignoredUnionTpIds,
                  );
                }
              }
            }
            if (!isBuiltinG && exState.repoHasSetAccessor && includeContraParams) {
              for (const pSym of (checker.getPropertiesOfType(given) ?? []) as AnyNode[]) {
                if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
                if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
                for (const wEntry of getSetAccessorWriteEntries(given, pSym, checker)) {
                  const wPt = resolveTp(wEntry.writeType, wEntry.tpMap) ?? wEntry.writeType;
                  if (wPt) {
                    collectStructuralNestedUnionTargets(
                      wPt,
                      targetOut,
                      true,
                      localState,
                      depth + 1,
                      visited,
                      ignoredUnionTpIds,
                    );
                  }
                }
              }
            }
            for (const pt of getEligibleMemberTypesForTraversal(
              given,
              isBuiltinG,
              isParamBuiltin,
              () => {
                localState.overflow = true;
              },
            )) {
              collectStructuralNestedUnionTargets(
                pt,
                targetOut,
                includeContraParams,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
              );
            }
            visitUnreducedMappedTypes(given, gSym, isBuiltinG, (vt) => {
              collectStructuralNestedUnionTargets(
                vt,
                targetOut,
                includeContraParams,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
              );
            });
          }
        }
      } catch {
        localState.overflow = true;
      }
    }
    if (cacheKey) {
      if (localState.overflow) state.overflow = true;
      if (structuralNestedUnionCache.size < 16_000) {
        structuralNestedUnionCache.set(cacheKey, {
          targets: targetOut,
          overflow: localState.overflow,
        });
      }
      for (const u of targetOut) {
        if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
      }
    }
  };
  const collectNestedUnionTargets = (
    given: AnyNode | undefined,
    out: AnyNode[],
    includeContraParams: boolean,
    overflowRef?: { overflow: boolean },
  ): void => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return;
    const cands: AnyNode[] = [];
    const state = overflowRef ?? { overflow: false };
    collectStructuralNestedUnionTargets(given, cands, includeContraParams, state);
    for (const u of cands) {
      if (isCandidateMultiArmUnion(u)) {
        if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
      }
    }
  };
  const typeContainsAnyTp = (given: AnyNode | undefined): boolean => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return false;
    const gid = typeof given.id === 'number' ? given.id : -1;
    if (gid >= 0) {
      const hit = typeContainsAnyTpCache.get(gid);
      if (hit !== undefined) return hit;
    }
    const res = typeContainsAnyDeferredTp(given, null, 0, new Set<number>(), undefined, true);
    if (gid >= 0 && typeContainsAnyTpCache.size < 32_000) typeContainsAnyTpCache.set(gid, res);
    return res;
  };
  const collectCallableParamStructuralUnions = (
    given: AnyNode | undefined,
    out: AnyNode[],
    state: { overflow: boolean } = { overflow: false },
    depth = 0,
    visited = new Set<number>(),
    ignoredUnionTpIds?: ReadonlySet<number>,
    allowMutSinks = false,
  ): void => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      state.overflow = true;
      return;
    }
    const hasIgnored = Boolean(ignoredUnionTpIds && ignoredUnionTpIds.size > 0);
    const gid = typeof given.id === 'number' ? given.id : -1;
    const cacheKey =
      depth === 0 && gid >= 0 && !hasIgnored ? `${gid}:${allowMutSinks ? 1 : 0}` : '';
    if (cacheKey) {
      const hit = callableParamUnionCache.get(cacheKey);
      if (hit !== undefined) {
        if (hit.overflow) state.overflow = true;
        for (const u of hit.targets) {
          if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
        }
        return;
      }
    }
    const localState = cacheKey ? { overflow: false } : state;
    const targetOut = cacheKey ? [] : out;
    if (gid >= 0) {
      if (visited.has(gid)) return;
      visited.add(gid);
    }
    if (
      visitDeferredUnionBranches(given, ignoredUnionTpIds, localState, (subT) => {
        collectCallableParamStructuralUnions(
          subT,
          targetOut,
          localState,
          depth + 1,
          visited,
          ignoredUnionTpIds,
          allowMutSinks,
        );
      })
    ) {
      // Handled union/intersection/deferred branches cleanly.
    } else if ((given.flags & TypeFlags.Object) !== 0) {
      try {
        const gSym = given.getSymbol?.();
        const isBuiltinG = Boolean(
          gSym &&
            isBuiltinLibOnly((gSym.declarations ?? []) as AnyNode[]) &&
            ((gSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const isParamBuiltin = isBuiltinG && !isUnparameterizedBuiltinInterface(given, checker);
        const builtinGroup =
          isBuiltinG && gSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(gSym.name))
            ? builtinContainerGroup(String(gSym.name))
            : null;
        const allowInheritedBuiltinProps = isParamBuiltin || !isBuiltinG;
        const isTup = isTupleOrTupleRef(given);
        const isMutTup = Boolean(isTup && !isReadonlyTupleType(given));
        const isMutBuiltin =
          isParamBuiltin && Boolean(gSym && isMutableBuiltinSink(String(gSym.name)));
        if (given.isTypeReference?.() || isTup) {
          const tArgs = (checker.getTypeArguments?.(given) ?? []) as AnyNode[];
          if (tArgs.length > MAX_UNION_PART_ITEMS) {
            localState.overflow = true;
          } else {
            for (let ai = 0; ai < tArgs.length; ai++) {
              const ta = tArgs[ai]!;
              const varMode =
                isParamBuiltin && gSym && builtinGroup !== null
                  ? builtinContainerArgVariance(String(gSym.name), builtinGroup, ai)
                  : 'cov';
              collectCallableParamStructuralUnions(
                ta,
                targetOut,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
                allowMutSinks,
              );
              if (
                varMode === 'contra' ||
                (allowMutSinks && (isTup || isMutTup || isMutBuiltin || varMode === 'inv'))
              ) {
                collectStructuralNestedUnionTargets(
                  ta,
                  targetOut,
                  true,
                  localState,
                  depth + 1,
                  new Set<number>(),
                  ignoredUnionTpIds,
                );
              }
            }
          }
        }
        if ((given.aliasTypeArguments?.length ?? 0) > 0) {
          const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
          if (aArgs.length > MAX_UNION_PART_ITEMS) {
            localState.overflow = true;
          } else {
            for (const aa of aArgs) {
              collectCallableParamStructuralUnions(
                aa,
                targetOut,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
                allowMutSinks,
              );
            }
          }
        }
        if (allowInheritedBuiltinProps) {
          if (!isBuiltinG && given.isClassOrInterface?.() && checker.getBaseTypes) {
            for (const baseT of (checker.getBaseTypes(given) ?? []) as AnyNode[]) {
              collectCallableParamStructuralUnions(
                baseT,
                targetOut,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
                allowMutSinks,
              );
            }
          }
          if (!isBuiltinG && getPropSymbolOfType(given, 'then', checker)) {
            const uThenVals: AnyNode[] = [];
            unwrapPromiseLike(given, uThenVals);
            for (const uv of uThenVals) {
              if (uv && uv !== given && uv.id !== given.id) {
                collectCallableParamStructuralUnions(
                  uv,
                  targetOut,
                  localState,
                  depth + 1,
                  visited,
                  ignoredUnionTpIds,
                  allowMutSinks,
                );
              }
            }
          }
          if (
            !(
              (isParamBuiltin && builtinGroup !== null) ||
              isPureBuiltinTuple(given, gSym, isBuiltinG)
            )
          ) {
            if (typeHasCallOrConstruct(given, checker)) {
              for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
                const sigs = (checker.getSignaturesOfType(given, sigKind) ?? []) as AnyNode[];
                if (sigs.length > MAX_UNION_SIGS) {
                  localState.overflow = true;
                  continue;
                }
                for (const sig of sigs) {
                  const sigIgnored = mergeSigIgnoredTpIds(
                    ignoredUnionTpIds,
                    sigLocalUnconstrainedTpIds(sig, checker),
                  );
                  const sRet = checker.getReturnTypeOfSignature(sig);
                  if (sRet) {
                    collectCallableParamStructuralUnions(
                      sRet,
                      targetOut,
                      localState,
                      depth + 1,
                      visited,
                      sigIgnored,
                      allowMutSinks,
                    );
                  }
                  const thisSym = sig.getThisParameter?.();
                  if (thisSym) {
                    const thisT = checker.getTypeOfSymbol(thisSym);
                    if (thisT) {
                      collectStructuralNestedUnionTargets(
                        thisT,
                        targetOut,
                        true,
                        localState,
                        depth + 1,
                        new Set<number>(),
                        sigIgnored,
                      );
                    }
                  }
                  const expSigParams = getExpandedSignatureParamTypes(sig, checker);
                  if (expSigParams.overflow) {
                    localState.overflow = true;
                  } else {
                    for (const pt of expSigParams.types) {
                      collectStructuralNestedUnionTargets(
                        pt,
                        targetOut,
                        true,
                        localState,
                        depth + 1,
                        new Set<number>(),
                        sigIgnored,
                      );
                    }
                  }
                }
              }
            }
            if (checker.getIndexInfosOfType) {
              for (const idxInfo of (checker.getIndexInfosOfType(given) ?? []) as AnyNode[]) {
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                if (iv) {
                  collectCallableParamStructuralUnions(
                    iv,
                    targetOut,
                    localState,
                    depth + 1,
                    visited,
                    ignoredUnionTpIds,
                    allowMutSinks,
                  );
                  if (allowMutSinks && !idxInfo.isReadonly) {
                    collectStructuralNestedUnionTargets(
                      iv,
                      targetOut,
                      true,
                      localState,
                      depth + 1,
                      new Set<number>(),
                      ignoredUnionTpIds,
                    );
                  }
                }
              }
            }
            if (allowMutSinks && !isBuiltinG && exState.repoHasSetAccessor) {
              for (const pSym of (checker.getPropertiesOfType(given) ?? []) as AnyNode[]) {
                if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
                if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
                for (const wEntry of getSetAccessorWriteEntries(given, pSym, checker)) {
                  const wPt = resolveTp(wEntry.writeType, wEntry.tpMap) ?? wEntry.writeType;
                  if (wPt) {
                    collectStructuralNestedUnionTargets(
                      wPt,
                      targetOut,
                      true,
                      localState,
                      depth + 1,
                      new Set<number>(),
                      ignoredUnionTpIds,
                    );
                  }
                }
              }
            }
            for (const entry of getEligibleMemberEntriesForTraversal(
              given,
              isBuiltinG,
              isParamBuiltin,
              () => {
                localState.overflow = true;
              },
            )) {
              collectCallableParamStructuralUnions(
                entry.type,
                targetOut,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
                allowMutSinks,
              );
              if (allowMutSinks && entry.isMutableData) {
                collectStructuralNestedUnionTargets(
                  entry.type,
                  targetOut,
                  true,
                  localState,
                  depth + 1,
                  new Set<number>(),
                  ignoredUnionTpIds,
                );
              }
            }
            visitUnreducedMappedTypes(given, gSym, isBuiltinG, (vt) => {
              collectCallableParamStructuralUnions(
                vt,
                targetOut,
                localState,
                depth + 1,
                visited,
                ignoredUnionTpIds,
                allowMutSinks,
              );
            });
          }
        }
      } catch {
        localState.overflow = true;
      }
    }
    if (cacheKey) {
      if (localState.overflow) state.overflow = true;
      if (callableParamUnionCache.size < 16_000) {
        callableParamUnionCache.set(cacheKey, {
          targets: targetOut,
          overflow: localState.overflow,
        });
      }
      for (const u of targetOut) {
        if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
      }
    }
  };
  const collectCallableParamUnionTargets = (
    given: AnyNode | undefined,
    out: AnyNode[],
    overflowRef?: { overflow: boolean },
    allowMutSinks = false,
  ): void => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return;
    const cands: AnyNode[] = [];
    const state = overflowRef ?? { overflow: false };
    collectCallableParamStructuralUnions(
      given,
      cands,
      state,
      0,
      new Set<number>(),
      undefined,
      allowMutSinks,
    );
    for (const u of cands) {
      if (isCandidateMultiArmUnion(u)) {
        if (!out.some((x) => x === u || (typeof x.id === 'number' && x.id === u.id))) out.push(u);
      }
    }
  };
  const stripOuterNullishOnly = (given: AnyNode, out: AnyNode[]): void => {
    if (
      !given ||
      (given.flags & (TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) !==
        0
    ) {
      return;
    }
    if ((given.flags & TypeFlags.Union) !== 0) {
      const parts = typesOf(given);
      const hasNullish = parts.some(
        (p) =>
          (p.flags & (TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) !==
          0,
      );
      if (hasNullish) {
        const nonNull = checker.getNonNullableType?.(given);
        if (nonNull && nonNull !== given) {
          out.push(nonNull);
          return;
        }
        for (const p of parts) {
          if (
            (p.flags &
              (TypeFlags.Undefined | TypeFlags.Null | TypeFlags.Void | TypeFlags.Never)) ===
            0
          ) {
            out.push(p);
          }
        }
        return;
      }
    }
    out.push(given);
  };
  const extractConcreteLeavesAvoidingTps = (
    given: AnyNode | undefined,
    tpIds: ReadonlySet<number>,
    out: AnyNode[],
    overflowRef?: { overflow: boolean },
    depth = 0,
    visited = new Set<number>(),
  ): void => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker)) return;
    if ((given.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH || out.length >= MAX_UNION_PART_ITEMS) {
      if (overflowRef) overflowRef.overflow = true;
      return;
    }
    if ((given.flags & TypeFlags.TypeParameter) !== 0) {
      if (tpIds.has(given.id)) return;
      const effG = effective(given, checker);
      if (effG && effG !== given) {
        extractConcreteLeavesAvoidingTps(effG, tpIds, out, overflowRef, depth + 1, visited);
      }
      return;
    }
    const gid = typeof given.id === 'number' ? given.id : -1;
    if (gid >= 0) {
      if (visited.has(gid)) return;
      visited.add(gid);
    }
    if (
      !typeMentionsAnyTpId(given, tpIds, 0, new Set<number>(), () => {
        if (overflowRef) overflowRef.overflow = true;
      })
    ) {
      if (!out.some((x) => x === given || (typeof x.id === 'number' && x.id === given.id)))
        out.push(given);
      return;
    }
    if ((given.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
      const parts = typesOf(given);
      if (parts.length > MAX_UNION_PART_ITEMS) {
        if (overflowRef) overflowRef.overflow = true;
        return;
      }
      for (const part of parts) {
        extractConcreteLeavesAvoidingTps(part, tpIds, out, overflowRef, depth + 1, visited);
      }
      return;
    }
    if ((given.flags & TypeFlags.Object) === 0) return;
    if (given.isTypeReference?.() || isTupleOrTupleRef(given)) {
      const tArgs = (checker.getTypeArguments?.(given) ?? []) as AnyNode[];
      if (tArgs.length > MAX_UNION_PART_ITEMS) {
        if (overflowRef) overflowRef.overflow = true;
        return;
      }
      for (const ta of tArgs) {
        extractConcreteLeavesAvoidingTps(ta, tpIds, out, overflowRef, depth + 1, visited);
      }
    }
    if ((given.aliasTypeArguments?.length ?? 0) > 0) {
      const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
      if (aArgs.length > MAX_UNION_PART_ITEMS) {
        if (overflowRef) overflowRef.overflow = true;
        return;
      }
      for (const aa of aArgs) {
        extractConcreteLeavesAvoidingTps(aa, tpIds, out, overflowRef, depth + 1, visited);
      }
    }
    const gSym = given.getSymbol?.();
    const isBuiltinG = Boolean(
      gSym &&
        isBuiltinLibOnly((gSym.declarations ?? []) as AnyNode[]) &&
        ((gSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
    );
    const isParamBuiltin = isBuiltinG && !isUnparameterizedBuiltinInterface(given, checker);
    if (isParamBuiltin || !isBuiltinG) {
      if (!isBuiltinG && given.isClassOrInterface?.() && checker.getBaseTypes) {
        for (const baseT of (checker.getBaseTypes(given) ?? []) as AnyNode[]) {
          extractConcreteLeavesAvoidingTps(baseT, tpIds, out, overflowRef, depth + 1, visited);
        }
      }
      if (!isBuiltinG && getPropSymbolOfType(given, 'then', checker)) {
        const uThenVals: AnyNode[] = [];
        unwrapPromiseLike(given, uThenVals);
        for (const uv of uThenVals) {
          if (uv && uv !== given && uv.id !== given.id) {
            extractConcreteLeavesAvoidingTps(uv, tpIds, out, overflowRef, depth + 1, visited);
          }
        }
      }
      if (typeHasCallOrConstruct(given, checker)) {
        for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
          const sigs = (checker.getSignaturesOfType(given, sigKind) ?? []) as AnyNode[];
          if (sigs.length > MAX_UNION_SIGS) {
            if (overflowRef) overflowRef.overflow = true;
            continue;
          }
          for (const s of sigs) {
            extractConcreteLeavesAvoidingTps(
              checker.getReturnTypeOfSignature(s),
              tpIds,
              out,
              overflowRef,
              depth + 1,
              visited,
            );
            const sThisSym = s.getThisParameter?.();
            if (sThisSym) {
              const sThisT = checker.getTypeOfSymbol(sThisSym);
              if (sThisT)
                extractConcreteLeavesAvoidingTps(
                  sThisT,
                  tpIds,
                  out,
                  overflowRef,
                  depth + 1,
                  visited,
                );
            }
            const expSigParams = getExpandedSignatureParamTypes(s, checker);
            if (expSigParams.overflow) {
              if (overflowRef) overflowRef.overflow = true;
            } else {
              for (const pt of expSigParams.types) {
                extractConcreteLeavesAvoidingTps(pt, tpIds, out, overflowRef, depth + 1, visited);
              }
            }
          }
        }
      }
      for (const idxInfo of (checker.getIndexInfosOfType?.(given) ?? []) as AnyNode[]) {
        extractConcreteLeavesAvoidingTps(
          idxInfo?.valueType ?? idxInfo?.type,
          tpIds,
          out,
          overflowRef,
          depth + 1,
          visited,
        );
      }
      const builtinGroup =
        isBuiltinG && gSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(gSym.name))
          ? builtinContainerGroup(String(gSym.name))
          : null;
      if (
        !((isParamBuiltin && builtinGroup !== null) || isPureBuiltinTuple(given, gSym, isBuiltinG))
      ) {
        if (!isBuiltinG && exState.repoHasSetAccessor) {
          for (const pSym of (checker.getPropertiesOfType(given) ?? []) as AnyNode[]) {
            if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
            if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
            for (const we of getSetAccessorWriteEntries(given, pSym, checker)) {
              const wPt = resolveTp(we.writeType, we.tpMap) ?? we.writeType;
              if (wPt)
                extractConcreteLeavesAvoidingTps(wPt, tpIds, out, overflowRef, depth + 1, visited);
            }
          }
        }
        for (const pt of getEligibleMemberTypesForTraversal(
          given,
          isBuiltinG,
          isParamBuiltin,
          () => {
            if (overflowRef) overflowRef.overflow = true;
          },
        )) {
          extractConcreteLeavesAvoidingTps(pt, tpIds, out, overflowRef, depth + 1, visited);
        }
      }
    }
  };
  const computeCanContraFlip = (
    given: AnyNode | undefined,
    depth = 0,
    inProgress = new Set<number>(),
  ): { can: boolean; hitCycle: boolean } => {
    if (!given || isPurelyPrimitiveOrNullishType(given, checker))
      return { can: false, hitCycle: false };
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) return { can: true, hitCycle: false };
    if ((given.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
      const eff = effective(given, checker);
      if (!eff || eff === given) return { can: false, hitCycle: false };
      return computeCanContraFlip(eff, depth + 1, inProgress);
    }
    if ((given.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0)
      return { can: false, hitCycle: false };
    const gid = typeof given.id === 'number' ? given.id : -1;
    if (gid >= 0) {
      const hit = canContraFlipCache.get(gid);
      if (hit !== undefined) return { can: hit, hitCycle: false };
      if (inProgress.has(gid)) return { can: false, hitCycle: true };
      inProgress.add(gid);
    }
    const can = false;
    let sawCycle = false;
    const finishCan = (res: boolean): { can: boolean; hitCycle: boolean } => {
      if (gid >= 0) {
        inProgress.delete(gid);
        if ((res || !sawCycle || inProgress.size === 0) && canContraFlipCache.size < 32_000) {
          canContraFlipCache.set(gid, res);
        }
      }
      return { can: res, hitCycle: sawCycle };
    };
    try {
      if ((given.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const parts = typesOf(given);
        if (parts.length > MAX_UNION_PART_ITEMS) return finishCan(true);
        for (const part of parts) {
          const sub = computeCanContraFlip(part, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.can) return finishCan(true);
        }
        return finishCan(false);
      }
      if ((given.flags & TypeFlags.Object) === 0) return finishCan(false);
      const gSym = given.getSymbol?.();
      const isBuiltinG = Boolean(
        gSym &&
          isBuiltinLibOnly((gSym.declarations ?? []) as AnyNode[]) &&
          ((gSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
      );
      const isParamBuiltin = isBuiltinG && !isUnparameterizedBuiltinInterface(given, checker);
      const builtinGroup =
        isBuiltinG && gSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(gSym.name))
          ? builtinContainerGroup(String(gSym.name))
          : null;
      const allowInherited = isParamBuiltin || !isBuiltinG;
      if (allowInherited) {
        const uP: AnyNode[] = [];
        unwrapPromiseLike(given, uP);
        for (const uv of uP) {
          if (uv !== given && uv.id !== given.id) {
            const sub = computeCanContraFlip(uv, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.can) return finishCan(true);
          }
        }
      }
      const slotCarriesFlippableValue = (slotT: AnyNode | undefined): boolean => {
        const effSlot =
          slotT && (slotT.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0
            ? effective(slotT, checker)
            : slotT;
        return Boolean(
          effSlot &&
            (effSlot.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
            !isPurelyPrimitiveOrNullishType(effSlot, checker),
        );
      };
      const isTup = Boolean(given.isTupleType?.() || isTupleOrTupleRef(given));
      if (isTup || given.isTypeReference?.()) {
        const tArgs = (checker.getTypeArguments?.(given) ?? []) as AnyNode[];
        if (tArgs.length > MAX_UNION_PART_ITEMS) return finishCan(true);
        const isMutTup = isTup && !isReadonlyTupleType(given);
        const isMutBuiltin =
          isParamBuiltin && Boolean(gSym && isMutableBuiltinSink(String(gSym.name)));
        for (let ai = 0; ai < tArgs.length; ai++) {
          const ta = tArgs[ai]!;
          const varMode =
            isParamBuiltin && gSym && builtinGroup !== null
              ? builtinContainerArgVariance(String(gSym.name), builtinGroup, ai)
              : 'cov';
          if (
            (varMode !== 'cov' || isTup || isMutTup || isMutBuiltin) &&
            slotCarriesFlippableValue(ta)
          ) {
            return finishCan(true);
          }
          const sub = computeCanContraFlip(ta, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.can) return finishCan(true);
        }
      }
      if ((given.aliasTypeArguments?.length ?? 0) > 0) {
        const aArgs = (given.getAliasTypeArguments?.() ?? []) as AnyNode[];
        if (aArgs.length > MAX_UNION_PART_ITEMS) return finishCan(true);
        for (const aa of aArgs) {
          const sub = computeCanContraFlip(aa, depth + 1, inProgress);
          if (sub.hitCycle) sawCycle = true;
          if (sub.can) return finishCan(true);
        }
      }
      if (allowInherited) {
        const iElems: AnyNode[] = [];
        collectIterableElementTypes(given, iElems, true);
        if (iElems.length > MAX_UNION_PART_ITEMS) return finishCan(true);
        for (const ie of iElems) {
          if (ie !== given && ie.id !== given.id) {
            const sub = computeCanContraFlip(ie, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.can) return finishCan(true);
          }
        }
        if (!isBuiltinG && given.isClassOrInterface?.() && checker.getBaseTypes) {
          for (const baseT of (checker.getBaseTypes(given) ?? []) as AnyNode[]) {
            if (baseT && baseT !== given && baseT.id !== given.id) {
              const sub = computeCanContraFlip(baseT, depth + 1, inProgress);
              if (sub.hitCycle) sawCycle = true;
              if (sub.can) return finishCan(true);
            }
          }
        }
        if (
          !(
            (isParamBuiltin && builtinGroup !== null) ||
            isPureBuiltinTuple(given, gSym, isBuiltinG)
          )
        ) {
          if (typeHasCallOrConstruct(given, checker)) {
            for (const sk of [SignatureKind.Call, SignatureKind.Construct]) {
              const sigs = (checker.getSignaturesOfType(given, sk) ?? []) as AnyNode[];
              if (sigs.length > MAX_UNION_SIGS) return finishCan(true);
              for (const cSig of sigs) {
                const sRet = checker.getReturnTypeOfSignature(cSig);
                if (sRet) {
                  const sub = computeCanContraFlip(sRet, depth + 1, inProgress);
                  if (sub.hitCycle) sawCycle = true;
                  if (sub.can) return finishCan(true);
                }
                const thSym = cSig.getThisParameter?.();
                if (thSym) {
                  const thT = checker.getTypeOfSymbol(thSym);
                  if (thT && !isPurelyPrimitiveOrNullishType(thT, checker)) return finishCan(true);
                }
                const expSigParams = getExpandedSignatureParamTypes(cSig, checker);
                if (expSigParams.overflow) return finishCan(true);
                for (const pt of expSigParams.types) {
                  if (pt && !isPurelyPrimitiveOrNullishType(pt, checker)) return finishCan(true);
                }
              }
            }
          }
          for (const idxInfo of (checker.getIndexInfosOfType?.(given) ?? []) as AnyNode[]) {
            const iv = idxInfo?.valueType ?? idxInfo?.type;
            if (!idxInfo.isReadonly && slotCarriesFlippableValue(iv)) return finishCan(true);
            const sub = computeCanContraFlip(iv, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.can) return finishCan(true);
          }
          if (!isBuiltinG && exState.repoHasSetAccessor) {
            for (const pSym of (checker.getPropertiesOfType(given) ?? []) as AnyNode[]) {
              if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
              if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
              for (const we of getSetAccessorWriteEntries(given, pSym, checker)) {
                const wPt = resolveTp(we.writeType, we.tpMap) ?? we.writeType;
                if (wPt && !isPurelyPrimitiveOrNullishType(wPt, checker)) return finishCan(true);
              }
            }
          }
          let ovMem = false;
          for (const entry of getEligibleMemberEntriesForTraversal(
            given,
            isBuiltinG,
            isParamBuiltin,
            () => {
              ovMem = true;
            },
          )) {
            if (entry.isMutableData && slotCarriesFlippableValue(entry.type))
              return finishCan(true);
            const sub = computeCanContraFlip(entry.type, depth + 1, inProgress);
            if (sub.hitCycle) sawCycle = true;
            if (sub.can) return finishCan(true);
          }
          if (ovMem) return finishCan(true);
        }
      }
    } catch {
      return finishCan(true);
    }
    return finishCan(can);
  };
  const typeCanContraFlip = (given: AnyNode | undefined): boolean =>
    computeCanContraFlip(given, 0, new Set<number>()).can;
  const unpackConcreteInputLeaves = (
    inExpr: AnyNode | null,
    inType: AnyNode | undefined,
    leaves: { expr: AnyNode | null; sType: AnyNode; overwrittenKeys?: ReadonlySet<string> }[],
    overflowRef?: { overflow: boolean },
    depth = 0,
    visitedTypes = new Set<number>(),
    polarity: 1 | -1 = 1,
    ignoredTpIds?: ReadonlySet<number>,
    maxDepthSeenRef?: { max: number },
    outerVisited?: ReadonlySet<number>,
    outerHitRef?: { hit: boolean },
  ): void => {
    if (!inType || isPurelyPrimitiveOrNullishType(inType, checker)) return;
    if (maxDepthSeenRef && depth > maxDepthSeenRef.max) maxDepthSeenRef.max = depth;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH || leaves.length >= MAX_UNION_LEAVES) {
      if (overflowRef) overflowRef.overflow = true;
      return;
    }
    const hasIgnored = Boolean(ignoredTpIds && ignoredTpIds.size > 0);
    if (
      (inType.flags & TypeFlags.TypeParameter) !== 0 &&
      hasIgnored &&
      ignoredTpIds!.has(inType.id)
    ) {
      return;
    }
    if ((inType.flags & TypeFlags.Any) !== 0) {
      if (polarity === 1) leaves.push({ expr: inExpr, sType: inType });
      return;
    }
    if (polarity === -1 && !hasIgnored && inExpr === null) {
      if (!typeCanContraFlip(inType)) return;
      const contraId = typeof inType.id === 'number' ? inType.id : -1;
      if (contraId >= 0 && !outerVisited && !visitedTypes.has(contraId * 2 + 1)) {
        const cachedContra = contraEntryCache.get(contraId);
        if (cachedContra !== undefined) {
          if (
            cachedContra.overflow ||
            depth + cachedContra.maxRelDepth > MAX_UNION_TRAVERSAL_DEPTH
          ) {
            if (overflowRef) overflowRef.overflow = true;
          }
          for (const lt of cachedContra.leaves) {
            if (!leaves.some((x) => x.expr === null && (x.sType === lt || x.sType.id === lt.id))) {
              if (leaves.length >= MAX_UNION_LEAVES) {
                if (overflowRef) overflowRef.overflow = true;
                return;
              }
              leaves.push({ expr: null, sType: lt });
            }
          }
          return;
        }
        const subLeaves: {
          expr: AnyNode | null;
          sType: AnyNode;
          overwrittenKeys?: ReadonlySet<string>;
        }[] = [];
        const subOv = { overflow: false };
        const subMaxDepth = { max: 0 };
        const subHitOuter = { hit: false };
        unpackConcreteInputLeaves(
          null,
          inType,
          subLeaves,
          subOv,
          0,
          new Set<number>(),
          -1,
          undefined,
          subMaxDepth,
          visitedTypes,
          subHitOuter,
        );
        if (!subHitOuter.hit && contraEntryCache.size < 16_000) {
          contraEntryCache.set(contraId, {
            leaves: subLeaves.map((x) => x.sType),
            maxRelDepth: subMaxDepth.max,
            overflow: subOv.overflow,
          });
        }
        if (subOv.overflow || depth + subMaxDepth.max > MAX_UNION_TRAVERSAL_DEPTH) {
          if (overflowRef) overflowRef.overflow = true;
        }
        if (maxDepthSeenRef && depth + subMaxDepth.max > maxDepthSeenRef.max) {
          maxDepthSeenRef.max = depth + subMaxDepth.max;
        }
        for (const item of subLeaves) {
          if (
            !leaves.some(
              (x) => x.expr === null && (x.sType === item.sType || x.sType.id === item.sType.id),
            )
          ) {
            if (leaves.length >= MAX_UNION_LEAVES) {
              if (overflowRef) overflowRef.overflow = true;
              break;
            }
            leaves.push(item);
          }
        }
        return;
      }
    }
    const effIgnForType = (
      subT: AnyNode | undefined,
      nextIgn: ReadonlySet<number> | undefined,
    ): ReadonlySet<number> | undefined => {
      if (!nextIgn || nextIgn.size === 0 || !subT || isPurelyPrimitiveOrNullishType(subT, checker))
        return undefined;
      return typeMentionsAnyTpId(subT, nextIgn, 0, new Set<number>(), () => {
        if (overflowRef) overflowRef.overflow = true;
      })
        ? nextIgn
        : undefined;
    };
    const coreTypes: AnyNode[] = [];
    stripOuterNullishOnly(inType, coreTypes);
    const contraPolarity: 1 | -1 = polarity === 1 ? -1 : 1;
    if (polarity === 1) {
      for (const ct of coreTypes) {
        if (
          (ct.flags & SHAPED_OR_DEFERRED) !== 0 &&
          !isPurelyPrimitiveOrNullishType(ct, checker) &&
          (!hasIgnored ||
            !typeMentionsAnyTpId(ct, ignoredTpIds!, 0, new Set<number>(), () => {
              if (overflowRef) overflowRef.overflow = true;
            }))
        ) {
          if (!leaves.some((x) => x.expr === inExpr && (x.sType === ct || x.sType.id === ct.id))) {
            if (leaves.length >= MAX_UNION_LEAVES) {
              if (overflowRef) overflowRef.overflow = true;
              return;
            }
            leaves.push({ expr: inExpr, sType: ct });
          }
        }
      }
    }
    const uExpr = inExpr ? unwrapNoCast(inExpr) : null;
    if (uExpr?.kind === SK.ObjectLiteralExpression) {
      const props = (uExpr.properties ?? []) as AnyNode[];
      if (props.length > MAX_UNION_PART_ITEMS) {
        if (overflowRef) overflowRef.overflow = true;
        return;
      }
      for (const pr of props) {
        if (pr.kind === SK.PropertyAssignment && pr.initializer) {
          const pt = checker.getTypeAtLocation(pr.initializer);
          unpackConcreteInputLeaves(
            pr.initializer,
            pt,
            leaves,
            overflowRef,
            depth + 1,
            visitedTypes,
            polarity,
            effIgnForType(pt, ignoredTpIds),
            maxDepthSeenRef,
            outerVisited,
            outerHitRef,
          );
        } else if (pr.kind === SK.ShorthandPropertyAssignment && pr.name) {
          const vSym = resolveValueSymbolAtNode(pr.name);
          const vt =
            (vSym ? checker.getTypeOfSymbol(vSym) : undefined) ??
            checker.getTypeAtLocation(pr.name);
          unpackConcreteInputLeaves(
            pr.name,
            vt,
            leaves,
            overflowRef,
            depth + 1,
            visitedTypes,
            polarity,
            effIgnForType(vt, ignoredTpIds),
            maxDepthSeenRef,
            outerVisited,
            outerHitRef,
          );
        } else if (pr.kind === SK.SpreadAssignment && pr.expression) {
          const pt = checker.getTypeAtLocation(pr.expression);
          unpackConcreteInputLeaves(
            pr.expression,
            pt,
            leaves,
            overflowRef,
            depth + 1,
            visitedTypes,
            polarity,
            effIgnForType(pt, ignoredTpIds),
            maxDepthSeenRef,
            outerVisited,
            outerHitRef,
          );
        } else if (pr.kind === SK.GetAccessor || pr.kind === SK.MethodDeclaration) {
          const mType = checker.getTypeAtLocation(pr);
          if (mType) {
            unpackConcreteInputLeaves(
              null,
              mType,
              leaves,
              overflowRef,
              depth + 1,
              visitedTypes,
              polarity,
              effIgnForType(mType, ignoredTpIds),
              maxDepthSeenRef,
              outerVisited,
              outerHitRef,
            );
          }
        } else if (pr.kind === SK.SetAccessor) {
          const setSig = checker.getSignatureFromDeclaration?.(pr);
          let sParamT =
            setSig && ((setSig.parameters?.length ?? 0) > 0 || setSig.hasRestParameter)
              ? checker.getParameterType?.(setSig, 0)
              : undefined;
          if (!sParamT && pr.parameters?.[0]) {
            sParamT = checker.getTypeAtLocation(pr.parameters[0]);
          }
          if (sParamT) {
            unpackConcreteInputLeaves(
              null,
              sParamT,
              leaves,
              overflowRef,
              depth + 1,
              visitedTypes,
              contraPolarity,
              effIgnForType(sParamT, ignoredTpIds),
              maxDepthSeenRef,
              outerVisited,
              outerHitRef,
            );
          }
        }
      }
      return;
    }
    if (uExpr?.kind === SK.ArrayLiteralExpression) {
      const elems = (uExpr.elements ?? []) as AnyNode[];
      if (elems.length > MAX_UNION_PART_ITEMS) {
        if (overflowRef) overflowRef.overflow = true;
        return;
      }
      for (const el of elems) {
        if (el.kind === SK.OmittedExpression) continue;
        const innerEl = el.kind === SK.SpreadElement ? el.expression : el;
        if (innerEl) {
          const et = checker.getTypeAtLocation(innerEl);
          unpackConcreteInputLeaves(
            el.kind === SK.SpreadElement ? null : innerEl,
            et,
            leaves,
            overflowRef,
            depth + 1,
            visitedTypes,
            polarity,
            effIgnForType(et, ignoredTpIds),
            maxDepthSeenRef,
            outerVisited,
            outerHitRef,
          );
        }
      }
      return;
    }
    const unpackContainerTypeChildren = (rawCt: AnyNode): void => {
      const pBit = polarity === 1 ? 0 : 1;
      const rawCid = typeof rawCt.id === 'number' ? rawCt.id : -1;
      if (rawCid >= 0) {
        const rawKey = rawCid * 2 + pBit;
        if (outerVisited?.has(rawKey) && outerHitRef) outerHitRef.hit = true;
        if (visitedTypes.has(rawKey)) return;
        visitedTypes.add(rawKey);
      }
      const ct = effective(rawCt, checker) ?? rawCt;
      const cid = typeof ct.id === 'number' ? ct.id : -1;
      if (cid >= 0 && cid !== rawCid) {
        const cKey = cid * 2 + pBit;
        if (outerVisited?.has(cKey) && outerHitRef) outerHitRef.hit = true;
        if (visitedTypes.has(cKey)) return;
        visitedTypes.add(cKey);
      }
      if (
        polarity === 1 &&
        ct !== rawCt &&
        (ct.flags & SHAPED_OR_DEFERRED) !== 0 &&
        !isPurelyPrimitiveOrNullishType(ct, checker) &&
        (!hasIgnored ||
          !typeMentionsAnyTpId(ct, ignoredTpIds!, 0, new Set<number>(), () => {
            if (overflowRef) overflowRef.overflow = true;
          })) &&
        !leaves.some((x) => x.expr === null && (x.sType === ct || x.sType.id === ct.id))
      ) {
        if (leaves.length >= MAX_UNION_LEAVES) {
          if (overflowRef) overflowRef.overflow = true;
          return;
        }
        leaves.push({ expr: null, sType: ct });
      }
      if ((ct.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
        const parts = typesOf(ct);
        if (parts.length > MAX_UNION_PART_ITEMS) {
          if (overflowRef) overflowRef.overflow = true;
          return;
        }
        for (const part of parts) {
          if (!isPurelyPrimitiveOrNullishType(part, checker)) {
            unpackConcreteInputLeaves(
              null,
              part,
              leaves,
              overflowRef,
              depth + 1,
              visitedTypes,
              polarity,
              effIgnForType(part, ignoredTpIds),
              maxDepthSeenRef,
              outerVisited,
              outerHitRef,
            );
          }
        }
        return;
      }
      if ((ct.flags & TypeFlags.Object) === 0) return;
      try {
        const ctSym = ct.getSymbol?.();
        const ctIsBuiltin = Boolean(
          ctSym &&
            isBuiltinLibOnly((ctSym.declarations ?? []) as AnyNode[]) &&
            ((ctSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        const ctIsParamBuiltin = ctIsBuiltin && !isUnparameterizedBuiltinInterface(ct, checker);
        const ctBuiltinGroup =
          ctIsBuiltin && ctSym && COVARIANT_BUILTIN_TYPE_CONTAINERS.has(String(ctSym.name))
            ? builtinContainerGroup(String(ctSym.name))
            : null;
        const allowInheritedBuiltinProps = ctIsParamBuiltin || !ctIsBuiltin;
        if (allowInheritedBuiltinProps) {
          const unwrappedP: AnyNode[] = [];
          unwrapPromiseLike(ct, unwrappedP);
          for (const uv of unwrappedP) {
            if (uv !== ct && uv.id !== ct.id) {
              unpackConcreteInputLeaves(
                null,
                uv,
                leaves,
                overflowRef,
                depth + 1,
                visitedTypes,
                polarity,
                effIgnForType(uv, ignoredTpIds),
                maxDepthSeenRef,
                outerVisited,
                outerHitRef,
              );
            }
          }
        }
        const isNonAnyOrUnknownWritable = (slotT: AnyNode): boolean => {
          const effSlot =
            (slotT.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ? effective(slotT, checker) : slotT;
          if (!effSlot && (slotT.flags & TypeFlags.TypeParameter) !== 0) return false;
          return Boolean(!effSlot || (effSlot.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0);
        };
        const ctIsTup = Boolean(ct.isTupleType?.() || isTupleOrTupleRef(ct));
        const ctIsMutTup = ctIsTup && !isReadonlyTupleType(ct);
        const ctIsMutBuiltin =
          ctIsParamBuiltin && Boolean(ctSym && isMutableBuiltinSink(String(ctSym.name)));
        if (ctIsTup || ct.isTypeReference?.()) {
          const tArgs = (checker.getTypeArguments?.(ct) ?? []) as AnyNode[];
          if (tArgs.length > MAX_UNION_PART_ITEMS) {
            if (overflowRef) overflowRef.overflow = true;
          } else {
            for (let ai = 0; ai < tArgs.length; ai++) {
              const ta = tArgs[ai]!;
              const varMode =
                ctIsParamBuiltin && ctSym && ctBuiltinGroup !== null
                  ? builtinContainerArgVariance(String(ctSym.name), ctBuiltinGroup, ai)
                  : 'cov';
              if (varMode === 'contra') {
                unpackConcreteInputLeaves(
                  null,
                  ta,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  contraPolarity,
                  effIgnForType(ta, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
              } else {
                unpackConcreteInputLeaves(
                  null,
                  ta,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  polarity,
                  effIgnForType(ta, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
                if (
                  (varMode === 'inv' ||
                    ctIsTup ||
                    (polarity === -1 && (ctIsMutTup || ctIsMutBuiltin))) &&
                  isNonAnyOrUnknownWritable(ta)
                ) {
                  unpackConcreteInputLeaves(
                    null,
                    ta,
                    leaves,
                    overflowRef,
                    depth + 1,
                    visitedTypes,
                    contraPolarity,
                    effIgnForType(ta, ignoredTpIds),
                    maxDepthSeenRef,
                    outerVisited,
                    outerHitRef,
                  );
                }
              }
            }
          }
        }
        if ((ct.aliasTypeArguments?.length ?? 0) > 0) {
          const aArgs = (ct.getAliasTypeArguments?.() ?? []) as AnyNode[];
          if (aArgs.length > MAX_UNION_PART_ITEMS) {
            if (overflowRef) overflowRef.overflow = true;
          } else {
            for (const aa of aArgs) {
              unpackConcreteInputLeaves(
                null,
                aa,
                leaves,
                overflowRef,
                depth + 1,
                visitedTypes,
                polarity,
                effIgnForType(aa, ignoredTpIds),
                maxDepthSeenRef,
                outerVisited,
                outerHitRef,
              );
            }
          }
        }
        if (allowInheritedBuiltinProps) {
          const iterElems: AnyNode[] = [];
          collectIterableElementTypes(ct, iterElems, true);
          if (iterElems.length > MAX_UNION_PART_ITEMS) {
            if (overflowRef) overflowRef.overflow = true;
          } else {
            for (const ie of iterElems) {
              if (ie !== ct && ie.id !== ct.id) {
                unpackConcreteInputLeaves(
                  null,
                  ie,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  polarity,
                  effIgnForType(ie, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
              }
            }
          }
          if (!ctIsBuiltin && ct.isClassOrInterface?.() && checker.getBaseTypes) {
            for (const baseT of (checker.getBaseTypes(ct) ?? []) as AnyNode[]) {
              if (baseT && baseT !== ct && baseT.id !== ct.id) {
                unpackConcreteInputLeaves(
                  null,
                  baseT,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  polarity,
                  effIgnForType(baseT, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
              }
            }
          }
          if (
            !(
              (ctIsParamBuiltin && ctBuiltinGroup !== null) ||
              isPureBuiltinTuple(ct, ctSym, ctIsBuiltin)
            )
          ) {
            if (typeHasCallOrConstruct(ct, checker)) {
              for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
                const sigs = (checker.getSignaturesOfType(ct, sigKind) ?? []) as AnyNode[];
                if (sigs.length > MAX_UNION_SIGS) {
                  if (overflowRef) overflowRef.overflow = true;
                  continue;
                }
                for (const cSig of sigs) {
                  const sigIgnored = mergeSigIgnoredTpIds(
                    ignoredTpIds,
                    sigLocalUnconstrainedTpIds(cSig, checker),
                  );
                  const sRet = checker.getReturnTypeOfSignature(cSig);
                  if (sRet) {
                    unpackConcreteInputLeaves(
                      null,
                      sRet,
                      leaves,
                      overflowRef,
                      depth + 1,
                      visitedTypes,
                      polarity,
                      effIgnForType(sRet, sigIgnored),
                      maxDepthSeenRef,
                      outerVisited,
                      outerHitRef,
                    );
                  }
                  const thisSym = cSig.getThisParameter?.();
                  if (thisSym) {
                    const thisT = checker.getTypeOfSymbol(thisSym);
                    if (thisT) {
                      unpackConcreteInputLeaves(
                        null,
                        thisT,
                        leaves,
                        overflowRef,
                        depth + 1,
                        visitedTypes,
                        contraPolarity,
                        effIgnForType(thisT, sigIgnored),
                        maxDepthSeenRef,
                        outerVisited,
                        outerHitRef,
                      );
                    }
                  }
                  const expSigParams = getExpandedSignatureParamTypes(cSig, checker);
                  if (expSigParams.overflow) {
                    if (overflowRef) overflowRef.overflow = true;
                  } else {
                    for (const pType of expSigParams.types) {
                      if (pType) {
                        unpackConcreteInputLeaves(
                          null,
                          pType,
                          leaves,
                          overflowRef,
                          depth + 1,
                          visitedTypes,
                          contraPolarity,
                          effIgnForType(pType, sigIgnored),
                          maxDepthSeenRef,
                          outerVisited,
                          outerHitRef,
                        );
                      }
                    }
                  }
                }
              }
            }
            for (const idxInfo of (checker.getIndexInfosOfType?.(ct) ?? []) as AnyNode[]) {
              const iv = idxInfo?.valueType ?? idxInfo?.type;
              if (iv) {
                unpackConcreteInputLeaves(
                  null,
                  iv,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  polarity,
                  effIgnForType(iv, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
                if (polarity === -1 && !idxInfo.isReadonly && isNonAnyOrUnknownWritable(iv)) {
                  unpackConcreteInputLeaves(
                    null,
                    iv,
                    leaves,
                    overflowRef,
                    depth + 1,
                    visitedTypes,
                    contraPolarity,
                    effIgnForType(iv, ignoredTpIds),
                    maxDepthSeenRef,
                    outerVisited,
                    outerHitRef,
                  );
                }
              }
            }
            if (!ctIsBuiltin && exState.repoHasSetAccessor) {
              for (const pSym of (checker.getPropertiesOfType(ct) ?? []) as AnyNode[]) {
                if (((pSym.flags ?? 0) & SymbolFlags.SetAccessor) === 0) continue;
                if (isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[])) continue;
                for (const wEntry of getSetAccessorWriteEntries(ct, pSym, checker)) {
                  const wPt = resolveTp(wEntry.writeType, wEntry.tpMap) ?? wEntry.writeType;
                  if (wPt) {
                    unpackConcreteInputLeaves(
                      null,
                      wPt,
                      leaves,
                      overflowRef,
                      depth + 1,
                      visitedTypes,
                      contraPolarity,
                      effIgnForType(wPt, ignoredTpIds),
                      maxDepthSeenRef,
                      outerVisited,
                      outerHitRef,
                    );
                  }
                }
              }
            }
            for (const entry of getEligibleMemberEntriesForTraversal(
              ct,
              ctIsBuiltin,
              ctIsParamBuiltin,
              () => {
                if (overflowRef) overflowRef.overflow = true;
              },
            )) {
              unpackConcreteInputLeaves(
                null,
                entry.type,
                leaves,
                overflowRef,
                depth + 1,
                visitedTypes,
                polarity,
                effIgnForType(entry.type, ignoredTpIds),
                maxDepthSeenRef,
                outerVisited,
                outerHitRef,
              );
              if (polarity === -1 && entry.isMutableData && isNonAnyOrUnknownWritable(entry.type)) {
                unpackConcreteInputLeaves(
                  null,
                  entry.type,
                  leaves,
                  overflowRef,
                  depth + 1,
                  visitedTypes,
                  contraPolarity,
                  effIgnForType(entry.type, ignoredTpIds),
                  maxDepthSeenRef,
                  outerVisited,
                  outerHitRef,
                );
              }
            }
          }
        }
      } catch {
        if (overflowRef) overflowRef.overflow = true;
      }
    };
    for (const ct of coreTypes) {
      unpackContainerTypeChildren(ct);
    }
  };
  const appendCapturedConcreteLeaves = (
    baseSig: AnyNode | undefined,
    leaves: { expr: AnyNode | null; sType: AnyNode; overwrittenKeys?: ReadonlySet<string> }[],
    overflowRef: { overflow: boolean },
  ): void => {
    if (!baseSig || !Array.isArray(baseSig.typeParameters) || baseSig.typeParameters.length === 0)
      return;
    const ownTpIds = new Set<number>(baseSig.typeParameters as number[]);
    const capturedConcrete: AnyNode[] = [];
    const bRet = checker.getReturnTypeOfSignature(baseSig);
    if (bRet) extractConcreteLeavesAvoidingTps(bRet, ownTpIds, capturedConcrete, overflowRef);
    const bThisSym = baseSig.getThisParameter?.();
    if (bThisSym) {
      const bThisT = checker.getTypeOfSymbol(bThisSym);
      if (bThisT) extractConcreteLeavesAvoidingTps(bThisT, ownTpIds, capturedConcrete, overflowRef);
    }
    const expBaseParams = getExpandedSignatureParamTypes(baseSig, checker);
    if (expBaseParams.overflow) {
      overflowRef.overflow = true;
    } else {
      for (const bPt of expBaseParams.types) {
        extractConcreteLeavesAvoidingTps(bPt, ownTpIds, capturedConcrete, overflowRef);
      }
    }
    for (const ct of capturedConcrete) {
      if (!leaves.some((x) => x.sType === ct || x.sType.id === ct.id)) {
        unpackConcreteInputLeaves(null, ct, leaves, overflowRef);
      }
    }
  };
  const evalLeavesAgainstUnionTargets = (
    leaves: { expr: AnyNode | null; sType: AnyNode; overwrittenKeys?: ReadonlySet<string> }[],
    unionTargets: AnyNode[],
    depth = 0,
    activePairs?: Set<string>,
  ): { res: ErasedFlowResult; hazardNode: AnyNode | null } => {
    let resAcc: ErasedFlowResult = { hazard: null, sawMutCov: false };
    let hazardNode: AnyNode | null = null;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return {
        res: { hazard: 'stdlib-global-obj', sawMutCov: false },
        hazardNode: leaves[0]?.expr ?? null,
      };
    }
    const pairs = activePairs ?? new Set<string>();
    for (const uType of unionTargets) {
      for (const { expr, sType, overwrittenKeys } of leaves) {
        if (!sType || sType === uType || sType.id === uType.id) continue;
        if ((sType.flags & TypeFlags.Any) !== 0) {
          if (!expr || !isBenignExternalOrPureJsonAnyExpr(expr)) {
            const forged = findForgedTargetCapability(uType, [], false, checker);
            if (forged) {
              return { res: { ...resAcc, hazard: forged }, hazardNode: expr };
            }
          }
          continue;
        }
        if (checker.isTypeAssignableTo) {
          const isIntersectionTarget = (uType.flags & TypeFlags.Intersection) !== 0;
          const assignable = isIntersectionTarget
            ? checker.isTypeAssignableTo(sType, uType) ||
              typesOf(uType).some((part) => part && checker.isTypeAssignableTo(sType, part))
            : checker.isTypeAssignableTo(sType, uType);
          if (!assignable) continue;
        }
        const sSk = classifyStdlibType(sType, false, checker);
        if (sSk) {
          if (!isStdlibRootKind(sSk) || !preservesStdlibRoot(uType, sSk, checker)) {
            return { res: { ...resAcc, hazard: sSk }, hazardNode: expr };
          }
          continue;
        }
        const sBridge =
          (sType.flags & SHAPED_OR_DEFERRED) !== 0 ? getSrcBridgeInfo(sType, checker) : null;
        if (sBridge?.predHazard) {
          return { res: { ...resAcc, hazard: sBridge.predHazard }, hazardNode: expr };
        }
        if (
          sBridge !== null &&
          (bridgeNeedsGeneralFlow(sBridge, expr) ||
            (sBridge.hasCallableCap && typeMayReachCustomCallApplyBind(uType, checker)) ||
            typeHasGenericCallableSig(sType, checker))
        ) {
          const ef = findErasedFlow(sType, uType, checker, depth, pairs);
          resAcc = mergeErasedFlowRes(resAcc, ef);
          if (resAcc.hazard) return { res: resAcc, hazardNode: expr };
          if (sBridge.hasRepoPred) {
            const pHaz = checkContextualPredTarget(uType, checker);
            if (pHaz) return { res: { ...resAcc, hazard: pHaz }, hazardNode: expr };
          }
        }
        if (
          (sType.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
          0
        ) {
          const srcClosed = exprHasNoWidthDroppedProps(expr);
          const uSrc = expr ? unwrapNoCast(expr) : null;
          const srcLitNode = srcClosed && uSrc?.kind === SK.ObjectLiteralExpression ? uSrc : null;
          const rRes = inspectPairReexposure(
            sType,
            uType,
            srcClosed,
            srcLitNode,
            depth,
            pairs,
            overwrittenKeys,
          );
          if (rRes.reexposesCap) resAcc.sawReexposeCap = true;
          if (rRes.hazard) {
            resAcc.hazard = rRes.hazard;
            hazardNode = expr;
            return { res: resAcc, hazardNode };
          }
        }
      }
    }
    return { res: resAcc, hazardNode };
  };
  const checkLeavesAgainstUnionTargets = (
    leaves: { expr: AnyNode | null; sType: AnyNode; overwrittenKeys?: ReadonlySet<string> }[],
    unionTargets: AnyNode[],
    siteNode: AnyNode,
  ): void => {
    if (globalHazardAlreadyFired()) return;
    const { res, hazardNode } = evalLeavesAgainstUnionTargets(
      leaves,
      unionTargets,
      0,
      new Set<string>(),
    );
    const targetNode = hazardNode ?? siteNode;
    recordErasedFlowFlags(res, targetNode);
    if (res.hazard) applyStdlibUncalledHazard(res.hazard, targetNode);
  };
  const evalMultiArmUnionTargetsSelfConsistent = (
    unionTargets: AnyNode[],
    depth = 0,
    activePairs?: Set<string>,
  ): ErasedFlowResult => {
    let resAcc: ErasedFlowResult = { hazard: null, sawMutCov: false };
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false };
    }
    const pairs = activePairs ?? new Set<string>();
    for (const uType of unionTargets) {
      const uArms: AnyNode[] = [];
      stripNullishArms(uType, checker, uArms);
      for (const uArm of uArms) {
        if (
          !uArm ||
          isPurelyPrimitiveOrNullishType(uArm, checker) ||
          (uArm.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0
        ) {
          continue;
        }
        const ef = findErasedFlow(uArm, uType, checker, depth, pairs);
        resAcc = mergeErasedFlowRes(resAcc, ef);
        if (resAcc.hazard) return resAcc;
        const rRes = inspectPairReexposure(uArm, uType, false, null, depth, pairs);
        if (rRes.reexposesCap) resAcc.sawReexposeCap = true;
        if (rRes.hazard) {
          resAcc.hazard = rRes.hazard;
          return resAcc;
        }
      }
    }
    return resAcc;
  };
  const checkMultiArmUnionTargetsSelfConsistent = (
    unionTargets: AnyNode[],
    siteNode: AnyNode,
  ): void => {
    if (globalHazardAlreadyFired()) return;
    const res = evalMultiArmUnionTargetsSelfConsistent(unionTargets, 0, new Set<string>());
    recordErasedFlowFlags(res, siteNode);
    if (res.hazard) applyStdlibUncalledHazard(res.hazard, siteNode);
  };
  const symbolHasGenericDecl = (rawSym: AnyNode): boolean => {
    const sym = resolveUnaliasedSym(rawSym);
    if (!sym) return false;
    const sid = typeof sym.id === 'number' && sym.id > 0 ? sym.id : -1;
    if (sid > 0) {
      const hit = symHasGenDeclCache.get(sid);
      if (hit !== undefined) return hit;
    }
    const decls = (sym.declarations ?? []) as AnyNode[];
    if (decls.length === 0 || isBuiltinLibOnly(decls)) {
      if (sid > 0 && symHasGenDeclCache.size < 32_000) symHasGenDeclCache.set(sid, false);
      return false;
    }
    let res = false;
    for (const h of decls) {
      if (!String(h.path ?? '').startsWith(`${VROOT}/`)) continue;
      const dn = typeof h.resolve === 'function' ? h.resolve() : h;
      if (!dn) continue;
      if ((dn.typeParameters?.length ?? 0) > 0) {
        res = true;
        break;
      }
      if (
        (dn.kind === SK.FunctionDeclaration ||
          dn.kind === SK.MethodDeclaration ||
          dn.kind === SK.Constructor) &&
        !dn.body
      ) {
        res = true;
        break;
      }
    }
    if (!res) {
      try {
        const symT = checker.getTypeOfSymbol(sym);
        if (symT && typeHasGenericCallableSig(symT, checker)) res = true;
      } catch {
        // Ignore optional generic symbol type check error.
      }
    }
    if (sid > 0 && symHasGenDeclCache.size < 32_000) symHasGenDeclCache.set(sid, res);
    return res;
  };
  const getRawGenSig = (sig: AnyNode | undefined): AnyNode | undefined => {
    if (!sig) return undefined;
    const tgt = sig.getTarget?.();
    const sOwnTps =
      (sig.typeParameters?.length ?? 0) > 0 ? ((sig.getTypeParameters?.() ?? []) as AnyNode[]) : [];
    if (sOwnTps.length > 0) {
      if (!tgt || tgt === sig || (tgt.typeParameters?.length ?? 0) === 0) return sig;
      const tgtTps = (tgt.getTypeParameters?.() ?? []) as AnyNode[];
      if (sOwnTps.length === tgtTps.length) {
        const sOwnIdSet = new Set<number>();
        for (const tp of sOwnTps) {
          if (tp && typeof tp.id === 'number') sOwnIdSet.add(tp.id);
        }
        const tgtIdSet = new Set<number>();
        let symsMatch = true;
        for (let ti = 0; ti < tgtTps.length; ti++) {
          const sTp = sOwnTps[ti];
          const tTp = tgtTps[ti];
          if (tTp && typeof tTp.id === 'number') tgtIdSet.add(tTp.id);
          const sSym = sTp?.getSymbol?.();
          const tSym = tTp?.getSymbol?.();
          if (!sSym || !tSym || sSym !== tSym) {
            symsMatch = false;
            break;
          }
        }
        if (symsMatch) {
          const checkMap = new Map<number, AnyNode>();
          const checkConflicts = new Set<number>();
          matchSigTpBindings(tgt, sig, tgtIdSet, null, null, checkMap, checkConflicts);
          let outerOnlyInst = true;
          for (const tId of tgtIdSet) {
            if (checkConflicts.has(tId)) {
              outerOnlyInst = false;
              break;
            }
            const bound = checkMap.get(tId);
            if (
              bound &&
              ((bound.flags & TypeFlags.TypeParameter) === 0 || !sOwnIdSet.has(bound.id))
            ) {
              outerOnlyInst = false;
              break;
            }
          }
          if (outerOnlyInst) return sig;
        }
      }
      if (tgtTps.length > 0) return tgt;
      return sig;
    }
    if (tgt && (tgt.typeParameters?.length ?? 0) > 0) return tgt;
    const declH = sig.declaration ?? tgt?.declaration;
    if (declH && checker.getSignatureFromDeclaration) {
      const dNode = typeof declH.resolve === 'function' ? declH.resolve() : declH;
      if ((dNode?.typeParameters?.length ?? 0) > 0) {
        const declSig = checker.getSignatureFromDeclaration(dNode);
        if (declSig && (declSig.typeParameters?.length ?? 0) > 0) return declSig;
      }
    }
    return undefined;
  };
  const getUninstantiatedSourceType = (
    rawExpr: AnyNode | undefined,
    exprType: AnyNode | undefined,
  ): AnyNode | undefined => {
    if (!rawExpr) return undefined;
    const u = unwrapNoCast(rawExpr) ?? rawExpr;
    try {
      if (u.kind === SK.Identifier) {
        const vSym = resolveValueSymbolAtNode(u) ?? checker.getSymbolAtLocation(u);
        if (!vSym || isBuiltinLibOnly((vSym.declarations ?? []) as AnyNode[])) return undefined;
        const symType = checker.getTypeOfSymbol(vSym);
        if (symType && (!exprType || (symType !== exprType && symType.id !== exprType.id))) {
          return symType;
        }
      } else if (
        u.kind === SK.PropertyAccessExpression &&
        u.expression &&
        u.name?.kind === SK.Identifier
      ) {
        const recvT = checker.getTypeAtLocation(u.expression);
        const pSym = recvT ? getPropSymbolOfType(recvT, String(u.name.text), checker) : undefined;
        const propT = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
        if (propT && (!exprType || (propT !== exprType && propT.id !== exprType.id))) {
          return propT;
        }
      } else if (
        u.kind === SK.ElementAccessExpression &&
        u.expression &&
        LITERAL_KEY.has(u.argumentExpression?.kind)
      ) {
        const recvT = checker.getTypeAtLocation(u.expression);
        const pSym = recvT
          ? getPropSymbolOfType(recvT, String(u.argumentExpression.text), checker)
          : undefined;
        const propT = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
        if (propT && (!exprType || (propT !== exprType && propT.id !== exprType.id))) {
          return propT;
        }
      }
    } catch {
      // Ignore optional uninstantiated type lookup error.
    }
    return undefined;
  };
  const checkDeclSigToTargetType = (
    declNode: AnyNode | undefined,
    targetType: AnyNode | undefined,
    siteNode: AnyNode,
  ): StdlibSpecialKind | null => {
    if (!declNode || !targetType || (declNode.typeParameters?.length ?? 0) === 0) return null;
    if (
      declNode.kind !== SK.ArrowFunction &&
      declNode.kind !== SK.FunctionExpression &&
      declNode.kind !== SK.MethodDeclaration
    ) {
      return null;
    }
    try {
      const declSig = checker.getSignatureFromDeclaration?.(declNode);
      if (!declSig || (declSig.typeParameters?.length ?? 0) === 0) return null;
      const inspectDst = (givenDst: AnyNode, dDepth: number): StdlibSpecialKind | null => {
        if (!givenDst || dDepth > 4) return null;
        const eff = effective(givenDst, checker);
        if (!eff) return null;
        const arms: AnyNode[] = [];
        stripNullishArms(eff, checker, arms);
        for (const arm of arms) {
          if ((arm.flags & TypeFlags.Intersection) !== 0) {
            for (const part of typesOf(arm)) {
              const sub = inspectDst(part, dDepth + 1);
              if (sub) return sub;
            }
            continue;
          }
          if ((arm.flags & TypeFlags.Object) === 0) continue;
          for (const dSig of (checker.getSignaturesOfType(arm, SignatureKind.Call) ??
            []) as AnyNode[]) {
            const haz = checkSigPairAt(dSig, declSig, siteNode);
            if (haz) return haz;
          }
        }
        return null;
      };
      return inspectDst(targetType, 0);
    } catch {
      return null;
    }
  };
  resolver.checkGenericSigInstHook = (
    dSig,
    sSig,
    _chk,
    depth,
    activePairs,
    skipDstPred,
    skipBareTpSlotLoss,
    dTpMap,
    sTpMap,
    eqTpPairs,
    dIgnoredTpIds,
    sIgnoredTpIds,
    unionSelfUnassignableArm,
  ): ErasedFlowResult | null => {
    const rawGenSig = getRawGenSig(sSig);
    if (!rawGenSig) return null;
    if (depth > MAX_UNION_TRAVERSAL_DEPTH) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false };
    }
    const rawGenTps = (rawGenSig.getTypeParameters?.() ?? []) as AnyNode[];
    if (rawGenTps.length === 0) return null;
    const rawGenTpIdSet = new Set<number>();
    for (const tp of rawGenTps) {
      if (tp && typeof tp.id === 'number') rawGenTpIdSet.add(tp.id);
    }
    if (rawGenTpIdSet.size === 0) return null;
    const outerOnlySTpMap = new Map<number, AnyNode>(sTpMap ?? []);
    if (rawGenSig !== sSig) {
      const instSrcMap = new Map<number, AnyNode>();
      const instSrcConflicts = new Set<number>();
      matchSigTpBindings(rawGenSig, sSig, null, null, sTpMap, instSrcMap, instSrcConflicts);
      for (const [tpId, boundVal] of instSrcMap) {
        if (!rawGenTpIdSet.has(tpId) && !outerOnlySTpMap.has(tpId) && !instSrcConflicts.has(tpId)) {
          outerOnlySTpMap.set(tpId, boundVal);
        }
      }
    }
    const effectiveSTpMap: TpSubstMap | null | undefined =
      outerOnlySTpMap.size > 0 ? outerOnlySTpMap : sTpMap;
    const dOwnTps = (
      (dSig.typeParameters?.length ?? 0) > 0 ? (dSig.getTypeParameters?.() ?? []) : []
    ) as AnyNode[];
    const matchedMap = new Map<number, AnyNode>();
    const matchedConflicts = new Set<number>();
    const matchedCands = new Map<number, AnyNode[]>();
    const conflictOverflowRef = { overflow: false };
    matchSigTpBindings(
      rawGenSig,
      dSig,
      rawGenTpIdSet,
      dTpMap,
      effectiveSTpMap,
      matchedMap,
      matchedConflicts,
      matchedCands,
      conflictOverflowRef,
    );
    if (conflictOverflowRef.overflow) {
      return { hazard: 'stdlib-global-obj', sawMutCov: false };
    }
    const sigMentionsTpId = (sig: AnyNode, tpId: number): boolean => {
      const tpSet = new Set<number>([tpId]);
      const checkSlot = (t: AnyNode | undefined): boolean =>
        Boolean(t && typeContainsAnyDeferredTp(t, tpSet, 0, new Set<number>(), undefined, true));
      const retT = checker.getReturnTypeOfSignature(sig);
      if (checkSlot(retT)) return true;
      const thSym = sig.getThisParameter?.();
      if (thSym && checkSlot(checker.getTypeOfSymbol(thSym))) return true;
      const shape = getSigExpandedShape(sig, checker);
      if (shape.overflow) return true;
      if (shape.positional.some((pt) => checkSlot(pt))) return true;
      if (shape.tail !== undefined && checkSlot(shape.tail)) return true;
      if (shape.restContainer !== undefined && checkSlot(shape.restContainer)) return true;
      return shape.flatTypes.some((ft) => checkSlot(ft));
    };
    const unpairedSrcTpIds = new Set<number>();
    for (const tp of rawGenTps) {
      const tpId = tp?.id;
      if (typeof tpId !== 'number') continue;
      if (sTpMap?.has(tpId)) continue;
      const pairedSet = eqTpPairs?.get(tpId);
      if (pairedSet && dOwnTps.length === rawGenTps.length) {
        const bound = matchedMap.get(tpId);
        const resolvedBound = bound ? (resolveTp(bound, dTpMap) ?? bound) : undefined;
        const boundMatchesPaired = resolvedBound
          ? (resolvedBound.flags & TypeFlags.TypeParameter) !== 0 && pairedSet.has(resolvedBound.id)
          : !sigMentionsTpId(rawGenSig, tpId);
        if (boundMatchesPaired && !matchedConflicts.has(tpId)) {
          continue;
        }
      }
      unpairedSrcTpIds.add(tpId);
    }
    if (unpairedSrcTpIds.size === 0) return null;
    const dId = typeof dSig.id === 'number' ? dSig.id : -1;
    const sId = typeof sSig.id === 'number' ? sSig.id : -1;
    const rId = typeof rawGenSig.id === 'number' ? rawGenSig.id : -1;
    const canMemoSigInst =
      depth === 0 &&
      dId >= 0 &&
      rId >= 0 &&
      !(dTpMap && dTpMap.size > 0) &&
      !(sTpMap && sTpMap.size > 0) &&
      !(dIgnoredTpIds && dIgnoredTpIds.size > 0) &&
      !(sIgnoredTpIds && sIgnoredTpIds.size > 0);
    const memoKey = canMemoSigInst
      ? `${dId}:${sId}:${rId}:${exState.projectReexposedWidthCapSite ? 1 : 0}:${exState.projectCovariantMutableOpaqueSite ? 1 : 0}`
      : '';
    if (memoKey) {
      const cached = sigInstEvalCache.get(memoKey);
      if (cached !== undefined) return cached;
    }
    const pairKey = dId >= 0 && rId >= 0 ? `sigInst:${dId}:${rId}` : '';
    if (pairKey) {
      if (activePairs.has(pairKey)) return null;
      activePairs.add(pairKey);
    }
    const finishSigInst = (res: ErasedFlowResult): ErasedFlowResult => {
      if (memoKey && sigInstEvalCache.size < 32_000) {
        sigInstEvalCache.set(memoKey, res);
      }
      return res;
    };
    try {
      let resAcc: ErasedFlowResult = { hazard: null, sawMutCov: false };
      const mergedSTpMap = new Map<number, AnyNode>(effectiveSTpMap ?? []);
      for (const [tpId, boundT] of matchedMap) {
        if (!mergedSTpMap.has(tpId)) {
          mergedSTpMap.set(tpId, resolveTp(boundT, dTpMap) ?? boundT);
        }
      }
      const conflictingTps: { tpId: number; tp: AnyNode; cands: AnyNode[] }[] = [];
      for (const tp of rawGenTps) {
        const tpId = tp?.id;
        if (typeof tpId !== 'number' || !unpairedSrcTpIds.has(tpId)) continue;
        const rawList = matchedCands.get(tpId);
        if (!rawList || rawList.length <= 1) continue;
        const dedup: AnyNode[] = [];
        for (const c of rawList) {
          const rc = resolveTp(c, dTpMap) ?? c;
          if (rc && !dedup.some((x) => x === rc || (typeof x.id === 'number' && x.id === rc.id))) {
            dedup.push(rc);
          }
        }
        if (dedup.length === 1 && !mergedSTpMap.has(tpId)) {
          mergedSTpMap.set(tpId, dedup[0]!);
        } else if (dedup.length > 1) {
          conflictingTps.push({ tpId, tp, cands: dedup });
        }
      }
      const getTpDeclaredConstraint = (
        tpNode: AnyNode,
        tpId: number,
        tpSub: TpSubstMap,
      ): AnyNode | undefined => {
        try {
          const rawC =
            (tpNode.flags & TypeFlags.TypeParameter) !== 0
              ? checker.getConstraintOfTypeParameter?.(tpNode)
              : checker.getBaseConstraintOfType?.(tpNode);
          if (!rawC || rawC === tpNode || rawC.id === tpNode.id) return undefined;
          if ((rawC.flags & DEFERRED_TYPE_PARAM_FLAGS) === 0) return rawC;
          const withoutSelf = new Map<number, AnyNode>(tpSub);
          withoutSelf.delete(tpId);
          return (
            effectiveWithTp(rawC, checker, withoutSelf) ?? resolveTp(rawC, withoutSelf) ?? rawC
          );
        } catch {
          return undefined;
        }
      };
      for (const tp of rawGenTps) {
        const tpId = tp?.id;
        if (typeof tpId !== 'number' || !unpairedSrcTpIds.has(tpId)) continue;
        const boundT = mergedSTpMap.get(tpId);
        if (!boundT) continue;
        const constraintT = getTpDeclaredConstraint(tp, tpId, mergedSTpMap);
        if (constraintT) {
          const cRes = evalTypeArgAgainstConstraint(
            boundT,
            constraintT,
            mergedSTpMap,
            depth + 1,
            activePairs,
            dTpMap,
          );
          resAcc = mergeErasedFlowRes(resAcc, cRes);
          if (resAcc.hazard) return finishSigInst(resAcc);
        }
      }
      let evaluatedFullSig = false;
      if (mergedSTpMap.size > (sTpMap?.size ?? 0) && conflictingTps.length === 0) {
        evaluatedFullSig = true;
        const nextSIgn: Set<number> | undefined = sIgnoredTpIds
          ? new Set<number>(sIgnoredTpIds)
          : undefined;
        if (nextSIgn) {
          for (const tpId of mergedSTpMap.keys()) nextSIgn.delete(tpId);
        }
        const subCmp = compareSignaturePair(
          dSig,
          rawGenSig,
          checker,
          depth + 1,
          activePairs,
          skipDstPred,
          skipBareTpSlotLoss,
          dTpMap,
          mergedSTpMap,
          buildSigEqTpPairs(dSig, rawGenSig, checker, eqTpPairs),
          dIgnoredTpIds,
          nextSIgn,
          unionSelfUnassignableArm,
        );
        resAcc = mergeErasedFlowRes(resAcc, subCmp);
        if (resAcc.hazard) return finishSigInst(resAcc);
      }
      for (const { tpId, tp, cands } of conflictingTps) {
        evaluatedFullSig = true;
        const hasUnknownCand = cands.some((c) => (c.flags & TypeFlags.Unknown) !== 0);
        for (const candT of cands) {
          if (
            hasUnknownCand &&
            (candT.flags & (TypeFlags.Unknown | PURE_PRIMITIVE_OR_NULLISH_FLAGS)) === 0
          ) {
            const forgedUnknownHaz = findForgedTargetCapability(candT, [], false, checker);
            if (forgedUnknownHaz) {
              return finishSigInst({ hazard: forgedUnknownHaz, sawMutCov: true });
            }
            if (computeDstReexposureCand(candT).hasAnyReexpose) {
              resAcc.sawReexposeCap = true;
            }
          }
          const altMap = new Map<number, AnyNode>(mergedSTpMap);
          for (const other of conflictingTps) {
            if (other.tpId !== tpId && !altMap.has(other.tpId) && other.cands[0]) {
              altMap.set(other.tpId, other.cands[0]);
            }
          }
          altMap.set(tpId, candT);
          const constraintT = getTpDeclaredConstraint(tp, tpId, altMap);
          if (constraintT) {
            const cRes = evalTypeArgAgainstConstraint(
              candT,
              constraintT,
              altMap,
              depth + 1,
              activePairs,
              dTpMap,
            );
            resAcc = mergeErasedFlowRes(resAcc, cRes);
            if (resAcc.hazard) return finishSigInst(resAcc);
          }
          const nextAltIgn: Set<number> | undefined = sIgnoredTpIds
            ? new Set<number>(sIgnoredTpIds)
            : undefined;
          if (nextAltIgn) {
            for (const id of altMap.keys()) nextAltIgn.delete(id);
          }
          const altCmp = compareSignaturePair(
            dSig,
            rawGenSig,
            checker,
            depth + 1,
            activePairs,
            skipDstPred,
            skipBareTpSlotLoss,
            dTpMap,
            altMap,
            buildSigEqTpPairs(dSig, rawGenSig, checker, eqTpPairs),
            dIgnoredTpIds,
            nextAltIgn,
            unionSelfUnassignableArm,
          );
          resAcc = mergeErasedFlowRes(resAcc, altCmp);
          if (resAcc.hazard) return finishSigInst(resAcc);
        }
      }
      const overflowRef = { overflow: false };
      const unionTargets: AnyNode[] = [];
      const dRet = resolveTp(checker.getReturnTypeOfSignature(dSig), dTpMap);
      const rRet = checker.getReturnTypeOfSignature(rawGenSig);
      const retMentionsUnpaired = Boolean(
        rRet &&
          typeContainsAnyDeferredTp(
            rRet,
            unpairedSrcTpIds,
            0,
            new Set<number>(),
            () => {
              overflowRef.overflow = true;
            },
            true,
          ),
      );
      if (dRet && retMentionsUnpaired) {
        collectNestedUnionTargets(dRet, unionTargets, true, overflowRef);
        if (
          unionTargets.length === 0 &&
          (dRet.flags & TypeFlags.Object) !== 0 &&
          (dRet.aliasTypeArguments?.length ?? 0) > 0 &&
          computeDstReexposureCand(dRet).hasDirectForged
        ) {
          unionTargets.push(dRet);
        }
      }
      const dSigShape = getSigExpandedShape(dSig, checker);
      const rawGenShape = getSigExpandedShape(rawGenSig, checker);
      const dThisSym = dSig.getThisParameter?.();
      const dThisT = dThisSym ? resolveTp(checker.getTypeOfSymbol(dThisSym), dTpMap) : undefined;
      const rThisSym = rawGenSig.getThisParameter?.();
      const rThisT = rThisSym ? checker.getTypeOfSymbol(rThisSym) : undefined;
      if (dThisT) {
        const thisMentions = Boolean(
          rThisT &&
            typeContainsAnyDeferredTp(
              rThisT,
              unpairedSrcTpIds,
              0,
              new Set<number>(),
              () => {
                overflowRef.overflow = true;
              },
              true,
            ),
        );
        collectCallableParamUnionTargets(dThisT, unionTargets, overflowRef, thisMentions);
      }
      if (dSigShape.overflow || rawGenShape.overflow) {
        overflowRef.overflow = true;
      } else {
        const seenInstParamIds = new Set<number>();
        const rawRestMut = Boolean(
          rawGenShape.restContainer &&
            typeContainsAnyDeferredTp(
              rawGenShape.restContainer,
              unpairedSrcTpIds,
              0,
              new Set<number>(),
              () => {
                overflowRef.overflow = true;
              },
              true,
            ),
        );
        for (let pi = 0; pi < dSigShape.positional.length; pi++) {
          const pType = resolveTp(dSigShape.positional[pi]!, dTpMap) ?? dSigShape.positional[pi]!;
          if (typeof pType.id === 'number') seenInstParamIds.add(pType.id);
          const rPt = slotParamAtOrTail(rawGenSig, rawGenShape, pi, checker);
          const rMentions = Boolean(
            (rPt &&
              typeContainsAnyDeferredTp(
                rPt,
                unpairedSrcTpIds,
                0,
                new Set<number>(),
                () => {
                  overflowRef.overflow = true;
                },
                true,
              )) ||
              (pi >= rawGenShape.positional.length && rawRestMut),
          );
          collectCallableParamUnionTargets(pType, unionTargets, overflowRef, rMentions);
        }
        if (dSigShape.tail !== undefined) {
          const tailRes = resolveTp(dSigShape.tail, dTpMap) ?? dSigShape.tail;
          if (typeof tailRes.id === 'number') seenInstParamIds.add(tailRes.id);
          const rTail =
            slotParamAtOrTail(rawGenSig, rawGenShape, dSigShape.positional.length, checker) ??
            rawGenShape.tail;
          const tailMentions = Boolean(
            (rTail &&
              typeContainsAnyDeferredTp(
                rTail,
                unpairedSrcTpIds,
                0,
                new Set<number>(),
                () => {
                  overflowRef.overflow = true;
                },
                true,
              )) ||
              rawRestMut,
          );
          collectCallableParamUnionTargets(tailRes, unionTargets, overflowRef, tailMentions);
        }
        for (const ft of dSigShape.flatTypes) {
          const ftRes = resolveTp(ft, dTpMap) ?? ft;
          if (typeof ftRes.id === 'number' && seenInstParamIds.has(ftRes.id)) continue;
          collectCallableParamUnionTargets(ftRes, unionTargets, overflowRef, rawRestMut);
        }
      }
      if (overflowRef.overflow) {
        return finishSigInst({ hazard: 'stdlib-global-obj', sawMutCov: resAcc.sawMutCov });
      }
      if (unionTargets.length > 0) {
        const leaves: {
          expr: AnyNode | null;
          sType: AnyNode;
          overwrittenKeys?: ReadonlySet<string>;
        }[] = [];
        if (dThisT) {
          unpackConcreteInputLeaves(
            null,
            dThisT,
            leaves,
            overflowRef,
            0,
            new Set<number>(),
            1,
            dIgnoredTpIds,
          );
        }
        const seenLeafParamIds = new Set<number>();
        for (const pt of dSigShape.positional) {
          const ptRes = resolveTp(pt, dTpMap) ?? pt;
          if (typeof ptRes.id === 'number') {
            if (seenLeafParamIds.has(ptRes.id)) continue;
            seenLeafParamIds.add(ptRes.id);
          }
          unpackConcreteInputLeaves(
            null,
            ptRes,
            leaves,
            overflowRef,
            0,
            new Set<number>(),
            1,
            dIgnoredTpIds,
          );
        }
        if (dSigShape.tail !== undefined) {
          const tailRes = resolveTp(dSigShape.tail, dTpMap) ?? dSigShape.tail;
          unpackConcreteInputLeaves(
            null,
            tailRes,
            leaves,
            overflowRef,
            0,
            new Set<number>(),
            1,
            dIgnoredTpIds,
          );
        }
        for (const ft of dSigShape.flatTypes) {
          const ftRes = resolveTp(ft, dTpMap) ?? ft;
          if (typeof ftRes.id === 'number' && seenLeafParamIds.has(ftRes.id)) continue;
          unpackConcreteInputLeaves(
            null,
            ftRes,
            leaves,
            overflowRef,
            0,
            new Set<number>(),
            1,
            dIgnoredTpIds,
          );
        }
        appendCapturedConcreteLeaves(rawGenSig, leaves, overflowRef);
        if (overflowRef.overflow) {
          return finishSigInst({ hazard: 'stdlib-global-obj', sawMutCov: resAcc.sawMutCov });
        }
        if (leaves.length > 0) {
          const lRes = evalLeavesAgainstUnionTargets(leaves, unionTargets, depth + 1, activePairs);
          resAcc = mergeErasedFlowRes(resAcc, lRes.res);
          if (resAcc.hazard) return finishSigInst(resAcc);
        }
        const mRes = evalMultiArmUnionTargetsSelfConsistent(unionTargets, depth + 1, activePairs);
        resAcc = mergeErasedFlowRes(resAcc, mRes);
        if (resAcc.hazard) return finishSigInst(resAcc);
      }
      if (evaluatedFullSig) resAcc = { ...resAcc, evaluatedSig: true };
      return finishSigInst(resAcc);
    } finally {
      if (pairKey) activePairs.delete(pairKey);
    }
  };
  return {
    resolveValueSymbolAtNode,
    FN_COMPAT_PROPS,
    isBenignExternalOrPureJsonAnyExpr,
    isUntypedCallableOrAny,
    typeCarriesAny,
    canBeFunction,
    isProvablyNonCallableDataOnly,
    containerCarriesMutableSlot,
    inspectMutatorMember,
    ANNEX_B_PROTO_KEYS,
    extractClosedOwnKeyFromProp,
    isClosedKeyObjectLiteral,
    isPlainDataObjectLiteral,
    exprHasNoWidthDroppedProps,
    unwrapPromiseLike,
    collectIterableElementTypes,
    typeCarriesForgeAnyVariance,
    computeDstReexposureCand,
    checkHiddenPropReexposure,
    checkErasedFlowAt,
    bridgeNeedsGeneralFlow,
    checkSigPairAt,
    checkBaseParamErasedFlow,
    checkExprFlowToExplicitThis,
    resolveClassInstanceAndCtorTypes,
    findOwnerPropSymForMember,
    resolveMemberPropKey,
    resolveSuperReceiverType,
    collectExplicitThisSigsOnCallableType,
    collectExplicitThisSigsOnObjectProps,
    checkSelfExplicitThisOnType,
    inspectFnProtoMember,
    checkMemberCallExplicitThis,
    checkExplicitThisSpoofOnCall,
    pendingStdlibCallNodes,
    instCheckCallNodes,
    genericUnionCandCalls,
    isUnresolvedExternalImportSym,
    hasUnresolvedExternalImportRoot,
    recordOrFireLateRes,
    resolveUnaliasedSym,
    collectConstrainedTpDeclsFromSym,
    extractTpDeclsFromSigDecl,
    buildSiblingTpMap,
    checkTypeArgAgainstConstraint,
    validateArgsAgainstTpDecls,
    collectNestedUnionTargets,
    typeContainsAnyTp,
    collectCallableParamUnionTargets,
    stripOuterNullishOnly,
    unpackConcreteInputLeaves,
    appendCapturedConcreteLeaves,
    checkLeavesAgainstUnionTargets,
    checkMultiArmUnionTargetsSelfConsistent,
    symbolHasGenericDecl,
    getUninstantiatedSourceType,
    checkDeclSigToTargetType,
  };
}
