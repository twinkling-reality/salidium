/**
 * The precise index for one source at one commit, and how sure each callers list is.
 *
 * A callers list carries a tier. `complete` is claimed per declaration, only when every one of
 * these holds (semantics-research.md, section 4):
 * - the build finished with nothing left out (no file over the cap, no parse failure, no output cap
 *   reached, read budget not hit): reason `build-partial` otherwise;
 * - no call site anywhere in the source with the declaration's name is unresolved (an `any`
 *   receiver or a missing module could be it): `unresolved-same-name`, each such site counted open;
 * - the declaration is never used as a value (passed, stored, re-exported as a value), since a call
 *   through a stored value is invisible to static analysis: `used-as-value`, each use counted open;
 * - its class or interface does not extend or implement a type outside the snapshot, since a
 *   library or framework base (a component's `render`, a handler interface) is called from code
 *   that is not here: `external-base`;
 * - it is not an accessor, which is called by reading or writing a property, not by a call: `accessor`;
 * - no import that could name a file of this repository failed to resolve, when the declaration
 *   can be imported (it could arrive there under any name): `unresolved-import`;
 * - for a member (method, property, accessor, interface member): no call or read in the source
 *   resolves to a same-named member of another owner outside its own chain of overrides, since a
 *   structurally compatible value can stand in for that owner: `structural`; and its name is not one
 *   the language calls without a call site (`then`, `toString`, `toJSON`...): `runtime-protocol`;
 * - no site uses its module object whole (`Object.values(ns)`, a namespace passed or spread), for a
 *   top-level declaration: `module-object`;
 * - no key computed at run time can read it (`x[k]` on a value whose type holds it, or on `any` for
 *   a member): `computed-key`;
 * - no value holding it is handed to code the build cannot see (an argument of an unresolved call,
 *   a prop of an unresolved component), or to a type declared outside the snapshot with a callable
 *   member of its name (a `ReadableStream` source, by argument, annotation, return or `satisfies`):
 *   `passed-outside`; nor is a same-named member of another owner opened so (a value passed on
 *   under a local interface): `structural`;
 * - neither it nor its class has a decorator (the decorator receives it as a value): `decorated`.
 * Uses by name the checker could not tie to a declaration (a destructured property, a literal key,
 * a target in a file the build does not analyse, an unresolved reference) count with
 * `unresolved-same-name`, under the declaration's own name and every name it is exported under.
 * A constructor's callers are the `new` and `super()` sites that run it, its class's own included.
 * Calls resolved to a base or interface member the declaration overrides or implements are listed
 * as callers with `via` (dynamic dispatch can reach it through them).
 *
 * `PreciseIndexes` holds one index per source and commit, off by default, built in the background
 * one at a time; `get` never waits.
 */
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { NotRead } from '../review/notRead.ts';
import { loadOrBuildPrecise } from './cache.ts';
import { languageOf, type SourceGaps, type UnreadSource, unreadEdits } from './coverage.ts';
import type {
  PreciseCall,
  PreciseDecl,
  PreciseDeclKind,
  PreciseFacts,
  PreciseHow,
} from './extract.ts';
import {
  countOf,
  csr,
  HOWS,
  KINDS,
  lowerBound,
  type Packed,
  type PackedColumns,
  type PackedMeta,
  PROTOCOL_NAMES,
  packFacts,
  USES,
} from './pack.ts';
import type { PreciseLimits } from './run.ts';
import { mergePreciseFacts, unpackPackedToFacts } from './scip.ts';

export type TierReason =
  | 'build-partial'
  | 'unresolved-same-name'
  | 'used-as-value'
  | 'external-base'
  | 'accessor'
  | 'unresolved-import'
  | 'structural'
  | 'runtime-protocol'
  | 'module-object'
  | 'computed-key'
  | 'passed-outside'
  | 'decorated'
  /** A file that is read but not compiled, such as a template, holds its name where code can stand. */
  | 'named-outside'
  /** A type, a class or a value: it is used in ways that are no calls, and only calls are followed. */
  | 'not-only-called'
  /** The walk stopped at a limit. */
  | 'cut';

