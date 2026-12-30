/**
 * Link resolution for a workspace: joins the endpoints of different sources by key and gives each
 * link one evidence class (`types.ts`). Links inside one source are the symbol index's business and
 * are never produced here. The rules, by kind:
 *
 * - package: declarers are the other sources whose manifest declares the imported name (Go: every
 *   module path that prefixes the import; the importer's own module among them means no link, and
 *   modules of several other sources are a candidate unless the importer's go.mod requires exactly
 *   one of them; when it requires modules that prefix the import, only those can serve it, so a
 *   declared longer path it does not require gives no link). `resolved` needs a local specifier in the importer's own manifest: `workspace:`
 *   only between sources of one workspace (the caller's `workspaces`, or the same commit: two slices
 *   of one snapshot), else `matched` (`workspace-unverified`); or a `file:`, `link:`, `portal:`, Cargo `path` or Go `replace` path that leaves the
 *   importer and lands on that declarer's folder (only when the caller passes the sources' folder
 *   layout; without it such a path is `matched`). A version range, `*` or an empty range asks the
 *   registry, and the registry's copy is what runs: `matched` (`registry-range`), never `resolved`,
 *   whatever version the declarer writes. A local path that stays inside the importer is its own
 *   copy: no link. Several declarers, a range that excludes the version, or a subpath the
 *   declarer's `exports` does not list: `candidate`.
 * - A call, command or event label that the client's own source serves, handles or declares, and a
 *   variable it sets in its own manifests, gets no link to another source (as gRPC): the own copy is
 *   what runs. A walk of the own routes that runs out counts as served and makes the result `partial`.
 * - http: each source's routes are a trie; per source the most concrete fitting routes are kept
 *   (OpenAPI's rule, inside one source only). One source with one place: `matched`, unless the path
 *   is generic (`/health`) or template-only. Several sources, or several places in one: `candidate`.
 *   A walk that runs out of its per-source budget makes the link `candidate` (`truncated`) and the
 *   result `partial`: a cap never decides which target wins.
 * - bridge: per source, a registered command beats an unregistered one of the same source only.
 *   One source registering it: `matched`. Several sources, or only unregistered ones: `candidate`.
 * - interface (gRPC): the sources serving the service (one: `matched`, several: `candidate`); a
 *   `.proto` declaration only when no source serves it (`candidate`).
 * - names from deployments: a variable set for a workload named like the reader `matched`
 *   (`deployed-as`); an address to the one source of that name serving one place `matched`
 *   (`service-address`) only when the source holding the address, or the one named, declares the
 *   Service; any other shape `candidate`.
 * - name and interface peers: the same key in exactly two sources is `matched` unless the name is
 *   common (`PORT`, port 3000); in three or more, `candidate`.
 *
 * So no string can take a link from one source to another: a second fitting source always stands
 * beside the first and makes the link a `candidate`. Every pass is linear in the endpoints (per
 * key, per source groups), with a deadline and a link cap that set `partial`.
 */
import { admits } from './manifests.ts';
import {
  type At,
  type Endpoint,
  type Evidence,
  type Link,
  MAX_TARGETS,
  type PackageDecl,
  type SourceLinks,
} from './types.ts';

const GENERIC_PATHS = new Set([
  '/',
  '/health',
  '/healthz',
  '/livez',
  '/readyz',
  '/ready',
  '/status',
  '/metrics',
  '/version',
  '/ping',
  '/login',
  '/logout',
  '/api',
  '/index.html',
  '/favicon.ico',
]);
const COMMON_ENV = new Set(
  'PATH HOME USER SHELL LANG TERM TMPDIR TEMP TMP PWD CI DEBUG NODE_ENV ENV PORT HOST HOSTNAME LOG_LEVEL VERBOSE TZ EDITOR XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME APPDATA LOCALAPPDATA USERPROFILE GITHUB_ACTIONS NO_COLOR FORCE_COLOR'.split(
    ' ',
  ),
);
/** gRPC services every server may register beside its own: never where an address leads. */
const INFRA_SERVICES = new Set(['grpc:Health', 'grpc:ServerReflection']);
const COMMON_PORTS = new Set([
  3000, 3001, 4000, 4200, 5000, 5173, 5432, 6379, 8000, 8080, 8081, 8443, 8888, 9000, 9090, 27017,
]);
/** Trie nodes one client call may visit in one source's routes before the link is marked truncated. */
export const ROUTE_WALK_BUDGET = 256;

export interface ResolveOptions {
  /** Whole resolution; links after it are not produced and `partial` is set. */
  deadlineMs?: number;
  maxLinks?: number;
  /**
   * The folder of each source relative to a common root (`a/app`, `a/core`), when the caller knows
   * it. Only then can a `file:` path that leaves the importer be `resolved` to the source it names.
   */
  layout?: ReadonlyMap<string, string>;
  /**
   * Each source's name as the owner registered it (default: its id). A deployment's workload or
   * service of the same name is matched to it by that string, never more.
   */
  names?: ReadonlyMap<string, string>;
  /**
   * Which checkout each source is a part of (sources sliced from one repository share one), from the
   * caller. A `workspace:` dependency is `resolved` only between sources of one workspace: the
   * package manager takes the package from the importer's own workspace, never from another
   * repository; anything else is `matched` (`workspace-unverified`).
   */
  workspaces?: ReadonlyMap<string, string>;
}

interface Src {
  s: SourceLinks;
  at: (path: string, line: number) => At;
}
interface Place {
  src: Src;
  path: string;
  line: number;
  text: string;
}

function pkgKey(d: PackageDecl): string[] {
  if (d.manager === 'npm') return [`npm:${d.name}`];
  if (d.manager === 'go') return [`go:${d.name}`];
  if (d.manager === 'cargo') return d.importNames.map((n) => `cargo:${n}`);
  return d.importNames.map((n) => `py:${n}`);
}

