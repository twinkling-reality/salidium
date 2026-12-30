/**
 * Link extraction for one source at one commit: one pass over the engine lexer's tokens per file,
 * plus the package manifests. Reads only through `snapshot.read` over the manifest's file list,
 * executes nothing, and bounds time, files, tokens and endpoints. Test files are left out (their
 * calls are real but they are not what a meeting asks about), as the symbol index's gate does.
 *
 * Endpoints by kind (see `types.ts` for the classes resolution gives them):
 * - package: import specifiers (JavaScript family, Python, Go, Rust), owned by the nearest manifest.
 * - http: route definitions (comparisons with `pathname`, router registrations, decorators, Go
 *   handlers, axum and actix, Spring mappings) and client calls (a path literal or template passed
 *   to a call), with the method when it can be read.
 * - bridge: Tauri `invoke('x')` and `#[tauri::command] fn x` (registered when `generate_handler!`
 *   lists it); Electron `ipcRenderer` and `ipcMain` channels.
 * - name: environment variables, ports in a port context, well-known file names.
 * - interface: string discriminants of exported types (`kind: 'value'` in `interface ValueView`),
 *   which pair a hand-copied client contract with the server's.
 */
import {
  type Lang,
  langOf,
  lex,
  MAX_TOKENS_PER_FILE,
  matchBrackets,
  T,
  type Tokens,
  tok,
} from '@salidium/views';
import {
  overlaidSnapshotReader,
  type SanitizedVfsOverlay,
  sanitizeVfsOverlay,
  type VfsOverlay,
} from '../precise/vfs.ts';
import type { SnapshotLike, WorkingTreeOverlaySource } from '../symbols/symbols.ts';
import { isDeployPath, isEnvConfigPath, scanDeploy, scanEnvConfig } from './deploy.ts';
import { manifestKind, readManifest } from './manifests.ts';
import {
  type Endpoint,
  MAX_ENDPOINTS_PER_SOURCE,
  MAX_KEY_BYTES,
  type PackageDecl,
  type SourceLinks,
} from './types.ts';

const DEFAULT_MAX_FILE_CACHE_ENTRIES = 16_000;
const HEX64_SHA_RE = /^[0-9a-f]{64}$/;

interface CachedDeployEntry {
  endpoints: readonly Endpoint[];
  repeats: number;
}

interface CachedSourceEntry {
  endpoints: readonly Endpoint[];
  registered: readonly string[];
  repeats: number;
  skipped: boolean;
}

function cloneEndpoint(e: Endpoint): Endpoint {
  return { ...e };
}

function clonePackageDecl(d: PackageDecl): PackageDecl {
  return {
    ...d,
    importNames: [...d.importNames],
    deps: new Map(d.deps),
    exports: d.exports ? [...d.exports] : null,
  };
}

/**
 * Bounded LRU per-file link extraction cache keyed by content hash (`sha256`), path, and owner dir.
 * Reuses manifest, deploy, and lexed source endpoints across commits and dirty working-tree
 * overlays while cloning objects on read-out so cross-file registration updates never alias.
 */
export class LinkFileCache {
  private readonly maxEntries: number;
  private readonly manifests = new Map<string, PackageDecl | null>();
  private readonly deploys = new Map<string, CachedDeployEntry>();
  private readonly sources = new Map<string, CachedSourceEntry>();
  hits = 0;
  misses = 0;

  constructor(maxEntries = DEFAULT_MAX_FILE_CACHE_ENTRIES) {
    this.maxEntries =
      typeof maxEntries === 'number' && Number.isInteger(maxEntries) && maxEntries >= 1
        ? Math.min(64_000, maxEntries)
        : DEFAULT_MAX_FILE_CACHE_ENTRIES;
  }

  get size(): number {
    return this.manifests.size + this.deploys.size + this.sources.size;
  }

  stats(): { entries: number; hits: number; misses: number } {
    return { entries: this.size, hits: this.hits, misses: this.misses };
  }

  clear(): void {
    this.manifests.clear();
    this.deploys.clear();
    this.sources.clear();
  }

  private evictIfNeeded(): void {
    while (this.size > this.maxEntries) {
      if (this.sources.size > 0) {
        const k = this.sources.keys().next().value as string;
        this.sources.delete(k);
      } else if (this.deploys.size > 0) {
        const k = this.deploys.keys().next().value as string;
        this.deploys.delete(k);
      } else if (this.manifests.size > 0) {
        const k = this.manifests.keys().next().value as string;
        this.manifests.delete(k);
      } else {
        break;
      }
    }
  }

  getManifest(
    path: string,
    sha256: string,
  ): { hit: true; value: PackageDecl | null } | { hit: false } {
    const key = `${path}\u0000${sha256}`;
    if (!this.manifests.has(key)) {
      this.misses++;
      return { hit: false };
    }
    const val = this.manifests.get(key) ?? null;
    this.manifests.delete(key);
    this.manifests.set(key, val);
    this.hits++;
    return { hit: true, value: val ? clonePackageDecl(val) : null };
  }

  setManifest(path: string, sha256: string, value: PackageDecl | null): void {
    const key = `${path}\u0000${sha256}`;
    this.manifests.delete(key);
    this.manifests.set(key, value ? clonePackageDecl(value) : null);
    this.evictIfNeeded();
  }

  getDeploy(
    path: string,
    sha256: string,
  ): { hit: true; endpoints: Endpoint[]; repeats: number } | { hit: false } {
    const key = `${path}\u0000${sha256}`;
    const val = this.deploys.get(key);
    if (!val) {
      this.misses++;
      return { hit: false };
    }
    this.deploys.delete(key);
    this.deploys.set(key, val);
    this.hits++;
    return { hit: true, endpoints: val.endpoints.map(cloneEndpoint), repeats: val.repeats };
  }

  setDeploy(path: string, sha256: string, endpoints: readonly Endpoint[], repeats: number): void {
    const key = `${path}\u0000${sha256}`;
    this.deploys.delete(key);
    this.deploys.set(key, { endpoints: endpoints.map(cloneEndpoint), repeats });
    this.evictIfNeeded();
  }

  getSource(
    path: string,
    sha256: string,
    owner: string,
    maxTokensPerFile: number,
  ):
    | {
        hit: true;
        endpoints: Endpoint[];
        registered: readonly string[];
        repeats: number;
        skipped: boolean;
      }
    | { hit: false } {
    const key = `${path}\u0000${sha256}\u0000${owner}\u0000${maxTokensPerFile}`;
    const val = this.sources.get(key);
    if (!val) {
      this.misses++;
      return { hit: false };
    }
    this.sources.delete(key);
    this.sources.set(key, val);
    this.hits++;
    return {
      hit: true,
      endpoints: val.endpoints.map(cloneEndpoint),
      registered: val.registered,
      repeats: val.repeats,
      skipped: val.skipped,
    };
  }

  setSource(
    path: string,
    sha256: string,
    owner: string,
    maxTokensPerFile: number,
    entry: {
      endpoints: readonly Endpoint[];
      registered: readonly string[];
      repeats: number;
      skipped: boolean;
    },
  ): void {
    const key = `${path}\u0000${sha256}\u0000${owner}\u0000${maxTokensPerFile}`;
    this.sources.delete(key);
    this.sources.set(key, {
      endpoints: entry.endpoints.map(cloneEndpoint),
      registered: [...entry.registered],
      repeats: entry.repeats,
      skipped: entry.skipped,
    });
    this.evictIfNeeded();
  }

  /** The entries for the files of one snapshot. The cache is shared by every repository of the program. */
  exportEntries(snapshot: Pick<SnapshotLike, 'manifest'>): SerializedLinkFileCache {
    const cap = this.maxEntries;
    const own = new Set(snapshot.manifest.files.map((f) => `${f.path}\u0000${f.sha256}`));
    const isOwn = (key: string) => own.has(key.split('\u0000', 2).join('\u0000'));
    const manifests: Array<[string, SerializedPackageDecl | null]> = [];
    for (const [k, v] of this.manifests) {
      if (manifests.length >= cap) break;
      if (!isOwn(k)) continue;
      manifests.push([k, v ? serializePackageDecl(v) : null]);
    }
    const deploys: Array<[string, CachedDeployEntry]> = [];
    for (const [k, v] of this.deploys) {
      if (deploys.length >= cap) break;
      if (!isOwn(k)) continue;
      deploys.push([k, { endpoints: v.endpoints.map(cloneEndpoint), repeats: v.repeats }]);
    }
    const sources: Array<[string, CachedSourceEntry]> = [];
    for (const [k, v] of this.sources) {
      if (sources.length >= cap) break;
      if (!isOwn(k)) continue;
      sources.push([
        k,
        {
          endpoints: v.endpoints.map(cloneEndpoint),
          registered: [...v.registered],
          repeats: v.repeats,
          skipped: v.skipped,
        },
      ]);
    }
    return { schema: 1, manifests, deploys, sources };
  }

  importEntries(data: SerializedLinkFileCache): number {
    if (!data || data.schema !== 1) return 0;
    let imported = 0;
    if (Array.isArray(data.manifests)) {
      for (const item of data.manifests) {
        if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
        const [k, v] = item;
        if (!this.manifests.has(k)) {
          this.manifests.set(k, v ? deserializePackageDecl(v) : null);
          imported++;
        }
      }
    }
    if (Array.isArray(data.deploys)) {
      for (const item of data.deploys) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[1]) continue;
        const [k, v] = item;
        if (!this.deploys.has(k) && Array.isArray(v.endpoints)) {
          this.deploys.set(k, {
            endpoints: v.endpoints.map(cloneEndpoint),
            repeats: Number(v.repeats) || 0,
          });
          imported++;
        }
      }
    }
    if (Array.isArray(data.sources)) {
      for (const item of data.sources) {
        if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[1]) continue;
        const [k, v] = item;
        if (!this.sources.has(k) && Array.isArray(v.endpoints)) {
          this.sources.set(k, {
            endpoints: v.endpoints.map(cloneEndpoint),
            registered: Array.isArray(v.registered) ? [...v.registered] : [],
            repeats: Number(v.repeats) || 0,
            skipped: Boolean(v.skipped),
          });
          imported++;
        }
      }
    }
    this.evictIfNeeded();
    return imported;
  }
}

