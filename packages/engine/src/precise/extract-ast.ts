/**
 * Pure AST utilities, syntactic safety predicates, and constant computed-key evaluation for the
 * compiler-precise TypeScript extraction pipeline.
 */
import { NodeFlags, SyntaxKind as SK } from 'typescript/unstable/ast';
import { TypeFlags } from 'typescript/unstable/sync';
import type { AnyNode, PreciseDeclKind } from './extract-types.ts';

export const NONE = TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter;
export const SHAPED = TypeFlags.Object | TypeFlags.Union | TypeFlags.Intersection;
export const DEFERRED_TYPE_PARAM_FLAGS =
  TypeFlags.TypeParameter |
  TypeFlags.IndexedAccess |
  TypeFlags.Conditional |
  TypeFlags.Substitution;
export const SHAPED_OR_DEFERRED = SHAPED | DEFERRED_TYPE_PARAM_FLAGS;
export const STDLIB_NS_SENTINEL_PROPS = new Set<string>([
  'eval',
  'get',
  'getOwnPropertyDescriptor',
  'revocable',
]);

export const WRAPPERS = new Set<number>([
  SK.ParenthesizedExpression,
  SK.AsExpression,
  SK.SatisfiesExpression,
  SK.NonNullExpression,
  SK.TypeAssertionExpression,
]);
export const LITERAL_KEY = new Set<number>([SK.StringLiteral, SK.NoSubstitutionTemplateLiteral]);
export const VALUE_ASSIGN_OPS = new Set<number>([
  SK.EqualsToken,
  SK.BarBarEqualsToken,
  SK.AmpersandAmpersandEqualsToken,
  SK.QuestionQuestionEqualsToken,
]);
/**
 * A value in a position where the checker gives it a contextual type: an object literal anywhere,
 * an argument, a return value, an arrow body, an annotated initializer, the right side of `=`, a
 * property value (shorthand too), an array element, a JSX attribute value, or the expression of
 * `satisfies`.
 */
export function contextual(node: AnyNode, p: AnyNode): boolean {
  if (!p) return false;
  if (node.kind === SK.ObjectLiteralExpression) return !assignmentTarget(node);
  // `{ source }`: the value of a shorthand member, typed by the member of the literal's contextual type.
  if (p.kind === SK.ShorthandPropertyAssignment)
    return p.name === node && !assignmentTarget(p.parent);
  if (NOT_A_VALUE.has(node.kind) || NO_MEMBERS.has(node.kind)) return false;
  switch (p.kind) {
    case SK.CallExpression:
    case SK.NewExpression:
      return p.expression !== node && ((p.arguments ?? []) as AnyNode[]).includes(node);
    case SK.VariableDeclaration:
    case SK.PropertyDeclaration:
    case SK.Parameter:
      return p.initializer === node && !!p.type;
    case SK.TemplateSpan:
      return p.expression === node && p.parent?.parent?.kind === SK.TaggedTemplateExpression;
    case SK.ReturnStatement:
    case SK.YieldExpression:
      return p.expression === node;
    case SK.ArrayLiteralExpression:
    case SK.JsxExpression:
      return true;
    case SK.ArrowFunction:
      return p.body === node;
    case SK.SatisfiesExpression:
    case SK.AsExpression:
      return p.expression === node;
    case SK.PropertyAssignment:
      return p.initializer === node;
    case SK.BinaryExpression:
      return p.right === node && VALUE_ASSIGN_OPS.has(p.operatorToken?.kind);
    default:
      return false;
  }
}

export const NOT_A_VALUE = new Set<number>([
  SK.StringLiteral,
  SK.NumericLiteral,
  SK.BigIntLiteral,
  SK.NoSubstitutionTemplateLiteral,
  SK.TemplateExpression,
  SK.TrueKeyword,
  SK.FalseKeyword,
  SK.NullKeyword,
  SK.ArrowFunction,
  SK.FunctionExpression,
  SK.RegularExpressionLiteral,
]);
/** Literal structure a nested value sits in: its position is judged where the outermost literal stands. */
export const NESTING = new Set<number>([
  SK.PropertyAssignment,
  SK.ShorthandPropertyAssignment,
  SK.ObjectLiteralExpression,
  SK.ArrayLiteralExpression,
  SK.SpreadElement,
  SK.SpreadAssignment,
  SK.ParenthesizedExpression,
]);

