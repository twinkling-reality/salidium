/**
 * The precise index in flat form: one string table and `Int32Array` columns, with every lookup the
 * index answers (callers by declaration, declarations by name and by file, overrides, value uses,
 * renders, unresolved calls by name) precomputed as offset and list pairs.
 *
 * Why: the facts are parsed, checked and packed in a worker thread (`load-worker.ts`); the columns
 * move to the service thread without a copy (their buffers are transferred), so loading an index
 * costs the service thread only the string table, not a parse of the whole file (auditor-2, F2).
 * Objects are made only for what a query returns.
 */
import type {
  PreciseCall,
  PreciseDecl,
  PreciseDeclKind,
  PreciseFacts,
  PreciseHow,
  PreciseUse,
} from './extract.ts';

export const KINDS: PreciseDeclKind[] = [
  'function',
  'method',
  'constructor',
  'accessor',
  'class',
  'interface',
  'member',
  'variable',
  'property',
];
export const HOWS: PreciseHow[] = ['resolved', 'external', 'local', 'unresolved'];
export const USES: PreciseUse[] = ['jsx', 'argument', 'other'];

/** Everything but the columns: small, sent as is. */
export interface PackedMeta {
  schema: number;
  commit: string;
  analyzer: string;
  files: { path: string; sha256: string }[];
  stats: PreciseFacts['stats'];
  unresolvedImports: PreciseFacts['unresolvedImports'];
  /** Unresolved calls and uses through a default import: counted against every top-level declaration. */
  unresolvedAnyName: number;
}

/** Member names the language or the runtime calls with no call site (`await x`, `${x}`, `JSON.stringify`, iteration, events). */
export const PROTOCOL_NAMES = new Set([
  'then',
  'toString',
  'valueOf',
  'toJSON',
  'toLocaleString',
  'handleEvent',
  'next',
  'return',
  'throw',
]);

export interface PackedColumns {
  // Declarations.
  dPath: Int32Array;
  dName: Int32Array;
  dKind: Int32Array;
  dLine: Int32Array;
  dEnd: Int32Array;
  /** -1 for none. */
  dContainer: Int32Array;
  /** Bit 0: non-final overload signature. */
  dFlags: Int32Array;
  // Call sites.
  cPath: Int32Array;
  cLine: Int32Array;
  cName: Int32Array;
  cCaller: Int32Array;
  cHow: Int32Array;
  /** Bit 0: `super.m()` or `super()`. Bit 1: a member call. */
  cFlags: Int32Array;
  /** String id of the imported name, -1 for none. */
  cImported: Int32Array;
  cTargetStart: Int32Array;
  cTargets: Int32Array;
  // Value references.
  vPath: Int32Array;
  vLine: Int32Array;
  vTarget: Int32Array;
  vUse: Int32Array;
  // Derived lookups (offsets of length n + 1 and a list).
  callersStart: Int32Array;
  callersList: Int32Array;
  overridesStart: Int32Array;
  overridesList: Int32Array;
  /** The reverse of overrides: members that override or implement this one. */
  implStart: Int32Array;
  implList: Int32Array;
  /** Other names a declaration is exported under: sorted declaration ids, with the name's string id. */
  aliasDecl: Int32Array;
  aliasName: Int32Array;
  rendersStart: Int32Array;
  rendersList: Int32Array;
  nameStart: Int32Array;
  nameList: Int32Array;
  pathStart: Int32Array;
  pathList: Int32Array;
  /** Three counts per declaration: jsx, argument, other. */
  useCounts: Int32Array;
  /**
   * Unresolved calls and uses by name per string id (by imported name when the call went through a
   * rename), with destructured names and references the checker could not tie to a declaration.
   */
  unresolvedByName: Int32Array;
  // Sparse counts (`sparse` below): sorted keys and their counts; most keys have none.
  /** Member calls and member reads resolved outside the snapshot or to a local value, by name's string id. */
  memberOutsideKeys: Int32Array;
  memberOutsideCounts: Int32Array;
  /** Sites that use a module object whole, by string id of the module's file path. */
  escapeKeys: Int32Array;
  escapeCounts: Int32Array;
  /** Keyed by `2 * declaration id`: reachable through a computed key; `+ 1`: handed to code the build cannot see. */
  typeOpenKeys: Int32Array;
  typeOpenCounts: Int32Array;
  /** Declarations with a decorator (sorted; count 1). */
  decoratedKeys: Int32Array;
  decoratedCounts: Int32Array;
  /** 1 for a class or interface with a base outside the snapshot. */
  external: Int32Array;
}