export interface SerializedPackageDecl {
  manager: string;
  name: string;
  version: string | null;
  dir: string;
  manifest: string;
  line: number;
  importNames: string[];
  deps: Array<[string, string]>;
  exports: string[] | null;
}

export interface SerializedLinkFileCache {
  readonly schema: 1;
  readonly manifests: Array<[string, SerializedPackageDecl | null]>;
  readonly deploys: Array<[string, CachedDeployEntry]>;
  readonly sources: Array<[string, CachedSourceEntry]>;
}

export function serializePackageDecl(d: PackageDecl): SerializedPackageDecl {
  return {
    manager: d.manager,
    name: d.name,
    version: d.version,
    dir: d.dir,
    manifest: d.manifest,
    line: d.line,
    importNames: [...d.importNames],
    deps: [...d.deps.entries()],
    exports: d.exports ? [...d.exports] : null,
  };
}

export function deserializePackageDecl(d: SerializedPackageDecl): PackageDecl {
  return {
    manager: d.manager,
    name: d.name,
    version: d.version,
    dir: d.dir,
    manifest: d.manifest,
    line: d.line,
    importNames: Array.isArray(d.importNames) ? [...d.importNames] : [],
    deps: new Map(Array.isArray(d.deps) ? d.deps : []),
    exports: Array.isArray(d.exports) ? [...d.exports] : null,
  };
}

export interface ExtractOptions {
  deadlineMs?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTokensPerFile?: number;
  maxEndpoints?: number;
  /** Include test files (off by default). */
  tests?: boolean;
  /** Optional bounded per-file incremental cache keyed by `(path, sha256, owner)`. */
  fileCache?: LinkFileCache;
}

const SHARED_LINK_FILE_CACHE = new LinkFileCache(DEFAULT_MAX_FILE_CACHE_ENTRIES);

/** Returns the shared bounded per-file link extraction cache for persistent hydration/flushing. */
export function getSharedLinkFileCache(): LinkFileCache {
  return SHARED_LINK_FILE_CACHE;
}

const DEFAULTS = {
  deadlineMs: 20_000,
  maxFiles: 50_000,
  maxFileBytes: 1_000_000,
  maxTokensPerFile: MAX_TOKENS_PER_FILE,
  maxEndpoints: MAX_ENDPOINTS_PER_SOURCE,
};

export function isTestPath(path: string): boolean {
  return (
    /(^|\/)(test|tests|__tests__|__mocks__|spec|specs|e2e|fixtures?|testdata|testing)\//.test(
      path,
    ) ||
    /\.(test|spec|e2e)\.[A-Za-z]+$/.test(path) ||
    /_test\.(go|py)$/.test(path) ||
    /(^|\/)test_[^/]*\.py$/.test(path) ||
    /(^|\/)conftest\.py$/.test(path)
  );
}

/** Control characters, line and paragraph separators, and the whole Unicode format class (bidi isolates, tags, soft hyphen): `view.ts`'s class. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;

/** A copy that shares no memory with the file text (V8 keeps a parent string alive for its slices). */
export function own(s: string): string {
  return Buffer.from(s, 'utf8').toString('utf8');
}

/** A key or text from the repository, or null when it is too long or holds control or invisible characters. */
export function clean(s: string): string | null {
  if (Buffer.byteLength(s) > MAX_KEY_BYTES || CONTROL.test(s)) return null;
  return s;
}

export const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ROUTE_CALLS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'del',
  'head',
  'options',
  'all',
  'route',
]);
const SERVER_RECEIVERS = new Set([
  'app',
  'router',
  'server',
  'fastify',
  'r',
  'mux',
  'routes',
  'route',
  'api',
  'e',
  'g',
  'group',
  'v1',
  'v2',
  'srv',
  'engine',
  'hono',
  'koa',
  'express',
  'rg',
  'apiRouter',
  'subrouter',
  'blueprint',
  'bp',
]);
const GO_HANDLERS = new Set([
  'HandleFunc',
  'Handle',
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'Any',
  'Get',
  'Post',
  'Put',
  'Patch',
  'Delete',
  'Method',
  'Methods',
]);
const SPRING = new Map([
  ['GetMapping', 'GET'],
  ['PostMapping', 'POST'],
  ['PutMapping', 'PUT'],
  ['DeleteMapping', 'DELETE'],
  ['PatchMapping', 'PATCH'],
  ['RequestMapping', ''],
]);
const ACTIX = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'route']);
/** Calls whose path argument is a file, a string operation or a test, never an HTTP request. */
const NOT_HTTP = new Set(
  (
    'join resolve relative dirname basename normalize readFile readFileSync writeFile writeFileSync readdir readdirSync existsSync exists stat statSync lstat lstatSync mkdir mkdirSync rm rmSync unlink open openSync createReadStream createWriteStream watch ' +
    'require import startsWith endsWith includes indexOf lastIndexOf trimEnd trimStart padStart padEnd at charAt replace replaceAll split test match matchAll exec search concat slice substring ' +
    'log warn error info debug trace assert ok equal strictEqual deepEqual notEqual throws rejects it describe expect toBe toEqual toContain ' +
    'spawn spawnSync execFile execFileSync execSync fork chdir glob Path PathBuf from push set has add get_or_insert format println print printf Sprintf Errorf URLSearchParams'
  ).split(' '),
);
/** Folders whose deployment files are fixtures, not deployments: never an environment's name. */
const DEPLOY_FIXTURE = /(^|\/)(fixtures?|__fixtures__|testdata|__tests__|__mocks__|e2e)\//;
/**
 * A call named for the environment: `env` as a word of the name, anywhere (`envVar`, `requireEnvVar`,
 * `parseEnvInt`, `mustMapEnv`, `ENV_GET`, `read_env`), `getenv`, `environ`; not `sendEnvelope` or
 * `envelope`, where the letters begin a longer word.
 */
const ENV_CALL =
  /(?:^|[a-z0-9_])(?:Env|ENV)(?:[A-Z0-9_]|$)|(?:^|_)env(?:[A-Z0-9_]|$)|env$|[Gg]et[Ee]nv|[Ee]nviron|ENVIRON/;