/** The call whose argument a value is (directly or inside literals), and whether it is a JSX attribute value. */
export function contextRoot(node: AnyNode): { call: AnyNode | null; jsx: boolean; top: AnyNode } {
  let n = node;
  while (n.parent && NESTING.has(n.parent.kind)) n = n.parent;
  const p = n.parent;
  if (
    p &&
    (p.kind === SK.CallExpression || p.kind === SK.NewExpression) &&
    p.expression !== n &&
    ((p.arguments ?? []) as AnyNode[]).includes(n)
  ) {
    return { call: p, jsx: false, top: n };
  }
  if (
    p?.kind === SK.TemplateSpan &&
    p.expression === n &&
    p.parent?.parent?.kind === SK.TaggedTemplateExpression
  ) {
    return { call: p.parent.parent, jsx: false, top: n };
  }
  return { call: null, jsx: p?.kind === SK.JsxExpression, top: n };
}

export const NO_CAST_WRAPPERS = new Set<number>([
  SK.ParenthesizedExpression,
  SK.NonNullExpression,
  SK.SatisfiesExpression,
]);
export const TYPE_ONLY_KINDS = new Set<number>([
  SK.TypeReference,
  SK.TypeQuery,
  SK.QualifiedName,
  SK.ImportType,
  SK.TypePredicate,
  SK.TypeOperator,
  SK.IndexedAccessType,
  SK.MappedType,
  SK.ConditionalType,
  SK.InferType,
  SK.FunctionType,
  SK.ConstructorType,
  SK.TypeLiteral,
  SK.TupleType,
  SK.ArrayType,
  SK.UnionType,
  SK.IntersectionType,
  SK.ParenthesizedType,
  SK.LiteralType,
  SK.TemplateLiteralType,
  SK.InterfaceDeclaration,
  SK.TypeAliasDeclaration,
  SK.TypeParameter,
]);
export const SAFE_BINARY_COMPARISON_OPS = new Set<number>([
  SK.EqualsEqualsEqualsToken,
  SK.ExclamationEqualsEqualsToken,
  SK.EqualsEqualsToken,
  SK.ExclamationEqualsToken,
  SK.LessThanToken,
  SK.GreaterThanToken,
  SK.LessThanEqualsToken,
  SK.GreaterThanEqualsToken,
  SK.PlusToken,
  SK.MinusToken,
  SK.AsteriskToken,
  SK.SlashToken,
  SK.PercentToken,
  SK.AsteriskAsteriskToken,
  SK.BarToken,
  SK.AmpersandToken,
  SK.CaretToken,
  SK.LessThanLessThanToken,
  SK.GreaterThanGreaterThanToken,
  SK.GreaterThanGreaterThanGreaterThanToken,
  SK.PlusEqualsToken,
  SK.MinusEqualsToken,
  SK.AsteriskEqualsToken,
  SK.SlashEqualsToken,
  SK.PercentEqualsToken,
  SK.BarEqualsToken,
  SK.AmpersandEqualsToken,
  SK.CaretEqualsToken,
]);

export function outerNoCast(exprNode: AnyNode): { top: AnyNode; q: AnyNode } {
  let n = exprNode;
  while (n.parent && NO_CAST_WRAPPERS.has(n.parent.kind)) n = n.parent;
  return { top: n, q: n.parent };
}

export function isInTypePosition(exprNode: AnyNode): boolean {
  let cur = exprNode;
  while (cur.parent) {
    const par = cur.parent;
    if (TYPE_ONLY_KINDS.has(par.kind)) return true;
    if (par.type === cur) return true;
    if (Array.isArray(par.typeArguments) && (par.typeArguments as AnyNode[]).includes(cur))
      return true;
    if (
      par.kind === SK.ExpressionWithTypeArguments &&
      par.parent?.kind === SK.HeritageClause &&
      par.parent.token === SK.ImplementsKeyword
    ) {
      return true;
    }
    if (par.kind === SK.Block || par.kind === SK.SourceFile || par.kind === SK.ModuleBlock) break;
    cur = par;
  }
  return false;
}

export function isDiscardingOrPrimitiveParent(top: AnyNode, q: AnyNode): boolean {
  if (!q) return false;
  if (
    (q.kind === SK.ExpressionStatement ||
      q.kind === SK.VoidExpression ||
      q.kind === SK.TypeOfExpression ||
      q.kind === SK.DeleteExpression) &&
    q.expression === top
  ) {
    return true;
  }
  if (q.kind === SK.PrefixUnaryExpression || q.kind === SK.PostfixUnaryExpression) return true;
  if (
    (q.kind === SK.IfStatement ||
      q.kind === SK.WhileStatement ||
      q.kind === SK.DoStatement ||
      q.kind === SK.SwitchStatement ||
      q.kind === SK.CaseClause) &&
    q.expression === top
  ) {
    return true;
  }
  if (
    q.kind === SK.ForStatement &&
    (q.initializer === top || q.condition === top || q.incrementor === top)
  ) {
    return true;
  }
  if (q.kind === SK.ConditionalExpression && q.condition === top) return true;
  if (q.kind === SK.BinaryExpression) {
    const op = q.operatorToken?.kind as number | undefined;
    if (
      (op === SK.CommaToken || op === SK.AmpersandAmpersandToken || op === SK.InKeyword) &&
      q.left === top
    ) {
      return true;
    }
    if (op === SK.InstanceOfKeyword && q.right === top) return true;
    if (op !== undefined && SAFE_BINARY_COMPARISON_OPS.has(op)) return true;
  }
  if (
    q.kind === SK.TemplateSpan &&
    q.expression === top &&
    q.parent?.parent?.kind !== SK.TaggedTemplateExpression
  ) {
    return true;
  }
  return false;
}