const MEMBER_KINDS = new Set<string>(['method', 'member', 'property', 'accessor']);

export type CallerSite = PreciseCall & { via?: number };

export interface CallersTier {
  backend: 'compiler';
  complete: boolean;
  /** Resolved call sites of the declaration. */
  found: number;
  /** Sites that could also reach it and are not in `found`; 0 when complete. */
  open: number;
  reasons: TierReason[];
  /** Value uses by kind (they are part of `open`): rendered as JSX, passed as an argument, other. */
  uses: { jsx: number; argument: number; other: number };
}

export interface PreciseReferenceSite {
  path: string;
  line: number;
  kind: 'call' | 'jsx' | 'argument' | 'other';
  via?: number;
}

export interface PreciseIndexOptions {
  /** Set when built from a live working-tree overlay on top of committed HEAD. */
  workingTreeRevision?: number;
  /** What the build could not look at (coverage.ts). Never stored: it is about the snapshot in hand. */
  gaps?: SourceGaps;
}

export class PreciseIndex {
  readonly commit: string;
  readonly buildComplete: boolean;
  /** True when this index reflects uncommitted working-tree overlays rather than committed HEAD. */
  readonly isWorkingTree: boolean;
  /** Working-tree overlay revision when `isWorkingTree` is true, else null. */
  readonly workingTreeRevision: number | null;
  /** Schema, analyzer, files, stats and unresolved imports of the build. */
  readonly meta: PackedMeta;
  /** Files that may hold a call and were not looked at. */
  readonly unread: readonly UnreadSource[];
  private readonly gaps: SourceGaps | null;
  private paths: Set<string> | null = null;
  private readonly strings: string[];
  private readonly c: PackedColumns;
  private readonly made: (PreciseDecl | undefined)[] = [];
  private readonly nameIds = new Map<string, number>();
  private all: PreciseDecl[] | null = null;
  private calleesCsr: { start: Int32Array; list: Int32Array } | null = null;
  private callsByPathCsr: { start: Int32Array; list: Int32Array } | null = null;
  private valueRefsCsr: { start: Int32Array; list: Int32Array } | null = null;

  constructor(packed: Packed, options: PreciseIndexOptions = {}) {
    this.meta = packed.meta;
    this.strings = packed.strings;
    this.c = packed.cols;
    this.commit = packed.meta.commit;
    this.isWorkingTree = options.workingTreeRevision !== undefined;
    this.workingTreeRevision = options.workingTreeRevision ?? null;
    this.gaps = options.gaps ?? null;
    const languages = new Set(packed.meta.files.map((f) => languageOf(f.path)));
    this.unread = (this.gaps?.unread ?? []).filter(
      (u) => u.language === null || languages.has(u.language),
    );
    const s = packed.meta.stats;
    this.buildComplete =
      this.unread.length === 0 &&
      !s.partial &&
      s.leftOut === 0 &&
      s.parseFailures === 0 &&
      !s.vfs.overBudget &&
      !((s.scriptFiles ?? 0) > 0);
  }

  static fromFacts(facts: PreciseFacts, options: PreciseIndexOptions = {}): PreciseIndex {
    return new PreciseIndex(packFacts(facts), options);
  }

  static fromPacked(packed: Packed, options: PreciseIndexOptions = {}): PreciseIndex {
    return new PreciseIndex(packed, options);
  }

  /** Merges a primary compiler index (e.g. TS7) with a secondary index (e.g. SCIP) while preserving soundness honesty. */
  static merge(
    primary: PreciseIndex,
    secondary: PreciseIndex,
    snapshot?: OpenSnapshot,
    options: PreciseIndexOptions = {},
  ): PreciseIndex {
    const merged = mergePreciseFacts(
      unpackPackedToFacts(primary.exportPacked()),
      unpackPackedToFacts(secondary.exportPacked()),
      snapshot,
    );
    // Both sides describe one snapshot: what either of them did not read stays not read.
    const gaps = primary.gaps ?? secondary.gaps;
    return new PreciseIndex(packFacts(merged), { ...(gaps ? { gaps } : {}), ...options });
  }