const LOOPBACK =
  /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):(\d{4,5})(?:[/?#][^\s]*)?$/i;
const FS_ROOTS = new Set([
  'usr',
  'bin',
  'sbin',
  'etc',
  'tmp',
  'var',
  'Users',
  'home',
  'dev',
  'private',
  'opt',
  'System',
  'Library',
  'Applications',
  'proc',
  'sys',
  'Volumes',
  'mnt',
  'root',
  'nix',
  'cygdrive',
]);
const GENERIC_FILES = new Set(
  'package.json package-lock.json tsconfig.json jsconfig.json Cargo.toml Cargo.lock pyproject.toml go.mod go.sum composer.json manifest.json tauri.conf.json pnpm-lock.yaml pnpm-workspace.yaml yarn.lock docker-compose.yml docker-compose.yaml config.json config.yaml config.yml settings.json data.json index.json schema.json openapi.json openapi.yaml swagger.json app.json'.split(
    ' ',
  ),
);
const EVENT_NAME = /^[A-Za-z][\w:.-]{0,63}$/;
const EMITTERS = new Set([
  'send',
  'emit',
  'publish',
  'dispatch',
  'broadcast',
  'sendEvent',
  'writeEvent',
  'trigger',
  'formatEvent',
]);
const WS_RECEIVERS = new Set([
  'ws',
  'wss',
  'socket',
  'sock',
  'io',
  'stream',
  'sse',
  'eventSource',
  'events',
  'es',
  'channel',
  'bus',
  'hub',
  'client',
  'conn',
  'connection',
]);
const DOM_UI_EVENTS = new Set([
  'open',
  'close',
  'error',
  'message',
  'connect',
  'disconnect',
  'click',
  'dblclick',
  'mousedown',
  'mouseup',
  'mousemove',
  'mouseenter',
  'mouseleave',
  'keydown',
  'keyup',
  'keypress',
  'input',
  'change',
  'submit',
  'focus',
  'blur',
  'scroll',
  'resize',
  'load',
  'unload',
  'beforeunload',
  'DOMContentLoaded',
  'abort',
  'online',
  'offline',
  'visibilitychange',
  'storage',
  'hashchange',
  'popstate',
  'paste',
  'copy',
  'cut',
  'dragover',
  'drop',
  'touchstart',
  'touchend',
  'wheel',
  'contextmenu',
  'pointerdown',
  'pointerup',
  'pointermove',
  'transitionend',
  'animationend',
  'data',
  'end',
  'drain',
  'finish',
  'readable',
  'pipe',
  'focusin',
  'focusout',
  'toggle',
  'beforetoggle',
  'loading',
  'loadingdone',
  'dragstart',
  'dragend',
  'dragenter',
  'dragleave',
  'pagehide',
  'pageshow',
  'pointercancel',
  'pointerleave',
  'pointerenter',
  'touchmove',
  'select',
  'selectionchange',
  'fullscreenchange',
  'unhandledrejection',
]);
const RUST_NON_CRATES = new Set(['crate', 'self', 'super', 'std', 'core', 'alloc', 'Self']);

const MARK = '\u0000';
/** A URL whose host is itself computed (`http://${host}/`): it names no route of any known server. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const UNKNOWN_HOST = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^/@]*@)?\u0000/;

/** A string or template literal at token `i`: its value (expressions as MARK) and its last token. */
function literalAt(
  t: Tokens,
  i: number,
  b: { work: number },
): { value: string; last: number } | null {
  const k = t.kind[i];
  if (k === T.Str) return { value: tok(t, i), last: i };
  if (k !== T.Tpl || t.text.charCodeAt((t.start[i] as number) - 1) !== 96) return null;
  let value = '';
  let depth = 0;
  for (let j = i; j < t.n && j < i + 400 && b.work-- > 0; j++) {
    if (t.kind[j] !== T.Tpl) continue;
    const opens = t.text.charCodeAt((t.start[j] as number) - 1) === 96;
    const closes = t.text.charCodeAt(t.end[j] as number) === 96;
    if (j !== i && opens) depth++;
    if (depth === 0) value += (j === i ? '' : MARK) + tok(t, j);
    if (closes) {
      if (depth === 0) return { value, last: j };
      depth--;
    }
  }
  return null;
}

/** A URL or path literal as a route key: `/api/{}/x`, or null when it is not one. */
export function normPath(raw: string): string | null {
  // A route has no line break and is short: refused before any pattern runs (auditor-4 N4).
  if (raw.length > 2_048 || /[\n\r\u2028\u2029]/.test(raw)) return null;
  let s = raw;
  const url = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/]*)/.exec(s);
  if (url) {
    // A named host outside this machine is another system's API (or a web page), never a workspace route.
    const hostPort = url[1] as string;
    const colon = hostPort.startsWith('[') ? hostPort.indexOf(']:') + 1 : hostPort.indexOf(':');
    const host = (colon > 0 ? hostPort.slice(0, colon) : hostPort).toLowerCase();
    if (
      !(
        host === '' ||
        host.includes(MARK) ||
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '0.0.0.0' ||
        host === '[::1]' ||
        host.endsWith('.localhost')
      )
    )
      return null;
    s = s.slice(url[0].length);
  } else if (s.startsWith(MARK + '/')) s = s.slice(1);
  if (!s.startsWith('/')) return null;
  const q = s.search(/[?#]/);
  if (q >= 0) s = s.slice(0, q);
  if (s.length > 160) return null;
  const segs = s.slice(1).split('/');
  if (segs.length > 1 && segs[segs.length - 1] === '') segs.pop();
  if (segs.length === 1 && segs[0] === '') return '/';
  // A template glued to the end of the last segment is a query or suffix (`/config${query}`).
  const lastSeg = segs[segs.length - 1] as string;
  if (segs.length > 0 && lastSeg.endsWith(MARK) && !lastSeg.startsWith(MARK)) {
    let end = lastSeg.length;
    while (end > 0 && lastSeg.charCodeAt(end - 1) === 0) end--;
    segs[segs.length - 1] = lastSeg.slice(0, end);
  }
  const out: string[] = [];
  for (const seg of segs) {
    if (seg === '') return null;
    if (
      seg.includes(MARK) ||
      /^\{[^{}/]*\}$/.test(seg) ||
      /^:[A-Za-z_]\w*\??$/.test(seg) ||
      /^<[^<>/]+>$/.test(seg) ||
      seg === '*' ||
      seg === '**'
    )
      out.push('{}');
    else if (/^[A-Za-z0-9._~@%+-]+$/.test(seg)) out.push(seg);
    else return null;
  }
  if (FS_ROOTS.has(out[0] as string)) return null;
  if (out.length === 1 && out[0] === '{}') return null;
  return '/' + out.join('/');
}

function isP(t: Tokens, i: number, s: string): boolean {
  return i >= 0 && i < t.n && t.kind[i] === T.Punct && tok(t, i) === s;
}
function isI(t: Tokens, i: number, s?: string): boolean {
  return i >= 0 && i < t.n && t.kind[i] === T.Ident && (s === undefined || tok(t, i) === s);
}

/** For each token, the index of the innermost open `(` around it (-1 at top level), and each `(`'s closer. */
function parens(t: Tokens): { open: Int32Array; close: Int32Array } {
  const open = new Int32Array(t.n).fill(-1);
  const close = new Int32Array(t.n).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < t.n; i++) {
    open[i] = stack.length > 0 ? (stack[stack.length - 1] as number) : -1;
    if (t.kind[i] !== T.Punct) continue;
    const s = tok(t, i);
    if (s === '(') stack.push(i);
    else if (s === ')' && stack.length > 0) close[stack.pop() as number] = i;
  }
  for (const s of stack) close[s] = t.n;
  return { open, close };
}

/** The callee name of the call whose `(` is at `p`, skipping type arguments (`api<T[]>(`). */
function calleeOf(t: Tokens, p: number): { name: string; at: number } | null {
  let j = p - 1;
  if (isP(t, j, '>')) {
    let depth = 0;
    for (let k = j; k >= 0 && k > p - 40; k--) {
      if (isP(t, k, '>') || isP(t, k, '>>')) depth += tok(t, k).length;
      else if (isP(t, k, '<')) depth--;
      if (depth === 0) {
        j = k - 1;
        break;
      }
    }
  }
  return isI(t, j) ? { name: tok(t, j), at: j } : null;
}

/** Is the dotted name ending at `i` the operand of `new` (`new A.B.C(`)? */
function newBefore(t: Tokens, i: number): boolean {
  let k = i;
  while (isP(t, k - 1, '.') && isI(t, k - 2) && k > i - 20) k -= 2;
  return isI(t, k - 1, 'new');
}

/** Is there a `,` at the call's own depth between `from` and `end` (a further argument)? */
function commaBefore(t: Tokens, from: number, end: number, b: { work: number }): boolean {
  let depth = 0;
  for (let k = from; k < end && k < from + 400 && b.work-- > 0; k++) {
    if (t.kind[k] !== T.Punct) continue;
    const s = tok(t, k);
    if (s === '(' || s === '[' || s === '{') depth++;
    else if (s === ')' || s === ']' || s === '}') depth--;
    else if (s === ',' && depth === 0) return true;
  }
  return false;
}

/** A method named in the call `(p ... close)`: `method: 'POST'` (JavaScript) or `method="POST"` (Python). */
function methodOption(t: Tokens, p: number, close: number, b: { work: number }): string | null {
  for (let k = p + 1; k < close && k < p + 400 && b.work-- > 0; k++) {
    if (
      isI(t, k, 'method') &&
      (isP(t, k + 1, ':') || isP(t, k + 1, '=')) &&
      t.kind[k + 2] === T.Str
    ) {
      const m = tok(t, k + 2).toUpperCase();
      if (HTTP_METHODS.has(m)) return m;
    }
  }
  return null;
}

/** Methods listed as `methods=["GET", "POST"]` (Flask) or `.Methods("GET")` (gorilla) after `from`. */
function methodsList(t: Tokens, from: number, to: number, b: { work: number }): string[] {
  const out: string[] = [];
  for (let k = from; k < to && k < from + 200 && b.work-- > 0; k++) {
    if (t.kind[k] === T.Str && HTTP_METHODS.has(tok(t, k).toUpperCase()) && out.length < 8)
      out.push(tok(t, k).toUpperCase());
  }
  return out;
}

/** A method compared nearby: `req.method === 'GET' && url.pathname === '/x'`, within the same condition. */
function comparedMethod(t: Tokens, i: number, c: FileCtx): string | null {
  for (let dir = -1; dir <= 1; dir += 2) {
    for (let k = i + dir, n = 0; k >= 0 && k < t.n && n < 40 && c.work-- > 0; k += dir, n++) {
      if (t.kind[k] === T.Punct && ['{', '}', ';'].includes(tok(t, k))) break;
      if (isI(t, k, 'method')) {
        const a = k + 1;
        if ((isP(t, a, '===') || isP(t, a, '==')) && t.kind[a + 1] === T.Str) {
          const m = tok(t, a + 1).toUpperCase();
          if (HTTP_METHODS.has(m)) return m;
        }
      }
    }
  }
  return null;
}

const PATH_VARS = /^(pathname|path|url|route|urlPath|reqPath|requestPath|pathName|uri|requestURI)$/;

interface FileCtx {
  path: string;
  lang: Lang;
  t: Tokens;
  owner: string;
  out: Endpoint[];
  seenPeer: Set<string>;
  /** Call sites kept so far per kind, role and key in this file (kinds that keep each site). */
  sites: Map<string, number>;
  /** Call sites past the cap of one key in this file, not kept. */
  repeats: number;
  /** Tokens the inner scans (handler lists, import blocks, name lists, type bodies, call options, templates) may still visit in this file. */
  work: number;
  /** `Date.now()` after which the file is abandoned (checked every 4,096 tokens). */
  deadline: number;
  timedOut?: boolean;
  /** The file mentions gRPC or protobuf (`grpc`, `tonic`, `proto`, as in a `genproto` import): only then are service names read as gRPC. */
  grpc?: boolean;
  /** The file mentions Tauri (`tauri`, `__TAURI__`): enables Tauri bare `#[command]` and `listen(...)` event extraction. */
  tauri?: boolean;
}

/** Call sites of one route, command or service kept per file. */
export const SITES_PER_KEY = 16;

function push(c: FileCtx, e: Omit<Endpoint, 'path'>): void {
  const key = clean(e.key);
  const text = clean(e.text);
  const subpath = e.subpath === undefined ? undefined : clean(e.subpath);
  if (key === null || text === null || subpath === null) return;
  // `case` labels per switch (`group`): a label in two switches of one file belongs to both.
  const k = `${e.kind}|${e.role}|${key}|${subpath ?? ''}${key.startsWith('event:') && e.role === 'use' ? `|${e.group ?? ''}` : ''}`;
  if (e.role === 'peer' || e.kind === 'package' || key.startsWith('event:')) {
    // One endpoint per file, role and key: a name, an import, an event label.
    if (c.seenPeer.has(k)) return;
    c.seenPeer.add(k);
  } else {
    // Each call site of a route, a command or a service is its own link, up to SITES_PER_KEY per file and key;
    // the rest are counted, not kept (one file repeating one call cannot fill the endpoint cap).
    const n = c.sites.get(k) ?? 0;
    if (n >= SITES_PER_KEY) {
      c.repeats++;
      return;
    }
    c.sites.set(k, n + 1);
  }
  const out: Endpoint = { ...e, key: own(key), text: own(text), path: c.path };
  if (subpath !== undefined) out.subpath = own(subpath);
  if (e.method !== undefined) out.method = own(e.method);
  if (e.group !== undefined) out.group = own(e.group);
  c.out.push(out);
}

function jsSpecifier(spec: string): { name: string; subpath: string } | null {
  if (/^(\.|\/|#|node:|[a-z]+:)/.test(spec)) return null;
  const parts = spec.split('/');
  const n = spec.startsWith('@') ? 2 : 1;
  if (parts.length < n || parts.slice(0, n).some((p) => p === '')) return null;
  const name = parts.slice(0, n).join('/');
  if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) return null;
  const rest = parts.slice(n).join('/');
  return { name, subpath: rest === '' ? '' : '/' + rest };
}

function scanFile(c: FileCtx): void {
  const { t, lang } = c;
  const { open, close } = parens(t);
  const br = matchBrackets(t);
  const registered = new Set<string>();
  const commands: Endpoint[] = [];
  const line = (i: number) => t.line[i] as number;
  /** Open `switch` bodies around the current token: their closing brace and their group. */
  const switches: { end: number; group: string }[] = [];
  let sseEventFieldLine = 0;
  let sseDataFieldLine = 0;

  for (let i = 0; i < t.n; i++) {
    if ((i & 4095) === 0 && Date.now() > c.deadline) {
      c.timedOut = true;
      break;
    }
    const kind = t.kind[i];
    if (kind === T.Punct && (lang !== 'rust' || t.text.charCodeAt(t.start[i] as number) !== 35)) {
      continue;
    }
    const w = kind === T.Ident ? tok(t, i) : '';

    // ---- packages ----
    if (lang === 'js' && kind === T.Ident) {
      let s = -1;
      if ((w === 'from' && t.kind[i + 1] === T.Str) || (w === 'import' && t.kind[i + 1] === T.Str))
        s = i + 1;
      else if (
        (w === 'require' || w === 'import') &&
        isP(t, i + 1, '(') &&
        t.kind[i + 2] === T.Str &&
        isP(t, i + 3, ')') &&
        !isP(t, i - 1, '.')
      )
        s = i + 2;
      if (s >= 0) {
        const spec = tok(t, s);
        const p = jsSpecifier(spec);
        if (p)
          push(c, {
            kind: 'package',
            role: 'use',
            key: `npm:${p.name}`,
            line: line(s),
            text: spec,
            subpath: p.subpath,
            owner: c.owner,
          });
      }
    }
    if (lang === 'py' && kind === T.Ident && t.bol[i] === 1 && (w === 'import' || w === 'from')) {
      // `import a.b, c as d` or `from a.b import x`; relative imports are the symbol index's.
      let k = i + 1;
      for (;;) {
        if (!isI(t, k)) break;
        const top = tok(t, k);
        push(c, {
          kind: 'package',
          role: 'use',
          key: `py:${top}`,
          line: line(k),
          text: top,
          subpath: '',
          owner: c.owner,
        });
        while (isP(t, k + 1, '.') && isI(t, k + 2)) k += 2;
        if (w === 'from') break;
        k++;
        if (isI(t, k, 'as')) k += 2;
        if (!isP(t, k, ',')) break;
        k++;
      }
    }
    if (lang === 'go' && w === 'import') {
      const one = (k: number) => {
        const spec = tok(t, k);
        if (spec.length <= 256 && /^[a-z0-9.-]+(\/[\w.~-]+)*$/i.test(spec))
          push(c, {
            kind: 'package',
            role: 'use',
            key: `go:${spec}`,
            line: line(k),
            text: spec,
            subpath: '',
            owner: c.owner,
          });
      };
      if (t.kind[i + 1] === T.Str) one(i + 1);
      else if (isI(t, i + 1) && t.kind[i + 2] === T.Str) one(i + 2);
      else if (isP(t, i + 1, '(') && (close[i + 1] as number) < t.n) {
        // A closed block only: an unclosed `import (` would make every later one rescan the file.
        const end = close[i + 1] as number;
        for (let k = i + 2; k < end && k < i + 2_000 && c.work-- > 0; k++)
          if (t.kind[k] === T.Str) one(k);
      }
    }
    if (
      lang === 'rust' &&
      kind === T.Ident &&
      (w === 'use' || (w === 'crate' && isI(t, i - 1, 'extern')))
    ) {
      const k = i + 1;
      if (isI(t, k) && !RUST_NON_CRATES.has(tok(t, k)) && (isP(t, k + 1, '::') || w === 'crate')) {
        const crate = tok(t, k);
        push(c, {
          kind: 'package',
          role: 'use',
          key: `cargo:${crate}`,
          line: line(k),
          text: crate,
          subpath: '',
          owner: c.owner,
        });
      }
    }

    // ---- bridges ----
    if (lang === 'js' && w === 'invoke') {
      let p = i + 1;
      if (isP(t, p, '<')) {
        let d = 0;
        for (let k = p; k < t.n && k < p + 120 && c.work-- > 0; k++) {
          if (isP(t, k, '<')) d++;
          else if (isP(t, k, '>')) d--;
          else if (isP(t, k, '>>')) d -= 2;
          else if (isP(t, k, '>>>')) d -= 3;
          if (d <= 0) {
            p = k + 1;
            break;
          }
        }
      }
      if (isP(t, p, '(')) {
        let cmdName: string | null = null;
        if (t.kind[p + 1] === T.Str) {
          cmdName = tok(t, p + 1);
        } else if (
          t.kind[p + 1] === T.Tpl &&
          t.text.charCodeAt((t.start[p + 1] as number) - 1) === 96 &&
          t.text.charCodeAt(t.end[p + 1] as number) === 96
        ) {
          cmdName = tok(t, p + 1);
        }
        if (cmdName !== null && cmdName.length <= 100 && /^[A-Za-z_][\w:|-]{0,99}$/.test(cmdName)) {
          // `plugin:x|y` is a Tauri plugin command, not the app's own.
          if (!cmdName.includes('|'))
            push(c, {
              kind: 'bridge',
              role: 'use',
              key: `tauri:${cmdName}`,
              line: line(p + 1),
              text: cmdName,
            });
        }
      }
    }
    if (lang === 'js' && c.tauri && (w === 'listen' || w === 'once')) {
      let p = i + 1;
      if (isP(t, p, '<')) {
        let d = 0;
        for (let k = p; k < t.n && k < p + 60 && c.work-- > 0; k++) {
          if (isP(t, k, '<')) d++;
          else if (isP(t, k, '>')) d--;
          else if (isP(t, k, '>>')) d -= 2;
          else if (isP(t, k, '>>>')) d -= 3;
          if (d <= 0) {
            p = k + 1;
            break;
          }
        }
      }
      if (isP(t, p, '(')) {
        let evTok = -1;
        if (t.kind[p + 1] === T.Str) evTok = p + 1;
        else if (isI(t, p + 1) && isP(t, p + 2, ',') && t.kind[p + 3] === T.Str) evTok = p + 3;
        if (evTok >= 0) {
          const ev = tok(t, evTok);
          if (ev.length <= 64 && EVENT_NAME.test(ev)) {
            push(c, {
              kind: 'bridge',
              role: 'use',
              key: `event:${ev}`,
              line: line(evTok),
              text: ev,
              group: `tauri-listen:${c.path}`,
            });
          }
        }
      }
    }
    if (
      lang === 'js' &&
      (w === 'ipcRenderer' || w === 'ipcMain') &&
      isP(t, i + 1, '.') &&
      isI(t, i + 2) &&
      isP(t, i + 3, '(') &&
      t.kind[i + 4] === T.Str
    ) {
      const m = tok(t, i + 2);
      const use = w === 'ipcRenderer' && ['invoke', 'send', 'sendSync', 'postMessage'].includes(m);
      const provide = w === 'ipcMain' && ['handle', 'handleOnce', 'on', 'once'].includes(m);
      if (use || provide)
        push(c, {
          kind: 'bridge',
          role: use ? 'use' : 'provide',
          key: `ipc:${tok(t, i + 4)}`,
          line: line(i + 4),
          text: tok(t, i + 4),
        });
    }
    if (
      lang === 'rust' &&
      isP(t, i, '#') &&
      isP(t, i + 1, '[') &&
      ((isI(t, i + 2, 'tauri') && isP(t, i + 3, '::') && isI(t, i + 4, 'command')) ||
        (c.tauri && isI(t, i + 2, 'command') && (isP(t, i + 3, ']') || isP(t, i + 3, '('))))
    ) {
      const attrClose = br[i + 1] as number;
      const startScan = attrClose >= i + 1 && attrClose < t.n ? attrClose + 1 : i + 5;
      let steps = 0;
      for (let k = startScan; k < t.n && steps < 80 && c.work-- > 0; k++, steps++) {
        // Skip additional stacked attributes like `#[cfg(...)]` or `#[allow(...)]` cleanly.
        if (isP(t, k, '#') && isP(t, k + 1, '[')) {
          const nextClose = br[k + 1] as number;
          if (nextClose > k + 1 && nextClose < t.n) {
            k = nextClose;
            continue;
          }
        }
        if (isI(t, k, 'fn') && isI(t, k + 1)) {
          const name = tok(t, k + 1);
          const key = clean(`tauri:${name}`);
          if (key === null) break;
          const e: Endpoint = {
            kind: 'bridge',
            role: 'provide',
            key: own(key),
            line: line(k + 1),
            text: own(name),
            path: c.path,
            registered: false,
          };
          commands.push(e);
          break;
        }
        if (isP(t, k, '{') || isP(t, k, ';')) break;
      }
    }
    if (
      lang === 'rust' &&
      w === 'generate_handler' &&
      isP(t, i + 1, '!') &&
      (isP(t, i + 2, '[') || isP(t, i + 2, '(')) &&
      (br[i + 2] as number) < t.n
    ) {
      for (let k = i + 3; k < (br[i + 2] as number) && k < i + 3 + 4_000 && c.work-- > 0; k++) {
        if (isP(t, k, ']') || isP(t, k, ')')) break;
        if (isI(t, k) && (isP(t, k + 1, ',') || isP(t, k + 1, ']') || isP(t, k + 1, ')')))
          registered.add(own(tok(t, k)));
      }
    }

    // ---- bridges: event names (a switch's case labels against an emitter's names) ----
    // Single pass: a `switch` opens a group until its closing brace; each `case 'x':` belongs to the innermost open one.
    const caseLang =
      lang === 'js' ||
      lang === 'go' ||
      lang === 'java' ||
      lang === 'csharp' ||
      lang === 'c' ||
      lang === 'kotlin';
    if (caseLang && w === 'switch' && isP(t, i + 1, '(') && (close[i + 1] as number) < t.n) {
      const body = (close[i + 1] as number) + 1;
      if (isP(t, body, '{') && (br[body] as number) < t.n && switches.length < 256)
        switches.push({ end: br[body] as number, group: `${c.path}#${i}` });
    }
    if (caseLang && w === 'case' && t.kind[i + 1] === T.Str && isP(t, i + 2, ':')) {
      while (switches.length > 0 && (switches[switches.length - 1] as { end: number }).end < i)
        switches.pop();
      const top = switches[switches.length - 1];
      if (top && EVENT_NAME.test(tok(t, i + 1)))
        push(c, {
          kind: 'bridge',
          role: 'use',
          key: `event:${tok(t, i + 1)}`,
          line: line(i + 1),
          text: tok(t, i + 1),
          group: top.group,
        });
    }
    if (
      kind === T.Ident &&
      EMITTERS.has(w) &&
      isP(t, i + 1, '(') &&
      t.kind[i + 2] === T.Str &&
      isP(t, i + 3, ',') &&
      EVENT_NAME.test(tok(t, i + 2))
    ) {
      push(c, {
        kind: 'bridge',
        role: 'provide',
        key: `event:${tok(t, i + 2)}`,
        line: line(i + 2),
        text: tok(t, i + 2),
        group: 'call',
      });
    }
    if (
      kind === T.Ident &&
      isP(t, i + 1, '=') &&
      isP(t, i + 2, '[') &&
      (br[i + 2] as number) < t.n &&
      w.length <= 128 &&
      /(EVENT|MESSAGE|TOPIC|CHANNEL)S?(_NAMES|_TYPES)?$/i.test(w) &&
      /[A-Z]/.test(w)
    ) {
      for (let k = i + 3; k < (br[i + 2] as number) && k < i + 3 + 400 && c.work-- > 0; k++) {
        if (t.kind[k] === T.Str && EVENT_NAME.test(tok(t, k)))
          push(c, {
            kind: 'bridge',
            role: 'provide',
            key: `event:${tok(t, k)}`,
            line: line(k),
            text: tok(t, k),
            group: 'decl',
          });
      }
    }
    // ---- bridges: SSE / WebSocket event listeners and SSE wire-framing contracts ----
    if (
      lang === 'js' &&
      w === 'addEventListener' &&
      isP(t, i + 1, '(') &&
      t.kind[i + 2] === T.Str
    ) {
      const ev = tok(t, i + 2);
      if (ev.length <= 64 && !DOM_UI_EVENTS.has(ev) && EVENT_NAME.test(ev)) {
        push(c, {
          kind: 'bridge',
          role: 'use',
          key: `event:${ev}`,
          line: line(i + 2),
          text: ev,
          group: `sse-listener:${c.path}`,
        });
      }
    }
    if (
      (lang === 'js' || lang === 'py' || lang === 'go' || lang === 'rust') &&
      (w === 'on' || w === 'once' || w === 'subscribe') &&
      isP(t, i - 1, '.') &&
      isI(t, i - 2) &&
      WS_RECEIVERS.has(tok(t, i - 2)) &&
      isP(t, i + 1, '(') &&
      t.kind[i + 2] === T.Str
    ) {
      const ev = tok(t, i + 2);
      if (ev.length <= 64 && !DOM_UI_EVENTS.has(ev) && EVENT_NAME.test(ev)) {
        push(c, {
          kind: 'bridge',
          role: 'use',
          key: `event:${ev}`,
          line: line(i + 2),
          text: ev,
          group: `ws-listener:${c.path}`,
        });
      }
    }
    if (lang === 'js' && w === 'EventSource' && isI(t, i - 1, 'new') && isP(t, i + 1, '(')) {
      push(c, {
        kind: 'bridge',
        role: 'use',
        key: 'sse:event-stream',
        line: line(i),
        text: 'EventSource',
      });
    }
    if (
      lang === 'js' &&
      kind === T.Str &&
      (isP(t, i - 1, '===') || isP(t, i - 1, '==') || isP(t, i - 1, '('))
    ) {
      const sv = tok(t, i);
      if (sv === 'event' || sv === 'event:') sseEventFieldLine = line(i);
      else if (sv === 'data' || sv === 'data:') sseDataFieldLine = line(i);
    }
    if (
      kind === T.Tpl &&
      t.text.charCodeAt((t.start[i] as number) - 1) === 96 &&
      tok(t, i).startsWith('event:')
    ) {
      const tpl = literalAt(t, i, c);
      if (tpl && (tpl.value.includes('\\ndata:') || tpl.value.includes('\ndata:'))) {
        push(c, {
          kind: 'bridge',
          role: 'provide',
          key: 'sse:event-stream',
          line: line(i),
          text: 'event: / data:',
          registered: true,
        });
      }
    }

    // ---- names: environment variables (strictly variable key names only; NEVER secret values) ----
    if (kind === T.Ident) {
      let s = -1;
      if (
        lang === 'js' &&
        w === 'env' &&
        isP(t, i - 1, '.') &&
        (isI(t, i - 2, 'process') || isI(t, i - 2, 'meta'))
      ) {
        if (isP(t, i + 1, '.') && isI(t, i + 2)) s = i + 2;
        else if (isP(t, i + 1, '[') && t.kind[i + 2] === T.Str) s = i + 2;
      } else if (lang === 'js' && w === 'env' && !isP(t, i - 1, '.')) {
        // Injected `env: NodeJS.ProcessEnv = process.env` parameter reading `env.UPPER_SNAKE`.
        const propIdx =
          isP(t, i + 1, '.') && isI(t, i + 2)
            ? i + 2
            : isP(t, i + 1, '[') && t.kind[i + 2] === T.Str
              ? i + 2
              : -1;
        if (propIdx >= 0) {
          const cand = tok(t, propIdx);
          if (cand.length <= 128 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(cand)) s = propIdx;
        }
      } else if (lang === 'py' && w === 'environ' && isP(t, i + 1, '[') && t.kind[i + 2] === T.Str)
        s = i + 2;
      else if (
        lang === 'py' &&
        ((w === 'get' && isI(t, i - 2, 'environ')) || w === 'getenv') &&
        isP(t, i + 1, '(') &&
        t.kind[i + 2] === T.Str
      )
        s = i + 2;
      else if (
        lang === 'go' &&
        (w === 'Getenv' || w === 'LookupEnv' || w === 'Setenv') &&
        isP(t, i + 1, '(') &&
        t.kind[i + 2] === T.Str
      )
        s = i + 2;
      else if (
        lang === 'rust' &&
        ['var', 'var_os', 'set_var', 'remove_var'].includes(w) &&
        isP(t, i - 1, '::') &&
        isI(t, i - 2, 'env') &&
        isP(t, i + 1, '(') &&
        t.kind[i + 2] === T.Str
      )
        s = i + 2;
      else if (
        lang === 'rust' &&
        (w === 'env' || w === 'option_env') &&
        isP(t, i + 1, '!') &&
        isP(t, i + 2, '(') &&
        t.kind[i + 3] === T.Str
      )
        s = i + 3;
      else if (
        lang === 'rust' &&
        w === 'env' &&
        isP(t, i - 1, '.') &&
        isP(t, i + 1, '(') &&
        t.kind[i + 2] === T.Str
      ) {
        // `cmd.env("SALIDIUM_HISTORY", ...)` - extract ONLY the first key-name argument, never the value.
        const envCandidate = tok(t, i + 2);
        if (envCandidate.length <= 128 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(envCandidate))
          s = i + 2;
      } else if (
        lang === 'rust' &&
        w === 'for' &&
        isI(t, i + 1) &&
        /(?:env|var)/i.test(tok(t, i + 1)) &&
        isI(t, i + 2, 'in') &&
        isP(t, i + 3, '[') &&
        (br[i + 3] as number) < t.n
      ) {
        // `for var_name in ["SALIDIUM_PROVIDER", ...] { ... std::env::var(var_name) ... }` - key names only.
        const endArr = br[i + 3] as number;
        for (let k = i + 4; k < endArr && k < i + 4 + 128 && c.work-- > 0; k++) {
          if (t.kind[k] !== T.Str) continue;
          const envCandidate = tok(t, k);
          if (envCandidate.length <= 128 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(envCandidate)) {
            push(c, {
              kind: 'name',
              role: 'peer',
              key: `env:${envCandidate}`,
              line: line(k),
              text: envCandidate,
            });
          }
        }
      } else if (w.length <= 40 && isP(t, i + 1, '(') && ENV_CALL.test(w)) {
        // A call whose name says environment (`getenv`, `GetEnvironmentVariable`, `mustMapEnv(&x, "NAME")`,
        // not `sendEnvelope`: `env` as a word of the name, auditor-4 unit 5 note 2):
        // the first string argument within 8 tokens, read as a variable only when it is UPPER_SNAKE with an underscore.
        for (let k = i + 2; k < t.n && k <= i + 9 && !isP(t, k, ')') && !isP(t, k, ';'); k++) {
          if (t.kind[k] !== T.Str) continue;
          const envCandidate = tok(t, k);
          if (envCandidate.length <= 128 && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(envCandidate))
            s = k;
          break;
        }
      }
      if (s >= 0) {
        const name = tok(t, s);
        if (/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name))
          push(c, { kind: 'name', role: 'peer', key: `env:${name}`, line: line(s), text: name });
      }
    }
    // ---- names: ports in a port context ----
    if (kind === T.Num) {
      const numLen = (t.end[i] as number) - (t.start[i] as number);
      if (numLen === 4 || numLen === 5) {
        const numText = tok(t, i);
        if (/^\d{4,5}$/.test(numText)) {
          const n = Number(numText);
          if (n >= 1024 && n <= 65535) {
            for (let k = i - 1; k >= 0 && k >= i - 4; k--) {
              if (t.kind[k] === T.Ident && /port/i.test(tok(t, k))) {
                push(c, {
                  kind: 'name',
                  role: 'peer',
                  key: `port:${n}`,
                  line: line(i),
                  text: String(n),
                });
                break;
              }
              if (isP(t, k, ';') || isP(t, k, '{') || isP(t, k, '}')) break;
            }
          }
        }
      }
    }
    // ---- names: well-known file names, and a port in a loopback address ----
    let strText: string | null = null;
    if (kind === T.Str) {
      strText = tok(t, i);
      // `http://127.0.0.1:11434/api/chat`, `localhost:5432`: a server on this machine at that port.
      const loop =
        strText.length <= 256 && strText.indexOf(':') >= 0 ? LOOPBACK.exec(strText) : null;
      if (loop) {
        const n = Number(loop[1]);
        if (n >= 1024 && n <= 65535)
          push(c, { kind: 'name', role: 'peer', key: `port:${n}`, line: line(i), text: String(n) });
      }
      if (
        strText.length <= 80 &&
        strText.indexOf('.') > 0 &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]{2,63}\.(json|toml|ya?ml|sock|sqlite3?|db|pid)$/.test(strText) &&
        !GENERIC_FILES.has(strText) &&
        !strText.startsWith('.')
      )
        push(c, {
          kind: 'name',
          role: 'peer',
          key: `file:${strText}`,
          line: line(i),
          text: strText,
        });
    }

    // ---- interface: string discriminants of exported types ----
    if (
      lang === 'js' &&
      (w === 'interface' || w === 'type') &&
      isI(t, i - 1, 'export') &&
      isI(t, i + 1)
    ) {
      const name = tok(t, i + 1);
      let b = i + 2;
      while (b < t.n && b < i + 60 && !isP(t, b, '{') && !isP(t, b, ';')) b++;
      if (isP(t, b, '{') && (br[b] as number) < t.n) {
        let depth = 0;
        for (let k = b; k <= (br[b] as number) && k < b + 4_000 && c.work-- > 0; k++) {
          if (isP(t, k, '{')) depth++;
          else if (isP(t, k, '}')) {
            depth--;
            if (depth === 0) break;
          } else if (
            depth === 1 &&
            isI(t, k) &&
            isP(t, k + 1, ':') &&
            t.kind[k + 2] === T.Str &&
            (isP(t, k + 3, ';') || isP(t, k + 3, ',') || isP(t, k + 3, '}') || t.bol[k + 3] === 1)
          ) {
            push(c, {
              kind: 'interface',
              role: 'peer',
              key: `type:${name}.${tok(t, k)}=${tok(t, k + 2)}`,
              line: line(k),
              text: `${name}.${tok(t, k)}: '${tok(t, k + 2)}'`,
            });
          }
        }
      }
    }

    // ---- interface: gRPC services (servers and clients by service name) ----
    if (kind === T.Ident && c.grpc) {
      const g = (role: 'provide' | 'use', name: string, at: number, group: string) => {
        if (/^[A-Z][A-Za-z0-9_]{0,79}$/.test(name))
          push(c, {
            kind: 'interface',
            role,
            key: `grpc:${name}`,
            line: line(at),
            text: name,
            group,
          });
      };
      if (lang === 'go' && isP(t, i + 1, '(')) {
        const reg = /^Register(\w+)Server$/.exec(w);
        const cli = !reg && isP(t, i - 1, '.') ? /^New(\w+)Client$/.exec(w) : null;
        if (reg) g('provide', reg[1] as string, i, 'server');
        else if (cli) g('use', cli[1] as string, i, 'client');
      } else if (lang === 'py' && isP(t, i + 1, '(')) {
        const srv = /^add_(\w+)Servicer_to_server$/.exec(w);
        const stub = !srv && isP(t, i - 1, '.') ? /^(\w+)Stub$/.exec(w) : null;
        if (srv) g('provide', srv[1] as string, i, 'server');
        else if (stub) g('use', stub[1] as string, i, 'client');
      } else if (lang === 'js' && w === 'addService' && isP(t, i + 1, '(')) {
        for (let k = i + 2; k < t.n && k < i + 40 && !isP(t, k, ','); k++)
          if (isI(t, k, 'service') && isP(t, k - 1, '.') && isI(t, k - 2))
            g('provide', tok(t, k - 2), k - 2, 'server');
      } else if (lang === 'js' && w === 'new' && isI(t, i + 1) && isP(t, i + 2, '.')) {
        let k = i + 1;
        while (isI(t, k) && isP(t, k + 1, '.') && isI(t, k + 2) && k < i + 12) k += 2;
        if (isP(t, k + 1, '(') && k > i + 1) g('use', tok(t, k), k, 'client');
      } else if (lang === 'csharp' && isP(t, i - 1, '.') && isI(t, i - 2)) {
        const baseM = /^(\w+)Base$/.exec(w);
        const cliM = !baseM && newBefore(t, i) ? /^(\w+)Client$/.exec(w) : null;
        if (baseM && baseM[1] === tok(t, i - 2)) g('provide', baseM[1] as string, i, 'server');
        else if (cliM && cliM[1] === tok(t, i - 2)) g('use', cliM[1] as string, i, 'client');
      } else if ((lang === 'java' || lang === 'kotlin') && isP(t, i + 1, '.') && isI(t, i + 2)) {
        const grpcM = /^(\w+)Grpc$/.exec(w);
        if (grpcM) {
          const next = tok(t, i + 2);
          if (next === `${grpcM[1]}ImplBase` || next === `${grpcM[1]}CoroutineImplBase`)
            g('provide', grpcM[1] as string, i, 'server');
          else if (/^new(Blocking|Future)?Stub$/.test(next))
            g('use', grpcM[1] as string, i, 'client');
        }
      } else if (
        lang === 'rust' &&
        isP(t, i + 1, '::') &&
        (isI(t, i + 2, 'new') || isI(t, i + 2, 'connect'))
      ) {
        const srvM = isI(t, i + 2, 'new') ? /^(\w+)Server$/.exec(w) : null;
        const cliM = !srvM ? /^(\w+)Client$/.exec(w) : null;
        if (srvM) g('provide', srvM[1] as string, i, 'server');
        else if (cliM) g('use', cliM[1] as string, i, 'client');
      }
    }

    // ---- http ----
    const lit =
      kind === T.Tpl || (kind === T.Str && strText !== null && strText.indexOf('/') >= 0)
        ? literalAt(t, i, c)
        : null;
    if (lit) {
      // `baseUrl + "/x"` (a prefix) and `"/product/" + id` (a suffix) are templates too.
      const prefixed = isP(t, i - 1, '+') && isI(t, i - 2) && isP(t, i - 3, '(');
      const suffixed = isP(t, lit.last + 1, '+');
      const raw = (prefixed ? MARK : '') + lit.value + (suffixed ? MARK : '');
      // Go 1.22 patterns: `"GET /x"`.
      const goPat = lang === 'go' && raw.length <= 2_048 ? /^([A-Z]+) (\/.*)$/.exec(raw) : null;
      const route = normPath(goPat ? (goPat[2] as string) : raw);
      if (route !== null) {
        const ep = (role: 'provide' | 'use', method: string | null) =>
          push(c, {
            kind: 'http',
            role,
            key: `http:${route}`,
            line: line(i),
            text: raw.replace(new RegExp(MARK, 'g'), '${}').slice(0, 160),
            ...(method ? { method } : {}),
          });
        let server: string[] | null = null;
        // Comparison with a path variable: `url.pathname === '/x'`.
        if (
          (isP(t, i - 1, '===') || isP(t, i - 1, '==')) &&
          isI(t, i - 2) &&
          PATH_VARS.test(tok(t, i - 2))
        )
          server = [comparedMethod(t, i, c) ?? ''];
        else if (
          (isP(t, lit.last + 1, '===') || isP(t, lit.last + 1, '==')) &&
          isI(t, lit.last + 2) &&
          PATH_VARS.test(tok(t, lit.last + 2)) &&
          !isP(t, lit.last + 3, '.')
        )
          server = [comparedMethod(t, i, c) ?? ''];
        const p = open[i] as number;
        const firstArg = p >= 0 && (p === i - 1 || (prefixed && p === i - 3));
        const callee = p >= 0 ? calleeOf(t, p) : null;
        const end = p >= 0 ? (close[p] as number) : -1;
        const hasSecondArg = firstArg && commaBefore(t, lit.last + 1, end, c);
        if (!server && firstArg && callee) {
          const name = callee.name;
          const recv =
            isP(t, callee.at - 1, '.') && isI(t, callee.at - 2) ? tok(t, callee.at - 2) : null;
          const decorated = isP(t, callee.at - 1, '.') && isP(t, callee.at - 3, '@');
          const attr = isP(t, callee.at - 1, '[') && isP(t, callee.at - 2, '#');
          if (lang === 'py' && decorated && (ROUTE_CALLS.has(name) || name === 'api_route')) {
            const m =
              name === 'route' || name === 'api_route'
                ? methodsList(t, lit.last + 1, end, c)
                : [name.toUpperCase()];
            server = m.length > 0 ? m : name === 'route' ? ['GET'] : [''];
          } else if (lang === 'rust' && attr && ACTIX.has(name))
            server = [name === 'route' ? '' : name.toUpperCase()];
          else if (lang === 'rust' && name === 'route' && hasSecondArg) {
            const m: string[] = [];
            for (let k = lit.last + 2; k < end && k < lit.last + 200 && c.work-- > 0; k++)
              if (
                isI(t, k) &&
                ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'].includes(tok(t, k)) &&
                isP(t, k + 1, '(')
              )
                m.push(tok(t, k).toUpperCase());
            server = m.length > 0 ? m : [''];
          } else if (
            (lang === 'java' || lang === 'kotlin') &&
            isP(t, callee.at - 1, '@') &&
            SPRING.has(name)
          )
            server = [SPRING.get(name) as string];
          else if (
            lang === 'go' &&
            GO_HANDLERS.has(name) &&
            hasSecondArg &&
            recv !== 'http' &&
            !(recv === 'http' && /^(Get|Post|Head)$/.test(name))
          ) {
            server = goPat
              ? [goPat[1] as string]
              : HTTP_METHODS.has(name.toUpperCase()) && name !== 'Handle'
                ? [name.toUpperCase()]
                : [''];
          } else if (lang === 'go' && (name === 'HandleFunc' || name === 'Handle') && hasSecondArg)
            server = goPat ? [goPat[1] as string] : [''];
          else if (
            lang === 'js' &&
            ROUTE_CALLS.has(name) &&
            hasSecondArg &&
            recv !== null &&
            SERVER_RECEIVERS.has(recv)
          )
            server = [
              name === 'all' || name === 'route'
                ? ''
                : name === 'del'
                  ? 'DELETE'
                  : name.toUpperCase(),
            ];
          else if (
            (lang === 'js' || lang === 'py' || lang === 'go') &&
            (name === 'ws' || name === 'websocket') &&
            (hasSecondArg || decorated) &&
            (decorated || (recv !== null && (SERVER_RECEIVERS.has(recv) || WS_RECEIVERS.has(recv))))
          )
            server = ['WS'];
        }
        if (
          server &&
          lang === 'go' &&
          server.length === 1 &&
          server[0] === '' &&
          end > 0 &&
          isP(t, end + 1, '.') &&
          isI(t, end + 2, 'Methods') &&
          isP(t, end + 3, '(')
        ) {
          // gorilla/mux: `r.HandleFunc("/x", h).Methods(http.MethodGet, "POST")`.
          const m: string[] = [];
          for (let k = end + 4; k < t.n && k < end + 40 && !isP(t, k, ')') && c.work-- > 0; k++) {
            const v =
              t.kind[k] === T.Str
                ? tok(t, k).toUpperCase()
                : isI(t, k) && tok(t, k).startsWith('Method')
                  ? tok(t, k).slice(6).toUpperCase()
                  : '';
            if (HTTP_METHODS.has(v)) m.push(v);
          }
          if (m.length > 0) server = m;
        }
        if (server) {
          for (const m of server) ep('provide', m === '' ? null : m);
        } else if (
          p >= 0 &&
          callee &&
          !NOT_HTTP.has(callee.name) &&
          !UNKNOWN_HOST.test(raw) &&
          (firstArg || isP(t, i - 1, ',')) &&
          (route !== '/' ||
            /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw) ||
            HTTP_METHODS.has(callee.name.toUpperCase()))
        ) {
          // A client call: the path is an argument of a call.
          let method: string | null = null;
          const lower = callee.name.toLowerCase();
          if (HTTP_METHODS.has(callee.name.toUpperCase()) && callee.name !== 'Options')
            method = callee.name.toUpperCase();
          if (
            !method &&
            isP(t, i - 1, ',') &&
            t.kind[i - 2] === T.Str &&
            HTTP_METHODS.has(tok(t, i - 2).toUpperCase())
          )
            method = tok(t, i - 2).toUpperCase();
          if (!method) method = methodOption(t, p, end, c);
          if (!method && (lower === 'fetch' || lower === 'eventsource')) method = 'GET';
          if (!method && lower === 'websocket') method = 'WS';
          ep('use', method);
        }
      }
    }
  }
  if (
    sseEventFieldLine > 0 &&
    sseDataFieldLine > 0 &&
    Math.abs(sseEventFieldLine - sseDataFieldLine) <= 12
  ) {
    push(c, {
      kind: 'bridge',
      role: 'use',
      key: 'sse:event-stream',
      line: sseEventFieldLine,
      text: 'sse:event-stream',
    });
  }
  for (const e of commands) {
    e.registered = registered.has(e.text);
    c.out.push(e);
  }
  // A `generate_handler!` in another file of the same source registers by name; see `extractLinks`.
  if (registered.size > 0) (c as FileCtx & { registered?: Set<string> }).registered = registered;
}