export function isSafeNonEscapingParent(top: AnyNode, q: AnyNode): boolean {
  if (!q) return false;
  if (
    (q.kind === SK.PropertyAccessExpression || q.kind === SK.ElementAccessExpression) &&
    q.expression === top
  ) {
    return true;
  }
  if (
    ((q.kind === SK.CallExpression || q.kind === SK.NewExpression) && q.expression === top) ||
    (q.kind === SK.TaggedTemplateExpression && q.tag === top)
  ) {
    return true;
  }
  if (isDiscardingOrPrimitiveParent(top, q)) return true;
  if (
    q.kind === SK.VariableDeclaration &&
    !q.type &&
    ((q.parent?.flags ?? 0) & NodeFlags.Const) !== 0 &&
    !hasModifier(q.parent?.parent, SK.ExportKeyword) &&
    q.initializer === top &&
    (q.name?.kind === SK.Identifier || plainPattern(q.name))
  ) {
    return true;
  }
  return false;
}

export function isSyntacticallySafeOrContextual(startNode: AnyNode): boolean {
  const { top: top0, q: q0 } = outerNoCast(startNode);
  if (!q0) return false;
  if (isSafeNonEscapingParent(top0, q0) || contextual(top0, q0)) return true;
  let cur = startNode;
  for (let steps = 0; steps < 16; steps++) {
    const { top, q } = outerNoCast(cur);
    if (!q) return false;
    if (isDiscardingOrPrimitiveParent(top, q)) return true;
    const op = q.operatorToken?.kind as number | undefined;
    const isPass =
      (q.kind === SK.ConditionalExpression && (q.whenTrue === top || q.whenFalse === top)) ||
      (q.kind === SK.BinaryExpression &&
        (((op === SK.BarBarToken || op === SK.QuestionQuestionToken) &&
          (q.left === top || q.right === top)) ||
          ((op === SK.AmpersandAmpersandToken || op === SK.CommaToken) && q.right === top))) ||
      ((q.kind === SK.AsExpression ||
        q.kind === SK.TypeAssertionExpression ||
        q.kind === SK.AwaitExpression) &&
        q.expression === top);
    if (!isPass) return false;
    cur = q;
  }
  return false;
}

/** Expressions whose value carries no member declared here. */
export const NO_MEMBERS = new Set<number>([
  SK.SpreadElement,
  SK.OmittedExpression,
  SK.ArrayLiteralExpression,
  SK.PrefixUnaryExpression,
  SK.PostfixUnaryExpression,
  SK.TypeOfExpression,
  SK.VoidExpression,
  SK.DeleteExpression,
  SK.UndefinedKeyword,
  SK.JsxElement,
  SK.JsxSelfClosingElement,
  SK.JsxFragment,
]);

/** Files an import can name that hold no code: styles, fonts, images, media, data and text. */
export const NON_CODE =
  /\.(css|scss|sass|less|styl|pcss|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|bmp|mp3|mp4|wav|ogg|webm|json|jsonc|md|txt|csv|wasm|glsl|frag|vert)$/i;

/** Repository text kept as a name: one printable line (control, line and format characters replaced). */
export function oneLine(s: string, max = 200): string {
  return s.slice(0, max).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
}

export function unwrap(node: AnyNode): AnyNode {
  let n = node;
  while (n && WRAPPERS.has(n.kind)) n = n.expression;
  return n;
}

/** The parent of a node, skipping the wrappers around it (parentheses, `as`, `!`). */
export function outer(node: AnyNode): { node: AnyNode; parent: AnyNode } {
  let n = node;
  while (n.parent && WRAPPERS.has(n.parent.kind)) n = n.parent;
  return { node: n, parent: n.parent };
}

/** The node naming a call's callee: an identifier, a member name, a literal key, or `super`. */
export function calleeName(expression: AnyNode): AnyNode | undefined {
  const inner = unwrap(expression);
  if (!inner) return undefined;
  if (inner.kind === SK.Identifier || inner.kind === SK.SuperKeyword) return inner;
  if (inner.kind === SK.PropertyAccessExpression && inner.name?.kind === SK.Identifier)
    return inner.name;
  if (inner.kind === SK.ElementAccessExpression && LITERAL_KEY.has(inner.argumentExpression?.kind))
    return inner.argumentExpression;
  return undefined;
}