  /** The same index, which also knows of edits that git shows and nobody read. */
  withEditsNotRead(edits: readonly NotRead[]): PreciseIndex {
    const more = unreadEdits(edits);
    if (more.length === 0) return this;
    return new PreciseIndex(this.exportPacked(), {
      ...(this.workingTreeRevision !== null
        ? { workingTreeRevision: this.workingTreeRevision }
        : {}),
      gaps: { named: new Map(), ...this.gaps, unread: [...(this.gaps?.unread ?? []), ...more] },
    });
  }

  /** Whether the build looked at this file. */
  covers(path: string): boolean {
    if (!this.paths) this.paths = new Set(this.meta.files.map((f) => f.path));
    return this.paths.has(path);
  }

  /** Returns the underlying packed representation (read-only view). */
  exportPacked(): Packed {
    return {
      meta: this.meta,
      strings: this.strings,
      cols: this.c,
    };
  }

  /** The build's metadata under its older name (`facts`), for callers written before unit 5. */
  get facts(): PackedMeta {
    return this.meta;
  }

  get size(): number {
    return this.c.dName.length;
  }

  /** Bytes this index holds: the columns, the string table, and the small metadata (for budgets). */
  get approxBytes(): number {
    let n = 0;
    for (const col of Object.values(this.c)) n += (col as Int32Array).byteLength;
    for (const s of this.strings) n += 16 + 2 * s.length;
    n += 200 * (this.meta.files.length + this.meta.unresolvedImports.length);
    return n;
  }

  /** The declaration with this id, made on first use. */
  decl(id: number): PreciseDecl | undefined {
    if (!(id >= 0 && id < this.c.dName.length)) return undefined;
    let d = this.made[id];
    if (!d) {
      const container = this.c.dContainer[id] as number;
      d = {
        id,
        path: this.strings[this.c.dPath[id] as number] as string,
        name: this.strings[this.c.dName[id] as number] as string,
        kind: KINDS[this.c.dKind[id] as number] as PreciseDeclKind,
        line: this.c.dLine[id] as number,
        endLine: this.c.dEnd[id] as number,
        container: container < 0 ? null : container,
        ...(((this.c.dFlags[id] ?? 0) & 1) !== 0 ? { overload: true as const } : {}),
      };
      this.made[id] = d;
    }
    return d;
  }

  /** Every declaration (made on first use; prefer `decl`). */
  get decls(): PreciseDecl[] {
    if (!this.all)
      this.all = Array.from({ length: this.size }, (_, i) => this.decl(i) as PreciseDecl);
    return this.all;
  }

  private stringId(s: string): number {
    if (this.nameIds.size === 0)
      for (let i = 0; i < this.strings.length; i++) this.nameIds.set(this.strings[i] as string, i);
    return this.nameIds.get(s) ?? -1;
  }

  private slice(start: Int32Array, list: Int32Array, key: number): Int32Array {
    if (!(key >= 0 && key < start.length - 1)) return new Int32Array(0);
    return list.subarray(start[key] as number, start[key + 1] as number);
  }

  private call(i: number): PreciseCall {
    const c = this.c;
    const targets = Array.from(
      c.cTargets.subarray(c.cTargetStart[i] as number, c.cTargetStart[i + 1] as number),
    );
    const caller = c.cCaller[i] as number;
    const imported = c.cImported[i] as number;
    return {
      path: this.strings[c.cPath[i] as number] as string,
      line: c.cLine[i] as number,
      name: this.strings[c.cName[i] as number] as string,
      caller: caller < 0 ? null : caller,
      targets,
      how: HOWS[c.cHow[i] as number] as PreciseHow,
      ...((c.cFlags[i] as number) & 1 ? { super: true as const } : {}),
      ...(imported >= 0 ? { imported: this.strings[imported] as string } : {}),
    };
  }

  defs(name: string): PreciseDecl[] {
    return Array.from(
      this.slice(this.c.nameStart, this.c.nameList, this.stringId(name)),
      (id) => this.decl(id) as PreciseDecl,
    );
  }

  /** Declarations in `path`, in source order, without materializing every file's declarations. */
  declsInFile(path: string): PreciseDecl[] {
    return Array.from(
      this.slice(this.c.pathStart, this.c.pathList, this.stringId(path)),
      (id) => this.decl(id) as PreciseDecl,
    );
  }

