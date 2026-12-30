/**
 * Shared types, schema constants, and analyzer fingerprint for the compiler-precise TypeScript
 * extraction pipeline.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SNAPSHOT_RULES_VERSION } from '@salidium/views';
import type { Node, SourceFile } from 'typescript/unstable/ast';
import { resolveSiblingModulePath } from './module-path.ts';
import type { SnapshotReader, VfsStats } from './vfs.ts';

export const NODE_BUILTIN_MODULES = new Set<string>(
  builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])),
);

// biome-ignore lint/suspicious/noExplicitAny: structural AST access
export type AnyNode = any;

export const PRECISE_SCHEMA = 3;

/** Files that decide what a stored index holds, or how it is read back. */
export const ANALYZER_FILES: readonly string[] = [
  'extract.ts',
  'extract-types.ts',
  'extract-ast.ts',
  'extract-state.ts',
  'extract-header.ts',
  'extract-collect.ts',
  'extract-resolve-flow.ts',
  'extract-resolve-inst.ts',
  'extract-resolve-work.ts',
  'extract-finalize.ts',
  'extract-incremental.ts',
  'checkpoint.ts',
  'projects.ts',
  'vfs.ts',
  'extract-parallel.ts',
  'parallel-worker.ts',
  'slcp-fast.ts',
  'pack.ts',
];

/**
 * Names the analyzer that built a facts file: the schema, the version of the rules the text was
 * cleaned with, the compiler version and a hash of the files that decide what is extracted. A cached
 * or imported file from any other analyzer is rebuilt, so a change to the extraction never serves
 * facts built by the old one, and names that older rules let through do not come back.
 */
export const ANALYZER = (() => {
  const hash = createHash('sha256')
    .update(`schema ${PRECISE_SCHEMA}\n`)
    .update(`rules ${SNAPSHOT_RULES_VERSION}\n`);
  const resolvedSelf = resolveSiblingModulePath(import.meta.url, 'extract-types');
  const preciseDir = resolvedSelf ? dirname(resolvedSelf) : dirname(fileURLToPath(import.meta.url));
  for (const name of ANALYZER_FILES) {
    const jsName = name.replace(/\.ts$/, '.js');
    try {
      hash.update(readFileSync(join(preciseDir, name)));
    } catch {
      try {
        hash.update(readFileSync(join(preciseDir, jsName)));
      } catch {
        hash.update(name);
      }
    }
  }
  try {
    hash.update(readFileSync(fileURLToPath(import.meta.resolve('typescript/package.json'))));
  } catch {
    hash.update('typescript unknown');
  }
  return `typescript@7 (tsgo) checker over the snapshot only; analyzer ${hash.digest('hex').slice(0, 16)}`;
})();

export type PreciseDeclKind =
  | 'function'
  | 'method'
  | 'constructor'
  | 'accessor'
  | 'class'
  | 'interface'
  | 'member'
  | 'variable'
  | 'property';

export interface PreciseDecl {
  id: number;
  path: string;
  name: string;
  kind: PreciseDeclKind;
  /** Line of the declaration's name, 1-based. */
  line: number;
  endLine: number;
  container: number | null;
  /** Set on earlier overload signatures superseded by a later declaration in the same scope. */
  overload?: true;
}

/**
 * How a call site's callee name was resolved.
 * - `resolved`: to declarations in the snapshot (`targets`).
 * - `external`: to a declaration outside the snapshot (the standard library).
 * - `local`: to a parameter or a local value that is not a declaration here.
 * - `unresolved`: the checker found no symbol (an `any` receiver, a missing module, a dynamic name),
 *   or only a declaration in a file of the snapshot it does not analyse (a `.d.ts`).
 */
export type PreciseHow = 'resolved' | 'external' | 'local' | 'unresolved';

export interface PreciseCall {
  path: string;
  line: number;
  name: string;
  /** The innermost declaration around the call. */
  caller: number | null;
  targets: number[];
  how: PreciseHow;
  /** Set for `super.m()` and `super()`: a static call, never dispatched to an override. */
  super?: true;
  /** For a call through a renamed import (`import { a as b }`, then `b()`): the imported name. */
  imported?: string;
  /** The callee is a member read (`x.name()` or `x['name']()`): another owner may hold it. */
  member?: true;
}