export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

export function lineAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

export function nameOf(node: AnyNode): string | undefined {
  const n = node?.name;
  if (!n) return undefined;
  if (n.kind === SK.Identifier || n.kind === SK.PrivateIdentifier) return n.text;
  if (n.kind === SK.StringLiteral) return n.text;
  return undefined;
}

export function unwrapNoCastExpr(node: AnyNode): AnyNode {
  let n = node;
  while (n && NO_CAST_WRAPPERS.has(n.kind)) n = n.expression;
  return n;
}

/** Canonical ECMAScript property key for numeric literals and signed numeric literal expressions. */
export function staticNumericLiteralText(expr: AnyNode | undefined): string | undefined {
  if (!expr) return undefined;
  const ke = unwrapNoCastExpr(expr);
  if (!ke) return undefined;
  if (ke.kind === SK.NumericLiteral) {
    const n = Number(ke.text);
    return Number.isNaN(n) ? String(ke.text ?? '') : String(n);
  }
  if (
    ke.kind === SK.PrefixUnaryExpression &&
    (ke.operator === SK.MinusToken || ke.operator === SK.PlusToken) &&
    ke.operand?.kind === SK.NumericLiteral
  ) {
    const raw = (ke.operator === SK.MinusToken ? '-' : '') + String(ke.operand.text ?? '');
    const n = Number(raw);
    return Number.isNaN(n) ? raw : String(n);
  }
  return undefined;
}

/** True for every canonical ECMAScript / TypeScript `number` index property key (signed ints, floats, `-0`, `NaN`, `+/-Infinity`). */
export function isCanonicalNumericPropertyName(s: string): boolean {
  if (s === 'NaN' || s === 'Infinity' || s === '-Infinity' || s === '-0') return true;
  if (!s || s.trim() !== s || s.startsWith('__@')) return false;
  const n = Number(s);
  return !Number.isNaN(n) && String(n) === s;
}

/** Syntactic key text for a property/binding key AST node (identifier, literal, numeric, or computed literal). */
export function staticKeyTextOfNode(n: AnyNode | undefined): string | undefined {
  if (!n) return undefined;
  if (n.kind === SK.Identifier || n.kind === SK.PrivateIdentifier || LITERAL_KEY.has(n.kind)) {
    return String(n.text ?? '');
  }
  const directNum = staticNumericLiteralText(n);
  if (directNum !== undefined) return directNum;
  if (n.kind === SK.ComputedPropertyName && n.expression) {
    const ke = unwrapNoCastExpr(n.expression);
    if (ke && LITERAL_KEY.has(ke.kind)) {
      return String(ke.text ?? '');
    }
    const compNum = staticNumericLiteralText(ke);
    if (compNum !== undefined) return compNum;
  }
  return undefined;
}

/** Syntactic key text for identifiers, string/number/template literals, or literal computed property names. */
export function staticMemberKeyName(node: AnyNode): string | undefined {
  return staticKeyTextOfNode(node?.name);
}

export type ConstKeyEval = { value: string | number | boolean | bigint | null | undefined } | null;