function exported(exports: string[] | null, subpath: string): boolean {
  if (exports === null) return true;
  const want = subpath === '' ? '.' : '.' + subpath;
  return exports.some(
    (k) =>
      k === want ||
      (k.includes('*') &&
        want.startsWith(k.slice(0, k.indexOf('*'))) &&
        want.endsWith(k.slice(k.indexOf('*') + 1))),
  );
}

/** A relative folder joined with a path: the normalised result, and whether it climbed above the start. */
function joinRel(dir: string, rel: string): { path: string; escapes: number } {
  const out = dir === '' ? [] : dir.split('/');
  let escapes = 0;
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      else escapes++;
    } else if (escapes > 0) {
      // Above the start: remember the climb, then the way down.
      out.push(seg);
    } else out.push(seg);
  }
  return { path: out.join('/'), escapes };
}

/** One source's routes as a trie over path segments, `{}` for a parameter. */
class RouteTrie {
  readonly kids = new Map<string, RouteTrie>();
  /** Routes ending here, by method ('' for any): the first MAX_TARGETS + 1 and a count. */
  readonly here = new Map<string, { first: Endpoint[]; count: number }>();
  /** A walk depends only on the path and the method: many calls of one path walk once. */
  private readonly memo = new Map<
    string,
    { score: number; first: Endpoint[]; count: number; truncated: boolean } | null
  >();

  add(segs: string[], e: Endpoint): void {
    let n: RouteTrie = this;
    for (const s of segs) n = n.kids.get(s) ?? (n.kids.set(s, new RouteTrie()).get(s) as RouteTrie);
    const m = e.method ?? '';
    const g =
      n.here.get(m) ??
      (n.here.set(m, { first: [], count: 0 }).get(m) as { first: Endpoint[]; count: number });
    g.count++;
    if (g.first.length <= MAX_TARGETS) g.first.push(e);
  }

  /**
   * The most concrete fitting routes for a client path: a literal segment equal on both sides
   * scores 2, a parameter on both sides 1, a parameter against a literal 0.
   */
  fit(
    segs: string[],
    method: string | undefined,
  ): { score: number; first: Endpoint[]; count: number; truncated: boolean } | null {
    const key = `${method ?? ''}\u0000${segs.join('/')}`;
    if (this.memo.has(key)) return this.memo.get(key) ?? null;
    const r = this.walk(segs, method);
    if (this.memo.size < 100_000) this.memo.set(key, r);
    return r;
  }

  private walk(
    segs: string[],
    method: string | undefined,
  ): { score: number; first: Endpoint[]; count: number; truncated: boolean } | null {
    let best = -1;
    let first: Endpoint[] = [];
    let count = 0;
    let visits = 0;
    let truncated = false;
    const stack: [RouteTrie, number, number][] = [[this, 0, 0]];
    // Every node put on the stack is charged, so a parameter segment over 20,000 children costs the budget,
    // not 20,000; what is on the stack when it runs out is still looked at (at most the budget).
    const push = (n: RouteTrie, d: number, score: number): boolean => {
      if (++visits > ROUTE_WALK_BUDGET) {
        truncated = true;
        return false;
      }
      stack.push([n, d, score]);
      return true;
    };
    while (stack.length > 0) {
      const [n, d, score] = stack.pop() as [RouteTrie, number, number];
      if (d === segs.length) {
        for (const [m, g] of n.here) {
          if (method !== undefined && m !== '' && m !== method) continue;
          if (score > best) {
            best = score;
            first = [];
            count = 0;
          }
          if (score === best) {
            count += g.count;
            for (const e of g.first) if (first.length <= MAX_TARGETS) first.push(e);
          }
        }
        continue;
      }
      const s = segs[d] as string;
      if (s === '{}') {
        for (const [k, kid] of n.kids) if (!push(kid, d + 1, score + (k === '{}' ? 1 : 0))) break;
      } else {
        const exact = n.kids.get(s);
        const param = n.kids.get('{}');
        if (param && !push(param, d + 1, score)) break;
        if (exact && !push(exact, d + 1, score + 2)) break;
      }
    }
    return best < 0 && !truncated ? null : { score: best, first, count, truncated };
  }
}

/** A line range of one source at one commit. */
export interface Range {
  sourceId: string;
  commit: string;
  path: string;
  startLine: number;
  endLine: number;
}

/** Lines of a range `between` looks at. */
export const MAX_RANGE_LINES = 200;

/** Is a place inside a scope: `prefixes` per source ('' is the whole source; a source not listed is out). */
type Inside = (sourceId: string, path: string) => boolean;

export class WorkspaceLinks {
  /** Resolution stopped early (deadline, link cap or a truncated route walk): links may be missing. */
  readonly partial: boolean;
  /** The extracted sources this was resolved from (for a cache to check it is still current). */
  readonly sources: readonly SourceLinks[];
  // A resolved scope owns its links and the three lookups; a view (`within`) owns neither and narrows
  // what the scope it views returns, on read, so an ask pays for the links it looks at.
  private list: Link[] | null;
  private readonly root: WorkspaceLinks | null;
  private readonly inside: Inside | null;
  private readonly narrowed = new Map<Link, Link | null>();
  private readonly narrowedTo = new Map<Link['to'], Link['to']>();
  private readonly byFrom = new Map<string, Link[]>();
  private readonly byTo = new Map<string, Link[]>();
  private readonly byLine = new Map<string, Link[]>();
  private heap = -1;

