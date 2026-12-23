/**
 * Stage 2 analysis pass: collects call sites, value uses, module escapes, computed keys,
 * stdlib/mutator/explicit-this candidates, and contextual nodes per SourceFile.
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import {
  assignmentTarget,
  builtinReflectOrObject,
  calleeName,
  contextRoot,
  contextual,
  declKind,
  FN_PROTO_THIS_BIND_NAMES,
  hasModifier,
  isCandidateHeapWritePayload,
  isDiscardingOrPrimitiveParent,
  isGlobalObjExpr,
  isInTypePosition,
  isModuleCall,
  isProvablyPredicateFreeTypeNode,
  isSafeConstructorComparisonOrName,
  isStaticProtoMemberSlot,
  isSyntacticallySafeOrContextual,
  LITERAL_KEY,
  lineAt,
  lineStarts,
  MUTATING_COLLECTION_METHOD_NAMES,
  NO_MEMBERS,
  NOT_A_VALUE,
  nameOf,
  oneLine,
  outer,
  outerNoCast,
  plainPattern,
  STDLIB_BRIDGE_AND_NAMESPACE_KEYS,
  STDLIB_HAZARD_MEMBER_NAMES,
  staticKeyTextOfNode,
  staticMemberKeyName,
  staticNumericLiteralText,
  unwrap,
  unwrapNoCast,
  VALUE_ASSIGN_OPS,
  WRAPPERS,
} from './extract-ast.ts';
import type { ExtractState } from './extract-state.ts';
import type {
  AnyNode,
  EvolvingDestructStep,
  EvolvingWriteCand,
  FileWork,
  SourceFile,
} from './extract-types.ts';

export function collectWork(exState: ExtractState, path: string, sf: SourceFile): FileWork {
  const {
    decls,
    calls,
    globalStringCode,
    declByKey,
    callableNames,
    aliases,
    moduleNames,
    scriptNames,
    scriptWholeSet,
    scriptReachedExports,
    nonPredSigKeys,

    explicitThisAccessorNames,

    repoMergedInterfaceNames,
    repoMergedFunctionNames,

    pushUnresolvedImport,
    pushChildrenReversed,
    pushChildrenWithContainerReversed,
    room,
  } = exState;
  const collectWork = (path: string, sf: SourceFile): FileWork => {
    const anySf = sf as AnyNode;
    const sfCanon = String(anySf.path);
    const starts = lineStarts(anySf.text);
    const at = (n: AnyNode) => lineAt(starts, n.getStart(anySf));
    const requireVars = new Map<string, AnyNode>();
    const localExported = new Set<string>();
    const fileReachedExports = scriptReachedExports.get(path);
    const work: FileWork = {
      path,
      sf,
      starts,
      calleeNodes: [],
      callNodes: [],
      callIndex: [],
      callArgs: [],
      reflective: [],
      dynamicCallNodes: [],
      syntacticSpecialCalls: new Set(),
      stdlibMemberReads: [],
      stdlibDestructReads: [],
      stdlibWideningNodes: [],
      escapedStdlibExprNodes: [],
      paramPropNodes: [],
      exportedValueNodes: [],
      typedClosureNodes: [],
      overloadedImplNodes: [],
      heritageCheckPairs: [],
      classDeclNodes: [],
      computedObjLitNodes: [],
      thisNodes: [],
      taggedTemplateNodes: [],
      globalEnumNodes: [],
      uncalledArgs: [],
      timerArgNodes: [],
      ctorReceiverNodes: [],
      propDescriptorsNodes: [],
      argumentsNodes: [],
      spreadCallArgs: [],
      forOfAssignNodes: [],
      heapSlotWrites: [],
      seenHeapWriteCalls: new Set(),
      uncalledMutatorReads: [],
      uncalledFnProtoReads: [],
      explicitThisAccessorSites: [],
      selfThisCheckNodes: [],
      explicitTypeArgSites: [],
      defaultTypeParamNodes: [],
      valueNodes: [],
      valueUse: [],
      valueQuiet: [],
      shorthandNodes: [],
      specNodes: [],
      reexportSpecs: [],
      escapeSpecs: [],
      escapeNodes: [],
      escapeVia: [],
      contextNodes: [],
      contextCall: [],
      contextJsx: [],
      contextTop: [],
      computedNodes: [],
      computedKeys: [],
      computedReflective: [],
      aliasNodes: [],
      aliasName: [],
      exportTargetNodes: [],
      scriptDeclNodes: [],
      nameUses: [],
      jsxCompNodes: [],
      jsxSpreadNodes: [],
      evolvingDeclNodes: [],
      evolvingWriteCands: [],
      evolvingReadNodes: [],
      evolvingCapExceededNode: null,
      elemAccessUnionNodes: [],
      inKeywordNodes: [],
      baseNodes: [],
      baseOwner: [],
    };

    const evolvingVarNames = new Set<string>();
    const recordEvolvingDecl = (identNode: AnyNode): void => {
      evolvingVarNames.add(String(identNode.text));
      if (work.evolvingDeclNodes.length < 2048 && room()) {
        work.evolvingDeclNodes.push(identNode);
      } else if (!work.evolvingCapExceededNode) {
        work.evolvingCapExceededNode = identNode;
      }
    };
    // Pass A on live sf: calls, specifiers, heritage bases, export aliases, dynamic evaluation.
    const fileInterfaceNames = new Set<string>();
    const topDecls: { node: AnyNode; name: string; isDefault: boolean }[] = [];
    const stack1: [AnyNode, number | null][] = [[anySf, null]];
    while (stack1.length > 0) {
      const [node, container] = stack1.pop() as [AnyNode, number | null];
      if (node.kind === SK.InterfaceDeclaration && node.name?.text) {
        fileInterfaceNames.add(String(node.name.text));
      }
      if (node.kind === SK.VariableDeclaration && node.name?.kind === SK.Identifier && !node.type) {
        const uInit = node.initializer ? unwrapNoCast(node.initializer) : null;
        const isConstVar = ((node.parent?.flags ?? 0) & NodeFlags.Const) !== 0;
        const isEvolvingLet =
          !isConstVar &&
          (!uInit ||
            uInit.kind === SK.NullKeyword ||
            uInit.kind === SK.UndefinedKeyword ||
            uInit.kind === SK.VoidExpression);
        const isEvolvingEmptyArr =
          uInit?.kind === SK.ArrayLiteralExpression &&
          ((uInit.elements ?? []) as AnyNode[]).length === 0;
        if (isEvolvingLet || isEvolvingEmptyArr) {
          recordEvolvingDecl(node.name);
        }
      } else if (node.kind === SK.BindingElement && node.name?.kind === SK.Identifier) {
        let bp = node.parent;
        while (
          bp?.kind === SK.ObjectBindingPattern ||
          bp?.kind === SK.ArrayBindingPattern ||
          bp?.kind === SK.BindingElement
        ) {
          bp = bp.parent;
        }
        if (bp?.kind === SK.VariableDeclaration && !bp.type) {
          const isConstBp = ((bp.parent?.flags ?? 0) & NodeFlags.Const) !== 0;
          const uBpInit = node.initializer ? unwrapNoCast(node.initializer) : null;
          const isEmptyArrBp =
            uBpInit?.kind === SK.ArrayLiteralExpression &&
            ((uBpInit.elements ?? []) as AnyNode[]).length === 0;
          if (!isConstBp || isEmptyArrBp) {
            recordEvolvingDecl(node.name);
          }
        }
      }
      let inner = container;
      const kind = declKind(node);
      if (kind) {
        const id = declByKey.get(`${path}:${node.pos}:${node.end}`);
        if (id !== undefined) {
          inner = id;
          const d = decls[id]!;
          if (
            container === null &&
            (kind === 'function' || kind === 'variable' || kind === 'class')
          ) {
            const isDefault =
              (kind === 'function' || kind === 'class') &&
              hasModifier(node, SK.ExportKeyword) &&
              hasModifier(node, SK.DefaultKeyword);
            topDecls.push({ node: node.name ?? node, name: d.name, isDefault });
          } else if (
            (kind === 'method' ||
              kind === 'property' ||
              kind === 'accessor' ||
              kind === 'member') &&
            (scriptWholeSet.has(path) || scriptNames.has(d.name)) &&
            room()
          ) {
            work.scriptDeclNodes.push(node.name ?? node);
          }
          if ((kind === 'class' || kind === 'interface') && node.heritageClauses) {
            for (const clause of node.heritageClauses as AnyNode[]) {
              for (const type of (clause.types ?? []) as AnyNode[]) {
                const base = calleeName(type.expression);
                if (base) {
                  work.baseNodes.push(base);
                  work.baseOwner.push(id);
                }
              }
            }
          }
        }
      } else if (
        node.kind === SK.PropertyDeclaration ||
        node.kind === SK.PropertyAssignment ||
        node.kind === SK.ShorthandPropertyAssignment
      ) {
        const rawProp = nameOf(node);
        if (rawProp) {
          const propName = oneLine(rawProp);
          if (
            (scriptWholeSet.has(path) || scriptNames.has(propName)) &&
            (!node.initializer || !NOT_A_VALUE.has(unwrap(node.initializer)?.kind)) &&
            room()
          ) {
            work.scriptDeclNodes.push(node.name ?? node);
          }
        }
      } else if (
        node.kind === SK.Parameter &&
        node.name?.kind === SK.Identifier &&
        (hasModifier(node, SK.PublicKeyword) ||
          hasModifier(node, SK.ProtectedKeyword) ||
          hasModifier(node, SK.PrivateKeyword) ||
          hasModifier(node, SK.ReadonlyKeyword))
      ) {
        if (room()) work.paramPropNodes.push(node.name);
        const paramName = oneLine(node.name.text as string);
        if ((scriptWholeSet.has(path) || scriptNames.has(paramName)) && room()) {
          work.scriptDeclNodes.push(node.name);
        }
      }
      if (
        container === null &&
        node.kind === SK.BindingElement &&
        node.name?.kind === SK.Identifier
      ) {
        let bp = node.parent;
        while (
          bp?.kind === SK.ObjectBindingPattern ||
          bp?.kind === SK.ArrayBindingPattern ||
          bp?.kind === SK.BindingElement
        ) {
          bp = bp.parent;
        }
        if (
          bp?.kind === SK.VariableDeclaration &&
          hasModifier(bp.parent?.parent, SK.ExportKeyword)
        ) {
          topDecls.push({
            node: node.name,
            name: oneLine(node.name.text as string),
            isDefault: false,
          });
        }
      }
      if (
        node.kind === SK.ExportSpecifier &&
        (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
      ) {
        const exported = oneLine(node.name.text);
        const local = node.propertyName?.text ?? node.name.text;
        if (scriptNames.has(exported) || fileReachedExports?.has(exported))
          localExported.add(oneLine(local));
        const hasModSpec = Boolean(node.parent?.parent?.moduleSpecifier);
        const targetNode =
          (!hasModSpec || node.name.kind === SK.StringLiteral) && node.propertyName
            ? node.propertyName
            : node.name;
        work.aliasNodes.push(targetNode);
        work.aliasName.push(exported);
        if (
          scriptWholeSet.has(path) ||
          scriptNames.has(exported) ||
          fileReachedExports?.has(exported)
        ) {
          work.scriptDeclNodes.push(targetNode);
        }
        if (!hasModSpec) {
          work.exportTargetNodes.push(node.propertyName ?? node.name);
        }
        if (!node.isTypeOnly && !node.parent?.parent?.isTypeOnly && room()) {
          work.exportedValueNodes.push(targetNode);
        }
      } else if (node.kind === SK.ExportAssignment) {
        const unwrappedExpr = unwrap(node.expression);
        if (node.expression && room()) {
          work.exportedValueNodes.push(unwrappedExpr ?? node.expression);
        }
        if (unwrappedExpr?.kind === SK.Identifier) {
          work.aliasNodes.push(unwrappedExpr);
          work.aliasName.push('default');
          work.exportTargetNodes.push(unwrappedExpr);
          if (scriptWholeSet.has(path) || fileReachedExports?.has('default')) {
            localExported.add(oneLine(unwrappedExpr.text as string));
            work.scriptDeclNodes.push(unwrappedExpr);
          }
        } else if (
          node.expression &&
          (scriptWholeSet.has(path) || fileReachedExports?.has('default'))
        ) {
          work.scriptDeclNodes.push(node.expression);
        }
      } else if (
        node.kind === SK.NamespaceExport &&
        (node.name?.kind === SK.Identifier || node.name?.kind === SK.StringLiteral)
      ) {
        const exported = oneLine(node.name.text);
        if (!node.parent?.isTypeOnly && room()) {
          work.exportedValueNodes.push(node.name);
        }
        if (
          (scriptWholeSet.has(path) ||
            scriptNames.has(exported) ||
            fileReachedExports?.has(exported)) &&
          node.parent?.moduleSpecifier?.kind === SK.StringLiteral
        ) {
          work.escapeSpecs.push(node.parent.moduleSpecifier);
        }
      }
      if (
        (node.kind === SK.ImportDeclaration || node.kind === SK.ExportDeclaration) &&
        node.moduleSpecifier?.kind === SK.StringLiteral
      ) {
        work.specNodes.push(node.moduleSpecifier);
        if (node.kind === SK.ExportDeclaration) work.reexportSpecs.push(node.moduleSpecifier);
      } else if (
        node.kind === SK.ExternalModuleReference &&
        node.expression?.kind === SK.StringLiteral
      )
        work.specNodes.push(node.expression);
      else if (isModuleCall(node)) {
        work.specNodes.push(node.arguments[0]);
        const isImport = node.expression.kind === SK.ImportKeyword;
        let { node: top, parent } = outer(node);
        if (isImport && parent?.kind === SK.AwaitExpression)
          ({ node: top, parent } = outer(parent));
        const awaited = !isImport || top !== node;
        if (parent?.kind === SK.ExpressionStatement) {
          // Loaded for its side effects only.
        } else if (
          awaited &&
          parent?.kind === SK.PropertyAccessExpression &&
          parent.expression === top
        ) {
          // A member read: the checker resolves the member.
        } else if (
          awaited &&
          parent?.kind === SK.VariableDeclaration &&
          parent.initializer === top &&
          parent.name?.kind === SK.Identifier
        ) {
          requireVars.set(`${path}\u0000${parent.name.text}`, node.arguments[0]);
        } else if (
          awaited &&
          parent?.kind === SK.VariableDeclaration &&
          parent.initializer === top &&
          plainPattern(parent.name)
        ) {
          // Destructured by name: each name is counted below.
        } else work.escapeSpecs.push(node.arguments[0]);
      }
      if (node.kind === SK.CallExpression) {
        const e = unwrap(node.expression);
        const pattern =
          e?.kind === SK.PropertyAccessExpression &&
          ((e.name?.text === 'glob' && unwrap(e.expression)?.kind === SK.MetaProperty) ||
            (e.name?.text === 'context' &&
              unwrap(e.expression)?.kind === SK.Identifier &&
              unwrap(e.expression).text === 'require'));
        if (pattern)
          pushUnresolvedImport(
            path,
            at(node),
            e.name.text === 'glob' ? 'import.meta.glob(...)' : 'require.context(...)',
          );
        const loader =
          e?.kind === SK.ImportKeyword
            ? 'import'
            : e?.kind === SK.Identifier && e.text === 'require'
              ? 'require'
              : null;
        if (loader && node.arguments?.length >= 1 && node.arguments[0].kind !== SK.StringLiteral)
          pushUnresolvedImport(path, at(node), `${loader}(...)`);
      }
      if (node.kind === SK.TaggedTemplateExpression) {
        let tagExpr = unwrap(node.tag);
        while (
          tagExpr?.kind === SK.BinaryExpression &&
          tagExpr.operatorToken?.kind === SK.CommaToken
        ) {
          tagExpr = unwrap(tagExpr.right);
        }
        const tagProp =
          tagExpr?.kind === SK.PropertyAccessExpression
            ? tagExpr.name?.text
            : tagExpr?.kind === SK.ElementAccessExpression &&
                LITERAL_KEY.has(tagExpr.argumentExpression?.kind)
              ? tagExpr.argumentExpression.text
              : undefined;
        if (tagProp === 'constructor' && tagExpr.expression) {
          work.ctorReceiverNodes.push(tagExpr.expression);
        }
        if (room()) work.taggedTemplateNodes.push(node);
      }
      if (node.kind === SK.CallExpression || node.kind === SK.NewExpression) {
        let e = unwrap(node.expression);
        while (e?.kind === SK.BinaryExpression && e.operatorToken?.kind === SK.CommaToken) {
          e = unwrap(e.right);
        }
        const name =
          e?.kind === SK.Identifier
            ? e.text
            : e?.kind === SK.PropertyAccessExpression
              ? e.name?.text
              : e?.kind === SK.ElementAccessExpression &&
                  LITERAL_KEY.has(e.argumentExpression?.kind)
                ? e.argumentExpression.text
                : undefined;
        const rawFirst = node.arguments?.[0];
        const first = unwrap(rawFirst);
        if (name === 'eval') {
          exState.stringCode++;
          work.syntacticSpecialCalls.add(node);
        } else if ((name === 'setTimeout' || name === 'setInterval') && first) {
          if (LITERAL_KEY.has(first.kind) || first.kind === SK.TemplateExpression) {
            exState.stringCode++;
          } else if (first.kind === SK.SpreadElement) {
            globalStringCode.push({ path, line: at(node) });
          } else if (
            first.kind !== SK.ArrowFunction &&
            first.kind !== SK.FunctionExpression &&
            first.kind !== SK.NumericLiteral
          ) {
            work.timerArgNodes.push(first);
          }
          work.syntacticSpecialCalls.add(node);
        } else if (name === 'Function' && (node.arguments?.length ?? 0) > 0) {
          // ECMA-262 CreateDynamicFunction runs strictly in GlobalEnv, never in caller lexical scope.
          globalStringCode.push({ path, line: at(node) });
          work.syntacticSpecialCalls.add(node);
        } else if (
          name === 'constructor' &&
          (e?.kind === SK.PropertyAccessExpression || e?.kind === SK.ElementAccessExpression) &&
          e.expression
        ) {
          work.ctorReceiverNodes.push(e.expression);
          work.syntacticSpecialCalls.add(node);
        } else if (
          (e?.kind === SK.PropertyAccessExpression ||
            (e?.kind === SK.ElementAccessExpression &&
              LITERAL_KEY.has(e.argumentExpression?.kind))) &&
          builtinReflectOrObject(e.expression) !== null
        ) {
          const builtinNs = builtinReflectOrObject(e.expression)!;
          const helperMethod =
            e.kind === SK.PropertyAccessExpression ? e.name?.text : e.argumentExpression.text;
          const targetArg = node.arguments?.[0];
          const second = unwrap(node.arguments?.[1]);
          if (
            (helperMethod === 'get' && builtinNs === 'Reflect') ||
            helperMethod === 'getOwnPropertyDescriptor'
          ) {
            if (
              helperMethod === 'get' &&
              builtinNs === 'Reflect' &&
              ((node.arguments?.length ?? 0) >= 3 ||
                ((node.arguments ?? []) as AnyNode[]).some((a) => a.kind === SK.SpreadElement))
            ) {
              globalStringCode.push({ path, line: at(node) });
              exState.computedAny++;
            }
            if (
              targetArg?.kind === SK.SpreadElement ||
              node.arguments?.[1]?.kind === SK.SpreadElement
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
                globalStringCode.push({ path, line: at(node) });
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
                    siteNode: node,
                    fromReflectiveCall: true,
                  });
                }
                if (targetArg && MUTATING_COLLECTION_METHOD_NAMES.has(keyText) && room()) {
                  work.uncalledMutatorReads.push({
                    receiverExpr: targetArg,
                    keyText,
                    siteNode: node,
                  });
                }
                if (targetArg && FN_PROTO_THIS_BIND_NAMES.has(keyText) && room()) {
                  work.uncalledFnProtoReads.push({
                    receiverExpr: targetArg,
                    keyText,
                    siteNode: node,
                  });
                }
              }
              if (callableNames.has(keyText) && room()) {
                work.nameUses.push({ path, line: at(second), name: oneLine(keyText) });
              }
            } else if (targetArg && second && second.kind !== SK.NumericLiteral && room()) {
              work.computedNodes.push(targetArg);
              work.computedKeys.push(second);
              work.computedReflective.push(true);
            }
            work.syntacticSpecialCalls.add(node);
          } else if (
            helperMethod === 'getOwnPropertyDescriptors' &&
            builtinNs === 'Object' &&
            targetArg
          ) {
            if (targetArg.kind === SK.SpreadElement || isGlobalObjExpr(targetArg))
              exState.stringCode++;
            else work.propDescriptorsNodes.push(targetArg);
            work.syntacticSpecialCalls.add(node);
          }
        }
      }
      if (node.kind === SK.CallExpression || node.kind === SK.NewExpression) {
        const callee = calleeName(node.expression);
        if (callee && room()) {
          work.calleeNodes.push(callee);
          work.callNodes.push(node);
          work.callIndex.push(calls.length);
          work.callArgs.push([...((node.arguments ?? []) as AnyNode[])]);
          const inner0 = unwrap(node.expression);
          const receiver =
            inner0?.kind === SK.PropertyAccessExpression ||
            inner0?.kind === SK.ElementAccessExpression
              ? unwrap(inner0.expression)
              : undefined;
          work.reflective.push(
            (receiver?.kind === SK.Identifier &&
              (receiver.text === 'Object' || receiver.text === 'Reflect')) ||
              (inner0?.kind === SK.Identifier && inner0.text === 'Proxy'),
          );
          const isSuper =
            callee.kind === SK.SuperKeyword ||
            (inner0?.kind === SK.PropertyAccessExpression &&
              inner0.expression?.kind === SK.SuperKeyword);
          const isMember =
            inner0?.kind === SK.PropertyAccessExpression ||
            inner0?.kind === SK.ElementAccessExpression;
          const imported =
            inner0?.kind === SK.Identifier ? aliases.get(`${path}\u0000${callee.text}`) : undefined;
          calls.push({
            path,
            line: at(callee),
            name: callee.kind === SK.SuperKeyword ? 'super' : oneLine(String(callee.text)),
            caller: container,
            targets: [],
            how: 'unresolved',
            ...(isSuper ? { super: true as const } : {}),
            ...(imported ? { imported } : {}),
            ...(isMember && !isSuper ? { member: true as const } : {}),
          });
        } else if (!callee) {
          const innerExpr = unwrap(node.expression);
          const iife =
            innerExpr?.kind === SK.ArrowFunction ||
            innerExpr?.kind === SK.FunctionExpression ||
            innerExpr?.kind === SK.ClassExpression;
          if (!iife) {
            if (room()) work.dynamicCallNodes.push(node);
            for (const a of (node.arguments ?? []) as AnyNode[]) {
              if (!NOT_A_VALUE.has(unwrap(a)?.kind) && room()) work.uncalledArgs.push(a);
            }
          } else if (
            (innerExpr?.kind === SK.ArrowFunction ||
              innerExpr?.kind === SK.FunctionExpression ||
              innerExpr?.kind === SK.ClassExpression) &&
            (Boolean(innerExpr.type) ||
              (innerExpr.typeParameters?.length ?? 0) > 0 ||
              outerNoCast(innerExpr).top !== outer(innerExpr).node) &&
            room()
          ) {
            work.dynamicCallNodes.push(node);
          }
        }
      }
      pushChildrenWithContainerReversed(node, inner, stack1);
    }

    for (const td of topDecls) {
      if (
        scriptWholeSet.has(path) ||
        scriptNames.has(td.name) ||
        localExported.has(td.name) ||
        fileReachedExports?.has(td.name) ||
        (td.isDefault && fileReachedExports?.has('default'))
      ) {
        work.scriptDeclNodes.push(td.node);
      }
    }

    // Pass B on live sf: value uses, destructured names, module objects used whole, computed keys, JSX attributes.
    const callees = new Set(work.calleeNodes);
    const isCalleeOfCall = (exprNode: AnyNode): boolean => {
      let cur = exprNode;
      while (cur.parent) {
        if (WRAPPERS.has(cur.parent.kind)) {
          cur = cur.parent;
          continue;
        }
        if (
          cur.parent.kind === SK.BinaryExpression &&
          cur.parent.operatorToken?.kind === SK.CommaToken &&
          cur.parent.right === cur
        ) {
          cur = cur.parent;
          continue;
        }
        return (
          (cur.parent.kind === SK.CallExpression || cur.parent.kind === SK.NewExpression) &&
          cur.parent.expression === cur
        );
      }
      return false;
    };
    const isDirectCallCallee = (exprNode: AnyNode): boolean => {
      const { node: top, parent: q } = outer(exprNode);
      return Boolean(q && q.kind === SK.CallExpression && q.expression === top);
    };
    const isBenignFeatureCheck = (exprNode: AnyNode): boolean => {
      const { node: top, parent: q } = outer(exprNode);
      if (!q) return false;
      if (q.kind === SK.TypeOfExpression || q.kind === SK.PrefixUnaryExpression) return true;
      if (
        (q.kind === SK.IfStatement || q.kind === SK.ConditionalExpression) &&
        (q.expression ?? q.condition) === top
      )
        return true;
      if (
        q.kind === SK.BinaryExpression &&
        (q.operatorToken?.kind === SK.EqualsEqualsEqualsToken ||
          q.operatorToken?.kind === SK.ExclamationEqualsEqualsToken ||
          q.operatorToken?.kind === SK.EqualsEqualsToken ||
          q.operatorToken?.kind === SK.ExclamationEqualsToken ||
          (q.operatorToken?.kind === SK.AmpersandAmpersandToken && q.left === top))
      ) {
        return true;
      }
      return false;
    };
    const handleStaticDestructKey = (
      keyText: string,
      keyNode: AnyNode,
      sourceExpr: AnyNode | null,
      valNode: AnyNode | null,
      propPath?: string[],
    ): void => {
      if (keyText === 'eval') exState.stringCode++;
      else if (keyText === 'Function' || keyText === 'setTimeout' || keyText === 'setInterval') {
        globalStringCode.push({ path, line: at(keyNode) });
      } else if (keyText === 'constructor') {
        if (sourceExpr && (!propPath || propPath.length === 0))
          work.ctorReceiverNodes.push(sourceExpr);
        else globalStringCode.push({ path, line: at(keyNode) });
      } else if (sourceExpr) {
        const bNs = !propPath || propPath.length === 0 ? builtinReflectOrObject(sourceExpr) : null;
        if (
          (bNs === 'Reflect' && (keyText === 'get' || keyText === 'getOwnPropertyDescriptor')) ||
          (bNs === 'Object' &&
            (keyText === 'getOwnPropertyDescriptor' || keyText === 'getOwnPropertyDescriptors'))
        ) {
          globalStringCode.push({ path, line: at(keyNode) });
          exState.computedAny++;
        } else if (room()) {
          work.stdlibDestructReads.push({
            srcExpr: sourceExpr,
            valNode,
            keyText,
            siteNode: keyNode,
            ...(propPath && propPath.length > 0 ? { propPath } : {}),
          });
          if (MUTATING_COLLECTION_METHOD_NAMES.has(keyText)) {
            work.uncalledMutatorReads.push({
              receiverExpr: sourceExpr,
              keyText,
              ...(propPath && propPath.length > 0 ? { propPath } : {}),
              siteNode: keyNode,
            });
          }
          if (FN_PROTO_THIS_BIND_NAMES.has(keyText)) {
            work.uncalledFnProtoReads.push({
              receiverExpr: sourceExpr,
              keyText,
              ...(propPath && propPath.length > 0 ? { propPath } : {}),
              siteNode: keyNode,
            });
          }
          if (explicitThisAccessorNames.has(keyText) || exState.hasComputedExplicitThisAccessor) {
            work.explicitThisAccessorSites.push({
              receiverExpr: sourceExpr,
              keyText,
              ...(propPath && propPath.length > 0 ? { propPath } : {}),
              siteNode: keyNode,
            });
          }
        }
      }
      if (callableNames.has(keyText) && room()) {
        work.nameUses.push({ path, line: at(keyNode), name: oneLine(keyText) });
      }
    };
    const destructSourceAndPathOfPattern = (
      pattern: AnyNode,
    ): { srcExpr: AnyNode; propPath?: string[] } => {
      let cur = pattern;
      const revPath: string[] = [];
      for (let steps = 0; steps < 8; steps++) {
        if (cur.parent?.kind === SK.BindingElement && cur.parent.name === cur) {
          const be = cur.parent;
          if (be.parent?.kind === SK.ObjectBindingPattern) {
            const kNode = be.propertyName ?? be.name;
            const kExpr =
              kNode?.kind === SK.ComputedPropertyName ? unwrap(kNode.expression) : kNode;
            const kNum = staticNumericLiteralText(kExpr);
            if (kExpr && (kExpr.kind === SK.Identifier || LITERAL_KEY.has(kExpr.kind))) {
              revPath.push(kExpr.text as string);
              cur = be.parent;
              continue;
            } else if (kNum !== undefined) {
              revPath.push(kNum);
              cur = be.parent;
              continue;
            }
          } else if (be.parent?.kind === SK.ArrayBindingPattern) {
            const idx = ((be.parent.elements ?? []) as AnyNode[]).indexOf(be);
            if (idx >= 0) {
              revPath.push(String(idx));
              cur = be.parent;
              continue;
            }
          }
        }
        break;
      }
      if (
        (cur.parent?.kind === SK.VariableDeclaration || cur.parent?.kind === SK.Parameter) &&
        cur.parent.initializer
      ) {
        return {
          srcExpr: cur.parent.initializer,
          ...(revPath.length > 0 ? { propPath: revPath.reverse() } : {}),
        };
      }
      return { srcExpr: pattern };
    };
    const assignmentRhsAndPathOfLiteral = (
      lit: AnyNode,
    ): { rhs: AnyNode | null; forOfStmt?: AnyNode; propPath?: string[] } => {
      let cur = lit;
      const revPath: string[] = [];
      for (let steps = 0; steps < 8; steps++) {
        const { node: top, parent: q } = outer(cur);
        if (
          q?.kind === SK.BinaryExpression &&
          q.operatorToken?.kind === SK.EqualsToken &&
          q.left === top
        ) {
          return {
            rhs: q.right,
            ...(revPath.length > 0 ? { propPath: revPath.reverse() } : {}),
          };
        }
        if (q?.kind === SK.ForOfStatement && q.initializer === top) {
          return {
            rhs: null,
            forOfStmt: q,
            ...(revPath.length > 0 ? { propPath: revPath.reverse() } : {}),
          };
        }
        if (
          q?.kind === SK.PropertyAssignment &&
          q.initializer === top &&
          q.parent?.kind === SK.ObjectLiteralExpression
        ) {
          const kNode = q.name;
          const kExpr = kNode?.kind === SK.ComputedPropertyName ? unwrap(kNode.expression) : kNode;
          const kNum = staticNumericLiteralText(kExpr);
          if (kExpr && (kExpr.kind === SK.Identifier || LITERAL_KEY.has(kExpr.kind))) {
            revPath.push(kExpr.text as string);
            cur = q.parent;
            continue;
          } else if (kNum !== undefined) {
            revPath.push(kNum);
            cur = q.parent;
            continue;
          }
        }
        if (q?.kind === SK.ArrayLiteralExpression) {
          const idx = ((q.elements ?? []) as AnyNode[]).indexOf(top);
          if (idx >= 0) {
            revPath.push(String(idx));
            cur = q;
            continue;
          }
        }
        break;
      }
      return { rhs: null };
    };

    const CANDIDATE_VALUE_EXPR_KINDS = new Set<number>([
      SK.Identifier,
      SK.ThisKeyword,
      SK.SuperKeyword,
      SK.PropertyAccessExpression,
      SK.ElementAccessExpression,
      SK.CallExpression,
      SK.NewExpression,
      SK.TaggedTemplateExpression,
      SK.AwaitExpression,
      SK.YieldExpression,
      SK.MetaProperty,
      SK.ClassExpression,
    ]);
    const isCandidateValueExprFast = (node: AnyNode, p: AnyNode): boolean => {
      if (!p || !CANDIDATE_VALUE_EXPR_KINDS.has(node.kind)) return false;
      if (NOT_A_VALUE.has(node.kind) || NO_MEMBERS.has(node.kind)) return false;
      if (node.kind === SK.ThisKeyword && p.kind === SK.Parameter && p.name === node) return false;
      if (node.kind === SK.Identifier) {
        if (p.name === node && p.kind !== SK.ShorthandPropertyAssignment) return false;
        if (
          p.kind === SK.ImportSpecifier ||
          p.kind === SK.ImportClause ||
          p.kind === SK.NamespaceImport ||
          p.kind === SK.ImportEqualsDeclaration ||
          p.kind === SK.ExportSpecifier ||
          p.kind === SK.NamespaceExport ||
          p.kind === SK.LabeledStatement ||
          p.kind === SK.BreakStatement ||
          p.kind === SK.ContinueStatement ||
          p.kind === SK.MetaProperty ||
          p.kind === SK.JsxClosingElement ||
          p.kind === SK.JsxAttribute ||
          (p.kind === SK.BindingElement && p.propertyName === node)
        ) {
          return false;
        }
        if (
          (p.kind === SK.JsxOpeningElement || p.kind === SK.JsxSelfClosingElement) &&
          p.tagName === node &&
          /^[a-z]/.test(String(node.text)) &&
          !String(node.text).includes('-')
        ) {
          return false;
        }
      }
      return true;
    };
    const isNonWriteValueExpr = (node: AnyNode): boolean => {
      const { top, q } = outerNoCast(node);
      if (
        (q?.kind === SK.BinaryExpression &&
          VALUE_ASSIGN_OPS.has(q.operatorToken?.kind) &&
          q.left === top) ||
        ((q?.kind === SK.ForInStatement || q?.kind === SK.ForOfStatement) &&
          q.initializer === top) ||
        assignmentTarget(node)
      ) {
        return false;
      }
      return !isInTypePosition(node);
    };

    const hasEvolvingVars = evolvingVarNames.size > 0;
    const pushEvolvingWriteCand = (cand: EvolvingWriteCand): void => {
      if (!hasEvolvingVars || !cand.rhsExpr) return;
      if (work.evolvingWriteCands.length < 4096 && room()) {
        work.evolvingWriteCands.push(cand);
      } else if (!work.evolvingCapExceededNode) {
        work.evolvingCapExceededNode = cand.identNode;
      }
    };
    const pushEvolvingReadCand = (readNode: AnyNode): void => {
      if (!hasEvolvingVars) return;
      if (work.evolvingReadNodes.length < 4096 && room()) {
        work.evolvingReadNodes.push(readNode);
      } else if (!work.evolvingCapExceededNode) {
        work.evolvingCapExceededNode = readNode;
      }
    };
    const patternContainsEvolvingName = (patNode: AnyNode, depth = 0): AnyNode | null => {
      if (!patNode || depth > 12) return patNode ?? null;
      const u = unwrapNoCast(patNode) ?? patNode;
      if (u.kind === SK.Identifier) {
        return evolvingVarNames.has(String(u.text)) ? u : null;
      }
      if (u.kind === SK.ElementAccessExpression) {
        const recvU = unwrapNoCast(u.expression);
        return recvU?.kind === SK.Identifier && evolvingVarNames.has(String(recvU.text))
          ? recvU
          : null;
      }
      if (u.kind === SK.BinaryExpression && u.operatorToken?.kind === SK.EqualsToken) {
        return patternContainsEvolvingName(u.left, depth + 1);
      }
      if (u.kind === SK.BindingElement) {
        return patternContainsEvolvingName(u.name, depth + 1);
      }
      if (u.kind === SK.ArrayLiteralExpression || u.kind === SK.ArrayBindingPattern) {
        for (const el of (u.elements ?? []) as AnyNode[]) {
          if (el.kind === SK.OmittedExpression) continue;
          const sub = patternContainsEvolvingName(
            el.kind === SK.SpreadElement ? el.expression : el,
            depth + 1,
          );
          if (sub) return sub;
        }
        return null;
      }
      if (u.kind === SK.ObjectLiteralExpression) {
        for (const pr of (u.properties ?? []) as AnyNode[]) {
          const target =
            pr.kind === SK.SpreadAssignment
              ? pr.expression
              : pr.kind === SK.ShorthandPropertyAssignment
                ? pr.name
                : pr.kind === SK.PropertyAssignment
                  ? pr.initializer
                  : null;
          const sub = target ? patternContainsEvolvingName(target, depth + 1) : null;
          if (sub) return sub;
        }
        return null;
      }
      if (u.kind === SK.ObjectBindingPattern) {
        for (const el of (u.elements ?? []) as AnyNode[]) {
          const sub = patternContainsEvolvingName(el.name, depth + 1);
          if (sub) return sub;
        }
        return null;
      }
      return null;
    };
    const collectDestructTargetWrites = (
      rawPat: AnyNode,
      rootRhs: AnyNode,
      isForOfIter: boolean,
      isAwait: boolean,
      steps: EvolvingDestructStep[],
      depth = 0,
    ): void => {
      if (!rawPat || !rootRhs) return;
      if (depth > 12) {
        const hit = patternContainsEvolvingName(rawPat, 0);
        if (hit && !work.evolvingCapExceededNode) work.evolvingCapExceededNode = hit;
        return;
      }
      const u = unwrapNoCast(rawPat) ?? rawPat;
      if (u.kind === SK.BinaryExpression && u.operatorToken?.kind === SK.EqualsToken && u.left) {
        collectDestructTargetWrites(u.left, rootRhs, isForOfIter, isAwait, steps, depth + 1);
        if (u.right) {
          collectDestructTargetWrites(u.left, u.right, false, false, [], depth + 1);
        }
        return;
      }
      if (u.kind === SK.BindingElement && u.name) {
        collectDestructTargetWrites(u.name, rootRhs, isForOfIter, isAwait, steps, depth + 1);
        if (u.initializer) {
          collectDestructTargetWrites(u.name, u.initializer, false, false, [], depth + 1);
        }
        return;
      }
      if (u.kind === SK.Identifier) {
        if (evolvingVarNames.has(String(u.text))) {
          pushEvolvingWriteCand({
            identNode: u,
            rhsExpr: unwrapNoCast(rootRhs) ?? rootRhs,
            isElem: false,
            isSpread: false,
            ...(isForOfIter ? { isForOfIter: true } : {}),
            ...(isAwait ? { isAwait: true } : {}),
            ...(steps.length > 0 ? { destructSteps: [...steps] } : {}),
          });
        }
        return;
      }
      if (u.kind === SK.ElementAccessExpression) {
        const recvU = unwrapNoCast(u.expression);
        if (recvU?.kind === SK.Identifier && evolvingVarNames.has(String(recvU.text))) {
          pushEvolvingWriteCand({
            identNode: recvU,
            rhsExpr: unwrapNoCast(rootRhs) ?? rootRhs,
            isElem: true,
            isSpread: false,
            ...(isForOfIter ? { isForOfIter: true } : {}),
            ...(isAwait ? { isAwait: true } : {}),
            ...(steps.length > 0 ? { destructSteps: [...steps] } : {}),
          });
        }
        return;
      }
      if (u.kind === SK.ArrayLiteralExpression || u.kind === SK.ArrayBindingPattern) {
        const elems = (u.elements ?? []) as AnyNode[];
        for (let ei = 0; ei < elems.length; ei++) {
          const el = elems[ei]!;
          if (el.kind === SK.OmittedExpression) continue;
          if (el.kind === SK.SpreadElement && el.expression) {
            collectDestructTargetWrites(
              el.expression,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'rest-arr', startIndex: ei }],
              depth + 1,
            );
          } else if (el.kind === SK.BindingElement && el.dotDotDotToken && el.name) {
            collectDestructTargetWrites(
              el.name,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'rest-arr', startIndex: ei }],
              depth + 1,
            );
          } else {
            collectDestructTargetWrites(
              el,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'elem', index: ei }],
              depth + 1,
            );
          }
        }
        return;
      }
      if (u.kind === SK.ObjectLiteralExpression) {
        const seenKeys: string[] = [];
        for (const pr of (u.properties ?? []) as AnyNode[]) {
          if (pr.kind === SK.SpreadAssignment && pr.expression) {
            collectDestructTargetWrites(
              pr.expression,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'rest-obj', excludedKeys: [...seenKeys] }],
              depth + 1,
            );
          } else if (
            pr.kind === SK.ShorthandPropertyAssignment &&
            pr.name?.kind === SK.Identifier
          ) {
            const kTxt = String(pr.name.text);
            seenKeys.push(kTxt);
            collectDestructTargetWrites(
              pr.name,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'prop', key: kTxt }],
              depth + 1,
            );
            if (pr.objectAssignmentInitializer) {
              collectDestructTargetWrites(
                pr.name,
                pr.objectAssignmentInitializer,
                false,
                false,
                [],
                depth + 1,
              );
            }
          } else if (pr.kind === SK.PropertyAssignment && pr.initializer) {
            const kTxt = staticMemberKeyName(pr);
            if (kTxt !== undefined) {
              seenKeys.push(kTxt);
              collectDestructTargetWrites(
                pr.initializer,
                rootRhs,
                isForOfIter,
                isAwait,
                [...steps, { kind: 'prop', key: kTxt }],
                depth + 1,
              );
            } else {
              const hit = patternContainsEvolvingName(pr.initializer, 0);
              if (hit && !work.evolvingCapExceededNode) work.evolvingCapExceededNode = hit;
            }
          }
        }
        return;
      }
      if (u.kind === SK.ObjectBindingPattern) {
        const seenKeys: string[] = [];
        for (const el of (u.elements ?? []) as AnyNode[]) {
          if (el.kind !== SK.BindingElement || !el.name) continue;
          if (el.dotDotDotToken) {
            collectDestructTargetWrites(
              el.name,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'rest-obj', excludedKeys: [...seenKeys] }],
              depth + 1,
            );
            continue;
          }
          const kTxt = staticKeyTextOfNode(el.propertyName ?? el.name);
          if (kTxt !== undefined) {
            seenKeys.push(kTxt);
            collectDestructTargetWrites(
              el,
              rootRhs,
              isForOfIter,
              isAwait,
              [...steps, { kind: 'prop', key: kTxt }],
              depth + 1,
            );
          } else {
            const hit = patternContainsEvolvingName(el.name, 0);
            if (hit && !work.evolvingCapExceededNode) work.evolvingCapExceededNode = hit;
          }
        }
      }
    };
    const hasBindingDefault = (n: AnyNode, depth = 0): boolean => {
      if (!n || depth > 8) return false;
      if (n.kind === SK.BindingElement && n.initializer) return true;
      const nm = n.kind === SK.BindingElement ? n.name : n;
      if (nm?.kind === SK.ObjectBindingPattern || nm?.kind === SK.ArrayBindingPattern) {
        return ((nm.elements ?? []) as AnyNode[]).some((el) => hasBindingDefault(el, depth + 1));
      }
      return false;
    };

    const stack2: AnyNode[] = [anySf];
    while (stack2.length > 0) {
      const node = stack2.pop() as AnyNode;
      const p = node.parent;
      if (hasEvolvingVars) {
        if (
          node.kind === SK.BinaryExpression &&
          VALUE_ASSIGN_OPS.has(node.operatorToken?.kind) &&
          node.right
        ) {
          const lhsU = unwrapNoCast(node.left);
          if (lhsU?.kind === SK.Identifier && evolvingVarNames.has(String(lhsU.text))) {
            pushEvolvingWriteCand({
              identNode: lhsU,
              rhsExpr: unwrapNoCast(node.right) ?? node.right,
              isElem: false,
              isSpread: false,
            });
          } else if (
            lhsU?.kind === SK.ElementAccessExpression &&
            node.operatorToken?.kind === SK.EqualsToken
          ) {
            const recvU = unwrapNoCast(lhsU.expression);
            if (recvU?.kind === SK.Identifier && evolvingVarNames.has(String(recvU.text))) {
              pushEvolvingWriteCand({
                identNode: recvU,
                rhsExpr: unwrapNoCast(node.right) ?? node.right,
                isElem: true,
                isSpread: false,
              });
            }
          } else if (
            node.operatorToken?.kind === SK.EqualsToken &&
            (lhsU?.kind === SK.ArrayLiteralExpression ||
              lhsU?.kind === SK.ObjectLiteralExpression) &&
            !assignmentTarget(node)
          ) {
            collectDestructTargetWrites(lhsU, node.right, false, false, [], 0);
          }
        } else if (
          node.kind === SK.VariableDeclaration &&
          !node.type &&
          node.initializer &&
          (node.name?.kind === SK.ArrayBindingPattern ||
            node.name?.kind === SK.ObjectBindingPattern) &&
          ((node.parent?.flags ?? 0) & NodeFlags.Const) === 0
        ) {
          collectDestructTargetWrites(node.name, node.initializer, false, false, [], 0);
        } else if (node.kind === SK.CallExpression && (node.arguments?.length ?? 0) >= 1) {
          const ceU = unwrapNoCast(node.expression);
          const mTxt =
            ceU?.kind === SK.PropertyAccessExpression
              ? ceU.name?.text
              : ceU?.kind === SK.ElementAccessExpression &&
                  LITERAL_KEY.has(ceU.argumentExpression?.kind)
                ? ceU.argumentExpression.text
                : undefined;
          if (mTxt === 'push' || mTxt === 'unshift' || mTxt === 'splice' || mTxt === 'fill') {
            const recvU = unwrapNoCast(ceU.expression);
            if (recvU?.kind === SK.Identifier && evolvingVarNames.has(String(recvU.text))) {
              const rawCallArgs = (node.arguments ?? []) as AnyNode[];
              const mutArgs =
                mTxt === 'splice'
                  ? rawCallArgs.filter((a, idx) => idx >= 2 || a.kind === SK.SpreadElement)
                  : mTxt === 'fill'
                    ? rawCallArgs.slice(0, 1)
                    : rawCallArgs;
              for (const arg of mutArgs) {
                const isSp = arg.kind === SK.SpreadElement;
                const innerArg = isSp ? arg.expression : arg;
                if (innerArg) {
                  pushEvolvingWriteCand({
                    identNode: recvU,
                    rhsExpr: unwrapNoCast(innerArg) ?? innerArg,
                    isElem: true,
                    isSpread: isSp,
                  });
                }
              }
            }
          }
        } else if (node.kind === SK.ForOfStatement && node.initializer && node.expression) {
          const isAw = Boolean(node.awaitModifier);
          if (node.initializer.kind === SK.VariableDeclarationList) {
            const vDecl = ((node.initializer.declarations ?? []) as AnyNode[])[0];
            if (
              vDecl &&
              !vDecl.type &&
              ((node.initializer.flags ?? 0) & NodeFlags.Const) === 0 &&
              vDecl.name
            ) {
              collectDestructTargetWrites(vDecl.name, node.expression, true, isAw, [], 0);
            }
          } else {
            const initU = unwrapNoCast(node.initializer);
            if (initU?.kind === SK.Identifier && evolvingVarNames.has(String(initU.text))) {
              pushEvolvingWriteCand({
                identNode: initU,
                rhsExpr: unwrapNoCast(node.expression) ?? node.expression,
                isElem: false,
                isSpread: false,
                isForOfIter: true,
                isAwait: isAw,
              });
            } else if (
              initU?.kind === SK.ArrayLiteralExpression ||
              initU?.kind === SK.ObjectLiteralExpression
            ) {
              collectDestructTargetWrites(initU, node.expression, true, isAw, [], 0);
            }
          }
        } else if (
          node.kind === SK.Identifier &&
          evolvingVarNames.has(String(node.text)) &&
          isCandidateValueExprFast(node, p) &&
          isNonWriteValueExpr(node)
        ) {
          const { top: idTop, q: idPar } = outerNoCast(node);
          const isMutCallRecv =
            (idPar?.kind === SK.PropertyAccessExpression ||
              idPar?.kind === SK.ElementAccessExpression) &&
            idPar.expression === idTop &&
            outerNoCast(idPar).q?.kind === SK.CallExpression &&
            outerNoCast(idPar).q.expression === outerNoCast(idPar).top &&
            (idPar.name?.text === 'push' ||
              idPar.name?.text === 'unshift' ||
              idPar.name?.text === 'splice' ||
              idPar.name?.text === 'fill' ||
              idPar.argumentExpression?.text === 'push' ||
              idPar.argumentExpression?.text === 'unshift' ||
              idPar.argumentExpression?.text === 'splice' ||
              idPar.argumentExpression?.text === 'fill');
          if (!isMutCallRecv) {
            pushEvolvingReadCand(node);
          }
        }
      }
      if (
        isCandidateValueExprFast(node, p) &&
        !isSyntacticallySafeOrContextual(node) &&
        isNonWriteValueExpr(node) &&
        room()
      ) {
        work.escapedStdlibExprNodes.push(node);
      }
      if (
        node.kind === SK.ThisKeyword &&
        p &&
        !(p.kind === SK.Parameter && p.name === node) &&
        !isInTypePosition(node) &&
        !isDiscardingOrPrimitiveParent(outerNoCast(node).top, outerNoCast(node).q) &&
        room()
      ) {
        work.thisNodes.push(node);
      }
      if (
        (node.kind === SK.ArrowFunction ||
          node.kind === SK.FunctionExpression ||
          (node.kind === SK.MethodDeclaration &&
            (p?.kind === SK.ObjectLiteralExpression || p?.kind === SK.ClassExpression))) &&
        (((node.parameters ?? []) as AnyNode[]).some((pr) => Boolean(pr.type)) ||
          (node.typeParameters?.length ?? 0) > 0 ||
          Boolean(node.type) ||
          Boolean(node.jsDoc?.length) ||
          (((node.parameters ?? []) as AnyNode[]).length > 0 &&
            node.index !== undefined &&
            !nonPredSigKeys.has(`${sfCanon}:${node.index}`)) ||
          ((node.kind === SK.ArrowFunction || node.kind === SK.FunctionExpression) &&
            (() => {
              const r = contextRoot(outer(node).node);
              return r.call !== null || r.jsx;
            })())) &&
        room()
      ) {
        work.typedClosureNodes.push(node);
      }
      if ((node.kind === SK.ClassDeclaration || node.kind === SK.ClassExpression) && room()) {
        work.classDeclNodes.push(node);
        if (node.heritageClauses) {
          for (const clause of node.heritageClauses as AnyNode[]) {
            for (const type of (clause.types ?? []) as AnyNode[]) {
              if (room()) work.heritageCheckPairs.push({ subNode: node, baseExpr: type });
            }
          }
        }
      }
      if (node.body && room()) {
        if (node.kind === SK.FunctionDeclaration) {
          const fnName =
            nameOf(node) ?? (hasModifier(node, SK.DefaultKeyword) ? 'default' : undefined);
          if (
            fnName &&
            (repoMergedFunctionNames.has(fnName) ||
              ((p?.statements ?? []) as AnyNode[]).some(
                (s) =>
                  s !== node &&
                  s.kind === SK.FunctionDeclaration &&
                  !s.body &&
                  (nameOf(s) ?? (hasModifier(s, SK.DefaultKeyword) ? 'default' : undefined)) ===
                    fnName,
              ))
          ) {
            work.overloadedImplNodes.push(node);
          }
        } else if (
          node.kind === SK.MethodDeclaration &&
          (p?.kind === SK.ClassDeclaration || p?.kind === SK.ClassExpression)
        ) {
          const mName = staticMemberKeyName(node);
          const isStaticMethod = hasModifier(node, SK.StaticKeyword);
          const hasMatchingOverloadDecl = ((p.members ?? []) as AnyNode[]).some((m) => {
            if (
              m === node ||
              m.kind !== SK.MethodDeclaration ||
              m.body ||
              hasModifier(m, SK.AbstractKeyword)
            ) {
              return false;
            }
            if (hasModifier(m, SK.StaticKeyword) !== isStaticMethod) return false;
            const dName = staticMemberKeyName(m);
            return mName === undefined || dName === undefined || dName === mName;
          });
          if (
            hasMatchingOverloadDecl ||
            (p.kind === SK.ClassDeclaration &&
              p.name?.text &&
              (fileInterfaceNames.has(String(p.name.text)) ||
                repoMergedInterfaceNames.has(String(p.name.text))))
          ) {
            work.overloadedImplNodes.push(node);
          }
        } else if (
          node.kind === SK.Constructor &&
          (p?.kind === SK.ClassDeclaration || p?.kind === SK.ClassExpression)
        ) {
          if (
            ((p.members ?? []) as AnyNode[]).some(
              (m) => m !== node && m.kind === SK.Constructor && !m.body,
            )
          ) {
            work.overloadedImplNodes.push(node);
          }
        }
      }
      if (node.kind === SK.BinaryExpression && VALUE_ASSIGN_OPS.has(node.operatorToken?.kind)) {
        const lhsSlot = unwrapNoCast(node.left);
        if (
          (lhsSlot?.kind === SK.PropertyAccessExpression ||
            lhsSlot?.kind === SK.ElementAccessExpression) &&
          node.right &&
          isCandidateHeapWritePayload(node.right) &&
          room()
        ) {
          work.heapSlotWrites.push({
            slotNode: lhsSlot,
            containerExpr: null,
            valueExprs: [node.right],
            fromIter: false,
            isAwait: false,
            reflectiveKind: isStaticProtoMemberSlot(lhsSlot) ? 'set-proto' : undefined,
            siteNode: node,
          });
        }
      }
      if (node.kind === SK.CallExpression && (node.arguments?.length ?? 0) >= 1 && room()) {
        const ce = unwrap(node.expression);
        const mName =
          ce?.kind === SK.PropertyAccessExpression
            ? ce.name?.text
            : ce?.kind === SK.ElementAccessExpression &&
                LITERAL_KEY.has(ce.argumentExpression?.kind)
              ? ce.argumentExpression.text
              : undefined;
        const rawArgs = (node.arguments ?? []) as AnyNode[];
        if (
          mName &&
          (mName === 'push' ||
            mName === 'unshift' ||
            mName === 'fill' ||
            mName === 'add' ||
            mName === 'splice' ||
            mName === 'copyWithin' ||
            mName === 'set' ||
            mName === '__defineGetter__' ||
            mName === '__defineSetter__') &&
          ce?.expression
        ) {
          let containerExpr: AnyNode | null = null;
          let rawVals: AnyNode[] = [];
          let reflectiveKind: 'reflect-set' | undefined;
          if (mName === 'set' && builtinReflectOrObject(ce.expression) === 'Reflect') {
            if (
              rawArgs.length < 3 ||
              rawArgs.length >= 4 ||
              rawArgs.some((a) => a.kind === SK.SpreadElement)
            ) {
              globalStringCode.push({ path, line: at(node) });
              exState.computedAny++;
            } else {
              containerExpr = rawArgs[0]!;
              rawVals = [rawArgs[2]!];
              reflectiveKind = 'reflect-set';
            }
          } else if (mName === '__defineGetter__' || mName === '__defineSetter__') {
            if (rawArgs.length >= 2) {
              containerExpr = ce.expression;
              rawVals = [rawArgs[1]!];
              reflectiveKind = 'reflect-set';
            }
          } else if (mName !== 'copyWithin') {
            containerExpr = ce.expression;
            rawVals =
              mName === 'splice'
                ? rawArgs.filter((a, idx) => idx >= 2 || a.kind === SK.SpreadElement)
                : mName === 'fill' || mName === 'add'
                  ? [rawArgs[0]!]
                  : rawArgs;
          }
          if (containerExpr && rawVals.length > 0) {
            const cands = rawVals
              .map((a) => (a.kind === SK.SpreadElement ? a.expression : a))
              .filter((a) => Boolean(a) && isCandidateHeapWritePayload(a));
            if (cands.length > 0) {
              if (reflectiveKind) work.seenHeapWriteCalls.add(node);
              work.heapSlotWrites.push({
                slotNode: null,
                containerExpr,
                valueExprs: cands,
                fromIter: false,
                isAwait: false,
                reflectiveKind,
                siteNode: node,
              });
            }
          }
        } else if (
          (mName === 'assign' ||
            mName === 'defineProperty' ||
            mName === 'defineProperties' ||
            mName === 'setPrototypeOf') &&
          rawArgs.length >= (mName === 'defineProperty' ? 3 : 2)
        ) {
          const valStartIdx = mName === 'defineProperty' ? 2 : 1;
          const reflectiveKind =
            mName === 'defineProperty'
              ? 'define-prop'
              : mName === 'defineProperties'
                ? 'define-props'
                : mName === 'setPrototypeOf'
                  ? 'set-proto'
                  : undefined;
          const cands = rawArgs
            .slice(valStartIdx)
            .map((a) => (a.kind === SK.SpreadElement ? a.expression : a))
            .filter((a) => Boolean(a) && isCandidateHeapWritePayload(a));
          if (cands.length > 0) {
            if (reflectiveKind) work.seenHeapWriteCalls.add(node);
            work.heapSlotWrites.push({
              slotNode: null,
              containerExpr: rawArgs[0]!,
              valueExprs: cands,
              fromIter: false,
              isAwait: false,
              reflectiveKind,
              siteNode: node,
            });
          }
        }
      }
      if (node.kind === SK.ObjectLiteralExpression && !assignmentTarget(node) && room()) {
        if (
          ((node.properties ?? []) as AnyNode[]).some(
            (prop) => prop?.name?.kind === SK.ComputedPropertyName || prop?.kind === SK.SetAccessor,
          )
        ) {
          work.computedObjLitNodes.push(node);
        }
        for (const prop of (node.properties ?? []) as AnyNode[]) {
          if (
            prop.kind === SK.PropertyAssignment &&
            (prop.name?.kind === SK.Identifier || LITERAL_KEY.has(prop.name?.kind)) &&
            prop.name.text === '__proto__' &&
            prop.initializer &&
            isCandidateHeapWritePayload(prop.initializer)
          ) {
            work.heapSlotWrites.push({
              slotNode: null,
              containerExpr: node,
              valueExprs: [prop.initializer],
              fromIter: false,
              isAwait: false,
              reflectiveKind: 'set-proto',
              siteNode: prop,
            });
          }
        }
      }
      const trackableDefaultInitExpr = (rawInit: AnyNode | undefined): AnyNode | null => {
        if (!rawInit) return null;
        const noCast = unwrapNoCast(rawInit) ?? rawInit;
        const u = unwrap(rawInit);
        if (
          noCast.kind === SK.AsExpression ||
          noCast.kind === SK.TypeAssertionExpression ||
          noCast.kind === SK.SatisfiesExpression ||
          (u && !NOT_A_VALUE.has(u.kind)) ||
          ((noCast.kind === SK.ArrowFunction || noCast.kind === SK.FunctionExpression) &&
            (noCast.typeParameters?.length ?? 0) > 0)
        ) {
          return noCast;
        }
        return null;
      };
      if (node.kind === SK.ObjectLiteralExpression && assignmentTarget(node)) {
        const { rhs, forOfStmt, propPath } = assignmentRhsAndPathOfLiteral(node);
        for (const prop of (node.properties ?? []) as AnyNode[]) {
          if (prop.kind === SK.SpreadAssignment) {
            if (rhs && !NOT_A_VALUE.has(unwrap(rhs)?.kind) && room()) {
              work.uncalledArgs.push(rhs);
              work.globalEnumNodes.push(rhs);
              if ((!propPath || propPath.length === 0) && prop.expression) {
                work.stdlibWideningNodes.push({
                  expr: unwrapNoCast(rhs) ?? rhs,
                  container: prop.expression,
                });
              }
            }
            continue;
          }
          if (prop.kind === SK.ShorthandPropertyAssignment && prop.objectAssignmentInitializer) {
            const trackedDef = trackableDefaultInitExpr(prop.objectAssignmentInitializer);
            if (trackedDef && room()) {
              work.stdlibWideningNodes.push({ expr: trackedDef, container: prop.name ?? prop });
              work.uncalledArgs.push(prop.objectAssignmentInitializer);
            }
          }
          const key =
            prop.kind === SK.ShorthandPropertyAssignment || prop.kind === SK.PropertyAssignment
              ? prop.name
              : undefined;
          const rawValNode = prop.kind === SK.PropertyAssignment ? (prop.initializer ?? key) : key;
          const hasObjAssignDef =
            rawValNode?.kind === SK.BinaryExpression &&
            rawValNode.operatorToken?.kind === SK.EqualsToken &&
            rawValNode.left &&
            rawValNode.right;
          if (hasObjAssignDef) {
            const trackedObjDef = trackableDefaultInitExpr(rawValNode.right);
            if (trackedObjDef && room()) {
              work.stdlibWideningNodes.push({ expr: trackedObjDef, container: rawValNode.left });
              work.uncalledArgs.push(rawValNode.right);
            }
          }
          const valNode = hasObjAssignDef ? rawValNode.left : rawValNode;
          const targetLeaf = valNode ? unwrapNoCast(valNode) : null;
          if (
            (targetLeaf?.kind === SK.PropertyAccessExpression ||
              targetLeaf?.kind === SK.ElementAccessExpression) &&
            room()
          ) {
            const srcNode = rhs ?? forOfStmt?.expression;
            if (srcNode && isCandidateHeapWritePayload(srcNode)) {
              work.heapSlotWrites.push({
                slotNode: targetLeaf,
                containerExpr: null,
                valueExprs: [srcNode],
                fromIter: Boolean(!rhs && forOfStmt),
                isAwait: Boolean(forOfStmt?.awaitModifier),
                reflectiveKind: isStaticProtoMemberSlot(targetLeaf) ? 'set-proto' : undefined,
                siteNode: targetLeaf,
              });
            }
          }
          if (key?.kind === SK.Identifier || LITERAL_KEY.has(key?.kind)) {
            handleStaticDestructKey(key.text as string, key, rhs, valNode ?? null, propPath);
          } else {
            const directKeyNum = staticNumericLiteralText(key);
            if (directKeyNum !== undefined) {
              handleStaticDestructKey(directKeyNum, key, rhs, valNode ?? null, propPath);
            } else if (key?.kind === SK.ComputedPropertyName && key.expression) {
              const kExpr = unwrap(key.expression);
              const compNum = staticNumericLiteralText(kExpr);
              if (LITERAL_KEY.has(kExpr?.kind)) {
                handleStaticDestructKey(kExpr.text as string, key, rhs, valNode ?? null, propPath);
              } else if (compNum !== undefined) {
                handleStaticDestructKey(compNum, key, rhs, valNode ?? null, propPath);
              } else {
                if (rhs && room()) {
                  work.computedNodes.push(rhs);
                  work.computedKeys.push(key.expression);
                  work.computedReflective.push(false);
                } else {
                  exState.computedAny++;
                }
              }
            }
          }
        }
      }
      if (node.kind === SK.ArrayLiteralExpression && assignmentTarget(node)) {
        const { rhs, forOfStmt, propPath } = assignmentRhsAndPathOfLiteral(node);
        const elems = (node.elements ?? []) as AnyNode[];
        for (let ei = 0; ei < elems.length; ei++) {
          const el = elems[ei]!;
          if (el.kind === SK.OmittedExpression) continue;
          if (el.kind === SK.SpreadElement) {
            if (rhs && !NOT_A_VALUE.has(unwrap(rhs)?.kind) && room()) {
              work.uncalledArgs.push(rhs);
              work.globalEnumNodes.push(rhs);
              if ((!propPath || propPath.length === 0) && el.expression) {
                work.stdlibWideningNodes.push({
                  expr: unwrapNoCast(rhs) ?? rhs,
                  container: el.expression,
                });
              }
            }
            const restLeaf = el.expression ? unwrapNoCast(el.expression) : null;
            if (
              (restLeaf?.kind === SK.PropertyAccessExpression ||
                restLeaf?.kind === SK.ElementAccessExpression) &&
              room()
            ) {
              const srcNode = rhs ?? forOfStmt?.expression;
              if (srcNode && isCandidateHeapWritePayload(srcNode)) {
                work.heapSlotWrites.push({
                  slotNode: restLeaf,
                  containerExpr: null,
                  valueExprs: [srcNode],
                  fromIter: Boolean(!rhs && forOfStmt),
                  isAwait: Boolean(forOfStmt?.awaitModifier),
                  reflectiveKind: isStaticProtoMemberSlot(restLeaf) ? 'set-proto' : undefined,
                  siteNode: restLeaf,
                });
              }
            }
            continue;
          }
          const hasArrAssignDef =
            el.kind === SK.BinaryExpression &&
            el.operatorToken?.kind === SK.EqualsToken &&
            el.left &&
            el.right;
          if (hasArrAssignDef) {
            const trackedArrDef = trackableDefaultInitExpr(el.right);
            if (trackedArrDef && room()) {
              work.stdlibWideningNodes.push({ expr: trackedArrDef, container: el.left });
              work.uncalledArgs.push(el.right);
            }
          }
          const targetEl = hasArrAssignDef ? el.left : el;
          const targetLeaf = unwrapNoCast(targetEl);
          if (
            (targetLeaf?.kind === SK.PropertyAccessExpression ||
              targetLeaf?.kind === SK.ElementAccessExpression) &&
            room()
          ) {
            const srcNode = rhs ?? forOfStmt?.expression;
            if (srcNode && isCandidateHeapWritePayload(srcNode)) {
              work.heapSlotWrites.push({
                slotNode: targetLeaf,
                containerExpr: null,
                valueExprs: [srcNode],
                fromIter: Boolean(!rhs && forOfStmt),
                isAwait: Boolean(forOfStmt?.awaitModifier),
                reflectiveKind: isStaticProtoMemberSlot(targetLeaf) ? 'set-proto' : undefined,
                siteNode: targetLeaf,
              });
            }
          }
          if (rhs) {
            handleStaticDestructKey(String(ei), el, rhs, targetEl, propPath);
          }
        }
      }
      if (
        (node.kind === SK.SpreadAssignment || node.kind === SK.SpreadElement) &&
        node.expression &&
        p &&
        !assignmentTarget(p) &&
        !NOT_A_VALUE.has(unwrap(node.expression)?.kind) &&
        room()
      ) {
        work.uncalledArgs.push(node.expression);
        if (node.kind === SK.SpreadAssignment) work.globalEnumNodes.push(node.expression);
        const spreadInner = unwrapNoCast(node.expression) ?? node.expression;
        if (p.kind === SK.CallExpression || p.kind === SK.NewExpression) {
          work.spreadCallArgs.push({ expr: spreadInner, callNode: p });
        } else if (p.kind === SK.ObjectLiteralExpression || p.kind === SK.ArrayLiteralExpression) {
          work.stdlibWideningNodes.push({ expr: spreadInner, container: p });
        }
      }
      if (
        node.kind === SK.JsxSpreadAttribute &&
        node.expression &&
        p?.kind === SK.JsxAttributes &&
        !NOT_A_VALUE.has(unwrap(node.expression)?.kind) &&
        room()
      ) {
        work.uncalledArgs.push(node.expression);
        work.globalEnumNodes.push(node.expression);
        const spreadInner = unwrapNoCast(node.expression) ?? node.expression;
        work.jsxSpreadNodes.push({
          spreadNode: node,
          expr: spreadInner,
          jsxAttrs: p,
          jsxElem: p.parent,
        });
      }
      if (node.kind === SK.ForOfStatement && node.initializer && node.expression && room()) {
        const rhsInner = unwrapNoCast(node.expression) ?? node.expression;
        const isAwait = Boolean(node.awaitModifier);
        if (node.initializer.kind === SK.VariableDeclarationList) {
          const vDecl = ((node.initializer.declarations ?? []) as AnyNode[])[0];
          if (vDecl?.name) {
            work.forOfAssignNodes.push({
              lhs: vDecl.name,
              rhs: rhsInner,
              isAwait,
            });
          }
        } else {
          work.forOfAssignNodes.push({
            lhs: node.initializer,
            rhs: rhsInner,
            isAwait,
          });
          const initLeaf = unwrapNoCast(node.initializer);
          if (
            (initLeaf?.kind === SK.PropertyAccessExpression ||
              initLeaf?.kind === SK.ElementAccessExpression) &&
            isCandidateHeapWritePayload(rhsInner)
          ) {
            work.heapSlotWrites.push({
              slotNode: initLeaf,
              containerExpr: null,
              valueExprs: [rhsInner],
              fromIter: true,
              isAwait,
              reflectiveKind: isStaticProtoMemberSlot(initLeaf) ? 'set-proto' : undefined,
              siteNode: node,
            });
          }
        }
      }
      if (node.kind === SK.Parameter && !node.type && node.initializer && node.name && room()) {
        const initNoCast = unwrapNoCast(node.initializer) ?? node.initializer;
        if (
          initNoCast.kind === SK.AsExpression ||
          initNoCast.kind === SK.TypeAssertionExpression ||
          initNoCast.kind === SK.SatisfiesExpression ||
          !NOT_A_VALUE.has(unwrap(node.initializer)?.kind) ||
          ((initNoCast.kind === SK.ArrowFunction || initNoCast.kind === SK.FunctionExpression) &&
            (initNoCast.typeParameters?.length ?? 0) > 0)
        ) {
          work.stdlibWideningNodes.push({ expr: initNoCast, container: node.name });
        }
      }
      if (
        node.kind === SK.PropertyDeclaration &&
        !node.type &&
        node.initializer &&
        node.parent?.heritageClauses &&
        room()
      ) {
        const initNoCast = unwrapNoCast(node.initializer) ?? node.initializer;
        if (
          initNoCast.kind === SK.AsExpression ||
          initNoCast.kind === SK.TypeAssertionExpression ||
          initNoCast.kind === SK.SatisfiesExpression ||
          !NOT_A_VALUE.has(unwrap(node.initializer)?.kind) ||
          ((initNoCast.kind === SK.ArrowFunction || initNoCast.kind === SK.FunctionExpression) &&
            (initNoCast.typeParameters?.length ?? 0) > 0)
        ) {
          work.stdlibWideningNodes.push({ expr: initNoCast, container: node.name ?? node });
        }
      }
      if (node.kind === SK.BindingElement && node.initializer && node.name && room()) {
        const bInitNoCast = unwrapNoCast(node.initializer) ?? node.initializer;
        if (
          bInitNoCast.kind === SK.AsExpression ||
          bInitNoCast.kind === SK.TypeAssertionExpression ||
          bInitNoCast.kind === SK.SatisfiesExpression ||
          !NOT_A_VALUE.has(unwrap(node.initializer)?.kind) ||
          ((bInitNoCast.kind === SK.ArrowFunction || bInitNoCast.kind === SK.FunctionExpression) &&
            (bInitNoCast.typeParameters?.length ?? 0) > 0)
        ) {
          work.stdlibWideningNodes.push({ expr: bInitNoCast, container: node.name });
        }
      }
      if (
        node.kind === SK.ThrowStatement &&
        node.expression &&
        !NOT_A_VALUE.has(unwrap(node.expression)?.kind) &&
        room()
      ) {
        work.uncalledArgs.push(node.expression);
        work.globalEnumNodes.push(node.expression);
      }
      if (
        node.kind === SK.YieldExpression &&
        node.expression &&
        !NOT_A_VALUE.has(unwrap(node.expression)?.kind) &&
        room()
      ) {
        work.globalEnumNodes.push(node.expression);
        if (node.asteriskToken) work.uncalledArgs.push(node.expression);
      }
      if (
        (node.kind === SK.TypeAssertionExpression ||
          node.kind === SK.AsExpression ||
          node.kind === SK.SatisfiesExpression) &&
        node.expression
      ) {
        const isConstAssertion =
          node.type?.kind === SK.TypeReference &&
          node.type.typeName?.kind === SK.Identifier &&
          node.type.typeName.text === 'const';
        if (!isConstAssertion) {
          const noCastInner = unwrapNoCast(node.expression);
          const rawInner =
            noCastInner?.kind === SK.AsExpression ||
            noCastInner?.kind === SK.TypeAssertionExpression ||
            noCastInner?.kind === SK.SatisfiesExpression
              ? noCastInner
              : unwrap(node.expression);
          if (
            rawInner &&
            (!NOT_A_VALUE.has(rawInner.kind) ||
              ((rawInner.kind === SK.ArrowFunction || rawInner.kind === SK.FunctionExpression) &&
                (!(node.type && isProvablyPredicateFreeTypeNode(node.type)) ||
                  (rawInner.typeParameters?.length ?? 0) > 0))) &&
            room()
          ) {
            work.stdlibWideningNodes.push({ expr: rawInner, container: node });
          }
        }
      }
      if (
        node.kind === SK.ShorthandPropertyAssignment &&
        node.name?.kind === SK.Identifier &&
        callableNames.has(node.name.text)
      ) {
        if (room()) work.shorthandNodes.push(node);
      }
      if (node.kind === SK.BindingElement && p?.kind === SK.ArrayBindingPattern) {
        const { srcExpr, propPath } = destructSourceAndPathOfPattern(p);
        if (node.dotDotDotToken) {
          if (!NOT_A_VALUE.has(unwrap(srcExpr)?.kind) && room()) {
            work.uncalledArgs.push(srcExpr);
            work.globalEnumNodes.push(srcExpr);
            if ((!propPath || propPath.length === 0) && node.name) {
              work.stdlibWideningNodes.push({
                expr: unwrapNoCast(srcExpr) ?? srcExpr,
                container: node.name,
              });
            }
          }
        } else {
          let bp = p.parent;
          while (
            bp?.kind === SK.BindingElement ||
            bp?.kind === SK.ObjectBindingPattern ||
            bp?.kind === SK.ArrayBindingPattern
          ) {
            bp = bp.parent;
          }
          const isUnannotatedVarDecl = bp?.kind === SK.VariableDeclaration && !bp.type;
          if (!isUnannotatedVarDecl || hasBindingDefault(node)) {
            const idx = ((p.elements ?? []) as AnyNode[]).indexOf(node);
            if (idx >= 0) {
              handleStaticDestructKey(String(idx), node, srcExpr, node.name ?? null, propPath);
            }
          }
        }
      }
      if (node.kind === SK.BindingElement && p?.kind === SK.ObjectBindingPattern) {
        const { srcExpr, propPath } = destructSourceAndPathOfPattern(p);
        if (node.dotDotDotToken) {
          if (!NOT_A_VALUE.has(unwrap(srcExpr)?.kind) && room()) {
            work.uncalledArgs.push(srcExpr);
            work.globalEnumNodes.push(srcExpr);
            if ((!propPath || propPath.length === 0) && node.name) {
              work.stdlibWideningNodes.push({
                expr: unwrapNoCast(srcExpr) ?? srcExpr,
                container: node.name,
              });
            }
          }
        }
        const key = node.propertyName ?? node.name;
        const valNode = node.name ?? null;
        if (key?.kind === SK.Identifier || LITERAL_KEY.has(key?.kind)) {
          handleStaticDestructKey(key.text as string, key, srcExpr, valNode, propPath);
        } else {
          const directKeyNum = staticNumericLiteralText(key);
          if (directKeyNum !== undefined) {
            handleStaticDestructKey(directKeyNum, key, srcExpr, valNode, propPath);
          } else if (key?.kind === SK.ComputedPropertyName && key.expression) {
            const kExpr = unwrap(key.expression);
            const compNum = staticNumericLiteralText(kExpr);
            if (LITERAL_KEY.has(kExpr?.kind)) {
              handleStaticDestructKey(kExpr.text as string, key, srcExpr, valNode, propPath);
            } else if (compNum !== undefined) {
              handleStaticDestructKey(compNum, key, srcExpr, valNode, propPath);
            } else if (room()) {
              work.computedNodes.push(srcExpr);
              work.computedKeys.push(key.expression);
              work.computedReflective.push(false);
            }
          }
        }
      }
      if (contextual(node, p) && room()) {
        const root = contextRoot(node);
        work.contextNodes.push(node);
        work.contextCall.push(root.call);
        work.contextJsx.push(root.jsx);
        work.contextTop.push(root.top);
      }
      if (
        node.kind === SK.ElementAccessExpression &&
        node.argumentExpression &&
        !LITERAL_KEY.has(node.argumentExpression.kind)
      ) {
        if (isNonWriteValueExpr(node) && room()) {
          work.elemAccessUnionNodes.push(node);
        }
        const numArgKey = staticNumericLiteralText(node.argumentExpression);
        if (
          numArgKey !== undefined &&
          (explicitThisAccessorNames.has(numArgKey) || exState.hasComputedExplicitThisAccessor) &&
          room()
        ) {
          work.explicitThisAccessorSites.push({
            receiverExpr: node.expression,
            keyText: numArgKey,
            siteNode: node,
          });
        }
        if (numArgKey === undefined && room()) {
          work.computedNodes.push(node.expression);
          work.computedKeys.push(node.argumentExpression);
          work.computedReflective.push(false);
          if (explicitThisAccessorNames.size > 0 || exState.hasComputedExplicitThisAccessor) {
            work.explicitThisAccessorSites.push({ receiverExpr: node.expression, siteNode: node });
          }
        }
      }
      if (
        node.kind === SK.BinaryExpression &&
        node.operatorToken?.kind === SK.InKeyword &&
        node.left &&
        node.right
      ) {
        const kLit = unwrapNoCast(node.left);
        const kNum = staticNumericLiteralText(kLit);
        if (kLit && (LITERAL_KEY.has(kLit.kind) || kNum !== undefined) && room()) {
          work.inKeywordNodes.push({
            keyText: kNum ?? String(kLit.text),
            rhsExpr: node.right,
            siteNode: node,
          });
        }
      }
      if (
        exState.repoHasExplicitThisCallable &&
        (node.kind === SK.ClassDeclaration ||
          node.kind === SK.ClassExpression ||
          (node.kind === SK.ObjectLiteralExpression && !assignmentTarget(node))) &&
        room()
      ) {
        work.selfThisCheckNodes.push(node);
      }
      if (
        ((node.typeArguments?.length ?? 0) > 0 ||
          (exState.snapshotHasConstrainedDefaultDts &&
            (node.kind === SK.TypeReference ||
              node.kind === SK.NewExpression ||
              node.kind === SK.CallExpression ||
              node.kind === SK.ExpressionWithTypeArguments))) &&
        (node.kind === SK.TypeReference ||
          node.kind === SK.TypeQuery ||
          node.kind === SK.CallExpression ||
          node.kind === SK.NewExpression ||
          node.kind === SK.TaggedTemplateExpression ||
          node.kind === SK.ExpressionWithTypeArguments ||
          node.kind === SK.JsxOpeningElement ||
          node.kind === SK.JsxSelfClosingElement ||
          node.kind === SK.ImportType) &&
        room()
      ) {
        work.explicitTypeArgSites.push(node);
      }
      if (
        node.kind === SK.TypeParameter &&
        node.constraint &&
        (node.defaultType ?? node.default) &&
        room()
      ) {
        work.defaultTypeParamNodes.push(node);
      }
      if (node.kind === SK.PropertyAccessExpression && node.expression) {
        const bNs = builtinReflectOrObject(node.expression);
        const mText = node.name?.text as string | undefined;
        if (
          mText &&
          (explicitThisAccessorNames.has(mText) || exState.hasComputedExplicitThisAccessor) &&
          room()
        ) {
          work.explicitThisAccessorSites.push({
            receiverExpr: node.expression,
            keyText: mText,
            siteNode: node,
          });
        }
        if (mText && !isBenignFeatureCheck(node)) {
          if (!callees.has(node.name) && !isCalleeOfCall(node)) {
            if (
              (bNs === 'Reflect' && (mText === 'get' || mText === 'getOwnPropertyDescriptor')) ||
              (bNs === 'Object' &&
                (mText === 'getOwnPropertyDescriptor' || mText === 'getOwnPropertyDescriptors'))
            ) {
              globalStringCode.push({ path, line: at(node) });
              exState.computedAny++;
            } else if (
              (STDLIB_HAZARD_MEMBER_NAMES.has(mText) ||
                STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(mText) ||
                mText === 'parse') &&
              room()
            ) {
              work.stdlibMemberReads.push({
                symNode: node.name,
                receiverExpr: node.expression,
                keyText: mText,
                siteNode: node,
              });
            }
          }
          if (MUTATING_COLLECTION_METHOD_NAMES.has(mText) && !isDirectCallCallee(node) && room()) {
            work.uncalledMutatorReads.push({
              receiverExpr: node.expression,
              keyText: mText,
              siteNode: node,
            });
          }
          if (FN_PROTO_THIS_BIND_NAMES.has(mText) && !isDirectCallCallee(node) && room()) {
            work.uncalledFnProtoReads.push({
              receiverExpr: node.expression,
              keyText: mText,
              siteNode: node,
            });
          }
        }
      }
      if (
        node.kind === SK.PropertyAccessExpression &&
        node.name?.text === 'constructor' &&
        node.expression &&
        node.expression.kind !== SK.SuperKeyword &&
        !callees.has(node.name) &&
        !isSafeConstructorComparisonOrName(node)
      ) {
        const { node: propTop, parent: propParent } = outer(node);
        const isTagged =
          propParent?.kind === SK.TaggedTemplateExpression && propParent.tag === propTop;
        if (!isTagged) work.ctorReceiverNodes.push(node.expression);
      }
      if (
        LITERAL_KEY.has(node.kind) &&
        p?.kind === SK.ElementAccessExpression &&
        p.argumentExpression === node
      ) {
        const keyText = node.text as string;
        if (
          p.expression &&
          (explicitThisAccessorNames.has(keyText) || exState.hasComputedExplicitThisAccessor) &&
          room()
        ) {
          work.explicitThisAccessorSites.push({ receiverExpr: p.expression, keyText, siteNode: p });
        }
        if (
          p.expression &&
          MUTATING_COLLECTION_METHOD_NAMES.has(keyText) &&
          !isDirectCallCallee(p) &&
          !isBenignFeatureCheck(p) &&
          room()
        ) {
          work.uncalledMutatorReads.push({ receiverExpr: p.expression, keyText, siteNode: p });
        }
        if (
          p.expression &&
          FN_PROTO_THIS_BIND_NAMES.has(keyText) &&
          !isDirectCallCallee(p) &&
          !isBenignFeatureCheck(p) &&
          room()
        ) {
          work.uncalledFnProtoReads.push({ receiverExpr: p.expression, keyText, siteNode: p });
        }
        if (!callees.has(node)) {
          if (
            keyText === 'eval' ||
            keyText === 'Function' ||
            keyText === 'setTimeout' ||
            keyText === 'setInterval'
          ) {
            if (!isCalleeOfCall(p)) {
              if (keyText === 'eval') exState.stringCode++;
              else globalStringCode.push({ path, line: at(node) });
            }
          } else if (
            keyText === 'constructor' &&
            p.expression &&
            p.expression.kind !== SK.SuperKeyword &&
            !isSafeConstructorComparisonOrName(p)
          ) {
            const { node: elemTop, parent: elemParent } = outer(p);
            const isTagged =
              elemParent?.kind === SK.TaggedTemplateExpression && elemParent.tag === elemTop;
            if (!isCalleeOfCall(p) && !isTagged) work.ctorReceiverNodes.push(p.expression);
          } else if (p.expression && !isCalleeOfCall(p) && !isBenignFeatureCheck(p)) {
            const bNs = builtinReflectOrObject(p.expression);
            if (
              (bNs === 'Reflect' &&
                (keyText === 'get' || keyText === 'getOwnPropertyDescriptor')) ||
              (bNs === 'Object' &&
                (keyText === 'getOwnPropertyDescriptor' || keyText === 'getOwnPropertyDescriptors'))
            ) {
              globalStringCode.push({ path, line: at(p) });
              exState.computedAny++;
            } else if (
              (STDLIB_HAZARD_MEMBER_NAMES.has(keyText) ||
                STDLIB_BRIDGE_AND_NAMESPACE_KEYS.has(keyText) ||
                keyText === 'parse') &&
              room()
            ) {
              work.stdlibMemberReads.push({
                symNode: node,
                receiverExpr: p.expression,
                keyText,
                siteNode: p,
              });
            }
          }
          if (callableNames.has(keyText) && room()) {
            work.valueNodes.push(node);
            work.valueUse.push(
              outer(p).parent?.kind === SK.CallExpression &&
                outer(p).parent.expression !== outer(p).node
                ? 'argument'
                : 'other',
            );
            work.valueQuiet.push(false);
          }
        }
      }
      if (
        (node.kind === SK.JsxOpeningElement || node.kind === SK.JsxSelfClosingElement) &&
        node.tagName
      ) {
        const tag = calleeName(node.tagName);
        const intrinsic =
          node.tagName.kind === SK.Identifier &&
          /^[a-z]/.test(node.tagName.text) &&
          !String(node.tagName.text).includes('-');
        if (!intrinsic && room()) {
          work.jsxCompNodes.push(node);
        }
        if (tag && !intrinsic && room()) {
          const args: AnyNode[] = [];
          for (const a of (node.attributes?.properties ?? []) as AnyNode[]) {
            if (a.kind === SK.JsxSpreadAttribute && a.expression) args.push(a.expression);
            else if (a.initializer?.kind === SK.JsxExpression && a.initializer.expression)
              args.push(a.initializer.expression);
          }
          if (node.kind === SK.JsxOpeningElement && node.parent?.kind === SK.JsxElement) {
            for (const ch of (node.parent.children ?? []) as AnyNode[]) {
              if (ch.kind === SK.JsxExpression && ch.expression) args.push(ch.expression);
            }
          }
          if (args.length > 0) {
            work.calleeNodes.push(tag);
            work.callNodes.push(null);
            work.callIndex.push(-1);
            work.callArgs.push(args);
            work.reflective.push(false);
          }
        }
      }
      if (node.kind === SK.Identifier && p) {
        const text = node.text as string;
        if (text === 'arguments' && isCandidateValueExprFast(node, p) && !isInTypePosition(node)) {
          const { top: argTop, q: argPar } = outerNoCast(node);
          const isLengthRead =
            (argPar?.kind === SK.PropertyAccessExpression &&
              argPar.expression === argTop &&
              argPar.name?.text === 'length') ||
            (argPar?.kind === SK.ElementAccessExpression &&
              argPar.expression === argTop &&
              LITERAL_KEY.has(argPar.argumentExpression?.kind) &&
              argPar.argumentExpression.text === 'length');
          if (!isLengthRead && room()) {
            work.argumentsNodes.push(node);
          }
        }
        const req = requireVars.get(`${path}\u0000${text}`);
        if (moduleNames.has(text) || req) {
          const declaration =
            ((p.kind === SK.NamespaceImport ||
              p.kind === SK.ImportEqualsDeclaration ||
              p.kind === SK.NamespaceExport ||
              p.kind === SK.ImportSpecifier ||
              p.kind === SK.ImportClause) &&
              p.name === node) ||
            (p.kind === SK.ImportSpecifier && p.propertyName === node) ||
            (p.kind === SK.VariableDeclaration && p.name === node) ||
            (p.kind === SK.BindingElement && (p.name === node || p.propertyName === node)) ||
            (p.kind !== SK.ShorthandPropertyAssignment &&
              p.kind !== SK.ExportSpecifier &&
              p.kind !== SK.PropertyAccessExpression &&
              p.name === node) ||
            (p.kind === SK.PropertyAccessExpression && p.name === node);
          const typePosition =
            p.kind === SK.TypeQuery ||
            p.kind === SK.QualifiedName ||
            p.kind === SK.TypeReference ||
            p.kind === SK.ImportType;
          const { node: top, parent: q } = outer(node);
          const memberRead =
            (q?.kind === SK.PropertyAccessExpression ||
              (q?.kind === SK.ElementAccessExpression &&
                LITERAL_KEY.has(q.argumentExpression?.kind))) &&
            q.expression === top;
          const destructured =
            q?.kind === SK.VariableDeclaration && q.initializer === top && plainPattern(q.name);
          if (!declaration && !typePosition && !memberRead && !destructured && room()) {
            work.escapeNodes.push(node);
            work.escapeVia.push(req ?? null);
          }
        }
        if (
          (text === 'eval' ||
            text === 'Function' ||
            text === 'setTimeout' ||
            text === 'setInterval') &&
          !callees.has(node) &&
          (p.name !== node ||
            p.kind === SK.PropertyAccessExpression ||
            p.kind === SK.ShorthandPropertyAssignment)
        ) {
          const isImport =
            p.kind === SK.ImportSpecifier ||
            p.kind === SK.ImportClause ||
            p.kind === SK.NamespaceImport ||
            p.kind === SK.ExportSpecifier;
          const isTypeName =
            p.kind === SK.TypeReference ||
            p.kind === SK.ExpressionWithTypeArguments ||
            p.kind === SK.QualifiedName ||
            p.kind === SK.TypeQuery ||
            p.kind === SK.ImportType;
          const { node: top, parent: q } = outer(node);
          const isInstanceOfRhs =
            q?.kind === SK.BinaryExpression &&
            q.operatorToken?.kind === SK.InstanceOfKeyword &&
            q.right === top;
          const isDirectCallProp =
            p.kind === SK.PropertyAccessExpression &&
            p.name === node &&
            (outer(p).parent?.kind === SK.CallExpression ||
              outer(p).parent?.kind === SK.NewExpression) &&
            outer(p).parent.expression === outer(p).node;
          if (
            !isImport &&
            !isTypeName &&
            !isInstanceOfRhs &&
            !isDirectCallProp &&
            p.kind !== SK.JsxClosingElement
          ) {
            if (text === 'eval') exState.stringCode++;
            else globalStringCode.push({ path, line: at(node) });
          }
        }
        if (
          callableNames.has(text) &&
          !callees.has(node) &&
          (p.name !== node || p.kind === SK.PropertyAccessExpression)
        ) {
          const isImport =
            p.kind === SK.ImportSpecifier ||
            p.kind === SK.ImportClause ||
            p.kind === SK.NamespaceImport ||
            p.kind === SK.ExportSpecifier;
          const isTypeName =
            p.kind === SK.TypeReference ||
            p.kind === SK.ExpressionWithTypeArguments ||
            p.kind === SK.QualifiedName ||
            p.kind === SK.TypeQuery;
          const notAUse =
            p.kind === SK.ExportAssignment ||
            p.kind === SK.JsxClosingElement ||
            (p.kind === SK.BindingElement && p.propertyName === node);
          if (!isImport && !isTypeName && !notAUse && room()) {
            work.valueNodes.push(node);
            const jsx =
              (p.kind === SK.JsxOpeningElement || p.kind === SK.JsxSelfClosingElement) &&
              p.tagName === node;
            const arg =
              (p.kind === SK.CallExpression || p.kind === SK.NewExpression) &&
              p.expression !== node;
            work.valueUse.push(jsx ? 'jsx' : arg ? 'argument' : 'other');
            const { node: top, parent: q } = outer(node);
            const quiet =
              (q?.kind === SK.PropertyAccessExpression && q.expression === top) ||
              (q?.kind === SK.BinaryExpression &&
                q.operatorToken?.kind === SK.InstanceOfKeyword &&
                q.right === top);
            work.valueQuiet.push(quiet);
          }
        }
      }
      pushChildrenReversed(node, stack2);
    }
    return work;
  };
  return collectWork(path, sf);
}