/** Evaluates pure constant computed property key expressions (`0 - 1`, `-Infinity`, `'a' + 'b'`, templates). */
export function constEvalComputedKeyValue(expr: AnyNode | undefined, depth = 0): ConstKeyEval {
  if (!expr || depth > 12) return null;
  const e = unwrap(expr);
  if (!e) return null;
  if (LITERAL_KEY.has(e.kind)) return { value: String(e.text ?? '') };
  if (e.kind === SK.NumericLiteral) return { value: Number(e.text) };
  if (e.kind === SK.BigIntLiteral) {
    try {
      return { value: BigInt(String(e.text ?? '').replace(/n$/i, '')) };
    } catch {
      return null;
    }
  }
  if (e.kind === SK.TrueKeyword) return { value: true };
  if (e.kind === SK.FalseKeyword) return { value: false };
  if (e.kind === SK.NullKeyword) return { value: null };
  if (e.kind === SK.Identifier) {
    if (e.text === 'Infinity') return { value: Infinity };
    if (e.text === 'NaN') return { value: NaN };
    if (e.text === 'undefined') return { value: undefined };
    return null;
  }
  if (e.kind === SK.PrefixUnaryExpression) {
    const inner = constEvalComputedKeyValue(e.operand, depth + 1);
    if (!inner) return null;
    try {
      const v = inner.value as AnyNode;
      if (e.operator === SK.MinusToken) return { value: -v };
      if (e.operator === SK.PlusToken) return { value: +v };
      if (e.operator === SK.ExclamationToken) return { value: !v };
      if (e.operator === SK.TildeToken) return { value: ~v };
    } catch {
      return null;
    }
    return null;
  }
  if (e.kind === SK.BinaryExpression) {
    const lv = constEvalComputedKeyValue(e.left, depth + 1);
    const rv = constEvalComputedKeyValue(e.right, depth + 1);
    if (!lv || !rv) return null;
    const op = e.operatorToken?.kind as number | undefined;
    try {
      const l = lv.value as AnyNode;
      const r = rv.value as AnyNode;
      switch (op) {
        case SK.PlusToken:
          return { value: l + r };
        case SK.MinusToken:
          return { value: l - r };
        case SK.AsteriskToken:
          return { value: l * r };
        case SK.SlashToken:
          return { value: l / r };
        case SK.PercentToken:
          return { value: l % r };
        case SK.AsteriskAsteriskToken:
          return { value: l ** r };
        case SK.LessThanLessThanToken:
          return { value: l << r };
        case SK.GreaterThanGreaterThanToken:
          return { value: l >> r };
        case SK.GreaterThanGreaterThanGreaterThanToken:
          return { value: l >>> r };
        case SK.BarToken:
          return { value: l | r };
        case SK.AmpersandToken:
          return { value: l & r };
        case SK.CaretToken:
          return { value: l ^ r };
        default:
          return null;
      }
    } catch {
      return null;
    }
  }
  if (e.kind === SK.ConditionalExpression) {
    const cv = constEvalComputedKeyValue(e.condition, depth + 1);
    if (!cv) return null;
    return constEvalComputedKeyValue(cv.value ? e.whenTrue : e.whenFalse, depth + 1);
  }
  if (e.kind === SK.TemplateExpression) {
    let out = String(e.head?.text ?? '');
    for (const span of (e.templateSpans ?? []) as AnyNode[]) {
      const sv = constEvalComputedKeyValue(span.expression, depth + 1);
      if (!sv) return null;
      out += String(sv.value) + String(span.literal?.text ?? '');
    }
    return { value: out };
  }
  return null;
}

/** JS `ToPropertyKey` string for a constant computed property expression, or `undefined` if non-constant. */
export function constEvalComputedKey(expr: AnyNode | undefined): string | undefined {
  const res = constEvalComputedKeyValue(expr, 0);
  return res !== null ? String(res.value) : undefined;
}

export function isFunctionInit(node: AnyNode): boolean {
  const init = unwrap(node?.initializer);
  return (
    !!init &&
    (init.kind === SK.ArrowFunction ||
      init.kind === SK.FunctionExpression ||
      init.kind === SK.ClassExpression)
  );
}

export function declKind(node: AnyNode): PreciseDeclKind | null {
  switch (node.kind) {
    case SK.FunctionDeclaration:
      return 'function';
    case SK.MethodDeclaration:
      return 'method';
    case SK.Constructor:
      return 'constructor';
    case SK.GetAccessor:
    case SK.SetAccessor:
      return 'accessor';
    case SK.ClassDeclaration:
      return 'class';
    case SK.InterfaceDeclaration:
      return 'interface';
    case SK.MethodSignature:
    case SK.PropertySignature:
      return 'member';
    case SK.VariableDeclaration:
      return node.name?.kind === SK.Identifier ? 'variable' : null;
    case SK.PropertyDeclaration:
    case SK.PropertyAssignment:
      return isFunctionInit(node) ? 'property' : null;
    default:
      return null;
  }
}

export const hasDecorator = (node: AnyNode): boolean =>
  !!node?.modifiers?.some?.((m: AnyNode) => m.kind === SK.Decorator);
export const hasModifier = (node: AnyNode, kind: number): boolean =>
  !!node?.modifiers?.some?.((m: AnyNode) => m.kind === kind);

/** `require('x')` or `import('x')` with a literal specifier. */
export function isModuleCall(node: AnyNode): boolean {
  if (
    node?.kind !== SK.CallExpression ||
    !(node.arguments?.length >= 1) ||
    node.arguments[0].kind !== SK.StringLiteral
  )
    return false;
  const e = node.expression;
  return (e?.kind === SK.Identifier && e.text === 'require') || e?.kind === SK.ImportKeyword;
}

/** A destructuring pattern every element of which names one property (no rest, no computed key). */
export function plainPattern(pattern: AnyNode): boolean {
  if (pattern?.kind !== SK.ObjectBindingPattern) return false;
  for (const el of (pattern.elements ?? []) as AnyNode[]) {
    if (el.dotDotDotToken) return false;
    const key = el.propertyName ?? el.name;
    if (!(key?.kind === SK.Identifier || LITERAL_KEY.has(key?.kind))) return false;
  }
  return true;
}