  constructor(
    links: Link[],
    partial = false,
    sources: readonly SourceLinks[] = [],
    view?: { root: WorkspaceLinks; inside: Inside },
  ) {
    this.partial = partial;
    this.sources = sources;
    this.root = view?.root ?? null;
    this.inside = view?.inside ?? null;
    this.list = view ? null : links;
    if (view) return;
    for (const l of links) {
      const f = `${l.from.sourceId}\u0000${l.from.path}`;
      (this.byFrom.get(f) ?? this.byFrom.set(f, []).get(f))?.push(l);
      const fl = `${f}\u0000${l.from.line}`;
      (this.byLine.get(fl) ?? this.byLine.set(fl, []).get(fl))?.push(l);
      for (const t of l.to) {
        const k = `${t.sourceId}\u0000${t.path}`;
        const at = this.byTo.get(k);
        if (!at) this.byTo.set(k, [l]);
        else if (at[at.length - 1] !== l) at.push(l);
      }
    }
  }

  /** Every link (a view narrows the scope's list once, on first read). */
  get links(): Link[] {
    if (this.list === null) {
      const out: Link[] = [];
      for (const l of (this.root as WorkspaceLinks).links) {
        const n = this.narrow(l);
        if (n) out.push(n);
      }
      this.list = out;
    }
    return this.list;
  }

  /** A view: the link as the scope sees it (targets outside left out, class and count kept), or null. */
  private narrow(l: Link): Link | null {
    const inside = this.inside;
    if (inside === null) return l;
    const have = this.narrowed.get(l);
    if (have !== undefined) return have;
    let out: Link | null = null;
    if (inside(l.from.sourceId, l.from.path)) {
      // Target lists are shared between links, so their narrowing is too.
      let to = this.narrowedTo.get(l.to);
      if (to === undefined) {
        to = l.to.filter((t) => inside(t.sourceId, t.path));
        this.narrowedTo.set(l.to, to);
      }
      if (to.length > 0) out = to.length === l.to.length ? l : { ...l, to };
    }
    this.narrowed.set(l, out);
    return out;
  }

  private many(list: Link[]): Link[] {
    if (this.inside === null) return list;
    const out: Link[] = [];
    for (const l of list) {
      const n = this.narrow(l);
      if (n) out.push(n);
    }
    return out;
  }

  /** Links leaving a file (or a line range of it). */
  from(sourceId: string, path: string, startLine = 1, endLine = Number.MAX_SAFE_INTEGER): Link[] {
    if (this.root)
      return this.inside?.(sourceId, path)
        ? this.many(this.root.from(sourceId, path, startLine, endLine))
        : [];
    if (startLine === endLine)
      return this.byLine.get(`${sourceId}\u0000${path}\u0000${startLine}`) ?? [];
    return (this.byFrom.get(`${sourceId}\u0000${path}`) ?? []).filter(
      (l) => l.from.line >= startLine && l.from.line <= endLine,
    );
  }

  /** Links arriving at a file (or a line range of it). */
  to(sourceId: string, path: string, startLine = 1, endLine = Number.MAX_SAFE_INTEGER): Link[] {
    if (this.root)
      return this.inside?.(sourceId, path)
        ? this.many(this.root.to(sourceId, path, startLine, endLine))
        : [];
    return (this.byTo.get(`${sourceId}\u0000${path}`) ?? []).filter((l) =>
      l.to.some(
        (t) =>
          t.sourceId === sourceId && t.path === path && t.line >= startLine && t.line <= endLine,
      ),
    );
  }

  /** Is this exact link one the index produced (one map lookup and the links of that one line)? */
  has(kind: string, key: string, from: At, to: At, evidence: Evidence): boolean {
    return this.from(from.sourceId, from.path, from.line, from.line).some(
      (l) =>
        l.kind === kind &&
        l.key === key &&
        l.evidence === evidence &&
        l.from.commit === from.commit &&
        l.to.some(
          (t) =>
            t.sourceId === to.sourceId &&
            t.commit === to.commit &&
            t.path === to.path &&
            t.line === to.line,
        ),
    );
  }

  /**
   * Heap this scope holds beyond its sources, by measured rates (`engine-links-stack-1i.test.ts`
   * checks it against the heap freed when the scope goes): each link with its key, each target list
   * once (lists are shared between links), each target, the three lookups. A view holds its narrowed
   * links only and is never kept, so it counts 0. Computed once.
   */
  approxBytes(): number {
    if (this.root) return 0;
    if (this.heap >= 0) return this.heap;
    let bytes = 200;
    const lists = new Set<unknown>();
    for (const l of this.list as Link[]) {
      bytes += 400 + 36 + l.key.length * 3;
      if (lists.has(l.to)) continue;
      lists.add(l.to);
      bytes += 60 + l.to.length * 144;
    }
    for (const m of [this.byFrom, this.byTo, this.byLine])
      for (const [k, v] of m) bytes += 180 + k.length * 3 + v.length * 12;
    this.heap = bytes;
    return bytes;
  }

  /**
   * A link of this kind, key and evidence from some line of `from` to some line of `to` (each a
   * line range of one source at one commit), or null. One line lookup per line of `from`, at most
   * `MAX_RANGE_LINES`, then only the links of those lines: the view checker's own bound.
   */
  between(kind: string, key: string, evidence: string, from: Range, to: Range): Link | null {
    const last = Math.min(from.endLine, from.startLine + MAX_RANGE_LINES - 1);
    for (let line = from.startLine; line <= last; line++) {
      for (const l of this.from(from.sourceId, from.path, line, line)) {
        if (
          l.kind !== kind ||
          l.key !== key ||
          l.evidence !== evidence ||
          l.from.commit !== from.commit
        )
          continue;
        if (
          l.to.some(
            (t) =>
              t.sourceId === to.sourceId &&
              t.commit === to.commit &&
              t.path === to.path &&
              t.line >= to.startLine &&
              t.line <= to.endLine,
          )
        )
          return l;
      }
    }
    return null;
  }