/** Generated code (protobuf and gRPC stubs, generated folders) declares both sides of every service. */
export function isGeneratedPath(path: string): boolean {
  return /\.pb\.(go|cc|h|swift)$|_pb2(_grpc)?\.pyi?$|_grpc\.pb\.|\.pb\.gw\.go$|_pb\.(js|d\.ts)$|_grpc_pb\.(js|d\.ts)$|Grpc\.cs$|\.g\.cs$|(^|\/)genproto\//.test(
    path,
  );
}
const GENERATED_HEADER =
  /Code generated .{0,80}DO NOT EDIT|@generated|Generated by the protocol buffer compiler|DO NOT EDIT/;

/** `.proto` files: `service X {` declares a gRPC service (lexed as the C family). */
function scanProto(c: FileCtx): void {
  const { t } = c;
  for (let i = 0; i < t.n; i++) {
    if (isI(t, i, 'service') && isI(t, i + 1) && isP(t, i + 2, '{') && t.bol[i] === 1) {
      const name = tok(t, i + 1);
      if (/^[A-Z][A-Za-z0-9_]{0,79}$/.test(name))
        push(c, {
          kind: 'interface',
          role: 'provide',
          key: `grpc:${name}`,
          line: t.line[i + 1] as number,
          text: name,
          group: 'proto',
        });
    }
  }
}