/** An object or array literal written as the target of an assignment (`({ a } = value)`, `for ({ a } of xs)`). */
export function assignmentTarget(literal: AnyNode): boolean {
  let n = literal;
  for (let steps = 0; steps < 64; steps++) {
    const { node: top, parent: p } = outer(n);
    if (!p) return false;
    if (
      p.kind === SK.BinaryExpression &&
      p.operatorToken?.kind === SK.EqualsToken &&
      p.left === top
    )
      return true;
    if ((p.kind === SK.ForOfStatement || p.kind === SK.ForInStatement) && p.initializer === top)
      return true;
    if (p.kind === SK.PropertyAssignment && p.initializer === top) n = p.parent;
    else if (p.kind === SK.ArrayLiteralExpression) n = p;
    else if (
      (p.kind === SK.SpreadElement || p.kind === SK.SpreadAssignment) &&
      p.expression === top
    )
      n = p.parent;
    else return false;
  }
  return false;
}

export const DECLARATION_FILE = /\.d\.(ts|mts|cts)$/;
export const PROBE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export const GLOBAL_OBJ_NAMES = new Set(['globalThis', 'window', 'self', 'global']);
export const STDLIB_BRIDGE_AND_NAMESPACE_KEYS = new Set([
  'Reflect',
  'Proxy',
  'Object',
  'globalThis',
  'window',
  'self',
  'global',
  'frames',
  'top',
  'parent',
  'opener',
  'defaultView',
  'contentWindow',
  'contentDocument',
  'ownerDocument',
  'document',
  'view',
  'source',
  'visualViewport',
  'currentTarget',
  'target',
  'srcElement',
]);
export const STDLIB_HAZARD_MEMBER_NAMES = new Set([
  'apply',
  'construct',
  'defineProperty',
  'deleteProperty',
  'get',
  'getOwnPropertyDescriptor',
  'getPrototypeOf',
  'has',
  'isExtensible',
  'ownKeys',
  'preventExtensions',
  'set',
  'setPrototypeOf',
  'assign',
  'create',
  'defineProperties',
  'entries',
  'fromEntries',
  'getOwnPropertyDescriptors',
  'getOwnPropertyNames',
  'getOwnPropertySymbols',
  'keys',
  'values',
  'revocable',
  'eval',
  'Function',
  'setTimeout',
  'setInterval',
  'constructor',
  'hasInstance',
  'toPrimitive',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
  '__proto__',
]);
export const isGlobalObjExpr = (node: AnyNode): boolean => {
  const inner = unwrap(node);
  return inner?.kind === SK.Identifier && GLOBAL_OBJ_NAMES.has(inner.text as string);
};
export const builtinReflectOrObject = (node: AnyNode): 'Reflect' | 'Object' | null => {
  const inner = unwrap(node);
  if (!inner) return null;
  if (inner.kind === SK.Identifier && (inner.text === 'Reflect' || inner.text === 'Object')) {
    return inner.text;
  }
  if (inner.kind === SK.PropertyAccessExpression && isGlobalObjExpr(inner.expression)) {
    const nm = inner.name?.text;
    if (nm === 'Reflect' || nm === 'Object') return nm;
  }
  if (
    inner.kind === SK.ElementAccessExpression &&
    isGlobalObjExpr(inner.expression) &&
    LITERAL_KEY.has(inner.argumentExpression?.kind)
  ) {
    const nm = inner.argumentExpression.text;
    if (nm === 'Reflect' || nm === 'Object') return nm;
  }
  return null;
};
export const isSafeConstructorComparisonOrName = (propExpr: AnyNode): boolean => {
  const { node: top, parent: q } = outer(propExpr);
  if (!q) return false;
  if (
    q.kind === SK.BinaryExpression &&
    (q.operatorToken?.kind === SK.EqualsEqualsEqualsToken ||
      q.operatorToken?.kind === SK.ExclamationEqualsEqualsToken ||
      q.operatorToken?.kind === SK.EqualsEqualsToken ||
      q.operatorToken?.kind === SK.ExclamationEqualsToken ||
      (q.operatorToken?.kind === SK.InstanceOfKeyword && q.right === top))
  ) {
    return true;
  }
  if (q.kind === SK.PropertyAccessExpression && q.expression === top && q.name?.text === 'name') {
    const { node: nameTop, parent: nameParent } = outer(q);
    const invoked =
      ((nameParent?.kind === SK.CallExpression || nameParent?.kind === SK.NewExpression) &&
        nameParent.expression === nameTop) ||
      (nameParent?.kind === SK.TaggedTemplateExpression && nameParent.tag === nameTop);
    return !invoked;
  }
  return false;
};