/** A reference to a callable declaration that is not a call: the value is passed or stored. */
export type PreciseUse = 'jsx' | 'argument' | 'other';

export interface PreciseValueRef {
  path: string;
  line: number;
  target: number;
  /** How the value is used: rendered as a JSX element, passed as a call argument, or anything else. */
  use: PreciseUse;
}

/** A site that reaches a name the checker could not tie to one declaration of the snapshot. */
export interface PreciseNameUse {
  path: string;
  line: number;
  name: string;
}

/**
 * A declaration reachable from a site without a call naming it: through a key computed at run
 * time (`computed`), or because a value holding it is handed to code the build cannot see
 * (`outside`).
 */
export interface PreciseTypeOpen {
  path: string;
  line: number;
  target: number;
  why: 'computed' | 'outside';
}

export interface PreciseFacts {
  schema: number;
  commit: string;
  analyzer: string;
  decls: PreciseDecl[];
  calls: PreciseCall[];
  valueRefs: PreciseValueRef[];
  /** `impl` overrides or implements `member` (a member of a base class or interface, any depth). */
  links: { member: number; impl: number }[];
  /** Classes and interfaces with a base outside the snapshot (a library or framework type). */
  externalBases: number[];
  /**
   * Module specifiers that could name a file of this repository and did not resolve: whatever
   * they import could be any exported declaration, under any name. A bare specifier is outside
   * only when its package is declared in a `package.json` of the snapshot or is a Node builtin.
   * At most 1,000 are kept.
   */
  unresolvedImports: { path: string; line: number; spec: string }[];
  /** Manifest files the compiler analysed, with the manifest's hash at build time. */
  files: { path: string; sha256: string }[];
  /** Uses by name the checker could not tie to a declaration (counted against that name). */
  nameUses?: PreciseNameUse[];
  /** Member reads and member calls that resolved outside the snapshot or to a local value, by name. */
  memberReads?: PreciseNameUse[];
  /** Other names a declaration is exported under (`export { a as b }`, `export default`). */
  aliasNames?: { target: number; name: string }[];
  /** Sites that use a module object whole (`Object.values(ns)`): every top-level declaration of `file`. */
  moduleEscapes?: { path: string; line: number; file: string }[];
  typeOpens?: PreciseTypeOpen[];
  /** Declarations with a decorator (the decorator receives them as a value). */
  decorated?: number[];
  stats: {
    projects: number;
    files: number;
    leftOut: number;
    parseFailures: number;
    /** Set when an output cap was reached: some declarations, sites or references are missing. */
    partial: boolean;
    calls: Record<PreciseHow, number>;
    vfs: VfsStats;
    timingsMs: Record<string, number>;
    ignoredConfig: string[];
    /** Computed-key accesses on a receiver of type `any` or `unknown`: any member could be read. */
    computedAny?: number;
    /** Values whose contextual type was read for members given to code outside the snapshot. */
    contexts?: number;
    /** Unions whose members the API could not list (their own properties were read instead), and values whose contextual type it could not give. */
    typeErrors?: number;
    /** Files that can hold script the build does not read (`.vue`, `.svelte`, HTML with a script). */
    scriptFiles?: number;
  };
}

export interface ExtractOptions {
  commit: string;
  libDir: string | null;
  maxFiles?: number;
  maxReadBytes?: number;
  /** Map workspace package names to their sources (default true). */
  workspacePackages?: boolean;
  /** Caps on what is recorded; reaching one sets `partial`. */
  maxDecls?: number;
  maxSites?: number;
  /** Distinct types whose properties are read for computed keys and outside values (default 20,000). */
  maxTypes?: number;
}

/** The manifest's hash of each path, when the reader has one. */
export interface HashedReader extends SnapshotReader {
  manifest: { files: { path: string; size?: number; sha256?: string }[] };
}

export type EvolvingDestructStep =
  | { kind: 'prop'; key: string }
  | { kind: 'elem'; index: number }
  | { kind: 'rest-arr'; startIndex: number }
  | { kind: 'rest-obj'; excludedKeys: string[] };

export interface EvolvingWriteCand {
  identNode: AnyNode;
  rhsExpr: AnyNode;
  isElem: boolean;
  isSpread: boolean;
  isForOfIter?: boolean;
  isAwait?: boolean;
  destructSteps?: EvolvingDestructStep[];
}