export interface Packed {
  meta: PackedMeta;
  strings: string[];
  cols: PackedColumns;
}

/** The buffers to transfer with a packed index. */
export function transferList(p: Packed): ArrayBuffer[] {
  return Object.values(p.cols).map((a) => (a as Int32Array).buffer as ArrayBuffer);
}

/** Counts of each key, as sorted keys and their counts. */
function sparse(keys: ArrayLike<number>): { keys: Int32Array; counts: Int32Array } {
  const m = new Map<number, number>();
  for (let i = 0; i < keys.length; i++)
    m.set(keys[i] as number, (m.get(keys[i] as number) ?? 0) + 1);
  const sorted = [...m.keys()].sort((a, b) => a - b);
  return {
    keys: Int32Array.from(sorted),
    counts: Int32Array.from(sorted, (k) => m.get(k) as number),
  };
}

/** The first index in a sorted array holding a value at least `key`. */
export function lowerBound(sorted: Int32Array, key: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((sorted[mid] as number) < key) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A sparse count: 0 for a key that has none. */
export function countOf(keys: Int32Array, counts: Int32Array, key: number): number {
  const i = lowerBound(keys, key);
  return i < keys.length && keys[i] === key ? (counts[i] as number) : 0;
}

/** Offsets and a flat list from (key, value) pairs, keys in [0, n). Stable in input order. */
export function csr(
  n: number,
  keys: ArrayLike<number>,
  values: ArrayLike<number>,
): { start: Int32Array; list: Int32Array } {
  const start = new Int32Array(n + 1);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as number;
    if (k >= 0 && k < n) start[k + 1] = (start[k + 1] as number) + 1;
  }
  for (let i = 0; i < n; i++) start[i + 1] = (start[i + 1] as number) + (start[i] as number);
  const fill = start.slice(0, n);
  const list = new Int32Array(start[n] as number);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i] as number;
    if (k >= 0 && k < n) list[(fill[k] as number)++] = values[i] as number;
  }
  return { start, list };
}