export const AST_PRIMITIVE_OR_EMPTY_KINDS = new Set<number>([
  SK.StringKeyword,
  SK.NumberKeyword,
  SK.BooleanKeyword,
  SK.BigIntKeyword,
  SK.SymbolKeyword,
  SK.VoidKeyword,
  SK.UndefinedKeyword,
  SK.NullKeyword,
  SK.NeverKeyword,
  SK.LiteralType,
  SK.TemplateLiteralType,
]);
export const isAstPurePrimitiveOrEmptyType = (tn: AnyNode, depth = 0): boolean => {
  if (!tn || depth > 6) return false;
  if (AST_PRIMITIVE_OR_EMPTY_KINDS.has(tn.kind)) return true;
  if (tn.kind === SK.ParenthesizedType) return isAstPurePrimitiveOrEmptyType(tn.type, depth + 1);
  if (tn.kind === SK.UnionType) {
    const types = (tn.types ?? []) as AnyNode[];
    return types.length > 0 && types.every((u) => isAstPurePrimitiveOrEmptyType(u, depth + 1));
  }
  return false;
};
export const PROVABLY_NON_PRED_TYPE_LEAVES = new Set<number>([
  SK.StringKeyword,
  SK.NumberKeyword,
  SK.BooleanKeyword,
  SK.BigIntKeyword,
  SK.SymbolKeyword,
  SK.VoidKeyword,
  SK.UndefinedKeyword,
  SK.NullKeyword,
  SK.NeverKeyword,
  SK.UnknownKeyword,
  SK.AnyKeyword,
  SK.ObjectKeyword,
  SK.LiteralType,
  SK.TemplateLiteralType,
  SK.ArrayType,
]);
export const isProvablyPredicateFreeTypeNode = (tn: AnyNode): boolean => {
  if (!tn) return false;
  if (PROVABLY_NON_PRED_TYPE_LEAVES.has(tn.kind)) return true;
  if ((tn.kind === SK.FunctionType || tn.kind === SK.ConstructorType) && tn.type) {
    return tn.type.kind !== SK.TypePredicate;
  }
  return false;
};
export const isAstNonBooleanExprBody = (body: AnyNode): boolean => {
  const b = unwrap(body);
  if (!b) return false;
  return (
    b.kind === SK.NullKeyword ||
    b.kind === SK.JsxElement ||
    b.kind === SK.JsxSelfClosingElement ||
    b.kind === SK.JsxFragment ||
    b.kind === SK.ObjectLiteralExpression ||
    b.kind === SK.ArrayLiteralExpression ||
    b.kind === SK.StringLiteral ||
    b.kind === SK.NumericLiteral ||
    b.kind === SK.BigIntLiteral ||
    b.kind === SK.NoSubstitutionTemplateLiteral ||
    b.kind === SK.TemplateExpression ||
    b.kind === SK.RegularExpressionLiteral ||
    b.kind === SK.NewExpression ||
    b.kind === SK.ClassExpression ||
    b.kind === SK.ArrowFunction ||
    b.kind === SK.FunctionExpression ||
    b.kind === SK.VoidExpression
  );
};
export const STMT_CONTAINERS = new Set<number>([
  SK.Block,
  SK.IfStatement,
  SK.SwitchStatement,
  SK.CaseBlock,
  SK.CaseClause,
  SK.DefaultClause,
  SK.TryStatement,
  SK.CatchClause,
  SK.ForStatement,
  SK.ForInStatement,
  SK.ForOfStatement,
  SK.WhileStatement,
  SK.DoStatement,
  SK.LabeledStatement,
  SK.WithStatement,
]);
export const blockHasBooleanReturnCandidate = (blockNode: AnyNode): boolean => {
  const bStack: AnyNode[] = [blockNode];
  while (bStack.length > 0) {
    const cur = bStack.pop()!;
    if (cur.kind === SK.ReturnStatement) {
      if (cur.expression && !isAstNonBooleanExprBody(cur.expression)) return true;
      continue;
    }
    if (!STMT_CONTAINERS.has(cur.kind as number)) continue;
    cur.forEachChild((c: AnyNode) => {
      bStack.push(c);
    });
  }
  return false;
};
export const isAstProvablyNonPredSig = (fnNode: AnyNode, isJsFile: boolean): boolean => {
  if (isJsFile && fnNode.jsDoc?.length) return false;
  if (fnNode.type) return fnNode.type.kind !== SK.TypePredicate;
  const fk = fnNode.kind as number;
  if (
    fk === SK.MethodSignature ||
    fk === SK.CallSignature ||
    fk === SK.FunctionType ||
    fk === SK.ConstructorType
  ) {
    return true;
  }
  if (hasModifier(fnNode, SK.AsyncKeyword) || fnNode.asteriskToken) return true;
  if ((fnNode.parameters?.length ?? 0) === 0) return true;
  if (fk === SK.ArrowFunction && fnNode.body && fnNode.body.kind !== SK.Block) {
    return isAstNonBooleanExprBody(fnNode.body);
  }
  if (fnNode.body?.kind === SK.Block) {
    return !blockHasBooleanReturnCandidate(fnNode.body);
  }
  return false;
};
export const unwrapNoCast = (exprNode: AnyNode): AnyNode => {
  let cur = exprNode;
  while (cur && NO_CAST_WRAPPERS.has(cur.kind)) cur = cur.expression;
  return cur;
};
export const ARGUMENTS_SCOPE_BOUNDARIES = new Set<number>([
  SK.FunctionDeclaration,
  SK.FunctionExpression,
  SK.MethodDeclaration,
  SK.GetAccessor,
  SK.SetAccessor,
  SK.Constructor,
  SK.ClassStaticBlockDeclaration,
]);
export const fnBodyUsesArguments = (bodyNode: AnyNode): boolean => {
  if (!bodyNode) return false;
  const aStack: AnyNode[] = [bodyNode];
  while (aStack.length > 0) {
    const cur = aStack.pop()!;
    if (cur !== bodyNode && ARGUMENTS_SCOPE_BOUNDARIES.has(cur.kind as number)) continue;
    if (TYPE_ONLY_KINDS.has(cur.kind as number)) continue;
    if (cur.kind === SK.Identifier && cur.text === 'arguments') {
      const cp = cur.parent;
      if (!(cp?.name === cur && cp.kind !== SK.ShorthandPropertyAssignment)) {
        const { top: argTop, q: argPar } = outerNoCast(cur);
        const isLen =
          (argPar?.kind === SK.PropertyAccessExpression &&
            argPar.expression === argTop &&
            argPar.name?.text === 'length') ||
          (argPar?.kind === SK.ElementAccessExpression &&
            argPar.expression === argTop &&
            LITERAL_KEY.has(argPar.argumentExpression?.kind) &&
            argPar.argumentExpression.text === 'length');
        if (!isLen) return true;
      }
    }
    cur.forEachChild((c: AnyNode) => {
      aStack.push(c);
    });
  }
  return false;
};