/** Bytes the kept manifest data of one source may hold (auditor-4 N5); past it, `partial`. */
export const MAX_MANIFEST_DATA = 4 * 1024 * 1024;
function declBytes(d: PackageDecl): number {
  let n = 400 + d.name.length + (d.version?.length ?? 0) + d.dir.length + d.manifest.length;
  for (const x of d.importNames) n += 24 + x.length;
  for (const [k, v] of d.deps) n += 80 + k.length + v.length;
  for (const x of d.exports ?? []) n += 24 + x.length;
  return n;
}

/** Endpoints and packages of one source at one commit. */
export function extractLinks(
  sourceId: string,
  snapshot: SnapshotLike,
  options: ExtractOptions = {},
): SourceLinks {
  const steps = extractSteps(sourceId, snapshot, options);
  for (let r = steps.next(); ; r = steps.next()) if (r.done) return r.value;
}

/**
 * The same, yielding to the event loop every `sliceMs` (between files and manifests), for the warm
 * path. An aborted signal ends it at the next step with `partial` set.
 */
export async function extractLinksAsync(
  sourceId: string,
  snapshot: SnapshotLike,
  options: ExtractOptions = {},
  signal?: AbortSignal,
  sliceMs = 8,
): Promise<SourceLinks> {
  const stop = { now: false };
  const steps = extractSteps(sourceId, snapshot, options, stop);
  let since = performance.now();
  for (let r = steps.next(); ; r = steps.next()) {
    if (r.done) return r.value;
    if (signal?.aborted) stop.now = true;
    if (performance.now() - since >= sliceMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      since = performance.now();
    }
  }
}