export interface FileWork {
  path: string;
  sf: SourceFile;
  starts: number[];
  calleeNodes: AnyNode[];
  callNodes: (AnyNode | null)[];
  callIndex: number[];
  /** Arguments of each recorded call (same order as `calleeNodes`), or JSX attribute values. */
  callArgs: AnyNode[][];
  /** The call hands its arguments to `Object` or `Reflect`, or builds a `Proxy`. */
  reflective: boolean[];
  /** Calls with no static callee name (`(0, R.get)(x, k)`, `[Reflect.get][0](x, k)`). */
  dynamicCallNodes: AnyNode[];
  /** Calls already handled syntactically for eval/Function/timers/Reflect/Object in Pass A. */
  syntacticSpecialCalls: Set<AnyNode>;
  /** Uncalled property/element reads of stdlib reflective/dynamic names (`R.get`, `Reflect['get']`). */
  stdlibMemberReads: {
    symNode: AnyNode;
    receiverExpr: AnyNode;
    keyText: string;
    siteNode: AnyNode;
  }[];
  /** Destructured property reads (`const { view } = e`, `({ cap } = ns)`). */
  stdlibDestructReads: {
    srcExpr: AnyNode;
    valNode: AnyNode | null;
    keyText: string;
    siteNode: AnyNode;
    propPath?: string[];
    fromReflectiveCall?: boolean;
  }[];
  /** Non-contextual expressions (`<T>x`, `c ? x : y`, `x ?? y`) that can widen a stdlib capability root. */
  stdlibWideningNodes: { expr: AnyNode; container: AnyNode }[];
  /** Value expressions not immediately in a provably non-escaping or contextual position. */
  escapedStdlibExprNodes: AnyNode[];
  /** Constructor parameter properties (`constructor(public x: T)`) whose type may package a stdlib root. */
  paramPropNodes: AnyNode[];
  /** Exported value specifiers and expressions (`export { x }`, `export default x`, `export * as ns`). */
  exportedValueNodes: AnyNode[];
  /** Closures with annotated parameters in contextual positions (`(x: unknown) => ...` assigned to `(r: typeof Reflect) => void`). */
  typedClosureNodes: AnyNode[];
  /** Implementation declarations of overloaded functions, methods, and constructors. */
  overloadedImplNodes: AnyNode[];
  /** Class declarations/expressions paired with each `extends` / `implements` heritage type expression. */
  heritageCheckPairs: { subNode: AnyNode; baseExpr: AnyNode }[];
  /** All class declarations and expressions collected in Pass A for overload and computed-member checks. */
  classDeclNodes: AnyNode[];
  /** Non-assignment object literals containing at least one `ComputedPropertyName` member. */
  computedObjLitNodes: AnyNode[];
  /** Runtime `this` expressions (`SK.ThisKeyword`) checked for implicit-`any` callback `this` bindings. */
  thisNodes: AnyNode[];
  /** Tagged template invocations (`tag\`...${expr}...\``). */
  taggedTemplateNodes: AnyNode[];
  /** Expressions whose own properties are enumerated, spread, or proxied (`Object.entries(x)`, `{ ...x }`). */
  globalEnumNodes: AnyNode[];
  /** Arguments passed to dynamic callee expressions with no static callee name (`(getFn())(arg)`). */
  uncalledArgs: AnyNode[];
  /** Non-literal, non-function first arguments passed to `setTimeout` / `setInterval`. */
  timerArgNodes: AnyNode[];
  /** Receivers whose `.constructor` property is called, tagged, or aliased (`(() => {}).constructor(...)`). */
  ctorReceiverNodes: AnyNode[];
  /** Receivers passed to `Object.getOwnPropertyDescriptors(...)`. */
  propDescriptorsNodes: AnyNode[];
  /** Non-`.length` references to implicit `arguments` (`IArguments`). */
  argumentsNodes: AnyNode[];
  /** Spread arguments in calls (`fn(...arr)`) checked for `TypeFlags.Any` capability laundering. */
  spreadCallArgs: { expr: AnyNode; callNode: AnyNode }[];
  /** Non-declaration `for (lhs of rhs)` statements checked for `TypeFlags.Any` capability laundering. */
  forOfAssignNodes: { lhs: AnyNode; rhs: AnyNode; isAwait: boolean }[];
  /** Property/element/collection write sites checked for non-benign `any`, reflective, and covariant slot mutations. */
  heapSlotWrites: {
    slotNode: AnyNode | null;
    containerExpr: AnyNode | null;
    valueExprs: AnyNode[];
    spreadValueSet?: Set<AnyNode>;
    fromIter: boolean;
    isAwait: boolean;
    isObjectAssign?: boolean;
    reflectiveKind?: 'define-prop' | 'define-props' | 'reflect-set' | 'set-proto';
    siteNode: AnyNode;
  }[];
  seenHeapWriteCalls: Set<AnyNode>;
  /** Uncalled reads/destructures of collection mutating methods (`.push.call`, `.push.bind`, `{ push } = xs`). */
  uncalledMutatorReads: {
    receiverExpr: AnyNode;
    keyText: string;
    propPath?: string[];
    siteNode: AnyNode;
  }[];
  /** Uncalled reads/destructures of `Function.prototype.{call,apply,bind}` (`fn.call`, `{ bind } = fn`). */
  uncalledFnProtoReads: {
    receiverExpr: AnyNode;
    keyText: string;
    propPath?: string[];
    siteNode: AnyNode;
  }[];
  /** Access/write sites on getter/setter accessors declaring an explicit `this:` parameter. */
  explicitThisAccessorSites: {
    receiverExpr: AnyNode;
    keyText?: string;
    propPath?: string[];
    siteNode: AnyNode;
  }[];
  /** Class and object-literal nodes checked for structural/protocol explicit-`this:` widening. */
  selfThisCheckNodes: AnyNode[];
  /** Sites supplying explicit generic `typeArguments` checked against declared parameter constraints. */
  explicitTypeArgSites: AnyNode[];
  /** `TypeParameter` declarations carrying both `constraint` and `default` checked for default widening. */
  defaultTypeParamNodes: AnyNode[];
  valueNodes: AnyNode[];
  valueUse: PreciseUse[];
  /** For each value node: it is the object of a member read (`C.x`) or the right side of `instanceof`. */
  valueQuiet: boolean[];
  /** `{ name }` object members: the value escapes into the object. */
  shorthandNodes: AnyNode[];
  specNodes: AnyNode[];
  /** Spec nodes of `export ... from` (the files this one re-exports). */
  reexportSpecs: AnyNode[];
  /** `require()` / `import()` specifiers whose module object is used whole. */
  escapeSpecs: AnyNode[];
  /** Identifiers that use a module object whole; with the spec of a `require` variable, if any. */
  escapeNodes: AnyNode[];
  escapeVia: (AnyNode | null)[];
  /** Values in a position with a contextual type (arguments, returns, annotated initializers, ...). */
  contextNodes: AnyNode[];
  /** For each context node: the call or `new` it is (or is nested in) an argument of, if any. */
  contextCall: (AnyNode | null)[];
  /** For each context node: it is (or is nested in) a JSX attribute value. */
  contextJsx: boolean[];
  /** For each context node: the outermost literal it is nested in (itself when it is not nested). */
  contextTop: AnyNode[];
  /** Receivers of computed-key accesses, with their keys and whether accessed via Reflect/Object helpers. */
  computedNodes: AnyNode[];
  computedKeys: AnyNode[];
  computedReflective: boolean[];
  /** `export { a as b }` and `export default x`: the node to resolve and the exported name. */
  aliasNodes: AnyNode[];
  aliasName: string[];
  /** Local re-export targets (`export { x }`, `export default x`) to complete barrel `reexports`. */
  exportTargetNodes: AnyNode[];
  /** Top-level declarations referenced by name or module from a script-bearing file. */
  scriptDeclNodes: AnyNode[];
  /** Destructured property names: `const { name } = value`. */
  nameUses: PreciseNameUse[];
  jsxCompNodes: AnyNode[];
  jsxSpreadNodes: { spreadNode: AnyNode; expr: AnyNode; jsxAttrs: AnyNode; jsxElem: AnyNode }[];
  evolvingDeclNodes: AnyNode[];
  evolvingWriteCands: EvolvingWriteCand[];
  evolvingReadNodes: AnyNode[];
  evolvingCapExceededNode: AnyNode | null;
  elemAccessUnionNodes: AnyNode[];
  inKeywordNodes: { keyText: string; rhsExpr: AnyNode; siteNode: AnyNode }[];
  baseNodes: AnyNode[];
  baseOwner: number[];
}