export function packFacts(f: PreciseFacts): Packed {
  const strings: string[] = [];
  const ids = new Map<string, number>();
  const str = (s: string): number => {
    let id = ids.get(s);
    if (id === undefined) {
      id = strings.length;
      strings.push(s);
      ids.set(s, id);
    }
    return id;
  };
  const nd = f.decls.length;
  const nc = f.calls.length;
  const nv = f.valueRefs.length;
  const kindOf = new Map(KINDS.map((k, i) => [k, i]));
  const howOf = new Map(HOWS.map((k, i) => [k, i]));
  const useOf = new Map(USES.map((k, i) => [k, i]));

  const dPath = new Int32Array(nd);
  const dName = new Int32Array(nd);
  const dKind = new Int32Array(nd);
  const dLine = new Int32Array(nd);
  const dEnd = new Int32Array(nd);
  const dContainer = new Int32Array(nd);
  const dFlags = new Int32Array(nd);
  for (let i = 0; i < nd; i++) {
    const d = f.decls[i] as PreciseDecl;
    dPath[i] = str(d.path);
    dName[i] = str(d.name);
    dKind[i] = kindOf.get(d.kind) ?? 0;
    dLine[i] = d.line;
    dEnd[i] = d.endLine;
    dContainer[i] = d.container === null ? -1 : d.container;
    dFlags[i] = d.overload ? 1 : 0;
  }

  const cPath = new Int32Array(nc);
  const cLine = new Int32Array(nc);
  const cName = new Int32Array(nc);
  const cCaller = new Int32Array(nc);
  const cHow = new Int32Array(nc);
  const cFlags = new Int32Array(nc);
  const cImported = new Int32Array(nc);
  const cTargetStart = new Int32Array(nc + 1);
  let nt = 0;
  for (const c of f.calls) nt += c.targets.length;
  const cTargets = new Int32Array(nt);
  const callerKeys: number[] = [];
  const callerVals: number[] = [];
  let unresolvedAnyName = 0;
  const unresolvedNames: number[] = [];
  let t = 0;
  for (let i = 0; i < nc; i++) {
    const c = f.calls[i] as PreciseCall;
    cPath[i] = str(c.path);
    cLine[i] = c.line;
    cName[i] = str(c.name);
    cCaller[i] = c.caller === null ? -1 : c.caller;
    cHow[i] = howOf.get(c.how) ?? 3;
    cFlags[i] = (c.super ? 1 : 0) | (c.member ? 2 : 0);
    cImported[i] = c.imported ? str(c.imported) : -1;
    cTargetStart[i] = t;
    const seen = new Set<number>();
    for (const target of c.targets) {
      cTargets[t++] = target;
      if (c.how === 'resolved' && !seen.has(target)) {
        seen.add(target);
        callerKeys.push(target);
        callerVals.push(i);
      }
    }
    if (c.how === 'unresolved') {
      if (c.imported === 'default') unresolvedAnyName++;
      else unresolvedNames.push(str(c.imported ?? c.name));
    }
  }
  cTargetStart[nc] = t;

  const vPath = new Int32Array(nv);
  const vLine = new Int32Array(nv);
  const vTarget = new Int32Array(nv);
  const vUse = new Int32Array(nv);
  const useCounts = new Int32Array(nd * 3);
  const renderKeys: number[] = [];
  const renderVals: number[] = [];
  for (let i = 0; i < nv; i++) {
    const v = f.valueRefs[i] as PreciseFacts['valueRefs'][number];
    vPath[i] = str(v.path);
    vLine[i] = v.line;
    vTarget[i] = v.target;
    const u = useOf.get(v.use ?? 'other') ?? 2;
    vUse[i] = u;
    if (v.target >= 0 && v.target < nd)
      useCounts[v.target * 3 + u] = (useCounts[v.target * 3 + u] as number) + 1;
    if (u === 0) {
      renderKeys.push(v.target);
      renderVals.push(i);
    }
  }

  for (const u of f.nameUses ?? []) {
    if (u.name === 'default') unresolvedAnyName++;
    else unresolvedNames.push(str(u.name));
  }
  const memberOutside = (f.memberReads ?? []).map((m) => str(m.name));
  const aliasPairs = (f.aliasNames ?? [])
    .filter((a) => a.target >= 0 && a.target < nd)
    .map((a) => [a.target, str(a.name)] as [number, number]);
  aliasPairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const escapes = sparse((f.moduleEscapes ?? []).map((e) => str(e.file)));
  const typeOpens = sparse(
    (f.typeOpens ?? [])
      .filter((o) => o.target >= 0 && o.target < nd)
      .map((o) => o.target * 2 + (o.why === 'computed' ? 0 : 1)),
  );
  const decorated = sparse([...new Set((f.decorated ?? []).filter((d) => d >= 0 && d < nd))]);

  const links = f.links ?? [];
  const external = new Int32Array(nd);
  for (const b of f.externalBases ?? []) if (b >= 0 && b < nd) external[b] = 1;
  const ns = strings.length;
  const unresolvedByName = new Int32Array(ns);
  for (const s of unresolvedNames) unresolvedByName[s] = (unresolvedByName[s] as number) + 1;
  const outside = sparse(memberOutside);

  const callers = csr(nd, callerKeys, callerVals);
  const overrides = csr(
    nd,
    links.map((l) => l.impl),
    links.map((l) => l.member),
  );
  const impls = csr(
    nd,
    links.map((l) => l.member),
    links.map((l) => l.impl),
  );
  const renders = csr(nd, renderKeys, renderVals);
  const byName = csr(
    ns,
    dName,
    Int32Array.from({ length: nd }, (_, i) => i),
  );
  const byPath = csr(
    ns,
    dPath,
    Int32Array.from({ length: nd }, (_, i) => i),
  );

  return {
    meta: {
      schema: f.schema,
      commit: f.commit,
      analyzer: f.analyzer,
      files: f.files,
      stats: f.stats,
      unresolvedImports: f.unresolvedImports ?? [],
      unresolvedAnyName,
    },
    strings,
    cols: {
      dPath,
      dName,
      dKind,
      dLine,
      dEnd,
      dContainer,
      dFlags,
      cPath,
      cLine,
      cName,
      cCaller,
      cHow,
      cFlags,
      cImported,
      cTargetStart,
      cTargets,
      vPath,
      vLine,
      vTarget,
      vUse,
      callersStart: callers.start,
      callersList: callers.list,
      overridesStart: overrides.start,
      overridesList: overrides.list,
      implStart: impls.start,
      implList: impls.list,
      aliasDecl: Int32Array.from(aliasPairs, (a) => a[0]),
      aliasName: Int32Array.from(aliasPairs, (a) => a[1]),
      rendersStart: renders.start,
      rendersList: renders.list,
      nameStart: byName.start,
      nameList: byName.list,
      pathStart: byPath.start,
      pathList: byPath.list,
      useCounts,
      unresolvedByName,
      memberOutsideKeys: outside.keys,
      memberOutsideCounts: outside.counts,
      escapeKeys: escapes.keys,
      escapeCounts: escapes.counts,
      typeOpenKeys: typeOpens.keys,
      typeOpenCounts: typeOpens.counts,
      decoratedKeys: decorated.keys,
      decoratedCounts: decorated.counts,
      external,
    },
  };
}