  /** The innermost declaration whose span holds the line. */
  declAt(path: string, line: number): PreciseDecl | null {
    let best: PreciseDecl | null = null;
    for (const id of this.slice(this.c.pathStart, this.c.pathList, this.stringId(path))) {
      const d = this.decl(id) as PreciseDecl;
      if (
        d.line <= line &&
        line <= d.endLine &&
        (!best || d.endLine - d.line <= best.endLine - best.line)
      )
        best = d;
    }
    return best;
  }

  /**
   * The declaration that a person would name for code in `declId`: a constant or a function inside a
   * function belongs to that function. A member stays what it is.
   */
  outer(declId: number): PreciseDecl | undefined {
    let out = this.decl(declId);
    let current = out;
    while (current && current.container !== null) {
      const around = this.decl(current.container);
      if (!around) break;
      if (!MEMBER_KINDS.has(current.kind) && current.kind !== 'constructor') out = around;
      current = around;
    }
    return out;
  }

  /** The calls that stand anywhere in `declId`, also in the constants and functions inside it. */
  callsWithin(declId: number): PreciseCall[] {
    const d = this.decl(declId);
    if (!d) return [];
    return this.callsInRange(d.path, d.line, d.endLine).filter((call) => {
      for (let at = call.caller; at !== null; at = this.decl(at)?.container ?? null)
        if (at === declId) return true;
      return false;
    });
  }

  /** Files that are read but not compiled and hold a name of this declaration where code can stand. */
  namedOutside(declId: number): string[] {
    const d = this.decl(declId);
    if (!d || !this.gaps || this.gaps.named.size === 0 || languageOf(d.path) !== 'js') return [];
    const names = new Set(d.kind === 'constructor' ? [] : [d.name]);
    for (
      let i = lowerBound(this.c.aliasDecl, declId);
      i < this.c.aliasDecl.length && this.c.aliasDecl[i] === declId;
      i++
    )
      names.add(this.strings[this.c.aliasName[i] as number] as string);
    if (names.delete('default')) {
      // Whoever loads it gives it a name of its own. The module is named after its file or folder.
      const [folder, file] = d.path.split('/').slice(-2);
      const stem = (file ?? folder ?? '').replace(/\.[^.]+$/, '');
      names.add(stem === 'index' && file !== undefined ? (folder as string) : stem);
    }
    const paths = new Set<string>();
    for (const name of names) for (const path of this.gaps.named.get(name) ?? []) paths.add(path);
    return [...paths].sort();
  }

  /** Members this declaration overrides or implements, transitively (at most 64). */
  ancestors(declId: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>([declId]);
    const queue = Array.from(this.slice(this.c.overridesStart, this.c.overridesList, declId));
    while (queue.length > 0 && out.length < 64) {
      const m = queue.shift() as number;
      if (seen.has(m)) continue;
      seen.add(m);
      out.push(m);
      queue.push(...this.slice(this.c.overridesStart, this.c.overridesList, m));
    }
    return out;
  }

  /** Members that override or implement this one, transitively (at most 64). */
  descendants(declId: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>([declId]);
    const queue = Array.from(this.slice(this.c.implStart, this.c.implList, declId));
    while (queue.length > 0 && out.length < 64) {
      const m = queue.shift() as number;
      if (seen.has(m)) continue;
      seen.add(m);
      out.push(m);
      queue.push(...this.slice(this.c.implStart, this.c.implList, m));
    }
    return out;
  }

  /** Concrete/override declarations implementing or overriding `declId`, sorted by file and line. */
  implementations(declId: number): PreciseDecl[] {
    const out: PreciseDecl[] = [];
    for (const id of this.descendants(declId)) {
      const d = this.decl(id);
      if (d) out.push(d);
    }
    return out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  }

  /** Outgoing calls made directly inside `declId`, sorted by file and line. */
  callees(declId: number): PreciseCall[] {
    if (!this.calleesCsr) {
      const nc = this.c.cCaller.length;
      const vals = new Int32Array(nc);
      for (let i = 0; i < nc; i++) vals[i] = i;
      this.calleesCsr = csr(this.size, this.c.cCaller, vals);
    }
    const ids = this.slice(this.calleesCsr.start, this.calleesCsr.list, declId);
    const out = Array.from(ids, (i) => this.call(i));
    return out.sort(
      (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name),
    );
  }