export interface RepoClassDescriptor {
  sfCanon: string;
  filePath: string;
  nodeIndex: number;
  name: string | undefined;
  hasExtends: boolean;
  extendsBaseNames: string[];
  hasNonIdentExtends: boolean;
  hasComputedMembers: boolean;
  hasSetAccessor: boolean;
  hasMutableFieldCandidate: boolean;
  hasCtorReturn: boolean;
  hasIndexOrGetAccessor: boolean;
  hasDirectRisk: boolean;
  hasInheritedRisk: boolean;
  memberNames: Set<string>;
}
export interface RepoRiskObjLitDescriptor {
  sfCanon: string;
  nodeIndex: number;
  hasComputedOrAccessor: boolean;
  hasDynamicOrSpread: boolean;
  memberNames: Set<string>;
}

export type TpSubstMap = ReadonlyMap<number, AnyNode>;
export type TpPairMap = ReadonlyMap<number, ReadonlySet<number>>;

export type StdlibSpecialKind =
  | 'reflect-get'
  | 'get-own-prop-desc'
  | 'get-own-prop-descs'
  | 'prop-desc-access'
  | 'object-enum'
  | 'object-assign'
  | 'define-prop'
  | 'define-props'
  | 'reflect-set'
  | 'set-proto'
  | 'reflect-apply'
  | 'reflect-construct'
  | 'reflective-escape'
  | 'json-parse'
  | 'eval'
  | 'function-ctor'
  | 'timer'
  | 'stdlib-global-obj'
  | 'stdlib-ns-reflect'
  | 'stdlib-ns-object'
  | 'stdlib-ns-proxy';