/** Checks a facts object against a snapshot's manifest; the same rule the cache always used. */
export function validFacts(
  facts: unknown,
  commit: string,
  analyzer: string,
  schema: number,
  manifestSha: Map<string, string>,
): facts is PreciseFacts {
  if (!facts || typeof facts !== 'object') return false;
  const f = facts as PreciseFacts;
  if (f.schema !== schema || f.analyzer !== analyzer || f.commit !== commit) return false;
  if (
    !Array.isArray(f.files) ||
    !Array.isArray(f.decls) ||
    !Array.isArray(f.calls) ||
    !Array.isArray(f.valueRefs) ||
    !f.stats
  )
    return false;
  for (const file of f.files) if (!file || manifestSha.get(file.path) !== file.sha256) return false;
  const known = new Set(f.files.map((x) => x.path));
  const nd = f.decls.length;
  for (let i = 0; i < nd; i++) {
    const d = f.decls[i] as PreciseDecl;
    if (
      !d ||
      d.id !== i ||
      !known.has(d.path) ||
      typeof d.name !== 'string' ||
      !KINDS.includes(d.kind)
    )
      return false;
    if (
      d.container !== null &&
      !(Number.isInteger(d.container) && d.container >= 0 && d.container < nd)
    )
      return false;
    if (d.overload !== undefined && typeof d.overload !== 'boolean') return false;
  }
  for (const c of f.calls) {
    if (
      !c ||
      !known.has(c.path) ||
      typeof c.name !== 'string' ||
      !HOWS.includes(c.how) ||
      !Array.isArray(c.targets)
    )
      return false;
    for (const t of c.targets) if (!(Number.isInteger(t) && t >= 0 && t < nd)) return false;
  }
  for (const v of f.valueRefs)
    if (!v || !(Number.isInteger(v.target) && v.target >= 0 && v.target < nd)) return false;
  for (const l of f.links ?? [])
    if (!(l.member >= 0 && l.member < nd && l.impl >= 0 && l.impl < nd)) return false;
  const lists: unknown[] = [
    f.nameUses,
    f.memberReads,
    f.aliasNames,
    f.moduleEscapes,
    f.typeOpens,
    f.decorated,
  ];
  if (lists.some((l) => l !== undefined && !Array.isArray(l))) return false;
  for (const u of [...(f.nameUses ?? []), ...(f.memberReads ?? []), ...(f.aliasNames ?? [])])
    if (!u || typeof u.name !== 'string') return false;
  for (const e of f.moduleEscapes ?? []) if (!e || typeof e.file !== 'string') return false;
  for (const o of f.typeOpens ?? [])
    if (!o || !(Number.isInteger(o.target) && o.target >= 0 && o.target < nd)) return false;
  for (const a of f.aliasNames ?? [])
    if (!(Number.isInteger(a.target) && a.target >= 0 && a.target < nd)) return false;
  return true;
}

const SLPF_MAGIC = Buffer.from('SLPF', 'ascii');
const SLPF_VERSION = 1;
const PACKED_COL_ORDER: readonly (keyof PackedColumns)[] = [
  'dPath',
  'dName',
  'dKind',
  'dLine',
  'dEnd',
  'dContainer',
  'dFlags',
  'cPath',
  'cLine',
  'cName',
  'cCaller',
  'cHow',
  'cFlags',
  'cImported',
  'cTargetStart',
  'cTargets',
  'vPath',
  'vLine',
  'vTarget',
  'vUse',
  'callersStart',
  'callersList',
  'overridesStart',
  'overridesList',
  'implStart',
  'implList',
  'aliasDecl',
  'aliasName',
  'rendersStart',
  'rendersList',
  'nameStart',
  'nameList',
  'pathStart',
  'pathList',
  'useCounts',
  'unresolvedByName',
  'memberOutsideKeys',
  'memberOutsideCounts',
  'escapeKeys',
  'escapeCounts',
  'typeOpenKeys',
  'typeOpenCounts',
  'decoratedKeys',
  'decoratedCounts',
  'external',
];