/**
 * Extracts endpoints and packages over a sanitized live working-tree overlay on top of
 * `baseSnapshot`, enforcing exact `working-tree.ts` redaction and confinement parity without
 * mutating `baseSnapshot`.
 */
export function extractLinksWithOverlay(
  sourceId: string,
  baseSnapshot: SnapshotLike,
  overlay: WorkingTreeOverlaySource | VfsOverlay | SanitizedVfsOverlay | null | undefined,
  options: ExtractOptions = {},
): SourceLinks {
  if (!overlay) return extractLinks(sourceId, baseSnapshot, options);
  let plain: VfsOverlay | SanitizedVfsOverlay;
  if ('exportVfsOverlay' in overlay && typeof overlay.exportVfsOverlay === 'function') {
    const exp = overlay.exportVfsOverlay();
    if (!exp.dirty) return extractLinks(sourceId, baseSnapshot, options);
    plain = { overrides: exp.overrides, deleted: exp.deleted };
  } else {
    plain = overlay as VfsOverlay | SanitizedVfsOverlay;
  }
  const basePaths = new Set(baseSnapshot.manifest.files.map((f) => f.path));
  const sanitized = sanitizeVfsOverlay(plain, basePaths);
  if (!sanitized.dirty) return extractLinks(sourceId, baseSnapshot, options);
  const overlaid = overlaidSnapshotReader(baseSnapshot, sanitized);
  const res = extractLinks(sourceId, { commit: baseSnapshot.commit, ...overlaid }, options);
  res.isWorkingTree = true;
  res.overlayFingerprint = sanitized.fingerprint;
  return res;
}