export interface SrcBridgeTypeArg {
  index: number;
  argType: AnyNode;
  sk: StdlibSpecialKind | null;
}

export interface SrcBridgeIndexEntry {
  valueType: AnyNode;
  sk: StdlibSpecialKind | null;
  keyKind: 'number' | 'symbol' | 'string';
  idxInfo?: AnyNode;
}

export interface SetWriteEntry {
  writeType: AnyNode;
  tpMap: TpSubstMap | null;
}

export interface SrcBridgeEntry {
  directRootProps: Map<string, { sk: StdlibSpecialKind; propType: AnyNode }>;
  nestedBridgeProps: Map<string, AnyNode>;
  setterWriteProps?: Map<string, SetWriteEntry[]>;
  bridgeTypeArgs: SrcBridgeTypeArg[];
  bridgeIndexTypes: SrcBridgeIndexEntry[];
  isArrayOrTuple: boolean;
  hasCallSigs: boolean;
  hasConstructSigs: boolean;
  predHazard: StdlibSpecialKind | null;
  hasRepoPred: boolean;
  hasNonAnyBridge: boolean;
  hasAnyBridge: boolean;
  hasMutSlotCap: boolean;
  hasCallableCap: boolean;
  hasLateComputedMembers?: boolean;
}

export interface ComputedKeyDomain {
  exactKeys: Set<string>;
  isDynamic: boolean;
  matchesNumIdx: boolean;
  matchesStrIdx: boolean;
  matchesSymIdx: boolean;
  dynMatchesNumProps: boolean;
  dynMatchesNonNumStrProps: boolean;
  dynMatchesSymProps: boolean;
}

export interface LateBoundComputedMember {
  decl: AnyNode;
  kind: number;
  domain: ComputedKeyDomain;
  isMethod: boolean;
  isReadonly: boolean;
  readType: AnyNode | undefined;
  writeTypes: AnyNode[];
  tpMap: TpSubstMap | null;
}

export interface ErasedFlowResult {
  hazard: StdlibSpecialKind | null;
  sawMutCov: boolean;
  sawWidthDrop?: boolean;
  sawReexposeCap?: boolean;
  evaluatedSig?: boolean;
}

export interface MemberFlowCtx {
  checker: AnyNode;
  depth: number;
  pairs: Set<string>;
  flags: { sawMutCov: boolean; sawWidthDrop: boolean; sawReexposeCap: boolean };
}

export type { Node, SourceFile };
