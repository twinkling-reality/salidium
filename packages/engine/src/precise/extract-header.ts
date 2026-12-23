/**
 * Stage 1 analysis pass: walks file headers to register global declaration ids, overload groups,
 * export/barrel re-export edges, class risk descriptors, and import/module symbol names without
 * touching the type checker or retaining ASTs.
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import {
  assignmentTarget,
  calleeName,
  constEvalComputedKey,
  DECLARATION_FILE,
  declKind,
  FN_PROTO_THIS_BIND_NAMES,
  fnBodyUsesArguments,
  hasDecorator,
  hasModifier,
  isAstProvablyNonPredSig,
  isAstPureNonCapabilityWriteExpr,
  isAstPurePrimitiveOrEmptyType,
  isFunctionInit,
  isModuleCall,
  isProvablyPredicateFreeTypeNode,
  LITERAL_KEY,
  lineAt,
  lineStarts,
  MUTATING_COLLECTION_METHOD_NAMES,
  NOT_A_VALUE,
  nameOf,
  oneLine,
  STDLIB_NS_SENTINEL_PROPS,
  staticMemberKeyName,
  staticNumericLiteralText,
  unwrap,
  unwrapNoCast,
  unwrapNoCastExpr,
  VALUE_ASSIGN_OPS,
} from './extract-ast.ts';
import type { ExtractState } from './extract-state.ts';
import { type AnyNode, NODE_BUILTIN_MODULES, type RepoClassDescriptor } from './extract-types.ts';

export function walkHeader(exState: ExtractState, path: string, sf: AnyNode): void {
  const {
    scriptFiles,
    declared,
    snapshotNodeModulePaths,
    decls,
    decorated,
    externalBases,
    maxDecls,
    declByKey,
    callableNames,
    aliases,
    moduleNames,
    namespaceExports,
    importSpecs,

    headerStarReexports,
    headerNsExports,
    headerNamedReexports,
    nonPredSigKeys,
    tsBodySigDeclKeys,
    potentiallyGenericDeclIds,
    enclosingGenericContainerKeys,
    primOnlySigKeys,
    primOnlyParamsSigKeys,
    nonCallContainerKeys,
    nonCtorContainerKeys,
    nonStdlibNsContainerKeys,
    definitePredDeclKeys,
    predFreeDeclKeys,
    reassignedIdentNames,
    unaliasedConstDeclKeys,
    constUnannotatedVarDeclKeys,
    freshLiteralConstVarDeclKeys,
    globalImportedExportNames,
    readonlyPropDeclKeys,
    explicitThisAccessorNames,
    externalNpmImportDeclSpecs,
    unresolvedExternalImportByFileAndLocal,
    nonImportDeclaredNamesByFile,
    ambientModuleSpecs,
    repoMergedInterfaceNames,
    repoInterfaceDeclNames,
    repoMergedFunctionNames,
    repoClassDescriptors,
    repoRiskObjLitDescriptors,
    pushAliasName,
    possiblyHere,
    resolveScriptSpec,
    pushChildrenReversed,
    pushChildrenWithContainerReversed,
    addMutatedRootIdents,
  } = exState;
  const walkHeader = (path: string, sf: AnyNode): void => {
    const sfCanon = String(sf.path);
    const isJsFile = /\.[cm]?jsx?$/i.test(path);
    const sfHasModuleSyntax = ((sf.statements ?? []) as AnyNode[]).some(
      (st) =>
        st.kind === SK.ImportDeclaration ||
        st.kind === SK.ExportDeclaration ||
        st.kind === SK.ExportAssignment ||
        hasModifier(st, SK.ExportKeyword),
    );
    const inModuleOrScriptScope = (n: AnyNode): boolean => {
      let curP = n?.parent;
      while (curP) {
        if (curP.kind === SK.ModuleDeclaration) return true;
        curP = curP.parent;
      }
      return !sfHasModuleSyntax;
    };
    if (isJsFile && String(sf.text ?? '').includes('@this')) {
      exState.repoHasExplicitThisCallable = true;
      exState.hasComputedExplicitThisAccessor = true;
    }
    const starts = lineStarts(sf.text);
    const at = (n: AnyNode) => lineAt(starts, n.getStart(sf));
    const scopeOverloads = new Map<AnyNode, Map<string, { id: number; hasBody: boolean }>>();
    const trackBarrels = scriptFiles.analysed.length > 0;
    const localBindings = new Map<
      string,
      { kind: 'ns'; targets: string[] } | { kind: 'sym'; targets: string[]; imported: string }
    >();
    const pendingLocalExports: { exported: string; local: string; isExportEquals?: boolean }[] = [];
    const localIdentRefs = new Map<string, number>();
    const localExportedIdents = new Set<string>();
    const candidateUnannotatedConsts: { index: number; name: string }[] = [];

    const addStarEdge = (targets: string[]): void => {
      if (targets.length === 0) return;
      const list = headerStarReexports.get(path) ?? [];
      for (const t of targets) if (!list.includes(t)) list.push(t);
      headerStarReexports.set(path, list);
    };
    const addNsEdge = (exported: string, targets: string[]): void => {
      if (targets.length === 0) return;
      const list = headerNsExports.get(path) ?? [];
      list.push({ exported, targets });
      headerNsExports.set(path, list);
    };
    const addNamedEdge = (exported: string, imported: string, targets: string[]): void => {
      if (targets.length === 0) return;
      const list = headerNamedReexports.get(path) ?? [];
      list.push({ exported, imported, targets });
      headerNamedReexports.set(path, list);
    };

    const hasEnclosingTypeParams = (n: AnyNode): boolean => {
      let cur = n;
      while (cur) {
        if (
          (cur.typeParameters?.length ?? 0) > 0 ||
          cur.kind === SK.ConditionalType ||
          cur.kind === SK.MappedType
        ) {
          return true;
        }
        cur = cur.parent;
      }
      return false;
    };
    const stack: [AnyNode, number | null][] = [[sf, null]];
    while (stack.length > 0) {
      const [node, container] = stack.pop() as [AnyNode, number | null];
      if (
        (node.kind === SK.VariableDeclaration ||
          node.kind === SK.FunctionDeclaration ||
          node.kind === SK.ClassDeclaration ||
          node.kind === SK.Parameter ||
          node.kind === SK.BindingElement ||
          node.kind === SK.EnumDeclaration) &&
        node.name?.kind === SK.Identifier
      ) {
        nonImportDeclaredNamesByFile.add(`${sfCanon}\u0000${String(node.name.text)}`);
      }
      if (node.kind === SK.InterfaceDeclaration && node.name?.kind === SK.Identifier) {
        repoInterfaceDeclNames.add(String(node.name.text));
      }
      if (
        (node.kind === SK.ClassDeclaration || node.kind === SK.ClassExpression) &&
        node.index !== undefined
      ) {
        const extendsBaseNames: string[] = [];
        let hasExtends = false;
        let hasNonIdentExtends = false;
        const isDottedIdentChain = (expr: AnyNode | undefined): boolean => {
          let cur = unwrap(expr);
          while (cur?.kind === SK.PropertyAccessExpression && cur.name?.kind === SK.Identifier) {
            cur = unwrap(cur.expression);
          }
          return cur?.kind === SK.Identifier;
        };
        for (const hc of (node.heritageClauses ?? []) as AnyNode[]) {
          if (hc.token !== SK.ExtendsKeyword) continue;
          hasExtends = true;
          for (const ht of (hc.types ?? []) as AnyNode[]) {
            if (!ht.expression) continue;
            if (!isDottedIdentChain(ht.expression)) hasNonIdentExtends = true;
            const cn = calleeName(ht.expression);
            if (cn?.text) extendsBaseNames.push(String(cn.text));
          }
        }
        let hasComputedMembers = false;
        let hasSetAccessor = false;
        let hasMutableFieldCandidate = false;
        let hasCtorReturn = false;
        let hasIndexOrGetAccessor = false;
        const memberNames = new Set<string>();
        for (const m of (node.members ?? []) as AnyNode[]) {
          if (m.name?.kind === SK.ComputedPropertyName) {
            hasComputedMembers = true;
            const ck = constEvalComputedKey(m.name.expression);
            if (ck !== undefined) memberNames.add(ck);
          } else {
            const sk = staticMemberKeyName(m);
            if (sk !== undefined) memberNames.add(sk);
          }
          if (m.kind === SK.SetAccessor) hasSetAccessor = true;
          if (m.kind === SK.IndexSignature || m.kind === SK.GetAccessor)
            hasIndexOrGetAccessor = true;
          if (
            m.kind === SK.PropertyDeclaration &&
            !hasModifier(m, SK.ReadonlyKeyword) &&
            !hasModifier(m, SK.DeclareKeyword) &&
            !hasModifier(m, SK.AbstractKeyword)
          ) {
            if (!m.type || !isAstPurePrimitiveOrEmptyType(m.type)) {
              hasMutableFieldCandidate = true;
            }
          }
          if (m.kind === SK.Constructor && m.body) {
            for (const param of (m.parameters ?? []) as AnyNode[]) {
              const isParamProp =
                hasModifier(param, SK.PublicKeyword) ||
                hasModifier(param, SK.ProtectedKeyword) ||
                hasModifier(param, SK.PrivateKeyword) ||
                hasModifier(param, SK.ReadonlyKeyword);
              if (!isParamProp || param.name?.kind !== SK.Identifier) continue;
              memberNames.add(String(param.name.text));
              if (
                !hasModifier(param, SK.ReadonlyKeyword) &&
                (!param.type || !isAstPurePrimitiveOrEmptyType(param.type))
              ) {
                hasMutableFieldCandidate = true;
              }
            }
            const ctorStack: AnyNode[] = [m.body];
            while (ctorStack.length > 0 && !hasCtorReturn) {
              const cNode = ctorStack.pop()!;
              if (
                cNode !== m.body &&
                (cNode.kind === SK.FunctionDeclaration ||
                  cNode.kind === SK.FunctionExpression ||
                  cNode.kind === SK.ArrowFunction ||
                  cNode.kind === SK.MethodDeclaration ||
                  cNode.kind === SK.GetAccessor ||
                  cNode.kind === SK.SetAccessor ||
                  cNode.kind === SK.Constructor ||
                  cNode.kind === SK.ClassDeclaration ||
                  cNode.kind === SK.ClassExpression)
              ) {
                continue;
              }
              if (cNode.kind === SK.ReturnStatement && cNode.expression) {
                const ru = unwrapNoCastExpr(cNode.expression);
                if (ru && ru.kind !== SK.ThisKeyword) {
                  hasCtorReturn = true;
                  break;
                }
                continue;
              }
              pushChildrenReversed(cNode, ctorStack);
            }
          }
        }
        const hasDirectRisk =
          hasComputedMembers ||
          hasSetAccessor ||
          hasMutableFieldCandidate ||
          hasCtorReturn ||
          hasIndexOrGetAccessor ||
          hasNonIdentExtends;
        if (hasExtends || hasDirectRisk || memberNames.size > 0) {
          repoClassDescriptors.push({
            sfCanon,
            filePath: path,
            nodeIndex: node.index as number,
            name: node.name?.kind === SK.Identifier ? String(node.name.text) : undefined,
            hasExtends,
            extendsBaseNames,
            hasNonIdentExtends,
            hasComputedMembers,
            hasSetAccessor,
            hasMutableFieldCandidate,
            hasCtorReturn,
            hasIndexOrGetAccessor,
            hasDirectRisk,
            hasInheritedRisk: false,
            memberNames,
          });
        }
      }
      if (
        node.kind === SK.ObjectLiteralExpression &&
        node.index !== undefined &&
        !assignmentTarget(node)
      ) {
        let hasComputedOrAccessor = false;
        let hasDynamicOrSpread = false;
        let hasCapabilityProp = false;
        const objMemberNames = new Set<string>();
        for (const pr of (node.properties ?? []) as AnyNode[]) {
          if (pr?.name?.kind === SK.ComputedPropertyName) {
            hasComputedOrAccessor = true;
            const ck = constEvalComputedKey(pr.name.expression);
            if (ck !== undefined) objMemberNames.add(ck);
            else hasDynamicOrSpread = true;
          } else if (
            pr?.kind === SK.SetAccessor ||
            pr?.kind === SK.GetAccessor ||
            pr?.kind === SK.MethodDeclaration
          ) {
            hasComputedOrAccessor = true;
            const sk = staticMemberKeyName(pr);
            if (sk !== undefined) objMemberNames.add(sk);
          } else if (pr?.kind === SK.SpreadAssignment) {
            hasDynamicOrSpread = true;
          } else if (pr?.kind === SK.ShorthandPropertyAssignment) {
            hasCapabilityProp = true;
            const sk = staticMemberKeyName(pr);
            if (sk !== undefined) objMemberNames.add(sk);
          } else if (pr?.kind === SK.PropertyAssignment) {
            const sk = staticMemberKeyName(pr);
            if (sk !== undefined) {
              objMemberNames.add(sk);
              if (sk === '__proto__') hasComputedOrAccessor = true;
            }
            if (pr.initializer && !isAstPureNonCapabilityWriteExpr(pr.initializer, 0)) {
              hasCapabilityProp = true;
            }
          }
        }
        if (hasComputedOrAccessor || hasDynamicOrSpread || hasCapabilityProp) {
          repoRiskObjLitDescriptors.push({
            sfCanon,
            nodeIndex: node.index as number,
            hasComputedOrAccessor,
            hasDynamicOrSpread,
            memberNames: objMemberNames,
          });
        }
      }
      if (node.kind === SK.Identifier) {
        const np = node.parent;
        const isNonRefMemberName =
          (np?.kind === SK.PropertyAccessExpression && np.name === node) ||
          (np?.kind === SK.PropertyAssignment && np.name === node) ||
          ((np?.kind === SK.MethodDeclaration ||
            np?.kind === SK.GetAccessor ||
            np?.kind === SK.SetAccessor ||
            np?.kind === SK.PropertyDeclaration ||
            np?.kind === SK.PropertySignature ||
            np?.kind === SK.MethodSignature) &&
            np.name === node);
        if (!isNonRefMemberName) {
          const txt = String(node.text ?? '');
          localIdentRefs.set(txt, Math.min((localIdentRefs.get(txt) ?? 0) + 1, 4));
        }
      } else if (
        node.kind === SK.VariableDeclaration &&
        !node.type &&
        node.initializer &&
        node.index !== undefined &&
        node.parent?.kind === SK.VariableDeclarationList &&
        ((node.parent.flags ?? 0) & NodeFlags.Const) !== 0
      ) {
        constUnannotatedVarDeclKeys.add(`${sfCanon}:${node.index}`);
        if (!node.jsDoc?.length) {
          const initU = unwrapNoCast(node.initializer);
          const isFreshInit =
            initU?.kind === SK.ArrowFunction ||
            (initU?.kind === SK.FunctionExpression &&
              !initU.name &&
              (!initU.body || !fnBodyUsesArguments(initU.body))) ||
            (initU?.kind === SK.ObjectLiteralExpression &&
              ((initU.properties ?? []) as AnyNode[]).every(
                (pr) =>
                  (pr.kind === SK.PropertyAssignment ||
                    pr.kind === SK.ShorthandPropertyAssignment) &&
                  (pr.name?.kind === SK.Identifier ||
                    LITERAL_KEY.has(pr.name?.kind) ||
                    pr.name?.kind === SK.NumericLiteral),
              ));
          if (isFreshInit) {
            freshLiteralConstVarDeclKeys.add(`${sfCanon}:${node.index}`);
          }
        }
        if (
          node.name?.kind === SK.Identifier &&
          !hasModifier(node.parent.parent, SK.ExportKeyword)
        ) {
          candidateUnannotatedConsts.push({
            index: node.index as number,
            name: String(node.name.text),
          });
        }
      }
      if (node.kind === SK.BinaryExpression && VALUE_ASSIGN_OPS.has(node.operatorToken?.kind)) {
        const lhs = unwrap(node.left);
        if (lhs?.kind === SK.Identifier) {
          reassignedIdentNames.add(`${sfCanon}\u0000${String(lhs.text)}`);
        } else if (
          lhs?.kind === SK.PropertyAccessExpression ||
          lhs?.kind === SK.ElementAccessExpression
        ) {
          addMutatedRootIdents(lhs.expression, true, sfCanon);
        }
      } else if (
        (node.kind === SK.ForOfStatement || node.kind === SK.ForInStatement) &&
        node.initializer
      ) {
        const fLhs = unwrap(node.initializer);
        if (fLhs?.kind === SK.Identifier) {
          reassignedIdentNames.add(`${sfCanon}\u0000${String(fLhs.text)}`);
        } else if (
          fLhs?.kind === SK.PropertyAccessExpression ||
          fLhs?.kind === SK.ElementAccessExpression
        ) {
          addMutatedRootIdents(fLhs.expression, true, sfCanon);
        }
      } else if (node.kind === SK.Identifier && assignmentTarget(node.parent)) {
        reassignedIdentNames.add(`${sfCanon}\u0000${String(node.text)}`);
      } else if (
        (node.kind === SK.PropertyAccessExpression || node.kind === SK.ElementAccessExpression) &&
        assignmentTarget(node.parent)
      ) {
        addMutatedRootIdents(node.expression, true, sfCanon);
      } else if (node.kind === SK.CallExpression && (node.arguments?.length ?? 0) >= 1) {
        const ce = unwrap(node.expression);
        const mName =
          ce?.kind === SK.PropertyAccessExpression
            ? ce.name?.text
            : ce?.kind === SK.ElementAccessExpression &&
                LITERAL_KEY.has(ce.argumentExpression?.kind)
              ? ce.argumentExpression.text
              : undefined;
        if (mName && MUTATING_COLLECTION_METHOD_NAMES.has(String(mName))) {
          addMutatedRootIdents(ce.expression, false, sfCanon);
        }
        if ((node.arguments?.length ?? 0) >= 2) {
          if (
            mName === 'defineProperty' ||
            mName === 'defineProperties' ||
            mName === 'assign' ||
            mName === 'set' ||
            mName === 'setPrototypeOf'
          ) {
            addMutatedRootIdents(node.arguments[0], true, sfCanon);
            if (mName === 'set' && (node.arguments?.length ?? 0) >= 4) {
              addMutatedRootIdents(node.arguments[3], true, sfCanon);
            }
          }
        }
      }
      if (!exState.repoDeclaresCustomCallApplyBind) {
        if (LITERAL_KEY.has(node.kind) && FN_PROTO_THIS_BIND_NAMES.has(String(node.text ?? ''))) {
          exState.repoDeclaresCustomCallApplyBind = true;
        } else if (
          node.kind === SK.MappedType ||
          node.kind === SK.TemplateLiteralType ||
          node.kind === SK.ModuleDeclaration
        ) {
          exState.repoDeclaresCustomCallApplyBind = true;
        } else if (
          node.kind === SK.MethodDeclaration ||
          node.kind === SK.MethodSignature ||
          node.kind === SK.PropertyDeclaration ||
          node.kind === SK.PropertySignature ||
          node.kind === SK.GetAccessor ||
          node.kind === SK.SetAccessor ||
          node.kind === SK.PropertyAssignment ||
          node.kind === SK.ShorthandPropertyAssignment ||
          node.kind === SK.Parameter
        ) {
          const mNameNode = node.name;
          if (
            (mNameNode?.kind === SK.Identifier || LITERAL_KEY.has(mNameNode?.kind)) &&
            FN_PROTO_THIS_BIND_NAMES.has(String(mNameNode.text ?? ''))
          ) {
            exState.repoDeclaresCustomCallApplyBind = true;
          } else if (mNameNode?.kind === SK.ComputedPropertyName) {
            const kExpr = unwrap(mNameNode.expression);
            if (
              !LITERAL_KEY.has(kExpr?.kind) ||
              FN_PROTO_THIS_BIND_NAMES.has(String(kExpr.text ?? ''))
            ) {
              exState.repoDeclaresCustomCallApplyBind = true;
            }
          }
        }
      }
      if (
        !exState.repoHasConstrainedTypeParams &&
        node.kind === SK.TypeParameter &&
        node.constraint
      ) {
        exState.repoHasConstrainedTypeParams = true;
      }
      if (node.kind === SK.SetAccessor) {
        exState.repoHasSetAccessor = true;
        if (!exState.repoHasGenericSetAccessor) {
          for (let p = node.parent; p; p = p.parent) {
            if ((p.typeParameters?.length ?? 0) > 0) {
              exState.repoHasGenericSetAccessor = true;
              break;
            }
          }
        }
      }
      if (
        ((node.parameters ?? []) as AnyNode[]).some(
          (pr, idx) => idx === 0 && (pr.name?.kind === SK.ThisKeyword || pr.name?.text === 'this'),
        )
      ) {
        exState.repoHasExplicitThisCallable = true;
        if (node.kind === SK.GetAccessor || node.kind === SK.SetAccessor) {
          const accName = node.name;
          if (
            accName &&
            (accName.kind === SK.Identifier ||
              accName.kind === SK.PrivateIdentifier ||
              LITERAL_KEY.has(accName.kind))
          ) {
            explicitThisAccessorNames.add(String(accName.text));
          } else {
            const directNum = staticNumericLiteralText(accName);
            if (directNum !== undefined) {
              explicitThisAccessorNames.add(directNum);
            } else if (accName?.kind === SK.ComputedPropertyName) {
              const kExpr = unwrap(accName.expression);
              const compNum = staticNumericLiteralText(kExpr);
              if (kExpr && LITERAL_KEY.has(kExpr.kind)) {
                explicitThisAccessorNames.add(String(kExpr.text));
              } else if (compNum !== undefined) {
                explicitThisAccessorNames.add(compNum);
              } else {
                exState.hasComputedExplicitThisAccessor = true;
              }
            }
          }
        }
      }
      if (node.index !== undefined) {
        const nk = node.kind as number;
        if (
          (nk === SK.ClassDeclaration ||
            nk === SK.ClassExpression ||
            nk === SK.InterfaceDeclaration) &&
          hasEnclosingTypeParams(node.parent)
        ) {
          enclosingGenericContainerKeys.add(`${sfCanon}:${node.index}`);
        }
        if (
          !isJsFile &&
          !DECLARATION_FILE.test(path) &&
          node.body &&
          (nk === SK.FunctionDeclaration ||
            nk === SK.MethodDeclaration ||
            nk === SK.Constructor ||
            nk === SK.ArrowFunction ||
            nk === SK.FunctionExpression ||
            nk === SK.GetAccessor ||
            nk === SK.SetAccessor)
        ) {
          tsBodySigDeclKeys.add(`${sfCanon}:${node.index}`);
        }
        if (
          nk === SK.FunctionDeclaration ||
          nk === SK.MethodDeclaration ||
          nk === SK.MethodSignature ||
          nk === SK.CallSignature ||
          nk === SK.ArrowFunction ||
          nk === SK.FunctionExpression ||
          nk === SK.FunctionType ||
          nk === SK.ConstructorType
        ) {
          const hKey = `${sfCanon}:${node.index}`;
          if (node.type?.kind === SK.TypePredicate) {
            if (
              nk === SK.FunctionDeclaration ||
              nk === SK.MethodDeclaration ||
              nk === SK.MethodSignature ||
              nk === SK.CallSignature
            ) {
              definitePredDeclKeys.add(hKey);
            }
          } else if (isAstProvablyNonPredSig(node, isJsFile)) {
            nonPredSigKeys.add(hKey);
            if (
              nk === SK.FunctionDeclaration ||
              nk === SK.MethodDeclaration ||
              nk === SK.MethodSignature ||
              nk === SK.CallSignature
            ) {
              predFreeDeclKeys.add(hKey);
            }
          }
          if (!isJsFile && nk !== SK.ConstructorType) {
            const params = (node.parameters ?? []) as AnyNode[];
            const allPrimParams = params.every(
              (pr) =>
                pr.name?.kind !== SK.ThisKeyword &&
                !pr.dotDotDotToken &&
                Boolean(pr.type) &&
                isAstPurePrimitiveOrEmptyType(pr.type),
            );
            const usesArgs =
              nk !== SK.ArrowFunction &&
              nk !== SK.FunctionType &&
              nk !== SK.MethodSignature &&
              nk !== SK.CallSignature &&
              Boolean(node.body) &&
              fnBodyUsesArguments(node.body);
            if (allPrimParams && !usesArgs) {
              if (params.length > 0) primOnlyParamsSigKeys.add(hKey);
              if (node.type && isAstPurePrimitiveOrEmptyType(node.type)) {
                primOnlySigKeys.add(hKey);
              }
            }
          }
        } else if (
          (nk === SK.InterfaceDeclaration || nk === SK.TypeLiteral) &&
          !node.heritageClauses
        ) {
          const hKey = `${sfCanon}:${node.index}`;
          const members = (node.members ?? []) as AnyNode[];
          if (!members.some((m) => m.kind === SK.CallSignature)) nonCallContainerKeys.add(hKey);
          if (!members.some((m) => m.kind === SK.ConstructSignature))
            nonCtorContainerKeys.add(hKey);
          if (
            !isJsFile &&
            members.every((m) => {
              const mk = m.kind as number;
              if (
                mk !== SK.PropertySignature &&
                mk !== SK.MethodSignature &&
                mk !== SK.GetAccessor &&
                mk !== SK.SetAccessor
              ) {
                return false;
              }
              const mn = m.name;
              return Boolean(
                mn &&
                  (mn.kind === SK.Identifier ||
                    mn.kind === SK.PrivateIdentifier ||
                    mn.kind === SK.NumericLiteral ||
                    LITERAL_KEY.has(mn.kind)) &&
                  !STDLIB_NS_SENTINEL_PROPS.has(String(mn.text ?? '')),
              );
            })
          ) {
            nonStdlibNsContainerKeys.add(hKey);
          }
        } else if (nk === SK.ObjectLiteralExpression && !isJsFile) {
          const hKey = `${sfCanon}:${node.index}`;
          const props = (node.properties ?? []) as AnyNode[];
          if (
            props.every((pr) => {
              const pk = pr.kind as number;
              if (
                pk !== SK.PropertyAssignment &&
                pk !== SK.ShorthandPropertyAssignment &&
                pk !== SK.MethodDeclaration &&
                pk !== SK.GetAccessor &&
                pk !== SK.SetAccessor
              ) {
                return false;
              }
              const pn = pr.name;
              return Boolean(
                pn &&
                  (pn.kind === SK.Identifier ||
                    pn.kind === SK.PrivateIdentifier ||
                    pn.kind === SK.NumericLiteral ||
                    LITERAL_KEY.has(pn.kind)) &&
                  !STDLIB_NS_SENTINEL_PROPS.has(String(pn.text ?? '')),
              );
            })
          ) {
            nonStdlibNsContainerKeys.add(hKey);
          }
        } else if (
          nk === SK.VariableDeclaration ||
          nk === SK.PropertyDeclaration ||
          nk === SK.PropertySignature ||
          nk === SK.Parameter ||
          nk === SK.BindingElement
        ) {
          const hKey = `${sfCanon}:${node.index}`;
          if (
            (nk === SK.PropertyDeclaration || nk === SK.PropertySignature || nk === SK.Parameter) &&
            hasModifier(node, SK.ReadonlyKeyword)
          ) {
            readonlyPropDeclKeys.add(hKey);
          }
          if (node.type) {
            if (
              (node.type.kind === SK.FunctionType || node.type.kind === SK.ConstructorType) &&
              node.type.type?.kind === SK.TypePredicate
            ) {
              definitePredDeclKeys.add(hKey);
            } else if (isProvablyPredicateFreeTypeNode(node.type)) {
              predFreeDeclKeys.add(hKey);
            }
          } else if (nk === SK.VariableDeclaration) {
            const init = unwrapNoCast(node.initializer);
            if (
              init &&
              (init.kind === SK.AsExpression || init.kind === SK.TypeAssertionExpression)
            ) {
              if (
                init.type &&
                (init.type.kind === SK.FunctionType || init.type.kind === SK.ConstructorType) &&
                init.type.type?.kind === SK.TypePredicate
              ) {
                definitePredDeclKeys.add(hKey);
              } else if (init.type && isProvablyPredicateFreeTypeNode(init.type)) {
                predFreeDeclKeys.add(hKey);
              }
            } else if (
              init &&
              (init.kind === SK.ArrowFunction || init.kind === SK.FunctionExpression)
            ) {
              if (init.type?.kind === SK.TypePredicate) definitePredDeclKeys.add(hKey);
              else if (isAstProvablyNonPredSig(init, isJsFile)) predFreeDeclKeys.add(hKey);
            } else if (init && NOT_A_VALUE.has(init.kind)) {
              predFreeDeclKeys.add(hKey);
            }
          }
        }
      }
      let inner = container;
      const kind = declKind(node);
      if (kind) {
        const raw = kind === 'constructor' ? 'constructor' : nameOf(node);
        if (raw && decls.length >= maxDecls) exState.partial = true;
        else if (raw) {
          const name = oneLine(raw);
          const nameNode = node.name ?? node;
          const id = decls.length;
          decls.push({
            id,
            path,
            name,
            kind,
            line: at(nameNode),
            endLine: lineAt(starts, node.end),
            container,
          });
          declByKey.set(`${path}:${node.pos}:${node.end}`, id);
          const inGenericScope = hasEnclosingTypeParams(node.parent);
          const isPlainNonGenericFnInit =
            !inGenericScope &&
            (kind === 'variable' || kind === 'property') &&
            isFunctionInit(node) &&
            !node.type &&
            !node.jsDoc?.length &&
            (unwrap(node.initializer)?.typeParameters?.length ?? 0) === 0;
          const isPlainNonGenericMemberSig =
            !inGenericScope &&
            kind === 'member' &&
            (node.typeParameters?.length ?? 0) === 0 &&
            (node.parent?.typeParameters?.length ?? 0) === 0 &&
            !node.parent?.heritageClauses &&
            (node.kind === SK.MethodSignature ||
              (node.kind === SK.PropertySignature &&
                node.type?.kind === SK.FunctionType &&
                (node.type.typeParameters?.length ?? 0) === 0));
          if (
            !isPlainNonGenericFnInit &&
            !isPlainNonGenericMemberSig &&
            ((node.typeParameters?.length ?? 0) > 0 ||
              (node.parent?.typeParameters?.length ?? 0) > 0 ||
              inGenericScope ||
              (kind === 'class' && Boolean(node.heritageClauses)) ||
              kind === 'variable' ||
              kind === 'property' ||
              kind === 'member' ||
              kind === 'accessor')
          ) {
            potentiallyGenericDeclIds.add(id);
          }
          if (
            kind === 'function' ||
            kind === 'method' ||
            kind === 'constructor' ||
            kind === 'member'
          ) {
            const isStatic = kind === 'method' && hasModifier(node, SK.StaticKeyword);
            const overKey = `${kind}:${isStatic ? '1' : '0'}:${name}`;
            const hasBody = kind !== 'member' && Boolean(node.body);
            let pMap = scopeOverloads.get(node.parent);
            if (!pMap) {
              pMap = new Map();
              scopeOverloads.set(node.parent, pMap);
            }
            const prev = pMap.get(overKey);
            if (prev && (kind === 'member' || !prev.hasBody)) {
              decls[prev.id]!.overload = true;
            }
            pMap.set(overKey, { id, hasBody });
          }
          if (kind !== 'variable' || isFunctionInit(node)) callableNames.add(name);
          inner = id;
          if (
            hasDecorator(node) ||
            ((kind === 'method' || kind === 'constructor' || kind === 'accessor') &&
              (node.parameters ?? []).some(hasDecorator))
          )
            decorated.add(id);
          if (
            (kind === 'function' || kind === 'class') &&
            hasModifier(node, SK.ExportKeyword) &&
            hasModifier(node, SK.DefaultKeyword)
          )
            pushAliasName(id, 'default');
          if ((kind === 'class' || kind === 'interface') && node.heritageClauses) {
            for (const clause of node.heritageClauses as AnyNode[]) {
              for (const type of (clause.types ?? []) as AnyNode[]) {
                if (!calleeName(type.expression)) externalBases.add(id);
              }
            }
          }
        }
      }
      if (trackBarrels) {
        if (node.kind === SK.ExportDeclaration && node.moduleSpecifier?.kind === SK.StringLiteral) {
          const targets = resolveScriptSpec(node.moduleSpecifier.text as string, path);
          if (!node.exportClause) {
            addStarEdge(targets);
          } else if (
            node.exportClause.kind === SK.NamespaceExport &&
            (node.exportClause.name?.kind === SK.Identifier ||
              node.exportClause.name?.kind === SK.StringLiteral)
          ) {
            addNsEdge(oneLine(node.exportClause.name.text as string), targets);
          } else if (node.exportClause.kind === SK.NamedExports) {
            for (const el of (node.exportClause.elements ?? []) as AnyNode[]) {
              if (el.name?.kind === SK.Identifier || el.name?.kind === SK.StringLiteral) {
                const exp = oneLine(el.name.text as string);
                const imp = oneLine((el.propertyName?.text ?? el.name.text) as string);
                addNamedEdge(exp, imp, targets);
              }
            }
          }
        } else if (node.kind === SK.ExportAssignment) {
          const expr = unwrap(node.expression);
          if (expr?.kind === SK.Identifier) {
            pendingLocalExports.push({
              exported: 'default',
              local: expr.text as string,
              isExportEquals: Boolean(node.isExportEquals),
            });
          } else {
            const innerCall = expr?.kind === SK.AwaitExpression ? unwrap(expr.expression) : expr;
            if (isModuleCall(innerCall)) {
              const targets = resolveScriptSpec(innerCall.arguments[0].text as string, path);
              addNsEdge('default', targets);
              if (node.isExportEquals) addStarEdge(targets);
            }
          }
        } else if (
          node.kind === SK.VariableDeclaration &&
          node.name?.kind === SK.Identifier &&
          node.initializer
        ) {
          const init = unwrap(node.initializer);
          const innerCall = init?.kind === SK.AwaitExpression ? unwrap(init.expression) : init;
          if (isModuleCall(innerCall)) {
            const targets = resolveScriptSpec(innerCall.arguments[0].text as string, path);
            if (targets.length > 0)
              localBindings.set(node.name.text as string, { kind: 'ns', targets });
          }
        }
      }
      if (
        node.kind === SK.ImportType &&
        node.argument?.kind === SK.LiteralType &&
        node.argument.literal?.kind === SK.StringLiteral
      ) {
        const spec = node.argument.literal.text;
        if (typeof spec === 'string') {
          for (const t of resolveScriptSpec(spec, path)) exState.recordFileDep(path, t);
        }
      } else if (
        node.kind === SK.CallExpression &&
        (node.expression?.kind === SK.ImportKeyword ||
          (node.expression?.kind === SK.Identifier && node.expression.text === 'require')) &&
        node.arguments?.[0]?.kind === SK.StringLiteral
      ) {
        const spec = node.arguments[0].text;
        if (typeof spec === 'string') {
          for (const t of resolveScriptSpec(spec, path)) exState.recordFileDep(path, t);
        }
      }
      if (node.kind === SK.ModuleDeclaration && node.name?.kind === SK.StringLiteral) {
        ambientModuleSpecs.add(String(node.name.text));
      } else if (
        node.kind === SK.InterfaceDeclaration &&
        node.name?.kind === SK.Identifier &&
        inModuleOrScriptScope(node)
      ) {
        repoMergedInterfaceNames.add(String(node.name.text));
      } else if (
        node.kind === SK.FunctionDeclaration &&
        !node.body &&
        inModuleOrScriptScope(node)
      ) {
        const mergedFnName =
          node.name?.kind === SK.Identifier
            ? String(node.name.text)
            : hasModifier(node, SK.DefaultKeyword)
              ? 'default'
              : '';
        if (mergedFnName) repoMergedFunctionNames.add(mergedFnName);
      }
      const recordExternalNpmImport = (declNode: AnyNode, rawSpec: unknown): void => {
        if (typeof rawSpec !== 'string' || declNode?.index === undefined) return;
        const rootMod = rawSpec.startsWith('@')
          ? rawSpec.split('/').slice(0, 2).join('/')
          : (rawSpec.split('/')[0] ?? '');
        if (
          (declared.has(rootMod) || declared.has(rawSpec)) &&
          !rawSpec.startsWith('node:') &&
          !NODE_BUILTIN_MODULES.has(rawSpec) &&
          !NODE_BUILTIN_MODULES.has(rootMod) &&
          !possiblyHere(rawSpec, path) &&
          resolveScriptSpec(rawSpec, path).length === 0 &&
          !snapshotNodeModulePaths.some(
            (np) =>
              np.includes(`node_modules/${rootMod}/`) ||
              np.includes(`node_modules/@types/${rootMod.replace(/^@/, '').replace('/', '__')}/`),
          )
        ) {
          externalNpmImportDeclSpecs.set(`${sfCanon}:${declNode.index}`, rawSpec);
          if (declNode.name?.kind === SK.Identifier) {
            unresolvedExternalImportByFileAndLocal.set(
              `${sfCanon}\u0000${String(declNode.name.text)}`,
              rawSpec,
            );
          }
        }
      };
      if (node.kind === SK.ImportSpecifier && node.name?.kind === SK.Identifier) {
        callableNames.add(node.name.text);
        const imported = node.propertyName?.text ?? node.name.text;
        callableNames.add(oneLine(imported));
        globalImportedExportNames.add(oneLine(imported));
        importSpecs.push({ file: path, imported, local: node.name.text });
        if (imported !== node.name.text)
          aliases.set(`${path}\u0000${node.name.text}`, oneLine(imported));
        const modSpec = node.parent?.parent?.parent?.moduleSpecifier;
        if (modSpec?.kind === SK.StringLiteral) {
          recordExternalNpmImport(node, modSpec.text);
          if (trackBarrels) {
            const targets = resolveScriptSpec(modSpec.text as string, path);
            if (targets.length > 0)
              localBindings.set(node.name.text as string, {
                kind: 'sym',
                targets,
                imported: oneLine(imported),
              });
          }
        }
      } else if (node.kind === SK.ImportClause && node.name?.kind === SK.Identifier) {
        callableNames.add(node.name.text);
        globalImportedExportNames.add('default');
        const spec = node.parent?.moduleSpecifier?.text;
        recordExternalNpmImport(node, spec);
        if (typeof spec === 'string' && possiblyHere(spec, path))
          aliases.set(`${path}\u0000${node.name.text}`, 'default');
        if (trackBarrels && typeof spec === 'string') {
          const targets = resolveScriptSpec(spec, path);
          if (targets.length > 0)
            localBindings.set(node.name.text as string, {
              kind: 'sym',
              targets,
              imported: 'default',
            });
        }
      } else if (
        (node.kind === SK.NamespaceImport || node.kind === SK.ModuleDeclaration) &&
        node.name?.kind === SK.Identifier
      ) {
        moduleNames.add(node.name.text);
        if (node.kind === SK.NamespaceImport) exState.repoHasStarOrNsImport = true;
        if (
          node.kind === SK.NamespaceImport &&
          node.parent?.parent?.moduleSpecifier?.kind === SK.StringLiteral
        ) {
          const nsSpec = node.parent.parent.moduleSpecifier.text as string;
          recordExternalNpmImport(node, nsSpec);
          if (trackBarrels) {
            const targets = resolveScriptSpec(nsSpec, path);
            if (targets.length > 0)
              localBindings.set(node.name.text as string, { kind: 'ns', targets });
          }
        }
      } else if (
        node.kind === SK.ImportEqualsDeclaration &&
        node.name?.kind === SK.Identifier &&
        node.moduleReference?.kind === SK.ExternalModuleReference
      ) {
        moduleNames.add(node.name.text);
        exState.repoHasStarOrNsImport = true;
        if (node.moduleReference.expression?.kind === SK.StringLiteral) {
          const eqSpec = node.moduleReference.expression.text as string;
          recordExternalNpmImport(node, eqSpec);
          if (trackBarrels) {
            const targets = resolveScriptSpec(eqSpec, path);
            if (targets.length > 0)
              localBindings.set(node.name.text as string, { kind: 'ns', targets });
          }
        }
      } else if (
        node.kind === SK.NamespaceExport &&
        (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
      ) {
        moduleNames.add(node.name.text);
        namespaceExports.add(node.name.text);
        exState.repoHasStarOrNsImport = true;
      } else if (
        node.kind === SK.ExportSpecifier &&
        (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
      ) {
        const exported = oneLine(node.name.text);
        callableNames.add(exported);
        const local = node.propertyName?.text ?? node.name.text;
        callableNames.add(oneLine(local));
        if (node.parent?.parent?.moduleSpecifier) {
          globalImportedExportNames.add(oneLine(local));
        } else {
          localExportedIdents.add(String(local));
          if (trackBarrels) {
            pendingLocalExports.push({ exported, local: local as string });
          }
        }
      }
      pushChildrenWithContainerReversed(node, inner, stack);
    }

    for (const cand of candidateUnannotatedConsts) {
      if (!localExportedIdents.has(cand.name) && (localIdentRefs.get(cand.name) ?? 0) <= 2) {
        unaliasedConstDeclKeys.add(`${sfCanon}:${cand.index}`);
      }
    }
    if (trackBarrels && pendingLocalExports.length > 0) {
      for (const pe of pendingLocalExports) {
        const bound = localBindings.get(pe.local);
        if (!bound) continue;
        if (bound.kind === 'ns') {
          addNsEdge(pe.exported, bound.targets);
          namespaceExports.add(pe.exported);
          if (pe.isExportEquals) addStarEdge(bound.targets);
        } else {
          addNamedEdge(pe.exported, bound.imported, bound.targets);
        }
      }
    }
  };

  walkHeader(path, sf);
  // Track per-file module syntax, ambient declarations, declared names, and outgoing dependencies
  // so incremental commit advances can compute exact transitive invalidation sets.
  const stmts = (sf.statements ?? []) as AnyNode[];
  const hasMod = stmts.some(
    (st) =>
      st.kind === SK.ImportDeclaration ||
      st.kind === SK.ExportDeclaration ||
      st.kind === SK.ExportAssignment ||
      hasModifier(st, SK.ExportKeyword),
  );
  exState.fileHasModuleSyntax.set(path, hasMod);
  let hasAmbient = false;
  for (const st of stmts) {
    if (st.kind === SK.ModuleDeclaration && hasModifier(st, SK.DeclareKeyword)) {
      hasAmbient = true;
    }
    if (st.kind === SK.ImportDeclaration || st.kind === SK.ExportDeclaration) {
      const spec = st.moduleSpecifier;
      if (spec && typeof spec.text === 'string') {
        for (const t of resolveScriptSpec(spec.text, path)) exState.recordFileDep(path, t);
      }
    }
    if (
      st.kind === SK.ImportEqualsDeclaration &&
      st.moduleReference?.kind === SK.ExternalModuleReference
    ) {
      const expr = st.moduleReference.expression;
      if (expr && typeof expr.text === 'string') {
        for (const t of resolveScriptSpec(expr.text, path)) exState.recordFileDep(path, t);
      }
    }
  }
  exState.fileHasAmbientDecl.set(path, hasAmbient);
  let nameSet = exState.fileDeclaredNames.get(path);
  if (!nameSet) {
    nameSet = new Set();
    exState.fileDeclaredNames.set(path, nameSet);
  }
  for (let di = decls.length - 1; di >= 0; di--) {
    const d = decls[di]!;
    if (d.path !== path) break;
    nameSet.add(d.name);
  }
}

export function propagateRepoClassRisk(exState: ExtractState): void {
  const {
    aliases,

    repoClassDescriptors,
  } = exState;
  const propagateRepoClassRisk = (): void => {
    if (repoClassDescriptors.length === 0) return;
    const byName = new Map<string, RepoClassDescriptor[]>();
    for (const desc of repoClassDescriptors) {
      if (!desc.name) continue;
      let list = byName.get(desc.name);
      if (!list) {
        list = [];
        byName.set(desc.name, list);
      }
      list.push(desc);
    }
    const reverseAdj = new Map<RepoClassDescriptor, RepoClassDescriptor[]>();
    const queue: RepoClassDescriptor[] = [];
    for (const desc of repoClassDescriptors) {
      if (desc.hasDirectRisk) queue.push(desc);
      if (desc.extendsBaseNames.length === 0) continue;
      for (const bn of desc.extendsBaseNames) {
        const lookupNames = [bn];
        const aliasTarget = aliases.get(`${desc.filePath}\u0000${bn}`);
        if (aliasTarget && aliasTarget !== bn && aliasTarget !== 'default')
          lookupNames.push(aliasTarget);
        for (const tn of lookupNames) {
          for (const parentDesc of byName.get(tn) ?? []) {
            if (parentDesc === desc) continue;
            let kids = reverseAdj.get(parentDesc);
            if (!kids) {
              kids = [];
              reverseAdj.set(parentDesc, kids);
            }
            if (!kids.includes(desc)) kids.push(desc);
          }
        }
      }
    }
    let headIdx = 0;
    while (headIdx < queue.length) {
      const cur = queue[headIdx++]!;
      for (const child of reverseAdj.get(cur) ?? []) {
        if (!child.hasDirectRisk && !child.hasInheritedRisk) {
          child.hasInheritedRisk = true;
          queue.push(child);
        }
      }
    }
  };

  // Transitively closes `scriptWholeSet` and `scriptReachedExports` across all barrel re-export,
  // local re-export, and `export * as Ns` edges recorded during `walkHeader`, before `collectWork`.
  propagateRepoClassRisk();
}

export function closeScriptBarrels(exState: ExtractState): void {
  const {
    scriptFiles,

    scriptNames,
    scriptNameOrigin,
    scriptEscapes,
    scriptWholeSet,
    scriptReachedExports,
    headerStarReexports,
    headerNsExports,
    headerNamedReexports,
    escapes,

    resolveScriptSpec,
  } = exState;
  const closeScriptBarrels = (): void => {
    propagateRepoClassRisk(exState);
    if (scriptFiles.analysed.length === 0) return;
    type QueueItem =
      | { kind: 'whole'; file: string; origin: { path: string; line: number } }
      | { kind: 'export'; file: string; exp: string; origin: { path: string; line: number } };
    const queue: QueueItem[] = [];
    const seenWholeQueued = new Set<string>();
    const enqueueWhole = (file: string, origin: { path: string; line: number }): void => {
      if (seenWholeQueued.has(file)) return;
      seenWholeQueued.add(file);
      if (!scriptWholeSet.has(file)) {
        scriptWholeSet.add(file);
        escapes.push({ path: origin.path, line: origin.line, file });
      }
      queue.push({ kind: 'whole', file, origin });
    };
    const enqueueExport = (
      file: string,
      exp: string,
      origin: { path: string; line: number },
    ): void => {
      let set = scriptReachedExports.get(file);
      if (set?.has(exp)) return;
      if (!set) {
        set = new Set<string>();
        scriptReachedExports.set(file, set);
      }
      set.add(exp);
      queue.push({ kind: 'export', file, exp, origin });
    };

    for (const e of scriptEscapes) {
      enqueueWhole(e.file, { path: e.path, line: e.line });
    }
    const defaultOrigin = { path: scriptFiles.analysed[0]!.path, line: 1 };
    for (const sf of scriptFiles.analysed) {
      const origin = { path: sf.path, line: 1 };
      for (const spec of sf.namedSpecs) {
        for (const file of resolveScriptSpec(spec, sf.path)) {
          for (const rawName of sf.names) {
            enqueueExport(file, oneLine(rawName), origin);
          }
        }
      }
    }
    for (const [file, list] of headerNsExports) {
      for (const entry of list) {
        if (scriptNames.has(entry.exported)) {
          const originPath = scriptNameOrigin.get(entry.exported) ?? defaultOrigin.path;
          enqueueExport(file, entry.exported, { path: originPath, line: 1 });
        }
      }
    }
    for (const [file, list] of headerNamedReexports) {
      for (const entry of list) {
        if (scriptNames.has(entry.exported)) {
          const originPath = scriptNameOrigin.get(entry.exported) ?? defaultOrigin.path;
          enqueueExport(file, entry.exported, { path: originPath, line: 1 });
        }
      }
    }

    let head = 0;
    while (head < queue.length && head < 50_000) {
      const item = queue[head++]!;
      if (item.kind === 'whole') {
        for (const t of headerStarReexports.get(item.file) ?? []) {
          enqueueWhole(t, item.origin);
        }
        for (const entry of headerNsExports.get(item.file) ?? []) {
          for (const t of entry.targets) enqueueWhole(t, item.origin);
        }
        for (const entry of headerNamedReexports.get(item.file) ?? []) {
          for (const t of entry.targets) enqueueExport(t, entry.imported, item.origin);
        }
      } else {
        for (const entry of headerNsExports.get(item.file) ?? []) {
          if (entry.exported === item.exp) {
            for (const t of entry.targets) enqueueWhole(t, item.origin);
          }
        }
        for (const entry of headerNamedReexports.get(item.file) ?? []) {
          if (entry.exported === item.exp) {
            for (const t of entry.targets) enqueueExport(t, entry.imported, item.origin);
          }
        }
        if (item.exp !== 'default') {
          for (const t of headerStarReexports.get(item.file) ?? []) {
            enqueueExport(t, item.exp, item.origin);
          }
        }
      }
    }
  };
  closeScriptBarrels();
}