/**
 * Incrementally extracts links for `targetSnapshot` by reusing `refLinks` for every file whose
 * content hash (`sha256`) and size match `refSnapshot`, scanning only added or modified files.
 * Falls back to full `extractLinks` (backed by the bounded per-file hash cache) when manifests or
 * Rust Tauri registration files change or when the delta exceeds 250 files.
 */
export function extractLinksWithSnapshotDiff(
  sourceId: string,
  refSnapshot: SnapshotLike,
  refLinks: SourceLinks,
  targetSnapshot: SnapshotLike,
  options: ExtractOptions = {},
): SourceLinks {
  const refByPath = new Map<string, { sha256?: string; size?: number }>();
  for (const f of refSnapshot.manifest.files) refByPath.set(f.path, f);

  const changedFiles: Array<{ path: string; size?: number; sha256?: string }> = [];
  const changedPaths = new Set<string>();
  const targetPaths = new Set<string>();
  for (const f of targetSnapshot.manifest.files) {
    targetPaths.add(f.path);
    const prev = refByPath.get(f.path);
    if (!prev || !prev.sha256 || !f.sha256 || prev.sha256 !== f.sha256 || prev.size !== f.size) {
      changedFiles.push(f);
      changedPaths.add(f.path);
    }
  }
  const deletedPaths = new Set<string>();
  for (const p of refByPath.keys()) {
    if (!targetPaths.has(p)) deletedPaths.add(p);
  }
  if (changedFiles.length === 0 && deletedPaths.size === 0) {
    return { ...refLinks, commit: targetSnapshot.commit };
  }

  const manifestAddedOrDeleted =
    changedFiles.some((f) => manifestKind(f.path) !== null && !refByPath.has(f.path)) ||
    [...deletedPaths].some((p) => manifestKind(p) !== null);
  const changedManifestFiles = changedFiles.filter(
    (f) =>
      manifestKind(f.path) !== null &&
      !/(^|\/)(node_modules|vendor|target|dist|build)\//.test(f.path) &&
      (f.size === undefined || f.size <= 256 * 1024),
  );
  const hasTauriDelta =
    refLinks.endpoints.some((e) => e.kind === 'bridge' && e.key.startsWith('tauri:')) &&
    (changedFiles.some((f) => f.path.endsWith('.rs')) ||
      [...deletedPaths].some((p) => p.endsWith('.rs')));

  if (refLinks.stats.partial || manifestAddedOrDeleted || changedFiles.length > 500) {
    return extractLinks(sourceId, targetSnapshot, options);
  }

  const t0 = Date.now();
  const changedManifestSet = new Set(changedManifestFiles.map((f) => f.path));
  const nextPackages: PackageDecl[] = [];
  for (const p of refLinks.packages) {
    if (!changedManifestSet.has(p.manifest)) {
      nextPackages.push(clonePackageDecl(p));
    }
  }
  for (const mf of changedManifestFiles) {
    const r = targetSnapshot.read(mf.path);
    const d = r ? readManifest(mf.path, r.text) : null;
    if (d) nextPackages.push(d);
  }

  // If Rust Tauri files changed, include unchanged `.rs` files in `miniFiles` (served via
  // `SHARED_LINK_FILE_CACHE` in < 1 ms) so `tauri:` `registered` status stays 100% exact.
  const reextractPaths = new Set<string>(changedPaths);
  const miniFiles = [...changedFiles];
  if (hasTauriDelta) {
    for (const f of targetSnapshot.manifest.files) {
      if (f.path.endsWith('.rs') && !reextractPaths.has(f.path)) {
        reextractPaths.add(f.path);
        miniFiles.push(f);
      }
    }
  }

  const keptEndpoints: Endpoint[] = [];
  for (const ep of refLinks.endpoints) {
    if (!reextractPaths.has(ep.path) && !deletedPaths.has(ep.path)) {
      keptEndpoints.push(cloneEndpoint(ep));
    }
  }

  const manifestPaths = new Set(nextPackages.map((p) => p.manifest));
  for (const f of targetSnapshot.manifest.files) {
    if (manifestPaths.has(f.path) && !reextractPaths.has(f.path)) {
      miniFiles.push(f);
    }
  }
  const deltaLinks = extractLinks(
    sourceId,
    {
      commit: targetSnapshot.commit,
      manifest: { files: miniFiles },
      read: (p) => targetSnapshot.read(p),
    },
    options,
  );
  const maxEndpoints = options.maxEndpoints ?? DEFAULTS.maxEndpoints;
  let dropped = 0;
  let partial = deltaLinks.stats.partial;
  for (const ep of deltaLinks.endpoints) {
    if (!reextractPaths.has(ep.path)) continue;
    if (keptEndpoints.length >= maxEndpoints) {
      dropped++;
      partial = true;
    } else {
      keptEndpoints.push(ep);
    }
  }

  return {
    sourceId,
    commit: targetSnapshot.commit,
    packages: nextPackages,
    endpoints: keptEndpoints,
    stats: {
      files: targetSnapshot.manifest.files.length,
      lexed: deltaLinks.stats.lexed,
      endpoints: keptEndpoints.length,
      ms: Date.now() - t0,
      partial,
      dropped,
      repeats: deltaLinks.stats.repeats,
    },
  };
}