/**
 * Encodes a `Packed` precise index into a compact binary `SLPF` v1 buffer for zero-JSON IPC
 * between the sandboxed `incremental-child` TS7 worker and the parent process.
 */
export function encodePackedBinary(packed: Packed): Buffer {
  const colLengths: number[] = new Array(PACKED_COL_ORDER.length);
  let totalColBytes = 0;
  for (let i = 0; i < PACKED_COL_ORDER.length; i++) {
    const arr = packed.cols[PACKED_COL_ORDER[i]!];
    colLengths[i] = arr.length;
    totalColBytes += arr.byteLength;
  }
  const headerJson = Buffer.from(
    JSON.stringify({ meta: packed.meta, strings: packed.strings, colLengths }),
    'utf8',
  );
  const out = Buffer.allocUnsafe(12 + headerJson.byteLength + totalColBytes);
  SLPF_MAGIC.copy(out, 0);
  out[4] = SLPF_VERSION;
  out[5] = 0;
  out[6] = 0;
  out[7] = 0;
  out.writeUInt32LE(headerJson.byteLength, 8);
  headerJson.copy(out, 12);
  let pos = 12 + headerJson.byteLength;
  for (let i = 0; i < PACKED_COL_ORDER.length; i++) {
    const arr = packed.cols[PACKED_COL_ORDER[i]!];
    if (arr.byteLength > 0) {
      Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).copy(out, pos);
      pos += arr.byteLength;
    }
  }
  return out;
}

/**
 * Decodes and validates a binary `SLPF` v1 buffer into a `Packed` precise index. Returns null on
 * any malformed header, length mismatch, or commit/analyzer mismatch.
 */
export function decodePackedBinary(
  buf: Buffer,
  expectedCommit?: string,
  expectedAnalyzer?: string,
  expectedSchema?: number,
): Packed | null {
  if (
    buf.byteLength < 12 ||
    buf[0] !== SLPF_MAGIC[0] ||
    buf[1] !== SLPF_MAGIC[1] ||
    buf[2] !== SLPF_MAGIC[2] ||
    buf[3] !== SLPF_MAGIC[3] ||
    buf[4] !== SLPF_VERSION
  ) {
    return null;
  }
  const jsonLen = buf.readUInt32LE(8);
  if (12 + jsonLen > buf.byteLength) return null;
  let parsed: { meta?: PackedMeta; strings?: string[]; colLengths?: number[] };
  try {
    parsed = JSON.parse(buf.subarray(12, 12 + jsonLen).toString('utf8')) as typeof parsed;
  } catch {
    return null;
  }
  if (
    !parsed ||
    !parsed.meta ||
    !Array.isArray(parsed.strings) ||
    !Array.isArray(parsed.colLengths) ||
    parsed.colLengths.length !== PACKED_COL_ORDER.length
  ) {
    return null;
  }
  if (expectedCommit !== undefined && parsed.meta.commit !== expectedCommit) return null;
  if (expectedAnalyzer !== undefined && parsed.meta.analyzer !== expectedAnalyzer) return null;
  if (expectedSchema !== undefined && parsed.meta.schema !== expectedSchema) return null;

  let pos = 12 + jsonLen;
  const cols = {} as Record<keyof PackedColumns, Int32Array>;
  for (let i = 0; i < PACKED_COL_ORDER.length; i++) {
    const len = parsed.colLengths[i]!;
    if (!Number.isInteger(len) || len < 0) return null;
    const byteLen = len * 4;
    if (pos + byteLen > buf.byteLength) return null;
    const arr = new Int32Array(len);
    if (byteLen > 0) {
      Buffer.from(arr.buffer).set(buf.subarray(pos, pos + byteLen));
      pos += byteLen;
    }
    cols[PACKED_COL_ORDER[i]!] = arr;
  }
  if (pos !== buf.byteLength) return null;
  return { meta: parsed.meta, strings: parsed.strings, cols: cols as PackedColumns };
}