  /**
   * Only the links that leave a place inside the scope and reach one: `prefixes` per source ('' is
   * the whole source; a source not listed is out of scope). A target outside is left out of `to`,
   * but the class and `targets` stay as resolved, so narrowing never raises a candidate to matched;
   * a link with no target left is dropped. A view: nothing is copied or indexed here; each lookup
   * narrows what it returns, so one ask costs the links it reads, not the scope's size.
   */
  within(prefixes: ReadonlyMap<string, readonly string[]>): WorkspaceLinks {
    const own = new Map([...prefixes].map(([k, v]) => [k, [...v]] as const));
    let inside: Inside = (sourceId, path) =>
      (own.get(sourceId) ?? []).some(
        (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
      );
    const outer = this.inside;
    if (outer) {
      const mine = inside;
      inside = (s, p) => outer(s, p) && mine(s, p);
    }
    return new WorkspaceLinks([], this.partial, this.sources, { root: this.root ?? this, inside });
  }

  counts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const l of this.links)
      out[`${l.kind}/${l.evidence}`] = (out[`${l.kind}/${l.evidence}`] ?? 0) + 1;
    return out;
  }
}

/** At most MAX_TARGETS places, one from each source in turn, so a source with many places cannot hide another's. */
function roundRobin(lists: readonly Place[][]): Place[] {
  const out: Place[] = [];
  for (let i = 0; out.length < MAX_TARGETS; i++) {
    let any = false;
    for (const l of lists) {
      if (i >= l.length) continue;
      any = true;
      if (out.length < MAX_TARGETS) out.push(l[i] as Place);
    }
    if (!any) break;
  }
  return out;
}

function group<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const list = m.get(k);
  if (list) list.push(v);
  else m.set(k, [v]);
}

export const isListener = (group: string): boolean =>
  /^(?:tauri-listen|sse-listener|ws-listener):/.test(group);

/**
 * Whether a group of event names is about events. A listener says so. The labels of a switch do only as
 * a set: `case 'string':` alone is any text, so at least 3 of them, and 60% of all, have to be emitted.
 */
export function handlesEvents(group: string, emitted: number, labels: number): boolean {
  return isListener(group) ? emitted >= 1 : emitted >= 3 && emitted / labels >= 0.6;
}

