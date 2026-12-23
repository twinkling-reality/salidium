/**
 * Stage 3c analysis pass: executes per-file compiler resolution over collected FileWork items
 * (imports, calls, tagged templates, stdlib reads, value uses, aliases, computed keys, closures,
 * heritage, heap writes, and base types).
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import { SignatureKind, SymbolFlags, TypeFlags } from 'typescript/unstable/sync';
import {
  assignmentTarget,
  calleeName,
  constEvalComputedKey,
  contextRoot,
  contextual,
  DECLARATION_FILE,
  DEFERRED_TYPE_PARAM_FLAGS,
  FN_PROTO_THIS_BIND_NAMES,
  fnBodyUsesArguments,
  hasModifier,
  isAstPureNonCapabilityWriteExpr,
  isCandidateHeapWritePayload,
  isCanonicalNumericPropertyName,
  isGlobalObjExpr,
  isInTypePosition,
  isProvablyPredicateFreeTypeNode,
  isSafeNonEscapingParent,
  LITERAL_KEY,
  lineAt,
  MUTATING_COLLECTION_METHOD_NAMES,
  NESTING,
  NO_CAST_WRAPPERS,
  NOT_A_VALUE,
  nameOf,
  oneLine,
  outer,
  outerNoCast,
  SHAPED_OR_DEFERRED,
  STDLIB_BRIDGE_AND_NAMESPACE_KEYS,
  STDLIB_HAZARD_MEMBER_NAMES,
  staticKeyTextOfNode,
  staticMemberKeyName,
  unwrap,
  unwrapNoCast,
  VALUE_ASSIGN_OPS,
  WRAPPERS,
} from './extract-ast.ts';
import { createProjectResolver } from './extract-resolve-flow.ts';
import { createFileInstantiator } from './extract-resolve-inst.ts';
import type { ExtractState } from './extract-state.ts';
import type {
  AnyNode,
  EvolvingDestructStep,
  EvolvingWriteCand,
  FileWork,
  PreciseCall,
  PreciseDecl,
  PreciseHow,
  PreciseUse,
  SrcBridgeEntry,
  StdlibSpecialKind,
  TpSubstMap,
} from './extract-types.ts';
import { VROOT } from './vfs.ts';

export function resolveProjectWorks(
  exState: ExtractState,
  works: Iterable<{ work: FileWork; checker: AnyNode; program?: AnyNode }>,
  buildPartialAlready: boolean,
): void {
  const {
    decls,
    calls,
    valueRefs,
    nameUses,
    memberReads,
    typeOpens,
    bases,
    externalBases,
    globalStringCode,
    fileByCanon,
    callableNames,
    aliases,

    headerStarReexports,
    reexports,
    escapes,
    tsBodySigDeclKeys,
    potentiallyGenericDeclIds,
    enclosingGenericContainerKeys,
    nonCallContainerKeys,
    nonCtorContainerKeys,
    reassignedIdentNames,
    freshLiteralConstVarDeclKeys,
    globalImportedExportNames,

    pushAliasName,
    pushUnresolvedImport,
    possiblyHere,
    pushChildrenReversed,
    room,
  } = exState;
  const resolver = createProjectResolver(exState, buildPartialAlready);
  const {
    targetsOf,
    moduleFile,
    typesOf,
    effective,
    resolveTp,
    effectiveWithTp,
    mergeTpMaps,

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

    isTupleOrTupleRef,

    getPropSymbolOfType,
    propSymIsReadonlyFast,
    typeHasCallOrConstruct,

    MAX_UNION_TRAVERSAL_DEPTH,

    MAX_UNION_PARAMS,

    MAX_UNION_LEAVES,

    getSigExpandedShape,
    getExpandedSignatureParamTypes,
    slotParamAtOrTail,

    collectOwnerTpMap,
    getSetAccessorWriteEntries,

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

    getSrcBridgeInfo,
    globalHazardAlreadyFired,

    typeMayReachCustomCallApplyBind,
    typeHasGenericCallableSig,

    symbolMayHaveUserTypePredicate,

    isOpaqueObjectEnumTarget,
    PURE_PRIMITIVE_OR_NULLISH_FLAGS,
    isPurelyPrimitiveOrNullishType,

    findForgedTargetCapability,
    evalLateBoundMembersVsTarget,
    checkIndexVsResolvedProps,
    checkCallUserTypePredicate,
    checkContextualPredTarget,
    checkCallableTypeUserPredicates,
    safeBatchTypes,

    symHasHeritageCache,
    checkedInstVisited,

    isCachedOpaqueSlotType,
    wrapProjectChecker,
  } = resolver;

  for (const { work, checker: rawChecker, program: workProgram } of works) {
    if (workProgram) resolver.activeProgram = workProgram;
    const checker = wrapProjectChecker(rawChecker);
    const at = (n: AnyNode) => lineAt(work.starts, n.getStart(work.sf));
    const outsideArgs: AnyNode[] = [...work.uncalledArgs];
    const globalEnumNodes: AnyNode[] = [...work.globalEnumNodes];
    const opaqueEnumArgNodes: AnyNode[] = [];
    const pendingReflectApplyCalls: { fnExpr: AnyNode; thisArgExpr: AnyNode; callNode: AnyNode }[] =
      [];
    const applyStdlibCallHazard = (kind: StdlibSpecialKind, callNode: AnyNode): void => {
      if (work.syntacticSpecialCalls.has(callNode)) return;
      work.syntacticSpecialCalls.add(callNode);
      if (kind === 'eval') {
        exState.stringCode++;
      } else if (kind === 'function-ctor') {
        if ((callNode.arguments?.length ?? 0) > 0) {
          globalStringCode.push({ path: work.path, line: at(callNode) });
        }
      } else if (kind === 'timer') {
        const first = unwrap(callNode.arguments?.[0]);
        if (first) {
          if (LITERAL_KEY.has(first.kind) || first.kind === SK.TemplateExpression) {
            exState.stringCode++;
          } else if (first.kind === SK.SpreadElement) {
            globalStringCode.push({ path: work.path, line: at(callNode) });
          } else if (
            first.kind !== SK.ArrowFunction &&
            first.kind !== SK.FunctionExpression &&
            first.kind !== SK.NumericLiteral
          ) {
            work.timerArgNodes.push(first);
          }
        }
      } else if (kind === 'reflect-get' || kind === 'get-own-prop-desc') {
        if (
          kind === 'reflect-get' &&
          ((callNode.arguments?.length ?? 0) >= 3 ||
            ((callNode.arguments ?? []) as AnyNode[]).some((a) => a.kind === SK.SpreadElement))
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        }
        const targetArg = callNode.arguments?.[0];
        const second = unwrap(callNode.arguments?.[1]);
        if (
          targetArg?.kind === SK.SpreadElement ||
          callNode.arguments?.[1]?.kind === SK.SpreadElement
        ) {
          exState.stringCode++;
        } else if (second && LITERAL_KEY.has(second.kind)) {
          const keyText = second.text as string;
          if (keyText === 'eval') exState.stringCode++;
          else if (
            keyText === 'Function' ||
            keyText === 'setTimeout' ||
            keyText === 'setInterval'
          ) {
            globalStringCode.push({ path: work.path, line: at(callNode) });
          } else if (keyText === 'constructor' && targetArg) {
            work.ctorReceiverNodes.push(targetArg);
          } else {
            if (
              targetArg &&
              (STDLIB_HAZARD_MEMBER_NAMES.has(keyText) ||
                STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(keyText)) &&
              room()
            ) {
              work.stdlibDestructReads.push({
                srcExpr: targetArg,
                valNode: null,
                keyText,
                siteNode: callNode,
                fromReflectiveCall: true,
              });
            }
            if (targetArg && MUTATING_COLLECTION_METHOD_NAMES.has(keyText) && room()) {
              work.uncalledMutatorReads.push({
                receiverExpr: targetArg,
                keyText,
                siteNode: callNode,
              });
            }
            if (targetArg && FN_PROTO_THIS_BIND_NAMES.has(keyText) && room()) {
              work.uncalledFnProtoReads.push({
                receiverExpr: targetArg,
                keyText,
                siteNode: callNode,
              });
            }
          }
          if (callableNames.has(keyText) && room()) {
            work.nameUses.push({ path: work.path, line: at(second), name: oneLine(keyText) });
          }
        } else if (targetArg && second && second.kind !== SK.NumericLiteral && room()) {
          work.computedNodes.push(targetArg);
          work.computedKeys.push(second);
          work.computedReflective.push(true);
        }
      } else if (kind === 'get-own-prop-descs') {
        const targetArg = callNode.arguments?.[0];
        if (targetArg) {
          if (targetArg.kind === SK.SpreadElement || isGlobalObjExpr(targetArg))
            exState.stringCode++;
          else work.propDescriptorsNodes.push(targetArg);
          if (!NOT_A_VALUE.has(unwrap(targetArg)?.kind)) outsideArgs.push(targetArg);
        }
      } else if (kind === 'prop-desc-access') {
        globalStringCode.push({ path: work.path, line: at(callNode) });
        exState.computedAny++;
        for (const a of (callNode.arguments ?? []) as AnyNode[]) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
      } else if (kind === 'object-enum' || kind === 'stdlib-ns-proxy') {
        const isEntriesOrValues =
          kind === 'object-enum' && calleeName(callNode.expression)?.text !== 'ownKeys';
        for (const a of (callNode.arguments ?? []) as AnyNode[]) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) {
            outsideArgs.push(a);
            globalEnumNodes.push(a);
            if (isEntriesOrValues) opaqueEnumArgNodes.push(a);
          }
        }
      } else if (kind === 'stdlib-ns-object') {
        if (callNode.kind === SK.CallExpression) {
          for (const a of (callNode.arguments ?? []) as AnyNode[]) {
            if (!NOT_A_VALUE.has(unwrap(a)?.kind)) opaqueEnumArgNodes.push(a);
          }
        }
      } else if (kind === 'object-assign') {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        for (let ai = 0; ai < callArgsList.length; ai++) {
          const a = callArgsList[ai]!;
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) {
            outsideArgs.push(a);
            if (ai >= 1) globalEnumNodes.push(a);
          }
        }
        if (callNode.kind !== SK.CallExpression || callArgsList[0]?.kind === SK.SpreadElement) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        } else if (callArgsList.length >= 2 && !work.seenHeapWriteCalls.has(callNode) && room()) {
          const spreadValueSet = new Set<AnyNode>();
          const cands: AnyNode[] = [];
          for (const a of callArgsList.slice(1)) {
            const innerA = a.kind === SK.SpreadElement ? a.expression : a;
            if (innerA && isCandidateHeapWritePayload(innerA)) {
              cands.push(innerA);
              if (a.kind === SK.SpreadElement) spreadValueSet.add(innerA);
            }
          }
          if (cands.length > 0) {
            work.seenHeapWriteCalls.add(callNode);
            work.heapSlotWrites.push({
              slotNode: null,
              containerExpr: callArgsList[0]!,
              valueExprs: cands,
              ...(spreadValueSet.size > 0 ? { spreadValueSet } : {}),
              fromIter: false,
              isAwait: false,
              isObjectAssign: true,
              siteNode: callNode,
            });
          }
        }
      } else if (
        kind === 'define-prop' ||
        kind === 'define-props' ||
        kind === 'reflect-set' ||
        kind === 'set-proto'
      ) {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        for (const a of callArgsList) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
        const minArgs = kind === 'define-prop' || kind === 'reflect-set' ? 3 : 2;
        if (
          callNode.kind !== SK.CallExpression ||
          callArgsList.some((a) => a.kind === SK.SpreadElement) ||
          callArgsList.length < minArgs ||
          (kind === 'reflect-set' && callArgsList.length >= 4)
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        } else if (!work.seenHeapWriteCalls.has(callNode) && room()) {
          const valArg = callArgsList[minArgs - 1]!;
          if (isCandidateHeapWritePayload(valArg)) {
            work.seenHeapWriteCalls.add(callNode);
            work.heapSlotWrites.push({
              slotNode: null,
              containerExpr: callArgsList[0]!,
              valueExprs: [valArg],
              fromIter: false,
              isAwait: false,
              reflectiveKind: kind,
              siteNode: callNode,
            });
          }
        }
      } else if (kind === 'json-parse') {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        if (
          callNode.kind !== SK.CallExpression ||
          callArgsList.length >= 2 ||
          callArgsList.some((a) => a.kind === SK.SpreadElement)
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        }
      } else if (kind === 'reflect-apply') {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        for (const a of callArgsList) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
        if (
          callNode.kind !== SK.CallExpression ||
          callArgsList.length < 3 ||
          callArgsList.some((a) => a.kind === SK.SpreadElement)
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        } else {
          try {
            const callRet = checker.getTypeAtLocation(callNode);
            if (!callRet || (callRet.flags & TypeFlags.Any) !== 0) {
              applyStdlibUncalledHazard('stdlib-global-obj', callNode);
            } else {
              pendingReflectApplyCalls.push({
                fnExpr: callArgsList[0]!,
                thisArgExpr: callArgsList[1]!,
                callNode,
              });
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', callNode);
          }
        }
      } else if (kind === 'reflect-construct') {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        for (const a of callArgsList) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
        if (
          callNode.kind !== SK.CallExpression ||
          callArgsList.length < 2 ||
          callArgsList.length >= 3 ||
          callArgsList.some((a) => a.kind === SK.SpreadElement)
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', callNode);
        } else {
          try {
            const callRet = checker.getTypeAtLocation(callNode);
            if (!callRet || (callRet.flags & TypeFlags.Any) !== 0) {
              applyStdlibUncalledHazard('stdlib-global-obj', callNode);
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', callNode);
          }
        }
      } else if (kind === 'reflective-escape') {
        const callArgsList = (callNode.arguments ?? []) as AnyNode[];
        for (const a of callArgsList) {
          if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
        if (
          callNode.kind === SK.CallExpression &&
          calleeName(callNode.expression)?.text === 'fromEntries'
        ) {
          try {
            const callRet = checker.getTypeAtLocation(callNode);
            if (!callRet || (callRet.flags & TypeFlags.Any) !== 0) {
              applyStdlibUncalledHazard('stdlib-global-obj', callNode);
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', callNode);
          }
        }
      }
    };
    const applyStdlibUncalledHazard = (kind: StdlibSpecialKind, siteNode: AnyNode): void => {
      if (kind === 'eval') {
        exState.stringCode++;
      } else if (kind === 'function-ctor' || kind === 'timer') {
        globalStringCode.push({ path: work.path, line: at(siteNode) });
      } else if (
        kind === 'reflect-get' ||
        kind === 'get-own-prop-desc' ||
        kind === 'get-own-prop-descs' ||
        kind === 'prop-desc-access' ||
        kind === 'stdlib-global-obj' ||
        kind === 'stdlib-ns-reflect' ||
        kind === 'stdlib-ns-object' ||
        kind === 'stdlib-ns-proxy' ||
        kind === 'define-prop' ||
        kind === 'define-props' ||
        kind === 'reflect-set' ||
        kind === 'set-proto' ||
        kind === 'reflect-apply' ||
        kind === 'reflect-construct' ||
        kind === 'reflective-escape' ||
        kind === 'json-parse' ||
        kind === 'object-enum' ||
        kind === 'object-assign'
      ) {
        globalStringCode.push({ path: work.path, line: at(siteNode) });
        exState.computedAny++;
      }
    };

    if (work.specNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.specNodes) as AnyNode[];
      const reexported = new Set(work.reexportSpecs);
      for (let i = 0; i < work.specNodes.length; i++) {
        const node = work.specNodes[i];
        if (symbols[i]) {
          const modFile = moduleFile(symbols[i], checker);
          if (modFile) {
            exState.recordFileDep(work.path, modFile);
            if (reexported.has(node)) {
              const set = reexports.get(work.path) ?? new Set<string>();
              set.add(modFile);
              reexports.set(work.path, set);
            }
          } else {
            for (const handle of (symbols[i].declarations ?? []) as AnyNode[]) {
              const depPath = fileByCanon.get(String(handle.path));
              if (depPath) exState.recordFileDep(work.path, depPath);
            }
          }
          continue;
        }
        const spec = String(node.text);
        if (!possiblyHere(spec, work.path)) continue;
        pushUnresolvedImport(work.path, at(node), spec);
      }
    }

    const inst = createFileInstantiator(exState, resolver, {
      work,
      checker,
      rawChecker,
      buildPartialAlready,
      at,
      applyStdlibCallHazard,
      applyStdlibUncalledHazard,
    });
    const {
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
    } = inst;
    if (work.calleeNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.calleeNodes) as AnyNode[];
      for (let i = 0; i < work.calleeNodes.length; i++) {
        const symbol = symbols[i];
        const r = symbol
          ? targetsOf(symbol, checker)
          : { targets: [], how: 'unresolved' as PreciseHow };
        const index = work.callIndex[i] as number;
        if (index >= 0) {
          const call = calls[index] as PreciseCall;
          call.targets = r.targets;
          call.how = r.how;
          if (call.member && (r.how === 'external' || r.how === 'local'))
            memberReads.push({ path: call.path, line: call.line, name: call.name });
        }
        if (r.how === 'unresolved' || (work.reflective[i] && r.how !== 'resolved')) {
          for (const a of work.callArgs[i] ?? [])
            if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
        }
        const callNode = work.callNodes[i];
        if (callNode && !work.syntacticSpecialCalls.has(callNode)) {
          const innerCallee = unwrap(callNode.expression);
          const isMemberCallee =
            innerCallee?.kind === SK.PropertyAccessExpression ||
            innerCallee?.kind === SK.ElementAccessExpression;
          if (exState.repoHasConstrainedTypeParams) {
            const shouldCheckInstCall = symbol
              ? !isBuiltinLibOnly((symbol.declarations ?? []) as AnyNode[]) &&
                (r.how === 'local' ||
                  Boolean(r.unanalysed) ||
                  (r.how === 'resolved' &&
                    r.targets.some((tid) => potentiallyGenericDeclIds.has(tid))) ||
                  (r.how === 'unresolved' &&
                    !isUnresolvedExternalImportSym(symbol) &&
                    !hasUnresolvedExternalImportRoot(callNode.expression)))
              : isMemberCallee && !hasUnresolvedExternalImportRoot(callNode.expression);
            if (shouldCheckInstCall) {
              instCheckCallNodes.push(callNode);
            }
          }
          const isProvablyNonGenRepo = Boolean(
            symbol &&
              !r.unanalysed &&
              r.how === 'resolved' &&
              !r.targets.some((tid) => potentiallyGenericDeclIds.has(tid)) &&
              !symbolHasGenericDecl(symbol) &&
              (callNode.typeArguments?.length ?? 0) === 0,
          );
          const isUnresExt = symbol
            ? isUnresolvedExternalImportSym(symbol) ||
              hasUnresolvedExternalImportRoot(callNode.expression)
            : hasUnresolvedExternalImportRoot(callNode.expression);
          const hasCandCallArgsOrTarget =
            (callNode.arguments?.length ?? 0) >= 1 ||
            isMemberCallee ||
            (callNode.typeArguments?.length ?? 0) > 0 ||
            innerCallee?.kind === SK.CallExpression ||
            r.how !== 'unresolved';
          if (hasCandCallArgsOrTarget && !isProvablyNonGenRepo && !isUnresExt) {
            genericUnionCandCalls.push(callNode);
          }
          const callRec = index >= 0 ? (calls[index] as PreciseCall) : undefined;
          if (
            callRec?.member &&
            (STDLIB_HAZARD_MEMBER_NAMES.has(callRec.name) ||
              STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(callRec.name)) &&
            (!symbol || (symbol.declarations ?? []).length === 0)
          ) {
            applyStdlibUncalledHazard('reflect-get', callNode);
          }
          if (
            callRec?.member &&
            (callRec.name === 'call' || callRec.name === 'apply' || callRec.name === 'bind')
          ) {
            const callExpr = unwrap(callNode.expression);
            if (
              (callExpr?.kind === SK.PropertyAccessExpression ||
                callExpr?.kind === SK.ElementAccessExpression) &&
              callExpr.expression
            ) {
              try {
                const recvType = checker.getTypeAtLocation(callExpr.expression);
                const isFnProtoCall =
                  Boolean(symbol && isBuiltinLibOnly((symbol.declarations ?? []) as AnyNode[])) ||
                  inspectFnProtoMember(recvType, callRec.name, true);
                if (isFnProtoCall) {
                  if (isUntypedCallableOrAny(recvType)) {
                    applyStdlibUncalledHazard('stdlib-global-obj', callNode);
                  } else {
                    checkExplicitThisSpoofOnCall(
                      recvType,
                      callExpr.expression,
                      callNode.arguments?.[0],
                      callNode,
                    );
                  }
                }
              } catch {
                applyStdlibUncalledHazard('stdlib-global-obj', callNode);
              }
            }
          }
          const symSk = symbol ? classifyStdlibSymbol(symbol, checker) : null;
          if (symSk) {
            applyStdlibCallHazard(symSk, callNode);
          } else if (
            r.how === 'external' ||
            r.how === 'local' ||
            (r.how === 'resolved' &&
              r.targets.some((tid) => {
                const dk = decls[tid]?.kind;
                return (
                  dk === 'variable' || dk === 'member' || dk === 'property' || dk === 'accessor'
                );
              }))
          ) {
            pendingStdlibCallNodes.push(callNode);
          }
          if (
            callNode.kind === SK.CallExpression &&
            callRec?.member &&
            (!symbol || !isBuiltinLibOnly((symbol.declarations ?? []) as AnyNode[]))
          ) {
            const mCallExpr = unwrap(callNode.expression);
            if (
              (mCallExpr?.kind === SK.PropertyAccessExpression ||
                mCallExpr?.kind === SK.ElementAccessExpression) &&
              mCallExpr.expression
            ) {
              checkMemberCallExplicitThis(mCallExpr.expression, callNode);
            }
          }
          if (
            callNode.kind === SK.CallExpression &&
            r.how !== 'external' &&
            (!symbol || symbolMayHaveUserTypePredicate(symbol, checker))
          ) {
            const predSk = checkCallUserTypePredicate(callNode, checker);
            if (predSk) applyStdlibUncalledHazard(predSk, callNode);
          }
        }
      }
    }
    const dynamicCallSet = new Set<AnyNode>(work.dynamicCallNodes);
    if (pendingStdlibCallNodes.length > 0) {
      const exprs = pendingStdlibCallNodes.map((cn) => cn.expression);
      const exprTypes = checker.getTypeAtLocation(exprs) as AnyNode[];
      for (let i = 0; i < pendingStdlibCallNodes.length; i++) {
        const cn = pendingStdlibCallNodes[i]!;
        const et = exprTypes[i];
        const sk = classifyStdlibType(et, cn.kind === SK.NewExpression, checker);
        if (sk) applyStdlibCallHazard(sk, cn);
        if (cn.kind === SK.CallExpression && dynamicCallSet.has(cn)) {
          const dCallExpr = unwrap(cn.expression);
          if (
            (dCallExpr?.kind === SK.PropertyAccessExpression ||
              dCallExpr?.kind === SK.ElementAccessExpression) &&
            dCallExpr.expression
          ) {
            checkMemberCallExplicitThis(dCallExpr.expression, cn);
          }
          const predSk = checkCallUserTypePredicate(cn, checker);
          if (predSk) applyStdlibUncalledHazard(predSk, cn);
        }
        if (isUntypedCallableOrAny(et)) {
          for (const a of (cn.arguments ?? []) as AnyNode[]) {
            if (!NOT_A_VALUE.has(unwrap(a)?.kind)) outsideArgs.push(a);
          }
        }
      }
    }
    if (pendingReflectApplyCalls.length > 0 && !globalHazardAlreadyFired()) {
      const raFnTypes = safeBatchTypes(
        checker,
        pendingReflectApplyCalls.map((item) => item.fnExpr),
      );
      for (let i = 0; i < pendingReflectApplyCalls.length; i++) {
        const item = pendingReflectApplyCalls[i]!;
        checkExplicitThisSpoofOnCall(raFnTypes[i], item.fnExpr, item.thisArgExpr, item.callNode);
      }
    }
    if (work.taggedTemplateNodes.length > 0) {
      const tagExprs = work.taggedTemplateNodes.map((tt) => tt.tag);
      const tagTypes = safeBatchTypes(checker, tagExprs);
      const tagCalleePairs = work.taggedTemplateNodes.map((tt) => calleeName(tt.tag));
      const namedTags = tagCalleePairs.filter((n): n is AnyNode => n !== undefined);
      const tagSyms =
        namedTags.length > 0 ? (checker.getSymbolAtLocation(namedTags) as AnyNode[]) : [];
      for (let i = 0, k = 0; i < work.taggedTemplateNodes.length; i++) {
        const tt = work.taggedTemplateNodes[i]!;
        const tagType = tagTypes[i];
        const sym = tagCalleePairs[i] ? tagSyms[k++] : undefined;
        const how = sym ? targetsOf(sym, checker).how : 'unresolved';
        const sk =
          classifyStdlibSymbol(sym, checker) ?? classifyStdlibType(tagType, false, checker);
        if (sk === 'eval' || sk === 'timer') exState.stringCode++;
        else if (sk === 'function-ctor') globalStringCode.push({ path: work.path, line: at(tt) });
        else if (sk && sk !== 'stdlib-ns-object' && sk !== 'stdlib-global-obj')
          applyStdlibUncalledHazard(sk, tt);
        const uTag = unwrap(tt.tag);
        if (
          (uTag?.kind === SK.PropertyAccessExpression ||
            uTag?.kind === SK.ElementAccessExpression) &&
          uTag.expression
        ) {
          checkMemberCallExplicitThis(uTag.expression, tt);
        }
        const spans = (tt.template?.templateSpans ?? []) as AnyNode[];
        const openSpans = how === 'unresolved' || isUntypedCallableOrAny(tagType);
        for (const sp of spans) {
          if (sp.expression && !NOT_A_VALUE.has(unwrap(sp.expression)?.kind)) {
            globalEnumNodes.push(sp.expression);
            if (openSpans) outsideArgs.push(sp.expression);
          }
        }
      }
    }
    if (work.stdlibMemberReads.length > 0) {
      const syms = checker.getSymbolAtLocation(
        work.stdlibMemberReads.map((m) => m.symNode),
      ) as AnyNode[];
      for (let i = 0; i < work.stdlibMemberReads.length; i++) {
        const item = work.stdlibMemberReads[i]!;
        let sym = syms[i];
        if (!sym) {
          try {
            const rType = checker.getTypeAtLocation(item.receiverExpr);
            if (rType) sym = checker.getPropertyOfType(rType, item.keyText);
          } catch {
            sym = undefined;
          }
        }
        if (!sym || (sym.declarations ?? []).length === 0) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
          continue;
        }
        const sk = classifyStdlibSymbol(sym, checker);
        if (sk && !isStdlibRootKind(sk)) applyStdlibUncalledHazard(sk, item.siteNode);
      }
    }
    if (
      work.uncalledMutatorReads.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const isBoundToSameReceiver = (
        siteNode: AnyNode,
        recvExpr: AnyNode,
        hasPropPath: boolean,
      ): boolean => {
        if (hasPropPath) return false;
        const { node: top, parent: q } = outer(siteNode);
        const isBindAccess =
          (q?.kind === SK.PropertyAccessExpression &&
            q.expression === top &&
            q.name?.text === 'bind') ||
          (q?.kind === SK.ElementAccessExpression &&
            q.expression === top &&
            LITERAL_KEY.has(q.argumentExpression?.kind) &&
            q.argumentExpression.text === 'bind');
        if (!isBindAccess) return false;
        const { node: bindTop, parent: bindCall } = outer(q);
        if (bindCall?.kind !== SK.CallExpression || bindCall.expression !== bindTop) return false;
        const arg0 = bindCall.arguments?.[0];
        if (!arg0) return false;
        const uRecv = unwrap(recvExpr);
        const uArg0 = unwrap(arg0);
        if (uRecv?.kind === SK.ThisKeyword && uArg0?.kind === SK.ThisKeyword) return true;
        if (
          uRecv?.kind === SK.Identifier &&
          uArg0?.kind === SK.Identifier &&
          uRecv.text === uArg0.text
        ) {
          const sRecv = resolveValueSymbolAtNode(uRecv);
          return Boolean(sRecv && sRecv === resolveValueSymbolAtNode(uArg0));
        }
        return false;
      };
      const rTypes = safeBatchTypes(
        checker,
        work.uncalledMutatorReads.map((m) => m.receiverExpr),
      );
      for (let i = 0; i < work.uncalledMutatorReads.length; i++) {
        if (globalHazardAlreadyFired()) break;
        const item = work.uncalledMutatorReads[i]!;
        let rt = rTypes[i];
        if (rt && item.propPath && item.propPath.length > 0) {
          for (const seg of item.propPath) {
            if (!rt) break;
            try {
              const pSym = getPropSymbolOfType(rt, seg, checker);
              rt = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
            } catch {
              rt = undefined;
            }
          }
        }
        if (!rt) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
          continue;
        }
        const mutInfo = inspectMutatorMember(rt, item.keyText);
        if (!mutInfo.mayBeCallable) continue;
        if (isBenignExternalOrPureJsonAnyExpr(item.receiverExpr)) continue;
        const rBridge =
          (rt.flags & SHAPED_OR_DEFERRED) !== 0 ? getSrcBridgeInfo(rt, checker) : null;
        if (typeCarriesAny(rt) || rBridge?.hasAnyBridge) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
        } else if (
          mutInfo.isBuiltinMutator &&
          !isBoundToSameReceiver(item.siteNode, item.receiverExpr, Boolean(item.propPath?.length))
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
        } else if (containerCarriesMutableSlot(rt)) {
          if (!exState.projectOpaqueSlotCallableOrBridgeSite) {
            exState.projectOpaqueSlotCallableOrBridgeSite = {
              path: work.path,
              line: at(item.siteNode),
            };
          }
        }
      }
    }
    if (
      work.uncalledFnProtoReads.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const fnRecvTypes = safeBatchTypes(
        checker,
        work.uncalledFnProtoReads.map((m) => m.receiverExpr),
      );
      for (let i = 0; i < work.uncalledFnProtoReads.length; i++) {
        if (globalHazardAlreadyFired()) break;
        const item = work.uncalledFnProtoReads[i]!;
        let rt = fnRecvTypes[i];
        if (rt && item.propPath && item.propPath.length > 0) {
          for (const seg of item.propPath) {
            if (!rt) break;
            try {
              const pSym = getPropSymbolOfType(rt, seg, checker);
              rt = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
            } catch {
              rt = undefined;
            }
          }
        }
        if (!rt) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
          continue;
        }
        const isBenignExtAny =
          (rt.flags & TypeFlags.Any) !== 0 && isBenignExternalOrPureJsonAnyExpr(item.receiverExpr);
        if (!isBenignExtAny && inspectFnProtoMember(rt, item.keyText, true)) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
        }
      }
    }
    if (
      work.explicitThisAccessorSites.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const accRecvTypes = safeBatchTypes(
        checker,
        work.explicitThisAccessorSites.map((s) => s.receiverExpr),
      );
      for (let i = 0; i < work.explicitThisAccessorSites.length; i++) {
        if (globalHazardAlreadyFired()) break;
        const site = work.explicitThisAccessorSites[i]!;
        let lookupType = accRecvTypes[i];
        if (lookupType && site.propPath && site.propPath.length > 0) {
          for (const seg of site.propPath) {
            if (!lookupType) break;
            try {
              const pSym = getPropSymbolOfType(lookupType, seg, checker);
              lookupType = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
            } catch {
              lookupType = undefined;
            }
          }
        }
        if (!lookupType) continue;
        const isSuperAcc = site.receiverExpr.kind === SK.SuperKeyword && !site.propPath?.length;
        const superResolved = isSuperAcc ? resolveSuperReceiverType(site.receiverExpr) : null;
        const checkExpr = superResolved ? superResolved.selfExpr : site.receiverExpr;
        const checkType = superResolved ? superResolved.selfType : lookupType;
        try {
          const rArms: AnyNode[] = [];
          stripNullishArms(lookupType, checker, rArms);
          const candSyms: AnyNode[] = [];
          let candOverflow = false;
          for (const arm of rArms) {
            if (site.keyText !== undefined) {
              const pSym = checker.getPropertyOfType(arm, site.keyText);
              if (pSym) candSyms.push(pSym);
            } else {
              const armProps = (checker.getPropertiesOfType(arm) ?? []) as AnyNode[];
              if (armProps.length > 2048) {
                candOverflow = true;
                break;
              }
              for (const pSym of armProps) {
                if (
                  ((pSym.flags ?? 0) & (SymbolFlags.GetAccessor | SymbolFlags.SetAccessor)) !==
                  0
                ) {
                  candSyms.push(pSym);
                }
              }
            }
          }
          if (candOverflow) {
            applyStdlibUncalledHazard('stdlib-global-obj', site.siteNode);
            continue;
          }
          for (const pSym of candSyms) {
            if (((pSym.flags ?? 0) & (SymbolFlags.GetAccessor | SymbolFlags.SetAccessor)) === 0)
              continue;
            for (const h of (pSym.declarations ?? []) as AnyNode[]) {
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
                checkExprFlowToExplicitThis(checkExpr, checkType, accSig, site.siteNode);
              }
            }
          }
        } catch {
          applyStdlibUncalledHazard('stdlib-global-obj', site.siteNode);
        }
      }
    }
    const checkIterElemToTargetFlow = (
      elemType: AnyNode,
      dstType: AnyNode | undefined,
      srcHasRepoPred: boolean,
      siteNode: AnyNode,
    ): StdlibSpecialKind | null => {
      if (!elemType) return null;
      const elemSk = classifyStdlibType(elemType, false, checker);
      if (elemSk && isStdlibRootKind(elemSk)) {
        return !dstType || !preservesStdlibRoot(dstType, elemSk, checker) ? elemSk : null;
      }
      if (!dstType) return null;
      if ((elemType.flags & TypeFlags.Any) !== 0) {
        if ((dstType.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0) return null;
        return findForgedTargetCapability(dstType, [], false, checker);
      }
      return (
        checkErasedFlowAt(elemType, dstType, siteNode) ??
        checkHiddenPropReexposure(null, elemType, dstType, siteNode) ??
        (srcHasRepoPred ? checkContextualPredTarget(dstType, checker) : null)
      );
    };
    if (work.stdlibDestructReads.length > 0) {
      const srcTypes = safeBatchTypes(
        checker,
        work.stdlibDestructReads.map((d) => d.srcExpr),
      );
      const valTargets = work.stdlibDestructReads.map((d) => d.valNode ?? d.siteNode);
      const valTypes = safeBatchTypes(checker, valTargets);
      const isExportedDestructTarget = (vNode: AnyNode | null): boolean => {
        let cur = vNode;
        for (let steps = 0; cur && steps < 16; steps++) {
          if (cur.kind === SK.VariableDeclaration) {
            return hasModifier(cur.parent?.parent, SK.ExportKeyword);
          }
          if (
            cur.kind === SK.Identifier ||
            cur.kind === SK.BindingElement ||
            cur.kind === SK.ObjectBindingPattern ||
            cur.kind === SK.ArrayBindingPattern
          ) {
            cur = cur.parent;
            continue;
          }
          break;
        }
        return false;
      };
      for (let i = 0; i < work.stdlibDestructReads.length; i++) {
        const item = work.stdlibDestructReads[i]!;
        let st = srcTypes[i];
        if (st && item.propPath && item.propPath.length > 0) {
          for (const seg of item.propPath) {
            if (!st) break;
            try {
              const nonNullSt =
                checker.getNonNullableType?.(effective(st, checker)) ?? effective(st, checker);
              const segSym = nonNullSt ? checker.getPropertyOfType(nonNullSt, seg) : undefined;
              if (segSym) {
                st = checker.getTypeOfSymbol(segSym);
              } else if (nonNullSt && /^\d+$/.test(seg)) {
                const segElems: AnyNode[] = [];
                collectIterableElementTypes(nonNullSt, segElems, false);
                st = segElems[0];
              } else if (nonNullSt && checker.getIndexInfosOfType) {
                const segIsNum = isCanonicalNumericPropertyName(seg);
                const matchedIdx = (
                  (checker.getIndexInfosOfType(nonNullSt) ?? []) as AnyNode[]
                ).find((idx) => {
                  const kf = idx?.keyType?.flags ?? 0;
                  if ((kf & TypeFlags.NumberLike) !== 0) return segIsNum;
                  if ((kf & TypeFlags.ESSymbolLike) !== 0) return seg.startsWith('__@');
                  return !seg.startsWith('__@');
                });
                st = matchedIdx ? (matchedIdx.valueType ?? matchedIdx.type) : undefined;
              } else {
                st = undefined;
              }
            } catch {
              st = undefined;
            }
          }
        }
        if (item.fromReflectiveCall) {
          if (
            !st ||
            (st.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
            isGlobalObjExpr(item.srcExpr)
          ) {
            globalStringCode.push({ path: work.path, line: at(item.siteNode) });
            exState.computedAny++;
            continue;
          }
          if (STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(item.keyText)) {
            try {
              const nsSym = checker.getPropertyOfType(st, item.keyText);
              if (nsSym && outsideOnly((nsSym.declarations ?? []) as AnyNode[])) {
                globalStringCode.push({ path: work.path, line: at(item.siteNode) });
                exState.computedAny++;
                continue;
              }
            } catch {
              // Fall through to standard stdlib symbol check.
            }
          }
        }
        const isSpecialDestructKey =
          STDLIB_HAZARD_MEMBER_NAMES.has(item.keyText) ||
          STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(item.keyText) ||
          item.keyText === 'parse';
        let pSym: AnyNode;
        let sPropType: AnyNode;
        let sk: StdlibSpecialKind | null = null;
        if (st) {
          if (
            !isSpecialDestructKey &&
            (st.flags & SHAPED_OR_DEFERRED) !== 0 &&
            (st.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0
          ) {
            const bInfo = getSrcBridgeInfo(st, checker);
            if (bInfo && (bridgeNeedsGeneralFlow(bInfo, item.srcExpr) || bInfo.hasCallableCap)) {
              const directHit = bInfo.directRootProps.get(item.keyText);
              sk = directHit?.sk ?? null;
              sPropType = directHit?.propType ?? bInfo.nestedBridgeProps.get(item.keyText);
            }
          } else {
            try {
              const stArms: AnyNode[] = [];
              stripNullishArms(st, checker, stArms);
              for (const stArm of stArms) {
                pSym = checker.getPropertyOfType(stArm, item.keyText);
                if (pSym) break;
              }
              sPropType = pSym ? checker.getTypeOfSymbol(pSym) : undefined;
              sk =
                classifyStdlibSymbol(pSym, checker) ??
                (sPropType ? classifyStdlibType(sPropType, false, checker) : null);
            } catch {
              pSym = undefined;
              sPropType = undefined;
              sk = null;
            }
          }
        }
        if (
          !item.fromReflectiveCall &&
          isSpecialDestructKey &&
          item.keyText !== 'parse' &&
          (!pSym || (pSym.declarations ?? []).length === 0)
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
          continue;
        }
        if (!sk && valTypes[i]) {
          sk = classifyStdlibType(valTypes[i], false, checker);
        }
        if (sk) {
          let preservedRoot =
            isStdlibRootKind(sk) &&
            Boolean(valTypes[i]) &&
            preservesStdlibRoot(valTypes[i], sk, checker) &&
            !isExportedDestructTarget(item.valNode);
          if (
            preservedRoot &&
            item.valNode &&
            item.valNode.kind !== SK.ObjectBindingPattern &&
            item.valNode.kind !== SK.ArrayBindingPattern
          ) {
            try {
              const vInner = unwrap(item.valNode);
              const vSym = resolveValueSymbolAtNode(vInner);
              const vDeclType = vSym ? checker.getTypeOfSymbol(vSym) : undefined;
              if (!vDeclType || !preservesStdlibRoot(vDeclType, sk, checker)) preservedRoot = false;
            } catch {
              preservedRoot = false;
            }
          }
          if (!preservedRoot) applyStdlibUncalledHazard(sk, item.siteNode);
        } else if (sPropType && valTypes[i]) {
          const propSk =
            checkErasedFlowAt(sPropType, valTypes[i], item.siteNode) ??
            checkHiddenPropReexposure(null, sPropType, valTypes[i], item.siteNode);
          if (propSk) applyStdlibUncalledHazard(propSk, item.siteNode);
        } else if (
          !isSpecialDestructKey &&
          st &&
          valTypes[i] &&
          (st.flags & SHAPED_OR_DEFERRED) !== 0 &&
          (st.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0
        ) {
          const isNumKey = isCanonicalNumericPropertyName(item.keyText);
          const bInfo = isNumKey ? getSrcBridgeInfo(st, checker) : null;
          if (
            isNumKey &&
            bInfo &&
            (bridgeNeedsGeneralFlow(bInfo, item.srcExpr) || bInfo.hasCallableCap)
          ) {
            const iterElems: AnyNode[] = [];
            collectIterableElementTypes(st, iterElems, false);
            for (const et of iterElems) {
              const haz = checkIterElemToTargetFlow(
                et,
                valTypes[i],
                bInfo.hasRepoPred,
                item.siteNode,
              );
              if (haz) {
                applyStdlibUncalledHazard(haz, item.siteNode);
                break;
              }
            }
          } else {
            const dstCand = computeDstReexposureCand(valTypes[i]);
            if (
              dstCand.hasDirectForged ||
              (dstCand.hasAnyReexpose && exState.projectReexposedWidthCapSite === null)
            ) {
              let matchedProp = false;
              try {
                const stArms: AnyNode[] = [];
                stripNullishArms(st, checker, stArms);
                for (const stArm of stArms) {
                  const candSym = getPropSymbolOfType(stArm, item.keyText, checker);
                  if (candSym) {
                    const candPt = checker.getTypeOfSymbol(candSym);
                    if (candPt) {
                      matchedProp = true;
                      const rHaz = checkHiddenPropReexposure(
                        null,
                        candPt,
                        valTypes[i],
                        item.siteNode,
                      );
                      if (rHaz) {
                        applyStdlibUncalledHazard(rHaz, item.siteNode);
                        break;
                      }
                    }
                  }
                }
              } catch {
                applyStdlibUncalledHazard('stdlib-global-obj', item.siteNode);
              }
              if (!matchedProp && isNumKey && !globalHazardAlreadyFired()) {
                const iterElems: AnyNode[] = [];
                collectIterableElementTypes(st, iterElems, false);
                for (const et of iterElems) {
                  const haz = checkIterElemToTargetFlow(et, valTypes[i], false, item.siteNode);
                  if (haz) {
                    applyStdlibUncalledHazard(haz, item.siteNode);
                    break;
                  }
                }
              }
            }
          }
        }
        if (
          valTypes[i] &&
          (valTypes[i].flags &
            (TypeFlags.Any | TypeFlags.Unknown | PURE_PRIMITIVE_OR_NULLISH_FLAGS)) ===
            0
        ) {
          const forgedTarget = findForgedTargetCapability(valTypes[i], [], false, checker);
          if (forgedTarget) {
            if (st && (st.flags & TypeFlags.Any) !== 0) {
              if (!isBenignExternalOrPureJsonAnyExpr(item.srcExpr)) {
                applyStdlibUncalledHazard(forgedTarget, item.siteNode);
              }
            } else {
              let effPropType = sPropType;
              if (!effPropType && st && (st.flags & SHAPED_OR_DEFERRED) !== 0) {
                try {
                  const stArms: AnyNode[] = [];
                  stripNullishArms(st, checker, stArms);
                  const isNumKey = isCanonicalNumericPropertyName(item.keyText);
                  for (const stArm of stArms) {
                    const candSym = checker.getPropertyOfType(stArm, item.keyText);
                    if (candSym) {
                      effPropType = checker.getTypeOfSymbol(candSym);
                      if (effPropType) break;
                    }
                    if (isNumKey && (stArm.isTypeReference?.() || stArm.isTupleType?.())) {
                      const elemType = (checker.getTypeArguments?.(stArm) ?? [])[0];
                      if (elemType) {
                        effPropType = elemType;
                        break;
                      }
                    }
                    if (!effPropType && checker.getIndexInfosOfType) {
                      const matchedIdx = (
                        (checker.getIndexInfosOfType(stArm) ?? []) as AnyNode[]
                      ).find((idx) => {
                        const kf = idx?.keyType?.flags ?? 0;
                        if ((kf & TypeFlags.NumberLike) !== 0) return isNumKey;
                        if ((kf & TypeFlags.ESSymbolLike) !== 0)
                          return item.keyText.startsWith('__@');
                        return !item.keyText.startsWith('__@');
                      });
                      if (matchedIdx) {
                        effPropType = matchedIdx.valueType ?? matchedIdx.type;
                        if (effPropType) break;
                      }
                    }
                  }
                } catch {
                  effPropType = undefined;
                }
              }
              if (
                effPropType &&
                (effPropType.flags & TypeFlags.Any) !== 0 &&
                !isBenignExternalOrPureJsonAnyExpr(item.srcExpr)
              ) {
                applyStdlibUncalledHazard(forgedTarget, item.siteNode);
              }
            }
          }
        }
        if (valTypes[i]) {
          const valPredSk = checkCallableTypeUserPredicates(valTypes[i], checker);
          if (valPredSk) applyStdlibUncalledHazard(valPredSk, item.siteNode);
        }
      }
    }
    if (work.argumentsNodes.length > 0) {
      const argSyms = checker.getSymbolAtLocation(work.argumentsNodes) as AnyNode[];
      for (let i = 0; i < work.argumentsNodes.length; i++) {
        const argNode = work.argumentsNodes[i]!;
        const sym = resolveValueSymbolAtNode(argNode, argSyms[i]);
        if (
          !sym ||
          checker.isArgumentsSymbol?.(sym) ||
          (sym.flags & SymbolFlags.Transient) !== 0 ||
          isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[])
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', argNode);
        }
      }
    }
    if (work.valueNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.valueNodes) as AnyNode[];
      for (let i = 0; i < work.valueNodes.length; i++) {
        const symbol = symbols[i];
        const node = work.valueNodes[i];
        const line = at(node);
        const r = symbol
          ? targetsOf(symbol, checker)
          : { targets: [], how: 'unresolved' as PreciseHow };
        if (r.how === 'unresolved') {
          const name =
            node.kind === SK.Identifier
              ? (aliases.get(`${work.path}\u0000${node.text}`) ?? oneLine(node.text))
              : oneLine(node.text);
          nameUses.push({ path: work.path, line, name });
          continue;
        }
        const p = node.parent;
        const isMember =
          (p?.kind === SK.PropertyAccessExpression && p.name === node) ||
          p?.kind === SK.ElementAccessExpression;
        if (isMember && (r.how === 'external' || r.how === 'local'))
          memberReads.push({ path: work.path, line, name: oneLine(node.text) });
        for (const t of r.targets) {
          const d = decls[t] as PreciseDecl;
          if (d.kind === 'interface') continue;
          if (d.kind === 'class' && work.valueQuiet[i]) continue;
          if (d.kind === 'variable' && !callableNames.has(d.name)) continue;
          valueRefs.push({ path: work.path, line, target: t, use: work.valueUse[i] as PreciseUse });
        }
      }
    }
    const escapeAll = [...work.escapeNodes, ...work.escapeSpecs];
    if (escapeAll.length > 0) {
      const symbols = checker.getSymbolAtLocation(escapeAll) as AnyNode[];
      const viaNodes = work.escapeVia.filter((v): v is AnyNode => v !== null);
      const viaSymbols =
        viaNodes.length > 0 ? (checker.getSymbolAtLocation(viaNodes) as AnyNode[]) : [];
      const viaFile = new Map<AnyNode, string | null>(
        viaNodes.map((v, k) => [v, moduleFile(viaSymbols[k], checker)]),
      );
      for (let i = 0; i < escapeAll.length; i++) {
        const escSym =
          i < work.escapeNodes.length
            ? resolveValueSymbolAtNode(escapeAll[i], symbols[i])
            : symbols[i];
        const via = i < work.escapeNodes.length ? work.escapeVia[i] : null;
        const file = moduleFile(escSym, checker) ?? (via ? (viaFile.get(via) ?? null) : null);
        if (file) escapes.push({ path: work.path, line: at(escapeAll[i]), file });
      }
    }
    if (work.aliasNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.aliasNodes) as AnyNode[];
      for (let i = 0; i < work.aliasNodes.length; i++) {
        let sym = symbols[i];
        const aNode = work.aliasNodes[i];
        if (!sym && aNode?.parent?.kind === SK.ExportSpecifier) {
          const specNode = aNode.parent;
          sym =
            (specNode.propertyName
              ? checker.getSymbolAtLocation(specNode.propertyName)
              : undefined) ??
            checker.getExportSpecifierLocalTargetSymbol?.(specNode) ??
            checker.getSymbolAtLocation(specNode);
        }
        if (!sym) continue;
        const exported = work.aliasName[i] as string;
        for (const t of targetsOf(sym, checker).targets) {
          if ((decls[t] as PreciseDecl).name !== exported) {
            pushAliasName(t, exported);
          }
        }
      }
    }
    if (work.exportTargetNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.exportTargetNodes) as AnyNode[];
      for (let i = 0; i < work.exportTargetNodes.length; i++) {
        if (!symbols[i]) continue;
        for (const t of targetsOf(symbols[i], checker).targets) {
          const origin = (decls[t] as PreciseDecl).path;
          if (origin !== work.path) {
            const set = reexports.get(work.path) ?? new Set<string>();
            set.add(origin);
            reexports.set(work.path, set);
          }
        }
      }
    }
    nameUses.push(...work.nameUses);
    for (const node of work.shorthandNodes) {
      let symbol: AnyNode;
      try {
        symbol = checker.getShorthandAssignmentValueSymbol(node);
      } catch {
        symbol = undefined;
      }
      if (!symbol) continue;
      const r = targetsOf(symbol, checker);
      if (r.how === 'unresolved')
        nameUses.push({
          path: work.path,
          line: at(node),
          name: aliases.get(`${work.path}\u0000${node.name.text}`) ?? oneLine(node.name.text),
        });
      for (const t of r.targets) {
        const d = decls[t] as PreciseDecl;
        if (d.kind === 'interface') continue;
        valueRefs.push({ path: work.path, line: at(node), target: t, use: 'other' });
      }
    }
    if (work.computedNodes.length > 0) {
      const n = work.computedNodes.length;
      const types = checker.getTypeAtLocation([
        ...work.computedNodes,
        ...work.computedKeys,
      ]) as AnyNode[];
      const hasOutsideProp = (t: AnyNode, prop: string, depth = 0): boolean => {
        if (!t || depth > 3) return false;
        if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
          return typesOf(t).some((u) => hasOutsideProp(u, prop, depth + 1));
        }
        if (!(t.flags & TypeFlags.Object)) return false;
        try {
          const pSym = checker.getPropertyOfType(t, prop);
          return Boolean(pSym && outsideOnly((pSym.declarations ?? []) as AnyNode[]));
        } catch {
          return false;
        }
      };
      const keyHasStringLiteral = (kt: AnyNode, target: string, depth = 0): boolean => {
        const t = effective(kt, checker);
        if (!t || depth > 3) return false;
        if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
          return typesOf(t).some((u) => keyHasStringLiteral(u, target, depth + 1));
        }
        return Boolean(t.flags & TypeFlags.StringLiteral && t.value === target);
      };
      const keyMayMatchTarget = (kt: AnyNode, target: string, depth = 0): boolean => {
        if (!kt || depth > 3) return true;
        if (
          kt.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.String |
            TypeFlags.TemplateLiteral |
            TypeFlags.StringMapping |
            TypeFlags.Index |
            DEFERRED_TYPE_PARAM_FLAGS)
        ) {
          return true;
        }
        if (kt.flags & TypeFlags.Union) {
          return typesOf(kt).some((u) => keyMayMatchTarget(u, target, depth + 1));
        }
        if (kt.flags & TypeFlags.Intersection) {
          return typesOf(kt).every((u) => keyMayMatchTarget(u, target, depth + 1));
        }
        return Boolean(kt.flags & TypeFlags.StringLiteral && kt.value === target);
      };
      const isCallableOrFunctionType = (given: AnyNode, depth = 0): boolean => {
        const t = effective(given, checker);
        if (!t || depth > 3) return true;
        if (
          t.flags &
          (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter | TypeFlags.NonPrimitive)
        )
          return true;
        if (t.flags & TypeFlags.Union) {
          return typesOf(t).some((u) => isCallableOrFunctionType(u, depth + 1));
        }
        if (t.flags & TypeFlags.Intersection) {
          if (!canBeFunction(t, depth)) return false;
          try {
            if (
              (checker.getSignaturesOfType(t, SignatureKind.Call) ?? []).length > 0 ||
              (checker.getSignaturesOfType(t, SignatureKind.Construct) ?? []).length > 0
            ) {
              return true;
            }
          } catch {
            return true;
          }
          return typesOf(t).every((u) => isCallableOrFunctionType(u, depth + 1));
        }
        if (!(t.flags & TypeFlags.Object)) return false;
        try {
          if (t.getSymbol?.()?.name === 'Function') return true;
          if (
            (checker.getSignaturesOfType(t, SignatureKind.Call) ?? []).length > 0 ||
            (checker.getSignaturesOfType(t, SignatureKind.Construct) ?? []).length > 0
          ) {
            return true;
          }
          if ((checker.getIndexInfosOfType?.(t) ?? []).length > 0) return false;
          const props = (checker.getPropertiesOfType(t) ?? []) as AnyNode[];
          return props.every((sym) => {
            if ((sym.flags & SymbolFlags.Optional) !== 0) return true;
            const nm = String(sym.name);
            return FN_COMPAT_PROPS.has(nm) || nm.startsWith('__@');
          });
        } catch {
          return true;
        }
      };
      const hasStdlibReflectiveProp = (t: AnyNode, prop: string, depth = 0): boolean => {
        if (!t || depth > 3) return false;
        if (t.flags & (TypeFlags.Union | TypeFlags.Intersection)) {
          return typesOf(t).some((u) => hasStdlibReflectiveProp(u, prop, depth + 1));
        }
        if (!(t.flags & TypeFlags.Object)) return false;
        try {
          const pSym = checker.getPropertyOfType(t, prop);
          const sk = classifyStdlibSymbol(pSym, checker);
          return (
            sk === 'reflect-get' ||
            sk === 'get-own-prop-desc' ||
            sk === 'get-own-prop-descs' ||
            sk === 'define-prop' ||
            sk === 'define-props' ||
            sk === 'reflect-set' ||
            sk === 'set-proto' ||
            sk === 'reflect-apply' ||
            sk === 'reflect-construct' ||
            sk === 'object-assign' ||
            sk === 'reflective-escape' ||
            sk === 'json-parse'
          );
        } catch {
          return false;
        }
      };
      const collectFiniteStringLiterals = (kt: AnyNode, out: Set<string>, depth = 0): boolean => {
        const t = effective(kt, checker);
        if (!t || depth > 3) return false;
        if (t.flags & TypeFlags.StringLiteral) {
          out.add(String(t.value));
          return true;
        }
        if (t.flags & (TypeFlags.NumberLike | TypeFlags.ESSymbolLike | TypeFlags.Never))
          return true;
        if (t.flags & TypeFlags.Union) {
          return typesOf(t).every((u) => collectFiniteStringLiterals(u, out, depth + 1));
        }
        return false;
      };
      for (let i = 0; i < n; i++) {
        const keyType = types[n + i];
        if (
          keyType &&
          keyType.flags & TypeFlags.NumberLike &&
          !(keyType.flags & (TypeFlags.Any | TypeFlags.Unknown))
        )
          continue;
        const line = at(work.computedNodes[i]);
        const mayHaveFnCtor = work.computedReflective[i]
          ? canBeFunction(types[i])
          : isCallableOrFunctionType(types[i]);
        const stdlibReflectiveComputed =
          (keyMayMatchTarget(keyType, 'get') && hasStdlibReflectiveProp(types[i], 'get')) ||
          (keyMayMatchTarget(keyType, 'getOwnPropertyDescriptor') &&
            hasStdlibReflectiveProp(types[i], 'getOwnPropertyDescriptor')) ||
          (keyMayMatchTarget(keyType, 'getOwnPropertyDescriptors') &&
            hasStdlibReflectiveProp(types[i], 'getOwnPropertyDescriptors')) ||
          (keyMayMatchTarget(keyType, 'hasInstance') &&
            hasStdlibReflectiveProp(types[i], 'hasInstance')) ||
          (keyMayMatchTarget(keyType, 'toPrimitive') &&
            hasStdlibReflectiveProp(types[i], 'toPrimitive')) ||
          (keyMayMatchTarget(keyType, 'parse') && hasStdlibReflectiveProp(types[i], 'parse')) ||
          (keyMayMatchTarget(keyType, 'defineProperty') &&
            hasStdlibReflectiveProp(types[i], 'defineProperty')) ||
          (keyMayMatchTarget(keyType, 'defineProperties') &&
            hasStdlibReflectiveProp(types[i], 'defineProperties')) ||
          (keyMayMatchTarget(keyType, 'set') && hasStdlibReflectiveProp(types[i], 'set')) ||
          (keyMayMatchTarget(keyType, 'setPrototypeOf') &&
            hasStdlibReflectiveProp(types[i], 'setPrototypeOf')) ||
          (keyMayMatchTarget(keyType, 'apply') && hasStdlibReflectiveProp(types[i], 'apply')) ||
          (keyMayMatchTarget(keyType, 'construct') &&
            hasStdlibReflectiveProp(types[i], 'construct')) ||
          (keyMayMatchTarget(keyType, 'assign') && hasStdlibReflectiveProp(types[i], 'assign'));
        if (!globalHazardAlreadyFired()) {
          const recvHasAny = Boolean(types[i] && (types[i].flags & TypeFlags.Any) !== 0);
          const allowRefl = recvHasAny || Boolean(work.computedReflective[i]);
          for (const mn of MUTATING_COLLECTION_METHOD_NAMES) {
            if (keyHasStringLiteral(keyType, mn) || (allowRefl && keyMayMatchTarget(keyType, mn))) {
              const mutInfo = inspectMutatorMember(types[i], mn);
              if (
                mutInfo.mayBeCallable &&
                !isBenignExternalOrPureJsonAnyExpr(work.computedNodes[i]!)
              ) {
                const rBridge =
                  types[i] && (types[i].flags & SHAPED_OR_DEFERRED) !== 0
                    ? getSrcBridgeInfo(types[i], checker)
                    : null;
                if (typeCarriesAny(types[i]) || rBridge?.hasAnyBridge || mutInfo.isBuiltinMutator) {
                  applyStdlibUncalledHazard('stdlib-global-obj', work.computedNodes[i]!);
                  break;
                } else if (containerCarriesMutableSlot(types[i])) {
                  if (!exState.projectOpaqueSlotCallableOrBridgeSite) {
                    exState.projectOpaqueSlotCallableOrBridgeSite = { path: work.path, line };
                  }
                }
              }
            }
          }
          if (!globalHazardAlreadyFired()) {
            const isBenignExtAny =
              recvHasAny && isBenignExternalOrPureJsonAnyExpr(work.computedNodes[i]!);
            if (!isBenignExtAny) {
              for (const fnKey of FN_PROTO_THIS_BIND_NAMES) {
                if (
                  keyMayMatchTarget(keyType, fnKey) &&
                  inspectFnProtoMember(types[i], fnKey, allowRefl)
                ) {
                  applyStdlibUncalledHazard('stdlib-global-obj', work.computedNodes[i]!);
                  break;
                }
              }
            }
          }
        }
        const recvStdlib = classifyStdlibType(types[i], false, checker);
        if (
          recvStdlib === 'stdlib-ns-reflect' ||
          recvStdlib === 'stdlib-ns-object' ||
          recvStdlib === 'stdlib-ns-proxy'
        ) {
          applyStdlibUncalledHazard(recvStdlib, work.computedNodes[i]!);
        }
        if (
          isGlobalObjExpr(work.computedNodes[i]) ||
          recvStdlib === 'stdlib-global-obj' ||
          (hasOutsideProp(types[i], 'eval') && keyMayMatchTarget(keyType, 'eval'))
        ) {
          exState.stringCode++;
        } else if (
          stdlibReflectiveComputed ||
          (hasOutsideProp(types[i], 'Function') && keyMayMatchTarget(keyType, 'Function')) ||
          (hasOutsideProp(types[i], 'setTimeout') && keyMayMatchTarget(keyType, 'setTimeout')) ||
          (hasOutsideProp(types[i], 'setInterval') && keyMayMatchTarget(keyType, 'setInterval')) ||
          (keyHasStringLiteral(keyType, 'constructor') && canBeFunction(types[i])) ||
          (mayHaveFnCtor && keyMayMatchTarget(keyType, 'constructor'))
        ) {
          globalStringCode.push({ path: work.path, line });
          if (stdlibReflectiveComputed) exState.computedAny++;
        }
        if (work.computedReflective[i]) {
          const finiteKeys = new Set<string>();
          if (collectFiniteStringLiterals(keyType, finiteKeys)) {
            for (const fk of finiteKeys) {
              if (callableNames.has(fk) && room()) {
                nameUses.push({ path: work.path, line, name: oneLine(fk) });
              }
            }
          } else {
            exState.computedAny++;
          }
        }
        const r = propsOf(types[i], checker, 0);
        if (r === 'any') exState.computedAny++;
        else
          for (const t of r) typeOpens.push({ path: work.path, line, target: t, why: 'computed' });
      }
    }
    if (work.propDescriptorsNodes.length > 0) {
      const pTypes = checker.getTypeAtLocation(work.propDescriptorsNodes) as AnyNode[];
      for (let i = 0; i < work.propDescriptorsNodes.length; i++) {
        const pt = pTypes[i];
        const line = at(work.propDescriptorsNodes[i]);
        exState.computedAny++;
        if (!pt || pt.flags & (TypeFlags.Any | TypeFlags.Unknown)) {
          exState.stringCode++;
          continue;
        }
        try {
          const evSym = checker.getPropertyOfType(pt, 'eval');
          if (evSym && outsideOnly((evSym.declarations ?? []) as AnyNode[])) {
            exState.stringCode++;
            continue;
          }
          for (const gProp of ['Function', 'setTimeout', 'setInterval']) {
            const gSym = checker.getPropertyOfType(pt, gProp);
            if (gSym && outsideOnly((gSym.declarations ?? []) as AnyNode[])) {
              globalStringCode.push({ path: work.path, line });
              break;
            }
          }
          if (canBeFunction(pt)) {
            const cSym = checker.getPropertyOfType(pt, 'constructor');
            if (!cSym || outsideOnly((cSym.declarations ?? []) as AnyNode[])) {
              globalStringCode.push({ path: work.path, line });
            }
          }
        } catch {
          exState.stringCode++;
        }
      }
    }
    if (work.ctorReceiverNodes.length > 0) {
      const cTypes = checker.getTypeAtLocation(work.ctorReceiverNodes) as AnyNode[];
      for (let i = 0; i < work.ctorReceiverNodes.length; i++) {
        if (canBeFunction(cTypes[i])) {
          globalStringCode.push({ path: work.path, line: at(work.ctorReceiverNodes[i]) });
        }
      }
    }
    if (globalEnumNodes.length > 0) {
      const gTypes = safeBatchTypes(checker, globalEnumNodes);
      for (let i = 0; i < globalEnumNodes.length; i++) {
        if (
          isGlobalObjExpr(globalEnumNodes[i]) ||
          classifyStdlibType(gTypes[i], false, checker) === 'stdlib-global-obj'
        ) {
          applyStdlibUncalledHazard('stdlib-global-obj', globalEnumNodes[i]!);
        }
      }
    }
    if (opaqueEnumArgNodes.length > 0) {
      const oTypes = safeBatchTypes(checker, opaqueEnumArgNodes);
      for (let i = 0; i < opaqueEnumArgNodes.length; i++) {
        if (isOpaqueObjectEnumTarget(oTypes[i], checker)) {
          applyStdlibUncalledHazard('stdlib-global-obj', opaqueEnumArgNodes[i]!);
        }
      }
    }
    if (outsideArgs.length > 0) {
      const types = safeBatchTypes(checker, outsideArgs);
      for (let i = 0; i < outsideArgs.length; i++) {
        const sk = classifyStdlibType(types[i], false, checker);
        if (sk !== null && sk !== 'stdlib-global-obj') {
          applyStdlibUncalledHazard(sk, outsideArgs[i]);
        }
        const r = propsOf(types[i], checker, 0);
        if (r !== 'any')
          for (const t of r)
            typeOpens.push({
              path: work.path,
              line: at(outsideArgs[i]),
              target: t,
              why: 'outside',
            });
      }
    }
    if (work.timerArgNodes.length > 0) {
      const tTypes = checker.getTypeAtLocation(work.timerArgNodes) as AnyNode[];
      const isStringTimerType = (given: AnyNode, depth = 0): boolean => {
        const t = effective(given, checker);
        if (!t || depth > 4) return false;
        if (t.flags & TypeFlags.StringLike) return true;
        if (t.flags & TypeFlags.Intersection) {
          return typesOf(t).some((u) => isStringTimerType(u, depth + 1));
        }
        if (t.flags & TypeFlags.Union) {
          const parts = typesOf(t);
          return parts.length > 0 && parts.every((u) => isStringTimerType(u, depth + 1));
        }
        return false;
      };
      const isPureCallableTimerType = (given: AnyNode, depth = 0): boolean => {
        const t = effective(given, checker);
        if (!t || depth > 4) return false;
        if (
          t.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.TypeParameter |
            TypeFlags.NonPrimitive |
            TypeFlags.StringLike)
        ) {
          return false;
        }
        if (t.flags & TypeFlags.Union) {
          const parts = typesOf(t);
          return parts.length > 0 && parts.every((u) => isPureCallableTimerType(u, depth + 1));
        }
        if (t.flags & TypeFlags.Intersection) {
          if (isStringTimerType(t, depth + 1)) return false;
          const parts = typesOf(t);
          return parts.some((u) => isPureCallableTimerType(u, depth + 1));
        }
        if (!(t.flags & TypeFlags.Object))
          return (t.flags & (TypeFlags.Undefined | TypeFlags.Never)) !== 0;
        try {
          if (t.getSymbol?.()?.name === 'Function') return true;
          return (checker.getSignaturesOfType(t, SignatureKind.Call) ?? []).length > 0;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < work.timerArgNodes.length; i++) {
        const tt = tTypes[i];
        const line = at(work.timerArgNodes[i]);
        if (isStringTimerType(tt)) {
          exState.stringCode++;
        } else if (!isPureCallableTimerType(tt)) {
          globalStringCode.push({ path: work.path, line });
        }
      }
    }
    if (work.scriptDeclNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.scriptDeclNodes) as AnyNode[];
      const types = checker.getTypeAtLocation(work.scriptDeclNodes) as AnyNode[];
      for (let i = 0; i < work.scriptDeclNodes.length; i++) {
        let dType = types[i];
        let sym = symbols[i];
        const sNode = work.scriptDeclNodes[i];
        if (!sym && sNode?.parent?.kind === SK.ExportSpecifier) {
          const specNode = sNode.parent;
          sym =
            (specNode.propertyName
              ? checker.getSymbolAtLocation(specNode.propertyName)
              : undefined) ??
            checker.getExportSpecifierLocalTargetSymbol?.(specNode) ??
            checker.getSymbolAtLocation(specNode);
        }
        if (sym) {
          const modFile = moduleFile(sym, checker);
          if (modFile) escapes.push({ path: work.path, line: at(sNode), file: modFile });
        }
        if ((!dType || dType.flags & TypeFlags.Any) && sym) {
          try {
            const resolvedSym =
              sym.flags & SymbolFlags.Alias ? (checker.getAliasedSymbol(sym) ?? sym) : sym;
            dType = checker.getTypeOfSymbol(resolvedSym);
          } catch {
            // Keep location type fallback.
          }
        }
        const sStdlib = classifyStdlibType(dType, false, checker);
        if (sStdlib) applyStdlibUncalledHazard(sStdlib, sNode);
        openScriptType(dType, checker, work.path, at(sNode), 0, 0);
        if (sym && sNode?.parent?.kind === SK.ClassDeclaration) {
          try {
            const staticType = checker.getTypeOfSymbol(sym);
            if (staticType && staticType !== dType)
              openScriptType(staticType, checker, work.path, at(sNode), 0, 0);
          } catch {
            exState.partial = true;
          }
        }
      }
    }
    if (work.paramPropNodes.length > 0) {
      const ppTypes = safeBatchTypes(checker, work.paramPropNodes);
      for (let i = 0; i < work.paramPropNodes.length; i++) {
        const sk = classifyStdlibType(ppTypes[i], false, checker);
        if (sk) applyStdlibUncalledHazard(sk, work.paramPropNodes[i]!);
      }
    }
    if (work.thisNodes.length > 0) {
      const tTypes = safeBatchTypes(checker, work.thisNodes);
      for (let i = 0; i < work.thisNodes.length; i++) {
        if (!tTypes[i] || (tTypes[i].flags & TypeFlags.Any) !== 0) {
          applyStdlibUncalledHazard('stdlib-global-obj', work.thisNodes[i]!);
        }
      }
    }
    if (work.exportedValueNodes.length > 0) {
      const expTypes = safeBatchTypes(checker, work.exportedValueNodes);
      const expSyms = checker.getSymbolAtLocation(work.exportedValueNodes) as AnyNode[];
      for (let i = 0; i < work.exportedValueNodes.length; i++) {
        const expNode = work.exportedValueNodes[i]!;
        let eType = expTypes[i];
        let eSym = expSyms[i];
        if (!eSym && expNode?.parent?.kind === SK.ExportSpecifier) {
          const specNode = expNode.parent;
          eSym =
            (specNode.propertyName
              ? checker.getSymbolAtLocation(specNode.propertyName)
              : undefined) ??
            checker.getExportSpecifierLocalTargetSymbol?.(specNode) ??
            checker.getSymbolAtLocation(specNode);
        }
        if ((!eType || (eType.flags & TypeFlags.Any) !== 0) && eSym) {
          try {
            const resolvedSym =
              eSym.flags & SymbolFlags.Alias ? (checker.getAliasedSymbol(eSym) ?? eSym) : eSym;
            eType = checker.getTypeOfSymbol(resolvedSym);
          } catch {
            // Keep location type fallback.
          }
        }
        const sk =
          classifyStdlibType(eType, false, checker) ??
          (eType ? checkCallableTypeUserPredicates(eType, checker) : null);
        if (sk) {
          applyStdlibUncalledHazard(sk, expNode);
        } else if (
          expNode?.parent?.kind === SK.NamespaceExport &&
          eType &&
          (eType.flags & TypeFlags.Object) !== 0
        ) {
          try {
            const nsProps = (checker.getPropertiesOfType(eType) ?? []) as AnyNode[];
            for (let pi = 0; pi < Math.min(nsProps.length, 64); pi++) {
              const pt = checker.getTypeOfSymbol(nsProps[pi]!);
              const pSk = pt
                ? (classifyStdlibType(pt, false, checker) ??
                  checkCallableTypeUserPredicates(pt, checker))
                : null;
              if (pSk) {
                applyStdlibUncalledHazard(pSk, expNode);
                break;
              }
            }
          } catch {
            // Ignore optional namespace export inspection failure.
          }
        }
      }
    }
    const checkedBaseCallTopArgs = new Set<AnyNode>();
    const checkNestedCallTopBaseParam = (callNode: AnyNode, topArgNode: AnyNode): void => {
      if (checkedBaseCallTopArgs.has(topArgNode) || globalHazardAlreadyFired()) return;
      checkedBaseCallTopArgs.add(topArgNode);
      const declParam = resolvedBaseCallParamType(callNode, topArgNode, checker);
      if (!declParam) return;
      let topType: AnyNode;
      try {
        topType = checker.getTypeAtLocation(topArgNode);
      } catch {
        return;
      }
      if (!topType || (topType.flags & SHAPED_OR_DEFERRED) === 0) return;
      const reexpTopSk = checkHiddenPropReexposure(
        topArgNode,
        topType,
        declParam,
        topArgNode,
        undefined,
        resolvedCallBaseUnconstrainedTpIds(callNode, checker),
      );
      if (reexpTopSk) {
        applyStdlibUncalledHazard(reexpTopSk, topArgNode);
        return;
      }
      const topBridge = getSrcBridgeInfo(topType, checker);
      if (!topBridge) return;
      if (topBridge.predHazard) {
        applyStdlibUncalledHazard(topBridge.predHazard, topArgNode);
        return;
      }
      const needsTopGen = bridgeNeedsGeneralFlow(topBridge, topArgNode);
      if (
        !needsTopGen &&
        !(topBridge.hasCallableCap && typeMayReachCustomCallApplyBind(declParam, checker))
      ) {
        return;
      }
      const declSk = checkBaseParamErasedFlow(
        topType,
        declParam,
        undefined,
        topArgNode,
        resolvedCallHasTsBody(callNode, checker),
        resolvedCallBaseUnconstrainedTpIds(callNode, checker),
      );
      if (declSk) applyStdlibUncalledHazard(declSk, topArgNode);
    };
    const resolveJsxPropsTargets = (
      jsxElem: AnyNode,
      jsxAttrs: AnyNode,
    ): { instTargets: AnyNode[]; declParam: AnyNode | undefined } => {
      const instTargets: AnyNode[] = [];
      const pushUnique = (t: AnyNode | undefined): void => {
        if (t && !instTargets.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))) {
          instTargets.push(t);
        }
      };
      try {
        pushUnique(checker.getContextualType(jsxAttrs));
      } catch {
        // Ignore optional JSX contextual type lookup failure.
      }
      pushUnique(resolvedCallParamType(jsxElem, jsxAttrs, checker));
      if (instTargets.length === 0 && jsxElem?.tagName) {
        try {
          const tagType = checker.getTypeAtLocation(jsxElem.tagName);
          if (tagType) {
            for (const cSig of (checker.getSignaturesOfType(tagType, SignatureKind.Call) ??
              []) as AnyNode[]) {
              pushUnique(checker.getParameterType?.(cSig, 0));
            }
            for (const kSig of (checker.getSignaturesOfType(tagType, SignatureKind.Construct) ??
              []) as AnyNode[]) {
              if ((kSig.parameters?.length ?? 0) > 0 || kSig.hasRestParameter) {
                pushUnique(checker.getParameterType?.(kSig, 0));
              } else {
                const instRet = checker.getReturnTypeOfSignature(kSig);
                const propsSym = instRet
                  ? getPropSymbolOfType(instRet, 'props', checker)
                  : undefined;
                if (propsSym) pushUnique(checker.getTypeOfSymbol(propsSym));
              }
            }
          }
        } catch {
          // Ignore optional JSX tag fallback lookup failure.
        }
      }
      const declParam = resolvedBaseCallParamType(jsxElem, jsxAttrs, checker);
      return { instTargets, declParam };
    };
    type ProjStep =
      | { kind: 'arr-elem'; index: number }
      | { kind: 'obj-prop'; name: string }
      | { kind: 'obj-spread' }
      | { kind: 'call-ret'; isAsync: boolean }
      | { kind: 'ctor-inst' }
      | { kind: 'iter-spread'; isAsync: boolean };
    const hasEnclosingSatisfies = (startExpr: AnyNode): boolean => {
      let cur = startExpr;
      for (let d = 0; cur?.parent && d < 16; d++) {
        const p = cur.parent;
        if (p.kind === SK.SatisfiesExpression && p.expression === cur) return true;
        if (
          NESTING.has(p.kind) ||
          WRAPPERS.has(p.kind) ||
          p.kind === SK.ConditionalExpression ||
          p.kind === SK.BinaryExpression ||
          p.kind === SK.AwaitExpression
        ) {
          cur = p;
          continue;
        }
        break;
      }
      return false;
    };
    const computeOverwrittenAfterSpreadKeys = (
      objOrJsxProps: AnyNode[],
      spreadItem: AnyNode,
      isJsx: boolean,
    ): Set<string> | undefined => {
      const idx = objOrJsxProps.indexOf(spreadItem);
      if (idx < 0 || idx >= objOrJsxProps.length - 1) return undefined;
      let out: Set<string> | undefined;
      for (let k = idx + 1; k < objOrJsxProps.length; k++) {
        const pr = objOrJsxProps[k]!;
        if (isJsx) {
          if (pr.kind === SK.JsxAttribute && pr.name?.kind === SK.Identifier) {
            const kTxt = String(pr.name.text);
            if (!ANNEX_B_PROTO_KEYS.has(kTxt)) {
              if (!out) out = new Set<string>();
              out.add(kTxt);
            }
          }
        } else {
          const keyTxt = extractClosedOwnKeyFromProp(pr, true);
          if (keyTxt !== undefined) {
            if (!out) out = new Set<string>();
            out.add(keyTxt);
          }
        }
      }
      return out;
    };
    const resolveProjectedTargets = (
      startExpr: AnyNode,
      directCall: AnyNode | null,
    ): {
      targetTypes: AnyNode[];
      iterElemTargets: { target: AnyNode; isAsync: boolean }[];
      unwrapSrcPromise: boolean;
    } => {
      const targetTypes: AnyNode[] = [];
      const iterElemTargets: { target: AnyNode; isAsync: boolean }[] = [];
      let unwrapSrcPromise = false;
      const pushUniqueTarget = (t: AnyNode | undefined): void => {
        if (t && !targetTypes.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))) {
          targetTypes.push(t);
        }
      };
      const pushUniqueIterElem = (t: AnyNode | undefined, isAsync: boolean): void => {
        if (
          t &&
          !iterElemTargets.some(
            (x) =>
              x.isAsync === isAsync &&
              (x.target === t || (typeof x.target.id === 'number' && x.target.id === t.id)),
          )
        ) {
          iterElemTargets.push({ target: t, isAsync });
        }
      };
      const projectTypeDown = (
        givenRoot: AnyNode | undefined,
        stepsFromLeaf: ProjStep[],
        stepIdx: number,
      ): void => {
        if (!givenRoot) return;
        if (stepIdx < 0) {
          pushUniqueTarget(givenRoot);
          return;
        }
        const step = stepsFromLeaf[stepIdx]!;
        const eff = effective(givenRoot, checker);
        if (!eff) return;
        const arms: AnyNode[] = [];
        stripNullishArms(eff, checker, arms);
        for (const arm of arms) {
          if ((arm.flags & TypeFlags.Intersection) !== 0) {
            for (const part of typesOf(arm)) {
              projectTypeDown(part, stepsFromLeaf, stepIdx);
            }
            continue;
          }
          if (step.kind === 'obj-spread') {
            projectTypeDown(arm, stepsFromLeaf, stepIdx - 1);
          } else if (step.kind === 'obj-prop') {
            const pSym = getPropSymbolOfType(arm, step.name, checker);
            if (pSym) {
              const pt = checker.getTypeOfSymbol(pSym);
              if (pt) projectTypeDown(pt, stepsFromLeaf, stepIdx - 1);
            }
            if (checker.getIndexInfosOfType) {
              for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                if (iv) projectTypeDown(iv, stepsFromLeaf, stepIdx - 1);
              }
            }
          } else if (step.kind === 'arr-elem' || step.kind === 'iter-spread') {
            const extracted: AnyNode[] = [];
            const armIsTuple = Boolean(arm.isTupleType?.() || isTupleOrTupleRef(arm));
            if (armIsTuple && step.kind === 'arr-elem') {
              const tArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
              if (step.index < tArgs.length) {
                if (tArgs[step.index]) extracted.push(tArgs[step.index]!);
              } else if (tArgs.length > 0 && arm.target?.hasRestElement) {
                extracted.push(tArgs[tArgs.length - 1]!);
              }
            }
            if (extracted.length === 0) {
              collectIterableElementTypes(
                arm,
                extracted,
                step.kind === 'iter-spread' && step.isAsync,
              );
            }
            if (step.kind === 'iter-spread' && stepIdx === 0) {
              for (const ex of extracted) pushUniqueIterElem(ex, step.isAsync);
            } else {
              for (const ex of extracted) projectTypeDown(ex, stepsFromLeaf, stepIdx - 1);
            }
          } else if (step.kind === 'call-ret') {
            for (const sig of (checker.getSignaturesOfType(arm, SignatureKind.Call) ??
              []) as AnyNode[]) {
              const sRet = checker.getReturnTypeOfSignature(sig);
              if (!sRet) continue;
              if (step.isAsync) {
                if (stepIdx === 0) unwrapSrcPromise = true;
                const uRets: AnyNode[] = [];
                unwrapPromiseLike(sRet, uRets);
                for (const ur of uRets) projectTypeDown(ur, stepsFromLeaf, stepIdx - 1);
              } else {
                projectTypeDown(sRet, stepsFromLeaf, stepIdx - 1);
              }
            }
          } else if (step.kind === 'ctor-inst') {
            for (const sig of (checker.getSignaturesOfType(arm, SignatureKind.Construct) ??
              []) as AnyNode[]) {
              const sRet = checker.getReturnTypeOfSignature(sig);
              if (sRet) projectTypeDown(sRet, stepsFromLeaf, stepIdx - 1);
            }
          }
        }
      };
      const findEnclosingCallableDecl = (n: AnyNode): AnyNode | null => {
        let anc = n.parent;
        while (anc) {
          if (
            anc.kind === SK.FunctionDeclaration ||
            anc.kind === SK.FunctionExpression ||
            anc.kind === SK.ArrowFunction ||
            anc.kind === SK.MethodDeclaration ||
            anc.kind === SK.GetAccessor ||
            anc.kind === SK.SetAccessor ||
            anc.kind === SK.Constructor
          ) {
            return anc;
          }
          if (
            anc.kind === SK.ClassDeclaration ||
            anc.kind === SK.ClassExpression ||
            anc.kind === SK.SourceFile
          ) {
            return null;
          }
          anc = anc.parent;
        }
        return null;
      };
      const extractFnReturnRoots = (fnDecl: AnyNode, atLeaf: boolean): AnyNode[] => {
        const out: AnyNode[] = [];
        const sig = checker.getSignatureFromDeclaration?.(fnDecl);
        const rawRet = sig ? checker.getReturnTypeOfSignature(sig) : undefined;
        if (!rawRet) return out;
        const isAsync = hasModifier(fnDecl, SK.AsyncKeyword);
        const isGen = Boolean(fnDecl.asteriskToken);
        if (isGen) {
          if (isAsync && atLeaf) unwrapSrcPromise = true;
          const rArms: AnyNode[] = [];
          stripNullishArms(rawRet, checker, rArms);
          for (const rArm of rArms) {
            const tArgs = (checker.getTypeArguments?.(rArm) ?? []) as AnyNode[];
            if (tArgs[1]) out.push(tArgs[1]);
          }
        } else if (isAsync) {
          if (atLeaf) unwrapSrcPromise = true;
          unwrapPromiseLike(rawRet, out);
        } else {
          out.push(rawRet);
        }
        return out;
      };
      try {
        const steps: ProjStep[] = [];
        let cur = startExpr;
        let sawMultiSource = false;
        const MAX_PROJ_DEPTH = 32;
        let projDepth = 0;
        for (; projDepth < MAX_PROJ_DEPTH && cur?.parent; projDepth++) {
          const p = cur.parent;
          if (NO_CAST_WRAPPERS.has(p.kind)) {
            if (p.kind === SK.SatisfiesExpression) {
              sawMultiSource = true;
              const satT = p.type
                ? checker.getTypeFromTypeNode?.(p.type)
                : checker.getTypeAtLocation(p);
              projectTypeDown(satT ?? checker.getTypeAtLocation(p), steps, steps.length - 1);
            }
            cur = p;
            continue;
          }
          if (
            (p.kind === SK.AsExpression || p.kind === SK.TypeAssertionExpression) &&
            p.expression === cur
          ) {
            projectTypeDown(checker.getTypeAtLocation(p), steps, steps.length - 1);
            break;
          }
          if (p.kind === SK.AwaitExpression && p.expression === cur) {
            if (steps.length === 0) {
              unwrapSrcPromise = true;
              cur = p;
              continue;
            }
            break;
          }
          const op = p.operatorToken?.kind as number | undefined;
          const isPassThrough =
            (p.kind === SK.ConditionalExpression && (p.whenTrue === cur || p.whenFalse === cur)) ||
            (p.kind === SK.BinaryExpression &&
              (((op === SK.BarBarToken || op === SK.QuestionQuestionToken) &&
                (p.left === cur || p.right === cur)) ||
                ((op === SK.AmpersandAmpersandToken || op === SK.CommaToken) && p.right === cur)));
          if (isPassThrough) {
            sawMultiSource = true;
            cur = p;
            continue;
          }
          if (p.kind === SK.SpreadElement && p.expression === cur) {
            if (p.parent?.kind === SK.ArrayLiteralExpression && !assignmentTarget(p.parent)) {
              sawMultiSource = true;
              steps.push({ kind: 'iter-spread', isAsync: false });
              cur = p.parent;
              continue;
            }
            break;
          }
          if (p.kind === SK.SpreadAssignment && p.expression === cur) {
            if (p.parent?.kind === SK.ObjectLiteralExpression && !assignmentTarget(p.parent)) {
              if (((p.parent.properties ?? []) as AnyNode[]).length >= 2) sawMultiSource = true;
              steps.push({ kind: 'obj-spread' });
              cur = p.parent;
              continue;
            }
            break;
          }
          if (p.kind === SK.ArrayLiteralExpression && !assignmentTarget(p)) {
            const elems = (p.elements ?? []) as AnyNode[];
            if (elems.length >= 2) sawMultiSource = true;
            const elemIdx = elems.indexOf(cur);
            steps.push({ kind: 'arr-elem', index: elemIdx >= 0 ? elemIdx : 0 });
            cur = p;
            continue;
          }
          if (
            (p.kind === SK.PropertyAssignment && p.initializer === cur) ||
            (p.kind === SK.ShorthandPropertyAssignment && p.name === cur)
          ) {
            const objLit = p.parent;
            if (objLit?.kind === SK.ObjectLiteralExpression && !assignmentTarget(objLit)) {
              if (
                ((objLit.properties ?? []) as AnyNode[]).some(
                  (pr) => pr.kind === SK.SpreadAssignment,
                )
              ) {
                sawMultiSource = true;
              }
              const keyTxt = resolveMemberPropKey(p);
              if (keyTxt !== undefined) {
                steps.push({ kind: 'obj-prop', name: keyTxt });
                cur = objLit;
                continue;
              }
            }
            break;
          }
          if (sawMultiSource) {
            projectTypeDown(checker.getTypeAtLocation(cur), steps, steps.length - 1);
          }
          const curCtx = checker.getContextualType(cur);
          if (curCtx) {
            projectTypeDown(curCtx, steps, steps.length - 1);
          }
          if (p.kind === SK.ReturnStatement && p.expression === cur) {
            const fnDecl = findEnclosingCallableDecl(p);
            if (fnDecl) {
              for (const rt of extractFnReturnRoots(fnDecl, steps.length === 0)) {
                projectTypeDown(rt, steps, steps.length - 1);
              }
              if (fnDecl.kind === SK.ArrowFunction || fnDecl.kind === SK.FunctionExpression) {
                steps.push({ kind: 'call-ret', isAsync: hasModifier(fnDecl, SK.AsyncKeyword) });
                cur = fnDecl;
                continue;
              }
              if (
                (fnDecl.kind === SK.MethodDeclaration || fnDecl.kind === SK.GetAccessor) &&
                (fnDecl.parent?.kind === SK.ObjectLiteralExpression ||
                  fnDecl.parent?.kind === SK.ClassExpression)
              ) {
                const mName = resolveMemberPropKey(fnDecl);
                if (mName !== undefined) {
                  if (fnDecl.kind === SK.MethodDeclaration) {
                    steps.push({ kind: 'call-ret', isAsync: hasModifier(fnDecl, SK.AsyncKeyword) });
                  }
                  steps.push({ kind: 'obj-prop', name: mName });
                  if (
                    fnDecl.parent.kind === SK.ClassExpression &&
                    !hasModifier(fnDecl, SK.StaticKeyword)
                  ) {
                    steps.push({ kind: 'ctor-inst' });
                  }
                  cur = fnDecl.parent;
                  continue;
                }
              }
              if (fnDecl.kind === SK.Constructor && fnDecl.parent?.kind === SK.ClassExpression) {
                steps.push({ kind: 'ctor-inst' });
                cur = fnDecl.parent;
                continue;
              }
            }
            break;
          }
          if (p.kind === SK.ArrowFunction && p.body === cur) {
            for (const rt of extractFnReturnRoots(p, steps.length === 0)) {
              projectTypeDown(rt, steps, steps.length - 1);
            }
            steps.push({ kind: 'call-ret', isAsync: hasModifier(p, SK.AsyncKeyword) });
            cur = p;
            continue;
          }
          if (p.kind === SK.YieldExpression && p.expression === cur) {
            const fnDecl = findEnclosingCallableDecl(p);
            if (fnDecl) {
              const sig = checker.getSignatureFromDeclaration?.(fnDecl);
              const genRet = sig ? checker.getReturnTypeOfSignature(sig) : undefined;
              const isAsyncGen = hasModifier(fnDecl, SK.AsyncKeyword);
              if (genRet) {
                const isDelegate = Boolean(p.asteriskToken);
                if (isDelegate && steps.length === 0) {
                  pushUniqueTarget(genRet);
                }
                const gArms: AnyNode[] = [];
                stripNullishArms(genRet, checker, gArms);
                for (const gArm of gArms) {
                  const gArgs = (checker.getTypeArguments?.(gArm) ?? []) as AnyNode[];
                  if (gArgs[0]) {
                    if (isDelegate) {
                      if (steps.length === 0) {
                        pushUniqueIterElem(gArgs[0], isAsyncGen);
                      } else {
                        steps.push({ kind: 'iter-spread', isAsync: isAsyncGen });
                        projectTypeDown(gArgs[0], steps, steps.length - 1);
                        steps.pop();
                      }
                    } else {
                      if (isAsyncGen && steps.length === 0) unwrapSrcPromise = true;
                      projectTypeDown(gArgs[0], steps, steps.length - 1);
                    }
                  }
                }
              }
            }
            break;
          }
          if (p.kind === SK.JsxSpreadAttribute && p.expression === cur) {
            const jsxAttrs = p.parent;
            const jsxElem = jsxAttrs?.parent;
            if (
              jsxAttrs?.kind === SK.JsxAttributes &&
              (jsxElem?.kind === SK.JsxOpeningElement || jsxElem?.kind === SK.JsxSelfClosingElement)
            ) {
              const { instTargets, declParam } = resolveJsxPropsTargets(jsxElem, jsxAttrs);
              for (const pt of instTargets) projectTypeDown(pt, steps, steps.length - 1);
              if (declParam) projectTypeDown(declParam, steps, steps.length - 1);
            }
            break;
          }
          if (p.kind === SK.JsxExpression && p.expression === cur) {
            const jp = p.parent;
            if (jp?.kind === SK.JsxAttribute && jp.name?.kind === SK.Identifier) {
              const jsxAttrs = jp.parent;
              const jsxElem = jsxAttrs?.parent;
              if (
                jsxAttrs?.kind === SK.JsxAttributes &&
                (jsxElem?.kind === SK.JsxOpeningElement ||
                  jsxElem?.kind === SK.JsxSelfClosingElement)
              ) {
                steps.push({ kind: 'obj-prop', name: String(jp.name.text) });
                const { instTargets, declParam } = resolveJsxPropsTargets(jsxElem, jsxAttrs);
                for (const pt of instTargets) projectTypeDown(pt, steps, steps.length - 1);
                if (declParam) projectTypeDown(declParam, steps, steps.length - 1);
              }
            } else if (jp?.kind === SK.JsxElement && jp.openingElement?.attributes) {
              const jsxKids = ((jp.children ?? []) as AnyNode[]).filter((ch) => {
                if (ch.kind === SK.JsxText) return /\S/.test(String(ch.text ?? ''));
                if (ch.kind === SK.JsxExpression) return Boolean(ch.expression);
                return (
                  ch.kind === SK.JsxElement ||
                  ch.kind === SK.JsxSelfClosingElement ||
                  ch.kind === SK.JsxFragment
                );
              });
              const childIdx = jsxKids.indexOf(p);
              if (jsxKids.length > 1 && childIdx >= 0) {
                steps.push({ kind: 'arr-elem', index: childIdx });
              }
              steps.push({ kind: 'obj-prop', name: 'children' });
              const { instTargets, declParam } = resolveJsxPropsTargets(
                jp.openingElement,
                jp.openingElement.attributes,
              );
              for (const pt of instTargets) projectTypeDown(pt, steps, steps.length - 1);
              if (declParam) projectTypeDown(declParam, steps, steps.length - 1);
            }
            break;
          }
          if (
            (p.kind === SK.VariableDeclaration ||
              p.kind === SK.PropertyDeclaration ||
              p.kind === SK.Parameter ||
              p.kind === SK.BindingElement) &&
            p.initializer === cur &&
            p.name
          ) {
            const isPlainUnannotatedConst =
              p.kind === SK.VariableDeclaration &&
              !p.type &&
              p.name.kind === SK.Identifier &&
              ((p.parent?.flags ?? 0) & NodeFlags.Const) !== 0 &&
              !sawMultiSource &&
              steps.length > 0;
            if (!isPlainUnannotatedConst) {
              if (p.type) {
                projectTypeDown(checker.getTypeFromTypeNode?.(p.type), steps, steps.length - 1);
              }
              projectTypeDown(checker.getTypeAtLocation(p.name), steps, steps.length - 1);
            }
            if (
              p.kind === SK.PropertyDeclaration &&
              !p.type &&
              p.parent?.kind === SK.ClassExpression
            ) {
              const keyTxt = resolveMemberPropKey(p);
              if (keyTxt !== undefined) {
                steps.push({ kind: 'obj-prop', name: keyTxt });
                if (!hasModifier(p, SK.StaticKeyword)) {
                  steps.push({ kind: 'ctor-inst' });
                }
                cur = p.parent;
                continue;
              }
            }
            break;
          }
          if (
            p.kind === SK.BinaryExpression &&
            VALUE_ASSIGN_OPS.has(p.operatorToken?.kind) &&
            p.right === cur
          ) {
            const lhsId = unwrapNoCast(p.left);
            const lhsSym =
              lhsId?.kind === SK.Identifier ? resolveValueSymbolAtNode(lhsId) : undefined;
            if (lhsSym) projectTypeDown(checker.getTypeOfSymbol(lhsSym), steps, steps.length - 1);
            projectTypeDown(checker.getTypeAtLocation(p.left), steps, steps.length - 1);
            break;
          }
          if (
            (p.kind === SK.CallExpression ||
              p.kind === SK.NewExpression ||
              p.kind === SK.TaggedTemplateExpression) &&
            p.expression !== cur
          ) {
            const pt = resolvedCallParamType(p, cur, checker);
            if (pt) projectTypeDown(pt, steps, steps.length - 1);
            break;
          }
          if (directCall && cur === startExpr) {
            const pt = resolvedCallParamType(directCall, cur, checker);
            if (pt) projectTypeDown(pt, steps, steps.length - 1);
          }
          break;
        }
        if (projDepth >= MAX_PROJ_DEPTH && cur?.parent && sawMultiSource) {
          applyStdlibUncalledHazard('stdlib-global-obj', startExpr);
        }
      } catch {
        // Ignore optional projected target resolution failure.
      }
      return { targetTypes, iterElemTargets, unwrapSrcPromise };
    };
    if (work.typedClosureNodes.length > 0 && !globalHazardAlreadyFired()) {
      const runClosureBaseParamCheck = (
        fnNode: AnyNode,
        fnType: AnyNode,
        fnBridge: SrcBridgeEntry | null,
        instParamType: AnyNode | undefined,
      ): void => {
        if (globalHazardAlreadyFired()) return;
        const { node: fnTop } = outer(fnNode);
        const fnRoot = contextRoot(fnTop);
        if (fnRoot.call) {
          if (fnRoot.top === fnTop) {
            const declParam = resolvedBaseCallParamType(fnRoot.call, fnTop, checker);
            if (declParam) {
              const baseUnconstrainedIds = resolvedCallBaseUnconstrainedTpIds(fnRoot.call, checker);
              const reexpDeclSk =
                (fnType.flags &
                  (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
                0
                  ? checkHiddenPropReexposure(
                      fnNode,
                      fnType,
                      declParam,
                      fnNode,
                      undefined,
                      baseUnconstrainedIds,
                    )
                  : null;
              if (reexpDeclSk) {
                applyStdlibUncalledHazard(reexpDeclSk, fnNode);
                return;
              }
              if (
                fnBridge !== null &&
                (bridgeNeedsGeneralFlow(fnBridge, fnNode) ||
                  (fnBridge.hasCallableCap && typeMayReachCustomCallApplyBind(declParam, checker)))
              ) {
                const declSk = checkBaseParamErasedFlow(
                  fnType,
                  declParam,
                  instParamType,
                  fnNode,
                  resolvedCallHasTsBody(fnRoot.call, checker),
                  baseUnconstrainedIds,
                );
                if (declSk) applyStdlibUncalledHazard(declSk, fnNode);
              }
            }
          } else if (fnRoot.top.kind !== SK.SpreadElement) {
            checkNestedCallTopBaseParam(fnRoot.call, fnRoot.top);
          }
        } else if (fnRoot.jsx && fnRoot.top.parent?.kind === SK.JsxExpression) {
          const jsxAttrs = fnRoot.top.parent.parent?.parent;
          const jsxElem = jsxAttrs?.parent;
          if (
            jsxAttrs?.kind === SK.JsxAttributes &&
            (jsxElem?.kind === SK.JsxOpeningElement || jsxElem?.kind === SK.JsxSelfClosingElement)
          ) {
            checkNestedCallTopBaseParam(jsxElem, jsxAttrs);
          }
        }
      };
      const fnTypes = safeBatchTypes(checker, work.typedClosureNodes);
      for (let i = 0; i < work.typedClosureNodes.length; i++) {
        const fnNode = work.typedClosureNodes[i]!;
        if (!fnTypes[i]) continue;
        const fnBridge =
          (fnTypes[i].flags & SHAPED_OR_DEFERRED) !== 0
            ? getSrcBridgeInfo(fnTypes[i], checker)
            : null;
        if (fnBridge?.predHazard) {
          applyStdlibUncalledHazard(fnBridge.predHazard, fnNode);
          continue;
        }
        if (
          fnBridge &&
          !fnBridge.hasNonAnyBridge &&
          !fnBridge.hasMutSlotCap &&
          fnBridge.hasAnyBridge &&
          fnNode.kind === SK.ArrowFunction &&
          fnNode.body &&
          fnNode.body.kind !== SK.Block &&
          isBenignExternalOrPureJsonAnyExpr(fnNode.body)
        ) {
          continue;
        }
        const hasExplicitClosureTypes =
          ((fnNode.parameters ?? []) as AnyNode[]).some((pr) => Boolean(pr.type)) ||
          (fnNode.typeParameters?.length ?? 0) > 0 ||
          Boolean(fnNode.type) ||
          Boolean(fnNode.jsDoc?.length);
        if (!hasExplicitClosureTypes && !fnBridge?.hasRepoPred) {
          runClosureBaseParamCheck(fnNode, fnTypes[i], fnBridge, undefined);
          continue;
        }
        let ctxFnType: AnyNode;
        const objTargetList: AnyNode[] = [];
        const pushClosureTarget = (t: AnyNode | undefined): void => {
          if (
            t &&
            !closureTargets.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))
          ) {
            closureTargets.push(t);
          }
        };
        const closureTargets: AnyNode[] = [];
        try {
          ctxFnType = checker.getContextualType(fnNode);
          if (
            fnNode.kind === SK.MethodDeclaration &&
            (fnNode.parent?.kind === SK.ObjectLiteralExpression ||
              fnNode.parent?.kind === SK.ClassExpression)
          ) {
            const mName = resolveMemberPropKey(fnNode);
            if (mName !== undefined) {
              const ownerNode = fnNode.parent;
              const isClassExpr = ownerNode.kind === SK.ClassExpression;
              const isStaticClsMember = isClassExpr && hasModifier(fnNode, SK.StaticKeyword);
              const pushObjCtx = (ot: AnyNode | undefined): void => {
                if (
                  ot &&
                  !objTargetList.some(
                    (x) => x === ot || (typeof x.id === 'number' && x.id === ot.id),
                  )
                ) {
                  objTargetList.push(ot);
                }
              };
              if (!ctxFnType) {
                let objCtx = checker.getContextualType(ownerNode);
                if (!objCtx) {
                  const objRoot = contextRoot(ownerNode);
                  if (objRoot.top !== ownerNode) objCtx = topContext(objRoot.top, checker);
                  if (!objCtx) {
                    const op = ownerNode.parent;
                    if (op?.kind === SK.AsExpression || op?.kind === SK.TypeAssertionExpression) {
                      objCtx = checker.getTypeAtLocation(op);
                    } else if (op?.kind === SK.SatisfiesExpression && op.type) {
                      objCtx = checker.getTypeFromTypeNode?.(op.type);
                    } else if (
                      op?.kind === SK.BinaryExpression &&
                      VALUE_ASSIGN_OPS.has(op.operatorToken?.kind)
                    ) {
                      if (op.operatorToken?.kind !== SK.EqualsToken) {
                        const lhsId = unwrapNoCast(op.left);
                        const lhsSym =
                          lhsId?.kind === SK.Identifier
                            ? resolveValueSymbolAtNode(lhsId)
                            : undefined;
                        objCtx = lhsSym ? checker.getTypeOfSymbol(lhsSym) : undefined;
                      }
                      if (!objCtx) objCtx = checker.getTypeAtLocation(op.left);
                    } else if (
                      (op?.kind === SK.VariableDeclaration ||
                        op?.kind === SK.PropertyDeclaration ||
                        op?.kind === SK.Parameter ||
                        op?.kind === SK.BindingElement) &&
                      op.name
                    ) {
                      objCtx = checker.getTypeAtLocation(op.name);
                    } else if (objRoot.call) {
                      objCtx = resolvedCallParamType(
                        objRoot.call,
                        objRoot.top === ownerNode ? ownerNode : objRoot.top,
                        checker,
                      );
                    }
                  }
                }
                if (objCtx) pushObjCtx(objCtx);
              }
              if (!ctxFnType || hasEnclosingSatisfies(ownerNode)) {
                for (const pt of resolveProjectedTargets(ownerNode, null).targetTypes) {
                  pushObjCtx(pt);
                }
              }
              const ownerArms: AnyNode[] = [];
              for (const objCtx of objTargetList) {
                const oArms: AnyNode[] = [];
                stripNullishArms(objCtx, checker, oArms);
                for (const oArm of oArms) {
                  if (isClassExpr && !isStaticClsMember) {
                    for (const cs of (checker.getSignaturesOfType(oArm, SignatureKind.Construct) ??
                      []) as AnyNode[]) {
                      const iRet = checker.getReturnTypeOfSignature(cs);
                      if (iRet) ownerArms.push(iRet);
                    }
                  } else {
                    ownerArms.push(oArm);
                  }
                }
              }
              for (const ownerArm of ownerArms) {
                const cArms: AnyNode[] = [];
                stripNullishArms(ownerArm, checker, cArms);
                for (const cArm of cArms) {
                  const dProp = getPropSymbolOfType(cArm, mName, checker);
                  if (dProp) {
                    const mt = checker.getTypeOfSymbol(dProp);
                    if (mt) {
                      if (!ctxFnType) ctxFnType = mt;
                      pushClosureTarget(mt);
                    }
                  }
                }
              }
            }
          }
          if (!ctxFnType) {
            const { node: fnTop, parent: fnPar } = outer(fnNode);
            if (fnTop !== fnNode) {
              if (fnTop.kind === SK.AsExpression || fnTop.kind === SK.TypeAssertionExpression) {
                ctxFnType = checker.getTypeAtLocation(fnTop);
              } else if (fnTop.kind === SK.SatisfiesExpression && fnTop.type) {
                ctxFnType = checker.getTypeFromTypeNode?.(fnTop.type);
              } else if (fnPar?.kind === SK.CallExpression || fnPar?.kind === SK.NewExpression) {
                ctxFnType = resolvedCallParamType(fnPar, fnTop, checker);
              }
            } else if (fnPar?.kind === SK.CallExpression || fnPar?.kind === SK.NewExpression) {
              ctxFnType = resolvedCallParamType(fnPar, fnTop, checker);
            }
          }
        } catch {
          ctxFnType = undefined;
        }
        if (ctxFnType) pushClosureTarget(ctxFnType);
        if (!ctxFnType || hasEnclosingSatisfies(fnNode)) {
          for (const pt of resolveProjectedTargets(fnNode, null).targetTypes) {
            pushClosureTarget(pt);
          }
        }
        for (const cTarget of closureTargets) {
          if (globalHazardAlreadyFired()) break;
          const propSk =
            checkErasedFlowAt(fnTypes[i], cTarget, fnNode) ??
            checkHiddenPropReexposure(fnNode, fnTypes[i], cTarget, fnNode) ??
            checkDeclSigToTargetType(fnNode, cTarget, fnNode) ??
            (fnBridge?.hasRepoPred ? checkContextualPredTarget(cTarget, checker) : null);
          if (propSk) {
            applyStdlibUncalledHazard(propSk, fnNode);
            break;
          }
        }
        runClosureBaseParamCheck(fnNode, fnTypes[i], fnBridge, closureTargets[0]);
      }
    }
    if (work.overloadedImplNodes.length > 0 && !globalHazardAlreadyFired()) {
      for (const implNode of work.overloadedImplNodes) {
        try {
          const sSig = checker.getSignatureFromDeclaration?.(implNode);
          if (!sSig) continue;
          let pubType: AnyNode;
          let sigKind = SignatureKind.Call;
          let resolvedOwnerPropSym: AnyNode;
          let hasComputedBodylessSibling = false;
          if (implNode.kind === SK.Constructor) {
            sigKind = SignatureKind.Construct;
            const cls = implNode.parent;
            const clsSym = cls?.name ? checker.getSymbolAtLocation(cls.name) : undefined;
            pubType =
              resolveClassInstanceAndCtorTypes(cls).ctorType ??
              (clsSym ? checker.getTypeOfSymbol(clsSym) : checker.getTypeAtLocation(cls));
          } else {
            let fnSym: AnyNode;
            if (
              implNode.kind === SK.MethodDeclaration &&
              (implNode.parent?.kind === SK.ClassDeclaration ||
                implNode.parent?.kind === SK.ClassExpression)
            ) {
              const isStaticM = hasModifier(implNode, SK.StaticKeyword);
              const { ctorType, instTypes } = resolveClassInstanceAndCtorTypes(implNode.parent);
              const ownerTypes = isStaticM ? (ctorType ? [ctorType] : []) : instTypes;
              for (const ot of ownerTypes) {
                fnSym = findOwnerPropSymForMember(ot, implNode);
                if (fnSym) {
                  resolvedOwnerPropSym = fnSym;
                  break;
                }
              }
              const implKey = staticMemberKeyName(implNode);
              hasComputedBodylessSibling = ((implNode.parent.members ?? []) as AnyNode[]).some(
                (m) =>
                  m !== implNode &&
                  m.kind === SK.MethodDeclaration &&
                  !m.body &&
                  !hasModifier(m, SK.AbstractKeyword) &&
                  hasModifier(m, SK.StaticKeyword) === isStaticM &&
                  (staticMemberKeyName(m) === undefined ||
                    (implKey !== undefined && staticMemberKeyName(m) === implKey)),
              );
            }
            if (!fnSym) {
              fnSym =
                checker.getSymbolAtLocation(implNode) ??
                (implNode.name && implNode.name.kind !== SK.ComputedPropertyName
                  ? checker.getSymbolAtLocation(implNode.name)
                  : undefined);
            }
            if (!fnSym && !implNode.name && hasModifier(implNode, SK.DefaultKeyword)) {
              const sfNode = implNode.getSourceFile?.() ?? work.sf;
              const sfSym = sfNode ? checker.getSymbolAtLocation(sfNode) : undefined;
              if (sfSym) {
                fnSym = ((checker.getExportsOfModule(sfSym) ?? []) as AnyNode[]).find(
                  (s) => String(s.name) === 'default',
                );
              }
            }
            pubType =
              (fnSym ? checker.getTypeOfSymbol(fnSym) : undefined) ??
              checker.getTypeAtLocation(implNode);
          }
          if (!pubType) {
            if (hasComputedBodylessSibling)
              applyStdlibUncalledHazard('stdlib-global-obj', implNode);
            continue;
          }
          const pubSigs = (checker.getSignaturesOfType(pubType, sigKind) ?? []) as AnyNode[];
          if (pubSigs.length === 0 && (resolvedOwnerPropSym || hasComputedBodylessSibling)) {
            applyStdlibUncalledHazard('stdlib-global-obj', implNode);
            continue;
          }
          for (const dSig of pubSigs) {
            const dDecl = dSig?.declaration
              ? typeof dSig.declaration.resolve === 'function'
                ? dSig.declaration.resolve()
                : dSig.declaration
              : undefined;
            if (dSig === sSig || dDecl === implNode) continue;
            const foundSk = checkSigPairAt(dSig, sSig, implNode);
            if (foundSk) {
              applyStdlibUncalledHazard(foundSk, implNode);
              break;
            }
          }
        } catch {
          // Ignore optional overload signature inspection failure.
        }
      }
    }
    const pickLocalSiteNode = (cand: AnyNode | undefined, fallback: AnyNode): AnyNode =>
      cand && (!cand.getSourceFile || cand.getSourceFile() === work.sf) ? cand : fallback;
    const checkCtorReturnsVsTargets = (
      clsNode: AnyNode | undefined,
      targetInsts: AnyNode[],
      rawSiteFallback: AnyNode,
      visitedCtorCls = new Set<AnyNode>(),
    ): void => {
      if (
        !clsNode ||
        globalHazardAlreadyFired() ||
        visitedCtorCls.has(clsNode) ||
        visitedCtorCls.size >= 64
      ) {
        return;
      }
      visitedCtorCls.add(clsNode);
      const ctorRetInfo = getClassCtorReturnExprs(clsNode);
      if (ctorRetInfo.overflow) {
        applyStdlibUncalledHazard('stdlib-global-obj', pickLocalSiteNode(rawSiteFallback, work.sf));
        return;
      }
      const retExprs = ctorRetInfo.exprs;
      if (retExprs.length === 0) return;
      for (const retExpr of retExprs) {
        if (globalHazardAlreadyFired()) break;
        const siteNode = pickLocalSiteNode(retExpr, pickLocalSiteNode(rawSiteFallback, work.sf));
        let retT: AnyNode | undefined;
        try {
          retT = checker.getTypeAtLocation(retExpr);
        } catch {
          retT = undefined;
        }
        if (!retT) continue;
        const uRet = unwrapNoCast(retExpr);
        if (uRet?.kind === SK.ThisKeyword) continue;
        if (
          (retT.flags &
            (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Void | TypeFlags.Undefined)) !==
          0
        ) {
          continue;
        }
        if ((retT.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || retT.isErrorType?.()) {
          applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
          return;
        }
        const lateConts = collectExprLateContainers(retExpr, checker);
        const selfLate = evalLateBoundMembersVsTarget(retT, retT, checker, {
          includeSrcAncestors: true,
          includeDstAncestors: true,
          srcExplicitContainers: lateConts.length > 0 ? lateConts : undefined,
          dstExplicitContainers: lateConts.length > 0 ? lateConts : undefined,
        });
        if (recordOrFireLateRes(selfLate, siteNode)) return;
        if (recordOrFireLateRes(checkIndexVsResolvedProps(retT, retT, checker, {}), siteNode))
          return;
        for (const tgtInst of targetInsts) {
          if (
            !tgtInst ||
            (tgtInst.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
            tgtInst.isErrorType?.()
          ) {
            continue;
          }
          if (
            typeHasCallOrConstruct(tgtInst, checker) &&
            (checker.getSignaturesOfType(tgtInst, SignatureKind.Call) ?? []).length >
              (checker.getSignaturesOfType(retT, SignatureKind.Call) ?? []).length
          ) {
            applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
            return;
          }
          const lateVsTgt = evalLateBoundMembersVsTarget(retT, tgtInst, checker, {
            isStaticDst: false,
            includeSrcAncestors: true,
            includeDstAncestors: true,
            srcExplicitContainers: lateConts.length > 0 ? lateConts : undefined,
          });
          if (recordOrFireLateRes(lateVsTgt, siteNode)) return;
          if (recordOrFireLateRes(checkIndexVsResolvedProps(retT, tgtInst, checker, {}), siteNode))
            return;
          if (recordOrFireLateRes(checkIndexVsResolvedProps(tgtInst, retT, checker, {}), siteNode))
            return;
          const erasedSk =
            checkErasedFlowAt(retT, tgtInst, siteNode) ??
            checkHiddenPropReexposure(retExpr, retT, tgtInst, siteNode);
          if (erasedSk) {
            applyStdlibUncalledHazard(erasedSk, siteNode);
            return;
          }
        }
        if (!isClosedFreshCtorReturnExpr(retExpr, checker)) {
          const retEff = effective(retT, checker);
          if (!retEff || (retEff.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
            applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
            return;
          }
          const closedRetRes = resolveAssignableRepoInstancesAndLiterals(
            retT,
            targetInsts,
            checker,
          );
          if (closedRetRes.overflow) {
            applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
            return;
          }
          for (const { instType: candT, containerNode: candContainer } of closedRetRes.cands) {
            if (
              candContainer.kind === SK.ClassDeclaration ||
              candContainer.kind === SK.ClassExpression
            ) {
              const subCr = getClassCtorReturnExprs(candContainer);
              if (subCr.overflow || subCr.exprs.length > 0) {
                checkCtorReturnsVsTargets(candContainer, targetInsts, siteNode, visitedCtorCls);
                if (globalHazardAlreadyFired()) return;
              }
            }
            const candLitNode =
              candContainer.kind === SK.ObjectLiteralExpression ? candContainer : null;
            const candSelfLate = evalLateBoundMembersVsTarget(candT, retT, checker, {
              includeSrcAncestors: true,
              includeDstAncestors: true,
              srcExplicitContainers: [candContainer],
            });
            if (recordOrFireLateRes(candSelfLate, siteNode)) return;
            if (candT !== retT && candT.id !== retT.id) {
              if (
                recordOrFireLateRes(checkIndexVsResolvedProps(candT, retT, checker, {}), siteNode)
              )
                return;
              if (
                recordOrFireLateRes(checkIndexVsResolvedProps(retT, candT, checker, {}), siteNode)
              )
                return;
              const retFlowSk =
                checkErasedFlowAt(candT, retT, siteNode) ??
                checkHiddenPropReexposure(candLitNode, candT, retT, siteNode);
              if (retFlowSk) {
                applyStdlibUncalledHazard(retFlowSk, siteNode);
                return;
              }
            }
            for (const tgtInst of targetInsts) {
              if (
                !tgtInst ||
                (tgtInst.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
                tgtInst.isErrorType?.()
              ) {
                continue;
              }
              const candLateVsTgt = evalLateBoundMembersVsTarget(candT, tgtInst, checker, {
                isStaticDst: false,
                includeSrcAncestors: true,
                includeDstAncestors: true,
                srcExplicitContainers: [candContainer],
              });
              if (recordOrFireLateRes(candLateVsTgt, siteNode)) return;
              if (
                recordOrFireLateRes(
                  checkIndexVsResolvedProps(candT, tgtInst, checker, {}),
                  siteNode,
                )
              )
                return;
              if (
                recordOrFireLateRes(
                  checkIndexVsResolvedProps(tgtInst, candT, checker, {}),
                  siteNode,
                )
              )
                return;
              const candErasedSk =
                checkErasedFlowAt(candT, tgtInst, siteNode) ??
                checkHiddenPropReexposure(candLitNode, candT, tgtInst, siteNode);
              if (candErasedSk) {
                applyStdlibUncalledHazard(candErasedSk, siteNode);
                return;
              }
            }
          }
        }
      }
    };
    if (work.heritageCheckPairs.length > 0 && !globalHazardAlreadyFired()) {
      for (const { subNode, baseExpr } of work.heritageCheckPairs) {
        if (globalHazardAlreadyFired()) break;
        const siteNode = subNode.name ?? subNode;
        try {
          const isExtends =
            baseExpr.parent?.kind === SK.HeritageClause &&
            baseExpr.parent.token === SK.ExtendsKeyword;
          const isUnresExtBase = Boolean(
            baseExpr.expression && hasUnresolvedExternalImportRoot(baseExpr.expression),
          );
          const { ctorType: subCtorT, instTypes: subInstCands } =
            resolveClassInstanceAndCtorTypes(subNode);
          const baseCtorT =
            isExtends && baseExpr.expression
              ? checker.getTypeAtLocation(baseExpr.expression)
              : undefined;
          if (
            isExtends &&
            (!baseCtorT ||
              (baseCtorT.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
              baseCtorT.isErrorType?.())
          ) {
            if (!isUnresExtBase) applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
            continue;
          }
          const ancClsNodes: AnyNode[] = [];
          const baseInstClsMap = new Map<AnyNode, AnyNode[]>();
          const baseCtorClsMap = new Map<AnyNode, AnyNode[]>();
          const pushAncClsNode = (clsN: AnyNode | undefined): AnyNode | undefined => {
            const dn = clsN && typeof clsN.resolve === 'function' ? clsN.resolve() : clsN;
            if (!dn || (dn.kind !== SK.ClassDeclaration && dn.kind !== SK.ClassExpression))
              return undefined;
            if (!ancClsNodes.includes(dn)) ancClsNodes.push(dn);
            return dn;
          };
          const mapClsToType = (
            m: Map<AnyNode, AnyNode[]>,
            t: AnyNode | undefined,
            clsN: AnyNode | undefined,
          ): void => {
            if (!t || !clsN) return;
            const arr = m.get(t);
            if (arr) {
              if (!arr.includes(clsN)) arr.push(clsN);
            } else {
              m.set(t, [clsN]);
            }
          };
          const baseInstTypes: AnyNode[] = [];
          const addBaseInst = (t: AnyNode | undefined): void => {
            if (t && !baseInstTypes.some((x) => x === t || x.id === t.id)) baseInstTypes.push(t);
          };
          const nodeBaseT = checker.getTypeFromTypeNode?.(baseExpr);
          if (
            nodeBaseT &&
            (nodeBaseT.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
            !nodeBaseT.isErrorType?.()
          ) {
            addBaseInst(nodeBaseT);
          } else if (!isExtends && baseExpr.expression && checker.getDeclaredTypeOfSymbol) {
            const bTarget = calleeName(baseExpr.expression) ?? unwrap(baseExpr.expression);
            const bSym = resolveUnaliasedSym(
              bTarget ? checker.getSymbolAtLocation(bTarget) : undefined,
            );
            const dBaseT = bSym ? checker.getDeclaredTypeOfSymbol(bSym) : undefined;
            if (
              dBaseT &&
              (dBaseT.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
              !dBaseT.isErrorType?.()
            ) {
              addBaseInst(dBaseT);
            }
          }
          const baseCtorParts: AnyNode[] = [];
          if (isExtends) {
            const seenInstIds = new Set<number>();
            const instQueue: AnyNode[] = [];
            let ctorAncOverflow = false;
            const enqueueInstAnc = (bt: AnyNode | undefined): void => {
              if (!bt) return;
              addBaseInst(bt);
              const id = typeof bt.id === 'number' ? bt.id : -1;
              if (id >= 0) {
                if (seenInstIds.has(id)) return;
                if (seenInstIds.size >= 1024) {
                  ctorAncOverflow = true;
                  return;
                }
                seenInstIds.add(id);
              }
              instQueue.push(bt);
            };
            for (const sInst of subInstCands) {
              if (sInst.isClassOrInterface?.() && checker.getBaseTypes) {
                for (const bt of (checker.getBaseTypes(sInst) ?? []) as AnyNode[]) {
                  enqueueInstAnc(bt);
                }
              }
            }
            const immBaseCtorArms: AnyNode[] = [];
            if ((baseCtorT.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
              immBaseCtorArms.push(baseCtorT);
              for (const p of typesOf(baseCtorT)) {
                if (p && !immBaseCtorArms.some((x) => x === p || x.id === p.id))
                  immBaseCtorArms.push(p);
              }
            } else {
              immBaseCtorArms.push(baseCtorT);
            }
            for (const bArm of immBaseCtorArms) {
              if (!bArm) continue;
              if (
                (bArm.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
                bArm.isErrorType?.()
              ) {
                if (!isUnresExtBase) applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                break;
              }
              if (baseInstTypes.length === 0 || immBaseCtorArms.length > 1) {
                for (const cs of (checker.getSignaturesOfType(bArm, SignatureKind.Construct) ??
                  []) as AnyNode[]) {
                  const csDecl = cs.declaration;
                  if (
                    csDecl &&
                    isBuiltinLibOnly([csDecl]) &&
                    (baseExpr.typeArguments?.length ?? 0) > 0 &&
                    baseInstTypes.length > 0
                  ) {
                    continue;
                  }
                  enqueueInstAnc(checker.getReturnTypeOfSignature(cs));
                }
              }
            }
            if (globalHazardAlreadyFired()) break;
            const visitedCtorIds = new Set<number>();
            const visitedCtorObjs = new Set<AnyNode>();
            const ctorQueue: AnyNode[] = [];
            const enqueueBaseCtor = (cand: AnyNode | undefined): void => {
              if (!cand || ctorAncOverflow) return;
              if ((cand.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
                if (!baseCtorParts.some((x) => x === cand || x.id === cand.id))
                  baseCtorParts.push(cand);
                for (const part of typesOf(cand)) enqueueBaseCtor(part);
                return;
              }
              const cid = typeof cand.id === 'number' ? cand.id : -1;
              if (cid >= 0) {
                if (visitedCtorIds.has(cid)) return;
                if (visitedCtorIds.size >= 1024) {
                  ctorAncOverflow = true;
                  return;
                }
                visitedCtorIds.add(cid);
              } else {
                if (visitedCtorObjs.has(cand)) return;
                if (visitedCtorObjs.size >= 1024) {
                  ctorAncOverflow = true;
                  return;
                }
                visitedCtorObjs.add(cand);
              }
              if (!baseCtorParts.some((x) => x === cand || x.id === cand.id)) {
                baseCtorParts.push(cand);
              }
              ctorQueue.push(cand);
            };
            const registerCandBaseCls = (rawCls: AnyNode | undefined): void => {
              const dn = pushAncClsNode(rawCls);
              if (!dn) return;
              const { ctorType: candCtorT, instTypes: candInstTypes } =
                resolveClassInstAndCtorTypes(dn, checker, dn.getSourceFile?.());
              for (const ci of candInstTypes) {
                enqueueInstAnc(ci);
                mapClsToType(baseInstClsMap, ci, dn);
              }
              mapClsToType(baseInstClsMap, nodeBaseT, dn);
              if (candCtorT) {
                enqueueBaseCtor(candCtorT);
                mapClsToType(baseCtorClsMap, candCtorT, dn);
              }
              mapClsToType(baseCtorClsMap, baseCtorT, dn);
            };
            let ancStaticFail = false;
            if (!isUnresExtBase) {
              enqueueBaseCtor(baseCtorT);
              const candBaseRes = resolveCandidateRuntimeBaseClasses(
                baseExpr,
                subNode,
                baseCtorT,
                baseInstTypes[0],
                checker,
              );
              if (candBaseRes.overflow) ancStaticFail = true;
              for (const candCls of candBaseRes.classes) {
                registerCandBaseCls(candCls);
              }
            } else {
              for (const bArm of immBaseCtorArms) {
                if (bArm && !baseCtorParts.some((x) => x === bArm || x.id === bArm.id))
                  baseCtorParts.push(bArm);
              }
            }
            while (ctorQueue.length > 0 && !ancStaticFail && !ctorAncOverflow) {
              const cT = ctorQueue.shift()!;
              if ((cT.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || cT.isErrorType?.()) {
                if (!isUnresExtBase) ancStaticFail = true;
                break;
              }
              const declNodes: AnyNode[] = [];
              const pushDeclNode = (dh: AnyNode | undefined): void => {
                const dn = dh && typeof dh.resolve === 'function' ? dh.resolve() : dh;
                if (dn && !declNodes.includes(dn)) declNodes.push(dn);
              };
              const cSym = resolveUnaliasedSym(cT.getSymbol?.());
              if (cSym) {
                for (const dh of (cSym.declarations ?? []) as AnyNode[]) pushDeclNode(dh);
              }
              const cInsts: AnyNode[] = [];
              if (cSym && checker.getDeclaredTypeOfSymbol) {
                const dt = checker.getDeclaredTypeOfSymbol(cSym);
                if (dt && !dt.isErrorType?.()) cInsts.push(dt);
              }
              for (const cs of (checker.getSignaturesOfType(cT, SignatureKind.Construct) ??
                []) as AnyNode[]) {
                const cdh = cs?.declaration;
                const cdn = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
                if (cdn) {
                  if (cdn.kind === SK.ClassDeclaration || cdn.kind === SK.ClassExpression)
                    pushDeclNode(cdn);
                  else if (
                    cdn.parent?.kind === SK.ClassDeclaration ||
                    cdn.parent?.kind === SK.ClassExpression
                  ) {
                    pushDeclNode(cdn.parent);
                  }
                }
                const cr = checker.getReturnTypeOfSignature(cs);
                if (cr && !cr.isErrorType?.() && !cInsts.some((x) => x === cr || x.id === cr.id)) {
                  cInsts.push(cr);
                }
              }
              let localUnresExtAnc = false;
              for (const dn of declNodes) {
                if (dn.kind !== SK.ClassDeclaration && dn.kind !== SK.ClassExpression) continue;
                pushAncClsNode(dn);
                mapClsToType(baseCtorClsMap, cT, dn);
                for (const ci of cInsts) mapClsToType(baseInstClsMap, ci, dn);
                for (const hc of (dn.heritageClauses ?? []) as AnyNode[]) {
                  if (hc.token !== SK.ExtendsKeyword) continue;
                  for (const ht of (hc.types ?? []) as AnyNode[]) {
                    if (!ht.expression) continue;
                    if (hasUnresolvedExternalImportRoot(ht.expression)) {
                      localUnresExtAnc = true;
                      continue;
                    }
                    const ancCtor = checker.getTypeAtLocation(ht.expression);
                    if (
                      !ancCtor ||
                      (ancCtor.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
                      ancCtor.isErrorType?.()
                    ) {
                      ancStaticFail = true;
                      break;
                    }
                    enqueueBaseCtor(ancCtor);
                    const ancInstNodeT = checker.getTypeFromTypeNode?.(ht);
                    if (
                      ancInstNodeT &&
                      (ancInstNodeT.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
                      !ancInstNodeT.isErrorType?.()
                    ) {
                      enqueueInstAnc(ancInstNodeT);
                    }
                    const candAncRes = resolveCandidateRuntimeBaseClasses(
                      ht,
                      dn,
                      ancCtor,
                      ancInstNodeT,
                      checker,
                    );
                    if (candAncRes.overflow) ancStaticFail = true;
                    for (const candCls of candAncRes.classes) {
                      registerCandBaseCls(candCls);
                    }
                  }
                  if (ancStaticFail) break;
                }
                if (ancStaticFail) break;
              }
              if (ancStaticFail) break;
              if (!localUnresExtAnc && checker.getBaseTypes) {
                for (const ci of cInsts) {
                  if (!ci.isClassOrInterface?.()) continue;
                  for (const bt of (checker.getBaseTypes(ci) ?? []) as AnyNode[]) {
                    if (!bt) continue;
                    const btSym = resolveUnaliasedSym(bt.getSymbol?.());
                    if (btSym && isUnresolvedExternalImportSym(btSym)) {
                      localUnresExtAnc = true;
                      continue;
                    }
                    enqueueInstAnc(bt);
                    if (
                      btSym &&
                      ((btSym.flags ?? 0) & (SymbolFlags.Class | SymbolFlags.Value)) !== 0
                    ) {
                      const ancCtor = checker.getTypeOfSymbol(btSym);
                      if (
                        ancCtor &&
                        ancCtor !== cT &&
                        ancCtor.id !== cT.id &&
                        (ancCtor.flags & TypeFlags.Object) !== 0
                      ) {
                        enqueueBaseCtor(ancCtor);
                      }
                    }
                  }
                }
              }
            }
            if (!ancStaticFail && !ctorAncOverflow && checker.getBaseTypes) {
              while (instQueue.length > 0) {
                if (seenInstIds.size >= 1024) {
                  ctorAncOverflow = true;
                  break;
                }
                const curInst = instQueue.shift()!;
                if (!curInst.isClassOrInterface?.()) continue;
                for (const bt of (checker.getBaseTypes(curInst) ?? []) as AnyNode[]) {
                  const btSym = resolveUnaliasedSym(bt?.getSymbol?.());
                  if (btSym && isUnresolvedExternalImportSym(btSym)) continue;
                  if (
                    bt &&
                    (bt.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
                    !bt.isErrorType?.()
                  ) {
                    enqueueInstAnc(bt);
                  }
                }
              }
            }
            if (ancStaticFail || ctorAncOverflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
              continue;
            }
            if (
              !isUnresExtBase &&
              (baseInstTypes.length === 0 ||
                baseInstTypes.some(
                  (bt) =>
                    (bt.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 || bt.isErrorType?.(),
                ))
            ) {
              applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
              continue;
            }
          }
          for (const sInst of subInstCands) {
            if (globalHazardAlreadyFired()) break;
            for (const bInst of baseInstTypes) {
              if (
                (bInst.flags & (TypeFlags.Any | TypeFlags.Unknown)) !== 0 ||
                bInst.isErrorType?.()
              )
                continue;
              const dstClsList = baseInstClsMap.get(bInst);
              const lateInstRes = evalLateBoundMembersVsTarget(sInst, bInst, checker, {
                isStaticSrc: false,
                isStaticDst: false,
                includeSrcAncestors: true,
                includeDstAncestors: true,
                srcExplicitContainers: [subNode],
                dstExplicitContainers: dstClsList && dstClsList.length > 0 ? dstClsList : undefined,
              });
              if (recordOrFireLateRes(lateInstRes, siteNode)) break;
              const foundSk =
                checkErasedFlowAt(sInst, bInst, siteNode) ??
                checkHiddenPropReexposure(
                  null,
                  sInst,
                  bInst,
                  siteNode,
                  undefined,
                  undefined,
                  undefined,
                  true,
                );
              if (foundSk) {
                applyStdlibUncalledHazard(foundSk, siteNode);
                break;
              }
              const idxResFwd = checkIndexVsResolvedProps(sInst, bInst, checker, {});
              if (recordOrFireLateRes(idxResFwd, siteNode)) break;
              const idxResRev = checkIndexVsResolvedProps(bInst, sInst, checker, {});
              if (recordOrFireLateRes(idxResRev, siteNode)) break;
            }
          }
          if (!globalHazardAlreadyFired() && isExtends && subCtorT && baseCtorT) {
            for (const bCtor of baseCtorParts) {
              if (globalHazardAlreadyFired()) break;
              const dstCtorClsList = baseCtorClsMap.get(bCtor);
              const lateStaticRes = evalLateBoundMembersVsTarget(subCtorT, bCtor, checker, {
                isStaticSrc: true,
                isStaticDst: true,
                includeSrcAncestors: true,
                includeDstAncestors: true,
                srcExplicitContainers: [subNode],
                dstExplicitContainers:
                  dstCtorClsList && dstCtorClsList.length > 0 ? dstCtorClsList : undefined,
              });
              if (recordOrFireLateRes(lateStaticRes, siteNode)) break;
              const sIdxResFwd = checkIndexVsResolvedProps(subCtorT, bCtor, checker, {});
              if (recordOrFireLateRes(sIdxResFwd, siteNode)) break;
              const sIdxResRev = checkIndexVsResolvedProps(bCtor, subCtorT, checker, {});
              if (recordOrFireLateRes(sIdxResRev, siteNode)) break;
            }
            const checkStaticFlowPair = (srcT: AnyNode, dstT: AnyNode): boolean => {
              const sk =
                checkErasedFlowAt(srcT, dstT, siteNode) ??
                checkHiddenPropReexposure(null, srcT, dstT, siteNode);
              if (sk) {
                applyStdlibUncalledHazard(sk, siteNode);
                return true;
              }
              return false;
            };
            const checkStaticWriteFlow = (dstWriteT: AnyNode, sWt: AnyNode): boolean => {
              if ((dstWriteT.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
                const sCand = computeDstReexposureCand(sWt);
                if (sCand.hasDirectForged) {
                  applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                  return true;
                }
                if (sCand.hasAnyReexpose && !exState.projectReexposedWidthCapSite) {
                  exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
                }
                return false;
              }
              if ((dstWriteT.flags & TypeFlags.Any) !== 0) {
                const forged = findForgedTargetCapability(sWt, [], false, checker);
                if (forged) {
                  applyStdlibUncalledHazard(forged, siteNode);
                  return true;
                }
                return false;
              }
              return checkStaticFlowPair(dstWriteT, sWt);
            };
            const checkWriteToSubSlot = (
              dstWriteT: AnyNode,
              sPropT: AnyNode | undefined,
              sp: AnyNode,
            ): boolean => {
              const sHasSet = ((sp.flags ?? 0) & SymbolFlags.SetAccessor) !== 0;
              const sWriteEntries = sHasSet
                ? getSetAccessorWriteEntries(subCtorT, sp, checker)
                : [];
              const sWriteList =
                sWriteEntries.length > 0
                  ? sWriteEntries
                  : sPropT
                    ? [{ writeType: sPropT, tpMap: null }]
                    : [];
              for (const sWe of sWriteList) {
                if (checkStaticWriteFlow(dstWriteT, sWe.writeType)) return true;
              }
              return false;
            };
            for (const bCtor of baseCtorParts) {
              if (globalHazardAlreadyFired()) break;
              for (const bp of (checker.getPropertiesOfType(bCtor) ?? []) as AnyNode[]) {
                if (globalHazardAlreadyFired()) break;
                const pn = String(bp.name);
                if (pn === 'prototype') continue;
                const sp = getPropSymbolOfType(subCtorT, pn, checker);
                if (!sp) continue;
                const bBuiltin = isBuiltinLibOnly((bp.declarations ?? []) as AnyNode[]);
                const sRepoDeclared = ((sp.declarations ?? []) as AnyNode[]).some((h) =>
                  String(h.path ?? '').startsWith(`${VROOT}/`),
                );
                if (bBuiltin && !sRepoDeclared) continue;
                const sPropT = checker.getTypeOfSymbol(sp);
                const bPropT = checker.getTypeOfSymbol(bp);
                if (!sPropT || !bPropT) continue;
                const bFlags = (bp.flags ?? 0) as number;
                const sFlags = (sp.flags ?? 0) as number;
                const bHasSet = (bFlags & SymbolFlags.SetAccessor) !== 0;
                const bHasGet = (bFlags & SymbolFlags.GetAccessor) !== 0;
                const sHasSet = (sFlags & SymbolFlags.SetAccessor) !== 0;
                const sHasGet = (sFlags & SymbolFlags.GetAccessor) !== 0;
                const bWriteOnly = bHasSet && !bHasGet;
                const sWriteOnly = sHasSet && !sHasGet;
                if (!bWriteOnly && !sWriteOnly) {
                  if (checkStaticFlowPair(sPropT, bPropT)) break;
                }
                const bWritable = (bFlags & SymbolFlags.Method) === 0 && !propSymIsReadonlyFast(bp);
                const sWritable =
                  (sFlags & SymbolFlags.Method) === 0 && (sHasSet || !propSymIsReadonlyFast(sp));
                if (bWritable && sWritable) {
                  const bWriteEntries = bHasSet
                    ? getSetAccessorWriteEntries(bCtor, bp, checker)
                    : [];
                  const bWriteList =
                    bWriteEntries.length > 0 ? bWriteEntries : [{ writeType: bPropT, tpMap: null }];
                  let hitStaticWrite = false;
                  for (const bWe of bWriteList) {
                    if (checkWriteToSubSlot(bWe.writeType, sPropT, sp)) {
                      hitStaticWrite = true;
                      break;
                    }
                  }
                  if (hitStaticWrite) break;
                }
              }
              if (globalHazardAlreadyFired()) break;
              const bIdxInfos = (checker.getIndexInfosOfType?.(bCtor) ?? []) as AnyNode[];
              if (bIdxInfos.length > 0) {
                const sIdxInfos = (checker.getIndexInfosOfType?.(subCtorT) ?? []) as AnyNode[];
                const subStaticProps = (checker.getPropertiesOfType(subCtorT) ?? []) as AnyNode[];
                for (const bIdx of bIdxInfos) {
                  if (globalHazardAlreadyFired()) break;
                  const biv = bIdx?.valueType ?? bIdx?.type;
                  if (!biv) continue;
                  const idxMatchesKey = (pName: string): boolean =>
                    indexKeyMatchesPropName(bIdx, pName);
                  for (const sIdx of sIdxInfos) {
                    const siv = sIdx?.valueType ?? sIdx?.type;
                    if (!siv) continue;
                    if (checkStaticFlowPair(siv, biv)) break;
                    if (!bIdx.isReadonly && checkStaticWriteFlow(biv, siv)) break;
                  }
                  if (globalHazardAlreadyFired()) break;
                  for (const sp of subStaticProps) {
                    const pn = String(sp.name);
                    if (pn === 'prototype' || !idxMatchesKey(pn)) continue;
                    if (isBuiltinLibOnly((sp.declarations ?? []) as AnyNode[])) continue;
                    const sFlags = (sp.flags ?? 0) as number;
                    const sHasSet = (sFlags & SymbolFlags.SetAccessor) !== 0;
                    const sHasGet = (sFlags & SymbolFlags.GetAccessor) !== 0;
                    const sWriteOnly = sHasSet && !sHasGet;
                    const sPropT = checker.getTypeOfSymbol(sp);
                    if (!sWriteOnly && sPropT && checkStaticFlowPair(sPropT, biv)) break;
                    if (
                      !bIdx.isReadonly &&
                      (sFlags & SymbolFlags.Method) === 0 &&
                      (sHasSet || !propSymIsReadonlyFast(sp))
                    ) {
                      if (checkWriteToSubSlot(biv, sPropT, sp)) break;
                    }
                  }
                }
              }
            }
          }
          if (!globalHazardAlreadyFired() && isExtends) {
            checkCtorReturnsVsTargets(subNode, subInstCands, siteNode);
            for (const ancCls of ancClsNodes) {
              if (globalHazardAlreadyFired()) break;
              checkCtorReturnsVsTargets(ancCls, subInstCands, siteNode);
            }
          }
        } catch {
          // Ignore optional heritage variance check failure.
        }
      }
    }
    const isTypeOnlyDeclNode = (dn: AnyNode | undefined): boolean => {
      if (!dn || typeof dn !== 'object') return false;
      const dk = dn.kind as number;
      if (
        dk === SK.MethodSignature ||
        dk === SK.PropertySignature ||
        dk === SK.CallSignature ||
        dk === SK.ConstructSignature ||
        dk === SK.IndexSignature ||
        dk === SK.TypeAliasDeclaration ||
        dk === SK.InterfaceDeclaration ||
        dk === SK.TypeLiteral
      ) {
        return true;
      }
      if (
        (dk === SK.MethodDeclaration || dk === SK.FunctionDeclaration || dk === SK.Constructor) &&
        !dn.body
      ) {
        return true;
      }
      if (hasModifier(dn, SK.DeclareKeyword) || hasModifier(dn, SK.AbstractKeyword)) {
        return true;
      }
      let cur: AnyNode | undefined = dn;
      for (let d = 0; cur && d < 24; d++) {
        const ck = cur.kind as number;
        if (((cur.flags ?? 0) & NodeFlags.Ambient) !== 0) return true;
        if (ck === SK.InterfaceDeclaration || ck === SK.TypeLiteral) return true;
        if (hasModifier(cur, SK.DeclareKeyword)) return true;
        if (ck === SK.ModuleDeclaration && cur.name?.kind === SK.StringLiteral) return true;
        if (ck === SK.SourceFile) {
          if (DECLARATION_FILE.test(String(cur.path ?? ''))) return true;
          break;
        }
        cur = cur.parent;
      }
      return false;
    };
    const isTypeOnlyDeclHandle = (dh: AnyNode | undefined): boolean => {
      if (!dh || typeof dh !== 'object') return false;
      const hk = dh.kind as number;
      if (
        hk === SK.MethodSignature ||
        hk === SK.PropertySignature ||
        hk === SK.CallSignature ||
        hk === SK.ConstructSignature ||
        hk === SK.IndexSignature ||
        hk === SK.TypeAliasDeclaration ||
        hk === SK.InterfaceDeclaration ||
        hk === SK.TypeLiteral
      ) {
        return true;
      }
      if (DECLARATION_FILE.test(String(dh.path ?? ''))) return true;
      const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
      return isTypeOnlyDeclNode(dn);
    };
    const collectInheritedClassRuntimeMembers = (
      seedClsNodes: AnyNode[],
      propName: string,
      isStatic: boolean,
      initialTpMap: TpSubstMap | null,
    ): {
      implSigs: { sig: AnyNode; decl: AnyNode; tpMap: TpSubstMap | null }[];
      runtimePropTypes: { type: AnyNode; tpMap: TpSubstMap | null }[];
      overflow: boolean;
    } => {
      const outImpls: { sig: AnyNode; decl: AnyNode; tpMap: TpSubstMap | null }[] = [];
      const outPropTypes: { type: AnyNode; tpMap: TpSubstMap | null }[] = [];
      let overflow = false;
      const visitedCls = new Set<string>();
      const queue: { cls: AnyNode; tpMap: TpSubstMap | null; refType?: AnyNode }[] = [];
      const visitedAncTypes = new Set<string>();
      const ancTypeQueue: { type: AnyNode; tpMap: TpSubstMap | null }[] = [];
      const pushAncType = (rawT: AnyNode | undefined, ancTp: TpSubstMap | null): void => {
        if (!rawT || overflow) return;
        const eff = effectiveWithTp(rawT, checker, ancTp);
        if (!eff || eff.isErrorType?.()) return;
        const arms: AnyNode[] = [];
        stripNullishArms(eff, checker, arms, 0, ancTp);
        for (const arm of arms) {
          if (
            (arm.flags &
              (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
                TypeFlags.Any |
                TypeFlags.Unknown |
                TypeFlags.NonPrimitive)) !==
            0
          ) {
            continue;
          }
          if ((arm.flags & TypeFlags.Intersection) !== 0) {
            for (const part of typesOf(arm)) pushAncType(part, ancTp);
            continue;
          }
          if ((arm.flags & TypeFlags.Object) === 0) continue;
          const tid = typeof arm.id === 'number' ? arm.id : -1;
          const k = `${tid}:${ancTp ? ancTp.size : 0}`;
          if (tid >= 0) {
            if (visitedAncTypes.has(k)) continue;
            if (visitedAncTypes.size >= 512) {
              overflow = true;
              return;
            }
            visitedAncTypes.add(k);
          }
          ancTypeQueue.push({ type: arm, tpMap: ancTp });
        }
      };
      const pushCls = (
        rawCls: AnyNode | undefined,
        tpMap: TpSubstMap | null,
        refType?: AnyNode,
      ): void => {
        if (overflow) return;
        const dn = rawCls && typeof rawCls.resolve === 'function' ? rawCls.resolve() : rawCls;
        if (!dn || (dn.kind !== SK.ClassDeclaration && dn.kind !== SK.ClassExpression)) return;
        const sfP = String(dn.getSourceFile?.()?.path ?? '');
        const key = `${sfP}:${String(dn.index ?? '')}:${isStatic ? 1 : 0}`;
        if (visitedCls.has(key)) return;
        if (visitedCls.size >= 256) {
          overflow = true;
          return;
        }
        visitedCls.add(key);
        queue.push({ cls: dn, tpMap, refType });
      };
      const enqueueClassesFromType = (t: AnyNode | undefined, tpMap: TpSubstMap | null): void => {
        if (!t || (t.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0) return;
        if ((t.flags & TypeFlags.Intersection) !== 0) {
          for (const part of typesOf(t)) enqueueClassesFromType(part, tpMap);
          return;
        }
        const tSym = resolveUnaliasedSym(t.getSymbol?.());
        if (tSym && !isBuiltinLibOnly((tSym.declarations ?? []) as AnyNode[])) {
          for (const dh of (tSym.declarations ?? []) as AnyNode[]) {
            pushCls(dh, tpMap, t);
          }
        }
        if (!isStatic && t.isTypeReference?.()) {
          const tgt = t.getTarget?.();
          const tgtSym = tgt ? resolveUnaliasedSym(tgt.getSymbol?.()) : undefined;
          for (const dh of (tgtSym?.declarations ?? []) as AnyNode[]) {
            pushCls(dh, tpMap, tgt);
          }
        }
        if (isStatic) {
          try {
            for (const cs of (checker.getSignaturesOfType(t, SignatureKind.Construct) ??
              []) as AnyNode[]) {
              const cdh = cs?.declaration;
              const cd = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
              const cNode = cd?.kind === SK.Constructor ? cd.parent : cd;
              pushCls(cNode, tpMap, t);
            }
          } catch {
            // Ignore optional construct inheritance lookup failure.
          }
        }
      };
      const pushImplRec = (
        sig: AnyNode | undefined,
        decl: AnyNode,
        sigTp: TpSubstMap | null,
      ): void => {
        if (!sig) return;
        if (
          !outImpls.some(
            (x) => x.sig === sig || (typeof x.sig.id === 'number' && x.sig.id === sig.id),
          )
        ) {
          outImpls.push({ sig, decl, tpMap: sigTp });
        }
      };
      const pushPropTypeRec = (
        rawT: AnyNode | undefined,
        sigTp: TpSubstMap | null,
      ): AnyNode | undefined => {
        if (!rawT) return undefined;
        const resolvedT = resolveTp(rawT, sigTp) ?? rawT;
        if (!resolvedT) return undefined;
        if (
          !outPropTypes.some(
            (x) => (x.type === resolvedT || x.type.id === resolvedT.id) && x.tpMap === sigTp,
          )
        ) {
          outPropTypes.push({ type: resolvedT, tpMap: sigTp });
        }
        return resolvedT;
      };
      const extractCallSigsFromType = (
        rawT: AnyNode | undefined,
        declForId: AnyNode,
        sigTp: TpSubstMap | null,
        acceptAllDeclaredSigs = false,
      ): void => {
        const resolvedT = pushPropTypeRec(rawT, sigTp);
        if (!resolvedT) return;
        const visitT = (cur: AnyNode | undefined, d = 0): void => {
          if (!cur || d > 4) return;
          const eff = effectiveWithTp(cur, checker, sigTp);
          if (!eff) return;
          if ((eff.flags & TypeFlags.Union) !== 0) {
            for (const part of typesOf(eff)) visitT(part, d + 1);
            return;
          }
          if ((eff.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0) return;
          const effSymDecls = (eff.getSymbol?.()?.declarations ?? []) as AnyNode[];
          const effIsBuiltin = isBuiltinLibOnly(effSymDecls);
          const callSigs = (checker.getSignaturesOfType(eff, SignatureKind.Call) ??
            []) as AnyNode[];
          const acceptSingleDeclaredSig = callSigs.length === 1 && !effIsBuiltin;
          for (const cs of callSigs) {
            const cDeclH = cs?.declaration;
            const cDecl = cDeclH
              ? typeof cDeclH.resolve === 'function'
                ? cDeclH.resolve()
                : cDeclH
              : undefined;
            const declBuiltin = Boolean(cDecl && isBuiltinLibOnly([cDecl]));
            if (
              cDecl?.body ||
              acceptSingleDeclaredSig ||
              (acceptAllDeclaredSigs && (!cDecl ? !effIsBuiltin : !declBuiltin))
            ) {
              if (
                cDecl &&
                isTypeOnlyDeclNode(cDecl) &&
                !cDecl.body &&
                !acceptSingleDeclaredSig &&
                !(acceptAllDeclaredSigs && !declBuiltin)
              ) {
                continue;
              }
              pushImplRec(cs, cDecl ?? declForId, sigTp);
            }
          }
        };
        visitT(resolvedT);
      };
      const extractFromExprOrType = (exprNode: AnyNode, sigTp: TpSubstMap | null): void => {
        const u = unwrap(exprNode);
        if (u && (u.kind === SK.ArrowFunction || u.kind === SK.FunctionExpression)) {
          const s = checker.getSignatureFromDeclaration?.(u);
          if (s) pushImplRec(s, u, sigTp);
          try {
            pushPropTypeRec(checker.getTypeAtLocation(u), sigTp);
          } catch {
            // Ignore optional closure type lookup failure.
          }
          return;
        }
        try {
          extractCallSigsFromType(checker.getTypeAtLocation(exprNode), exprNode, sigTp);
        } catch {
          // Ignore optional member initializer type lookup failure.
        }
      };
      for (const seed of seedClsNodes) pushCls(seed, initialTpMap);
      const declBelongsToSeed = (dh: AnyNode | undefined): boolean => {
        if (!dh) return false;
        const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
        if (!dn) return false;
        return seedClsNodes.some(
          (sc) =>
            dn.parent === sc ||
            (dn.kind === SK.Parameter &&
              dn.parent?.kind === SK.Constructor &&
              dn.parent?.parent === sc),
        );
      };
      while (queue.length > 0 || ancTypeQueue.length > 0) {
        if (queue.length > 0) {
          const { cls, tpMap, refType } = queue.shift()!;
          const isSeedCls = seedClsNodes.includes(cls);
          let declOwnerT = refType;
          if (!declOwnerT) {
            const { ctorType, instType } = resolveClassInstanceAndCtorTypes(cls);
            declOwnerT = isStatic ? ctorType : instType;
          }
          let foundExactRuntimeOnCur = false;
          for (const m of (cls.members ?? []) as AnyNode[]) {
            if (!isStatic && m.kind === SK.Constructor && m.body) {
              for (const param of (m.parameters ?? []) as AnyNode[]) {
                const isParamProp =
                  hasModifier(param, SK.PublicKeyword) ||
                  hasModifier(param, SK.ProtectedKeyword) ||
                  hasModifier(param, SK.PrivateKeyword) ||
                  hasModifier(param, SK.ReadonlyKeyword);
                if (
                  !isParamProp ||
                  param.name?.kind !== SK.Identifier ||
                  String(param.name.text) !== propName
                ) {
                  continue;
                }
                foundExactRuntimeOnCur = true;
                if (param.initializer) {
                  extractFromExprOrType(param.initializer, tpMap);
                } else {
                  try {
                    const pt =
                      (param.type ? checker.getTypeFromTypeNode?.(param.type) : undefined) ??
                      checker.getTypeAtLocation(param);
                    extractCallSigsFromType(pt, param, tpMap, !isSeedCls);
                  } catch {
                    // Ignore optional parameter-property type failure.
                  }
                }
              }
              const ctorRetInfo = getClassCtorReturnExprs(cls);
              if (ctorRetInfo.overflow) overflow = true;
              for (const retExpr of ctorRetInfo.exprs) {
                try {
                  const retT = checker.getTypeAtLocation(retExpr);
                  const rp = retT ? getPropSymbolOfType(retT, propName, checker) : undefined;
                  if (rp) {
                    if (isClosedFreshCtorReturnExpr(retExpr, checker))
                      foundExactRuntimeOnCur = true;
                    const rpT = checker.getTypeOfSymbol(rp);
                    if (rpT) extractCallSigsFromType(rpT, retExpr, tpMap, !isSeedCls);
                  }
                  if (
                    retT &&
                    (retT.flags &
                      (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Void | TypeFlags.Undefined)) ===
                      0 &&
                    !isClosedFreshCtorReturnExpr(retExpr, checker)
                  ) {
                    const candRes = resolveAssignableRepoInstancesAndLiterals(retT, [], checker);
                    if (candRes.overflow) overflow = true;
                    for (const cand of candRes.cands) {
                      const cRp = getPropSymbolOfType(cand.instType, propName, checker);
                      if (cRp) {
                        const cRpT = checker.getTypeOfSymbol(cRp);
                        const cTp = mergeTpMaps(tpMap, collectOwnerTpMap(cand.instType, checker));
                        if (cRpT)
                          extractCallSigsFromType(cRpT, cand.containerNode, cTp, !isSeedCls);
                      }
                    }
                  }
                } catch {
                  // Ignore optional constructor-return member inspection failure.
                }
              }
              continue;
            }
            if (hasModifier(m, SK.StaticKeyword) !== isStatic) continue;
            const isAbstractMethodOrDecl =
              !isSeedCls &&
              (hasModifier(m, SK.AbstractKeyword) || (m.kind === SK.MethodDeclaration && !m.body));
            if (isTypeOnlyDeclNode(m) && !isAbstractMethodOrDecl) continue;
            let matchKind: 'exact' | 'dynamic' | 'none' = 'none';
            if (m.name?.kind === SK.ComputedPropertyName) {
              const constKey = constEvalComputedKey(m.name.expression);
              if (constKey === propName) {
                matchKind = 'exact';
              } else if (
                declOwnerT &&
                findOwnerPropSymAnyFile(declOwnerT, m, checker)?.name === propName
              ) {
                matchKind = 'exact';
              } else {
                const dom = analyzeComputedKeyDomain(m.name.expression, checker);
                if (dom.exactKeys.has(propName)) matchKind = 'exact';
                else if (computedKeyDomainMatchesPropName(dom, propName)) matchKind = 'dynamic';
              }
            } else {
              const statKey = staticMemberKeyName(m);
              if (statKey === propName) {
                matchKind = 'exact';
              } else if (
                declOwnerT &&
                findOwnerPropSymAnyFile(declOwnerT, m, checker)?.name === propName
              ) {
                matchKind = 'exact';
              }
            }
            if (matchKind === 'none') continue;
            if (matchKind === 'exact' && !isAbstractMethodOrDecl) foundExactRuntimeOnCur = true;
            try {
              if (m.kind === SK.MethodDeclaration && (m.body || isAbstractMethodOrDecl)) {
                const implSig = checker.getSignatureFromDeclaration?.(m);
                if (implSig) pushImplRec(implSig, m, tpMap);
                pushPropTypeRec(checker.getTypeAtLocation(m), tpMap);
              } else if (m.kind === SK.GetAccessor && m.body) {
                const gSig = checker.getSignatureFromDeclaration?.(m);
                const retT =
                  (gSig ? checker.getReturnTypeOfSignature(gSig) : undefined) ??
                  (m.type ? checker.getTypeFromTypeNode?.(m.type) : undefined) ??
                  checker.getTypeAtLocation(m);
                extractCallSigsFromType(retT, m, tpMap, !isSeedCls);
              } else if (m.kind === SK.PropertyDeclaration) {
                if (m.initializer) {
                  extractFromExprOrType(m.initializer, tpMap);
                } else {
                  const pt =
                    (m.type ? checker.getTypeFromTypeNode?.(m.type) : undefined) ??
                    checker.getTypeAtLocation(m);
                  extractCallSigsFromType(pt, m, tpMap, !isSeedCls);
                }
              }
            } catch {
              // Ignore optional member signature extraction failure.
            }
          }
          if (!foundExactRuntimeOnCur && declOwnerT) {
            try {
              const bp = getPropSymbolOfType(declOwnerT, propName, checker);
              const clsName = cls.name?.kind === SK.Identifier ? String(cls.name.text) : undefined;
              const clsSf = cls.getSourceFile?.();
              for (const dh of (bp?.declarations ?? []) as AnyNode[]) {
                if (isTypeOnlyDeclHandle(dh)) continue;
                const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
                if (!dn || isTypeOnlyDeclNode(dn)) continue;
                let belongsToCurCls = dn.parent === cls;
                if (
                  !belongsToCurCls &&
                  dn.kind === SK.Parameter &&
                  dn.parent?.kind === SK.Constructor
                ) {
                  belongsToCurCls = dn.parent.parent === cls;
                }
                if (
                  !belongsToCurCls &&
                  isStatic &&
                  clsName &&
                  clsSf &&
                  dn.getSourceFile?.() === clsSf
                ) {
                  let anc = dn.parent;
                  for (let bd = 0; anc && bd < 6; bd++) {
                    if (
                      anc.kind === SK.ModuleDeclaration &&
                      anc.name?.kind === SK.Identifier &&
                      String(anc.name.text) === clsName
                    ) {
                      belongsToCurCls = true;
                      break;
                    }
                    anc = anc.parent;
                  }
                }
                if (!belongsToCurCls) continue;
                foundExactRuntimeOnCur = true;
                if (dn.body && checker.getSignatureFromDeclaration) {
                  pushImplRec(checker.getSignatureFromDeclaration(dn), dn, tpMap);
                  pushPropTypeRec(checker.getTypeAtLocation(dn), tpMap);
                } else if (dn.initializer) {
                  extractFromExprOrType(dn.initializer, tpMap);
                } else {
                  extractCallSigsFromType(checker.getTypeAtLocation(dn), dn, tpMap, !isSeedCls);
                }
              }
            } catch {
              // Ignore optional owner symbol member inspection failure.
            }
          }
          if (foundExactRuntimeOnCur) continue;
          let walkedAstExtends = false;
          for (const hc of (cls.heritageClauses ?? []) as AnyNode[]) {
            if (hc.token !== SK.ExtendsKeyword) continue;
            for (const ht of (hc.types ?? []) as AnyNode[]) {
              walkedAstExtends = true;
              try {
                if (isStatic) {
                  if (!ht.expression) continue;
                  const bCtorT = checker.getTypeAtLocation(ht.expression);
                  if (bCtorT) {
                    const bCtorTp = mergeTpMaps(tpMap, collectOwnerTpMap(bCtorT, checker));
                    enqueueClassesFromType(bCtorT, bCtorTp);
                    pushAncType(bCtorT, bCtorTp);
                  }
                  const candStaticRes = resolveCandidateRuntimeBaseClasses(
                    ht,
                    cls,
                    bCtorT,
                    undefined,
                    checker,
                  );
                  if (candStaticRes.overflow) overflow = true;
                  for (const candCls of candStaticRes.classes) {
                    const { ctorType: candCtorT } = resolveClassInstAndCtorTypes(
                      candCls,
                      checker,
                      candCls.getSourceFile?.(),
                    );
                    const candTp = mergeTpMaps(
                      tpMap,
                      candCtorT ? collectOwnerTpMap(candCtorT, checker) : null,
                    );
                    pushCls(candCls, candTp, candCtorT);
                  }
                } else {
                  const bInstT = checker.getTypeFromTypeNode?.(ht);
                  if (
                    bInstT &&
                    (bInstT.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0 &&
                    !bInstT.isErrorType?.()
                  ) {
                    const bInstTp = mergeTpMaps(tpMap, collectOwnerTpMap(bInstT, checker));
                    enqueueClassesFromType(bInstT, bInstTp);
                    pushAncType(bInstT, bInstTp);
                  }
                  if (ht.expression) {
                    const bCtorT = checker.getTypeAtLocation(ht.expression);
                    if (bCtorT) {
                      const bCtorSym = resolveUnaliasedSym(bCtorT.getSymbol?.());
                      if (
                        bCtorSym &&
                        !isBuiltinLibOnly((bCtorSym.declarations ?? []) as AnyNode[])
                      ) {
                        for (const dh of (bCtorSym.declarations ?? []) as AnyNode[]) {
                          pushCls(dh, tpMap);
                        }
                      }
                      for (const cs of (checker.getSignaturesOfType(
                        bCtorT,
                        SignatureKind.Construct,
                      ) ?? []) as AnyNode[]) {
                        const rInst = checker.getReturnTypeOfSignature(cs);
                        const nextTp =
                          rInst && !rInst.isErrorType?.()
                            ? mergeTpMaps(tpMap, collectOwnerTpMap(rInst, checker))
                            : tpMap;
                        if (rInst && !rInst.isErrorType?.()) {
                          enqueueClassesFromType(rInst, nextTp);
                          pushAncType(rInst, nextTp);
                        }
                        const cdh = cs?.declaration;
                        const cd = cdh && typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
                        const cNode = cd?.kind === SK.Constructor ? cd.parent : cd;
                        pushCls(cNode, nextTp, rInst && !rInst.isErrorType?.() ? rInst : undefined);
                      }
                      const candInstRes = resolveCandidateRuntimeBaseClasses(
                        ht,
                        cls,
                        bCtorT,
                        bInstT,
                        checker,
                      );
                      if (candInstRes.overflow) overflow = true;
                      for (const candCls of candInstRes.classes) {
                        const { instTypes: candInstTypes } = resolveClassInstAndCtorTypes(
                          candCls,
                          checker,
                          candCls.getSourceFile?.(),
                        );
                        const candInstT = candInstTypes[0];
                        const candTp = mergeTpMaps(
                          tpMap,
                          candInstT ? collectOwnerTpMap(candInstT, checker) : null,
                        );
                        pushCls(candCls, candTp, candInstT ?? bInstT);
                      }
                    }
                  }
                }
              } catch {
                // Ignore optional extends ancestor signature failure.
              }
            }
          }
          if (
            !walkedAstExtends &&
            !isStatic &&
            declOwnerT?.isClassOrInterface?.() &&
            checker.getBaseTypes
          ) {
            try {
              for (const bt of (checker.getBaseTypes(declOwnerT) ?? []) as AnyNode[]) {
                const btTp = mergeTpMaps(tpMap, collectOwnerTpMap(bt, checker));
                enqueueClassesFromType(bt, btTp);
                pushAncType(bt, btTp);
              }
            } catch {
              // Ignore optional base-type fallback failure.
            }
          }
        } else {
          const { type: ancT, tpMap: ancTp } = ancTypeQueue.shift()!;
          enqueueClassesFromType(ancT, ancTp);
          if (!isStatic && ancT.isClassOrInterface?.() && checker.getBaseTypes) {
            try {
              for (const bt of (checker.getBaseTypes(ancT) ?? []) as AnyNode[]) {
                const btTp = mergeTpMaps(ancTp, collectOwnerTpMap(bt, checker));
                enqueueClassesFromType(bt, btTp);
                pushAncType(bt, btTp);
              }
            } catch {
              // Ignore optional ancestor interface base-type lookup failure.
            }
          }
          try {
            const bp = getPropSymbolOfType(ancT, propName, checker);
            const bpDecls = (bp?.declarations ?? []) as AnyNode[];
            if (
              bp &&
              bpDecls.length > 0 &&
              !isBuiltinLibOnly(bpDecls) &&
              !bpDecls.every(declBelongsToSeed)
            ) {
              const rawBpT = checker.getTypeOfSymbol(bp);
              const bpT = rawBpT ? (resolveTp(rawBpT, ancTp) ?? rawBpT) : undefined;
              if (bpT) {
                const fallbackDecl = bp.valueDeclaration ?? bpDecls[0] ?? seedClsNodes[0]!;
                extractCallSigsFromType(bpT, fallbackDecl, ancTp, true);
              }
            }
          } catch {
            // Ignore optional ancestor interface property lookup failure.
          }
        }
      }
      return { implSigs: outImpls, runtimePropTypes: outPropTypes, overflow };
    };
    const collectInheritedMethodImplSigs = (
      seedClsNodes: AnyNode[],
      propName: string,
      isStatic: boolean,
      initialTpMap: TpSubstMap | null,
    ): { sigs: { sig: AnyNode; decl: AnyNode; tpMap: TpSubstMap | null }[]; overflow: boolean } => {
      const res = collectInheritedClassRuntimeMembers(
        seedClsNodes,
        propName,
        isStatic,
        initialTpMap,
      );
      return { sigs: res.implSigs, overflow: res.overflow };
    };
    const checkClassMergedOverloads = (
      pubInstT: AnyNode | undefined,
      pubCtorT: AnyNode | undefined,
      seedClsNodes: AnyNode[],
      rawSiteNode: AnyNode,
    ): void => {
      if (globalHazardAlreadyFired() || seedClsNodes.length === 0) return;
      const localSite = pickLocalSiteNode(rawSiteNode, work.sf);
      if (pubCtorT) {
        const ctorImpls: { sig: AnyNode; decl: AnyNode }[] = [];
        for (const clsNode of seedClsNodes) {
          for (const m of (clsNode.members ?? []) as AnyNode[]) {
            if (m.kind === SK.Constructor && m.body) {
              try {
                const cs = checker.getSignatureFromDeclaration?.(m);
                if (cs) ctorImpls.push({ sig: cs, decl: m });
              } catch {
                // Ignore optional constructor sig error.
              }
            }
          }
        }
        if (ctorImpls.length > 0) {
          try {
            for (const dSig of (checker.getSignaturesOfType(pubCtorT, SignatureKind.Construct) ??
              []) as AnyNode[]) {
              const dDecl = dSig?.declaration
                ? typeof dSig.declaration.resolve === 'function'
                  ? dSig.declaration.resolve()
                  : dSig.declaration
                : undefined;
              for (const ci of ctorImpls) {
                if (dSig === ci.sig || (dDecl && dDecl === ci.decl)) continue;
                const sk = checkSigPairAt(dSig, ci.sig, localSite);
                if (sk) {
                  applyStdlibUncalledHazard(sk, localSite);
                  return;
                }
              }
            }
          } catch {
            // Ignore optional ctor overload check failure.
          }
        }
      }
      const seedHasExtends = seedClsNodes.some((sc) =>
        ((sc.heritageClauses ?? []) as AnyNode[]).some((hc) => hc.token === SK.ExtendsKeyword),
      );
      const declInSeedCls = (dh: AnyNode | undefined): boolean => {
        if (!dh) return false;
        const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
        if (!dn) return false;
        return seedClsNodes.some(
          (sc) =>
            dn.parent === sc ||
            (dn.kind === SK.Parameter &&
              dn.parent?.kind === SK.Constructor &&
              dn.parent?.parent === sc),
        );
      };
      const checkSide = (ownerT: AnyNode | undefined, isStatic: boolean): void => {
        if (!ownerT || globalHazardAlreadyFired()) return;
        const ownerTp = collectOwnerTpMap(ownerT, checker);
        let props: AnyNode[];
        const ownerSym = ownerT.getSymbol?.();
        const ownerBuiltin = Boolean(
          ownerSym &&
            isBuiltinLibOnly((ownerSym.declarations ?? []) as AnyNode[]) &&
            ((ownerSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
        );
        try {
          const rawProps = (checker.getPropertiesOfType(ownerT) ?? []) as AnyNode[];
          if (rawProps.length > 2048 && !ownerBuiltin) {
            applyStdlibUncalledHazard('stdlib-global-obj', localSite);
            return;
          }
          props = rawProps.slice(0, 2048);
        } catch {
          return;
        }
        for (const sp of props) {
          if (globalHazardAlreadyFired()) break;
          const spDecls = (sp.declarations ?? []) as AnyNode[];
          if (spDecls.length === 0 || isBuiltinLibOnly(spDecls)) continue;
          const hasSigOrMultiDecl = spDecls.length > 1 || spDecls.some(isTypeOnlyDeclHandle);
          if (!hasSigOrMultiDecl) continue;
          const {
            implSigs,
            runtimePropTypes,
            overflow: inheritOverflow,
          } = collectInheritedClassRuntimeMembers(seedClsNodes, String(sp.name), isStatic, ownerTp);
          if (inheritOverflow) {
            applyStdlibUncalledHazard('stdlib-global-obj', localSite);
            return;
          }
          try {
            const rawSpT = checker.getTypeOfSymbol(sp);
            const spT = rawSpT ? (resolveTp(rawSpT, ownerTp) ?? rawSpT) : undefined;
            if (!spT) continue;
            if (implSigs.length === 0 && runtimePropTypes.length === 0) {
              if (
                seedHasExtends &&
                spDecls.every(isTypeOnlyDeclHandle) &&
                !isPurelyPrimitiveOrNullishType(spT, checker)
              ) {
                applyStdlibUncalledHazard('stdlib-global-obj', localSite);
                return;
              }
              continue;
            }
            const pubSigs = (checker.getSignaturesOfType(spT, SignatureKind.Call) ??
              []) as AnyNode[];
            for (const dSig of pubSigs) {
              const dDecl = dSig?.declaration
                ? typeof dSig.declaration.resolve === 'function'
                  ? dSig.declaration.resolve()
                  : dSig.declaration
                : undefined;
              for (const { sig: iSig, decl: iDecl, tpMap: iTp } of implSigs) {
                if (dSig === iSig || (dDecl && dDecl === iDecl)) continue;
                const foundSk = checkSigPairAt(dSig, iSig, localSite, ownerTp, iTp);
                if (foundSk) {
                  applyStdlibUncalledHazard(foundSk, localSite);
                  return;
                }
              }
            }
            if (
              !globalHazardAlreadyFired() &&
              spDecls.some(isTypeOnlyDeclHandle) &&
              !spDecls.some((dh) => !isTypeOnlyDeclHandle(dh) && declInSeedCls(dh)) &&
              runtimePropTypes.length > 0
            ) {
              for (const { type: ancPropT, tpMap: ancTp } of runtimePropTypes) {
                if (!ancPropT || ancPropT === spT || ancPropT.id === spT.id) continue;
                const hazFlow =
                  checkErasedFlowAt(ancPropT, spT, localSite, ownerTp, ancTp) ??
                  checkHiddenPropReexposure(
                    null,
                    ancPropT,
                    spT,
                    localSite,
                    undefined,
                    undefined,
                    ownerTp,
                  );
                if (hazFlow) {
                  applyStdlibUncalledHazard(hazFlow, localSite);
                  return;
                }
              }
            }
          } catch {
            // Ignore optional property overload check failure.
          }
        }
      };
      checkSide(pubInstT, false);
      checkSide(pubCtorT, true);
    };
    if (work.classDeclNodes.length > 0 && !globalHazardAlreadyFired()) {
      for (const clsNode of work.classDeclNodes) {
        if (globalHazardAlreadyFired()) break;
        const siteNode = clsNode.name ?? clsNode;
        const { ctorType, instTypes } = resolveClassInstanceAndCtorTypes(clsNode);
        checkClassMergedOverloads(instTypes[0], ctorType, [clsNode], siteNode);
        if (globalHazardAlreadyFired()) break;
        checkCtorReturnsVsTargets(clsNode, instTypes, siteNode);
        if (globalHazardAlreadyFired()) break;
        for (const sInst of instTypes) {
          const selfInstRes = evalLateBoundMembersVsTarget(sInst, sInst, checker, {
            isStaticSrc: false,
            isStaticDst: false,
            includeSrcAncestors: true,
            includeDstAncestors: true,
            srcExplicitContainers: [clsNode],
            dstExplicitContainers: [clsNode],
          });
          if (recordOrFireLateRes(selfInstRes, siteNode)) break;
          const selfInstIdxRes = checkIndexVsResolvedProps(sInst, sInst, checker, {});
          if (recordOrFireLateRes(selfInstIdxRes, siteNode)) break;
        }
        if (!globalHazardAlreadyFired() && ctorType) {
          const selfStaticRes = evalLateBoundMembersVsTarget(ctorType, ctorType, checker, {
            isStaticSrc: true,
            isStaticDst: true,
            includeSrcAncestors: true,
            includeDstAncestors: true,
            srcExplicitContainers: [clsNode],
            dstExplicitContainers: [clsNode],
          });
          if (!recordOrFireLateRes(selfStaticRes, siteNode)) {
            const selfStaticIdxRes = checkIndexVsResolvedProps(ctorType, ctorType, checker, {});
            recordOrFireLateRes(selfStaticIdxRes, siteNode);
          }
        }
      }
    }
    if (work.computedObjLitNodes.length > 0 && !globalHazardAlreadyFired()) {
      const objTypes = safeBatchTypes(checker, work.computedObjLitNodes);
      for (let oi = 0; oi < work.computedObjLitNodes.length && !globalHazardAlreadyFired(); oi++) {
        const objNode = work.computedObjLitNodes[oi]!;
        const oType = objTypes[oi];
        const selfObjRes = evalLateBoundMembersVsTarget(oType, oType, checker, {
          srcExplicitContainers: [objNode],
          dstExplicitContainers: [objNode],
          includeSrcAncestors: false,
          includeDstAncestors: false,
        });
        if (recordOrFireLateRes(selfObjRes, objNode)) continue;
        const selfObjIdxRes = checkIndexVsResolvedProps(oType, oType, checker, {});
        if (recordOrFireLateRes(selfObjIdxRes, objNode)) continue;
        let rawCtxType: AnyNode | undefined;
        try {
          rawCtxType = checker.getContextualType?.(objNode);
        } catch {
          rawCtxType = undefined;
        }
        const ctxEff = rawCtxType ? effective(rawCtxType, checker) : undefined;
        if (
          !ctxEff ||
          ctxEff === oType ||
          ctxEff.id === oType?.id ||
          (ctxEff.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any)) !== 0 ||
          ctxEff.isErrorType?.()
        ) {
          continue;
        }
        if ((ctxEff.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) {
          const opaqueLateRes = evalLateBoundMembersVsTarget(oType, ctxEff, checker, {
            srcExplicitContainers: [objNode],
            includeSrcAncestors: false,
            includeDstAncestors: true,
          });
          if (!recordOrFireLateRes(opaqueLateRes, objNode) && oType) {
            const opaqueSk = checkErasedFlowAt(oType, ctxEff, objNode);
            if (opaqueSk) applyStdlibUncalledHazard(opaqueSk, objNode);
          }
          continue;
        }
        const ctxTargets: AnyNode[] = [];
        if ((ctxEff.flags & TypeFlags.Union) !== 0) {
          const rawArms: AnyNode[] = [];
          stripNullishArms(ctxEff, checker, rawArms);
          for (const arm of rawArms) {
            if (
              (arm.flags &
                (PURE_PRIMITIVE_OR_NULLISH_FLAGS |
                  TypeFlags.Any |
                  TypeFlags.Unknown |
                  TypeFlags.NonPrimitive)) !==
              0
            ) {
              continue;
            }
            if (oType && checker.isTypeAssignableTo) {
              try {
                if (!checker.isTypeAssignableTo(oType, arm)) continue;
              } catch {
                // Keep arm when assignability check throws.
              }
            }
            if (!ctxTargets.some((x) => x === arm || x.id === arm.id)) ctxTargets.push(arm);
          }
        } else {
          ctxTargets.push(ctxEff);
        }
        for (const ctxTarget of ctxTargets) {
          if (ctxTarget === oType || ctxTarget.id === oType?.id) continue;
          const ctxLateRes = evalLateBoundMembersVsTarget(oType, ctxTarget, checker, {
            srcExplicitContainers: [objNode],
            includeSrcAncestors: false,
            includeDstAncestors: true,
          });
          if (recordOrFireLateRes(ctxLateRes, objNode)) break;
          if (oType) {
            if (
              recordOrFireLateRes(checkIndexVsResolvedProps(oType, ctxTarget, checker, {}), objNode)
            )
              break;
            if (
              recordOrFireLateRes(checkIndexVsResolvedProps(ctxTarget, oType, checker, {}), objNode)
            )
              break;
            const ctxFlowSk =
              checkErasedFlowAt(oType, ctxTarget, objNode) ??
              checkHiddenPropReexposure(objNode, oType, ctxTarget, objNode);
            if (ctxFlowSk) {
              applyStdlibUncalledHazard(ctxFlowSk, objNode);
              break;
            }
          }
        }
      }
    }
    if (!globalHazardAlreadyFired() && checker.getExportsOfModule) {
      const collectImplsFromExportSym = (
        rawSym: AnyNode | undefined,
        implClsNodes: AnyNode[],
        implCallSigs: { sig: AnyNode; decl: AnyNode }[],
        implCtorSigs: { sig: AnyNode; decl: AnyNode }[],
        symDepth = 0,
        seenSymIds = new Set<number>(),
      ): void => {
        if (!rawSym || symDepth > 4) return;
        const sid = typeof rawSym.id === 'number' ? rawSym.id : -1;
        if (sid >= 0) {
          if (seenSymIds.has(sid)) return;
          seenSymIds.add(sid);
        }
        const pushImplCls = (n: AnyNode | undefined): void => {
          if (
            n &&
            (n.kind === SK.ClassDeclaration || n.kind === SK.ClassExpression) &&
            !implClsNodes.includes(n)
          ) {
            implClsNodes.push(n);
          }
        };
        const pushCallSig = (declNode: AnyNode): void => {
          try {
            const s = checker.getSignatureFromDeclaration?.(declNode);
            if (
              s &&
              !implCallSigs.some(
                (x) => x.sig === s || (typeof x.sig.id === 'number' && x.sig.id === s.id),
              )
            ) {
              implCallSigs.push({ sig: s, decl: declNode });
            }
          } catch {
            // Ignore optional signature extraction failure.
          }
        };
        const pushCtorSig = (declNode: AnyNode): void => {
          try {
            const s = checker.getSignatureFromDeclaration?.(declNode);
            if (
              s &&
              !implCtorSigs.some(
                (x) => x.sig === s || (typeof x.sig.id === 'number' && x.sig.id === s.id),
              )
            ) {
              implCtorSigs.push({ sig: s, decl: declNode });
            }
          } catch {
            // Ignore optional constructor sig extraction failure.
          }
        };
        const targetSym = resolveUnaliasedSym(rawSym);
        for (const symCand of targetSym && targetSym !== rawSym ? [rawSym, targetSym] : [rawSym]) {
          for (const dh of (symCand.declarations ?? []) as AnyNode[]) {
            if (!String(dh.path ?? '').startsWith(`${VROOT}/`)) continue;
            const dn = typeof dh.resolve === 'function' ? dh.resolve() : dh;
            if (!dn) continue;
            if (dn.kind === SK.ClassDeclaration || dn.kind === SK.ClassExpression) {
              pushImplCls(dn);
              for (const m of (dn.members ?? []) as AnyNode[]) {
                if (m.kind === SK.Constructor && m.body) pushCtorSig(m);
              }
            } else if (dn.kind === SK.FunctionDeclaration && dn.body) {
              pushCallSig(dn);
            } else if (dn.kind === SK.VariableDeclaration && dn.initializer) {
              const initU = unwrap(dn.initializer);
              if (initU?.kind === SK.ArrowFunction || initU?.kind === SK.FunctionExpression) {
                pushCallSig(initU);
              } else if (initU?.kind === SK.ClassExpression) {
                pushImplCls(initU);
              }
            } else if (dn.kind === SK.ExportAssignment && dn.expression) {
              const expU = unwrap(dn.expression);
              if (expU?.kind === SK.ArrowFunction || expU?.kind === SK.FunctionExpression) {
                pushCallSig(expU);
              } else if (expU?.kind === SK.ClassExpression || expU?.kind === SK.ClassDeclaration) {
                pushImplCls(expU);
              } else if (expU) {
                collectImplsFromExportSym(
                  checker.getSymbolAtLocation(expU),
                  implClsNodes,
                  implCallSigs,
                  implCtorSigs,
                  symDepth + 1,
                  seenSymIds,
                );
              }
            }
          }
        }
      };
      const visitedExportEdges = new Set<string>();
      const inspectModuleExports = (modSym: AnyNode | undefined, modDepth: number): void => {
        if (!modSym || modDepth > 4 || globalHazardAlreadyFired()) return;
        let exps: AnyNode[];
        try {
          exps = (checker.getExportsOfModule(modSym) ?? []) as AnyNode[];
        } catch {
          return;
        }
        const modId = typeof modSym.id === 'number' ? modSym.id : -1;
        for (const expSym of exps) {
          if (globalHazardAlreadyFired()) break;
          const expId = typeof expSym?.id === 'number' ? expSym.id : -1;
          const edgeKey = `${modId}:${expId}:${String(expSym?.name ?? '')}`;
          if (visitedExportEdges.has(edgeKey)) continue;
          const targetSym = resolveUnaliasedSym(expSym);
          const expDecls = (expSym.declarations ?? []) as AnyNode[];
          const tgtDecls =
            targetSym && targetSym !== expSym ? ((targetSym.declarations ?? []) as AnyNode[]) : [];
          const hasRepoDecl = [...expDecls, ...tgtDecls].some((h) =>
            String(h.path ?? '').startsWith(`${VROOT}/`),
          );
          if (visitedExportEdges.size >= 4096) {
            if (hasRepoDecl) {
              applyStdlibUncalledHazard('stdlib-global-obj', work.sf);
              return;
            }
            continue;
          }
          visitedExportEdges.add(edgeKey);
          if (!hasRepoDecl) continue;
          const nsFlags = SymbolFlags.ValueModule | SymbolFlags.NamespaceModule;
          if (((expSym.flags ?? 0) & nsFlags) !== 0) {
            inspectModuleExports(expSym, modDepth + 1);
          }
          if (targetSym && targetSym !== expSym && ((targetSym.flags ?? 0) & nsFlags) !== 0) {
            inspectModuleExports(targetSym, modDepth + 1);
          }
          const implClsNodes: AnyNode[] = [];
          const implCallSigs: { sig: AnyNode; decl: AnyNode }[] = [];
          const implCtorSigs: { sig: AnyNode; decl: AnyNode }[] = [];
          collectImplsFromExportSym(expSym, implClsNodes, implCallSigs, implCtorSigs);
          if (implClsNodes.length === 0 && implCallSigs.length === 0 && implCtorSigs.length === 0)
            continue;
          let localSite: AnyNode = work.sf;
          for (const h of [...expDecls, ...tgtDecls]) {
            const hn = typeof h.resolve === 'function' ? h.resolve() : h;
            if (hn && hn.getSourceFile?.() === work.sf) {
              localSite = hn.name ?? hn;
              break;
            }
          }
          try {
            const pubSymType = checker.getTypeOfSymbol(expSym);
            if (pubSymType) {
              if (implCallSigs.length > 0) {
                for (const dSig of (checker.getSignaturesOfType(pubSymType, SignatureKind.Call) ??
                  []) as AnyNode[]) {
                  const dDecl = dSig?.declaration
                    ? typeof dSig.declaration.resolve === 'function'
                      ? dSig.declaration.resolve()
                      : dSig.declaration
                    : undefined;
                  for (const ic of implCallSigs) {
                    if (dSig === ic.sig || (dDecl && dDecl === ic.decl)) continue;
                    const foundSk = checkSigPairAt(dSig, ic.sig, localSite);
                    if (foundSk) {
                      applyStdlibUncalledHazard(foundSk, localSite);
                      return;
                    }
                  }
                }
              }
              if (implCtorSigs.length > 0) {
                for (const dSig of (checker.getSignaturesOfType(
                  pubSymType,
                  SignatureKind.Construct,
                ) ?? []) as AnyNode[]) {
                  const dDecl = dSig?.declaration
                    ? typeof dSig.declaration.resolve === 'function'
                      ? dSig.declaration.resolve()
                      : dSig.declaration
                    : undefined;
                  for (const ic of implCtorSigs) {
                    if (dSig === ic.sig || (dDecl && dDecl === ic.decl)) continue;
                    const foundSk = checkSigPairAt(dSig, ic.sig, localSite);
                    if (foundSk) {
                      applyStdlibUncalledHazard(foundSk, localSite);
                      return;
                    }
                  }
                }
              }
            }
            if (implClsNodes.length === 0 && pubSymType) {
              for (const cs of (checker.getSignaturesOfType(pubSymType, SignatureKind.Construct) ??
                []) as AnyNode[]) {
                const cdh = cs?.declaration;
                if (!cdh || !String(cdh.path ?? '').startsWith(`${VROOT}/`)) continue;
                const cd = typeof cdh.resolve === 'function' ? cdh.resolve() : cdh;
                const cNode = cd?.kind === SK.Constructor ? cd.parent : cd;
                if (
                  cNode &&
                  (cNode.kind === SK.ClassDeclaration || cNode.kind === SK.ClassExpression) &&
                  !implClsNodes.includes(cNode)
                ) {
                  implClsNodes.push(cNode);
                }
              }
            }
            if (implClsNodes.length > 0) {
              const pubInstCands: AnyNode[] = [];
              const pushPubInst = (t: AnyNode | undefined): void => {
                if (
                  t &&
                  !t.isErrorType?.() &&
                  !pubInstCands.some((x) => x === t || x.id === t.id)
                ) {
                  pubInstCands.push(t);
                }
              };
              if (checker.getDeclaredTypeOfSymbol) {
                pushPubInst(checker.getDeclaredTypeOfSymbol(expSym));
                if (targetSym && targetSym !== expSym)
                  pushPubInst(checker.getDeclaredTypeOfSymbol(targetSym));
              }
              if (pubSymType) {
                for (const cs of (checker.getSignaturesOfType(
                  pubSymType,
                  SignatureKind.Construct,
                ) ?? []) as AnyNode[]) {
                  pushPubInst(checker.getReturnTypeOfSignature(cs));
                }
              }
              const needLateReexportCheck =
                expSym !== targetSym || implClsNodes.some((c) => c.getSourceFile?.() !== work.sf);
              if (pubInstCands.length > 0) {
                for (const pubInstT of pubInstCands) {
                  checkClassMergedOverloads(pubInstT, pubSymType, implClsNodes, localSite);
                  if (globalHazardAlreadyFired()) return;
                  const selfInstIdxRes = checkIndexVsResolvedProps(pubInstT, pubInstT, checker, {});
                  if (recordOrFireLateRes(selfInstIdxRes, localSite)) return;
                  if (needLateReexportCheck) {
                    const selfInstRes = evalLateBoundMembersVsTarget(pubInstT, pubInstT, checker, {
                      isStaticSrc: false,
                      isStaticDst: false,
                      includeSrcAncestors: true,
                      includeDstAncestors: true,
                      srcExplicitContainers: implClsNodes,
                      dstExplicitContainers: implClsNodes,
                    });
                    if (recordOrFireLateRes(selfInstRes, localSite)) return;
                    for (const clsNode of implClsNodes) {
                      for (const hc of (clsNode.heritageClauses ?? []) as AnyNode[]) {
                        if (hc.token !== SK.ExtendsKeyword) continue;
                        for (const ht of (hc.types ?? []) as AnyNode[]) {
                          const bCtorT = ht.expression
                            ? checker.getTypeAtLocation(ht.expression)
                            : undefined;
                          const bInstT = checker.getTypeFromTypeNode?.(ht);
                          const candExpRes = resolveCandidateRuntimeBaseClasses(
                            ht,
                            clsNode,
                            bCtorT,
                            bInstT,
                            checker,
                          );
                          if (candExpRes.overflow) {
                            applyStdlibUncalledHazard('stdlib-global-obj', localSite);
                            return;
                          }
                          for (const candCls of candExpRes.classes) {
                            const { ctorType: candCtorT, instTypes: candInstTypes } =
                              resolveClassInstAndCtorTypes(
                                candCls,
                                checker,
                                candCls.getSourceFile?.(),
                              );
                            for (const cInst of candInstTypes) {
                              if (
                                recordOrFireLateRes(
                                  checkIndexVsResolvedProps(pubInstT, cInst, checker, {}),
                                  localSite,
                                )
                              )
                                return;
                              if (
                                recordOrFireLateRes(
                                  checkIndexVsResolvedProps(cInst, pubInstT, checker, {}),
                                  localSite,
                                )
                              )
                                return;
                            }
                            if (pubSymType && candCtorT) {
                              if (
                                recordOrFireLateRes(
                                  checkIndexVsResolvedProps(pubSymType, candCtorT, checker, {}),
                                  localSite,
                                )
                              )
                                return;
                              if (
                                recordOrFireLateRes(
                                  checkIndexVsResolvedProps(candCtorT, pubSymType, checker, {}),
                                  localSite,
                                )
                              )
                                return;
                            }
                          }
                        }
                      }
                    }
                  }
                }
              } else if (pubSymType) {
                checkClassMergedOverloads(undefined, pubSymType, implClsNodes, localSite);
                if (globalHazardAlreadyFired()) return;
              }
              if (!globalHazardAlreadyFired() && pubSymType) {
                const selfStaticIdxRes = checkIndexVsResolvedProps(
                  pubSymType,
                  pubSymType,
                  checker,
                  {},
                );
                if (recordOrFireLateRes(selfStaticIdxRes, localSite)) return;
              }
              if (needLateReexportCheck && !globalHazardAlreadyFired() && pubSymType) {
                const selfStaticRes = evalLateBoundMembersVsTarget(
                  pubSymType,
                  pubSymType,
                  checker,
                  {
                    isStaticSrc: true,
                    isStaticDst: true,
                    includeSrcAncestors: true,
                    includeDstAncestors: true,
                    srcExplicitContainers: implClsNodes,
                    dstExplicitContainers: implClsNodes,
                  },
                );
                if (recordOrFireLateRes(selfStaticRes, localSite)) return;
              }
            }
          } catch {
            // Ignore optional module export augmentation inspection failure.
          }
        }
      };
      try {
        inspectModuleExports(checker.getSymbolAtLocation(work.sf), 0);
      } catch {
        // Ignore optional module export enumeration failure.
      }
    }
    if (work.stdlibWideningNodes.length > 0) {
      const wExprs = work.stdlibWideningNodes.map((w) => w.expr);
      const wTypes = safeBatchTypes(checker, wExprs);
      const wn = work.stdlibWideningNodes.length;
      if (globalHazardAlreadyFired()) {
        for (let i = 0; i < wn; i++) {
          if (classifyStdlibType(wTypes[i], false, checker) === 'eval') {
            applyStdlibUncalledHazard('eval', wExprs[i]!);
          }
        }
      } else {
        const uninstWTypes = wExprs.map((we, idx) => getUninstantiatedSourceType(we, wTypes[idx]));
        const needContainerIdx: number[] = [];
        const needContainerNodes: AnyNode[] = [];
        const wSkList: (StdlibSpecialKind | null)[] = new Array(wn);
        const wBridgeList: (SrcBridgeEntry | null)[] = new Array(wn);
        const wCastPredList: boolean[] = new Array(wn);
        for (let i = 0; i < wn; i++) {
          const container = work.stdlibWideningNodes[i]!.container;
          const isCastContainer =
            container.kind === SK.AsExpression || container.kind === SK.TypeAssertionExpression;
          const sk = classifyStdlibType(wTypes[i], false, checker);
          wSkList[i] = sk;
          if (sk) {
            wBridgeList[i] = null;
            wCastPredList[i] = false;
            if (preservesStdlibRoot(wTypes[i], sk, checker)) {
              needContainerIdx.push(i);
              needContainerNodes.push(container);
            }
          } else {
            const rawBridge =
              wTypes[i] && (wTypes[i].flags & SHAPED_OR_DEFERRED) !== 0
                ? getSrcBridgeInfo(wTypes[i], checker)
                : null;
            const rawUninstBridge =
              uninstWTypes[i] && (uninstWTypes[i].flags & SHAPED_OR_DEFERRED) !== 0
                ? getSrcBridgeInfo(uninstWTypes[i], checker)
                : null;
            const effRawB = rawBridge ?? rawUninstBridge;
            const wBridge =
              effRawB && (bridgeNeedsGeneralFlow(effRawB, wExprs[i]!) || effRawB.hasCallableCap)
                ? effRawB
                : null;
            wBridgeList[i] = wBridge;
            const castMayHavePred =
              isCastContainer &&
              !(container.type && isProvablyPredicateFreeTypeNode(container.type));
            wCastPredList[i] = castMayHavePred;
            const srcIsSuspiciousAny = Boolean(
              wTypes[i] &&
                (wTypes[i].flags & TypeFlags.Any) !== 0 &&
                !isBenignExternalOrPureJsonAnyExpr(wExprs[i]!),
            );
            const srcMayReexposeObj = Boolean(
              (wTypes[i] &&
                (wTypes[i].flags & (SHAPED_OR_DEFERRED | TypeFlags.NonPrimitive)) !== 0 &&
                (wTypes[i].flags &
                  (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
                  0) ||
                uninstWTypes[i] ||
                ((wExprs[i]!.kind === SK.ArrowFunction ||
                  wExprs[i]!.kind === SK.FunctionExpression) &&
                  (wExprs[i]!.typeParameters?.length ?? 0) > 0),
            );
            if (
              !wBridge?.predHazard &&
              (wBridge !== null || castMayHavePred || srcIsSuspiciousAny || srcMayReexposeObj)
            ) {
              needContainerIdx.push(i);
              needContainerNodes.push(container);
            }
          }
        }
        const cTypesBatch =
          needContainerNodes.length > 0 ? safeBatchTypes(checker, needContainerNodes) : [];
        const cTypeByIdx = new Map<number, AnyNode>();
        for (let k = 0; k < needContainerIdx.length; k++) {
          const origIdx = needContainerIdx[k]!;
          const cont = work.stdlibWideningNodes[origIdx]!.container;
          let ct = cTypesBatch[k];
          if (cont.kind === SK.SatisfiesExpression && cont.type) {
            try {
              ct = checker.getTypeFromTypeNode?.(cont.type) ?? ct;
            } catch {
              // Keep batch type fallback if type node resolution fails.
            }
          }
          cTypeByIdx.set(origIdx, ct);
        }
        for (let i = 0; i < wn; i++) {
          const sk = wSkList[i]!;
          if (!sk) {
            const wBridge = wBridgeList[i] ?? null;
            if (wBridge?.predHazard) {
              applyStdlibUncalledHazard(wBridge.predHazard, wExprs[i]!);
              continue;
            }
            const cType = cTypeByIdx.get(i);
            const container = work.stdlibWideningNodes[i]!.container;
            const checkTargets: AnyNode[] = [];
            if (cType) checkTargets.push(cType);
            if (
              container.kind === SK.ArrayLiteralExpression ||
              container.kind === SK.ObjectLiteralExpression
            ) {
              const cp = container.parent;
              if (
                cp &&
                !(
                  cp.kind === SK.VariableDeclaration &&
                  !cp.type &&
                  cp.name?.kind === SK.Identifier &&
                  ((cp.parent?.flags ?? 0) & NodeFlags.Const) !== 0
                )
              ) {
                for (const pt of resolveProjectedTargets(container, null).targetTypes) {
                  if (
                    !checkTargets.some(
                      (x) => x === pt || (typeof x.id === 'number' && x.id === pt.id),
                    )
                  ) {
                    checkTargets.push(pt);
                  }
                }
              }
            }
            let overwrittenSpreadKeys: Set<string> | undefined;
            if (container.kind === SK.ObjectLiteralExpression) {
              let spAnc = wExprs[i]!;
              while (
                spAnc.parent &&
                spAnc.parent !== container &&
                WRAPPERS.has(spAnc.parent.kind)
              ) {
                spAnc = spAnc.parent;
              }
              if (spAnc.parent?.kind === SK.SpreadAssignment && spAnc.parent.parent === container) {
                overwrittenSpreadKeys = computeOverwrittenAfterSpreadKeys(
                  (container.properties ?? []) as AnyNode[],
                  spAnc.parent,
                  false,
                );
              }
            }
            for (const curCType of checkTargets) {
              if (globalHazardAlreadyFired()) break;
              let propSk: StdlibSpecialKind | null = null;
              if (wCastPredList[i] && curCType === cType) {
                propSk =
                  checkContextualPredTarget(curCType, checker) ??
                  (wBridge !== null || (curCType.flags & SHAPED_OR_DEFERRED) !== 0
                    ? checkCallableTypeUserPredicates(curCType, checker)
                    : null);
              }
              if (
                !propSk &&
                wTypes[i] &&
                (wTypes[i].flags & TypeFlags.Any) !== 0 &&
                (curCType.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0
              ) {
                const forged = findForgedTargetCapability(curCType, [], false, checker);
                if (forged && !isBenignExternalOrPureJsonAnyExpr(wExprs[i]!)) {
                  propSk = forged;
                }
              }
              if (
                !propSk &&
                (wBridge !== null ||
                  uninstWTypes[i] ||
                  typeHasGenericCallableSig(wTypes[i], checker))
              ) {
                propSk =
                  (wTypes[i] ? checkErasedFlowAt(wTypes[i], curCType, wExprs[i]!) : null) ??
                  (uninstWTypes[i]
                    ? checkErasedFlowAt(uninstWTypes[i], curCType, wExprs[i]!)
                    : null) ??
                  (wBridge?.hasRepoPred ? checkContextualPredTarget(curCType, checker) : null);
              }
              if (!propSk) {
                if (
                  wTypes[i] &&
                  (wTypes[i].flags & (SHAPED_OR_DEFERRED | TypeFlags.NonPrimitive)) !== 0
                ) {
                  propSk = checkHiddenPropReexposure(
                    wExprs[i]!,
                    wTypes[i],
                    curCType,
                    wExprs[i]!,
                    overwrittenSpreadKeys,
                  );
                }
                if (!propSk && uninstWTypes[i]) {
                  propSk = checkHiddenPropReexposure(
                    wExprs[i]!,
                    uninstWTypes[i],
                    curCType,
                    wExprs[i]!,
                    overwrittenSpreadKeys,
                  );
                }
                if (!propSk) {
                  propSk = checkDeclSigToTargetType(wExprs[i]!, curCType, wExprs[i]!);
                }
              }
              if (propSk) {
                applyStdlibUncalledHazard(propSk, wExprs[i]!);
                break;
              }
            }
            continue;
          }
          if (!preservesStdlibRoot(wTypes[i], sk, checker)) {
            applyStdlibUncalledHazard(sk, wExprs[i]!);
            continue;
          }
          const cType = cTypeByIdx.get(i);
          if (!cType || !preservesStdlibRoot(cType, sk, checker)) {
            applyStdlibUncalledHazard(sk, wExprs[i]!);
          }
        }
      }
    }
    if (work.escapedStdlibExprNodes.length > 0) {
      const eTypes = safeBatchTypes(checker, work.escapedStdlibExprNodes);
      for (let i = 0; i < work.escapedStdlibExprNodes.length; i++) {
        const startNode = work.escapedStdlibExprNodes[i]!;
        const sk = classifyStdlibType(eTypes[i], false, checker);
        if (globalHazardAlreadyFired()) {
          if (sk === 'eval') applyStdlibUncalledHazard('eval', startNode);
          continue;
        }
        if (!sk) {
          const collectPassThroughStopTargets = (
            curNode: AnyNode,
            stopTop: AnyNode,
            stopQ: AnyNode | undefined,
            includeContextual: boolean,
          ): AnyNode[] => {
            const outTargets: AnyNode[] = [];
            const pushTarget = (t: AnyNode | undefined): void => {
              if (
                t &&
                !outTargets.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))
              ) {
                outTargets.push(t);
              }
            };
            let w = curNode;
            while (w && w !== stopTop && w.parent && NO_CAST_WRAPPERS.has(w.parent.kind)) {
              const wp = w.parent;
              if (wp.kind === SK.SatisfiesExpression && wp.expression === w && wp.type) {
                try {
                  pushTarget(checker.getTypeFromTypeNode?.(wp.type));
                } catch {
                  // Ignore optional satisfies target type failure.
                }
              }
              w = wp;
            }
            if (includeContextual && stopQ && contextual(stopTop, stopQ)) {
              try {
                pushTarget(checker.getContextualType(stopTop));
                if (stopQ.kind === SK.CallExpression || stopQ.kind === SK.NewExpression) {
                  pushTarget(resolvedCallParamType(stopQ, stopTop, checker));
                } else if (
                  (stopQ.kind === SK.VariableDeclaration ||
                    stopQ.kind === SK.PropertyDeclaration ||
                    stopQ.kind === SK.Parameter) &&
                  stopQ.name
                ) {
                  if (stopQ.type) pushTarget(checker.getTypeFromTypeNode?.(stopQ.type));
                  pushTarget(checker.getTypeAtLocation(stopQ.name));
                }
                for (const pt of resolveProjectedTargets(curNode, null).targetTypes) {
                  pushTarget(pt);
                }
              } catch {
                // Ignore optional contextual target resolution failure.
              }
            }
            return outTargets;
          };
          const isEscapedPassThrough = (top: AnyNode, q: AnyNode): boolean => {
            const op = q.operatorToken?.kind as number | undefined;
            return (
              (q.kind === SK.ConditionalExpression &&
                (q.whenTrue === top || q.whenFalse === top)) ||
              (q.kind === SK.BinaryExpression &&
                (((op === SK.BarBarToken || op === SK.QuestionQuestionToken) &&
                  (q.left === top || q.right === top)) ||
                  ((op === SK.AmpersandAmpersandToken || op === SK.CommaToken) &&
                    q.right === top))) ||
              ((q.kind === SK.AsExpression ||
                q.kind === SK.TypeAssertionExpression ||
                q.kind === SK.AwaitExpression ||
                q.kind === SK.YieldExpression) &&
                q.expression === top)
            );
          };
          if (eTypes[i] && (eTypes[i].flags & TypeFlags.Any) !== 0) {
            if (!isBenignExternalOrPureJsonAnyExpr(startNode)) {
              let curAny = startNode;
              for (let steps = 0; ; steps++) {
                if (steps >= 64) {
                  applyStdlibUncalledHazard('stdlib-global-obj', startNode);
                  break;
                }
                const { top, q } = outerNoCast(curAny);
                for (const stTarget of collectPassThroughStopTargets(curAny, top, q, steps > 0)) {
                  if ((stTarget.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                    const forged = findForgedTargetCapability(stTarget, [], false, checker);
                    if (forged) {
                      applyStdlibUncalledHazard(forged, startNode);
                      break;
                    }
                  }
                }
                if (globalHazardAlreadyFired()) break;
                if (!q || isSafeNonEscapingParent(top, q) || contextual(top, q)) break;
                if (
                  (q.kind === SK.BindingElement || q.kind === SK.Parameter) &&
                  q.initializer === top &&
                  q.name
                ) {
                  try {
                    const tType = checker.getTypeAtLocation(q.name);
                    if (tType && (tType.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                      const forged = findForgedTargetCapability(tType, [], false, checker);
                      if (forged) applyStdlibUncalledHazard(forged, startNode);
                    }
                  } catch {
                    applyStdlibUncalledHazard('stdlib-global-obj', startNode);
                  }
                  break;
                }
                if (!isEscapedPassThrough(top, q)) break;
                try {
                  const qType = checker.getTypeAtLocation(q);
                  if (qType && (qType.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                    const forged = findForgedTargetCapability(qType, [], false, checker);
                    if (forged) {
                      applyStdlibUncalledHazard(forged, startNode);
                      break;
                    }
                  }
                } catch {
                  // Ignore optional pass-through type lookup failure.
                }
                curAny = q;
              }
            }
            continue;
          }
          const uninstStartType = getUninstantiatedSourceType(startNode, eTypes[i]);
          const rawEBridge =
            eTypes[i] && (eTypes[i].flags & SHAPED_OR_DEFERRED) !== 0
              ? getSrcBridgeInfo(eTypes[i], checker)
              : null;
          const eBridge =
            rawEBridge &&
            (bridgeNeedsGeneralFlow(rawEBridge, startNode) || rawEBridge.hasCallableCap)
              ? rawEBridge
              : null;
          if (eBridge?.predHazard) {
            applyStdlibUncalledHazard(eBridge.predHazard, startNode);
            continue;
          }
          if (eTypes[i] && (eTypes[i].flags & SHAPED_OR_DEFERRED) !== 0) {
            let curObj = startNode;
            let curType: AnyNode = eTypes[i];
            let curBridge: SrcBridgeEntry | null = eBridge;
            for (let steps = 0; ; steps++) {
              if (steps >= 64) {
                applyStdlibUncalledHazard('stdlib-global-obj', startNode);
                break;
              }
              const { top, q } = outerNoCast(curObj);
              const stopTargets = collectPassThroughStopTargets(curObj, top, q, steps > 0);
              if (stopTargets.length > 0) {
                const stopSrcs: { expr: AnyNode | null; sType: AnyNode }[] = [
                  { expr: curObj, sType: curType },
                ];
                if (uninstStartType) stopSrcs.push({ expr: startNode, sType: uninstStartType });
                for (const stTarget of stopTargets) {
                  if (globalHazardAlreadyFired()) break;
                  for (const ss of stopSrcs) {
                    const needFlow =
                      curBridge !== null || typeHasGenericCallableSig(ss.sType, checker);
                    const stopSk =
                      (needFlow ? checkErasedFlowAt(ss.sType, stTarget, startNode) : null) ??
                      checkHiddenPropReexposure(ss.expr, ss.sType, stTarget, startNode);
                    if (stopSk) {
                      applyStdlibUncalledHazard(stopSk, startNode);
                      break;
                    }
                  }
                }
                if (globalHazardAlreadyFired()) break;
              }
              if (!q || isSafeNonEscapingParent(top, q) || contextual(top, q)) break;
              if (
                (q.kind === SK.BindingElement || q.kind === SK.Parameter) &&
                q.initializer === top &&
                q.name
              ) {
                try {
                  const tType = checker.getTypeAtLocation(q.name);
                  if (tType) {
                    const bSrcs: { expr: AnyNode | null; sType: AnyNode }[] = [
                      { expr: curObj, sType: curType },
                    ];
                    if (steps === 0 && uninstStartType)
                      bSrcs.push({ expr: startNode, sType: uninstStartType });
                    for (const bs of bSrcs) {
                      const needFlow =
                        curBridge !== null || typeHasGenericCallableSig(bs.sType, checker);
                      const propSk =
                        (needFlow ? checkErasedFlowAt(bs.sType, tType, startNode) : null) ??
                        checkHiddenPropReexposure(bs.expr, bs.sType, tType, startNode);
                      if (propSk) {
                        applyStdlibUncalledHazard(propSk, startNode);
                        break;
                      }
                    }
                  }
                } catch {
                  // Ignore binding type lookup error.
                }
                break;
              }
              if (
                q.kind === SK.ForOfStatement &&
                q.expression === top &&
                q.initializer &&
                q.initializer.kind !== SK.VariableDeclarationList
              ) {
                try {
                  const initType = checker.getTypeAtLocation(q.initializer);
                  if (initType) {
                    let forSk: StdlibSpecialKind | null = null;
                    if (curBridge !== null) {
                      for (const bta of curBridge.bridgeTypeArgs) {
                        forSk =
                          bta.sk && isStdlibRootKind(bta.sk)
                            ? !preservesStdlibRoot(initType, bta.sk, checker)
                              ? bta.sk
                              : null
                            : (checkErasedFlowAt(bta.argType, initType, startNode) ??
                              checkHiddenPropReexposure(null, bta.argType, initType, startNode));
                        if (forSk) break;
                      }
                      if (!forSk) {
                        for (const bit of curBridge.bridgeIndexTypes) {
                          forSk =
                            bit.sk && isStdlibRootKind(bit.sk)
                              ? !preservesStdlibRoot(initType, bit.sk, checker)
                                ? bit.sk
                                : null
                              : (checkErasedFlowAt(bit.valueType, initType, startNode) ??
                                checkHiddenPropReexposure(
                                  null,
                                  bit.valueType,
                                  initType,
                                  startNode,
                                ));
                          if (forSk) break;
                        }
                      }
                    }
                    if (!forSk) {
                      const iterElems: AnyNode[] = [];
                      collectIterableElementTypes(curType, iterElems, Boolean(q.awaitModifier));
                      for (const et of iterElems) {
                        forSk = checkIterElemToTargetFlow(
                          et,
                          initType,
                          Boolean(curBridge?.hasRepoPred),
                          startNode,
                        );
                        if (forSk) break;
                      }
                    }
                    if (forSk) applyStdlibUncalledHazard(forSk, startNode);
                  }
                } catch {
                  // Ignore optional for-of target lookup error.
                }
                break;
              }
              if (!isEscapedPassThrough(top, q)) break;
              try {
                const qType = checker.getTypeAtLocation(q);
                if (qType) {
                  let propSk: StdlibSpecialKind | null = null;
                  if (q.kind === SK.AwaitExpression) {
                    const uVals: AnyNode[] = [];
                    unwrapPromiseLike(curType, uVals);
                    for (const uv of uVals) {
                      const uvBridge =
                        (uv.flags & SHAPED_OR_DEFERRED) !== 0
                          ? getSrcBridgeInfo(uv, checker)
                          : null;
                      propSk =
                        (uvBridge !== null ? checkErasedFlowAt(uv, qType, startNode) : null) ??
                        checkHiddenPropReexposure(null, uv, qType, startNode);
                      if (propSk) break;
                    }
                  } else if (curType !== qType && curType.id !== qType.id) {
                    propSk =
                      (curBridge !== null ? checkErasedFlowAt(curType, qType, startNode) : null) ??
                      checkHiddenPropReexposure(curObj, curType, qType, startNode);
                  }
                  if (propSk) {
                    applyStdlibUncalledHazard(propSk, startNode);
                    break;
                  }
                  curType = qType;
                  if ((qType.flags & SHAPED_OR_DEFERRED) !== 0) {
                    const nextRawB = getSrcBridgeInfo(qType, checker);
                    if (
                      nextRawB &&
                      (bridgeNeedsGeneralFlow(nextRawB, q) || nextRawB.hasCallableCap)
                    ) {
                      curBridge = nextRawB;
                    }
                  }
                }
              } catch {
                break;
              }
              curObj = q;
            }
          }
          continue;
        }
        if (!preservesStdlibRoot(eTypes[i], sk, checker)) {
          applyStdlibUncalledHazard(sk, startNode);
          continue;
        }
        let safe = false;
        let cur = startNode;
        for (let steps = 0; steps < 32; steps++) {
          const { top, q } = outerNoCast(cur);
          if (!q) break;
          if (isSafeNonEscapingParent(top, q)) {
            safe = true;
            break;
          }
          if (
            q.kind === SK.BinaryExpression &&
            q.operatorToken?.kind === SK.InKeyword &&
            q.right === top
          ) {
            safe = true;
            break;
          }
          if (contextual(top, q)) {
            safe = isStdlibRootKind(sk);
            break;
          }
          if (
            (q.kind === SK.BindingElement || q.kind === SK.Parameter) &&
            q.initializer === top &&
            q.name
          ) {
            if (isStdlibRootKind(sk)) {
              let targetType: AnyNode;
              let declSymType: AnyNode;
              try {
                targetType = checker.getTypeAtLocation(q.name);
                const bSym = checker.getSymbolAtLocation(q.name);
                declSymType = bSym ? checker.getTypeOfSymbol(bSym) : targetType;
              } catch {
                targetType = undefined;
                declSymType = undefined;
              }
              safe = Boolean(
                targetType &&
                  preservesStdlibRoot(targetType, sk, checker) &&
                  declSymType &&
                  preservesStdlibRoot(declSymType, sk, checker),
              );
            }
            break;
          }
          const op = q.operatorToken?.kind as number | undefined;
          const isPassThrough =
            (q.kind === SK.ConditionalExpression && (q.whenTrue === top || q.whenFalse === top)) ||
            (q.kind === SK.BinaryExpression &&
              (((op === SK.BarBarToken || op === SK.QuestionQuestionToken) &&
                (q.left === top || q.right === top)) ||
                ((op === SK.AmpersandAmpersandToken || op === SK.CommaToken) &&
                  q.right === top))) ||
            ((q.kind === SK.AsExpression ||
              q.kind === SK.TypeAssertionExpression ||
              q.kind === SK.AwaitExpression) &&
              q.expression === top);
          if (!isPassThrough) break;
          let qType: AnyNode;
          try {
            qType = checker.getTypeAtLocation(q);
          } catch {
            qType = undefined;
          }
          if (!qType || !preservesStdlibRoot(qType, sk, checker)) break;
          cur = q;
        }
        if (!safe) applyStdlibUncalledHazard(sk, startNode);
      }
    }
    if (work.contextNodes.length > 0 && !buildPartialAlready && exState.stringCode === 0) {
      const inner = work.contextNodes.map((n) => unwrap(n) ?? n);
      const types = safeBatchTypes(checker, inner);
      const ctxCalls = [...new Set(work.contextCall.filter((c): c is AnyNode => c !== null))];
      const names = ctxCalls.map((c) =>
        calleeName(c.kind === SK.TaggedTemplateExpression ? c.tag : c.expression),
      );
      const named = names.filter((n): n is AnyNode => n !== undefined);
      const callSyms = named.length > 0 ? (checker.getSymbolAtLocation(named) as AnyNode[]) : [];
      const callHere = new Map<AnyNode, boolean>();
      const callSymMap = new Map<AnyNode, AnyNode>();
      for (let j = 0, k = 0; j < ctxCalls.length; j++) {
        if (!names[j]) {
          callHere.set(ctxCalls[j], true);
          continue;
        }
        const sym = callSyms[k++];
        callSymMap.set(ctxCalls[j], sym);
        const how = sym ? targetsOf(sym, checker).how : 'unresolved';
        callHere.set(ctxCalls[j], how === 'resolved' || how === 'local');
      }
      const isBuiltinBooleanCoercionCall = (call: AnyNode): boolean => {
        if (call.kind !== SK.CallExpression) return false;
        if ((callHere.get(call) ?? true) || work.syntacticSpecialCalls.has(call)) return false;
        const ce = unwrap(call.expression);
        const isBoolSyntax =
          (ce?.kind === SK.Identifier && ce.text === 'Boolean') ||
          (ce?.kind === SK.PropertyAccessExpression &&
            isGlobalObjExpr(ce.expression) &&
            ce.name?.text === 'Boolean') ||
          (ce?.kind === SK.ElementAccessExpression &&
            isGlobalObjExpr(ce.expression) &&
            LITERAL_KEY.has(ce.argumentExpression?.kind) &&
            ce.argumentExpression.text === 'Boolean');
        if (!isBoolSyntax) return false;
        const cSym = callSymMap.get(call);
        return Boolean(cSym && isBuiltinLibOnly((cSym.declarations ?? []) as AnyNode[]));
      };
      for (let i = 0; i < work.contextNodes.length; i++) {
        const node = work.contextNodes[i]!;
        const top = work.contextTop[i]!;
        let cachedNodeCtx: AnyNode;
        let hasCachedNodeCtx = false;
        const getNodeContextualType = (): AnyNode => {
          if (!hasCachedNodeCtx) {
            hasCachedNodeCtx = true;
            cachedNodeCtx = checker.getContextualType(node);
          }
          return cachedNodeCtx;
        };
        let cachedProjResult: ReturnType<typeof resolveProjectedTargets> | null = null;
        const getProjectedResult = (call: AnyNode | null) => {
          if (!cachedProjResult) {
            cachedProjResult = resolveProjectedTargets(node, call);
          }
          return cachedProjResult;
        };
        const resolveCachedTargetType = (call: AnyNode | null): AnyNode => {
          let targetType: AnyNode;
          try {
            targetType = getNodeContextualType();
            if (!targetType && top !== node) targetType = topContext(top, checker);
            if (!targetType) {
              const np = node.parent;
              if (np?.kind === SK.AsExpression || np?.kind === SK.TypeAssertionExpression) {
                targetType = checker.getTypeAtLocation(np);
              } else if (np?.kind === SK.SatisfiesExpression && np.type) {
                targetType = checker.getTypeFromTypeNode?.(np.type);
              } else if (
                np?.kind === SK.BinaryExpression &&
                VALUE_ASSIGN_OPS.has(np.operatorToken?.kind)
              ) {
                if (np.operatorToken?.kind !== SK.EqualsToken) {
                  const lhsId = unwrapNoCast(np.left);
                  const lhsSym =
                    lhsId?.kind === SK.Identifier ? resolveValueSymbolAtNode(lhsId) : undefined;
                  targetType = lhsSym ? checker.getTypeOfSymbol(lhsSym) : undefined;
                }
                if (!targetType) targetType = checker.getTypeAtLocation(np.left);
              } else if (
                (np?.kind === SK.VariableDeclaration ||
                  np?.kind === SK.PropertyDeclaration ||
                  np?.kind === SK.Parameter ||
                  np?.kind === SK.BindingElement) &&
                np.name
              ) {
                targetType = checker.getTypeAtLocation(np.name);
              } else if (call) {
                targetType = resolvedCallParamType(call, top === node ? node : top, checker);
              } else if (
                np?.kind === SK.ArrayLiteralExpression &&
                ((np.elements ?? []) as AnyNode[]).length >= 2
              ) {
                const arrType = checker.getTypeAtLocation(np);
                if (arrType && !isTupleOrTupleRef(arrType) && arrType.isTypeReference?.()) {
                  targetType = (checker.getTypeArguments?.(arrType) ?? [])[0];
                }
              }
              if (!targetType) {
                targetType = getProjectedResult(call).targetTypes[0];
              }
            }
          } catch {
            targetType = undefined;
          }
          return targetType;
        };
        const resolveAllTargetTypes = (
          call: AnyNode | null,
        ): {
          targets: AnyNode[];
          iterElemTargets: { target: AnyNode; isAsync: boolean }[];
          unwrapSrcPromise: boolean;
        } => {
          const targets: AnyNode[] = [];
          const pushT = (t: AnyNode | undefined): void => {
            if (t && !targets.some((x) => x === t || (typeof x.id === 'number' && x.id === t.id))) {
              targets.push(t);
            }
          };
          if (
            call &&
            top === node &&
            call.kind !== SK.TaggedTemplateExpression &&
            node.kind !== SK.ObjectLiteralExpression &&
            node.kind !== SK.ArrayLiteralExpression
          ) {
            pushT(resolvedCallParamType(call, node, checker));
          }
          const directCtx = getNodeContextualType();
          if (directCtx) pushT(directCtx);
          let iterElemTargets: { target: AnyNode; isAsync: boolean }[] = [];
          let unwrapSrcPromise = false;
          if (targets.length === 0 || hasEnclosingSatisfies(node)) {
            const singleFallback = resolveCachedTargetType(call);
            if (singleFallback) pushT(singleFallback);
            const proj = getProjectedResult(call);
            for (const pt of proj.targetTypes) pushT(pt);
            iterElemTargets = proj.iterElemTargets;
            unwrapSrcPromise = proj.unwrapSrcPromise;
          }
          return { targets, iterElemTargets, unwrapSrcPromise };
        };
        const sk = classifyStdlibType(types[i], false, checker);
        if (globalHazardAlreadyFired()) {
          if (sk === 'eval') applyStdlibUncalledHazard('eval', node);
        } else if (sk) {
          if (isStdlibRootKind(sk)) {
            const np0 = node.parent;
            const packagedInContainer =
              !preservesStdlibRoot(types[i], sk, checker) ||
              np0?.kind === SK.PropertyAssignment ||
              np0?.kind === SK.ShorthandPropertyAssignment ||
              np0?.kind === SK.PropertyDeclaration ||
              np0?.kind === SK.ArrayLiteralExpression ||
              np0?.kind === SK.ReturnStatement ||
              np0?.kind === SK.ArrowFunction ||
              np0?.kind === SK.YieldExpression ||
              np0?.kind === SK.JsxExpression ||
              (np0?.kind === SK.VariableDeclaration &&
                hasModifier(np0.parent?.parent, SK.ExportKeyword)) ||
              (np0?.kind === SK.BinaryExpression &&
                VALUE_ASSIGN_OPS.has(np0.operatorToken?.kind) &&
                unwrap(np0.left)?.kind !== SK.Identifier);
            let erased = packagedInContainer;
            let w: AnyNode = inner[i];
            while (!erased && w) {
              if (w.kind === SK.AsExpression || w.kind === SK.TypeAssertionExpression) {
                try {
                  const wt = checker.getTypeAtLocation(w);
                  if (!wt || !preservesStdlibRoot(wt, sk, checker)) {
                    erased = true;
                    break;
                  }
                } catch {
                  erased = true;
                  break;
                }
              }
              if (w.parent && WRAPPERS.has(w.parent.kind)) w = w.parent;
              else break;
            }
            if (!erased) {
              const call = work.contextCall[i];
              const externalPurePrim = Boolean(
                call && top === node && isBuiltinBooleanCoercionCall(call),
              );
              if (!externalPurePrim) {
                const targetType = resolveCachedTargetType(call);
                if (!targetType || !preservesStdlibRoot(targetType, sk, checker)) {
                  erased = true;
                }
                if (
                  !erased &&
                  node.parent?.kind === SK.BinaryExpression &&
                  VALUE_ASSIGN_OPS.has(node.parent.operatorToken?.kind)
                ) {
                  try {
                    const lhsIdent = unwrap(node.parent.left);
                    const lhsSym = lhsIdent ? checker.getSymbolAtLocation(lhsIdent) : undefined;
                    const lhsDeclType = lhsSym ? checker.getTypeOfSymbol(lhsSym) : undefined;
                    if (!lhsDeclType || !preservesStdlibRoot(lhsDeclType, sk, checker)) {
                      erased = true;
                    }
                  } catch {
                    erased = true;
                  }
                }
                if (!erased && call) {
                  const argNode = top === node ? node : top;
                  if (callNarrowsViaPredicate(call, argNode, sk, checker)) {
                    erased = true;
                  } else {
                    const declParam = genericParameter(call, argNode, checker);
                    if (
                      declParam &&
                      ((declParam.flags & TypeFlags.TypeParameter) !== 0 ||
                        !preservesStdlibRoot(declParam, sk, checker))
                    ) {
                      if (callHere.get(call) ?? true) {
                        erased = true;
                      } else {
                        let callRet: AnyNode;
                        try {
                          callRet = checker.getTypeAtLocation(call);
                        } catch {
                          callRet = undefined;
                        }
                        if (!callRet || !preservesStdlibRoot(callRet, sk, checker)) {
                          erased = true;
                        }
                      }
                    }
                  }
                }
              }
            }
            if (erased) applyStdlibUncalledHazard(sk, node);
          } else {
            applyStdlibUncalledHazard(sk, node);
          }
        } else {
          const noCastNode = unwrapNoCast(node);
          let anyCheckExpr: AnyNode | null =
            types[i] && (types[i].flags & TypeFlags.Any) !== 0 ? inner[i]! : null;
          if (!anyCheckExpr) {
            if (
              noCastNode?.kind === SK.AsExpression ||
              noCastNode?.kind === SK.TypeAssertionExpression
            ) {
              try {
                const castType = checker.getTypeAtLocation(noCastNode);
                if (castType && (castType.flags & TypeFlags.Any) !== 0) {
                  anyCheckExpr = noCastNode;
                }
              } catch {
                // Ignore optional cast type lookup failure.
              }
            } else if (
              node.parent?.kind === SK.ShorthandPropertyAssignment &&
              node.parent.name === node
            ) {
              try {
                const valSym = resolveValueSymbolAtNode(node);
                const valType = valSym ? checker.getTypeOfSymbol(valSym) : undefined;
                if (valType && (valType.flags & TypeFlags.Any) !== 0) {
                  anyCheckExpr = node;
                }
              } catch {
                // Ignore optional shorthand symbol lookup failure.
              }
            }
          }
          if (anyCheckExpr) {
            if (!isBenignExternalOrPureJsonAnyExpr(anyCheckExpr)) {
              const call = work.contextCall[i];
              const { targets: anyTargets, iterElemTargets } = resolveAllTargetTypes(call);
              for (const tCtx of anyTargets) {
                if (tCtx && (tCtx.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                  const forged = findForgedTargetCapability(tCtx, [], false, checker);
                  if (forged) {
                    applyStdlibUncalledHazard(forged, node);
                    break;
                  }
                }
              }
              if (!globalHazardAlreadyFired()) {
                for (const ie of iterElemTargets) {
                  if (ie.target && (ie.target.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                    const forged = findForgedTargetCapability(ie.target, [], false, checker);
                    if (forged) {
                      applyStdlibUncalledHazard(forged, node);
                      break;
                    }
                  }
                }
              }
            }
          } else if (
            types[i] &&
            (types[i].flags & TypeFlags.Never) !== 0 &&
            inner[i]?.kind !== SK.ArrayLiteralExpression &&
            inner[i]?.kind !== SK.CallExpression &&
            inner[i]?.kind !== SK.NewExpression
          ) {
            const call = work.contextCall[i];
            const { targets: nevTargets } = resolveAllTargetTypes(call);
            for (const tCtx of nevTargets) {
              if (
                tCtx &&
                (tCtx.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) === 0
              ) {
                const forged = findForgedTargetCapability(tCtx, [], false, checker);
                if (forged) {
                  applyStdlibUncalledHazard(forged, node);
                  break;
                }
              }
            }
          } else if (types[i] && (types[i].flags & SHAPED_OR_DEFERRED) !== 0) {
            const call = work.contextCall[i];
            let cachedAllTargets: ReturnType<typeof resolveAllTargetTypes> | null = null;
            const ensureAllTargets = () => {
              if (!cachedAllTargets) {
                cachedAllTargets = resolveAllTargetTypes(call);
              }
              return cachedAllTargets;
            };
            const uninstCtxType = getUninstantiatedSourceType(inner[i], types[i]);
            const ctxSrcHasGenCall = Boolean(
              typeHasGenericCallableSig(types[i], checker) ||
                (uninstCtxType && typeHasGenericCallableSig(uninstCtxType, checker)),
            );
            const rawCtxBridge = getSrcBridgeInfo(types[i], checker);
            const uninstBridge = uninstCtxType ? getSrcBridgeInfo(uninstCtxType, checker) : null;
            if (rawCtxBridge?.predHazard || uninstBridge?.predHazard) {
              applyStdlibUncalledHazard(
                (rawCtxBridge?.predHazard ?? uninstBridge?.predHazard)!,
                node,
              );
            } else if (rawCtxBridge !== null || ctxSrcHasGenCall) {
              const effBridge = rawCtxBridge ?? uninstBridge;
              const needsCtxGen =
                Boolean(effBridge && bridgeNeedsGeneralFlow(effBridge, inner[i]!)) ||
                ctxSrcHasGenCall;
              if (needsCtxGen || effBridge?.hasCallableCap) {
                const coveredByOuterObjLit =
                  !needsCtxGen && top !== node && top.kind === SK.ObjectLiteralExpression;
                let firstTCtx: AnyNode;
                if (!coveredByOuterObjLit) {
                  const {
                    targets: bridgeTargets,
                    iterElemTargets,
                    unwrapSrcPromise,
                  } = ensureAllTargets();
                  firstTCtx = bridgeTargets[0];
                  const srcCheckList: AnyNode[] = [];
                  if (unwrapSrcPromise) unwrapPromiseLike(types[i], srcCheckList);
                  else {
                    srcCheckList.push(types[i]);
                    if (uninstCtxType) srcCheckList.push(uninstCtxType);
                  }
                  for (const tCtx of bridgeTargets) {
                    if (globalHazardAlreadyFired()) break;
                    if (tCtx && (needsCtxGen || typeMayReachCustomCallApplyBind(tCtx, checker))) {
                      for (const sItem of srcCheckList) {
                        const propSk =
                          checkErasedFlowAt(sItem, tCtx, node) ??
                          (effBridge?.hasRepoPred
                            ? checkContextualPredTarget(tCtx, checker)
                            : null);
                        if (propSk) {
                          applyStdlibUncalledHazard(propSk, node);
                          break;
                        }
                      }
                    }
                  }
                  if (!globalHazardAlreadyFired() && iterElemTargets.length > 0) {
                    for (const ie of iterElemTargets) {
                      const elems: AnyNode[] = [];
                      collectIterableElementTypes(types[i], elems, ie.isAsync);
                      for (const et of elems) {
                        const haz = checkIterElemToTargetFlow(
                          et,
                          ie.target,
                          Boolean(effBridge?.hasRepoPred),
                          node,
                        );
                        if (haz) {
                          applyStdlibUncalledHazard(haz, node);
                          break;
                        }
                      }
                      if (globalHazardAlreadyFired()) break;
                    }
                  }
                }
                if (!globalHazardAlreadyFired()) {
                  if (call) {
                    if (top === node) {
                      const declParam = resolvedBaseCallParamType(call, node, checker);
                      if (
                        declParam &&
                        (needsCtxGen || typeMayReachCustomCallApplyBind(declParam, checker))
                      ) {
                        const callHasTsBody = resolvedCallHasTsBody(call, checker);
                        const callUnconstrained = resolvedCallBaseUnconstrainedTpIds(call, checker);
                        const declSk =
                          checkBaseParamErasedFlow(
                            types[i],
                            declParam,
                            firstTCtx,
                            node,
                            callHasTsBody,
                            callUnconstrained,
                          ) ??
                          (uninstCtxType
                            ? checkBaseParamErasedFlow(
                                uninstCtxType,
                                declParam,
                                firstTCtx,
                                node,
                                callHasTsBody,
                                callUnconstrained,
                              )
                            : null);
                        if (declSk) applyStdlibUncalledHazard(declSk, node);
                      }
                    } else if (top.kind !== SK.SpreadElement) {
                      checkNestedCallTopBaseParam(call, top);
                    }
                  } else if (work.contextJsx[i] && top.parent?.kind === SK.JsxExpression) {
                    const jsxAttrs = top.parent.parent?.parent;
                    const jsxElem = jsxAttrs?.parent;
                    if (
                      jsxAttrs?.kind === SK.JsxAttributes &&
                      (jsxElem?.kind === SK.JsxOpeningElement ||
                        jsxElem?.kind === SK.JsxSelfClosingElement)
                    ) {
                      checkNestedCallTopBaseParam(jsxElem, jsxAttrs);
                    }
                  }
                }
              }
            }
            if (
              !globalHazardAlreadyFired() &&
              (types[i].flags &
                (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
                0 &&
              !(
                call &&
                !(callHere.get(call) ?? true) &&
                hasUnresolvedExternalImportRoot(
                  call.kind === SK.TaggedTemplateExpression ? call.tag : call.expression,
                )
              )
            ) {
              const {
                targets: reexpTargets,
                iterElemTargets,
                unwrapSrcPromise,
              } = ensureAllTargets();
              const srcReexpList: { expr: AnyNode | null; sType: AnyNode }[] = [];
              if (unwrapSrcPromise) {
                const uVals: AnyNode[] = [];
                unwrapPromiseLike(types[i], uVals);
                for (const uv of uVals) {
                  srcReexpList.push({ expr: uv === types[i] ? inner[i]! : null, sType: uv });
                }
              } else {
                srcReexpList.push({ expr: inner[i]!, sType: types[i] });
                if (uninstCtxType) srcReexpList.push({ expr: inner[i]!, sType: uninstCtxType });
              }
              let reexpSk: StdlibSpecialKind | null = null;
              for (const tCtxReexp of reexpTargets) {
                for (const sr of srcReexpList) {
                  reexpSk = checkHiddenPropReexposure(sr.expr, sr.sType, tCtxReexp, node);
                  if (reexpSk) break;
                }
                if (reexpSk) break;
              }
              if (!reexpSk && iterElemTargets.length > 0) {
                for (const ie of iterElemTargets) {
                  const elems: AnyNode[] = [];
                  collectIterableElementTypes(types[i], elems, ie.isAsync);
                  for (const et of elems) {
                    reexpSk = checkIterElemToTargetFlow(et, ie.target, false, node);
                    if (reexpSk) break;
                  }
                  if (reexpSk) break;
                }
              }
              if (!reexpSk && call) {
                if (top === node) {
                  const declParam = resolvedBaseCallParamType(call, node, checker);
                  if (declParam && !reexpTargets.includes(declParam)) {
                    const callUnconstrained = resolvedCallBaseUnconstrainedTpIds(call, checker);
                    reexpSk =
                      checkHiddenPropReexposure(
                        inner[i]!,
                        types[i],
                        declParam,
                        node,
                        undefined,
                        callUnconstrained,
                      ) ??
                      (uninstCtxType
                        ? checkHiddenPropReexposure(
                            inner[i]!,
                            uninstCtxType,
                            declParam,
                            node,
                            undefined,
                            callUnconstrained,
                          )
                        : null);
                  }
                } else if (top.kind !== SK.SpreadElement) {
                  checkNestedCallTopBaseParam(call, top);
                }
              } else if (!reexpSk && work.contextJsx[i] && top.parent?.kind === SK.JsxExpression) {
                const jsxAttrs = top.parent.parent?.parent;
                const jsxElem = jsxAttrs?.parent;
                if (
                  jsxAttrs?.kind === SK.JsxAttributes &&
                  (jsxElem?.kind === SK.JsxOpeningElement ||
                    jsxElem?.kind === SK.JsxSelfClosingElement)
                ) {
                  checkNestedCallTopBaseParam(jsxElem, jsxAttrs);
                }
              }
              if (reexpSk) applyStdlibUncalledHazard(reexpSk, node);
            }
          }
        }
        if (exState.stringCode > 0) continue;
        const props = srcProps(types[i], checker);
        if (props.length === 0) continue;
        if (exState.contextBudget-- <= 0) {
          exState.partial = true;
          break;
        }
        exState.contexts++;
        let ctx: AnyNode;
        try {
          ctx = getNodeContextualType();
        } catch {
          exState.typeErrors++;
          exState.partial = true;
          continue;
        }
        if (!ctx && top !== node) ctx = topContext(top, checker);
        if (!ctx && work.contextCall[i]) {
          ctx = resolvedCallParamType(work.contextCall[i], top === node ? node : top, checker);
        }
        if (!ctx) continue;
        const line = at(node);
        if (ctx.flags & (TypeFlags.Any | TypeFlags.Unknown)) {
          const call = work.contextCall[i];
          const here = !work.contextJsx[i] && (call ? (callHere.get(call) ?? true) : true);
          if (here)
            for (const sym of props)
              for (const t of targetsOf(sym, checker).targets)
                typeOpens.push({ path: work.path, line, target: t, why: 'outside' });
          continue;
        }
        if (ctxOutside(ctx, checker)) platformMatch(types[i], ctx, checker, work.path, line);
        else {
          const call = work.contextCall[i];
          const declaredParam =
            call && top === node ? genericParameter(call, node, checker) : undefined;
          if (declaredParam && ctxOutside(declaredParam, checker))
            platformMatch(types[i], declaredParam, checker, work.path, line);
        }
      }
    }
    if (
      work.spreadCallArgs.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const sTypes = safeBatchTypes(
        checker,
        work.spreadCallArgs.map((s) => s.expr),
      );
      for (let i = 0; i < work.spreadCallArgs.length; i++) {
        const { expr, callNode } = work.spreadCallArgs[i]!;
        const sType = sTypes[i];
        if (!sType) continue;
        const sIsAny = (sType.flags & TypeFlags.Any) !== 0;
        const rawSBridge =
          !sIsAny && (sType.flags & SHAPED_OR_DEFERRED) !== 0
            ? getSrcBridgeInfo(sType, checker)
            : null;
        if (rawSBridge?.predHazard) {
          applyStdlibUncalledHazard(rawSBridge.predHazard, expr);
          continue;
        }
        if (sIsAny) {
          if (isBenignExternalOrPureJsonAnyExpr(expr)) continue;
        } else if (
          (sType.flags & SHAPED_OR_DEFERRED) === 0 ||
          isPurelyPrimitiveOrNullishType(sType, checker)
        ) {
          continue;
        }
        try {
          const sig = getResolvedSig(callNode, checker);
          if (!sig) continue;
          const baseSig = sig.getTarget?.() ?? sig;
          let spreadNode = expr;
          while (
            spreadNode.parent &&
            spreadNode.parent.kind !== SK.SpreadElement &&
            WRAPPERS.has(spreadNode.parent.kind)
          ) {
            spreadNode = spreadNode.parent;
          }
          if (spreadNode.parent?.kind === SK.SpreadElement) spreadNode = spreadNode.parent;
          const callArgsList = (callNode.arguments ?? []) as AnyNode[];
          const spreadArgIdx = callArgsList.indexOf(spreadNode);
          const hasEarlierSpread =
            spreadArgIdx > 0 &&
            callArgsList.slice(0, spreadArgIdx).some((a) => a.kind === SK.SpreadElement);
          const checkParamIndexWithElem = (
            elemType: AnyNode,
            pi: number,
            hasRepoPred: boolean,
          ): StdlibSpecialKind | null => {
            const pType = checker.getParameterType?.(sig, pi);
            const haz = checkIterElemToTargetFlow(elemType, pType, hasRepoPred, expr);
            if (haz) return haz;
            if (baseSig !== sig) {
              const declParam = checker.getParameterType?.(baseSig, pi);
              const bDecl = baseSig.declaration ?? sig.declaration;
              if (!(bDecl && isBuiltinLibOnly([bDecl]))) {
                const baseUnconstrainedIds = resolvedCallBaseUnconstrainedTpIds(callNode, checker);
                const declHaz =
                  checkBaseParamErasedFlow(
                    elemType,
                    declParam,
                    pType,
                    expr,
                    Boolean(bDecl && tsBodySigDeclKeys.has(`${bDecl.path}:${bDecl.index}`)),
                    baseUnconstrainedIds,
                  ) ??
                  (declParam && declParam !== pType
                    ? checkHiddenPropReexposure(
                        null,
                        elemType,
                        declParam,
                        expr,
                        undefined,
                        baseUnconstrainedIds,
                      )
                    : null);
                if (declHaz) return declHaz;
              }
              const elemSk = classifyStdlibType(elemType, false, checker);
              if (
                elemSk &&
                isStdlibRootKind(elemSk) &&
                declParam &&
                ((declParam.flags & TypeFlags.TypeParameter) !== 0 ||
                  !preservesStdlibRoot(declParam, elemSk, checker))
              ) {
                const callRet = checker.getTypeAtLocation(callNode);
                if (!callRet || !preservesStdlibRoot(callRet, elemSk, checker)) return elemSk;
              }
            }
            return null;
          };
          const sEff = effective(sType, checker);
          const sTupTarget = sEff?.getTarget?.();
          const sEffFlags = (sEff?.elementFlags ?? sTupTarget?.elementFlags ?? []) as number[];
          const sTupleHasRest = Boolean(
            sTupTarget?.hasRestElement || sEffFlags.some((ef) => (ef & 12) !== 0),
          );
          if (
            rawSBridge &&
            isTupleOrTupleRef(sEff) &&
            !sTupleHasRest &&
            !hasEarlierSpread &&
            spreadArgIdx >= 0
          ) {
            for (const bta of rawSBridge.bridgeTypeArgs) {
              const haz = checkParamIndexWithElem(
                bta.argType,
                spreadArgIdx + bta.index,
                rawSBridge.hasRepoPred,
              );
              if (haz) {
                applyStdlibUncalledHazard(haz, expr);
                break;
              }
            }
          } else {
            const elemTypes: AnyNode[] = [];
            if (sIsAny) {
              elemTypes.push(sType);
            } else {
              collectIterableElementTypes(sType, elemTypes, false);
              if (elemTypes.length === 0 && rawSBridge) {
                for (const bta of rawSBridge.bridgeTypeArgs) {
                  if (bta.argType && !elemTypes.some((x) => x.id === bta.argType.id))
                    elemTypes.push(bta.argType);
                }
                for (const bit of rawSBridge.bridgeIndexTypes) {
                  if (bit.valueType && !elemTypes.some((x) => x.id === bit.valueType.id))
                    elemTypes.push(bit.valueType);
                }
              }
            }
            const startPi = hasEarlierSpread || spreadArgIdx < 0 ? 0 : spreadArgIdx;
            const sigShape = getSigExpandedShape(sig, checker);
            const maxValidEnd =
              sigShape.tail !== undefined
                ? Math.max(sigShape.positional.length + 4, startPi + 4)
                : sigShape.positional.length;
            const endPi = Math.min(
              Math.max(sig.parameters?.length ?? 0, maxValidEnd),
              MAX_UNION_PARAMS,
            );
            let fired = false;
            for (
              let pi = startPi;
              pi <
                (sigShape.tail !== undefined
                  ? endPi
                  : Math.min(endPi, sigShape.positional.length)) && !fired;
              pi++
            ) {
              for (const et of elemTypes) {
                const haz = checkParamIndexWithElem(et, pi, rawSBridge?.hasRepoPred ?? false);
                if (haz) {
                  applyStdlibUncalledHazard(haz, expr);
                  fired = true;
                  break;
                }
              }
            }
          }
        } catch {
          // Ignore optional spread call parameter inspection failure.
        }
      }
    }
    if (
      work.forOfAssignNodes.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      for (const { lhs, rhs, isAwait } of work.forOfAssignNodes) {
        try {
          const rhsType = checker.getTypeAtLocation(rhs);
          if (!rhsType) continue;
          const rhsIsAny = (rhsType.flags & TypeFlags.Any) !== 0;
          const rawRBridge =
            !rhsIsAny && (rhsType.flags & SHAPED_OR_DEFERRED) !== 0
              ? getSrcBridgeInfo(rhsType, checker)
              : null;
          if (rawRBridge?.predHazard) {
            applyStdlibUncalledHazard(rawRBridge.predHazard, rhs);
            continue;
          }
          if (rhsIsAny) {
            if (isBenignExternalOrPureJsonAnyExpr(rhs)) continue;
          } else if (
            (rhsType.flags & SHAPED_OR_DEFERRED) === 0 ||
            isPurelyPrimitiveOrNullishType(rhsType, checker)
          ) {
            continue;
          }
          const lhsType = checker.getTypeAtLocation(lhs);
          const elemTypes: AnyNode[] = [];
          if (rhsIsAny) {
            elemTypes.push(rhsType);
          } else {
            collectIterableElementTypes(rhsType, elemTypes, isAwait);
            if (elemTypes.length === 0 && rawRBridge) {
              for (const bta of rawRBridge.bridgeTypeArgs) {
                if (bta.argType && !elemTypes.some((x) => x.id === bta.argType.id))
                  elemTypes.push(bta.argType);
              }
              for (const bit of rawRBridge.bridgeIndexTypes) {
                if (bit.valueType && !elemTypes.some((x) => x.id === bit.valueType.id))
                  elemTypes.push(bit.valueType);
              }
            }
          }
          const checkBindingPatFlow = (
            pat: AnyNode,
            srcElem: AnyNode,
            repoPred: boolean,
            bDepth = 0,
          ): StdlibSpecialKind | null => {
            if (!pat || !srcElem || bDepth > 6) return null;
            if (pat.kind === SK.ArrayBindingPattern) {
              const elems = (pat.elements ?? []) as AnyNode[];
              const srcIsTup = Boolean(srcElem.isTupleType?.() || isTupleOrTupleRef(srcElem));
              const tupArgs = srcIsTup
                ? ((checker.getTypeArguments?.(srcElem) ?? []) as AnyNode[])
                : [];
              const iterSub: AnyNode[] = [];
              if (!srcIsTup) collectIterableElementTypes(srcElem, iterSub, false);
              for (let ei = 0; ei < elems.length; ei++) {
                const be = elems[ei]!;
                if (be.kind !== SK.BindingElement || !be.name || be.dotDotDotToken) continue;
                const subSrcs = srcIsTup ? (tupArgs[ei] ? [tupArgs[ei]!] : []) : iterSub;
                for (const ss of subSrcs) {
                  const h = checkBindingPatFlow(be.name, ss, repoPred, bDepth + 1);
                  if (h) return h;
                }
              }
              return null;
            }
            if (pat.kind === SK.ObjectBindingPattern) {
              const sArms: AnyNode[] = [];
              stripNullishArms(srcElem, checker, sArms);
              for (const be of (pat.elements ?? []) as AnyNode[]) {
                if (be.kind !== SK.BindingElement || !be.name || be.dotDotDotToken) continue;
                const kTxt = staticKeyTextOfNode(be.propertyName ?? be.name);
                if (kTxt === undefined) continue;
                for (const sa of sArms) {
                  const pSym = getPropSymbolOfType(sa, kTxt, checker);
                  if (pSym) {
                    const spt = checker.getTypeOfSymbol(pSym);
                    if (spt) {
                      const h = checkBindingPatFlow(be.name, spt, repoPred, bDepth + 1);
                      if (h) return h;
                    }
                  } else if (checker.getIndexInfosOfType) {
                    for (const si of (checker.getIndexInfosOfType(sa) ?? []) as AnyNode[]) {
                      const kFlags = si?.keyType?.flags ?? 0;
                      const matchIdx =
                        (kFlags & TypeFlags.NumberLike) !== 0
                          ? isCanonicalNumericPropertyName(kTxt)
                          : (kFlags & TypeFlags.ESSymbolLike) !== 0
                            ? kTxt.startsWith('__@')
                            : !kTxt.startsWith('__@');
                      if (!matchIdx) continue;
                      const siv = si?.valueType ?? si?.type;
                      if (siv) {
                        const h = checkBindingPatFlow(be.name, siv, repoPred, bDepth + 1);
                        if (h) return h;
                      }
                    }
                  }
                }
              }
              return null;
            }
            const patType = checker.getTypeAtLocation(pat);
            return checkIterElemToTargetFlow(srcElem, patType, repoPred, rhs);
          };
          const lhsIsBindingPat =
            lhs.kind === SK.ArrayBindingPattern || lhs.kind === SK.ObjectBindingPattern;
          for (const et of elemTypes) {
            const haz =
              checkIterElemToTargetFlow(et, lhsType, rawRBridge?.hasRepoPred ?? false, rhs) ??
              (lhsIsBindingPat
                ? checkBindingPatFlow(lhs, et, rawRBridge?.hasRepoPred ?? false)
                : null);
            if (haz) {
              applyStdlibUncalledHazard(haz, rhs);
              break;
            }
          }
        } catch {
          // Ignore optional for-of target inspection failure.
        }
      }
    }
    if (work.jsxSpreadNodes.length > 0 && !buildPartialAlready && exState.stringCode === 0) {
      const jsTypes = safeBatchTypes(
        checker,
        work.jsxSpreadNodes.map((s) => s.expr),
      );
      for (let i = 0; i < work.jsxSpreadNodes.length; i++) {
        const { spreadNode, expr, jsxAttrs, jsxElem } = work.jsxSpreadNodes[i]!;
        const sType = jsTypes[i];
        if (!sType) continue;
        const sSk = classifyStdlibType(sType, false, checker);
        if (globalHazardAlreadyFired()) {
          if (sSk === 'eval') applyStdlibUncalledHazard('eval', expr);
          continue;
        }
        if (sSk) {
          applyStdlibUncalledHazard(sSk, expr);
          continue;
        }
        if (
          !jsxElem ||
          (jsxElem.kind !== SK.JsxOpeningElement && jsxElem.kind !== SK.JsxSelfClosingElement)
        ) {
          continue;
        }
        const isUnresolvedExtJsx = Boolean(
          jsxElem.tagName && hasUnresolvedExternalImportRoot(jsxElem.tagName),
        );
        const { instTargets, declParam } = resolveJsxPropsTargets(jsxElem, jsxAttrs);
        if ((sType.flags & TypeFlags.Any) !== 0) {
          if (!isBenignExternalOrPureJsonAnyExpr(expr)) {
            for (const pType of instTargets) {
              if (pType && (pType.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0) {
                const forged = findForgedTargetCapability(pType, [], false, checker);
                if (forged) {
                  applyStdlibUncalledHazard(forged, expr);
                  break;
                }
              }
            }
          }
          continue;
        }
        if ((sType.flags & SHAPED_OR_DEFERRED) === 0) continue;
        const rawSBridge = getSrcBridgeInfo(sType, checker);
        if (rawSBridge?.predHazard) {
          applyStdlibUncalledHazard(rawSBridge.predHazard, expr);
          continue;
        }
        if (rawSBridge !== null) {
          const needsGen = bridgeNeedsGeneralFlow(rawSBridge, expr);
          if (needsGen || rawSBridge.hasCallableCap) {
            for (const pType of instTargets) {
              if (pType && (needsGen || typeMayReachCustomCallApplyBind(pType, checker))) {
                const propSk =
                  checkErasedFlowAt(sType, pType, expr) ??
                  (rawSBridge.hasRepoPred ? checkContextualPredTarget(pType, checker) : null);
                if (propSk) {
                  applyStdlibUncalledHazard(propSk, expr);
                  break;
                }
              }
            }
            if (
              !globalHazardAlreadyFired() &&
              declParam &&
              (needsGen || typeMayReachCustomCallApplyBind(declParam, checker))
            ) {
              const declSk = checkBaseParamErasedFlow(
                sType,
                declParam,
                instTargets[0],
                expr,
                resolvedCallHasTsBody(jsxElem, checker),
                resolvedCallBaseUnconstrainedTpIds(jsxElem, checker),
              );
              if (declSk) applyStdlibUncalledHazard(declSk, expr);
            }
          }
        }
        if (
          !globalHazardAlreadyFired() &&
          !isUnresolvedExtJsx &&
          (sType.flags & (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
            0
        ) {
          const overwrittenAfter = computeOverwrittenAfterSpreadKeys(
            (jsxAttrs.properties ?? []) as AnyNode[],
            spreadNode,
            true,
          );
          let reexpSk: StdlibSpecialKind | null = null;
          for (const pType of instTargets) {
            reexpSk = checkHiddenPropReexposure(expr, sType, pType, expr, overwrittenAfter);
            if (reexpSk) break;
          }
          if (!reexpSk && declParam && !instTargets.includes(declParam)) {
            reexpSk = checkHiddenPropReexposure(
              expr,
              sType,
              declParam,
              expr,
              overwrittenAfter,
              resolvedCallBaseUnconstrainedTpIds(jsxElem, checker),
            );
          }
          if (reexpSk) applyStdlibUncalledHazard(reexpSk, expr);
        }
      }
    }
    if (
      work.evolvingCapExceededNode &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      applyStdlibUncalledHazard('stdlib-global-obj', work.evolvingCapExceededNode);
    }
    if (
      work.evolvingDeclNodes.length > 0 &&
      work.evolvingWriteCands.length > 0 &&
      work.evolvingReadNodes.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      try {
        const allIdents = [
          ...work.evolvingDeclNodes,
          ...work.evolvingWriteCands.map((w) => w.identNode),
          ...work.evolvingReadNodes,
        ];
        const rawSyms = checker.getSymbolAtLocation(allIdents) as AnyNode[];
        let symCursor = 0;
        const evolvingSyms = new Set<AnyNode>();
        for (let di = 0; di < work.evolvingDeclNodes.length; di++) {
          const dn = work.evolvingDeclNodes[di]!;
          const resolved = resolveValueSymbolAtNode(dn, rawSyms[symCursor++]);
          if (!resolved) {
            applyStdlibUncalledHazard('stdlib-global-obj', dn);
            break;
          }
          evolvingSyms.add(resolved);
        }
        if (!globalHazardAlreadyFired() && evolvingSyms.size > 0) {
          const MAX_PER_EVOLVING_SYM = 512;
          const bySym = new Map<AnyNode, { writes: EvolvingWriteCand[]; readNodes: AnyNode[] }>();
          for (let wi = 0; wi < work.evolvingWriteCands.length; wi++) {
            const wc = work.evolvingWriteCands[wi]!;
            const ws = resolveValueSymbolAtNode(wc.identNode, rawSyms[symCursor++]);
            if (!ws || !evolvingSyms.has(ws)) continue;
            let entry = bySym.get(ws);
            if (!entry) {
              entry = { writes: [], readNodes: [] };
              bySym.set(ws, entry);
            }
            if (entry.writes.length >= MAX_PER_EVOLVING_SYM) {
              applyStdlibUncalledHazard('stdlib-global-obj', wc.identNode);
              break;
            }
            entry.writes.push(wc);
          }
          if (!globalHazardAlreadyFired()) {
            for (let ri = 0; ri < work.evolvingReadNodes.length; ri++) {
              const rn = work.evolvingReadNodes[ri]!;
              const rs = resolveValueSymbolAtNode(rn, rawSyms[symCursor++]);
              if (!rs || !evolvingSyms.has(rs)) continue;
              const entry = bySym.get(rs);
              if (!entry) continue;
              if (entry.readNodes.length >= MAX_PER_EVOLVING_SYM) {
                applyStdlibUncalledHazard('stdlib-global-obj', rn);
                break;
              }
              entry.readNodes.push(rn);
            }
          }
          const stepAstExprForDestruct = (
            curExpr: AnyNode | null,
            step: EvolvingDestructStep,
          ): AnyNode | null => {
            const u = curExpr ? unwrapNoCast(curExpr) : null;
            if (!u) return null;
            if (step.kind === 'elem' && u.kind === SK.ArrayLiteralExpression) {
              const elems = (u.elements ?? []) as AnyNode[];
              for (let k = 0; k <= step.index && k < elems.length; k++) {
                if (elems[k]?.kind === SK.SpreadElement) return null;
              }
              const target = elems[step.index];
              return target && target.kind !== SK.OmittedExpression ? target : null;
            }
            if (step.kind === 'prop' && u.kind === SK.ObjectLiteralExpression) {
              const props = (u.properties ?? []) as AnyNode[];
              let matched: AnyNode | null = null;
              for (const pr of props) {
                if (pr.kind === SK.SpreadAssignment) return null;
                if (pr.kind === SK.PropertyAssignment) {
                  const nm = pr.name;
                  const ke =
                    nm?.kind === SK.ComputedPropertyName ? unwrapNoCast(nm.expression) : nm;
                  if (ke && String(ke.text ?? '') === step.key) matched = pr.initializer ?? null;
                } else if (
                  pr.kind === SK.ShorthandPropertyAssignment &&
                  String(pr.name?.text ?? '') === step.key
                ) {
                  matched = pr.name;
                }
              }
              return matched;
            }
            return null;
          };
          const extractDestructWriteSources = (
            w: EvolvingWriteCand,
            rootType: AnyNode,
            overflowRef?: { overflow: boolean },
          ): {
            sv: AnyNode;
            srcExpr: AnyNode | null;
            isRestArr: boolean;
            excludedKeys?: Set<string>;
          }[] => {
            let items: {
              sv: AnyNode;
              srcExpr: AnyNode | null;
              isRestArr: boolean;
              excludedKeys?: Set<string>;
            }[] = [];
            if (w.isForOfIter) {
              if ((rootType.flags & TypeFlags.Any) !== 0) {
                items.push({ sv: rootType, srcExpr: null, isRestArr: false });
              } else {
                const iterElems: AnyNode[] = [];
                collectIterableElementTypes(rootType, iterElems, Boolean(w.isAwait));
                for (const ie of iterElems) items.push({ sv: ie, srcExpr: null, isRestArr: false });
              }
            } else {
              items.push({
                sv: rootType,
                srcExpr: w.isSpread ? null : w.rhsExpr,
                isRestArr: false,
              });
            }
            for (const step of w.destructSteps ?? []) {
              const nextItems: typeof items = [];
              for (const cur of items) {
                if ((cur.sv.flags & TypeFlags.Any) !== 0) {
                  nextItems.push({ sv: cur.sv, srcExpr: null, isRestArr: false });
                  continue;
                }
                const arms: AnyNode[] = [];
                stripNullishArms(cur.sv, checker, arms);
                const steppedExpr = stepAstExprForDestruct(cur.srcExpr, step);
                for (const arm of arms) {
                  if (step.kind === 'elem') {
                    const armIsTup = Boolean(arm.isTupleType?.() || isTupleOrTupleRef(arm));
                    if (armIsTup) {
                      const tArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
                      if (step.index < tArgs.length && tArgs[step.index]) {
                        nextItems.push({
                          sv: tArgs[step.index]!,
                          srcExpr: steppedExpr,
                          isRestArr: false,
                        });
                      } else if (tArgs.length > 0 && arm.target?.hasRestElement) {
                        nextItems.push({
                          sv: tArgs[tArgs.length - 1]!,
                          srcExpr: null,
                          isRestArr: false,
                        });
                      }
                    } else {
                      const subElems: AnyNode[] = [];
                      collectIterableElementTypes(arm, subElems, false);
                      if (subElems.length === 0) {
                        const numSym = getPropSymbolOfType(arm, String(step.index), checker);
                        const numT = numSym ? checker.getTypeOfSymbol(numSym) : undefined;
                        if (numT) subElems.push(numT);
                        for (const si of (checker.getIndexInfosOfType?.(arm) ?? []) as AnyNode[]) {
                          const siv = si?.valueType ?? si?.type;
                          if (siv) subElems.push(siv);
                        }
                      }
                      for (const se of subElems) {
                        nextItems.push({ sv: se, srcExpr: steppedExpr, isRestArr: false });
                      }
                    }
                  } else if (step.kind === 'prop') {
                    const pSym = getPropSymbolOfType(arm, step.key, checker);
                    if (pSym) {
                      const pt = checker.getTypeOfSymbol(pSym);
                      if (pt) nextItems.push({ sv: pt, srcExpr: steppedExpr, isRestArr: false });
                    } else {
                      for (const si of (checker.getIndexInfosOfType?.(arm) ?? []) as AnyNode[]) {
                        const siv = si?.valueType ?? si?.type;
                        if (siv) nextItems.push({ sv: siv, srcExpr: null, isRestArr: false });
                      }
                    }
                  } else if (step.kind === 'rest-arr') {
                    const armIsTup = Boolean(arm.isTupleType?.() || isTupleOrTupleRef(arm));
                    if (armIsTup) {
                      const tArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
                      if (tArgs.length > 256) {
                        if (overflowRef) overflowRef.overflow = true;
                      } else {
                        for (let ti = step.startIndex; ti < tArgs.length; ti++) {
                          const ta = tArgs[ti];
                          if (ta) nextItems.push({ sv: ta, srcExpr: null, isRestArr: true });
                        }
                      }
                    } else {
                      const subElems: AnyNode[] = [];
                      collectIterableElementTypes(arm, subElems, false);
                      for (const se of subElems) {
                        nextItems.push({ sv: se, srcExpr: null, isRestArr: true });
                      }
                    }
                  } else if (step.kind === 'rest-obj') {
                    nextItems.push({
                      sv: arm,
                      srcExpr: null,
                      isRestArr: false,
                      excludedKeys:
                        step.excludedKeys.length > 0 ? new Set(step.excludedKeys) : undefined,
                    });
                  }
                }
              }
              items = nextItems;
            }
            if (w.isSpread) {
              const spreadOut: typeof items = [];
              for (const cur of items) {
                if ((cur.sv.flags & TypeFlags.Any) !== 0) {
                  spreadOut.push({ sv: cur.sv, srcExpr: null, isRestArr: false });
                } else {
                  const subElems: AnyNode[] = [];
                  collectIterableElementTypes(cur.sv, subElems, false);
                  for (const se of subElems) {
                    spreadOut.push({ sv: se, srcExpr: null, isRestArr: false });
                  }
                }
              }
              items = spreadOut;
            }
            return items;
          };
          for (const entry of bySym.values()) {
            if (globalHazardAlreadyFired()) break;
            if (entry.writes.length === 0 || entry.readNodes.length === 0) continue;
            const wTypes = safeBatchTypes(
              checker,
              entry.writes.map((w) => w.rhsExpr),
            );
            const overflowPerWrite = entry.writes.map(() => ({ overflow: false }));
            const extractedPerWrite = entry.writes.map((w, wi) =>
              wTypes[wi] ? extractDestructWriteSources(w, wTypes[wi], overflowPerWrite[wi]) : [],
            );
            const firstOverflowIdx = overflowPerWrite.findIndex((o) => o.overflow);
            if (firstOverflowIdx >= 0) {
              applyStdlibUncalledHazard(
                'stdlib-global-obj',
                entry.writes[firstOverflowIdx]!.rhsExpr,
              );
              break;
            }
            const hasNonPrimWrite = extractedPerWrite.some((items) =>
              items.some(({ sv }) => sv && !isPurelyPrimitiveOrNullishType(sv, checker)),
            );
            if (!hasNonPrimWrite) continue;
            const rTypes = safeBatchTypes(checker, entry.readNodes);
            const uniqueReadTypes: AnyNode[] = [];
            for (const rt of rTypes) {
              if (
                rt &&
                !isPurelyPrimitiveOrNullishType(rt, checker) &&
                !uniqueReadTypes.some(
                  (x) => x === rt || (typeof x.id === 'number' && x.id === rt.id),
                )
              ) {
                uniqueReadTypes.push(rt);
              }
            }
            if (uniqueReadTypes.length === 0) continue;
            const hasElemOrRestWrite = entry.writes.some(
              (w) => w.isElem || Boolean(w.destructSteps?.some((s) => s.kind === 'rest-arr')),
            );
            for (const rt of uniqueReadTypes) {
              if (globalHazardAlreadyFired()) break;
              const elemTargets: AnyNode[] = [];
              if (hasElemOrRestWrite) {
                collectIterableElementTypes(rt, elemTargets, false);
              }
              for (let wi = 0; wi < entry.writes.length; wi++) {
                if (globalHazardAlreadyFired()) break;
                const w = entry.writes[wi]!;
                const srcItems = extractedPerWrite[wi]!;
                for (const { sv, srcExpr, isRestArr, excludedKeys } of srcItems) {
                  const dTargets = w.isElem || isRestArr ? elemTargets : [rt];
                  if (dTargets.length === 0) continue;
                  const svSk = classifyStdlibType(sv, false, checker);
                  for (const dt of dTargets) {
                    if (svSk) {
                      if (!isStdlibRootKind(svSk) || !preservesStdlibRoot(dt, svSk, checker)) {
                        applyStdlibUncalledHazard(svSk, w.rhsExpr);
                        break;
                      }
                      continue;
                    }
                    if ((sv.flags & TypeFlags.Any) !== 0) {
                      if (
                        !isBenignExternalOrPureJsonAnyExpr(w.rhsExpr) &&
                        (dt.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0
                      ) {
                        const forged = findForgedTargetCapability(dt, [], false, checker);
                        if (forged) {
                          applyStdlibUncalledHazard(forged, w.rhsExpr);
                          break;
                        }
                      }
                      continue;
                    }
                    if ((sv.flags & SHAPED_OR_DEFERRED) === 0) continue;
                    const sBridge = getSrcBridgeInfo(sv, checker);
                    if (sBridge?.predHazard) {
                      applyStdlibUncalledHazard(sBridge.predHazard, w.rhsExpr);
                      break;
                    }
                    let haz: StdlibSpecialKind | null = null;
                    if (
                      sBridge !== null &&
                      (bridgeNeedsGeneralFlow(sBridge, srcExpr) ||
                        (sBridge.hasCallableCap && typeMayReachCustomCallApplyBind(dt, checker)))
                    ) {
                      haz =
                        checkErasedFlowAt(sv, dt, w.rhsExpr) ??
                        (sBridge.hasRepoPred ? checkContextualPredTarget(dt, checker) : null);
                    }
                    if (
                      !haz &&
                      (sv.flags &
                        (PURE_PRIMITIVE_OR_NULLISH_FLAGS | TypeFlags.Any | TypeFlags.Unknown)) ===
                        0
                    ) {
                      haz = checkHiddenPropReexposure(srcExpr, sv, dt, w.rhsExpr, excludedKeys);
                    }
                    if (haz) {
                      applyStdlibUncalledHazard(haz, w.rhsExpr);
                      break;
                    }
                  }
                  if (globalHazardAlreadyFired()) break;
                }
              }
            }
          }
        }
      } catch {
        applyStdlibUncalledHazard('stdlib-global-obj', work.evolvingDeclNodes[0]!);
      }
    }
    if (
      (work.defaultTypeParamNodes.length > 0 ||
        work.explicitTypeArgSites.length > 0 ||
        instCheckCallNodes.length > 0 ||
        work.jsxCompNodes.length > 0) &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const typeReferencesOuterTp = (
        givenT: AnyNode,
        substMap: Map<number, AnyNode>,
        rDepth = 0,
      ): boolean => {
        if (!givenT || rDepth > 5 || substMap.size === 0) return false;
        if ((givenT.flags & TypeFlags.TypeParameter) !== 0) return substMap.has(givenT.id);
        if (givenT.isSubstitutionType?.() || (givenT.flags & TypeFlags.Substitution) !== 0) {
          const bt = givenT.getBaseType?.();
          return bt ? typeReferencesOuterTp(bt, substMap, rDepth + 1) : false;
        }
        if (givenT.isConditionalType?.()) {
          return (
            typeReferencesOuterTp(givenT.getCheckType?.(), substMap, rDepth + 1) ||
            typeReferencesOuterTp(givenT.getExtendsType?.(), substMap, rDepth + 1) ||
            typeReferencesOuterTp(givenT.getTrueType?.(), substMap, rDepth + 1) ||
            typeReferencesOuterTp(givenT.getFalseType?.(), substMap, rDepth + 1)
          );
        }
        if ((givenT.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
          return typesOf(givenT).some((u) => typeReferencesOuterTp(u, substMap, rDepth + 1));
        }
        if ((givenT.flags & NON_SHAPED_DST_FLAGS) !== 0) return false;
        if ((givenT.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) return true;
        if (givenT.isTypeReference?.() || isTupleOrTupleRef(givenT)) {
          return ((checker.getTypeArguments?.(givenT) ?? []) as AnyNode[]).some((ia) =>
            typeReferencesOuterTp(ia, substMap, rDepth + 1),
          );
        }
        const gSymFlags = (givenT.getSymbol?.()?.flags ?? 0) as number;
        if ((gSymFlags & (SymbolFlags.Class | SymbolFlags.Interface)) !== 0) return false;
        return true;
      };
      const substHeritageTypeArg = (
        rawT: AnyNode,
        substMap: Map<number, AnyNode>,
        sDepth = 0,
      ): { candidates: AnyNode[]; exact: boolean } => {
        if (!rawT || sDepth > 6 || substMap.size === 0)
          return { candidates: rawT ? [rawT] : [], exact: true };
        if ((rawT.flags & TypeFlags.TypeParameter) !== 0) {
          const mapped = substMap.get(rawT.id);
          return mapped
            ? { candidates: [mapped], exact: true }
            : { candidates: [rawT], exact: true };
        }
        if (rawT.isSubstitutionType?.() || (rawT.flags & TypeFlags.Substitution) !== 0) {
          const bt = rawT.getBaseType?.();
          if (bt) return substHeritageTypeArg(bt, substMap, sDepth + 1);
        }
        if (rawT.isConditionalType?.()) {
          const rawCheck = rawT.getCheckType?.();
          const rawExt = rawT.getExtendsType?.();
          const rawTrue = rawT.getTrueType?.();
          const rawFalse = rawT.getFalseType?.();
          if (rawCheck && rawExt && rawTrue && rawFalse) {
            if ((rawCheck.flags & TypeFlags.TypeParameter) !== 0 && substMap.has(rawCheck.id)) {
              const subCheck = substMap.get(rawCheck.id)!;
              const subExt = substHeritageTypeArg(rawExt, substMap, sDepth + 1);
              if (subExt.exact && subExt.candidates.length === 1) {
                const extTarget = subExt.candidates[0]!;
                if ((subCheck.flags & TypeFlags.Union) !== 0) {
                  const uArms = typesOf(subCheck);
                  const outCands: AnyNode[] = [];
                  let allExact = true;
                  for (const uArm of uArms) {
                    const nextMap = new Map(substMap);
                    nextMap.set(rawCheck.id, uArm);
                    const holds = Boolean(checker.isTypeAssignableTo?.(uArm, extTarget));
                    const br = substHeritageTypeArg(
                      holds ? rawTrue : rawFalse,
                      nextMap,
                      sDepth + 1,
                    );
                    if (!br.exact) allExact = false;
                    for (const c of br.candidates) {
                      if (!outCands.some((x) => x.id === c.id)) outCands.push(c);
                    }
                  }
                  return { candidates: outCands, exact: allExact };
                }
                const holds = Boolean(checker.isTypeAssignableTo?.(subCheck, extTarget));
                return substHeritageTypeArg(holds ? rawTrue : rawFalse, substMap, sDepth + 1);
              }
            } else if (isTupleOrTupleRef(rawCheck) && isTupleOrTupleRef(rawExt)) {
              const cTup = (checker.getTypeArguments?.(rawCheck) ?? []) as AnyNode[];
              const eTup = (checker.getTypeArguments?.(rawExt) ?? []) as AnyNode[];
              if (cTup.length > 0 && cTup.length === eTup.length) {
                const subC = cTup.map((x) => substHeritageTypeArg(x, substMap, sDepth + 1));
                const subE = eTup.map((x) => substHeritageTypeArg(x, substMap, sDepth + 1));
                if (
                  subC.every((r) => r.exact && r.candidates.length === 1) &&
                  subE.every((r) => r.exact && r.candidates.length === 1)
                ) {
                  const holds = subC.every((r, idx) =>
                    Boolean(
                      checker.isTypeAssignableTo?.(r.candidates[0]!, subE[idx]!.candidates[0]!),
                    ),
                  );
                  return substHeritageTypeArg(holds ? rawTrue : rawFalse, substMap, sDepth + 1);
                }
              }
            }
          }
          return { candidates: [], exact: false };
        }
        if ((rawT.flags & NON_SHAPED_DST_FLAGS) !== 0) {
          return { candidates: [rawT], exact: true };
        }
        if ((rawT.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0) {
          return { candidates: [], exact: false };
        }
        if (rawT.isTypeReference?.() || isTupleOrTupleRef(rawT)) {
          const innerArgs = (checker.getTypeArguments?.(rawT) ?? []) as AnyNode[];
          if (innerArgs.some((ia) => typeReferencesOuterTp(ia, substMap, 0))) {
            return { candidates: [], exact: false };
          }
          return { candidates: [rawT], exact: true };
        }
        return { candidates: [rawT], exact: !typeReferencesOuterTp(rawT, substMap, 0) };
      };
      const checkInstantiatedHeritage = (
        rootArm: AnyNode,
        curSymRaw: AnyNode,
        curArgs: AnyNode[],
        siteNode: AnyNode,
        hDepth: number,
      ): void => {
        if (!curSymRaw || globalHazardAlreadyFired()) return;
        if (hDepth > 32) {
          applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
          return;
        }
        const curSym = resolveUnaliasedSym(curSymRaw);
        if (!curSym) return;
        const sDecls = (curSym.declarations ?? []) as AnyNode[];
        if (sDecls.length === 0 || isBuiltinLibOnly(sDecls)) return;
        const symId = typeof curSym.id === 'number' && curSym.id > 0 ? curSym.id : 0;
        if (symId > 0 && symHasHeritageCache.get(symId) === false) return;
        let sawHeritage = false;
        for (const h of sDecls) {
          if (!String(h.path).startsWith(`${VROOT}/`)) continue;
          const dNode = typeof h.resolve === 'function' ? h.resolve() : h;
          const hClauses = (dNode?.heritageClauses ?? []) as AnyNode[];
          if (hClauses.length === 0) continue;
          sawHeritage = true;
          const outerTps = (dNode.typeParameters ?? []) as AnyNode[];
          const substMap = new Map<number, AnyNode>();
          for (let i = 0; i < Math.min(outerTps.length, curArgs.length); i++) {
            const tpType = checker.getTypeAtLocation(outerTps[i]!);
            if (tpType && typeof tpType.id === 'number') substMap.set(tpType.id, curArgs[i]!);
          }
          for (const clause of hClauses) {
            for (const baseExpr of (clause.types ?? []) as AnyNode[]) {
              if (globalHazardAlreadyFired()) break;
              const baseRefT = checker.getTypeFromTypeNode(baseExpr);
              if (!baseRefT) continue;
              const baseSym = resolveUnaliasedSym(
                baseRefT.getTarget?.()?.getSymbol?.() ?? baseRefT.getSymbol?.(),
              );
              if (!baseSym) continue;
              const rawBaseArgs = (checker.getTypeArguments?.(baseRefT) ?? []) as AnyNode[];
              const baseTpDecls = collectConstrainedTpDeclsFromSym(baseSym);
              let anyInexact = false;
              const nextPrimaryArgs: AnyNode[] = [];
              const subResults: { candidates: AnyNode[]; exact: boolean }[] = [];
              for (let bi = 0; bi < rawBaseArgs.length; bi++) {
                const subRes = substHeritageTypeArg(rawBaseArgs[bi]!, substMap, 0);
                if (!subRes.exact) anyInexact = true;
                subResults.push(subRes);
                nextPrimaryArgs.push(subRes.candidates[0] ?? rawBaseArgs[bi]!);
              }
              const baseSib = baseTpDecls ? buildSiblingTpMap(baseTpDecls, nextPrimaryArgs) : null;
              if (baseTpDecls && baseSib) {
                for (let bi = 0; bi < rawBaseArgs.length; bi++) {
                  if (globalHazardAlreadyFired()) break;
                  if (bi >= baseTpDecls.length || !baseTpDecls[bi]?.constraint) continue;
                  let cType = checker.getTypeFromTypeNode(baseTpDecls[bi]!.constraint);
                  if (cType && (cType.flags & TypeFlags.TypeParameter) !== 0) {
                    const sibIdx = baseSib.sibTypes.indexOf(cType);
                    cType =
                      sibIdx >= 0 && nextPrimaryArgs[sibIdx]
                        ? nextPrimaryArgs[sibIdx]!
                        : effective(cType, checker);
                  }
                  for (const candArg of subResults[bi]!.candidates) {
                    checkTypeArgAgainstConstraint(candArg, cType, siteNode, baseSib.tpMap);
                  }
                }
              }
              if (anyInexact && baseTpDecls && checker.getDeclaredTypeOfSymbol) {
                const baseDeclType = checker.getDeclaredTypeOfSymbol(baseSym);
                if (baseDeclType) {
                  const baseUnconstrained = new Set<number>();
                  for (const hDecl of (baseSym.declarations ?? []) as AnyNode[]) {
                    if (!String(hDecl.path).startsWith(`${VROOT}/`)) continue;
                    const dn = typeof hDecl.resolve === 'function' ? hDecl.resolve() : hDecl;
                    for (const tpDecl of (dn?.typeParameters ?? []) as AnyNode[]) {
                      if (!tpDecl?.constraint) {
                        const tpT = checker.getTypeAtLocation(tpDecl);
                        if (tpT && typeof tpT.id === 'number') baseUnconstrained.add(tpT.id);
                      }
                    }
                  }
                  const baseIgn = baseUnconstrained.size > 0 ? baseUnconstrained : undefined;
                  const bHaz =
                    checkBaseParamErasedFlow(
                      rootArm,
                      baseDeclType,
                      undefined,
                      siteNode,
                      false,
                      baseIgn,
                    ) ??
                    checkHiddenPropReexposure(
                      null,
                      rootArm,
                      baseDeclType,
                      siteNode,
                      undefined,
                      baseIgn,
                    );
                  if (bHaz) applyStdlibUncalledHazard(bHaz, siteNode);
                }
              }
              checkInstantiatedHeritage(rootArm, baseSym, nextPrimaryArgs, siteNode, hDepth + 1);
            }
          }
        }
        if (symId > 0) symHasHeritageCache.set(symId, sawHeritage);
      };
      const checkInstantiatedTypeConstrainedArgs = (
        givenType: AnyNode | undefined,
        siteNode: AnyNode,
        depth = 0,
      ): void => {
        if (!givenType || globalHazardAlreadyFired()) return;
        if (depth > 64) {
          applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
          return;
        }
        if ((givenType.flags & SHAPED_OR_DEFERRED) === 0) return;
        const arms: AnyNode[] = [];
        stripNullishArms(givenType, checker, arms);
        for (const arm of arms) {
          if (globalHazardAlreadyFired()) break;
          if ((arm.flags & TypeFlags.Intersection) !== 0) {
            for (const part of typesOf(arm)) {
              checkInstantiatedTypeConstrainedArgs(part, siteNode, depth + 1);
            }
            continue;
          }
          if ((arm.flags & TypeFlags.Object) === 0) continue;
          const armId = typeof arm.id === 'number' ? arm.id : -1;
          if (armId >= 0) {
            if (checkedInstVisited.has(armId)) continue;
            checkedInstVisited.add(armId);
          }
          try {
            const aSym = resolveUnaliasedSym(arm.getSymbol?.());
            const isBuiltinSym = Boolean(
              aSym && isBuiltinLibOnly((aSym.declarations ?? []) as AnyNode[]),
            );
            const isRef = Boolean(arm.isTypeReference?.());
            const isTup = isTupleOrTupleRef(arm);
            let instArgs: AnyNode[] = [];
            if (isRef || isTup) {
              instArgs = (checker.getTypeArguments?.(arm) ?? []) as AnyNode[];
            }
            if (isRef) {
              const tSym = resolveUnaliasedSym(arm.getTarget?.()?.getSymbol?.() ?? aSym);
              const tpDecls = collectConstrainedTpDeclsFromSym(tSym);
              if (tpDecls && instArgs.length > 0) {
                validateArgsAgainstTpDecls(instArgs, tpDecls, siteNode);
              }
              if (!isBuiltinSym && tSym) {
                checkInstantiatedHeritage(arm, tSym, instArgs, siteNode, 0);
              }
            }
            if (instArgs.length > 64) {
              applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
              continue;
            }
            for (let ai = 0; ai < instArgs.length; ai++) {
              checkInstantiatedTypeConstrainedArgs(instArgs[ai], siteNode, depth + 1);
            }
            if ((arm.aliasTypeArguments?.length ?? 0) > 0) {
              const aliasArgs = (arm.getAliasTypeArguments?.() ?? []) as AnyNode[];
              if (aliasArgs.length > 64) {
                applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                continue;
              }
              for (let ai = 0; ai < aliasArgs.length; ai++) {
                checkInstantiatedTypeConstrainedArgs(aliasArgs[ai], siteNode, depth + 1);
              }
            }
            const sFlags = (aSym?.flags ?? 0) as number;
            const aDecls = aSym ? ((aSym.declarations ?? []) as AnyNode[]) : [];
            const isInEnclosingGeneric =
              aDecls.length > 0 &&
              aDecls.some((h) => enclosingGenericContainerKeys.has(`${h.path}:${h.index}`));
            const inspectProps =
              !aSym ||
              (!isBuiltinSym && (isRef || isInEnclosingGeneric)) ||
              (sFlags & (SymbolFlags.TypeLiteral | SymbolFlags.ObjectLiteral)) !== 0;
            if (inspectProps && checker.getIndexInfosOfType) {
              for (const idxInfo of (checker.getIndexInfosOfType(arm) ?? []) as AnyNode[]) {
                const iv = idxInfo?.valueType ?? idxInfo?.type;
                if (iv && (iv.flags & SHAPED_OR_DEFERRED) !== 0) {
                  checkInstantiatedTypeConstrainedArgs(iv, siteNode, depth + 1);
                }
              }
            }
            if (
              !isBuiltinSym &&
              !isTup &&
              !checker.isArrayType?.(arm) &&
              (!aSym ||
                (sFlags &
                  (SymbolFlags.Function |
                    SymbolFlags.Method |
                    SymbolFlags.Signature |
                    SymbolFlags.TypeLiteral |
                    SymbolFlags.ObjectLiteral)) !==
                  0 ||
                ((isRef || isInEnclosingGeneric) &&
                  (sFlags & (SymbolFlags.Interface | SymbolFlags.Class)) !== 0))
            ) {
              const isPureIfaceOrLit =
                Boolean(aSym) &&
                (sFlags & (SymbolFlags.Interface | SymbolFlags.TypeLiteral)) !== 0 &&
                (sFlags & ~(SymbolFlags.Interface | SymbolFlags.TypeLiteral)) === 0 &&
                aDecls.length > 0;
              if (
                !(
                  isPureIfaceOrLit &&
                  aDecls.every((h) => nonCallContainerKeys.has(`${h.path}:${h.index}`))
                )
              ) {
                const rawCSigs = (checker.getSignaturesOfType(arm, SignatureKind.Call) ??
                  []) as AnyNode[];
                if (rawCSigs.length > 32) {
                  applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                  continue;
                }
                for (const cSig of rawCSigs) {
                  const sRet = checker.getReturnTypeOfSignature(cSig);
                  if (sRet && (sRet.flags & SHAPED_OR_DEFERRED) !== 0) {
                    checkInstantiatedTypeConstrainedArgs(sRet, siteNode, depth + 1);
                  }
                }
              }
              if (
                !(
                  isPureIfaceOrLit &&
                  aDecls.every((h) => nonCtorContainerKeys.has(`${h.path}:${h.index}`))
                )
              ) {
                const rawNSigs = (checker.getSignaturesOfType(arm, SignatureKind.Construct) ??
                  []) as AnyNode[];
                if (rawNSigs.length > 32) {
                  applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                  continue;
                }
                for (const nSig of rawNSigs) {
                  const nRet = checker.getReturnTypeOfSignature(nSig);
                  if (nRet && (nRet.flags & SHAPED_OR_DEFERRED) !== 0) {
                    checkInstantiatedTypeConstrainedArgs(nRet, siteNode, depth + 1);
                  }
                }
              }
            }
            if (inspectProps) {
              const candProps = ((checker.getPropertiesOfType(arm) ?? []) as AnyNode[]).filter(
                (pSym) => {
                  const pf = (pSym.flags ?? 0) as number;
                  if (
                    (pf & (SymbolFlags.Method | SymbolFlags.Function | SymbolFlags.Signature)) !==
                    0
                  ) {
                    return false;
                  }
                  return !isBuiltinLibOnly((pSym.declarations ?? []) as AnyNode[]);
                },
              );
              if (candProps.length > 1024) {
                applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
                continue;
              }
              if (candProps.length > 0) {
                const pTypes = safeBatchSymbolTypes(checker, candProps);
                for (const pt of pTypes) {
                  if (pt && (pt.flags & SHAPED_OR_DEFERRED) !== 0) {
                    checkInstantiatedTypeConstrainedArgs(pt, siteNode, depth + 1);
                  }
                }
              }
            }
          } catch {
            // Ignore optional instantiated generic inspection failure.
          }
        }
      };
      for (const tpNode of work.defaultTypeParamNodes) {
        if (globalHazardAlreadyFired()) break;
        try {
          const defNode = tpNode.defaultType ?? tpNode.default;
          if (!defNode) continue;
          const defType = checker.getTypeFromTypeNode(defNode);
          const constraintType = checker.getTypeFromTypeNode(tpNode.constraint);
          checkTypeArgAgainstConstraint(defType, constraintType, defNode);
        } catch {
          // Ignore optional default type-parameter inspection failure.
        }
      }
      for (const site of work.explicitTypeArgSites) {
        if (globalHazardAlreadyFired()) break;
        try {
          if (exState.repoHasConstrainedTypeParams) {
            const resolvedSiteType =
              site.kind === SK.TypeReference ||
              site.kind === SK.ImportType ||
              site.kind === SK.TypeQuery ||
              (site.kind === SK.ExpressionWithTypeArguments &&
                site.parent?.kind === SK.HeritageClause)
                ? checker.getTypeFromTypeNode(site)
                : checker.getTypeAtLocation(site);
            checkInstantiatedTypeConstrainedArgs(resolvedSiteType, site, 0);
            if (globalHazardAlreadyFired()) break;
          }
          let tpDecls: AnyNode[] | null = null;
          if (site.kind === SK.TypeReference) {
            const qNode =
              site.typeName?.kind === SK.QualifiedName ? site.typeName.right : site.typeName;
            tpDecls = qNode
              ? collectConstrainedTpDeclsFromSym(checker.getSymbolAtLocation(qNode))
              : null;
          } else if (site.kind === SK.ImportType) {
            const qNode =
              site.qualifier?.kind === SK.QualifiedName
                ? site.qualifier.right
                : (site.qualifier ?? site);
            tpDecls = collectConstrainedTpDeclsFromSym(checker.getSymbolAtLocation(qNode));
          } else if (site.kind === SK.TypeQuery) {
            const qNode =
              site.exprName?.kind === SK.QualifiedName ? site.exprName.right : site.exprName;
            const qSym = qNode ? checker.getSymbolAtLocation(qNode) : undefined;
            tpDecls = collectConstrainedTpDeclsFromSym(qSym);
            if (!tpDecls && qSym) {
              const qType = checker.getTypeOfSymbol(qSym);
              if (qType) {
                for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
                  for (const sig of (checker.getSignaturesOfType(qType, sigKind) ??
                    []) as AnyNode[]) {
                    tpDecls =
                      extractTpDeclsFromSigDecl(sig?.getTarget?.()?.declaration) ??
                      extractTpDeclsFromSigDecl(sig?.declaration);
                    if (tpDecls) break;
                  }
                  if (tpDecls) break;
                }
              }
            }
          } else {
            const rawTarget =
              site.kind === SK.JsxOpeningElement || site.kind === SK.JsxSelfClosingElement
                ? site.tagName
                : site.kind === SK.TaggedTemplateExpression
                  ? site.tag
                  : site.expression;
            const symTarget = unwrap(rawTarget);
            const symLookupNode =
              symTarget?.kind === SK.PropertyAccessExpression && symTarget.name
                ? symTarget.name
                : symTarget;
            tpDecls = symLookupNode
              ? collectConstrainedTpDeclsFromSym(checker.getSymbolAtLocation(symLookupNode))
              : null;
            if (
              !tpDecls &&
              (site.kind === SK.CallExpression ||
                site.kind === SK.NewExpression ||
                site.kind === SK.TaggedTemplateExpression ||
                site.kind === SK.JsxOpeningElement ||
                site.kind === SK.JsxSelfClosingElement)
            ) {
              const rSig = getResolvedSig(site, checker);
              const bSig = rSig?.getTarget?.() ?? rSig;
              tpDecls =
                extractTpDeclsFromSigDecl(bSig?.declaration) ??
                extractTpDeclsFromSigDecl(rSig?.declaration);
            }
            if (!tpDecls && symTarget) {
              const calleeType = checker.getTypeAtLocation(symTarget);
              if (calleeType) {
                for (const sigKind of [SignatureKind.Call, SignatureKind.Construct]) {
                  for (const sig of (checker.getSignaturesOfType(calleeType, sigKind) ??
                    []) as AnyNode[]) {
                    tpDecls =
                      extractTpDeclsFromSigDecl(sig?.getTarget?.()?.declaration) ??
                      extractTpDeclsFromSigDecl(sig?.declaration);
                    if (tpDecls) break;
                  }
                  if (tpDecls) break;
                }
              }
            }
          }
          if (!tpDecls) continue;
          const typeArgNodes = (site.typeArguments ?? []) as AnyNode[];
          const argTypes = typeArgNodes.map((n) => checker.getTypeFromTypeNode(n));
          validateArgsAgainstTpDecls(argTypes, tpDecls, site, typeArgNodes);
          if (typeArgNodes.length < tpDecls.length) {
            const hasTrailingConstrained = tpDecls
              .slice(typeArgNodes.length)
              .some((tp) => Boolean(tp?.constraint));
            if (hasTrailingConstrained) {
              const instSiteType =
                site.kind === SK.TypeReference ||
                site.kind === SK.ImportType ||
                site.kind === SK.TypeQuery
                  ? checker.getTypeFromTypeNode(site)
                  : checker.getTypeAtLocation(site);
              let instArgs = instSiteType
                ? ((checker.getTypeArguments?.(instSiteType) ?? []) as AnyNode[])
                : [];
              if (
                instArgs.length <= typeArgNodes.length &&
                (site.kind === SK.CallExpression ||
                  site.kind === SK.NewExpression ||
                  site.kind === SK.TaggedTemplateExpression ||
                  site.kind === SK.JsxOpeningElement ||
                  site.kind === SK.JsxSelfClosingElement)
              ) {
                instArgs = (getResolvedSig(site, checker)?.typeArguments ?? []) as AnyNode[];
              }
              if (instArgs.length > typeArgNodes.length) {
                validateArgsAgainstTpDecls(instArgs, tpDecls, site);
              }
            }
          }
        } catch {
          // Ignore optional explicit type-argument inspection failure.
        }
      }
      const checkInferredConstrainedCallSigArgs = (cSite: AnyNode): void => {
        if (globalHazardAlreadyFired() || (cSite.typeArguments?.length ?? 0) > 0) return;
        try {
          const sig = getResolvedSig(cSite, checker);
          const baseSig = sig?.getTarget?.() ?? sig;
          if (!sig || !baseSig || baseSig === sig) return;
          const tpDecls =
            extractTpDeclsFromSigDecl(baseSig.declaration) ??
            extractTpDeclsFromSigDecl(sig.declaration);
          if (!tpDecls) return;
          const sigArgs = (sig.typeArguments ?? []) as AnyNode[];
          if (sigArgs.length > 0) {
            validateArgsAgainstTpDecls(sigArgs, tpDecls, cSite);
            return;
          }
          const allTpIds = new Set<number>();
          const tpById = new Map<number, AnyNode>();
          for (const tpDecl of tpDecls) {
            const tpType = checker.getTypeAtLocation(tpDecl);
            if (tpType && typeof tpType.id === 'number') allTpIds.add(tpType.id);
            if (!tpDecl?.constraint) continue;
            const cType = checker.getTypeFromTypeNode(tpDecl.constraint);
            if (tpType && typeof tpType.id === 'number' && cType) tpById.set(tpType.id, cType);
          }
          if (tpById.size === 0) return;
          const matched = new Map<number, AnyNode[]>();
          const visitedPairs = new Set<string>();
          const walkTpBind = (
            instT: AnyNode | undefined,
            baseT: AnyNode | undefined,
            depth: number,
          ): void => {
            if (
              !instT ||
              !baseT ||
              depth > 8 ||
              globalHazardAlreadyFired() ||
              isPurelyPrimitiveOrNullishType(baseT, checker)
            )
              return;
            if ((baseT.flags & TypeFlags.TypeParameter) !== 0) {
              if (allTpIds.has(baseT.id)) {
                const arr = matched.get(baseT.id) ?? [];
                if (!arr.some((x) => x === instT || x.id === instT.id)) arr.push(instT);
                matched.set(baseT.id, arr);
              }
              return;
            }
            const iid = typeof instT.id === 'number' ? instT.id : -1;
            const bid = typeof baseT.id === 'number' ? baseT.id : -1;
            if (iid >= 0 && bid >= 0) {
              const pk = `${iid}:${bid}`;
              if (visitedPairs.has(pk)) return;
              visitedPairs.add(pk);
            }
            if (
              (instT.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0 &&
              (baseT.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0
            ) {
              const iParts = typesOf(instT);
              const bParts = typesOf(baseT);
              if (iParts.length === bParts.length && iParts.length <= 16) {
                for (let k = 0; k < iParts.length; k++) walkTpBind(iParts[k], bParts[k], depth + 1);
              }
              return;
            }
            if ((instT.flags & TypeFlags.Object) === 0 || (baseT.flags & TypeFlags.Object) === 0)
              return;
            const bSym = baseT.getSymbol?.();
            const bIsBuiltinOrTup =
              isTupleOrTupleRef(baseT) ||
              Boolean(
                bSym &&
                  isBuiltinLibOnly((bSym.declarations ?? []) as AnyNode[]) &&
                  ((bSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0,
              );
            if (
              (instT.isTypeReference?.() || isTupleOrTupleRef(instT)) &&
              (baseT.isTypeReference?.() || isTupleOrTupleRef(baseT))
            ) {
              const ia = (checker.getTypeArguments?.(instT) ?? []) as AnyNode[];
              const ba = (checker.getTypeArguments?.(baseT) ?? []) as AnyNode[];
              if (ia.length === ba.length && ia.length <= 16) {
                for (let k = 0; k < ia.length; k++) walkTpBind(ia[k], ba[k], depth + 1);
              }
            }
            if (bIsBuiltinOrTup) return;
            if (typeHasCallOrConstruct(baseT, checker)) {
              for (const sk of [SignatureKind.Call, SignatureKind.Construct]) {
                const iSigs = (checker.getSignaturesOfType(instT, sk) ?? []) as AnyNode[];
                const bSigs = (checker.getSignaturesOfType(baseT, sk) ?? []) as AnyNode[];
                if (iSigs.length > 0 && iSigs.length === bSigs.length && iSigs.length <= 8) {
                  for (let si = 0; si < iSigs.length; si++) {
                    walkTpBind(
                      checker.getReturnTypeOfSignature(iSigs[si]!),
                      checker.getReturnTypeOfSignature(bSigs[si]!),
                      depth + 1,
                    );
                    const ip = getExpandedSignatureParamTypes(iSigs[si]!, checker);
                    const bp = getExpandedSignatureParamTypes(bSigs[si]!, checker);
                    if (
                      !ip.overflow &&
                      !bp.overflow &&
                      ip.types.length === bp.types.length &&
                      ip.types.length <= 16
                    ) {
                      for (let pi = 0; pi < ip.types.length; pi++)
                        walkTpBind(ip.types[pi], bp.types[pi], depth + 1);
                    }
                  }
                }
              }
            }
            const bProps = (checker.getPropertiesOfType(baseT) ?? []) as AnyNode[];
            if (bProps.length <= 32) {
              for (const bp of bProps) {
                if (isBuiltinLibOnly((bp.declarations ?? []) as AnyNode[])) continue;
                const ip = getPropSymbolOfType(instT, String(bp.name), checker);
                if (ip)
                  walkTpBind(checker.getTypeOfSymbol(ip), checker.getTypeOfSymbol(bp), depth + 1);
              }
            }
          };
          walkTpBind(
            checker.getReturnTypeOfSignature(sig),
            checker.getReturnTypeOfSignature(baseSig),
            0,
          );
          const iExp = getExpandedSignatureParamTypes(sig, checker);
          const bExp = getExpandedSignatureParamTypes(baseSig, checker);
          if (
            !iExp.overflow &&
            !bExp.overflow &&
            iExp.types.length === bExp.types.length &&
            iExp.types.length <= 16
          ) {
            for (let pi = 0; pi < iExp.types.length; pi++)
              walkTpBind(iExp.types[pi], bExp.types[pi], 0);
          }
          const matchedTpMap = new Map<number, AnyNode>();
          for (const [tpId, arr] of matched) {
            if (arr.length > 0 && arr[0]) matchedTpMap.set(tpId, arr[0]);
          }
          const substMapArg = matchedTpMap.size > 0 ? matchedTpMap : null;
          for (const [tpId, cType] of tpById) {
            const effCType =
              substMapArg &&
              (cType.flags & TypeFlags.TypeParameter) !== 0 &&
              substMapArg.has(cType.id)
                ? substMapArg.get(cType.id)!
                : cType;
            for (const boundArg of matched.get(tpId) ?? []) {
              checkTypeArgAgainstConstraint(boundArg, effCType, cSite, substMapArg);
            }
          }
        } catch {
          // Ignore optional inferred constrained call signature inspection failure.
        }
      };
      if (
        exState.repoHasConstrainedTypeParams &&
        instCheckCallNodes.length > 0 &&
        !globalHazardAlreadyFired()
      ) {
        const callRetTypes = safeBatchTypes(checker, instCheckCallNodes);
        for (let ci = 0; ci < instCheckCallNodes.length; ci++) {
          if (globalHazardAlreadyFired()) break;
          checkInstantiatedTypeConstrainedArgs(callRetTypes[ci], instCheckCallNodes[ci]!, 0);
          if (!globalHazardAlreadyFired()) {
            checkInferredConstrainedCallSigArgs(instCheckCallNodes[ci]!);
          }
        }
      }
      if (
        exState.repoHasConstrainedTypeParams &&
        work.jsxCompNodes.length > 0 &&
        !globalHazardAlreadyFired()
      ) {
        const filteredJsx = work.jsxCompNodes.filter(
          (jn) => !hasUnresolvedExternalImportRoot(jn.tagName),
        );
        if (filteredJsx.length > 0) {
          const tagPairs = filteredJsx.map((jn) => calleeName(jn.tagName));
          const namedTags = tagPairs.filter((n): n is AnyNode => n !== undefined);
          const tagSyms =
            namedTags.length > 0 ? (checker.getSymbolAtLocation(namedTags) as AnyNode[]) : [];
          const candJsx: AnyNode[] = [];
          for (let ji = 0, jk = 0; ji < filteredJsx.length; ji++) {
            const jn = filteredJsx[ji]!;
            const tSym = tagPairs[ji] ? tagSyms[jk++] : undefined;
            if (tSym) {
              if (isBuiltinLibOnly((tSym.declarations ?? []) as AnyNode[])) continue;
              const r = targetsOf(tSym, checker);
              if (
                !r.unanalysed &&
                !symbolHasGenericDecl(tSym) &&
                ((r.how === 'resolved' &&
                  !r.targets.some((tid) => potentiallyGenericDeclIds.has(tid))) ||
                  (r.how === 'unresolved' && isUnresolvedExternalImportSym(tSym)))
              ) {
                continue;
              }
            }
            candJsx.push(jn);
          }
          if (candJsx.length > 0) {
            const jsxExprNodes = candJsx.map((jn) =>
              jn.kind === SK.JsxOpeningElement && jn.parent?.kind === SK.JsxElement
                ? jn.parent
                : jn,
            );
            const jsxExprTypes = safeBatchTypes(checker, jsxExprNodes);
            for (let ci = 0; ci < candJsx.length; ci++) {
              if (globalHazardAlreadyFired()) break;
              const jn = candJsx[ci]!;
              try {
                const jsxSig = getResolvedSig(jn, checker);
                if (jsxSig) {
                  const sigRet = checker.getReturnTypeOfSignature(jsxSig);
                  checkInstantiatedTypeConstrainedArgs(sigRet, jn, 0);
                }
              } catch {
                // Ignore optional JSX signature return-type inspection failure.
              }
              if (globalHazardAlreadyFired()) break;
              checkInstantiatedTypeConstrainedArgs(jsxExprTypes[ci], jn, 0);
              if (!globalHazardAlreadyFired()) {
                checkInferredConstrainedCallSigArgs(jn);
              }
            }
          }
        }
      }
    }
    if (
      (genericUnionCandCalls.length > 0 ||
        work.jsxCompNodes.length > 0 ||
        work.elemAccessUnionNodes.length > 0 ||
        work.inKeywordNodes.length > 0) &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      if (genericUnionCandCalls.length > 0 && !globalHazardAlreadyFired()) {
        const gCallRetTypes = safeBatchTypes(checker, genericUnionCandCalls);
        for (let gi = 0; gi < genericUnionCandCalls.length; gi++) {
          if (globalHazardAlreadyFired()) break;
          const cSite = genericUnionCandCalls[gi]!;
          try {
            const sig = getResolvedSig(cSite, checker);
            const baseSig = sig?.getTarget?.() ?? sig;
            const retT =
              gCallRetTypes[gi] ?? (sig ? checker.getReturnTypeOfSignature(sig) : undefined);
            const fastGenericSite = Boolean(
              (cSite.typeArguments?.length ?? 0) > 0 ||
                (sig && baseSig !== sig) ||
                (sig && (baseSig?.typeParameters?.length ?? 0) > 0) ||
                (cSite.kind === SK.NewExpression &&
                  retT?.isTypeReference?.() &&
                  (checker.getTypeArguments?.(retT)?.length ?? 0) > 0),
            );
            const calleeExpr =
              cSite.kind === SK.TaggedTemplateExpression
                ? unwrap(cSite.tag)
                : unwrap(cSite.expression);
            const calleeTargetNode = calleeExpr
              ? (calleeName(calleeExpr) ?? calleeExpr)
              : undefined;
            const calleeSym = calleeTargetNode
              ? checker.getSymbolAtLocation(calleeTargetNode)
              : undefined;
            const calleeType = calleeExpr ? checker.getTypeAtLocation(calleeExpr) : undefined;
            const hasOverloadedGenericCallee = (): boolean => {
              if (calleeSym && symbolHasGenericDecl(calleeSym)) return true;
              if (calleeType && typeHasGenericCallableSig(calleeType, checker)) return true;
              const rawDeclH = sig?.declaration ?? baseSig?.declaration;
              const declN = rawDeclH
                ? typeof rawDeclH.resolve === 'function'
                  ? rawDeclH.resolve()
                  : rawDeclH
                : undefined;
              if (!declN || declN.body) return false;
              if (declN.kind === SK.MethodSignature) {
                const mSym = checker.getSymbolAtLocation(declN);
                if (mSym && symbolHasGenericDecl(mSym)) return true;
              }
              if (declN.kind === SK.FunctionDeclaration && declN.parent?.statements) {
                const sSym = checker.getSymbolAtLocation(declN);
                if (sSym && symbolHasGenericDecl(sSym)) return true;
                const fnName =
                  nameOf(declN) ?? (hasModifier(declN, SK.DefaultKeyword) ? 'default' : undefined);
                return ((declN.parent.statements ?? []) as AnyNode[]).some(
                  (st) =>
                    st.kind === SK.FunctionDeclaration &&
                    (st.typeParameters?.length ?? 0) > 0 &&
                    (nameOf(st) ?? (hasModifier(st, SK.DefaultKeyword) ? 'default' : undefined)) ===
                      fnName,
                );
              }
              if (
                declN.kind === SK.MethodDeclaration &&
                (declN.parent?.kind === SK.ClassDeclaration ||
                  declN.parent?.kind === SK.ClassExpression)
              ) {
                const isStaticM = hasModifier(declN, SK.StaticKeyword);
                const dKey = staticMemberKeyName(declN);
                return ((declN.parent.members ?? []) as AnyNode[]).some((m) => {
                  if (m.kind !== SK.MethodDeclaration || (m.typeParameters?.length ?? 0) === 0)
                    return false;
                  if (hasModifier(m, SK.StaticKeyword) !== isStaticM) return false;
                  const mKey = staticMemberKeyName(m);
                  return dKey === undefined || mKey === undefined || mKey === dKey;
                });
              }
              return false;
            };
            const isGenericSite = fastGenericSite || hasOverloadedGenericCallee();
            if (!isGenericSite) continue;
            const rawSigDeclH = sig?.declaration ?? baseSig?.declaration;
            const sigDeclN = rawSigDeclH
              ? typeof rawSigDeclH.resolve === 'function'
                ? rawSigDeclH.resolve()
                : rawSigDeclH
              : undefined;
            if (sig && !sigDeclN?.body) {
              const implSigs: AnyNode[] = [];
              const pushImplSig = (cand: AnyNode | undefined): void => {
                if (!cand || cand === sig || cand === baseSig) return;
                if (
                  !implSigs.some(
                    (x) => x === cand || (typeof x.id === 'number' && x.id === cand.id),
                  )
                ) {
                  implSigs.push(cand);
                }
              };
              const collectImplSigsFromExpr = (
                exprNode: AnyNode | undefined,
                symDepth: number,
                seenSymIds: Set<number>,
              ): void => {
                if (!exprNode || symDepth > 4) return;
                const initU = unwrap(exprNode);
                if (!initU) return;
                if (
                  (initU.kind === SK.ArrowFunction || initU.kind === SK.FunctionExpression) &&
                  checker.getSignatureFromDeclaration
                ) {
                  pushImplSig(checker.getSignatureFromDeclaration(initU));
                  return;
                }
                if (
                  (initU.kind === SK.PropertyAccessExpression ||
                    initU.kind === SK.ElementAccessExpression) &&
                  initU.expression
                ) {
                  const recvT = checker.getTypeAtLocation(initU.expression);
                  if (initU.kind === SK.PropertyAccessExpression) {
                    const mKey =
                      initU.name?.kind === SK.Identifier ||
                      initU.name?.kind === SK.PrivateIdentifier
                        ? String(initU.name.text)
                        : undefined;
                    if (mKey !== undefined)
                      collectMemberImplSigsFromRecvType(recvT, mKey, symDepth, seenSymIds);
                  } else {
                    const mKey =
                      constEvalComputedKey(initU.argumentExpression) ??
                      staticKeyTextOfNode(initU.argumentExpression);
                    if (mKey !== undefined) {
                      collectMemberImplSigsFromRecvType(recvT, mKey, symDepth, seenSymIds);
                    } else if (initU.argumentExpression) {
                      const dom = analyzeComputedKeyDomain(initU.argumentExpression, checker);
                      for (const ek of dom.exactKeys) {
                        collectMemberImplSigsFromRecvType(recvT, ek, symDepth, seenSymIds);
                      }
                    }
                  }
                  return;
                }
                if (initU.kind === SK.Identifier) {
                  collectImplSigsFromSym(
                    checker.getSymbolAtLocation(initU),
                    symDepth + 1,
                    seenSymIds,
                  );
                  return;
                }
                try {
                  const initT = checker.getTypeAtLocation(initU);
                  if (!initT) return;
                  const callSigs = (checker.getSignaturesOfType(initT, SignatureKind.Call) ??
                    []) as AnyNode[];
                  const acceptSingleDeclaredSig =
                    callSigs.length === 1 &&
                    !isBuiltinLibOnly((initT.getSymbol?.()?.declarations ?? []) as AnyNode[]);
                  for (const candSig of callSigs) {
                    const cdh = candSig?.declaration;
                    const cdn = cdh
                      ? typeof cdh.resolve === 'function'
                        ? cdh.resolve()
                        : cdh
                      : undefined;
                    if (cdn?.body || acceptSingleDeclaredSig) pushImplSig(candSig);
                  }
                } catch {
                  // Ignore optional expression initializer sig extraction failure.
                }
              };
              const collectImplSigsFromSym = (
                rawSym: AnyNode | undefined,
                symDepth = 0,
                seenSymIds = new Set<number>(),
              ): void => {
                if (!rawSym || symDepth > 4) return;
                const sidRaw = typeof rawSym.id === 'number' ? rawSym.id : -1;
                if (sidRaw >= 0) {
                  if (seenSymIds.has(sidRaw)) return;
                  seenSymIds.add(sidRaw);
                }
                const rSym = resolveUnaliasedSym(rawSym);
                if (!rSym) return;
                for (const dh of (rSym.declarations ?? []) as AnyNode[]) {
                  const dn = typeof dh?.resolve === 'function' ? dh.resolve() : dh;
                  if (!dn) continue;
                  if (dn.body && checker.getSignatureFromDeclaration) {
                    pushImplSig(checker.getSignatureFromDeclaration(dn));
                  } else if (
                    (dn.kind === SK.VariableDeclaration ||
                      dn.kind === SK.PropertyDeclaration ||
                      dn.kind === SK.Parameter ||
                      dn.kind === SK.PropertyAssignment) &&
                    dn.initializer &&
                    !isTypeOnlyDeclNode(dn)
                  ) {
                    collectImplSigsFromExpr(dn.initializer, symDepth, seenSymIds);
                  } else if (
                    dn.kind === SK.ShorthandPropertyAssignment &&
                    checker.getShorthandAssignmentValueSymbol
                  ) {
                    const vSym = checker.getShorthandAssignmentValueSymbol(dn);
                    if (vSym) collectImplSigsFromSym(vSym, symDepth + 1, seenSymIds);
                  } else if (dn.kind === SK.BindingElement) {
                    const propKey =
                      staticKeyTextOfNode(dn.propertyName ?? dn.name) ??
                      (dn.propertyName?.kind === SK.ComputedPropertyName
                        ? constEvalComputedKey(dn.propertyName.expression)
                        : undefined);
                    if (propKey !== undefined) {
                      if (dn.parent?.kind === SK.ObjectBindingPattern) {
                        try {
                          const patT = checker.getTypeAtLocation(dn.parent);
                          if (patT)
                            collectMemberImplSigsFromRecvType(patT, propKey, symDepth, seenSymIds);
                        } catch {
                          // Fall through to initializer ancestor walk.
                        }
                      }
                      let bAnc = dn.parent;
                      for (let bd = 0; bAnc && bd < 6; bd++) {
                        if (
                          (bAnc.kind === SK.VariableDeclaration || bAnc.kind === SK.Parameter) &&
                          bAnc.initializer
                        ) {
                          collectMemberImplSigsFromRecvType(
                            checker.getTypeAtLocation(bAnc.initializer),
                            propKey,
                            symDepth,
                            seenSymIds,
                          );
                          break;
                        }
                        bAnc = bAnc.parent;
                      }
                    }
                  }
                }
              };
              const collectMemberImplSigsFromRecvType = (
                recvType: AnyNode | undefined,
                memberKey: string,
                symDepth = 0,
                seenSymIds = new Set<number>(),
              ): void => {
                if (
                  !recvType ||
                  symDepth > 4 ||
                  (recvType.flags &
                    (TypeFlags.Object | TypeFlags.Intersection | TypeFlags.Union)) ===
                    0
                ) {
                  return;
                }
                const seedClasses: AnyNode[] = [];
                const pushSeedClsNode = (dn: AnyNode | undefined): void => {
                  if (
                    dn &&
                    (dn.kind === SK.ClassDeclaration || dn.kind === SK.ClassExpression) &&
                    !seedClasses.includes(dn)
                  ) {
                    seedClasses.push(dn);
                  }
                };
                const visitedTypeIds = new Set<number>();
                const visitT = (t: AnyNode | undefined, d = 0): void => {
                  if (!t || d > 4) return;
                  if ((t.flags & (TypeFlags.Union | TypeFlags.Intersection)) !== 0) {
                    for (const p of typesOf(t)) visitT(p, d + 1);
                    return;
                  }
                  if ((t.flags & TypeFlags.Object) === 0) return;
                  const tid = typeof t.id === 'number' ? t.id : -1;
                  if (tid >= 0) {
                    if (visitedTypeIds.has(tid) || visitedTypeIds.size >= 64) return;
                    visitedTypeIds.add(tid);
                  }
                  const sym = resolveUnaliasedSym(t.getSymbol?.());
                  if (sym && !isBuiltinLibOnly((sym.declarations ?? []) as AnyNode[])) {
                    for (const dh of (sym.declarations ?? []) as AnyNode[]) {
                      pushSeedClsNode(typeof dh.resolve === 'function' ? dh.resolve() : dh);
                    }
                  }
                  if (t.isTypeReference?.()) {
                    const tgt = t.getTarget?.();
                    const tSym = tgt ? resolveUnaliasedSym(tgt.getSymbol?.()) : undefined;
                    for (const dh of (tSym?.declarations ?? []) as AnyNode[]) {
                      pushSeedClsNode(typeof dh.resolve === 'function' ? dh.resolve() : dh);
                    }
                  }
                  for (const cs of (checker.getSignaturesOfType(t, SignatureKind.Construct) ??
                    []) as AnyNode[]) {
                    const cdh = cs?.declaration;
                    const cd = cdh
                      ? typeof cdh.resolve === 'function'
                        ? cdh.resolve()
                        : cdh
                      : undefined;
                    pushSeedClsNode(cd?.kind === SK.Constructor ? cd.parent : cd);
                  }
                  if (t.isClassOrInterface?.() && checker.getBaseTypes) {
                    try {
                      for (const bt of (checker.getBaseTypes(t) ?? []) as AnyNode[]) {
                        visitT(bt, d + 1);
                      }
                    } catch {
                      // Ignore optional base type traversal failure.
                    }
                  }
                };
                visitT(recvType);
                const mp = getPropSymbolOfType(recvType, memberKey, checker);
                if (mp?.parent) {
                  const pSym = resolveUnaliasedSym(mp.parent);
                  for (const dh of (pSym?.declarations ?? []) as AnyNode[]) {
                    pushSeedClsNode(typeof dh?.resolve === 'function' ? dh.resolve() : dh);
                  }
                }
                if (seedClasses.length > 0) {
                  const mImpls = collectInheritedMethodImplSigs(
                    seedClasses,
                    memberKey,
                    false,
                    collectOwnerTpMap(recvType, checker),
                  );
                  for (const mi of mImpls.sigs) pushImplSig(mi.sig);
                  const sImpls = collectInheritedMethodImplSigs(seedClasses, memberKey, true, null);
                  for (const si of sImpls.sigs) pushImplSig(si.sig);
                  if (mImpls.overflow || sImpls.overflow) {
                    applyStdlibUncalledHazard('stdlib-global-obj', cSite);
                  }
                }
                if (mp) collectImplSigsFromSym(mp, symDepth + 1, seenSymIds);
              };
              if (calleeSym) {
                collectImplSigsFromSym(calleeSym);
                collectImplSigsFromSym(resolveUnaliasedSym(calleeSym));
              }
              if (
                calleeExpr?.kind === SK.PropertyAccessExpression ||
                calleeExpr?.kind === SK.ElementAccessExpression
              ) {
                const mKey =
                  calleeExpr.kind === SK.PropertyAccessExpression
                    ? calleeExpr.name?.kind === SK.Identifier ||
                      calleeExpr.name?.kind === SK.PrivateIdentifier
                      ? String(calleeExpr.name.text)
                      : undefined
                    : (constEvalComputedKey(calleeExpr.argumentExpression) ??
                      staticKeyTextOfNode(calleeExpr.argumentExpression));
                if (calleeExpr.expression) {
                  const cRecvT = checker.getTypeAtLocation(calleeExpr.expression);
                  if (mKey !== undefined) {
                    collectMemberImplSigsFromRecvType(cRecvT, mKey);
                  } else if (
                    calleeExpr.kind === SK.ElementAccessExpression &&
                    calleeExpr.argumentExpression
                  ) {
                    const dom = analyzeComputedKeyDomain(calleeExpr.argumentExpression, checker);
                    for (const ek of dom.exactKeys) {
                      collectMemberImplSigsFromRecvType(cRecvT, ek);
                    }
                  }
                }
              }
              if (sigDeclN) {
                collectImplSigsFromSym(checker.getSymbolAtLocation(sigDeclN));
              }
              if (calleeType) {
                const skKind =
                  cSite.kind === SK.NewExpression ? SignatureKind.Construct : SignatureKind.Call;
                for (const candSig of (checker.getSignaturesOfType(calleeType, skKind) ??
                  []) as AnyNode[]) {
                  const cdh = candSig?.declaration;
                  const cdn = cdh
                    ? typeof cdh.resolve === 'function'
                      ? cdh.resolve()
                      : cdh
                    : undefined;
                  if (cdn?.body) pushImplSig(candSig);
                }
              }
              let hitOverloadHaz = false;
              for (const implSig of implSigs) {
                const ovSk =
                  checkSigPairAt(sig, implSig, cSite) ??
                  (baseSig && baseSig !== sig ? checkSigPairAt(baseSig, implSig, cSite) : null);
                if (ovSk) {
                  applyStdlibUncalledHazard(ovSk, cSite);
                  hitOverloadHaz = true;
                  break;
                }
              }
              if (hitOverloadHaz || globalHazardAlreadyFired()) continue;
            }
            const overflowRef = { overflow: false };
            const unionTargets: AnyNode[] = [];
            collectNestedUnionTargets(retT, unionTargets, true, overflowRef);
            if (sig) {
              const sigShape = getSigExpandedShape(sig, checker);
              const baseShape = baseSig ? getSigExpandedShape(baseSig, checker) : null;
              const thisSym = sig.getThisParameter?.();
              if (thisSym) {
                const thisT = checker.getTypeOfSymbol(thisSym);
                const bThisSym = baseSig?.getThisParameter?.();
                const bThisT = bThisSym ? checker.getTypeOfSymbol(bThisSym) : undefined;
                if (thisT) {
                  collectCallableParamUnionTargets(
                    thisT,
                    unionTargets,
                    overflowRef,
                    Boolean(bThisT && typeContainsAnyTp(bThisT)),
                  );
                }
              }
              if (sigShape.overflow || (baseShape && baseShape.overflow)) {
                overflowRef.overflow = true;
              } else {
                const seenInstParamIds = new Set<number>();
                const baseRestMut = Boolean(
                  baseShape?.restContainer && typeContainsAnyTp(baseShape.restContainer),
                );
                for (let pi = 0; pi < sigShape.positional.length; pi++) {
                  const pType = sigShape.positional[pi]!;
                  if (typeof pType.id === 'number') seenInstParamIds.add(pType.id);
                  const bPt = baseShape
                    ? slotParamAtOrTail(baseSig, baseShape, pi, checker)
                    : undefined;
                  collectCallableParamUnionTargets(
                    pType,
                    unionTargets,
                    overflowRef,
                    Boolean(
                      (bPt && typeContainsAnyTp(bPt)) ||
                        (baseShape && pi >= baseShape.positional.length && baseRestMut),
                    ),
                  );
                }
                if (sigShape.tail !== undefined) {
                  if (typeof sigShape.tail.id === 'number') seenInstParamIds.add(sigShape.tail.id);
                  const bTail = baseShape
                    ? (slotParamAtOrTail(baseSig, baseShape, sigShape.positional.length, checker) ??
                      baseShape.tail)
                    : undefined;
                  collectCallableParamUnionTargets(
                    sigShape.tail,
                    unionTargets,
                    overflowRef,
                    Boolean((bTail && typeContainsAnyTp(bTail)) || baseRestMut),
                  );
                }
                for (const ft of sigShape.flatTypes) {
                  if (typeof ft.id === 'number' && seenInstParamIds.has(ft.id)) continue;
                  collectCallableParamUnionTargets(ft, unionTargets, overflowRef, baseRestMut);
                }
                if (sig.hasRestParameter) {
                  const rawArgCount =
                    cSite.kind === SK.TaggedTemplateExpression
                      ? 1 + ((cSite.template?.templateSpans ?? []) as AnyNode[]).length
                      : ((cSite.arguments ?? []) as AnyNode[]).length;
                  if (sigShape.tail !== undefined) {
                    if (rawArgCount > MAX_UNION_PARAMS) {
                      overflowRef.overflow = true;
                    } else if (sigShape.tailIsDeferred) {
                      for (let pi = sigShape.positional.length; pi < rawArgCount; pi++) {
                        const pType = checker.getParameterType?.(sig, pi);
                        const bPt = baseShape
                          ? slotParamAtOrTail(baseSig, baseShape, pi, checker)
                          : undefined;
                        if (pType) {
                          collectCallableParamUnionTargets(
                            pType,
                            unionTargets,
                            overflowRef,
                            Boolean(bPt && typeContainsAnyTp(bPt)),
                          );
                        }
                      }
                    }
                  }
                }
              }
            }
            if (
              unionTargets.length === 0 &&
              retT &&
              (retT.flags & TypeFlags.Object) !== 0 &&
              (retT.aliasTypeArguments?.length ?? 0) > 0 &&
              computeDstReexposureCand(retT).hasDirectForged
            ) {
              unionTargets.push(retT);
            }
            if (overflowRef.overflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', cSite);
              continue;
            }
            if (unionTargets.length === 0) continue;
            const leaves: {
              expr: AnyNode | null;
              sType: AnyNode;
              overwrittenKeys?: ReadonlySet<string>;
            }[] = [];
            const sigDeclForAssign = baseSig?.declaration ?? sig?.declaration;
            const calleeExprName =
              cSite.kind === SK.CallExpression ? calleeName(cSite.expression) : undefined;
            const calleeSymForAssign = calleeExprName
              ? checker.getSymbolAtLocation(calleeExprName)
              : undefined;
            const isBuiltinObjAssign =
              cSite.kind === SK.CallExpression &&
              (classifyStdlibHandle(sigDeclForAssign) === 'object-assign' ||
                classifyStdlibSymbol(calleeSymForAssign, checker) === 'object-assign');
            const unpackCalleeChainLeaves = (
              calleeExpr: AnyNode | undefined,
              chainDepth = 0,
              curSig?: AnyNode,
            ): void => {
              if (!calleeExpr) return;
              if (chainDepth > MAX_UNION_TRAVERSAL_DEPTH || leaves.length >= MAX_UNION_LEAVES) {
                overflowRef.overflow = true;
                return;
              }
              const uc = unwrapNoCast(calleeExpr) ?? calleeExpr;
              if (
                uc.kind === SK.PropertyAccessExpression ||
                uc.kind === SK.ElementAccessExpression
              ) {
                const recv = uc.expression;
                if (recv) {
                  if (recv.kind === SK.SuperKeyword) {
                    unpackConcreteInputLeaves(
                      null,
                      checker.getTypeAtLocation(recv),
                      leaves,
                      overflowRef,
                    );
                    const { selfType } = resolveSuperReceiverType(recv);
                    if (selfType) unpackConcreteInputLeaves(null, selfType, leaves, overflowRef);
                  } else {
                    const recvType = checker.getTypeAtLocation(recv);
                    const recvSym = recvType?.getSymbol?.();
                    const sigDeclH = curSig?.declaration ?? curSig?.getTarget?.()?.declaration;
                    const isStaticBuiltinRecv = Boolean(
                      sigDeclH &&
                        isBuiltinLibOnly([sigDeclH]) &&
                        recvType &&
                        recvSym &&
                        isBuiltinLibOnly((recvSym.declarations ?? []) as AnyNode[]) &&
                        ((recvSym.flags ?? 0) & SymbolFlags.TypeLiteral) === 0 &&
                        isUnparameterizedBuiltinInterface(recvType, checker),
                    );
                    const recvValSym = !isStaticBuiltinRecv
                      ? (resolveValueSymbolAtNode(recv) ?? recvSym)
                      : undefined;
                    const isPlainModuleNsRecv = Boolean(
                      recvValSym &&
                        ((recvValSym.flags ?? 0) &
                          (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) !==
                          0 &&
                        !curSig?.getThisParameter?.(),
                    );
                    if (!isStaticBuiltinRecv && !isPlainModuleNsRecv) {
                      unpackConcreteInputLeaves(recv, recvType, leaves, overflowRef);
                    }
                    unpackCalleeChainLeaves(recv, chainDepth + 1, undefined);
                  }
                }
              } else if (uc.kind === SK.CallExpression || uc.kind === SK.NewExpression) {
                const innerSig = getResolvedSig(uc, checker);
                const innerBaseSig = innerSig?.getTarget?.() ?? innerSig;
                unpackCalleeChainLeaves(uc.expression, chainDepth + 1, innerBaseSig);
                for (const outerArg of (uc.arguments ?? []) as AnyNode[]) {
                  const isSp = outerArg.kind === SK.SpreadElement;
                  const argExpr = isSp ? outerArg.expression : outerArg;
                  if (argExpr) {
                    unpackConcreteInputLeaves(
                      isSp ? null : argExpr,
                      checker.getTypeAtLocation(argExpr),
                      leaves,
                      overflowRef,
                    );
                  }
                }
                appendCapturedConcreteLeaves(innerBaseSig, leaves, overflowRef);
              } else if (uc.kind === SK.TaggedTemplateExpression) {
                const innerSig = getResolvedSig(uc, checker);
                const innerBaseSig = innerSig?.getTarget?.() ?? innerSig;
                unpackCalleeChainLeaves(uc.tag, chainDepth + 1, innerBaseSig);
                for (const sp of (uc.template?.templateSpans ?? []) as AnyNode[]) {
                  if (sp.expression) {
                    unpackConcreteInputLeaves(
                      sp.expression,
                      checker.getTypeAtLocation(sp.expression),
                      leaves,
                      overflowRef,
                    );
                  }
                }
                appendCapturedConcreteLeaves(innerBaseSig, leaves, overflowRef);
              } else if (uc.kind === SK.AwaitExpression && uc.expression) {
                unpackCalleeChainLeaves(uc.expression, chainDepth + 1, curSig);
              }
            };
            const rawCalleeExpr =
              cSite.kind === SK.TaggedTemplateExpression ? cSite.tag : cSite.expression;
            const uCallee = rawCalleeExpr ? unwrap(rawCalleeExpr) : undefined;
            if (
              (cSite.kind === SK.CallExpression ||
                cSite.kind === SK.NewExpression ||
                cSite.kind === SK.TaggedTemplateExpression) &&
              uCallee
            ) {
              unpackCalleeChainLeaves(uCallee, 0, baseSig ?? sig);
            }
            if (cSite.kind === SK.TaggedTemplateExpression) {
              for (const sp of (cSite.template?.templateSpans ?? []) as AnyNode[]) {
                if (sp.expression) {
                  unpackConcreteInputLeaves(
                    sp.expression,
                    checker.getTypeAtLocation(sp.expression),
                    leaves,
                    overflowRef,
                  );
                }
              }
            } else {
              const callArgs = (cSite.arguments ?? []) as AnyNode[];
              if (isBuiltinObjAssign) {
                for (let ai = 0; ai < callArgs.length; ai++) {
                  const rawArg = callArgs[ai]!;
                  let laterKeys: Set<string> | undefined;
                  for (let aj = ai + 1; aj < callArgs.length; aj++) {
                    const uj = unwrapNoCast(callArgs[aj]!);
                    if (!uj || uj.kind !== SK.ObjectLiteralExpression) continue;
                    const objProps = (uj.properties ?? []) as AnyNode[];
                    let startIdx = 0;
                    for (let p = objProps.length - 1; p >= 0; p--) {
                      if (objProps[p]!.kind === SK.SpreadAssignment) {
                        startIdx = p + 1;
                        break;
                      }
                    }
                    for (let p = startIdx; p < objProps.length; p++) {
                      const kTxt = extractClosedOwnKeyFromProp(objProps[p]!, true);
                      if (kTxt !== undefined) {
                        if (!laterKeys) laterKeys = new Set<string>();
                        laterKeys.add(kTxt);
                      }
                    }
                  }
                  const isSp = rawArg.kind === SK.SpreadElement;
                  const argExpr = isSp ? rawArg.expression : rawArg;
                  if (!argExpr) continue;
                  const argT = checker.getTypeAtLocation(argExpr);
                  if (!argT || isPurelyPrimitiveOrNullishType(argT, checker)) continue;
                  if (isSp) {
                    const spElems: AnyNode[] = [];
                    if ((argT.flags & TypeFlags.Any) !== 0) spElems.push(argT);
                    else collectIterableElementTypes(argT, spElems, false);
                    for (const elT of spElems) {
                      if (!elT || isPurelyPrimitiveOrNullishType(elT, checker)) continue;
                      leaves.push({ expr: null, sType: elT, overwrittenKeys: laterKeys });
                    }
                  } else {
                    const cores: AnyNode[] = [];
                    stripOuterNullishOnly(argT, cores);
                    for (const ct of cores) {
                      if (!isPurelyPrimitiveOrNullishType(ct, checker)) {
                        leaves.push({ expr: rawArg, sType: ct, overwrittenKeys: laterKeys });
                      }
                    }
                  }
                }
              } else {
                for (const rawArg of callArgs) {
                  const isSp = rawArg.kind === SK.SpreadElement;
                  const argExpr = isSp ? rawArg.expression : rawArg;
                  if (argExpr) {
                    unpackConcreteInputLeaves(
                      isSp ? null : argExpr,
                      checker.getTypeAtLocation(argExpr),
                      leaves,
                      overflowRef,
                    );
                  }
                }
              }
            }
            appendCapturedConcreteLeaves(baseSig, leaves, overflowRef);
            if (overflowRef.overflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', cSite);
              continue;
            }
            if (leaves.length > 0) {
              checkLeavesAgainstUnionTargets(leaves, unionTargets, cSite);
            }
            if (!globalHazardAlreadyFired() && unionTargets.length > 0) {
              checkMultiArmUnionTargetsSelfConsistent(unionTargets, cSite);
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', cSite);
          }
        }
      }
      if (work.jsxCompNodes.length > 0 && !globalHazardAlreadyFired()) {
        for (const jn of work.jsxCompNodes) {
          if (globalHazardAlreadyFired()) break;
          if (!jn.tagName || hasUnresolvedExternalImportRoot(jn.tagName)) continue;
          try {
            const jsxAttrs = jn.attributes;
            if (!jsxAttrs) continue;
            const sig = getResolvedSig(jn, checker);
            const baseSig = sig?.getTarget?.() ?? sig;
            const { instTargets, declParam } = resolveJsxPropsTargets(jn, jsxAttrs);
            const isGenericJsx = Boolean(
              (jn.typeArguments?.length ?? 0) > 0 ||
                (sig && baseSig !== sig) ||
                (sig && (baseSig?.typeParameters?.length ?? 0) > 0) ||
                (declParam && instTargets[0] && declParam !== instTargets[0]),
            );
            if (!isGenericJsx) continue;
            const rawJsxSigDeclH = sig?.declaration ?? baseSig?.declaration;
            const jsxSigDeclN = rawJsxSigDeclH
              ? typeof rawJsxSigDeclH.resolve === 'function'
                ? rawJsxSigDeclH.resolve()
                : rawJsxSigDeclH
              : undefined;
            if (sig && !jsxSigDeclN?.body) {
              const tagTarget = calleeName(jn.tagName) ?? unwrap(jn.tagName);
              const tagSym = tagTarget
                ? resolveUnaliasedSym(checker.getSymbolAtLocation(tagTarget))
                : undefined;
              const jsxImplSigs: AnyNode[] = [];
              if (tagSym) {
                for (const dh of (tagSym.declarations ?? []) as AnyNode[]) {
                  const dn = typeof dh?.resolve === 'function' ? dh.resolve() : dh;
                  const implSig =
                    dn?.body && checker.getSignatureFromDeclaration
                      ? checker.getSignatureFromDeclaration(dn)
                      : undefined;
                  if (
                    implSig &&
                    implSig !== sig &&
                    implSig !== baseSig &&
                    !jsxImplSigs.some(
                      (x) => x === implSig || (typeof x.id === 'number' && x.id === implSig.id),
                    )
                  ) {
                    jsxImplSigs.push(implSig);
                  }
                }
              }
              let hitJsxOverload = false;
              for (const implSig of jsxImplSigs) {
                const ovSk =
                  checkSigPairAt(sig, implSig, jn) ??
                  (baseSig && baseSig !== sig ? checkSigPairAt(baseSig, implSig, jn) : null);
                if (ovSk) {
                  applyStdlibUncalledHazard(ovSk, jn);
                  hitJsxOverload = true;
                  break;
                }
              }
              if (hitJsxOverload || globalHazardAlreadyFired()) continue;
            }
            const overflowRef = { overflow: false };
            const unionTargets: AnyNode[] = [];
            if (sig) {
              collectNestedUnionTargets(
                checker.getReturnTypeOfSignature(sig),
                unionTargets,
                true,
                overflowRef,
              );
              const jThisSym = sig.getThisParameter?.();
              if (jThisSym) {
                const jThisT = checker.getTypeOfSymbol(jThisSym);
                const bThisSym = baseSig?.getThisParameter?.();
                const bThisT = bThisSym ? checker.getTypeOfSymbol(bThisSym) : undefined;
                if (jThisT) {
                  collectCallableParamUnionTargets(
                    jThisT,
                    unionTargets,
                    overflowRef,
                    Boolean(bThisT && typeContainsAnyTp(bThisT)),
                  );
                }
              }
            }
            for (const pt of instTargets) {
              collectNestedUnionTargets(pt, unionTargets, true, overflowRef);
            }
            if (overflowRef.overflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', jn);
              continue;
            }
            if (unionTargets.length === 0) continue;
            const leaves: { expr: AnyNode | null; sType: AnyNode }[] = [];
            for (const attr of (jsxAttrs.properties ?? []) as AnyNode[]) {
              if (attr.kind === SK.JsxSpreadAttribute && attr.expression) {
                unpackConcreteInputLeaves(
                  attr.expression,
                  checker.getTypeAtLocation(attr.expression),
                  leaves,
                  overflowRef,
                );
              } else if (
                attr.kind === SK.JsxAttribute &&
                attr.initializer?.kind === SK.JsxExpression &&
                attr.initializer.expression
              ) {
                const ae = attr.initializer.expression;
                unpackConcreteInputLeaves(ae, checker.getTypeAtLocation(ae), leaves, overflowRef);
              }
            }
            if (jn.kind === SK.JsxOpeningElement && jn.parent?.kind === SK.JsxElement) {
              for (const ch of (jn.parent.children ?? []) as AnyNode[]) {
                if (ch.kind === SK.JsxExpression && ch.expression) {
                  unpackConcreteInputLeaves(
                    ch.expression,
                    checker.getTypeAtLocation(ch.expression),
                    leaves,
                    overflowRef,
                  );
                }
              }
            }
            appendCapturedConcreteLeaves(baseSig, leaves, overflowRef);
            if (overflowRef.overflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', jn);
              continue;
            }
            if (leaves.length > 0) {
              checkLeavesAgainstUnionTargets(leaves, unionTargets, jn);
            }
            if (!globalHazardAlreadyFired() && unionTargets.length > 0) {
              checkMultiArmUnionTargetsSelfConsistent(unionTargets, jn);
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', jn);
          }
        }
      }
      if (work.elemAccessUnionNodes.length > 0 && !globalHazardAlreadyFired()) {
        const elemResTypes = safeBatchTypes(checker, work.elemAccessUnionNodes);
        for (let ei = 0; ei < work.elemAccessUnionNodes.length; ei++) {
          if (globalHazardAlreadyFired()) break;
          const eNode = work.elemAccessUnionNodes[ei]!;
          const eType = elemResTypes[ei];
          if (!eType) continue;
          const overflowRef = { overflow: false };
          const unionTargets: AnyNode[] = [];
          collectNestedUnionTargets(eType, unionTargets, true, overflowRef);
          if (overflowRef.overflow) {
            applyStdlibUncalledHazard('stdlib-global-obj', eNode);
            continue;
          }
          if (unionTargets.length === 0) continue;
          try {
            const recvExpr = eNode.expression;
            const recvType = checker.getTypeAtLocation(recvExpr);
            if (!recvType || recvType === eType || recvType.id === eType.id) continue;
            const leaves: { expr: AnyNode | null; sType: AnyNode }[] = [];
            unpackConcreteInputLeaves(recvExpr, recvType, leaves, overflowRef);
            if (overflowRef.overflow) {
              applyStdlibUncalledHazard('stdlib-global-obj', eNode);
              continue;
            }
            if (leaves.length > 0) {
              checkLeavesAgainstUnionTargets(leaves, unionTargets, eNode);
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', eNode);
          }
        }
      }
      if (work.inKeywordNodes.length > 0 && !globalHazardAlreadyFired()) {
        const inRhsTypes = safeBatchTypes(
          checker,
          work.inKeywordNodes.map((item) => item.rhsExpr),
        );
        for (let ki = 0; ki < work.inKeywordNodes.length; ki++) {
          if (globalHazardAlreadyFired()) break;
          const { keyText, rhsExpr, siteNode } = work.inKeywordNodes[ki]!;
          const rhsType = inRhsTypes[ki];
          if (
            !rhsType ||
            (rhsType.flags & TypeFlags.Union) === 0 ||
            exprHasNoWidthDroppedProps(rhsExpr)
          )
            continue;
          const isAnnexBKey = ANNEX_B_PROTO_KEYS.has(keyText);
          const cand = computeDstReexposureCand(rhsType);
          if (
            !isAnnexBKey &&
            !cand.hasDirectForged &&
            (!cand.hasAnyReexpose || exState.projectReexposedWidthCapSite !== null)
          ) {
            continue;
          }
          try {
            const rArms: AnyNode[] = [];
            stripNullishArms(rhsType, checker, rArms);
            const objArms = rArms.filter(
              (a) =>
                !isPurelyPrimitiveOrNullishType(a, checker) &&
                (a.flags & (TypeFlags.Any | TypeFlags.Unknown)) === 0,
            );
            if (objArms.length < 2) continue;
            let someArmLacksKey = false;
            let someArmDirectForges = false;
            let someArmReexposesCap = false;
            for (const oa of objArms) {
              const pSym = getPropSymbolOfType(oa, keyText, checker);
              if (!pSym) {
                someArmLacksKey = true;
                continue;
              }
              if (isAnnexBKey) {
                someArmDirectForges = true;
                continue;
              }
              const pt = checker.getTypeOfSymbol(pSym);
              if (!pt || isPurelyPrimitiveOrNullishType(pt, checker)) continue;
              if (typeCarriesForgeAnyVariance(pt)) someArmDirectForges = true;
              if (canBeFunction(pt) || containerCarriesMutableSlot(pt)) someArmReexposesCap = true;
            }
            if (someArmLacksKey) {
              if (someArmDirectForges) {
                applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
              } else if (someArmReexposesCap && !exState.projectReexposedWidthCapSite) {
                exState.projectReexposedWidthCapSite = { path: work.path, line: at(siteNode) };
              }
            }
          } catch {
            applyStdlibUncalledHazard('stdlib-global-obj', siteNode);
          }
        }
      }
    }
    if (
      exState.repoHasExplicitThisCallable &&
      work.selfThisCheckNodes.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const objLitNodes = work.selfThisCheckNodes.filter(
        (n) => n.kind === SK.ObjectLiteralExpression,
      );
      const objLitTypes = objLitNodes.length > 0 ? safeBatchTypes(checker, objLitNodes) : [];
      let objIdx = 0;
      for (const sn of work.selfThisCheckNodes) {
        if (globalHazardAlreadyFired()) break;
        if (sn.kind === SK.ObjectLiteralExpression) {
          const oType = objLitTypes[objIdx++];
          checkSelfExplicitThisOnType(sn, oType, sn);
        } else {
          const { instType, ctorType } = resolveClassInstanceAndCtorTypes(sn);
          checkSelfExplicitThisOnType(sn, instType, sn);
          if (!globalHazardAlreadyFired()) {
            checkSelfExplicitThisOnType(sn, ctorType, sn);
          }
        }
      }
    }
    if (
      exState.repoHasExplicitThisCallable &&
      work.heapSlotWrites.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      for (const entry of work.heapSlotWrites) {
        if (globalHazardAlreadyFired()) break;
        try {
          if (entry.slotNode?.expression) {
            const rawRecv = entry.slotNode.expression;
            const superRes =
              rawRecv.kind === SK.SuperKeyword ? resolveSuperReceiverType(rawRecv) : null;
            const recvExpr = superRes ? superRes.selfExpr : rawRecv;
            const recvType = superRes ? superRes.selfType : checker.getTypeAtLocation(rawRecv);
            const slotType = checker.getTypeAtLocation(entry.slotNode);
            if (slotType) {
              for (const sig of collectExplicitThisSigsOnCallableType(slotType)) {
                checkExprFlowToExplicitThis(recvExpr, recvType, sig, entry.siteNode);
              }
            }
            for (const ve of entry.valueExprs) {
              const rawVt = checker.getTypeAtLocation(ve);
              if (!rawVt) continue;
              const checkVts: AnyNode[] = [];
              if (entry.fromIter && (rawVt.flags & TypeFlags.Any) === 0) {
                collectIterableElementTypes(rawVt, checkVts, entry.isAwait);
                if (checkVts.length === 0) checkVts.push(rawVt);
              } else {
                checkVts.push(rawVt);
              }
              for (const vt of checkVts) {
                for (const sig of collectExplicitThisSigsOnCallableType(vt)) {
                  checkExprFlowToExplicitThis(recvExpr, recvType, sig, entry.siteNode);
                }
              }
            }
          } else if (entry.containerExpr) {
            const containerType = checker.getTypeAtLocation(entry.containerExpr);
            if (entry.siteNode?.kind === SK.CallExpression) {
              const callRetType = checker.getTypeAtLocation(entry.siteNode);
              checkSelfExplicitThisOnType(entry.siteNode, callRetType, entry.siteNode);
            }
            for (const ve of entry.valueExprs) {
              const rawVt = checker.getTypeAtLocation(ve);
              if (!rawVt) continue;
              const checkVts: AnyNode[] = [];
              if (entry.fromIter && (rawVt.flags & TypeFlags.Any) === 0) {
                collectIterableElementTypes(rawVt, checkVts, entry.isAwait);
                if (checkVts.length === 0) checkVts.push(rawVt);
              } else {
                checkVts.push(rawVt);
              }
              for (const vt of checkVts) {
                for (const sig of collectExplicitThisSigsOnCallableType(vt)) {
                  checkExprFlowToExplicitThis(
                    entry.containerExpr,
                    containerType,
                    sig,
                    entry.siteNode,
                  );
                }
                for (const sig of collectExplicitThisSigsOnObjectProps(vt)) {
                  checkExprFlowToExplicitThis(
                    entry.containerExpr,
                    containerType,
                    sig,
                    entry.siteNode,
                  );
                }
              }
            }
          }
        } catch {
          // Ignore optional heap-write explicit-this inspection failure.
        }
      }
    }
    if (
      work.heapSlotWrites.length > 0 &&
      !buildPartialAlready &&
      exState.stringCode === 0 &&
      !globalHazardAlreadyFired()
    ) {
      const DATA_DESC_ALLOWED_KEYS = new Set<string>([
        'value',
        'writable',
        'enumerable',
        'configurable',
      ]);
      const isBenignDataDescriptorLiteral = (descExpr: AnyNode): boolean => {
        const u = unwrapNoCast(descExpr);
        if (!u || u.kind !== SK.ObjectLiteralExpression) return false;
        for (const pr of (u.properties ?? []) as AnyNode[]) {
          if (pr.kind !== SK.PropertyAssignment) return false;
          const kNode = pr.name;
          const kText =
            kNode?.kind === SK.Identifier || LITERAL_KEY.has(kNode?.kind)
              ? String(kNode.text)
              : undefined;
          if (!kText || !DATA_DESC_ALLOWED_KEYS.has(kText) || !pr.initializer) return false;
          if (isAstPureNonCapabilityWriteExpr(pr.initializer, 0)) continue;
          try {
            const pt = checker.getTypeAtLocation(pr.initializer);
            if (!pt || !isPurelyPrimitiveOrNullishType(pt, checker)) return false;
          } catch {
            return false;
          }
        }
        return true;
      };
      const isBenignDescriptorMapLiteral = (mapExpr: AnyNode): boolean => {
        const u = unwrapNoCast(mapExpr);
        if (!u || u.kind !== SK.ObjectLiteralExpression) return false;
        for (const pr of (u.properties ?? []) as AnyNode[]) {
          if (pr.kind !== SK.PropertyAssignment) return false;
          const kNode = pr.name;
          if (!(kNode?.kind === SK.Identifier || LITERAL_KEY.has(kNode?.kind)) || !pr.initializer)
            return false;
          if (!isBenignDataDescriptorLiteral(pr.initializer)) return false;
        }
        return true;
      };
      const collectRawNonNullishArms = (given: AnyNode, out: AnyNode[], depth = 0): void => {
        if (!given || depth > 5 || (given.flags & NULLISH_FLAGS) !== 0) return;
        if ((given.flags & TypeFlags.Union) !== 0) {
          for (const u of typesOf(given)) {
            collectRawNonNullishArms(u, out, depth + 1);
          }
          return;
        }
        if ((given.flags & TypeFlags.Intersection) !== 0) {
          const parts = typesOf(given);
          if (parts.some((p) => (p.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0)) {
            for (const p of parts) collectRawNonNullishArms(p, out, depth + 1);
            return;
          }
        }
        out.push(given);
      };
      const OBJ_ASSIGN_SENSITIVE_KEYS = new Set<string>([
        'call',
        'apply',
        'bind',
        'toString',
        'valueOf',
        'toJSON',
        'then',
        'constructor',
        '__proto__',
      ]);
      const OBJECT_BUILTIN_PROTO_METHODS = new Set<string>([
        'toString',
        'toLocaleString',
        'valueOf',
        'hasOwnProperty',
        'isPrototypeOf',
        'propertyIsEnumerable',
        'constructor',
      ]);
      const shouldSkipBuiltinAssignProp = (
        sProp: AnyNode,
        pName: string,
        arm: AnyNode,
      ): boolean => {
        const sDecls = (sProp.declarations ?? []) as AnyNode[];
        if (!isBuiltinLibOnly(sDecls)) return false;
        if (
          OBJECT_BUILTIN_PROTO_METHODS.has(pName) &&
          sDecls.every((h) => {
            const dNode = h.resolve?.() ?? h;
            return String(dNode?.parent?.name?.text ?? '') === 'Object';
          })
        ) {
          return true;
        }
        if (
          typeHasCallOrConstruct(arm, checker) &&
          (FN_COMPAT_PROPS.has(pName) || pName.startsWith('__@'))
        ) {
          return true;
        }
        if (
          pName === 'length' &&
          (checker.isArrayType?.(arm) ||
            isTupleOrTupleRef(arm) ||
            (arm.flags & TypeFlags.StringLike) !== 0 ||
            typeHasCallOrConstruct(arm, checker))
        ) {
          return true;
        }
        return false;
      };
      const exactTargetSiteCache = new Map<string, boolean>();
      const ALLOWED_DECL_CONTAINER_KINDS = new Set<number>([
        SK.SourceFile,
        SK.Block,
        SK.ModuleBlock,
        SK.CaseBlock,
      ]);
      const SINGLE_EXEC_ANCESTOR_KINDS = new Set<number>([
        SK.ExpressionStatement,
        SK.VariableDeclaration,
        SK.VariableDeclarationList,
        SK.VariableStatement,
        SK.Block,
        SK.IfStatement,
        SK.SwitchStatement,
        SK.CaseBlock,
        SK.CaseClause,
        SK.DefaultClause,
        SK.TryStatement,
        SK.CatchClause,
        SK.LabeledStatement,
        SK.ReturnStatement,
        SK.ThrowStatement,
        SK.ExportAssignment,
        SK.ParenthesizedExpression,
        SK.AsExpression,
        SK.TypeAssertionExpression,
        SK.SatisfiesExpression,
        SK.NonNullExpression,
        SK.AwaitExpression,
        SK.VoidExpression,
        SK.TypeOfExpression,
        SK.PrefixUnaryExpression,
        SK.PostfixUnaryExpression,
        SK.BinaryExpression,
        SK.ConditionalExpression,
        SK.CallExpression,
        SK.NewExpression,
        SK.PropertyAccessExpression,
        SK.ElementAccessExpression,
        SK.ObjectLiteralExpression,
        SK.PropertyAssignment,
        SK.ShorthandPropertyAssignment,
        SK.SpreadAssignment,
        SK.ArrayLiteralExpression,
        SK.SpreadElement,
        SK.TemplateExpression,
        SK.TemplateSpan,
      ]);
      const isExactUnreassignedTargetForNewProp = (
        uTarget: AnyNode,
        tArm: AnyNode,
        siteNode: AnyNode,
      ): boolean => {
        if (
          uTarget?.kind === SK.ArrowFunction ||
          (uTarget?.kind === SK.FunctionExpression &&
            !uTarget.name &&
            (!uTarget.body || !fnBodyUsesArguments(uTarget.body))) ||
          isPlainDataObjectLiteral(uTarget)
        ) {
          return true;
        }
        if (uTarget?.kind !== SK.Identifier) return false;
        const sfCanonCur = String((work.sf as AnyNode).path);
        const identText = String(uTarget.text ?? '');
        if (!identText || reassignedIdentNames.has(`${sfCanonCur}\u0000${identText}`)) return false;
        const armSymFlags = (tArm.getSymbol?.()?.flags ?? 0) as number;
        const armIsCallableOrObjLit =
          typeHasCallOrConstruct(tArm, checker) || (armSymFlags & SymbolFlags.ObjectLiteral) !== 0;
        if (!armIsCallableOrObjLit) return false;
        const tValSym = resolveValueSymbolAtNode(uTarget);
        if (!tValSym || typeof tValSym.id !== 'number') return false;
        const cacheKey = `${tValSym.id}:${siteNode?.pos ?? -1}`;
        const cachedExact = exactTargetSiteCache.get(cacheKey);
        if (cachedExact !== undefined) return cachedExact;
        const storeAndReturn = (ok: boolean): boolean => {
          exactTargetSiteCache.set(cacheKey, ok);
          return ok;
        };
        const vDecls = (tValSym.declarations ?? []) as AnyNode[];
        if (vDecls.length !== 1 || isBuiltinLibOnly(vDecls)) return storeAndReturn(false);
        const h = vDecls[0]!;
        if (String(h.path) !== sfCanonCur) return storeAndReturn(false);
        const isAllowedDecl =
          h.kind === SK.FunctionDeclaration ||
          freshLiteralConstVarDeclKeys.has(`${h.path}:${h.index}`);
        if (!isAllowedDecl) return storeAndReturn(false);
        const declNode = h.resolve?.() ?? h;
        if (!declNode || declNode.kind !== h.kind) return storeAndReturn(false);
        if (
          declNode.kind === SK.FunctionDeclaration &&
          declNode.body &&
          fnBodyUsesArguments(declNode.body)
        ) {
          return storeAndReturn(false);
        }
        let declContainer =
          declNode.kind === SK.VariableDeclaration
            ? declNode.parent?.parent?.parent
            : declNode.parent;
        if (declContainer?.kind === SK.CaseClause || declContainer?.kind === SK.DefaultClause) {
          declContainer = declContainer.parent;
        }
        if (!declContainer || !ALLOWED_DECL_CONTAINER_KINDS.has(declContainer.kind as number)) {
          return storeAndReturn(false);
        }
        let curAnc = siteNode?.parent;
        let reachedDeclContainer = false;
        while (curAnc) {
          if (curAnc === declContainer) {
            reachedDeclContainer = true;
            break;
          }
          if (!SINGLE_EXEC_ANCESTOR_KINDS.has(curAnc.kind as number)) {
            return storeAndReturn(false);
          }
          curAnc = curAnc.parent;
        }
        if (!reachedDeclContainer) return storeAndReturn(false);
        const isExported =
          (declNode.kind === SK.FunctionDeclaration &&
            (hasModifier(declNode, SK.ExportKeyword) ||
              hasModifier(declNode, SK.DefaultKeyword))) ||
          (declNode.kind === SK.VariableDeclaration &&
            hasModifier(declNode.parent?.parent, SK.ExportKeyword));
        if (
          isExported &&
          (globalImportedExportNames.has(identText) ||
            (hasModifier(declNode, SK.DefaultKeyword) &&
              globalImportedExportNames.has('default')) ||
            exState.repoHasStarOrNsImport ||
            headerStarReexports.has(work.path))
        ) {
          return storeAndReturn(false);
        }
        const refStack: AnyNode[] = [declContainer];
        while (refStack.length > 0) {
          const rn = refStack.pop()!;
          if (
            rn.kind === SK.Identifier &&
            rn.text === identText &&
            rn !== declNode.name &&
            rn !== uTarget
          ) {
            const ip = rn.parent;
            const isNonRefName =
              (ip?.kind === SK.PropertyAccessExpression && ip.name === rn) ||
              (ip?.kind === SK.PropertyAssignment && ip.name === rn) ||
              ((ip?.kind === SK.MethodDeclaration ||
                ip?.kind === SK.GetAccessor ||
                ip?.kind === SK.SetAccessor ||
                ip?.kind === SK.PropertyDeclaration ||
                ip?.kind === SK.PropertySignature ||
                ip?.kind === SK.MethodSignature) &&
                ip.name === rn) ||
              (ip?.kind === SK.BindingElement && ip.propertyName === rn) ||
              ip?.kind === SK.JsxClosingElement ||
              ip?.kind === SK.JsxAttribute;
            if (!isNonRefName && !isInTypePosition(rn)) {
              if (ip?.kind === SK.ExportSpecifier || ip?.kind === SK.ExportAssignment) {
                return storeAndReturn(false);
              }
              const refSym = resolveValueSymbolAtNode(rn);
              if (refSym && refSym.id === tValSym.id) {
                const { node: idTop, parent: idPar } = outer(rn);
                const isDirectCallOrJsx =
                  (idPar?.kind === SK.CallExpression && idPar.expression === idTop) ||
                  ((idPar?.kind === SK.JsxOpeningElement ||
                    idPar?.kind === SK.JsxSelfClosingElement) &&
                    idPar.tagName === idTop);
                if (!isDirectCallOrJsx) {
                  let isBenignPropAccess = false;
                  if (idPar?.kind === SK.PropertyAccessExpression && idPar.expression === idTop) {
                    const { node: paTop, parent: paPar } = outer(idPar);
                    if (
                      paPar?.kind !== SK.PropertyAccessExpression &&
                      paPar?.kind !== SK.ElementAccessExpression
                    ) {
                      if (
                        paPar?.kind === SK.BinaryExpression &&
                        paPar.left === paTop &&
                        paPar.operatorToken?.kind === SK.EqualsToken &&
                        paPar.parent?.kind === SK.ExpressionStatement &&
                        isAstPureNonCapabilityWriteExpr(paPar.right, 0)
                      ) {
                        isBenignPropAccess = true;
                      } else if (
                        !assignmentTarget(idPar) &&
                        !(
                          paPar?.kind === SK.BinaryExpression &&
                          VALUE_ASSIGN_OPS.has(paPar.operatorToken?.kind) &&
                          paPar.left === paTop
                        ) &&
                        !(
                          (paPar?.kind === SK.PrefixUnaryExpression ||
                            paPar?.kind === SK.PostfixUnaryExpression) &&
                          (paPar.operator === SK.PlusPlusToken ||
                            paPar.operator === SK.MinusMinusToken)
                        ) &&
                        paPar?.kind !== SK.DeleteExpression &&
                        !(
                          (paPar?.kind === SK.ForInStatement ||
                            paPar?.kind === SK.ForOfStatement) &&
                          paPar.initializer === paTop
                        ) &&
                        !(paPar?.kind === SK.CallExpression && paPar.expression === paTop) &&
                        !(paPar?.kind === SK.NewExpression && paPar.expression === paTop) &&
                        !(paPar?.kind === SK.TaggedTemplateExpression && paPar.tag === paTop)
                      ) {
                        try {
                          const paType = checker.getTypeAtLocation(idPar);
                          if (paType && isPurelyPrimitiveOrNullishType(paType, checker)) {
                            isBenignPropAccess = true;
                          }
                        } catch {
                          isBenignPropAccess = false;
                        }
                      }
                    }
                  }
                  if (!isBenignPropAccess) return storeAndReturn(false);
                }
              }
            }
          }
          pushChildrenReversed(rn, refStack);
        }
        return storeAndReturn(true);
      };
      const checkObjectAssignSourceAgainstTarget = (
        uTarget: AnyNode,
        tArms: AnyNode[],
        valExpr: AnyNode,
        rawVt: AnyNode | undefined,
        isSpreadSrc: boolean,
        siteNode: AnyNode,
        priorSourceProps: Map<string, AnyNode[]>,
        priorPrimKeys: Set<string>,
        hasMultiSources: boolean,
      ): boolean => {
        if (isAstPureNonCapabilityWriteExpr(valExpr, 0)) {
          if (hasMultiSources) {
            const uPure = unwrapNoCast(valExpr);
            if (uPure?.kind === SK.ObjectLiteralExpression) {
              for (const pr of (uPure.properties ?? []) as AnyNode[]) {
                const pk = staticMemberKeyName(pr);
                if (pk !== undefined) {
                  if (priorSourceProps.has(pk)) return true;
                  priorPrimKeys.add(pk);
                }
              }
            }
          }
          return false;
        }
        if (isBenignExternalOrPureJsonAnyExpr(valExpr)) {
          return false;
        }
        if (!rawVt) return true;
        const uVal = unwrapNoCast(valExpr);
        const srcHasClosedOwnKeys =
          !isSpreadSrc &&
          (isClosedKeyObjectLiteral(valExpr) ||
            uVal?.kind === SK.ArrowFunction ||
            uVal?.kind === SK.FunctionExpression);
        const srcTypes: AnyNode[] = [];
        if (isSpreadSrc && (rawVt.flags & TypeFlags.Any) === 0) {
          collectIterableElementTypes(rawVt, srcTypes, false);
          if (srcTypes.length === 0) srcTypes.push(rawVt);
        } else {
          srcTypes.push(rawVt);
        }
        const sArms: AnyNode[] = [];
        for (const st of srcTypes) collectRawNonNullishArms(st, sArms, 0);
        for (const sArm of sArms) {
          if (isPurelyPrimitiveOrNullishType(sArm, checker)) continue;
          if (
            (sArm.flags &
              (TypeFlags.Any |
                TypeFlags.Unknown |
                TypeFlags.NonPrimitive |
                DEFERRED_TYPE_PARAM_FLAGS)) !==
              0 ||
            isOpaqueObjectEnumTarget(sArm, checker)
          ) {
            return true;
          }
          if (checker.isArrayType?.(sArm) || isTupleOrTupleRef(sArm)) {
            const elemArgs = (checker.getTypeArguments?.(sArm) ?? []) as AnyNode[];
            if (
              elemArgs.length === 0 ||
              elemArgs.some((ea) => !ea || !isPurelyPrimitiveOrNullishType(ea, checker))
            ) {
              return true;
            }
            continue;
          }
          if (checker.getIndexInfosOfType) {
            const sIdxs = (checker.getIndexInfosOfType(sArm) ?? []) as AnyNode[];
            if (
              sIdxs.some((ix) => {
                const iv = ix?.valueType ?? ix?.type;
                return !iv || !isPurelyPrimitiveOrNullishType(iv, checker);
              })
            ) {
              return true;
            }
          }
          const sProps = (checker.getPropertiesOfType(sArm) ?? []) as AnyNode[];
          if (sProps.length > 128) return true;
          const nonPrimProps: { pName: string; sPt: AnyNode | undefined }[] = [];
          const primPropNames: string[] = [];
          for (const sProp of sProps) {
            const pName = String(sProp.name);
            if (shouldSkipBuiltinAssignProp(sProp, pName, sArm)) continue;
            const sPt = checker.getTypeOfSymbol(sProp);
            if (sPt && isPurelyPrimitiveOrNullishType(sPt, checker)) {
              if (hasMultiSources) {
                if (priorSourceProps.has(pName)) return true;
                primPropNames.push(pName);
              }
              continue;
            }
            if (OBJ_ASSIGN_SENSITIVE_KEYS.has(pName) || pName.startsWith('__@')) return true;
            if (hasMultiSources && priorPrimKeys.has(pName)) return true;
            nonPrimProps.push({ pName, sPt });
          }
          if (hasMultiSources && nonPrimProps.length > 0) {
            for (const { pName, sPt } of nonPrimProps) {
              const prevPts = priorSourceProps.get(pName);
              if (!prevPts) continue;
              for (const prevPt of prevPts) {
                if (
                  !sPt ||
                  (prevPt.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ||
                  !checker.isTypeAssignableTo?.(sPt, prevPt)
                ) {
                  return true;
                }
                if (
                  checkErasedFlowAt(sPt, prevPt, siteNode) ??
                  checkHiddenPropReexposure(null, sPt, prevPt, siteNode)
                ) {
                  return true;
                }
                if (
                  !exState.projectOpaqueSlotCallableOrBridgeSite &&
                  isCachedOpaqueSlotType(prevPt, checker) &&
                  (canBeFunction(sPt) ||
                    ((sPt.flags & SHAPED_OR_DEFERRED) !== 0 &&
                      getSrcBridgeInfo(sPt, checker) !== null))
                ) {
                  exState.projectOpaqueSlotCallableOrBridgeSite = {
                    path: work.path,
                    line: at(siteNode),
                  };
                }
              }
            }
          }
          if (nonPrimProps.length > 0 || !srcHasClosedOwnKeys) {
            if (tArms.length === 0) return true;
            if (!srcHasClosedOwnKeys && priorSourceProps.size > 0) {
              for (const priorKey of priorSourceProps.keys()) {
                const sp = getPropSymbolOfType(sArm, priorKey, checker);
                if (
                  !sp ||
                  ((sp.flags ?? 0) & SymbolFlags.Optional) !== 0 ||
                  shouldSkipBuiltinAssignProp(sp, priorKey, sArm)
                ) {
                  return true;
                }
              }
            }
            for (const tArm of tArms) {
              if (
                (tArm.flags &
                  (TypeFlags.Any |
                    TypeFlags.Unknown |
                    TypeFlags.NonPrimitive |
                    DEFERRED_TYPE_PARAM_FLAGS)) !==
                  0 ||
                isOpaqueObjectEnumTarget(tArm, checker) ||
                checker.isArrayType?.(tArm) ||
                isTupleOrTupleRef(tArm) ||
                (checker.getIndexInfosOfType?.(tArm) ?? []).length > 0
              ) {
                return true;
              }
              for (const { pName, sPt } of nonPrimProps) {
                const tProp = getPropSymbolOfType(tArm, pName, checker);
                if (tProp && !shouldSkipBuiltinAssignProp(tProp, pName, tArm)) {
                  const tPt = checker.getTypeOfSymbol(tProp);
                  if (
                    !tPt ||
                    !sPt ||
                    (tPt.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ||
                    !checker.isTypeAssignableTo?.(sPt, tPt)
                  ) {
                    return true;
                  }
                  if (
                    checkErasedFlowAt(sPt, tPt, siteNode) ??
                    checkHiddenPropReexposure(null, sPt, tPt, siteNode)
                  ) {
                    return true;
                  }
                  if (
                    !exState.projectOpaqueSlotCallableOrBridgeSite &&
                    isCachedOpaqueSlotType(tPt, checker) &&
                    (canBeFunction(sPt) ||
                      ((sPt.flags & SHAPED_OR_DEFERRED) !== 0 &&
                        getSrcBridgeInfo(sPt, checker) !== null))
                  ) {
                    exState.projectOpaqueSlotCallableOrBridgeSite = {
                      path: work.path,
                      line: at(siteNode),
                    };
                  }
                } else if (!isExactUnreassignedTargetForNewProp(uTarget, tArm, siteNode)) {
                  return true;
                }
              }
              if (!srcHasClosedOwnKeys) {
                if (!isExactUnreassignedTargetForNewProp(uTarget, tArm, siteNode)) {
                  return true;
                }
                const tProps = (checker.getPropertiesOfType(tArm) ?? []) as AnyNode[];
                if (tProps.length > 128) return true;
                for (const tProp of tProps) {
                  const tpName = String(tProp.name);
                  if (shouldSkipBuiltinAssignProp(tProp, tpName, tArm)) continue;
                  const tPt = checker.getTypeOfSymbol(tProp);
                  if (tPt && isPurelyPrimitiveOrNullishType(tPt, checker)) continue;
                  const sMatch = getPropSymbolOfType(sArm, tpName, checker);
                  if (
                    !sMatch ||
                    ((sMatch.flags ?? 0) & SymbolFlags.Optional) !== 0 ||
                    shouldSkipBuiltinAssignProp(sMatch, tpName, sArm)
                  ) {
                    return true;
                  }
                  const sMatchPt = checker.getTypeOfSymbol(sMatch);
                  if (
                    (!sMatchPt ||
                      !tPt ||
                      (tPt.flags & DEFERRED_TYPE_PARAM_FLAGS) !== 0 ||
                      !checker.isTypeAssignableTo?.(sMatchPt, tPt) ||
                      checkErasedFlowAt(sMatchPt, tPt, siteNode)) ??
                    checkHiddenPropReexposure(null, sMatchPt, tPt, siteNode)
                  ) {
                    return true;
                  }
                }
              }
            }
          }
          if (hasMultiSources) {
            for (const pk of primPropNames) priorPrimKeys.add(pk);
            for (const { pName, sPt } of nonPrimProps) {
              if (!sPt) continue;
              const list = priorSourceProps.get(pName) ?? [];
              list.push(sPt);
              priorSourceProps.set(pName, list);
            }
          }
        }
        return false;
      };
      const targetNodes = work.heapSlotWrites.map((e) => (e.slotNode ?? e.containerExpr)!);
      const targetTypes = safeBatchTypes(checker, targetNodes);
      const candidateEntries: {
        entry: (typeof work.heapSlotWrites)[number];
        tt: AnyNode;
        targetAcceptsAny: boolean;
        targetAcceptsMutCov: boolean;
        targetIsReflective: boolean;
        targetIsObjAssign: boolean;
      }[] = [];
      const checkedElemRecvIds = new Set<number>();
      for (let ti = 0; ti < work.heapSlotWrites.length; ti++) {
        if (globalHazardAlreadyFired()) break;
        const entry = work.heapSlotWrites[ti]!;
        const tt = targetTypes[ti];
        if (entry.slotNode?.kind === SK.ElementAccessExpression && entry.slotNode.expression) {
          try {
            const rawRecv = entry.slotNode.expression;
            const superRes =
              rawRecv.kind === SK.SuperKeyword ? resolveSuperReceiverType(rawRecv) : null;
            const recvType = superRes ? superRes.selfType : checker.getTypeAtLocation(rawRecv);
            const rId = typeof recvType?.id === 'number' ? recvType.id : -1;
            if (recvType && (rId < 0 || !checkedElemRecvIds.has(rId))) {
              if (rId >= 0) checkedElemRecvIds.add(rId);
              const siteN = entry.siteNode ?? entry.slotNode;
              if (
                !recordOrFireLateRes(
                  checkIndexVsResolvedProps(recvType, recvType, checker, {}),
                  siteN,
                )
              ) {
                recordOrFireLateRes(
                  evalLateBoundMembersVsTarget(recvType, recvType, checker, {}),
                  siteN,
                );
              }
            }
          } catch {
            // Ignore optional element write index consistency check failure.
          }
        } else if (entry.reflectiveKind === 'reflect-set' && entry.containerExpr && tt) {
          const cId = typeof tt.id === 'number' ? tt.id : -1;
          if (cId < 0 || !checkedElemRecvIds.has(cId)) {
            if (cId >= 0) checkedElemRecvIds.add(cId);
            if (
              !recordOrFireLateRes(checkIndexVsResolvedProps(tt, tt, checker, {}), entry.siteNode)
            ) {
              recordOrFireLateRes(
                evalLateBoundMembersVsTarget(tt, tt, checker, {}),
                entry.siteNode,
              );
            }
          }
        }
        if (globalHazardAlreadyFired()) break;
        if (!tt) continue;
        try {
          const targetIsReflective = Boolean(
            entry.reflectiveKind && !isPurelyPrimitiveOrNullishType(tt, checker),
          );
          const uAssignTarget =
            entry.isObjectAssign && entry.containerExpr ? unwrapNoCast(entry.containerExpr) : null;
          const isSingleSrcFreshEmptyAssign = Boolean(
            uAssignTarget &&
              ((uAssignTarget.kind === SK.ObjectLiteralExpression &&
                (uAssignTarget.properties?.length ?? 0) === 0) ||
                (uAssignTarget.kind === SK.ArrayLiteralExpression &&
                  (uAssignTarget.elements?.length ?? 0) === 0)) &&
              entry.valueExprs.length <= 1 &&
              !entry.spreadValueSet?.size,
          );
          const targetIsObjAssign = Boolean(
            uAssignTarget &&
              !isSingleSrcFreshEmptyAssign &&
              !isPurelyPrimitiveOrNullishType(tt, checker),
          );
          let targetAcceptsAny = false;
          let targetAcceptsMutCov = false;
          if (entry.slotNode) {
            targetAcceptsAny = typeCarriesAny(tt);
            let slotIsReadonlyCtorInit = false;
            if (
              entry.slotNode.kind === SK.PropertyAccessExpression &&
              unwrapNoCast(entry.slotNode.expression)?.kind === SK.ThisKeyword
            ) {
              let anc = entry.siteNode?.parent;
              while (
                anc &&
                anc.kind !== SK.Constructor &&
                anc.kind !== SK.FunctionDeclaration &&
                anc.kind !== SK.FunctionExpression &&
                anc.kind !== SK.ArrowFunction &&
                anc.kind !== SK.MethodDeclaration
              ) {
                anc = anc.parent;
              }
              if (anc?.kind === SK.Constructor) {
                const slotSym = checker.getSymbolAtLocation(entry.slotNode);
                if (slotSym && propSymIsReadonlyFast(slotSym)) {
                  slotIsReadonlyCtorInit = true;
                }
              }
            }
            targetAcceptsMutCov =
              targetAcceptsAny ||
              (!slotIsReadonlyCtorInit &&
                !exState.projectOpaqueSlotCallableOrBridgeSite &&
                !isPurelyPrimitiveOrNullishType(tt, checker));
          } else {
            const cBridge =
              (tt.flags & SHAPED_OR_DEFERRED) !== 0 ? getSrcBridgeInfo(tt, checker) : null;
            targetAcceptsAny = typeCarriesAny(tt) || Boolean(cBridge?.hasAnyBridge);
            targetAcceptsMutCov =
              targetAcceptsAny ||
              (!exState.projectOpaqueSlotCallableOrBridgeSite && containerCarriesMutableSlot(tt));
          }
          if (
            targetIsReflective ||
            targetIsObjAssign ||
            targetAcceptsAny ||
            (targetAcceptsMutCov && !exState.projectOpaqueSlotCallableOrBridgeSite)
          ) {
            candidateEntries.push({
              entry,
              tt,
              targetAcceptsAny,
              targetAcceptsMutCov,
              targetIsReflective,
              targetIsObjAssign,
            });
          }
        } catch {
          // Ignore optional write target slot inspection failure.
        }
      }
      if (candidateEntries.length > 0) {
        const valNodesToQuery: AnyNode[] = [];
        for (const { entry } of candidateEntries) {
          for (const ve of entry.valueExprs) {
            const u = unwrapNoCast(ve);
            if (
              u &&
              u.kind !== SK.ArrowFunction &&
              u.kind !== SK.FunctionExpression &&
              u.kind !== SK.ClassExpression
            ) {
              valNodesToQuery.push(ve);
            }
          }
        }
        const queriedValTypes =
          valNodesToQuery.length > 0 ? safeBatchTypes(checker, valNodesToQuery) : [];
        let qvIdx = 0;
        for (const {
          entry,
          tt,
          targetAcceptsAny,
          targetAcceptsMutCov,
          targetIsReflective,
          targetIsObjAssign,
        } of candidateEntries) {
          let valHasSuspiciousAny = false;
          let valHasCallableOrBridge = false;
          let valTriggersReflective = false;
          let valTriggersObjAssign = false;
          const uAssignTarget =
            targetIsObjAssign && entry.containerExpr ? unwrapNoCast(entry.containerExpr) : null;
          let tAssignArms: AnyNode[] | null = null;
          const hasMultiSources =
            entry.valueExprs.length > 1 || Boolean(entry.spreadValueSet?.size);
          const priorSourceProps = new Map<string, AnyNode[]>();
          const priorPrimKeys = new Set<string>();
          if (targetIsObjAssign && entry.siteNode) {
            try {
              const assignRetType = checker.getTypeAtLocation(entry.siteNode);
              if (assignRetType && (assignRetType.flags & TypeFlags.Never) !== 0) {
                valTriggersObjAssign = true;
              }
            } catch {
              valTriggersObjAssign = true;
            }
          }
          for (const valExpr of entry.valueExprs) {
            const u = unwrapNoCast(valExpr);
            if (
              u &&
              (u.kind === SK.ArrowFunction ||
                u.kind === SK.FunctionExpression ||
                u.kind === SK.ClassExpression)
            ) {
              valHasCallableOrBridge = true;
              if (targetIsReflective) valTriggersReflective = true;
              if (targetIsObjAssign && !valTriggersObjAssign) {
                try {
                  const fnVt = checker.getTypeAtLocation(valExpr);
                  if (!tAssignArms) {
                    tAssignArms = [];
                    collectRawNonNullishArms(tt, tAssignArms, 0);
                  }
                  if (
                    checkObjectAssignSourceAgainstTarget(
                      uAssignTarget!,
                      tAssignArms,
                      valExpr,
                      fnVt,
                      Boolean(entry.spreadValueSet?.has(valExpr)),
                      entry.siteNode,
                      priorSourceProps,
                      priorPrimKeys,
                      hasMultiSources,
                    )
                  ) {
                    valTriggersObjAssign = true;
                  }
                } catch {
                  valTriggersObjAssign = true;
                }
              }
              continue;
            }
            const rawVt = queriedValTypes[qvIdx++];
            if (targetIsObjAssign && !valTriggersObjAssign) {
              try {
                if (!tAssignArms) {
                  tAssignArms = [];
                  collectRawNonNullishArms(tt, tAssignArms, 0);
                }
                if (
                  checkObjectAssignSourceAgainstTarget(
                    uAssignTarget!,
                    tAssignArms,
                    valExpr,
                    rawVt,
                    Boolean(entry.spreadValueSet?.has(valExpr)),
                    entry.siteNode,
                    priorSourceProps,
                    priorPrimKeys,
                    hasMultiSources,
                  )
                ) {
                  valTriggersObjAssign = true;
                }
              } catch {
                valTriggersObjAssign = true;
              }
            }
            if (targetIsReflective) {
              if (entry.reflectiveKind === 'define-prop') {
                if (!isBenignDataDescriptorLiteral(valExpr)) valTriggersReflective = true;
              } else if (entry.reflectiveKind === 'define-props') {
                if (!isBenignDescriptorMapLiteral(valExpr)) valTriggersReflective = true;
              } else if (entry.reflectiveKind === 'set-proto') {
                if (!rawVt) {
                  valTriggersReflective = true;
                } else if (entry.fromIter && (rawVt.flags & TypeFlags.Any) === 0) {
                  const iterCheck: AnyNode[] = [];
                  collectIterableElementTypes(rawVt, iterCheck, entry.isAwait);
                  if (iterCheck.length === 0) iterCheck.push(rawVt);
                  if (iterCheck.some((vt) => !isPurelyPrimitiveOrNullishType(vt, checker))) {
                    valTriggersReflective = true;
                  }
                } else if (!isPurelyPrimitiveOrNullishType(rawVt, checker)) {
                  valTriggersReflective = true;
                }
              } else if (entry.reflectiveKind === 'reflect-set') {
                if (
                  !rawVt ||
                  (!isPurelyPrimitiveOrNullishType(rawVt, checker) &&
                    !isBenignExternalOrPureJsonAnyExpr(valExpr))
                ) {
                  valTriggersReflective = true;
                }
              }
            }
            if (!rawVt) continue;
            try {
              const checkTypes: AnyNode[] = [];
              if (
                (entry.fromIter || entry.spreadValueSet?.has(valExpr)) &&
                (rawVt.flags & TypeFlags.Any) === 0
              ) {
                collectIterableElementTypes(rawVt, checkTypes, entry.isAwait);
                if (checkTypes.length === 0) checkTypes.push(rawVt);
              } else {
                checkTypes.push(rawVt);
              }
              let exprSuspiciousAny = false;
              let exprCallableOrBridge = false;
              for (const vt of checkTypes) {
                const vBridge =
                  (vt.flags & SHAPED_OR_DEFERRED) !== 0 ? getSrcBridgeInfo(vt, checker) : null;
                if (typeCarriesAny(vt) || vBridge?.hasAnyBridge) {
                  exprSuspiciousAny = true;
                }
                if (
                  !exState.projectOpaqueSlotCallableOrBridgeSite &&
                  ((canBeFunction(vt) && !isProvablyNonCallableDataOnly(vt)) ||
                    vBridge !== null ||
                    classifyStdlibType(vt, false, checker) !== null)
                ) {
                  exprCallableOrBridge = true;
                }
              }
              if (
                targetAcceptsAny &&
                exprSuspiciousAny &&
                !isBenignExternalOrPureJsonAnyExpr(valExpr)
              ) {
                valHasSuspiciousAny = true;
              }
              if (
                !exState.projectOpaqueSlotCallableOrBridgeSite &&
                targetAcceptsMutCov &&
                exprCallableOrBridge &&
                !isBenignExternalOrPureJsonAnyExpr(valExpr)
              ) {
                valHasCallableOrBridge = true;
              }
            } catch {
              // Ignore optional write payload type inspection failure.
            }
          }
          const targetIsBenignExternal = Boolean(
            (entry.containerExpr && isBenignExternalOrPureJsonAnyExpr(entry.containerExpr)) ||
              (entry.slotNode?.expression &&
                isBenignExternalOrPureJsonAnyExpr(entry.slotNode.expression)),
          );
          if (
            (valHasSuspiciousAny && targetAcceptsAny) ||
            (valTriggersReflective && targetIsReflective && !targetIsBenignExternal) ||
            (valTriggersObjAssign && targetIsObjAssign && !targetIsBenignExternal)
          ) {
            applyStdlibUncalledHazard('stdlib-global-obj', entry.siteNode);
          }
          if (
            !exState.projectOpaqueSlotCallableOrBridgeSite &&
            valHasCallableOrBridge &&
            targetAcceptsMutCov &&
            !targetIsBenignExternal
          ) {
            exState.projectOpaqueSlotCallableOrBridgeSite = {
              path: work.path,
              line: at(entry.siteNode),
            };
          }
        }
      }
    }
    if (work.baseNodes.length > 0) {
      const symbols = checker.getSymbolAtLocation(work.baseNodes) as AnyNode[];
      for (let i = 0; i < work.baseNodes.length; i++) {
        const owner = work.baseOwner[i] as number;
        const symbol = symbols[i];
        const r = symbol
          ? targetsOf(symbol, checker)
          : { targets: [], how: 'unresolved' as PreciseHow };
        const kept = r.targets.filter((t) => {
          const k = (decls[t] as PreciseDecl).kind;
          return k === 'class' || k === 'interface';
        });
        if (kept.length === 0) externalBases.add(owner);
        const set = bases.get(owner) ?? new Set<number>();
        for (const t of kept) if (t !== owner) set.add(t);
        bases.set(owner, set);
      }
    }
    topCache.clear();
    sigCache.clear();
    resolvedSigCache.clear();
  }
}