  /** Compiler-resolved calls occurring within `[startLine, endLine]` of `path` (including inline callbacks and top-level handlers). */
  callsInRange(path: string, startLine: number, endLine: number): PreciseCall[] {
    if (endLine < startLine) return [];
    const pid = this.stringId(path);
    if (pid < 0) return [];
    if (!this.callsByPathCsr) {
      const nc = this.c.cPath.length;
      const vals = new Int32Array(nc);
      for (let i = 0; i < nc; i++) vals[i] = i;
      this.callsByPathCsr = csr(this.strings.length, this.c.cPath, vals);
    }
    const ids = this.slice(this.callsByPathCsr.start, this.callsByPathCsr.list, pid);
    const out: PreciseCall[] = [];
    for (let k = 0; k < ids.length; k++) {
      const ci = ids[k] as number;
      const ln = this.c.cLine[ci] as number;
      if (ln >= startLine && ln <= endLine) out.push(this.call(ci));
    }
    return out.sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
  }

  /** Compiler-resolved references to `declId` (calls plus JSX/argument/other value references). */
  references(declId: number): PreciseReferenceSite[] {
    const out: PreciseReferenceSite[] = [];
    const seen = new Set<string>();
    const push = (site: PreciseReferenceSite): void => {
      const key = `${site.path}\u0000${site.line}\u0000${site.kind}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(site);
    };
    const { sites } = this.callers(declId);
    for (const s of sites) {
      push({
        path: s.path,
        line: s.line,
        kind: 'call',
        ...(s.via !== undefined ? { via: s.via } : {}),
      });
    }
    if (!this.valueRefsCsr) {
      const nv = this.c.vTarget.length;
      const vals = new Int32Array(nv);
      for (let i = 0; i < nv; i++) vals[i] = i;
      this.valueRefsCsr = csr(this.size, this.c.vTarget, vals);
    }
    for (const vi of this.slice(this.valueRefsCsr.start, this.valueRefsCsr.list, declId)) {
      const path = this.strings[this.c.vPath[vi] as number] as string;
      const line = this.c.vLine[vi] as number;
      const kind = USES[this.c.vUse[vi] as number] ?? 'other';
      push({ path, line, kind });
    }
    return out.sort(
      (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.kind.localeCompare(b.kind),
    );
  }

  /**
   * Sites that reach a same-named member of another owner outside this member's chain of
   * overrides: each could run this member on a structurally compatible value.
   */
  private structural(declId: number): number {
    const c = this.c;
    const nameId = c.dName[declId] as number;
    const chain = new Set<number>([declId, ...this.ancestors(declId), ...this.descendants(declId)]);
    let n = countOf(c.memberOutsideKeys, c.memberOutsideCounts, nameId);
    const counted = new Set<number>();
    for (const m of this.slice(c.nameStart, c.nameList, nameId)) {
      if (chain.has(m) || !MEMBER_KINDS.has(KINDS[c.dKind[m] as number] as string)) continue;
      n +=
        (c.useCounts[m * 3] as number) +
        (c.useCounts[m * 3 + 1] as number) +
        (c.useCounts[m * 3 + 2] as number);
      // A same-named member opened for a computed key or for code outside: the value that reaches
      // it may be one of this member's owner (F8, a value passed on under a local interface).
      n +=
        countOf(c.typeOpenKeys, c.typeOpenCounts, m * 2) +
        countOf(c.typeOpenKeys, c.typeOpenCounts, m * 2 + 1);
      for (const i of this.slice(c.callersStart, c.callersList, m)) {
        if (counted.has(i)) continue;
        counted.add(i);
        const targets = c.cTargets.subarray(
          c.cTargetStart[i] as number,
          c.cTargetStart[i + 1] as number,
        );
        if (!targets.some((t) => chain.has(t))) n++;
      }
    }
    return n;
  }

  /** A top-level declaration, or the constructor of a top-level class: what a module object holds. */
  private topLevel(d: PreciseDecl): boolean {
    if (d.container === null) return true;
    const owner = this.decl(d.container);
    return d.kind === 'constructor' && !!owner && owner.container === null;
  }

  callers(declId: number): { sites: CallerSite[]; tier: CallersTier } {
    const decl = this.decl(declId);
    const directIds = this.slice(this.c.callersStart, this.c.callersList, declId);
    const seen = new Set<number>(directIds);
    const direct: CallerSite[] = Array.from(directIds, (i) => this.call(i));
    const through: CallerSite[] = [];
    for (const a of this.ancestors(declId)) {
      for (const i of this.slice(this.c.callersStart, this.c.callersList, a)) {
        // `super.m()` runs exactly the base member: it never reaches an override.
        if (seen.has(i) || ((this.c.cFlags[i] as number) & 1) === 1) continue;
        seen.add(i);
        through.push({ ...this.call(i), via: a });
      }
    }
    const sites = [...direct, ...through].sort(
      (a, b) => a.path.localeCompare(b.path) || a.line - b.line,
    );
    const reasons: TierReason[] = [];
    let open = 0;
    if (!this.buildComplete) reasons.push('build-partial');
    const nameId = decl ? (this.c.dName[declId] as number) : -1;
    // An unresolved call or use through a default import can only be a top-level declaration.
    let unresolved = decl
      ? (this.c.unresolvedByName[nameId] ?? 0) +
        (this.topLevel(decl) ? this.meta.unresolvedAnyName : 0)
      : 0;
    if (decl) {
      for (
        let i = lowerBound(this.c.aliasDecl, declId);
        i < this.c.aliasDecl.length && this.c.aliasDecl[i] === declId;
        i++
      ) {
        const alias = this.c.aliasName[i] as number;
        if (alias !== nameId && alias !== this.c.aliasName[i - 1])
          unresolved += this.c.unresolvedByName[alias] ?? 0;
      }
    }
    if (unresolved > 0) {
      reasons.push('unresolved-same-name');
      open += unresolved;
    }
    const u = decl
      ? {
          jsx: this.c.useCounts[declId * 3] as number,
          argument: this.c.useCounts[declId * 3 + 1] as number,
          other: this.c.useCounts[declId * 3 + 2] as number,
        }
      : { jsx: 0, argument: 0, other: 0 };
    const uses = u.jsx + u.argument + u.other;
    if (uses > 0) {
      reasons.push('used-as-value');
      open += uses;
    }
    if (
      !decl ||
      (decl.container !== null &&
        this.c.external[decl.container] === 1 &&
        decl.kind !== 'constructor')
    )
      reasons.push('external-base');
    if (decl?.kind === 'accessor') reasons.push('accessor');
    // An import the build could not follow may bring in any importable declaration under any name.
    const unresolvedImports = this.meta.unresolvedImports.length;
    if (decl && unresolvedImports > 0 && this.importable(decl)) {
      reasons.push('unresolved-import');
      open += unresolvedImports;
    }
    if (decl) {
      const c = this.c;
      const member = MEMBER_KINDS.has(decl.kind);
      if (member) {
        const structural = this.structural(declId);
        if (structural > 0) {
          reasons.push('structural');
          open += structural;
        }
        if (PROTOCOL_NAMES.has(decl.name)) reasons.push('runtime-protocol');
      }
      const escapes = this.topLevel(decl)
        ? countOf(c.escapeKeys, c.escapeCounts, c.dPath[declId] as number)
        : 0;
      if (escapes > 0) {
        reasons.push('module-object');
        open += escapes;
      }
      const computed =
        countOf(c.typeOpenKeys, c.typeOpenCounts, declId * 2) +
        (member ? (this.meta.stats.computedAny ?? 0) : 0);
      if (computed > 0) {
        reasons.push('computed-key');
        open += computed;
      }
      const outside = countOf(c.typeOpenKeys, c.typeOpenCounts, declId * 2 + 1);
      if (outside > 0) {
        reasons.push('passed-outside');
        open += outside;
      }
      const owner = decl.container === null ? undefined : this.decl(decl.container);
      if (
        countOf(c.decoratedKeys, c.decoratedCounts, declId) > 0 ||
        (owner?.kind === 'class' && countOf(c.decoratedKeys, c.decoratedCounts, owner.id) > 0)
      )
        reasons.push('decorated');
      const uncompiled = this.namedOutside(declId).length;
      if (uncompiled > 0) {
        reasons.push('named-outside');
        open += uncompiled;
      }
    }
    return {
      sites,
      tier: {
        backend: 'compiler',
        complete: reasons.length === 0,
        found: sites.length,
        open,
        reasons,
        uses: u,
      },
    };
  }

  /**
   * Whether another file could reach it: a top-level declaration, or a member, which travels with any
   * value that holds it (`createStore().save()`).
   */
  private importable(d: PreciseDecl): boolean {
    return MEMBER_KINDS.has(d.kind) || this.topLevel(d);
  }

  /** Where a component is rendered as a JSX element (`<Name />`), sorted. */
  renders(declId: number): { path: string; line: number }[] {
    return Array.from(this.slice(this.c.rendersStart, this.c.rendersList, declId), (i) => ({
      path: this.strings[this.c.vPath[i] as number] as string,
      line: this.c.vLine[i] as number,
    })).sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  }
}

export interface PreciseSettings {
  preciseIndex: boolean;
  limits?: Partial<PreciseLimits>;
}

export const DEFAULT_PRECISE_SETTINGS: PreciseSettings = { preciseIndex: false };

export type PreciseStatus = 'off' | 'absent' | 'queued' | 'building' | 'ready' | 'failed';

interface Entry {
  commit: string;
  status: PreciseStatus;
  index: PreciseIndex | null;
}

/** One precise index per source, for its newest warmed commit, built in the background. */
export class PreciseIndexes {
  private readonly settings: PreciseSettings;
  private readonly entries = new Map<string, Entry>();
  private readonly queue: { sourceId: string; snapshot: OpenSnapshot }[] = [];
  private running: Promise<void> | null = null;

  constructor(settings: Partial<PreciseSettings> = {}) {
    this.settings = { ...DEFAULT_PRECISE_SETTINGS, ...settings };
  }

  /** Asks for the index of this source at this snapshot's commit; returns at once. */
  warm(sourceId: string, snapshot: OpenSnapshot): void {
    if (!this.settings.preciseIndex) return;
    const current = this.entries.get(sourceId);
    if (current && current.commit === snapshot.commit && current.status !== 'failed') return;
    this.entries.set(sourceId, { commit: snapshot.commit, status: 'queued', index: null });
    this.queue.push({ sourceId, snapshot });
    if (!this.running) this.running = this.drain();
  }

  private async drain(): Promise<void> {
    while (this.queue.length > 0) {
      const job = this.queue.shift() as { sourceId: string; snapshot: OpenSnapshot };
      const entry = this.entries.get(job.sourceId);
      // A newer commit was asked for meanwhile: this job is stale.
      if (!entry || entry.commit !== job.snapshot.commit || entry.status !== 'queued') continue;
      entry.status = 'building';
      let built: Awaited<ReturnType<typeof loadOrBuildPrecise>>;
      try {
        built = await loadOrBuildPrecise(job.snapshot, this.settings.limits);
      } catch {
        built = { index: null, failure: 'failed', reused: false, ms: 0 };
      }
      const now = this.entries.get(job.sourceId);
      if (now !== entry) continue;
      entry.index = built.index;
      entry.status = built.index ? 'ready' : 'failed';
    }
    this.running = null;
  }

  /** The index when it is built for exactly this commit, else null. Never waits. */
  get(sourceId: string, commit: string): PreciseIndex | null {
    const e = this.entries.get(sourceId);
    return e && e.commit === commit && e.status === 'ready' ? e.index : null;
  }

  status(sourceId: string, commit: string): PreciseStatus {
    if (!this.settings.preciseIndex) return 'off';
    const e = this.entries.get(sourceId);
    return e && e.commit === commit ? e.status : 'absent';
  }

  drop(sourceId: string): void {
    this.entries.delete(sourceId);
  }

  /** Resolves when nothing is queued or building (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }
}