function* extractSteps(
  sourceId: string,
  snapshot: SnapshotLike,
  options: ExtractOptions,
  stop: { now: boolean } = { now: false },
): Generator<void, SourceLinks, void> {
  const o = { ...DEFAULTS, ...options };
  const explicitCache = o.fileCache;
  const fileCache = explicitCache ?? SHARED_LINK_FILE_CACHE;
  const requireHexSha = !explicitCache;
  const safeShaOf = (raw?: string): string | null => {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    return !requireHexSha || HEX64_SHA_RE.test(raw) ? raw : null;
  };
  const t0 = Date.now();
  const packages: PackageDecl[] = [];
  const endpoints: Endpoint[] = [];
  let files = 0;
  let lexed = 0;
  let cachedFiles = 0;
  let partial = false;
  let dropped = 0;
  let repeats = 0;
  let manifestBytes = 0;
  const all = snapshot.manifest.files;
  const deadline = t0 + o.deadlineMs;
  for (const f of all) {
    if (packages.length >= 1_000 || manifestBytes > MAX_MANIFEST_DATA) {
      partial = true;
      break;
    }
    yield;
    if (Date.now() > deadline || stop.now) {
      partial = true;
      break;
    }
    if (
      manifestKind(f.path) === null ||
      /(^|\/)(node_modules|vendor|target|dist|build)\//.test(f.path)
    )
      continue;
    if (f.size !== undefined && f.size > 256 * 1024) continue;
    const sha = safeShaOf(f.sha256);
    if (fileCache && sha) {
      const hit = fileCache.getManifest(f.path, sha);
      if (hit.hit) {
        cachedFiles++;
        if (hit.value) {
          packages.push(hit.value);
          manifestBytes += declBytes(hit.value);
        }
        continue;
      }
    }
    const r = snapshot.read(f.path);
    const d = r ? readManifest(f.path, r.text) : null;
    if (fileCache && sha && r) fileCache.setManifest(f.path, sha, d);
    if (d) {
      packages.push(d);
      manifestBytes += declBytes(d);
    }
  }
  const dirs = [...new Set(packages.map((p) => p.dir))].sort((a, b) => b.length - a.length);
  const ownerOf = (path: string) => dirs.find((d) => d === '' || path.startsWith(d + '/')) ?? '';
  const registered = new Set<string>();
  for (const f of all) {
    yield;
    if (files >= o.maxFiles || Date.now() > deadline || stop.now) {
      partial = true;
      break;
    }
    files++;
    const sha = safeShaOf(f.sha256);
    if (isDeployPath(f.path) || isEnvConfigPath(f.path)) {
      const envConfig = !isDeployPath(f.path);
      // Kubernetes, Compose, and safe env template/config manifests (unit 5 + key-only env templates):
      // read by lines, at most 256 KB. Never reads `.env` or secret values.
      if (
        (f.size !== undefined && f.size > 256 * 1024) ||
        isGeneratedPath(f.path) ||
        (!o.tests && DEPLOY_FIXTURE.test(f.path))
      )
        continue;
      if (fileCache && sha) {
        const hit = fileCache.getDeploy(f.path, sha);
        if (hit.hit) {
          cachedFiles++;
          lexed++;
          repeats += hit.repeats;
          for (const e of hit.endpoints) {
            if (endpoints.length >= o.maxEndpoints) {
              dropped++;
              partial = true;
            } else endpoints.push(e);
          }
          continue;
        }
      }
      const r = snapshot.read(f.path);
      if (!r || r.text.length > 256 * 1024) continue;
      lexed++;
      const c = {
        path: f.path,
        out: [],
        seenPeer: new Set(),
        sites: new Map(),
        repeats: 0,
      } as unknown as FileCtx;
      const found = envConfig ? scanEnvConfig(f.path, r.text) : scanDeploy(f.path, r.text);
      for (const e of found) push(c, e);
      if (fileCache && sha) fileCache.setDeploy(f.path, sha, c.out, c.repeats);
      repeats += c.repeats;
      for (const e of c.out) {
        if (endpoints.length >= o.maxEndpoints) {
          dropped++;
          partial = true;
        } else endpoints.push(e);
      }
      continue;
    }
    const proto = f.path.endsWith('.proto');
    const lang = proto ? 'c' : langOf(f.path);
    if (lang === null || (!o.tests && isTestPath(f.path)) || isGeneratedPath(f.path)) continue;
    if (f.size !== undefined && f.size > o.maxFileBytes) continue;
    const owner = ownerOf(f.path);
    if (fileCache && sha) {
      const hit = fileCache.getSource(f.path, sha, owner, o.maxTokensPerFile);
      if (hit.hit) {
        cachedFiles++;
        if (hit.skipped) continue;
        lexed++;
        for (const n of hit.registered) registered.add(n);
        repeats += hit.repeats;
        for (const e of hit.endpoints) {
          if (endpoints.length >= o.maxEndpoints) {
            dropped++;
            partial = true;
          } else endpoints.push(e);
        }
        continue;
      }
    }
    const r = snapshot.read(f.path);
    if (!r || r.text.length > o.maxFileBytes || GENERATED_HEADER.test(r.text.slice(0, 2_000))) {
      if (fileCache && sha && r) {
        fileCache.setSource(f.path, sha, owner, o.maxTokensPerFile, {
          endpoints: [],
          registered: [],
          repeats: 0,
          skipped: true,
        });
      }
      continue;
    }
    const t = lex(r.text, lang, o.maxTokensPerFile);
    lexed++;
    const c: FileCtx & { registered?: Set<string> } = {
      path: f.path,
      lang,
      t,
      owner,
      out: [],
      seenPeer: new Set(),
      sites: new Map(),
      repeats: 0,
      // Not `prototype`, `protocol` or `__proto__`, which any code can hold.
      grpc: /grpc|tonic|(?<!__)proto(?!type|col)/i.test(r.text),
      tauri: /tauri|__TAURI__/i.test(r.text),
      work: 4 * t.n + 10_000,
      deadline,
    };
    if (proto) scanProto(c);
    else scanFile(c);
    if (c.timedOut) partial = true;
    const regList = c.registered ? [...c.registered] : [];
    if (c.registered) for (const n of c.registered) registered.add(n);
    if (fileCache && sha && !c.timedOut && !stop.now) {
      fileCache.setSource(f.path, sha, owner, o.maxTokensPerFile, {
        endpoints: c.out,
        registered: regList,
        repeats: c.repeats,
        skipped: false,
      });
    }
    repeats += c.repeats;
    for (const e of c.out) {
      if (endpoints.length >= o.maxEndpoints) {
        dropped++;
        partial = true;
      } else endpoints.push(e);
    }
    if (c.timedOut) break;
  }
  for (const e of endpoints)
    if (e.kind === 'bridge' && e.role === 'provide' && e.key.startsWith('tauri:'))
      e.registered = registered.has(e.text);
  return {
    sourceId,
    commit: snapshot.commit,
    packages,
    endpoints,
    stats: {
      files,
      lexed,
      endpoints: endpoints.length,
      ms: Date.now() - t0,
      partial,
      dropped,
      repeats,
      ...(explicitCache ? { cachedFiles } : {}),
    },
  };
}