export const MUTATING_COLLECTION_METHOD_NAMES = new Set<string>([
  'push',
  'unshift',
  'splice',
  'fill',
  'copyWithin',
  'set',
  'add',
  '__defineGetter__',
  '__defineSetter__',
]);
export const FN_PROTO_THIS_BIND_NAMES = new Set<string>(['call', 'apply', 'bind']);

export const NON_CAPABILITY_WRITE_KINDS = new Set<number>([
  SK.StringLiteral,
  SK.NumericLiteral,
  SK.BigIntLiteral,
  SK.NoSubstitutionTemplateLiteral,
  SK.TemplateExpression,
  SK.TrueKeyword,
  SK.FalseKeyword,
  SK.NullKeyword,
  SK.UndefinedKeyword,
  SK.RegularExpressionLiteral,
  SK.PrefixUnaryExpression,
  SK.PostfixUnaryExpression,
  SK.TypeOfExpression,
  SK.VoidExpression,
  SK.DeleteExpression,
  SK.OmittedExpression,
]);
export const isAstPureNonCapabilityWriteExpr = (exprNode: AnyNode, depth = 0): boolean => {
  const u = unwrap(exprNode);
  if (!u || depth > 3) return false;
  if (NON_CAPABILITY_WRITE_KINDS.has(u.kind as number)) return true;
  if (u.kind === SK.ArrayLiteralExpression) {
    return ((u.elements ?? []) as AnyNode[]).every(
      (el) =>
        el.kind === SK.OmittedExpression ||
        (el.kind !== SK.SpreadElement && isAstPureNonCapabilityWriteExpr(el, depth + 1)),
    );
  }
  if (u.kind === SK.ObjectLiteralExpression) {
    return ((u.properties ?? []) as AnyNode[]).every(
      (pr) =>
        pr.kind === SK.PropertyAssignment &&
        pr.name?.kind !== SK.ComputedPropertyName &&
        isAstPureNonCapabilityWriteExpr(pr.initializer, depth + 1),
    );
  }
  return false;
};
export const isCandidateHeapWritePayload = (exprNode: AnyNode): boolean => {
  const u = unwrap(exprNode);
  return Boolean(u && !isAstPureNonCapabilityWriteExpr(u, 0));
};
export const isStaticProtoMemberSlot = (slotNode: AnyNode): boolean =>
  Boolean(
    (slotNode?.kind === SK.PropertyAccessExpression && slotNode.name?.text === '__proto__') ||
      (slotNode?.kind === SK.ElementAccessExpression &&
        LITERAL_KEY.has(slotNode.argumentExpression?.kind) &&
        slotNode.argumentExpression.text === '__proto__'),
  );