export function resolveLinks(sources: SourceLinks[], options: ResolveOptions = {}): WorkspaceLinks {
  const deadline = Date.now() + (options.deadlineMs ?? 2_000);
  const maxLinks = options.maxLinks ?? 200_000;
  const srcs: Src[] = sources.map((s) => ({
    s,
    at: (path, line) => ({ sourceId: s.sourceId, commit: s.commit, path, line }),
  }));
  const links: Link[] = [];
  // `stopped`: the deadline or the link cap ended resolution. `partial`: links may be missing (stopped,
  // a truncated route walk, a partial extraction). A truncated walk must not stop the passes after it.
  let stopped = false;
  let partial = false;
  let ticks = 0;
  /** False once the deadline or the link cap is reached; every loop asks before more work. */
  const go = (): boolean => {
    if (stopped) return false;
    if (links.length >= maxLinks || ((++ticks & 1023) === 0 && Date.now() > deadline))
      stopped = partial = true;
    return !stopped;
  };
  // One target list per list of places: links that share their places (every reader of one name in one
  // source) share one array, so a scope of 200,000 such links holds the targets once.
  const targetLists = new WeakMap<Place[], (At & { text: string })[]>();
  const add = (
    src: Src,
    e: Endpoint,
    evidence: Evidence,
    rule: string,
    to: Place[],
    targets = to.length,
  ): void => {
    let list = targetLists.get(to);
    if (!list) {
      list = to.slice(0, MAX_TARGETS).map((x) => ({ ...x.src.at(x.path, x.line), text: x.text }));
      targetLists.set(to, list);
    }
    links.push({
      kind: e.kind,
      evidence,
      key:
        e.kind === 'package'
          ? e.key.slice(e.key.indexOf(':') + 1) + (e.subpath ?? '')
          : e.kind === 'http'
            ? `${e.method ?? '*'} ${e.key.slice(5)}`
            : e.key,
      from: { ...src.at(e.path, e.line), text: e.text },
      to: list,
      targets,
      rule,
    });
  };

  // ---- packages ----
  const declarers = new Map<string, { src: Src; d: PackageDecl }[]>();
  for (const src of srcs)
    for (const d of src.s.packages) for (const k of pkgKey(d)) group(declarers, k, { src, d });
  /** Every declared Go module path that prefixes an import, longest first (at most 32 lookups). */
  const goModules = (imp: string): string[] => {
    const parts = imp.split('/');
    const out: string[] = [];
    for (let n = Math.min(parts.length, 32); n >= 1; n--) {
      const k = `go:${parts.slice(0, n).join('/')}`;
      if (declarers.has(k)) out.push(k);
    }
    return out;
  };
  // Per key, the first declaration of each source, built once; per importing source, the others.
  const firstPerSource = new Map<string, { src: Src; d: PackageDecl }[]>();
  const declMemo = new Map<string, { found: { src: Src; d: PackageDecl }[]; total: number }>();
  const declarersFor = (
    key: string,
    src: Src,
  ): { found: { src: Src; d: PackageDecl }[]; total: number } => {
    const mk = `${key}\u0000${src.s.sourceId}`;
    const have = declMemo.get(mk);
    if (have) return have;
    let firsts = firstPerSource.get(key);
    if (!firsts) {
      firsts = [];
      const seen = new Set<Src>();
      for (const x of declarers.get(key) ?? [])
        if (!seen.has(x.src)) seen.add(x.src), firsts.push(x);
      firstPerSource.set(key, firsts);
    }
    const others = firsts.filter((x) => x.src !== src);
    const out = { found: others.slice(0, MAX_TARGETS + 1), total: others.length };
    declMemo.set(mk, out);
    return out;
  };
  /** The module paths the importer's go.mod files require that are the import or a folder prefix of it. */
  const goRequires = new Map<Src, Set<string>>();
  const requiredPrefixes = (src: Src, imp: string): Set<string> => {
    let req = goRequires.get(src);
    if (!req) {
      req = new Set();
      for (const d of src.s.packages)
        if (d.manager === 'go') for (const k of d.deps.keys()) req.add(k);
      goRequires.set(src, req);
    }
    const out = new Set<string>();
    if (req.size === 0) return out;
    const parts = imp.split('/');
    for (let n = Math.min(parts.length, 32); n >= 1; n--) {
      const m = parts.slice(0, n).join('/');
      if (req.has(m)) out.add(m);
    }
    return out;
  };
  for (const src of srcs) {
    const own = new Set(src.s.packages.flatMap(pkgKey));
    for (const e of src.s.endpoints) {
      if (e.kind !== 'package' || !go()) continue;
      let key = e.key;
      if (e.key.startsWith('go:')) {
        // auditor-4 N2: every module that prefixes the import counts. The importer's own module among
        // them: its own package, no link. Several of them, of several other sources: the one the
        // importer's own go.mod requires decides; without exactly one such, a candidate with all of
        // them, so a longer path in a third source stands beside the real declarer, never replaces it.
        // auditor-4 R2: Go takes an import only from a module in the build, so when the importer's go.mod
        // requires modules that prefix the import, only those can serve it; a declared module the
        // importer does not require (a longer path of a required one) is not in its build: no link.
        const imp = e.key.slice(3);
        let keys = goModules(imp);
        if (keys.some((k) => own.has(k))) continue;
        const requiresPrefix = requiredPrefixes(src, imp);
        if (requiresPrefix.size > 0) {
          keys = keys.filter((k) => requiresPrefix.has(k.slice(3)));
          if (keys.length === 0) continue;
        }
        const required = keys.filter((k) => requiresPrefix.has(k.slice(3)));
        if (required.length === 1) keys = required;
        if (keys.length > 1) {
          const bySource = new Map<Src, Place[]>();
          for (const k of keys)
            for (const x of declarersFor(k, src).found)
              if (!bySource.has(x.src))
                bySource.set(x.src, [
                  { src: x.src, path: x.d.manifest, line: x.d.line, text: x.d.name },
                ]);
          if (bySource.size > 1) {
            add(
              src,
              e,
              'candidate',
              'several-modules',
              roundRobin([...bySource.values()]),
              bySource.size,
            );
            continue;
          }
        }
        key = keys[0] ?? e.key;
      }
      if (own.has(key)) continue;
      const { found, total } = declarersFor(key, src);
      if (found.length === 0) continue;
      const to = found.map((x) => ({
        src: x.src,
        path: x.d.manifest,
        line: x.d.line,
        text: x.d.name,
      }));
      if (total > 1) {
        add(src, e, 'candidate', 'several-declare', to, total);
        continue;
      }
      const target = (found[0] as { src: Src; d: PackageDecl }).d;
      const tsrc = (found[0] as { src: Src }).src;
      if (!exported(target.exports, e.subpath ?? '')) {
        add(src, e, 'candidate', 'not-exported', to);
        continue;
      }
      const manager = key.startsWith('npm:')
        ? 'npm'
        : key.startsWith('go:')
          ? 'go'
          : key.startsWith('cargo:')
            ? 'cargo'
            : 'pypi';
      const owner =
        src.s.packages.find((p) => p.dir === e.owner && p.manager === manager) ??
        src.s.packages.find((p) => p.dir === '' && p.manager === manager);
      const depName = manager === 'pypi' ? key.slice(3) : target.name;
      const range =
        owner?.deps.get(depName) ??
        (manager === 'cargo' ? owner?.deps.get(target.name.replace(/-/g, '_')) : undefined);
      if (range === undefined) {
        add(src, e, 'matched', 'name-only', to);
        continue;
      }
      const local = /^(workspace|file|link|portal):(.*)$/.exec(range.trim());
      if (local) {
        if (local[1] === 'workspace') {
          const mine = options.workspaces?.get(src.s.sourceId);
          // One workspace: the caller says so, or both sources are slices of one snapshot (the same
          // commit, which no other repository can write).
          const shared =
            (mine !== undefined && mine === options.workspaces?.get(tsrc.s.sourceId)) ||
            (src.s.commit !== '' && src.s.commit === tsrc.s.commit);
          if (shared) add(src, e, 'resolved', 'manifest-dependency', to);
          else add(src, e, 'matched', 'workspace-unverified', to);
          continue;
        }
        const rel = (local[2] as string).trim();
        const fromDir = owner?.dir ?? '';
        const j = joinRel(fromDir, rel);
        // A path that stays inside the importer is its own copy, never another source.
        if (!rel.startsWith('/') && j.escapes === 0) continue;
        const here = options.layout?.get(src.s.sourceId);
        const there = options.layout?.get(tsrc.s.sourceId);
        if (here !== undefined && there !== undefined && !rel.startsWith('/')) {
          const landed = joinRel(here, `${fromDir === '' ? '' : fromDir + '/'}${rel}`);
          const want = joinRel(there, target.dir);
          if (landed.escapes === 0 && want.escapes === 0 && landed.path === want.path)
            add(src, e, 'resolved', 'local-path', to);
          else add(src, e, 'candidate', 'local-path-elsewhere', to);
        } else add(src, e, 'matched', 'local-path-unverified', to);
        continue;
      }
      // A registry range: the registry's copy runs, whatever version a declarer writes.
      if (manager === 'go') {
        add(src, e, 'matched', 'go-require', to);
        continue;
      }
      const r = manager === 'cargo' && /^\d/.test(range) ? '^' + range : range;
      const ok = admits(r, target.version);
      if (ok === 'no') add(src, e, 'candidate', 'version-mismatch', to);
      else add(src, e, 'matched', ok === 'yes' ? 'registry-range' : 'range-unread', to);
    }
  }

  // ---- http ----
  const tries = new Map<Src, RouteTrie>();
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'http' || e.role !== 'provide') continue;
      const t = tries.get(src) ?? (tries.set(src, new RouteTrie()).get(src) as RouteTrie);
      t.add(e.key.slice(5).split('/').slice(1), e);
    }
  }
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'http' || e.role !== 'use' || !go()) continue;
      const path = e.key.slice(5);
      const segs = path.split('/').slice(1);
      // auditor-4 N3: a call its own source serves goes there; another source is never its target
      // (as for gRPC). A walk of its own routes that ran out counts as served (no link, the safe side),
      // and then links may be missing: the result says so (auditor-4 R1).
      const mine = tries.get(src)?.fit(segs, e.method);
      if (mine && (mine.count > 0 || mine.truncated)) {
        if (mine.truncated) partial = true;
        continue;
      }
      const fits: { src: Src; first: Endpoint[]; count: number }[] = [];
      let truncated = false;
      for (const [other, trie] of tries) {
        if (other === src) continue;
        const f = trie.fit(segs, e.method);
        if (!f) continue;
        if (f.truncated) truncated = true;
        if (f.count > 0) fits.push({ src: other, first: f.first, count: f.count });
      }
      if (fits.length === 0 && !truncated) continue;
      // Distinct places (one route line may serve several methods), one source at a time in turn.
      const lists: Place[][] = [];
      let total = 0;
      for (const f of fits) {
        const mine = new Set<string>();
        const list: Place[] = [];
        for (const r of f.first) {
          const k = `${r.path}\u0000${r.line}`;
          if (mine.has(k)) continue;
          mine.add(k);
          list.push({
            src: f.src,
            path: r.path,
            line: r.line,
            text: `${r.method ?? '*'} ${r.text}`,
          });
        }
        lists.push(list);
        total += f.count > f.first.length ? f.count : mine.size;
      }
      const places = roundRobin(lists);
      const placeCount = lists.reduce((a, l) => a + l.length, 0);
      if (truncated) {
        partial = true;
        add(src, e, 'candidate', 'truncated', places, Math.max(total, placeCount));
      } else if (fits.length > 1) add(src, e, 'candidate', 'several-routes', places, total);
      else if (placeCount > 1 || total > 1)
        add(src, e, 'candidate', 'several-routes', places, total);
      else if (GENERIC_PATHS.has(path)) add(src, e, 'candidate', 'generic-path', places);
      else if (segs.every((s) => s === '{}' || /^(api|v\d+)$/.test(s)))
        add(src, e, 'candidate', 'template-only', places);
      else add(src, e, 'matched', 'unique-route', places);
    }
  }

  // ---- bridges: commands and channels, ranked by registration inside each source only ----
  interface Handlers {
    reg: Endpoint | null;
    unreg: Endpoint | null;
  }
  const handlers = new Map<string, Map<Src, Handlers>>();
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'bridge' || e.role !== 'provide' || e.key.startsWith('event:')) continue;
      const bySrc =
        handlers.get(e.key) ?? (handlers.set(e.key, new Map()).get(e.key) as Map<Src, Handlers>);
      const h = bySrc.get(src) ?? (bySrc.set(src, { reg: null, unreg: null }).get(src) as Handlers);
      if (e.registered === false) h.unreg ??= e;
      else h.reg ??= e;
    }
  }
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'bridge' || e.role !== 'use' || e.key.startsWith('event:') || !go()) continue;
      const bySrc = handlers.get(e.key);
      if (!bySrc) continue;
      // auditor-4 N3: a command its own source handles is its own business, not another repository's.
      if (bySrc.has(src)) continue;
      const to: Place[] = [];
      let anyReg = false;
      let n = 0;
      for (const [other, h] of bySrc) {
        if (other === src) continue;
        n++;
        const pick = h.reg ?? h.unreg;
        if (h.reg) anyReg = true;
        if (pick && to.length < MAX_TARGETS)
          to.push({ src: other, path: pick.path, line: pick.line, text: pick.text });
      }
      if (n === 0) continue;
      if (n > 1) add(src, e, 'candidate', 'several-handlers', to, n);
      else if (!anyReg) add(src, e, 'candidate', 'not-registered', to);
      else
        add(
          src,
          e,
          'matched',
          e.key.startsWith('tauri:') ? 'registered-command' : 'unique-channel',
          to,
        );
    }
  }

  // ---- bridges: event names, by vocabulary ----
  // A switch's case labels match an emitter only as a set: at least 3 labels, and at least 60% of
  // them emitted by one other source. One such source: `matched` for each shared label; several: `candidate`.
  const emitted = new Map<Src, Map<string, Endpoint>>();
  for (const src of srcs) {
    const m = new Map<string, Endpoint>();
    for (const e of src.s.endpoints)
      if (
        e.kind === 'bridge' &&
        e.role === 'provide' &&
        e.key.startsWith('event:') &&
        (!m.has(e.key) || e.group === 'decl')
      )
        m.set(e.key, e);
    if (m.size > 0) emitted.set(src, m);
  }
  for (const src of srcs) {
    // A label the same source also declares or emits, in any file, is its own vocabulary, not another
    // source's (auditor-4 N3c; it was the same file only).
    const own = new Set<string>();
    for (const e of src.s.endpoints)
      if (e.kind === 'bridge' && e.role === 'provide' && e.key.startsWith('event:')) own.add(e.key);
    const groups = new Map<string, Endpoint[]>();
    for (const e of src.s.endpoints)
      if (e.kind === 'bridge' && e.role === 'use' && e.key.startsWith('event:'))
        group(groups, e.group ?? '', e);
    const isOwn = (l: Endpoint): boolean => own.has(l.key);
    for (const [groupKey, labels] of groups) {
      const isExplicitListener = isListener(groupKey);
      const minLabels = isExplicitListener ? 1 : 3;
      if (labels.length < minLabels || !go()) continue;
      // The share is of every label of the switch, its own ones included: own labels never count as shared.
      const fits: Src[] = [];
      for (const [other, names] of emitted) {
        if (other === src) continue;
        let shared = 0;
        for (const l of labels) if (!isOwn(l) && names.has(l.key)) shared++;
        if (handlesEvents(groupKey, shared, labels.length)) fits.push(other);
      }
      for (const l of labels) {
        if (!go()) break;
        if (isOwn(l)) continue;
        const to: Place[] = [];
        for (const f of fits) {
          const x = emitted.get(f)?.get(l.key);
          if (x && to.length < MAX_TARGETS)
            to.push({ src: f, path: x.path, line: x.line, text: x.text });
        }
        if (to.length === 0) continue;
        add(
          src,
          l,
          fits.length === 1 ? 'matched' : 'candidate',
          fits.length === 1 ? 'event-vocabulary' : 'several-emitters',
          to,
          fits.length,
        );
      }
    }
  }

  // ---- interface: gRPC clients to servers, grouped per key and source once ----
  interface Serves {
    real: Endpoint | null;
    proto: Endpoint | null;
  }
  const servers = new Map<string, Map<Src, Serves>>();
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'interface' || e.role !== 'provide') continue;
      const bySrc =
        servers.get(e.key) ?? (servers.set(e.key, new Map()).get(e.key) as Map<Src, Serves>);
      const s = bySrc.get(src) ?? (bySrc.set(src, { real: null, proto: null }).get(src) as Serves);
      if (e.group === 'proto') s.proto ??= e;
      else s.real ??= e;
    }
  }
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'interface' || e.role !== 'use' || !go()) continue;
      const bySrc = servers.get(e.key);
      if (!bySrc) continue;
      // A client of a service its own source serves is the symbol index's business.
      if (bySrc.get(src)?.real) continue;
      const real: Place[] = [];
      const proto: Place[] = [];
      let nReal = 0;
      let nProto = 0;
      for (const [other, s] of bySrc) {
        if (other === src) continue;
        if (s.real) {
          nReal++;
          if (real.length < MAX_TARGETS)
            real.push({ src: other, path: s.real.path, line: s.real.line, text: s.real.text });
        } else if (s.proto) {
          nProto++;
          if (proto.length < MAX_TARGETS)
            proto.push({ src: other, path: s.proto.path, line: s.proto.line, text: s.proto.text });
        }
      }
      if (nReal === 0 && nProto > 0) add(src, e, 'candidate', 'declared-only', proto, nProto);
      else if (nReal > 1) add(src, e, 'candidate', 'several-servers', real, nReal);
      else if (nReal === 1) add(src, e, 'matched', 'unique-server', real);
    }
  }

  // ---- names: deployments (unit 5) ----
  // A variable read in source S, set by a manifest of another source for a workload named like S:
  // `matched` (`deployed-as`); for several such workloads `candidate`; set only for other workloads,
  // `candidate` (`set-by-deployment`). An address `host` in a manifest, where one other source is named
  // `host`: to the place that source serves (gRPC health and reflection services are not that place).
  // One place, and some manifest declares a service `host`: `matched` (`service-address`); several
  // places, several sources, or no service declared: `candidate`. Linear: per key and name groups.
  const nameOf = (src: Src): string =>
    (options.names?.get(src.s.sourceId) ?? src.s.sourceId).toLowerCase();
  const setsFor = new Map<string, { src: Src; e: Endpoint }[]>();
  const setsAll = new Map<string, { src: Src; e: Endpoint }[]>();
  const setsOwn = new Set<string>();
  /** Per Service name, the sources whose manifests declare it. */
  const declared = new Map<string, Set<Src>>();
  for (const src of srcs) {
    for (const e of src.s.endpoints) {
      if (e.kind !== 'name' || e.role !== 'provide') continue;
      if (e.key.startsWith('env:')) {
        group(setsFor, `${e.key}\u0000${(e.group ?? '').toLowerCase()}`, { src, e });
        group(setsAll, e.key, { src, e });
        setsOwn.add(`${e.key}\u0000${src.s.sourceId}`);
      } else if (e.key.startsWith('address:') && e.group === 'service') {
        const host = e.key.slice(8);
        (declared.get(host) ?? (declared.set(host, new Set()).get(host) as Set<Src>)).add(src);
      }
    }
  }
  // Per list and reading source once: a source reading a name 20,000 times pays for the list once.
  const placesMemo = new Map<
    { src: Src; e: Endpoint }[],
    Map<Src, { to: Place[]; total: number; sources: number }>
  >();
  const places = (
    list: { src: Src; e: Endpoint }[],
    not: Src,
  ): { to: Place[]; total: number; sources: number } => {
    const memo =
      placesMemo.get(list) ??
      (placesMemo.set(list, new Map()).get(list) as Map<
        Src,
        { to: Place[]; total: number; sources: number }
      >);
    const have = memo.get(not);
    if (have) return have;
    const bySource = new Map<Src, Place[]>();
    let total = 0;
    for (const x of list) {
      if (x.src === not) continue;
      total++;
      const l = bySource.get(x.src) ?? (bySource.set(x.src, []).get(x.src) as Place[]);
      if (l.length < MAX_TARGETS)
        l.push({ src: x.src, path: x.e.path, line: x.e.line, text: x.e.text });
    }
    const out = { to: roundRobin([...bySource.values()]), total, sources: bySource.size };
    memo.set(not, out);
    return out;
  };
  if (setsAll.size > 0) {
    for (const src of srcs) {
      for (const e of src.s.endpoints) {
        if (e.kind !== 'name' || e.role !== 'peer' || !e.key.startsWith('env:')) continue;
        if (!go()) break;
        // auditor-4 unit 5 F1: a variable the source sets in its own manifests is its own business (as
        // for routes, commands and labels it provides): never linked to another repository's workload.
        if (setsOwn.has(`${e.key}\u0000${src.s.sourceId}`)) continue;
        const own = places(setsFor.get(`${e.key}\u0000${nameOf(src)}`) ?? [], src);
        if (own.total === 1) add(src, e, 'matched', 'deployed-as', own.to, 1);
        else if (own.total > 1) add(src, e, 'candidate', 'several-deployments', own.to, own.total);
        else {
          const allList = setsAll.get(e.key) ?? [];
          const any = places(allList, src);
          if (any.total > 0) {
            const isUniqueConfigTemplate =
              any.total === 1 &&
              !COMMON_ENV.has(e.key.slice(4)) &&
              allList.some((x) => x.src !== src && x.e.group === 'env-template');
            if (isUniqueConfigTemplate) add(src, e, 'matched', 'config-key', any.to, 1);
            else add(src, e, 'candidate', 'set-by-deployment', any.to, any.total);
          }
        }
      }
    }
  }
  if (
    srcs.some((x) =>
      x.s.endpoints.some(
        (e) => e.kind === 'name' && e.role === 'use' && e.key.startsWith('address:'),
      ),
    )
  ) {
    const byName = new Map<string, Src[]>();
    for (const src of srcs) group(byName, nameOf(src), src);
    const serving = new Map<Src, Place[]>();
    const servesAt = (src: Src): Place[] => {
      let list = serving.get(src);
      if (list) return list;
      list = [];
      const seen = new Set<string>();
      for (const e of src.s.endpoints) {
        if (
          e.role !== 'provide' ||
          !(
            (e.kind === 'interface' && e.group !== 'proto' && !INFRA_SERVICES.has(e.key)) ||
            e.kind === 'http'
          )
        )
          continue;
        const k = `${e.path}\u0000${e.line}`;
        if (seen.has(k)) continue;
        seen.add(k);
        list.push({ src, path: e.path, line: e.line, text: e.text });
      }
      serving.set(src, list);
      return list;
    };
    for (const src of srcs) {
      // Per host once for this source.
      const hosts = new Map<
        string,
        { to: Place[]; total: number; named: number; decl: boolean } | null
      >();
      for (const e of src.s.endpoints) {
        if (e.kind !== 'name' || e.role !== 'use' || !e.key.startsWith('address:')) continue;
        if (!go()) break;
        const host = e.key.slice(8);
        let found = hosts.get(host);
        if (found === undefined) {
          const named = (byName.get(host) ?? []).filter((x) => x !== src);
          const to: Place[] = [];
          let total = 0;
          for (const t of named) {
            const at = servesAt(t);
            total += at.length;
            for (const x of at.slice(0, MAX_TARGETS - to.length)) to.push(x);
          }
          // auditor-4 unit 5 F2: the Service counts only in the source holding the address or the one named.
          const by = declared.get(host);
          const decl = by !== undefined && (by.has(src) || named.some((x) => by.has(x)));
          found = total > 0 ? { to, total, named: named.length, decl } : null;
          hosts.set(host, found);
        }
        if (found === null) continue;
        if (found.named === 1 && found.total === 1 && found.decl)
          add(src, e, 'matched', 'service-address', found.to, 1);
        else
          add(
            src,
            e,
            'candidate',
            found.named > 1
              ? 'several-sources'
              : found.total > 1
                ? 'several-servers'
                : 'undeclared-service',
            found.to,
            found.total,
          );
      }
    }
  }

  // ---- names and interface: peers ----
  const peers = new Map<string, { src: Src; e: Endpoint }[]>();
  for (const src of srcs)
    for (const e of src.s.endpoints) if (e.role === 'peer') group(peers, e.key, { src, e });
  // Linear in the endpoints of a key: per source, its count and its first MAX_TARGETS places.
  for (const [key, list] of peers) {
    if (!go()) break;
    const bySource = new Map<Src, { count: number; first: { src: Src; e: Endpoint }[] }>();
    for (const x of list) {
      const g =
        bySource.get(x.src) ??
        (bySource.set(x.src, { count: 0, first: [] }).get(x.src) as {
          count: number;
          first: { src: Src; e: Endpoint }[];
        });
      g.count++;
      if (g.first.length < MAX_TARGETS) g.first.push(x);
    }
    if (bySource.size < 2) continue;
    const common =
      (key.startsWith('env:') && COMMON_ENV.has(key.slice(4))) ||
      (key.startsWith('port:') && COMMON_PORTS.has(Number(key.slice(5))));
    const evidence: Evidence = bySource.size === 2 && !common ? 'matched' : 'candidate';
    const rule = common ? 'common-name' : bySource.size === 2 ? 'two-sources' : 'several-sources';
    const groups = [...bySource];
    // The places of the other sources, once per source of this key.
    const others = new Map<Src, { to: Place[]; total: number }>();
    for (const x of list) {
      if (!go()) break;
      let o = others.get(x.src);
      if (!o) {
        const lists: Place[][] = [];
        let total = 0;
        for (const [s2, g] of groups) {
          if (s2 === x.src) continue;
          total += g.count;
          lists.push(
            g.first.map((y) => ({ src: y.src, path: y.e.path, line: y.e.line, text: y.e.text })),
          );
        }
        o = { to: roundRobin(lists), total };
        others.set(x.src, o);
      }
      add(x.src, x.e, evidence, rule, o.to, o.total);
    }
  }

  // An extraction that stopped early (deadline, caps) means links may be missing here too.
  if (sources.some((s) => s.stats.partial)) partial = true;
  links.sort((a, b) =>
    a.from.sourceId < b.from.sourceId
      ? -1
      : a.from.sourceId > b.from.sourceId
        ? 1
        : a.from.path < b.from.path
          ? -1
          : a.from.path > b.from.path
            ? 1
            : a.from.line - b.from.line,
  );
  return new WorkspaceLinks(links, partial, sources);
}
