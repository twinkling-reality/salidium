/**
 * Looks for untrusted input that reaches a dangerous call: a request, a message or the command line
 * (`http`, `ipc`, `cli`) that goes into `sql`, `shell`, `fs-path`, `raw-html`, `ssrf`,
 * `dynamic-exec` or `open-redirect`.
 *
 * This is a search for known names, not a proof. It splits a function into statements with braces and
 * indentation, not with a compiler, and follows a value by the names it gets:
 * - by field (`obj.raw` is tainted, `obj.safe` is not), through assignments and destructuring;
 * - past checks with an early return, in the branch they hold for, and twice through a loop;
 * - into the functions that are called and back, over the edges of `SymbolIndex` or `PreciseIndex`.
 * So it can miss a flow, and `summary.scope` says so in every answer.
 *
 * Limits: lines, depth, nodes and calls have hard caps, nothing here loads TypeScript, and tests,
 * excluded paths and files that may hold secrets are left out.
 */
import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  inPrefixes,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from '@salidium/views';
import { scriptParts } from '../links/import-map.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { NotRead } from '../review/notRead.ts';
import { scanFile } from '../symbols/scan.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { hostIsFixed, leadingValue, looksAtAddress } from './addresses.ts';
import { isAnswer } from './answers.ts';
import {
  bodyBehind,
  countDelimBalance,
  extractCallArgs,
  findMatchingDelim,
  splitStatements,
} from './call-text.ts';
import {
  checkedFields,
  defaultExport,
  type Given,
  givenByExtractors,
  givenByNest,
  givenByNext,
  goPathParts,
  goRequestReads,
  isController,
  isExtractor,
  mayBeGiven,
  writtenParams,
} from './frameworks.ts';
import {
  goHandlersIn,
  type Handler,
  handlersIn,
  mayHoldRoutes,
  routeParams,
  shellCallsIn,
  signatureEnd,
} from './handlers.ts';

export type DataflowSourceKind = 'http' | 'ipc' | 'cli';
export type DataflowSinkKind =
  | 'sql'
  | 'shell'
  | 'fs-path'
  | 'raw-html'
  | 'ssrf'
  | 'dynamic-exec'
  | 'open-redirect';
export type DataflowSeverity = 'high' | 'medium';

export interface DataflowTraceStep {
  readonly role: 'source' | 'assign' | 'call' | 'sink';
  readonly symbol: string;
  readonly detail: string;
  readonly loc: Loc;
}

export interface DataflowFinding {
  readonly id: string;
  readonly sourceKind: DataflowSourceKind;
  readonly sinkKind: DataflowSinkKind;
  readonly severity: DataflowSeverity;
  readonly backend: 'compiler' | 'syntax';
  readonly confidence: 'high' | 'medium';
  readonly title: string;
  readonly detail: string;
  readonly path: string;
  readonly subsystem: string;
  readonly sourceLoc: Loc;
  readonly sinkLoc: Loc;
  readonly hopCount: number;
  readonly trace: readonly DataflowTraceStep[];
}

export interface BoundaryDataflowSummary {
  readonly filesAnalyzed: number;
  /** Code files beyond `maxFiles`: nothing is known about them. */
  readonly filesNotRead: number;
  /** Everything that was found. `findings` holds the first ones, the serious ones before the rest. */
  readonly totalFindings: number;
  readonly notShown: number;
  readonly bySeverity: Record<DataflowSeverity, number>;
  readonly sanitizedFlowsRecognized: number;
  readonly bySink: Record<DataflowSinkKind, number>;
  readonly bySource: Record<DataflowSourceKind, number>;
  readonly compilerBacked: boolean;
  /** What this search knows, in sentences: nothing found is no proof. */
  readonly scope: string;
}

export interface BoundaryDataflowReport {
  readonly sourceId: string;
  readonly commit: string;
  readonly summary: BoundaryDataflowSummary;
  readonly findings: readonly DataflowFinding[];
  /** The files in `targetPaths` that were not searched, or not to their end. */
  readonly notRead: readonly NotRead[];
  readonly elapsedMs: number;
}

export interface AnalyzeBoundaryDataflowInput {
  readonly sourceId: string;
  readonly snapshot: OpenSnapshot;
  readonly symbols?: SymbolIndex | null;
  readonly precise?: PreciseIndex | null;
  /** Optional explicit file subset to analyze as roots (e.g., changed files in ChangeReview). */
  readonly targetPaths?: readonly string[];
  readonly prefixes?: readonly string[];
  readonly archDepth?: number;
  readonly maxHops?: number;
  readonly maxFindings?: number;
  readonly maxFiles?: number;
  readonly scrubRoots?: readonly string[];
}

const CODE_EXTENSIONS = new Set<string>([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  // Of these the scripts only.
  '.vue',
  '.svelte',
]);

/** Languages with code that this search does not read. */
const OTHER_CODE_RE =
  /\.(?:astro|java|kt|kts|cs|php|rb|swift|scala|c|cc|cpp|cxx|h|hpp|m|mm|ex|exs|dart|lua|pl|sh)$/i;

const SCRIPT_IN_TAGS = /\.(?:vue|svelte)$/i;
/** The template of a Vue or a Svelte file writes a value as HTML. */
const TEMPLATE_HTML_RE = /\sv-html\s*=|\{@html\s/;

function scopeText(otherFiles: number, filesNotRead: number, inPart: number): string {
  const out = [
    'Salidium looks for the usual ways to read a request, a message or the command line in JavaScript, TypeScript, Python, Go and Rust, and follows each value by its name. It can miss a flow.',
  ];
  if (otherFiles > 0) {
    out.push(
      otherFiles === 1
        ? '1 file in another language was not read.'
        : `${otherFiles} files in other languages were not read.`,
    );
  }
  if (inPart > 0)
    out.push(
      `${inPart} changed ${inPart === 1 ? 'file was' : 'files were'} not searched to the end.`,
    );
  if (filesNotRead > 0) {
    out.push(
      `${filesNotRead} more ${filesNotRead === 1 ? 'file was' : 'files were'} left out, because there are too many.`,
    );
  }
  return out.join(' ');
}

const DEFAULT_MAX_HOPS = 4;
const HARD_MAX_HOPS = 6;
const DEFAULT_MAX_FINDINGS = 60;
const HARD_MAX_FINDINGS = 150;
/** Flows of one severity that are kept to sort them. More than these are counted only. */
const MAX_KEPT_FINDINGS = 5_000;
const DEFAULT_MAX_FILES = 1_500;
const HARD_MAX_FILES = 4_000;
/** The longest line that is taken apart, and the longest statement that is followed. */
const MAX_LINE_CHARS = 10_000;
const MAX_STATEMENT_CHARS = 1_024;
const MAX_BLOCK_DEPTH = 24;
/** Statements of one function. */
const MAX_AST_NODES = 20_000;
const MAX_TAINTED_VARS = 128;
const MAX_RETURN_SUMMARY_DEPTH = 3;

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACCESS_PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,2}$/;
const SQL_VERB_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE)\b/i;

/** `os.path.splitext(name)[1]`, which ends before a `/`. */
const FILE_ENDING_RE =
  /(?<![\w$.])(?:os\.path\.splitext\([^()]*\)\[-?1\]|path\.extname\([^()]*\)|filepath\.Ext\([^()]*\))/g;

/** `let sql = 'SELECT ...'`, with the name. */
const SQL_BEGINS_RE =
  /(?<![\w$.])([A-Za-z_]\w*)\s*(?::\s*\w+\s*)?:?=\s*\(?\s*[frbu]{0,2}["'`]{1,3}\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE|ALTER|CREATE|DROP)\b/gi;

const UNIVERSAL_SANITIZER_RE =
  /(?:(?:Number|parseInt|parseFloat|BigInt|Math\.floor|Math\.trunc|Boolean|(?<![A-Za-z0-9$])(?:int|float)|strconv\.Atoi|strconv\.ParseInt|strconv\.ParseUint)\(|\.parse::<|[Ss]anitize|[Vv]alidate|assertSafe|isSafe|ALLOWLIST|ALLOWED_)/;

const FS_SANITIZER_RE =
  /(?:(?:safeRelPath|checkRepoRoot|confinePath|resolveSafePath|safe_join|secure_filename|basename|(?:file)?path\.Base|filepath\.IsLocal|fs\.ValidPath|SecureJoin)\(|file_name\(\)|(?:file)?path\.Clean\(\s*"\/"\s*\+)/;

const HTML_SANITIZER_RE =
  /(?:(?:escapeHtml|escapeHTML|DOMPurify\.sanitize|sanitizeHtml|encodeURIComponent|html\.escape|html\.EscapeString|bleach\.clean)\()/;

const SHELL_SANITIZER_RE = /(?:(?:shellEscape|shlex\.quote|quoteShell)\()/;

const SSRF_SANITIZER_RE =
  /(?:(?:isAllowedHost|isAllowedOrigin|validateUrl|assertSafeUrl|parseSafeUrl|checkHostOrigin)\(|ALLOWED_HOSTS|ALLOWED_ORIGINS)/;

/** A value whose signature is checked was made by the server itself. */
const SIGNED_RE = /\.(?:unsign|decrypt|get_signed_cookie)\(/;

const FAST_GUARD_COND_RE =
  /(?:isSafe|isValid|isAllowed|isPermitted|validate|assertSafe|assertAllowed|checkSafe|safeRelPath|checkRepoRoot|confinePath|resolveSafePath|basename|filepath\.(?:Base|IsLocal)|fs\.ValidPath|HasPrefix\(|file_name|ALLOWED_|ALLOWLIST|startsWith\(|includes\(|contains\(|\.test\(|\.has\(|Number\.is|re\.(?:full)?match|compare_digest\(|\bin\b|\.\.)/;

/*
 * The marks below are whole names. `ev.data` is not in `prev.data`, and `rm(` is not in `Form(`.
 * An underscore may stand before a request, as in `_req` and `flask_request`, and a request may go on
 * after them, as in `request.query_params`.
 */
const REQ_FIELD_RE =
  /(?<![A-Za-z0-9$])req\.(?:body|query|params|headers|url|(?:param|json|formData|parseBody)\()/;
/** The context of Koa. `ctx.query(` is a question to a database. */
const CTX_FIELD_RE = /(?<![\w$.])ctx\.(?:query|querystring|params|headers)(?![\w$]|\s*\()/;
const REQUEST_FIELD_RE =
  /(?<![A-Za-z0-9$])request\.(?:body|query|params|headers|args|form|json|get_json|values|GET|POST)/;
/** What only Flask and Django REST have. In JavaScript `request.data` is what a client sends. */
const PY_REQUEST_RE = /(?<![A-Za-z0-9$])request\.(?:data|get_data|files|cookies)(?!\w)/;
const GO_REQUEST_RE = /(?<![\w$])r\.(?:URL\.Query|FormValue|PostFormValue|Header\.Get)\(/;
const MESSAGE_RE =
  /(?<![\w$])(?:ipcMain\.|(?:ev|event)\.data(?![\w$])|addEventListener\(['"]message['"])/;

function hasReqHttpField(s: string): boolean {
  return (
    (s.includes('req.') && REQ_FIELD_RE.test(s)) || (s.includes('ctx.') && CTX_FIELD_RE.test(s))
  );
}

function hasRequestHttpField(s: string): boolean {
  return s.includes('request.') && REQUEST_FIELD_RE.test(s);
}

const ANY_SINK_LINE_RE =
  /(?:\.(?:innerHTML|outerHTML|query\(|execute\(|exec\(|prepare\()|dangerouslySetInnerHTML|document\.write\(|mark_safe\(|template\.HTML\(|res\.(?:send|end)\(|(?:execSync|child_process\.exec|os\.(?:system|popen|ReadFile|Open|WriteFile|Remove|RemoveAll)|subprocess\.(?:run|Popen|call)|exec\.Command|Command::new|spawn(?:Sync)?|exec)\(|(?:db|sqlite)\.(?:run|all|get)\(|(?:sql|Prisma|knex|trx|objects|db)\.raw\(|sql\.unsafe\(|(?:res|response|reply|ctx|c)\.redirect\(|(?:whereRaw|RawSQL|\$(?:query|execute)RawUnsafe)\(|cursor\.execute\(|(?:db|tx)\.(?:Query|QueryRow|Exec)(?:Context)?\(|db\.Raw\(|sqlx::query\(|(?:readFile|writeFile|appendFile|unlink|rm)(?:Sync)?\(|create(?:Read|Write)Stream\(|openSync\(|fs::(?:read|read_to_string|write|remove_file)\(|File::open\(|(?:fetch|axios(?:\.(?:get|post|put|delete|patch|request))?|https?\.(?:request|get)|undici\.request|got|reqwest::get|urllib\.request\.urlopen|requests\.(?:get|post|put|delete|request)|http\.(?:Get|Post|NewRequest))\(|(?:[pP]ickle|dill)\.loads?\(|(?:eval|Function|vm\.(?:runInNewContext|runInThisContext|runInContext|compileFunction|Script))\()/;

const FS_SINK_CALLS = [
  'readFile(',
  'readFileSync(',
  'writeFile(',
  'writeFileSync(',
  'appendFile(',
  'appendFileSync(',
  'unlink(',
  'unlinkSync(',
  'rm(',
  'rmSync(',
  'createReadStream(',
  'createWriteStream(',
  'openSync(',
  'os.ReadFile(',
  'os.Open(',
  'os.WriteFile(',
  'os.Remove(',
  'os.RemoveAll(',
  'fs::read(',
  'fs::read_to_string(',
  'fs::write(',
  'fs::remove_file(',
  'File::open(',
];

const SQL_SINK_CALLS = [
  '.query(',
  '.execute(',
  '.exec(',
  '.prepare(',
  'db.run(',
  'db.all(',
  'db.get(',
  'sqlite.run(',
  'sqlite.all(',
  'sqlite.get(',
  'sql.raw(',
  'sql.unsafe(',
  'Prisma.raw(',
  '$queryRawUnsafe(',
  '$executeRawUnsafe(',
  'knex.raw(',
  'trx.raw(',
  'db.raw(',
  '.whereRaw(',
  '.objects.raw(',
  'RawSQL(',
  'cursor.execute(',
  'db.Query(',
  'db.QueryContext(',
  'db.QueryRow(',
  'db.QueryRowContext(',
  'db.Exec(',
  'db.ExecContext(',
  'db.Raw(',
  'tx.Query(',
  'tx.QueryContext(',
  'tx.QueryRow(',
  'tx.QueryRowContext(',
  'tx.Exec(',
  'tx.ExecContext(',
  'sqlx::query(',
];

/** `user:7` is the key of a store and no SQL. */
const STORE_KEY_RE = /^["'`][\w-]+[:/]/;

const GO_CONTEXT_ARG_RE = /^(?:ctx|\w+\.ctx|context\.\w+\(\)|[\w.()]+\.Context\(\))$/;

const HTML_SINK_CALLS = ['document.write(', 'mark_safe(', 'template.HTML('];
const HTML_ANSWER_CALLS = ['res.send(', 'res.end('];
const REDIRECT_CALLS = [
  'res.redirect(',
  'response.redirect(',
  'reply.redirect(',
  'ctx.redirect(',
  'c.redirect(',
];

const SHELL_SINK_CALLS = [
  'execSync(',
  'child_process.exec(',
  'os.system(',
  'os.popen(',
  'subprocess.run(',
  'subprocess.Popen(',
  'subprocess.call(',
  'exec.Command(',
  'Command::new(',
];

const SSRF_SINK_CALLS: ReadonlyArray<{ readonly marker: string; readonly argIndex: number }> = [
  { marker: 'fetch(', argIndex: 0 },
  { marker: 'axios(', argIndex: 0 },
  { marker: 'axios.get(', argIndex: 0 },
  { marker: 'axios.post(', argIndex: 0 },
  { marker: 'axios.put(', argIndex: 0 },
  { marker: 'axios.delete(', argIndex: 0 },
  { marker: 'axios.patch(', argIndex: 0 },
  { marker: 'axios.request(', argIndex: 0 },
  { marker: 'http.request(', argIndex: 0 },
  { marker: 'https.request(', argIndex: 0 },
  { marker: 'http.get(', argIndex: 0 },
  { marker: 'https.get(', argIndex: 0 },
  { marker: 'undici.request(', argIndex: 0 },
  { marker: 'reqwest::get(', argIndex: 0 },
  { marker: 'urllib.request.urlopen(', argIndex: 0 },
  { marker: 'requests.get(', argIndex: 0 },
  { marker: 'requests.post(', argIndex: 0 },
  { marker: 'requests.put(', argIndex: 0 },
  { marker: 'requests.delete(', argIndex: 0 },
  { marker: 'requests.request(', argIndex: 1 },
  { marker: 'http.Get(', argIndex: 0 },
  { marker: 'http.Post(', argIndex: 0 },
  { marker: 'http.NewRequest(', argIndex: 1 },
];

const DYNAMIC_EXEC_MARKERS = [
  'vm.runInNewContext(',
  'vm.runInThisContext(',
  'vm.runInContext(',
  'vm.compileFunction(',
  'new vm.Script(',
  'new Function(',
];

const BUILTIN_CALLEE_NAMES = new Set<string>([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'function',
  'typeof',
  'new',
  'from',
  'of',
  'get',
  'set',
  'has',
  'add',
  'delete',
  'clear',
  'push',
  'pop',
  'shift',
  'unshift',
  'slice',
  'splice',
  'split',
  'join',
  'trim',
  'trimStart',
  'trimEnd',
  'replace',
  'replaceAll',
  'match',
  'matchAll',
  'search',
  'test',
  'exec',
  'toString',
  'valueOf',
  'keys',
  'values',
  'entries',
  'log',
  'warn',
  'error',
  'info',
  'debug',
  'resolve',
  'relative',
  'dirname',
  'basename',
  'extname',
  'normalize',
  'parse',
  'stringify',
  'forEach',
  'map',
  'filter',
  'reduce',
  'find',
  'findIndex',
  'some',
  'every',
  'includes',
  'indexOf',
  'lastIndexOf',
  'startsWith',
  'endsWith',
  'concat',
  'sort',
  'reverse',
  'flat',
  'flatMap',
  'toLowerCase',
  'toUpperCase',
  'padStart',
  'padEnd',
  'charAt',
  'charCodeAt',
  'substr',
  'substring',
  'min',
  'max',
  'floor',
  'ceil',
  'round',
  'abs',
  'now',
  'isArray',
  'assign',
  'freeze',
  'create',
  'String',
  'Number',
  'Boolean',
  'Array',
  'Object',
  'Set',
  'Map',
  'Error',
  'RegExp',
  'Date',
  'URL',
  'Buffer',
  'Uint8Array',
  'Promise',
]);

function subsystemOfPath(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  const dirs = parts.slice(0, -1);
  return dirs.slice(0, Math.min(depth, dirs.length)).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.floor(endLine)));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

function cleanText(raw: string, roots: readonly string[] = []): string {
  return (
    scrubText(raw, roots, 600)
      .replace(/[\u2014\u2013]/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control chars
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/** Strips single-line comments cleanly without catastrophic regex backtracking. */
function stripLineComment(line: string, isPython: boolean): string {
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (isPython && ch === '#') return line.slice(0, i);
      if (!isPython && ch === '/' && line[i + 1] === '/') return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Where `mark`, such as `rm(`, is called in `line`: the name has to be whole, so `Form(` is not it.
 * A mark that begins with a dot is a method of any value. -1 when it is nowhere.
 */
function callIndex(line: string, mark: string): number {
  for (let i = line.indexOf(mark); i >= 0; i = line.indexOf(mark, i + 1)) {
    if (i === 0 || mark[0] === '.') return i;
    const before = line.charCodeAt(i - 1);
    if (!isIdentCharCode(before) && before !== 36 && before < 128) return i;
  }
  return -1;
}

const hasCall = (line: string, mark: string): boolean => callIndex(line, mark) >= 0;

/** The index of the parenthesis that opens the first call of `marks` in `line`, or -1. */
function openOfFirst(line: string, marks: readonly string[]): number {
  for (const mark of marks) {
    const i = callIndex(line, mark);
    if (i >= 0) return i + mark.length - 1;
  }
  return -1;
}

/** The same for a pattern that ends with the parenthesis. */
function openOfMatch(line: string, pattern: RegExp): number {
  const m = pattern.exec(line);
  return m ? m.index + m[0].length - 1 : -1;
}

function isIdentCharCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95;
}

function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

/**
 * Extracts referenced variable & dotted access paths (`obj.raw`, `obj.nested.val`, `x`) from an
 * expression while skipping quoted string literal interiors (except `${...}` JS template
 * expressions and `{...}` Python f-string interpolations). Strictly O(N) linear scan.
 */
function extractAccessPaths(expr: string, isPython = false): string[] {
  const out: string[] = [];
  const len = Math.min(expr.length, MAX_STATEMENT_CHARS);
  const i = 0;
  // `format!("ls {dir}")` in Rust holds names like a formatted text in Python.
  const isRustFormat = !isPython && expr.includes('format!(');

  const scanSlice = (s: string, start: number, end: number): void => {
    let idx = start;
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    let inPyFString = false;
    let tplBraceDepth = 0;

    while (idx < end && out.length < 64) {
      const ch = s.charCodeAt(idx);
      if (ch === 92 && (inSingle || inDouble || inBacktick)) {
        idx += 2;
        continue;
      }
      if (inBacktick) {
        if (ch === 96) {
          inBacktick = false;
          idx++;
          continue;
        }
        if (ch === 36 && idx + 1 < end && s.charCodeAt(idx + 1) === 123) {
          // `${ ... }`
          idx += 2;
          const exprStart = idx;
          let depth = 1;
          while (idx < end && depth > 0) {
            const c2 = s.charCodeAt(idx);
            if (c2 === 123) depth++;
            else if (c2 === 125) depth--;
            idx++;
          }
          scanSlice(s, exprStart, depth === 0 ? idx - 1 : idx);
          continue;
        }
        idx++;
        continue;
      }
      if (inSingle) {
        if (ch === 39) {
          inSingle = false;
          inPyFString = false;
          idx++;
          continue;
        }
        if (inPyFString && ch === 123) {
          if (idx + 1 < end && s.charCodeAt(idx + 1) === 123) {
            idx += 2;
            continue;
          }
          idx++;
          const exprStart = idx;
          let depth = 1;
          while (idx < end && depth > 0) {
            const c2 = s.charCodeAt(idx);
            if (c2 === 123) depth++;
            else if (c2 === 125) depth--;
            idx++;
          }
          scanSlice(s, exprStart, depth === 0 ? idx - 1 : idx);
          continue;
        }
        idx++;
        continue;
      }
      if (inDouble) {
        if (ch === 34) {
          inDouble = false;
          inPyFString = false;
          idx++;
          continue;
        }
        if (inPyFString && ch === 123) {
          if (idx + 1 < end && s.charCodeAt(idx + 1) === 123) {
            idx += 2;
            continue;
          }
          idx++;
          const exprStart = idx;
          let depth = 1;
          while (idx < end && depth > 0) {
            const c2 = s.charCodeAt(idx);
            if (c2 === 123) depth++;
            else if (c2 === 125) depth--;
            idx++;
          }
          scanSlice(s, exprStart, depth === 0 ? idx - 1 : idx);
          continue;
        }
        idx++;
        continue;
      }

      if (ch === 96) {
        inBacktick = true;
        idx++;
        continue;
      }
      if (ch === 39 || ch === 34) {
        const prev = idx > start ? s.charCodeAt(idx - 1) : 0;
        const prev2 = idx > start + 1 ? s.charCodeAt(idx - 2) : 0;
        inPyFString =
          (isRustFormat && ch === 34) ||
          (isPython &&
            (prev === 102 || prev === 70) &&
            (idx === start + 1 || !isIdentCharCode(prev2)));
        if (ch === 39) inSingle = true;
        else inDouble = true;
        idx++;
        continue;
      }
      if (ch === 123) {
        tplBraceDepth++;
        idx++;
        continue;
      }
      if (ch === 125) {
        tplBraceDepth = Math.max(0, tplBraceDepth - 1);
        idx++;
        continue;
      }

      if (isIdentStartCode(ch)) {
        const segStart = idx;
        idx++;
        while (idx < end && isIdentCharCode(s.charCodeAt(idx))) idx++;
        let chainEnd = idx;
        let hops = 0;
        while (hops < 2 && chainEnd < end) {
          let probe = chainEnd;
          if (s.charCodeAt(probe) === 63 && probe + 1 < end && s.charCodeAt(probe + 1) === 46) {
            // Optional chaining `?.`
            probe += 2;
          } else if (s.charCodeAt(probe) === 46) {
            probe += 1;
          } else {
            break;
          }
          if (probe < end && isIdentStartCode(s.charCodeAt(probe))) {
            let k = probe + 1;
            while (k < end && isIdentCharCode(s.charCodeAt(k))) k++;
            chainEnd = k;
            hops++;
          } else {
            break;
          }
        }
        // Skip object literal property keys `key: val` (where `:` follows directly and not `::` or `:=`).
        let after = chainEnd;
        while (after < end && (s.charCodeAt(after) === 32 || s.charCodeAt(after) === 9)) after++;
        const isObjKey =
          tplBraceDepth > 0 &&
          hops === 0 &&
          after < end &&
          s.charCodeAt(after) === 58 &&
          s.charCodeAt(after + 1) !== 58 &&
          s.charCodeAt(after + 1) !== 61;
        if (!isObjKey) {
          const rawPath = s.slice(segStart, chainEnd).replace(/\?\./g, '.');
          out.push(rawPath);
        }
        idx = chainEnd;
        continue;
      }
      idx++;
    }
  };

  scanSlice(expr, i, len);
  return out;
}

function detectDirectSourceKind(expr: string, ext?: string): DataflowSourceKind | null {
  if (expr.length < 7) return null;
  if (ext === '.py') {
    if (hasRequestHttpField(expr) || PY_REQUEST_RE.test(expr)) return 'http';
    if (expr.includes('sys.argv')) return 'cli';
    return null;
  }
  if (ext === '.go') {
    if (GO_REQUEST_RE.test(expr)) return 'http';
    if (expr.includes('os.Args')) return 'cli';
    return null;
  }
  if (ext === '.rs') {
    if (expr.includes('env::args')) return 'cli';
    if (hasReqHttpField(expr) || hasRequestHttpField(expr)) {
      return 'http';
    }
    return null;
  }
  // JS/TS (default): ultra-fast native SIMD `.includes()` checks (zero backtracking alternation regex).
  if (hasReqHttpField(expr) || hasRequestHttpField(expr)) {
    return 'http';
  }
  if (expr.includes('searchParams.get(')) return 'http';
  if (expr.includes('process.argv')) return 'cli';
  if (MESSAGE_RE.test(expr)) return 'ipc';
  if (!ext) {
    if (GO_REQUEST_RE.test(expr)) return 'http';
    if (expr.includes('sys.argv') || expr.includes('os.Args') || expr.includes('env::args')) {
      return 'cli';
    }
  }
  return null;
}

const WHERE_IT_CAME_FROM_RE = /(?:req|request|ctx|c)\.(?:headers|header\(|get\(|url|originalUrl)/;
const SAID_BY_THE_REQUEST_RE =
  /(?:req|request|ctx)\.(?:body|query|querystring|params?|json|formData|parseBody)\b|searchParams/;

/** The address the browser is at or came from. Sent back to it, it goes nowhere else. */
function onlyWhereItCameFrom(expr: string): boolean {
  return WHERE_IT_CAME_FROM_RE.test(expr) && !SAID_BY_THE_REQUEST_RE.test(expr);
}

function hasSanitizerFor(expr: string, sinkKind?: DataflowSinkKind): boolean {
  if (UNIVERSAL_SANITIZER_RE.test(expr)) return true;
  if (sinkKind === 'fs-path' && FS_SANITIZER_RE.test(expr)) return true;
  if (sinkKind === 'raw-html' && HTML_SANITIZER_RE.test(expr)) return true;
  if (sinkKind === 'shell' && SHELL_SANITIZER_RE.test(expr)) return true;
  if (sinkKind === 'ssrf' && SSRF_SANITIZER_RE.test(expr)) return true;
  if (sinkKind === 'dynamic-exec' && SIGNED_RE.test(expr)) return true;
  return false;
}

function hasAnySanitizer(expr: string): boolean {
  return (
    UNIVERSAL_SANITIZER_RE.test(expr) ||
    FS_SANITIZER_RE.test(expr) ||
    HTML_SANITIZER_RE.test(expr) ||
    SHELL_SANITIZER_RE.test(expr) ||
    SSRF_SANITIZER_RE.test(expr)
  );
}

/** The parameters of a function as they are written, from the lines of its signature. */
function signatureArgs(
  lines: readonly string[],
  startLine1: number,
  lastLine1: number,
  isGo: boolean,
): string[] {
  const header = lines
    .slice(startLine1 - 1, Math.max(startLine1 + 1, lastLine1))
    .join(' ')
    .slice(0, 2 * MAX_STATEMENT_CHARS)
    .replace(/^\s*pub\s*\([^()]*\)/, 'pub');
  let openIdx = header.indexOf('(');
  if (isGo && /^\s*func\s*\(/.test(header)) {
    const closeRecv = header.indexOf(')', openIdx + 1);
    if (closeRecv > openIdx) {
      openIdx = header.indexOf('(', closeRecv + 1);
    }
  }
  return openIdx < 0 ? [] : extractCallArgs(header, openIdx);
}

/** Extracts parameter names from a function/method declaration signature line. */
function parseSignatureParams(
  lines: readonly string[],
  startLine1: number,
  lastLine1: number,
  isRust: boolean,
  isGo: boolean,
): Array<{ name: string; raw: string }> {
  const params: Array<{ name: string; raw: string }> = [];
  for (const raw of signatureArgs(lines, startLine1, lastLine1, isGo)) {
    const cleaned = raw
      .replace(/^(?:readonly|public|private|protected|mut|ref)\s+/, '')
      .replace(/^\.\.\./, '')
      .trim();
    if (
      !cleaned ||
      cleaned === 'self' ||
      cleaned === '&self' ||
      cleaned === '&mut self' ||
      cleaned === 'cls'
    ) {
      continue;
    }
    if (isRust && /(?:State<|AppHandle|WebviewWindow|Window\b|Manager\b)/.test(cleaned)) {
      continue;
    }
    if (isRust && isExtractor(cleaned)) {
      // What it holds has names of its own, see `givenByExtractors`.
      params.push({ name: givenByExtractors([cleaned])[0]?.name ?? cleaned, raw: '' });
      continue;
    }
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(cleaned);
    if (nameMatch?.[1]) {
      params.push({ name: nameMatch[1], raw: cleaned });
    }
  }
  return params;
}

// ---------------------------------------------------------------------------
// Bounded Iterative Block / Statement AST & Intra-Procedural CFG
// ---------------------------------------------------------------------------

type StmtNode =
  | { readonly kind: 'simple'; readonly line: number; readonly text: string }
  | { readonly kind: 'return'; readonly line: number; readonly expr: string }
  | { readonly kind: 'exit'; readonly line: number; readonly text: string }
  | {
      readonly kind: 'if';
      readonly line: number;
      readonly cond: string;
      readonly thenBranch: StmtNode[];
      readonly elseBranch: StmtNode[];
    }
  | {
      readonly kind: 'loop';
      readonly line: number;
      readonly header: string;
      readonly body: StmtNode[];
    }
  | {
      readonly kind: 'try';
      readonly line: number;
      readonly tryBody: StmtNode[];
      readonly catchBody: StmtNode[];
      readonly finallyBody: StmtNode[];
    };

function isEarlyExitStatement(trimmed: string, isPython: boolean): 'return' | 'exit' | null {
  if (/^return(?:\b|$)/.test(trimmed)) return 'return';
  if (/^(?:throw\b|break\b|continue\b|process\.exit\(|panic!\()/.test(trimmed)) return 'exit';
  if (isPython && /^(?:raise\b|(?:sys\.exit|abort)\()/.test(trimmed)) return 'exit';
  return null;
}

function classifySingleLineStmt(ln: number, trimmed: string, isPython: boolean): StmtNode {
  const exitKind = isEarlyExitStatement(trimmed, isPython);
  if (exitKind === 'return') {
    const expr = trimmed.slice(6).replace(/;\s*$/, '').trim();
    return { kind: 'return', line: ln, expr };
  }
  if (exitKind === 'exit') {
    return { kind: 'exit', line: ln, text: trimmed };
  }
  return { kind: 'simple', line: ln, text: trimmed };
}

function countBraceDeltaOutsideStrings(s: string): { open: number; close: number } {
  let open = 0;
  let close = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '{') open++;
      else if (ch === '}') close++;
    }
  }
  return { open, close };
}

/**
 * Parses a Python function body (indentation-delimited) into a bounded structured statement AST.
 * Strictly iterative with explicit stack + hard caps on depth and node count.
 */
function parsePythonBodyAst(
  rawLines: readonly { ln: number; raw: string; stripped: string }[],
): StmtNode[] {
  const root: StmtNode[] = [];
  interface PyFrame {
    readonly indent: number;
    readonly list: StmtNode[];
    lastIf?: Extract<StmtNode, { kind: 'if' }>;
    lastTry?: Extract<StmtNode, { kind: 'try' }>;
  }
  const stack: PyFrame[] = [{ indent: -1, list: root }];

  for (let i = 0; i < rawLines.length; i++) {
    const entry = rawLines[i]!;
    const trimmed = entry.stripped.trim();
    if (!trimmed) continue;
    let indent = 0;
    while (
      indent < entry.stripped.length &&
      (entry.stripped[indent] === ' ' || entry.stripped[indent] === '\t')
    ) {
      indent += entry.stripped[indent] === '\t' ? 4 : 1;
    }
    while (stack.length > 1 && indent <= stack[stack.length - 1]!.indent) {
      stack.pop();
    }
    const frame = stack[stack.length - 1]!;

    if (/^if\s+.*:\s*$/.test(trimmed)) {
      const cond = trimmed.slice(2, -1).trim();
      const node: Extract<StmtNode, { kind: 'if' }> = {
        kind: 'if',
        line: entry.ln,
        cond,
        thenBranch: [],
        elseBranch: [],
      };
      frame.list.push(node);
      frame.lastIf = node;
      frame.lastTry = undefined;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: node.thenBranch });
      }
      continue;
    }
    if (/^elif\s+.*:\s*$/.test(trimmed) && frame.lastIf) {
      const cond = trimmed.slice(4, -1).trim();
      const nested: Extract<StmtNode, { kind: 'if' }> = {
        kind: 'if',
        line: entry.ln,
        cond,
        thenBranch: [],
        elseBranch: [],
      };
      frame.lastIf.elseBranch.push(nested);
      frame.lastIf = nested;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: nested.thenBranch });
      }
      continue;
    }
    if (/^else\s*:\s*$/.test(trimmed) && frame.lastIf) {
      const targetIf = frame.lastIf;
      frame.lastIf = undefined;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: targetIf.elseBranch });
      }
      continue;
    }
    if (/^(?:for|while)\s+.*:\s*$/.test(trimmed)) {
      const node: Extract<StmtNode, { kind: 'loop' }> = {
        kind: 'loop',
        line: entry.ln,
        header: trimmed.slice(0, -1).trim(),
        body: [],
      };
      frame.list.push(node);
      frame.lastIf = undefined;
      frame.lastTry = undefined;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: node.body });
      }
      continue;
    }
    if (/^try\s*:\s*$/.test(trimmed)) {
      const node: Extract<StmtNode, { kind: 'try' }> = {
        kind: 'try',
        line: entry.ln,
        tryBody: [],
        catchBody: [],
        finallyBody: [],
      };
      frame.list.push(node);
      frame.lastTry = node;
      frame.lastIf = undefined;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: node.tryBody });
      }
      continue;
    }
    if (/^except\b.*:\s*$/.test(trimmed) && frame.lastTry) {
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: frame.lastTry.catchBody });
      }
      continue;
    }
    if (/^finally\s*:\s*$/.test(trimmed) && frame.lastTry) {
      const targetTry = frame.lastTry;
      frame.lastTry = undefined;
      if (stack.length < MAX_BLOCK_DEPTH) {
        stack.push({ indent, list: targetTry.finallyBody });
      }
      continue;
    }

    // Inline Python `if cond: return ...`
    const inlineIf = /^if\s+([^:]+):\s*(.+)$/.exec(trimmed);
    if (inlineIf) {
      const node: Extract<StmtNode, { kind: 'if' }> = {
        kind: 'if',
        line: entry.ln,
        cond: inlineIf[1]!.trim(),
        thenBranch: [classifySingleLineStmt(entry.ln, inlineIf[2]!.trim(), true)],
        elseBranch: [],
      };
      frame.list.push(node);
      frame.lastIf = node;
      continue;
    }

    frame.lastIf = undefined;
    frame.lastTry = undefined;
    frame.list.push(classifySingleLineStmt(entry.ln, trimmed, true));
  }

  return root;
}

/**
 * Parses a brace-delimited function body (TS/JS/Rust/Go) into a bounded structured statement AST.
 * Strictly iterative with explicit frame stack + hard caps on depth, line length, and node count.
 */
function parseBraceBodyAst(rawLines: readonly { ln: number; stripped: string }[]): StmtNode[] {
  const root: StmtNode[] = [];
  interface BraceFrame {
    readonly list: StmtNode[];
    readonly kind: 'root' | 'then' | 'else' | 'loop' | 'try' | 'catch' | 'finally' | 'block';
    ownerIf?: Extract<StmtNode, { kind: 'if' }>;
    ownerTry?: Extract<StmtNode, { kind: 'try' }>;
    lastClosedIf?: Extract<StmtNode, { kind: 'if' }>;
    lastClosedTry?: Extract<StmtNode, { kind: 'try' }>;
    extraBraces: number;
  }
  const stack: BraceFrame[] = [{ list: root, kind: 'root', extraBraces: 0 }];

  const parseIfHeader = (text: string): { cond: string; rest: string } | null => {
    if (!/^if\s*(?:\(|[A-Za-z_!])/.test(text)) return null;
    const parenIdx = text.indexOf('(');
    // Brace-style `if (cond) ...` (TS/JS) or Go/Rust `if cond { ... }`
    if (parenIdx >= 0 && text.slice(2, parenIdx).trim() === '') {
      const closeIdx = findMatchingDelim(text, parenIdx, '(', ')');
      if (closeIdx > parenIdx) {
        return {
          cond: text.slice(parenIdx + 1, closeIdx).trim(),
          rest: text.slice(closeIdx + 1).trim(),
        };
      }
    }
    const braceIdx = text.indexOf('{');
    if (braceIdx > 2) {
      return {
        cond: text.slice(2, braceIdx).trim(),
        rest: text.slice(braceIdx).trim(),
      };
    }
    return null;
  };

  for (let i = 0; i < rawLines.length; i++) {
    let text = rawLines[i]!.stripped.trim();
    const ln = rawLines[i]!.ln;
    if (!text) continue;

    // Strip leading closing braces (`}` / `} else {` / `} catch (e) {`) iteratively.
    let leadingClosed = false;
    while (text.startsWith('}')) {
      leadingClosed = true;
      text = text.slice(1).trim();
      const top = stack[stack.length - 1]!;
      if (top.extraBraces > 0) {
        top.extraBraces--;
      } else if (stack.length > 1) {
        const popped = stack.pop()!;
        const parent = stack[stack.length - 1]!;
        if (popped.ownerIf) parent.lastClosedIf = popped.ownerIf;
        if (popped.ownerTry) parent.lastClosedTry = popped.ownerTry;
      }
    }
    if (!text) continue;

    const frame = stack[stack.length - 1]!;

    // Handle `else if ...` and `else ...` chained after a closed `if` or single-line `if`.
    if (/^else\b/.test(text)) {
      const prevIf = frame.lastClosedIf;
      const afterElse = text.slice(4).trim();
      if (prevIf) {
        const elseIf = parseIfHeader(afterElse);
        if (elseIf) {
          const nested: Extract<StmtNode, { kind: 'if' }> = {
            kind: 'if',
            line: ln,
            cond: elseIf.cond,
            thenBranch: [],
            elseBranch: [],
          };
          prevIf.elseBranch.push(nested);
          if (elseIf.rest.startsWith('{')) {
            const inner = elseIf.rest.slice(1).trim();
            if (inner.endsWith('}')) {
              const bodyTxt = inner.slice(0, -1).trim();
              if (bodyTxt) nested.thenBranch.push(classifySingleLineStmt(ln, bodyTxt, false));
              frame.lastClosedIf = nested;
            } else {
              if (inner) nested.thenBranch.push(classifySingleLineStmt(ln, inner, false));
              if (stack.length < MAX_BLOCK_DEPTH) {
                stack.push({
                  list: nested.thenBranch,
                  kind: 'then',
                  ownerIf: nested,
                  extraBraces: 0,
                });
              }
            }
          } else if (elseIf.rest.length > 0) {
            nested.thenBranch.push(classifySingleLineStmt(ln, elseIf.rest, false));
            frame.lastClosedIf = nested;
          }
          continue;
        }
        frame.lastClosedIf = undefined;
        if (afterElse.startsWith('{')) {
          const inner = afterElse.slice(1).trim();
          if (inner.endsWith('}')) {
            const bodyTxt = inner.slice(0, -1).trim();
            if (bodyTxt) prevIf.elseBranch.push(classifySingleLineStmt(ln, bodyTxt, false));
          } else {
            if (inner) prevIf.elseBranch.push(classifySingleLineStmt(ln, inner, false));
            if (stack.length < MAX_BLOCK_DEPTH) {
              stack.push({ list: prevIf.elseBranch, kind: 'else', extraBraces: 0 });
            }
          }
          continue;
        }
        if (afterElse.length > 0) {
          prevIf.elseBranch.push(classifySingleLineStmt(ln, afterElse, false));
          continue;
        }
        continue;
      }
    }

    // Handle `catch` / `finally` after closed `try`.
    if (/^catch\b/.test(text) && frame.lastClosedTry) {
      const targetTry = frame.lastClosedTry;
      const braceIdx = text.indexOf('{');
      if (braceIdx >= 0) {
        const inner = text.slice(braceIdx + 1).trim();
        if (inner.endsWith('}')) {
          const bodyTxt = inner.slice(0, -1).trim();
          if (bodyTxt) targetTry.catchBody.push(classifySingleLineStmt(ln, bodyTxt, false));
        } else {
          if (inner) targetTry.catchBody.push(classifySingleLineStmt(ln, inner, false));
          if (stack.length < MAX_BLOCK_DEPTH) {
            stack.push({
              list: targetTry.catchBody,
              kind: 'catch',
              ownerTry: targetTry,
              extraBraces: 0,
            });
          }
        }
      }
      continue;
    }
    if (/^finally\b/.test(text) && frame.lastClosedTry) {
      const targetTry = frame.lastClosedTry;
      frame.lastClosedTry = undefined;
      const braceIdx = text.indexOf('{');
      if (braceIdx >= 0) {
        const inner = text.slice(braceIdx + 1).trim();
        if (inner.endsWith('}')) {
          const bodyTxt = inner.slice(0, -1).trim();
          if (bodyTxt) targetTry.finallyBody.push(classifySingleLineStmt(ln, bodyTxt, false));
        } else {
          if (inner) targetTry.finallyBody.push(classifySingleLineStmt(ln, inner, false));
          if (stack.length < MAX_BLOCK_DEPTH) {
            stack.push({ list: targetTry.finallyBody, kind: 'finally', extraBraces: 0 });
          }
        }
      }
      continue;
    }

    if (!leadingClosed) {
      frame.lastClosedIf = undefined;
      frame.lastClosedTry = undefined;
    }

    // Handle `if (...) ...`
    const ifHdr = parseIfHeader(text);
    if (ifHdr) {
      const node: Extract<StmtNode, { kind: 'if' }> = {
        kind: 'if',
        line: ln,
        cond: ifHdr.cond,
        thenBranch: [],
        elseBranch: [],
      };
      frame.list.push(node);
      if (ifHdr.rest.startsWith('{')) {
        const inner = ifHdr.rest.slice(1).trim();
        if (inner.endsWith('}') && countBraceDeltaOutsideStrings(inner).open === 0) {
          const bodyTxt = inner.slice(0, -1).trim();
          if (bodyTxt) node.thenBranch.push(classifySingleLineStmt(ln, bodyTxt, false));
          frame.lastClosedIf = node;
        } else {
          if (inner) node.thenBranch.push(classifySingleLineStmt(ln, inner, false));
          if (stack.length < MAX_BLOCK_DEPTH) {
            stack.push({ list: node.thenBranch, kind: 'then', ownerIf: node, extraBraces: 0 });
          }
        }
      } else if (ifHdr.rest.length > 0) {
        // Single-line unbraced `if (!isSafe(x)) return;` or `if (ok) sink(x); else sink(y);`
        node.thenBranch.push(classifySingleLineStmt(ln, ifHdr.rest, false));
        frame.lastClosedIf = node;
      } else if (i + 1 < rawLines.length) {
        // Multi-line unbraced single statement on next line: `if (!isSafe(x))\n  return;`
        const nextLine = rawLines[i + 1]!.stripped.trim();
        if (nextLine && !nextLine.startsWith('{') && !nextLine.startsWith('}')) {
          node.thenBranch.push(classifySingleLineStmt(rawLines[i + 1]!.ln, nextLine, false));
          frame.lastClosedIf = node;
          i++;
        }
      }
      continue;
    }

    // Handle loops `for (...) {` / `while (...) {` / `loop {`
    if (/^(?:for|while)\s*(?:\(|[A-Za-z_])/.test(text) || /^loop\s*\{/.test(text)) {
      const braceIdx = text.indexOf('{');
      const node: Extract<StmtNode, { kind: 'loop' }> = {
        kind: 'loop',
        line: ln,
        header: braceIdx >= 0 ? text.slice(0, braceIdx).trim() : text,
        body: [],
      };
      frame.list.push(node);
      if (braceIdx >= 0) {
        const inner = text.slice(braceIdx + 1).trim();
        if (inner.endsWith('}') && countBraceDeltaOutsideStrings(inner).open === 0) {
          const bodyTxt = inner.slice(0, -1).trim();
          if (bodyTxt) node.body.push(classifySingleLineStmt(ln, bodyTxt, false));
        } else {
          if (inner) node.body.push(classifySingleLineStmt(ln, inner, false));
          if (stack.length < MAX_BLOCK_DEPTH) {
            stack.push({ list: node.body, kind: 'loop', extraBraces: 0 });
          }
        }
      }
      continue;
    }

    // Handle `try {`
    if (/^try\s*\{/.test(text)) {
      const node: Extract<StmtNode, { kind: 'try' }> = {
        kind: 'try',
        line: ln,
        tryBody: [],
        catchBody: [],
        finallyBody: [],
      };
      frame.list.push(node);
      const inner = text.slice(text.indexOf('{') + 1).trim();
      if (inner.endsWith('}') && countBraceDeltaOutsideStrings(inner).open === 0) {
        const bodyTxt = inner.slice(0, -1).trim();
        if (bodyTxt) node.tryBody.push(classifySingleLineStmt(ln, bodyTxt, false));
        frame.lastClosedTry = node;
      } else {
        if (inner) node.tryBody.push(classifySingleLineStmt(ln, inner, false));
        if (stack.length < MAX_BLOCK_DEPTH) {
          stack.push({ list: node.tryBody, kind: 'try', ownerTry: node, extraBraces: 0 });
        }
      }
      continue;
    }

    // Multi-line statement joining (e.g. object literal `const obj = {\n raw: req.body.raw,\n safe: 'ok'\n };`
    // or multi-line call `db.query(\n  `...${x}`\n)`). Bounded to 12 lines & MAX_STATEMENT_CHARS.
    const initBal = countDelimBalance(text);
    const looksLikeMultiLineExpr =
      (initBal.brace > 0 || initBal.paren > 0 || initBal.bracket > 0) &&
      !text.startsWith('function ') &&
      !text.startsWith('async function ') &&
      !text.startsWith('switch ') &&
      !text.startsWith('switch(') &&
      (text.includes('=') || text.startsWith('return ') || initBal.paren > 0);
    if (looksLikeMultiLineExpr) {
      let combined = text;
      let bBrace = initBal.brace;
      let bParen = initBal.paren;
      let bBracket = initBal.bracket;
      let extraLines = 0;
      while (
        (bBrace > 0 || bParen > 0 || bBracket > 0) &&
        i + 1 < rawLines.length &&
        extraLines < 12 &&
        combined.length < MAX_STATEMENT_CHARS
      ) {
        const nextTxt = rawLines[i + 1]!.stripped.trim();
        if (!nextTxt) {
          i++;
          extraLines++;
          continue;
        }
        const nextBal = countDelimBalance(nextTxt);
        combined = `${combined} ${nextTxt}`.slice(0, MAX_STATEMENT_CHARS);
        bBrace += nextBal.brace;
        bParen += nextBal.paren;
        bBracket += nextBal.bracket;
        i++;
        extraLines++;
      }
      frame.list.push(classifySingleLineStmt(ln, combined, false));
      if (bBrace > 0) frame.extraBraces += bBrace;
      continue;
    }

    // Track uncategorized `{ ... }` blocks (e.g. arrow callbacks, switch bodies) so `}` pops cleanly.
    const delta = countBraceDeltaOutsideStrings(text);
    if (delta.open > delta.close) {
      frame.extraBraces += delta.open - delta.close;
    } else if (delta.close > delta.open) {
      let rem = delta.close - delta.open;
      while (rem > 0) {
        const top = stack[stack.length - 1]!;
        if (top.extraBraces > 0) {
          const take = Math.min(top.extraBraces, rem);
          top.extraBraces -= take;
          rem -= take;
        } else if (stack.length > 1) {
          const popped = stack.pop()!;
          const parent = stack[stack.length - 1]!;
          if (popped.ownerIf) parent.lastClosedIf = popped.ownerIf;
          if (popped.ownerTry) parent.lastClosedTry = popped.ownerTry;
          rem--;
        } else {
          break;
        }
      }
    }

    frame.list.push(classifySingleLineStmt(ln, text, false));
  }

  return root;
}

function branchAlwaysTerminates(stmts: readonly StmtNode[], depth = 0): boolean {
  if (depth > MAX_BLOCK_DEPTH) return false;
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i]!;
    if (st.kind === 'return' || st.kind === 'exit') return true;
    if (st.kind === 'if') {
      if (
        st.elseBranch.length > 0 &&
        branchAlwaysTerminates(st.thenBranch, depth + 1) &&
        branchAlwaysTerminates(st.elseBranch, depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Field-Sensitive Taint Domain & CFG Guard Extraction
// ---------------------------------------------------------------------------

interface TaintOrigin {
  readonly kind: DataflowSourceKind;
  readonly paramIdx: number | null;
  readonly varName: string;
  readonly steps: readonly DataflowTraceStep[];
  readonly looksLikeSql?: boolean;
  readonly harmlessIn?: HarmlessIn;
}

/**
 * The dangerous calls that a value cannot harm, whatever the request says.
 *
 * `names a thing` is for input that usually says which thing is meant, such as a part of the address.
 * What a call gives back for it is an `answer`, as in `await getPost(params.slug)`, and the two
 * together are harmless everywhere.
 */
type HarmlessIn = readonly (DataflowSinkKind | 'names a thing' | 'answer')[];

const cannotHarm = (harmlessIn: HarmlessIn | undefined, sink: DataflowSinkKind): boolean =>
  harmlessIn !== undefined &&
  (harmlessIn.includes(sink) ||
    (harmlessIn.includes('names a thing') && harmlessIn.includes('answer')));

/** What was harmless as long as it was encoded can be a path once `expr` decodes it. */
function stillHarmless(expr: string, harmlessIn: HarmlessIn = []): HarmlessIn {
  if (harmlessIn.length === 0 || !expr.includes('decodeURI')) return harmlessIn;
  return harmlessIn.filter((kind) => kind !== 'fs-path');
}

type GuardScope = DataflowSinkKind | '*';

interface TaintState {
  readonly tainted: Map<string, TaintOrigin>;
  readonly cleanPaths: Set<string>;
  readonly guards: Map<string, Set<GuardScope>>;
  seenPathGuard: boolean;
}

function createEmptyState(): TaintState {
  return {
    tainted: new Map(),
    cleanPaths: new Set(),
    guards: new Map(),
    seenPathGuard: false,
  };
}

function isStateEmpty(s: TaintState): boolean {
  return s.tainted.size === 0 && s.cleanPaths.size === 0 && s.guards.size === 0 && !s.seenPathGuard;
}

function cloneState(s: TaintState): TaintState {
  if (isStateEmpty(s)) return createEmptyState();
  const guards = new Map<string, Set<GuardScope>>();
  for (const [k, v] of s.guards) guards.set(k, new Set(v));
  return {
    tainted: new Map(s.tainted),
    cleanPaths: s.cleanPaths.size > 0 ? new Set(s.cleanPaths) : new Set(),
    guards,
    seenPathGuard: s.seenPathGuard,
  };
}

/** Sound may-taint join across two converging CFG branches (`then` and `else`). */
function joinStates(a: TaintState, b: TaintState): TaintState {
  if (a === b) return a;
  if (isStateEmpty(a) && isStateEmpty(b)) return a;
  if (
    a.tainted.size === 0 &&
    b.tainted.size === 0 &&
    a.guards.size === 0 &&
    b.guards.size === 0 &&
    !a.seenPathGuard &&
    !b.seenPathGuard
  ) {
    return createEmptyState();
  }
  const tainted = new Map<string, TaintOrigin>(a.tainted);
  for (const [k, v] of b.tainted) {
    const other = tainted.get(k);
    if (!other || (other.harmlessIn && !v.harmlessIn)) tainted.set(k, v);
  }
  // A path is known clean ONLY if clean on BOTH branches (and not tainted on either).
  const cleanPaths = new Set<string>();
  if (tainted.size > 0 && a.cleanPaths.size > 0 && b.cleanPaths.size > 0) {
    for (const p of a.cleanPaths) {
      if (b.cleanPaths.has(p) && !tainted.has(p)) cleanPaths.add(p);
    }
  }
  // A guard holds after merge ONLY if it holds on BOTH branches.
  const guards = new Map<string, Set<GuardScope>>();
  if (a.guards.size > 0 && b.guards.size > 0) {
    for (const [k, setA] of a.guards) {
      const setB = b.guards.get(k);
      if (!setB) continue;
      const inter = new Set<GuardScope>();
      for (const scope of setA) {
        if (setB.has(scope)) inter.add(scope);
      }
      if (inter.size > 0) guards.set(k, inter);
    }
  }
  return {
    tainted,
    cleanPaths,
    guards,
    seenPathGuard: a.seenPathGuard && b.seenPathGuard,
  };
}

function addGuard(state: TaintState, accessPath: string, scope: GuardScope): void {
  if (!ACCESS_PATH_RE.test(accessPath)) return;
  let set = state.guards.get(accessPath);
  if (!set) {
    set = new Set();
    state.guards.set(accessPath, set);
  }
  set.add(scope);
  if (scope === '*') {
    state.tainted.delete(accessPath);
    if (accessPath.includes('.') && state.tainted.size > 0) {
      state.cleanPaths.add(accessPath);
    }
  }
}

function isPathGuarded(
  state: TaintState,
  accessPath: string,
  sinkKind?: DataflowSinkKind,
): boolean {
  const checkKey = (k: string): boolean => {
    const set = state.guards.get(k);
    if (!set) return false;
    if (set.has('*')) return true;
    return sinkKind !== undefined && set.has(sinkKind);
  };
  if (checkKey(accessPath)) return true;
  const dot = accessPath.indexOf('.');
  if (dot > 0 && checkKey(accessPath.slice(0, dot))) return true;
  return false;
}

function setTaintPath(state: TaintState, accessPath: string, origin: TaintOrigin): void {
  if (state.tainted.size >= MAX_TAINTED_VARS && !state.tainted.has(accessPath)) return;
  state.tainted.set(accessPath, origin);
  state.cleanPaths.delete(accessPath);
  state.guards.delete(accessPath);
}

function clearTaintPath(state: TaintState, accessPath: string): void {
  if (state.tainted.size === 0) return;
  state.tainted.delete(accessPath);
  if (state.tainted.size > 0) {
    const prefix = `${accessPath}.`;
    for (const k of [...state.tainted.keys()]) {
      if (k.startsWith(prefix)) state.tainted.delete(k);
    }
  }
  if (accessPath.includes('.') && state.tainted.size > 0) {
    state.cleanPaths.add(accessPath);
  }
}

function lookupPathInState(
  accessPath: string,
  state: TaintState,
  sinkKind?: DataflowSinkKind,
): { readonly origin: TaintOrigin; readonly guarded: boolean } | null {
  // 1. Exact clean override (e.g. `obj.safe = 'const'` on a tainted `obj`).
  if (state.cleanPaths.has(accessPath)) return null;

  // 2. Exact path taint (`obj.raw` or `x`).
  const exact = state.tainted.get(accessPath);
  if (exact) {
    return { origin: exact, guarded: isPathGuarded(state, accessPath, sinkKind) };
  }

  // 3. Ancestor whole-object taint (`obj` tainted, accessing `obj.anything` where `obj.anything` isn't clean).
  const firstDot = accessPath.indexOf('.');
  if (firstDot > 0) {
    const root = accessPath.slice(0, firstDot);
    if (!state.cleanPaths.has(root)) {
      const rootHit = state.tainted.get(root);
      if (rootHit) {
        return { origin: rootHit, guarded: isPathGuarded(state, accessPath, sinkKind) };
      }
    }
    const lastDot = accessPath.lastIndexOf('.');
    if (lastDot > firstDot) {
      const mid = accessPath.slice(0, lastDot);
      if (!state.cleanPaths.has(mid)) {
        const midHit = state.tainted.get(mid);
        if (midHit) {
          return { origin: midHit, guarded: isPathGuarded(state, accessPath, sinkKind) };
        }
      }
    }
    return null;
  }

  // 4. Bare object variable `obj` where one of its fields `obj.raw` is tainted (e.g. `execSync(String(obj))`).
  const prefix = `${accessPath}.`;
  for (const [k, v] of state.tainted) {
    if (k.startsWith(prefix) && !state.cleanPaths.has(k)) {
      return { origin: v, guarded: isPathGuarded(state, k, sinkKind) };
    }
  }
  return null;
}

function lookupExprTaint(
  expr: string,
  state: TaintState,
  isPython: boolean,
  sinkKind?: DataflowSinkKind,
): { readonly origin: TaintOrigin; readonly guarded: boolean } | null {
  if (state.tainted.size === 0 || !lineMentionsAnyTaintedRoot(expr, state)) return null;
  const paths = extractAccessPaths(expr, isPython);
  let guardedFallback: { readonly origin: TaintOrigin; readonly guarded: boolean } | null = null;
  let harmlessFallback: { readonly origin: TaintOrigin; readonly guarded: boolean } | null = null;
  for (let i = 0; i < paths.length; i++) {
    const hit = lookupPathInState(paths[i]!, state, sinkKind);
    if (!hit) continue;
    const { harmlessIn } = hit.origin;
    if (sinkKind && cannotHarm(stillHarmless(expr, harmlessIn), sinkKind)) continue;
    if (hit.guarded) guardedFallback ??= hit;
    else if (harmlessIn && !sinkKind) harmlessFallback ??= hit;
    else return hit;
  }
  return harmlessFallback ?? guardedFallback;
}

interface GuardFact {
  readonly accessPath: string;
  readonly scope: GuardScope;
  /** True when the guard holds when the condition evaluates to TRUE; false when it holds when FALSE. */
  readonly holdsWhenTrue: boolean;
}

function splitTopLevelLogical(cond: string, op: '&&' | '||'): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let start = 0;
  for (let i = 0; i < cond.length; i++) {
    const ch = cond[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (depth === 0 && cond.slice(i, i + 2) === op) {
        parts.push(cond.slice(start, i).trim());
        start = i + 2;
        i++;
      }
    }
  }
  const tail = cond.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function extractAtomicGuard(rawClause: string, isPython: boolean): GuardFact[] {
  let clause = rawClause.trim();
  let negated = false;
  while (clause.startsWith('(') && findMatchingDelim(clause, 0, '(', ')') === clause.length - 1) {
    clause = clause.slice(1, -1).trim();
  }
  if (clause.startsWith('!') && !clause.startsWith('!=')) {
    negated = !negated;
    clause = clause.slice(1).trim();
  } else if (isPython && /^not\s+/.test(clause)) {
    negated = !negated;
    clause = clause.slice(4).trim();
  }
  while (clause.startsWith('(') && findMatchingDelim(clause, 0, '(', ')') === clause.length - 1) {
    clause = clause.slice(1, -1).trim();
  }
  // `fn(x) === false` / `fn(x) == null` / `fn(x) === null`
  if (/(?:===|==)\s*(?:false|null|undefined|None)\s*$/.test(clause)) {
    negated = !negated;
    clause = clause.replace(/(?:===|==)\s*(?:false|null|undefined|None)\s*$/, '').trim();
  } else if (/(?:!==|!=)\s*(?:true)\s*$/.test(clause)) {
    negated = !negated;
    clause = clause.replace(/(?:!==|!=)\s*(?:true)\s*$/, '').trim();
  }

  const out: GuardFact[] = [];
  const pushPathsFromArgs = (
    argsStr: string,
    scope: GuardScope,
    positiveHoldsWhenTrue: boolean,
  ): void => {
    const holds = negated ? !positiveHoldsWhenTrue : positiveHoldsWhenTrue;
    for (const p of extractAccessPaths(argsStr, isPython)) {
      if (p.length >= 1 && !BUILTIN_CALLEE_NAMES.has(p)) {
        out.push({ accessPath: p, scope, holdsWhenTrue: holds });
      }
    }
  };

  // Path traversal rejection: `x.includes('..')` / `'..' in x` -> safe when FALSE!
  if (
    (clause.includes("'..'") || clause.includes('".."')) &&
    (/\.(?:includes|[cC]ontains|HasPrefix)\(/.test(clause) || /\bin\b/.test(clause))
  ) {
    const m = /^([A-Za-z_][A-Za-z0-9_.]*)\.(?:includes|contains)\(/.exec(clause);
    if (m?.[1]) {
      out.push({ accessPath: m[1], scope: 'fs-path', holdsWhenTrue: negated });
    } else {
      pushPathsFromArgs(clause, 'fs-path', false);
    }
    return out;
  }

  // Root prefix containment: `x.startsWith(root)` / `rel.startsWith(...)`
  const startsMatch = /^([A-Za-z_][A-Za-z0-9_.]*)\.startsWith\(([^)]+)\)/.exec(clause);
  if (startsMatch?.[1]) {
    out.push({ accessPath: startsMatch[1], scope: 'fs-path', holdsWhenTrue: !negated });
    return out;
  }

  const [, begins] = /\bstrings\.HasPrefix\(([^,()]+),/.exec(clause) ?? [];
  if (begins) {
    pushPathsFromArgs(begins, 'fs-path', true);
    return out;
  }

  // `hmac.compare_digest(sign(body), sent)`: the body is what the one who holds the key has written.
  if (clause.includes('compare_digest(')) {
    pushPathsFromArgs(clause, 'dynamic-exec', true);
    return out;
  }

  // SSRF host/origin allowlist guards
  if (SSRF_SANITIZER_RE.test(clause)) {
    const open = clause.indexOf('(');
    const args = open >= 0 ? extractCallArgs(clause, open).join(', ') : clause;
    pushPathsFromArgs(args, 'ssrf', true);
    return out;
  }

  // Filesystem sanitizer guards: `safeRelPath(x)`, `checkRepoRoot(x)`, `confinePath(x)`
  if (FS_SANITIZER_RE.test(clause)) {
    const open = clause.indexOf('(');
    const args = open >= 0 ? extractCallArgs(clause, open).join(', ') : clause;
    pushPathsFromArgs(args, 'fs-path', true);
    return out;
  }

  // Universal validator / regex / Set allowlist predicates:
  // `isSafe(x)`, `isAllowed*(x)`, `validate*(x)`, `/^...$/.test(x)`, `ALLOWLIST.has(x)`, `Number.isFinite(x)`, `re.fullmatch(..., x)`
  const isValidator =
    /\.(?:test|has)\(/.test(clause) ||
    /(?:^|[^A-Za-z0-9_])(?:isSafe\w*|isValid\w*|isAllowed\w*|isPermitted\w*|validate\w*|assertSafe\w*|assertAllowed\w*|checkSafe\w*|Number\.isFinite|Number\.isInteger|re\.fullmatch|re\.match)\s*\(/.test(
      clause,
    ) ||
    /(?:ALLOWLIST|ALLOWED_)[A-Za-z0-9_]*\.(?:has|includes)\(/.test(clause);
  if (isValidator) {
    const open = clause.indexOf('(');
    if (open >= 0) {
      const args = extractCallArgs(clause, open);
      const targetArg =
        clause.includes('re.fullmatch(') || clause.includes('re.match(')
          ? (args[1] ?? '')
          : args.join(', ');
      pushPathsFromArgs(targetArg, '*', true);
    }
  }
  return out;
}

/**
 * Extracts sound branch guard facts for `thenBranch` and `elseBranch` from an `if (cond)` expression,
 * supporting De Morgan's law over `&&` and `||` chains!
 */
function extractBranchGuards(
  cond: string,
  isPython: boolean,
): { readonly thenGuards: GuardFact[]; readonly elseGuards: GuardFact[] } {
  const thenGuards: GuardFact[] = [];
  const elseGuards: GuardFact[] = [];

  const orParts = splitTopLevelLogical(cond, '||');
  if (orParts.length > 1) {
    // `(A || B)` is FALSE iff `!A && !B` -> all guards with `holdsWhenTrue === false` hold in `elseBranch`!
    for (const part of orParts) {
      for (const g of extractAtomicGuard(part, isPython)) {
        if (!g.holdsWhenTrue) elseGuards.push(g);
      }
    }
    return { thenGuards, elseGuards };
  }

  const andParts = splitTopLevelLogical(cond, '&&');
  if (andParts.length > 1) {
    // `(A && B)` is TRUE iff `A && B` -> all guards with `holdsWhenTrue === true` hold in `thenBranch`!
    for (const part of andParts) {
      for (const g of extractAtomicGuard(part, isPython)) {
        if (g.holdsWhenTrue) thenGuards.push(g);
      }
    }
    return { thenGuards, elseGuards };
  }

  for (const g of extractAtomicGuard(cond, isPython)) {
    if (g.holdsWhenTrue) thenGuards.push(g);
    else elseGuards.push(g);
  }
  return { thenGuards, elseGuards };
}

// ---------------------------------------------------------------------------
// Assignment & Object Literal Parsing (Field-Sensitive)
// ---------------------------------------------------------------------------

type ParsedAssignment =
  | {
      readonly kind: 'vars';
      readonly targets: string[];
      readonly rhs: string;
      /** Only for `+=`: what is put behind the old value. */
      readonly added?: string;
    }
  | {
      readonly kind: 'destructure';
      readonly fields: Array<{ prop: string; local: string }>;
      readonly rhs: string;
    }
  | {
      readonly kind: 'prop';
      readonly objectPath: string;
      readonly prop: string;
      readonly rhs: string;
      readonly added?: string;
    };

function parseAssignment(line: string): ParsedAssignment | null {
  if (!line.includes('=')) return null;
  const trimmed = line.trim();
  if (
    trimmed.startsWith('return ') ||
    trimmed.startsWith('if ') ||
    trimmed.startsWith('if(') ||
    trimmed.startsWith('while ') ||
    trimmed.startsWith('for ') ||
    trimmed.startsWith('export type ') ||
    trimmed.startsWith('type ') ||
    trimmed.startsWith('interface ')
  ) {
    return null;
  }

  let eqIdx = -1;
  let rhsStart = -1;
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        if (ch === ':' && trimmed[i + 1] === '=') {
          eqIdx = i;
          rhsStart = i + 2;
          break;
        }
        if (ch === '=') {
          const prev = trimmed[i - 1];
          const next = trimmed[i + 1];
          if (
            prev === '!' ||
            prev === '=' ||
            prev === '<' ||
            prev === '>' ||
            next === '=' ||
            next === '>'
          ) {
            continue;
          }
          eqIdx = i;
          rhsStart = i + 1;
          break;
        }
      }
    }
  }
  if (eqIdx <= 0 || rhsStart < 0) return null;

  const lhs = trimmed.slice(0, eqIdx).trim();
  const rhs = trimmed.slice(rhsStart).replace(/;\s*$/, '').trim();
  if (!lhs || !rhs) return null;

  // `sql += ' AND id=' + id`: the value is the old one with something behind it.
  if (lhs.endsWith('+')) {
    const target = lhs.slice(0, -1).trim();
    if (!ACCESS_PATH_RE.test(target) || /\.(?:inner|outer)HTML$/.test(target)) return null;
    const longer = parseAssignment(`${target} = ${target} + ${rhs}`);
    return longer?.kind === 'destructure' ? null : longer && { ...longer, added: rhs };
  }

  const declStripped = lhs
    .replace(/^(?:export\s+)?(?:const|let|var)\s+/, '')
    .replace(/^mut\s+/, '')
    .trim();

  // Object destructuring: `const { raw, safe: cleanSafe } = obj`
  if (declStripped.startsWith('{') && declStripped.endsWith('}')) {
    const inner = declStripped.slice(1, -1);
    const fields: Array<{ prop: string; local: string }> = [];
    for (const part of inner.split(',')) {
      const p = part.trim().replace(/^\.\.\./, '');
      if (!p) continue;
      const colonIdx = p.indexOf(':');
      if (colonIdx >= 0) {
        const prop = p.slice(0, colonIdx).trim();
        const local =
          p
            .slice(colonIdx + 1)
            .split('=')[0]
            ?.trim() ?? '';
        if (IDENT_RE.test(prop) && IDENT_RE.test(local)) fields.push({ prop, local });
      } else {
        const ident = p.split('=')[0]?.trim() ?? '';
        if (IDENT_RE.test(ident)) fields.push({ prop: ident, local: ident });
      }
    }
    return fields.length > 0 ? { kind: 'destructure', fields, rhs } : null;
  }

  // Array destructuring: `const [a, b] = ...`
  if (declStripped.startsWith('[') && declStripped.endsWith(']')) {
    const inner = declStripped.slice(1, -1);
    const targets: string[] = [];
    for (const part of inner.split(',')) {
      const p =
        part
          .trim()
          .replace(/^\.\.\./, '')
          .split('=')[0]
          ?.trim() ?? '';
      if (IDENT_RE.test(p)) targets.push(p);
    }
    return targets.length > 0 ? { kind: 'vars', targets, rhs } : null;
  }

  // Property assignment: `obj.raw = ...` (skip `.innerHTML` / `.outerHTML`, handled as HTML sinks)
  if (ACCESS_PATH_RE.test(declStripped) && declStripped.includes('.')) {
    const lastDot = declStripped.lastIndexOf('.');
    const prop = declStripped.slice(lastDot + 1);
    if (prop === 'innerHTML' || prop === 'outerHTML') return null;
    const objectPath = declStripped.slice(0, lastDot);
    return { kind: 'prop', objectPath, prop, rhs };
  }

  // Plain variable assignment with optional TS/Rust type annotation `name: Type`
  const beforeType = declStripped.split(':')[0]?.trim() ?? '';
  if (!IDENT_RE.test(beforeType)) return null;
  return { kind: 'vars', targets: [beforeType], rhs };
}

/** Parses top-level `{ key: value, ... }` entries of an object literal RHS for field-sensitive taint. */
function parseObjectLiteralFields(rhs: string): Array<{ key: string; valueExpr: string }> | null {
  const trimmed = rhs.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  if (findMatchingDelim(trimmed, 0, '{', '}') !== trimmed.length - 1) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const entries: Array<{ key: string; valueExpr: string }> = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  let start = 0;

  const pushPart = (rawPart: string): void => {
    const part = rawPart.trim();
    if (!part || part.startsWith('...')) return;
    // Find first top-level `:`
    let d = 0;
    let s1 = false;
    let s2 = false;
    let s3 = false;
    let colon = -1;
    for (let j = 0; j < part.length; j++) {
      const c = part[j];
      if (c === '\\' && (s1 || s2 || s3)) {
        j++;
        continue;
      }
      if (!s2 && !s3 && c === "'") s1 = !s1;
      else if (!s1 && !s3 && c === '"') s2 = !s2;
      else if (!s1 && !s2 && c === '`') s3 = !s3;
      else if (!s1 && !s2 && !s3) {
        if (c === '(' || c === '[' || c === '{') d++;
        else if (c === ')' || c === ']' || c === '}') d = Math.max(0, d - 1);
        else if (c === ':' && d === 0) {
          colon = j;
          break;
        }
      }
    }
    if (colon > 0) {
      const key = part
        .slice(0, colon)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      const valueExpr = part.slice(colon + 1).trim();
      if (IDENT_RE.test(key) && valueExpr) entries.push({ key, valueExpr });
    } else if (IDENT_RE.test(part)) {
      // Shorthand property `{ raw, safe }`
      entries.push({ key: part, valueExpr: part });
    }
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      i++;
      continue;
    }
    if (!inDouble && !inBacktick && ch === "'") inSingle = !inSingle;
    else if (!inSingle && !inBacktick && ch === '"') inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '`') inBacktick = !inBacktick;
    else if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        pushPart(inner.slice(start, i));
        start = i + 1;
        if (entries.length >= 24) return entries;
      }
    }
  }
  pushPart(inner.slice(start));
  return entries;
}

/** Parses a direct call expression `callee(arg0, arg1)` or `await obj.callee(arg0)` on an RHS. */
function parseTopCallExpr(rhs: string): { calleeName: string; args: string[] } | null {
  let expr = rhs.trim();
  if (expr.startsWith('await ')) expr = expr.slice(6).trim();
  const openIdx = expr.indexOf('(');
  if (openIdx <= 0) return null;
  const closeIdx = findMatchingDelim(expr, openIdx, '(', ')');
  if (closeIdx < openIdx) return null;
  const head = expr.slice(0, openIdx).trim();
  // Take final identifier of `foo` or `this.foo` or `helpers.readUserParam`
  const parts = head.split('.');
  const calleeName = parts[parts.length - 1]?.trim() ?? '';
  if (!IDENT_RE.test(calleeName) || BUILTIN_CALLEE_NAMES.has(calleeName)) return null;
  return { calleeName, args: extractCallArgs(expr, openIdx) };
}

// ---------------------------------------------------------------------------
// High-Signal Sink Detection (`sql`, `shell`, `fs-path`, `raw-html`, `ssrf`, `dynamic-exec`)
// ---------------------------------------------------------------------------

interface DetectedSinkHit {
  readonly sinkKind: DataflowSinkKind;
  readonly origin: TaintOrigin;
  /** What the input does there, to be read behind `Untrusted ... input`. */
  readonly reaches: string;
  readonly sanitized: boolean;
}

function isConstantLocalBaseUrl(urlArg: string): boolean {
  const t = urlArg.trim();
  // Relative paths `/api/...` or template strings starting with fixed local/constant origin `${baseUrl}/...`
  if (
    t.startsWith("'/") ||
    t.startsWith('"/') ||
    t.startsWith('`/') ||
    /^`https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(t) ||
    /^['"]https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(t) ||
    /^`\$\{(?:baseUrl|daemonBaseUrl|apiBase|serviceUrl|origin|BASE_URL)\}\//.test(t)
  ) {
    return true;
  }
  return false;
}

function lineMentionsAnyTaintedRoot(text: string, state: TaintState): boolean {
  for (const key of state.tainted.keys()) {
    const dot = key.indexOf('.');
    const root = dot > 0 ? key.slice(0, dot) : key;
    if (text.includes(root)) return true;
  }
  return false;
}

function detectSinksOnStmt(
  line: string,
  ext: string,
  state: TaintState,
  shellCalls: RegExp | null,
  resolveInlineSource?: (expr: string) => TaintOrigin | null,
): DetectedSinkHit[] {
  const hits: DetectedSinkHit[] = [];
  if (state.tainted.size === 0 && !resolveInlineSource) return hits;
  if (
    !line.includes('(') &&
    !line.includes('innerHTML') &&
    !line.includes('outerHTML') &&
    !line.includes('dangerouslySetInnerHTML')
  ) {
    return hits;
  }
  const isPython = ext === '.py';
  if (
    !ANY_SINK_LINE_RE.test(line) &&
    !shellCalls?.test(line) &&
    !(isPython && (line.includes('open(') || line.includes('compile(')))
  ) {
    return hits;
  }

  const checkExpr = (
    expr: string,
    sinkKind: DataflowSinkKind,
  ): { origin: TaintOrigin; guarded: boolean } | null => {
    const existing = lookupExprTaint(expr, state, isPython, sinkKind);
    const origin = existing?.origin ?? resolveInlineSource?.(expr);
    if (!origin) return null;
    const holdsInput = (part: string): boolean =>
      lookupExprTaint(part, state, isPython) !== null || !!resolveInlineSource?.(part);
    const harmlessIn = [...stillHarmless(expr, origin.harmlessIn)];
    if (isAnswer(expr, holdsInput)) harmlessIn.push('answer');
    if (cannotHarm(harmlessIn, sinkKind)) return null;
    return { origin: { ...origin, harmlessIn }, guarded: existing?.guarded ?? false };
  };

  // 1. Raw HTML sinks
  const isHtmlAssign =
    line.includes('.innerHTML') ||
    line.includes('.outerHTML') ||
    line.includes('dangerouslySetInnerHTML');
  const htmlOpen = isHtmlAssign ? -1 : openOfFirst(line, HTML_SINK_CALLS);
  const answerOpen = openOfFirst(line, HTML_ANSWER_CALLS);
  if (isHtmlAssign || htmlOpen >= 0) {
    const eqPos = line.indexOf('=');
    const expr =
      htmlOpen >= 0
        ? extractCallArgs(line, htmlOpen).join(', ')
        : eqPos >= 0
          ? line.slice(eqPos + 1)
          : line;
    const hit = checkExpr(expr, 'raw-html');
    if (hit) {
      hits.push({
        sinkKind: 'raw-html',
        origin: hit.origin,
        reaches: 'reaches raw HTML sink',
        sanitized: hit.guarded || hasSanitizerFor(expr, 'raw-html'),
      });
    }
  } else if (answerOpen >= 0 && (line.includes('<') || line.includes('html'))) {
    const args = extractCallArgs(line, answerOpen);
    const first = args[0] ?? '';
    const hit = checkExpr(first, 'raw-html');
    if (hit && (first.includes('<') || first.includes('${') || first.includes('+'))) {
      hits.push({
        sinkKind: 'raw-html',
        origin: hit.origin,
        reaches: 'interpolated into HTTP HTML response',
        sanitized: hit.guarded || hasSanitizerFor(first, 'raw-html'),
      });
    }
  }

  // 2. Shell / command execution sinks
  let shellOpen = openOfFirst(line, SHELL_SINK_CALLS);
  if (shellOpen < 0 && shellCalls) shellOpen = openOfMatch(line, shellCalls);
  if (shellOpen < 0 && !isPython && !line.includes('RegExp')) {
    shellOpen = openOfMatch(line, /(?<![\w$.])exec\s*\(/);
  }
  if (shellOpen < 0 && line.includes('shell:') && line.includes('true')) {
    shellOpen = openOfFirst(line, ['spawn(', 'spawnSync(']);
  }
  if (shellOpen >= 0) {
    const isSafeArgvNoShell =
      hasCall(line, 'execFile(') ||
      hasCall(line, 'execFileSync(') ||
      (openOfFirst(line, ['subprocess.run(', 'subprocess.Popen(', 'subprocess.call(']) >= 0 &&
        !line.includes('shell=True') &&
        !line.includes('shell = True')) ||
      (openOfFirst(line, ['exec.Command(', 'Command::new(']) >= 0 &&
        !line.includes('"sh"') &&
        !line.includes("'sh'") &&
        !line.includes('"bash"') &&
        !line.includes("'bash'") &&
        !line.includes('"cmd"'));
    const expr = hasCall(line, 'Command::new(')
      ? line.slice(shellOpen)
      : extractCallArgs(line, shellOpen).join(', ') || line;
    const hit = checkExpr(expr, 'shell');
    if (hit) {
      hits.push({
        sinkKind: 'shell',
        origin: hit.origin,
        reaches: 'reaches shell execution sink',
        sanitized: hit.guarded || isSafeArgvNoShell || hasSanitizerFor(expr, 'shell'),
      });
    }
  }

  // 3. SQL query sinks (only flag interpolated/concatenated query strings, never parameterized `?`/`$1`)
  for (const marker of SQL_SINK_CALLS) {
    const mIdx = callIndex(line, marker);
    if (mIdx < 0) continue;
    // `cp.exec(` starts a shell and asks no database.
    if (
      marker === '.exec(' &&
      (shellCalls?.test(line) || /(?:RE|Re|Regex|regex|pattern)\.exec\(/.test(line))
    )
      continue;
    const openIdx = mIdx + marker.length - 1;
    const args = extractCallArgs(line, openIdx);
    // In Go the context of the question stands before it.
    if (GO_CONTEXT_ARG_RE.test(args[0] ?? '')) args.shift();
    const queryArg = args[0] ?? '';
    if (!queryArg) continue;
    if (marker.endsWith('.get(') && STORE_KEY_RE.test(queryArg)) continue;

    const isPureQuotedLiteral =
      (queryArg.startsWith("'") && queryArg.endsWith("'") && !queryArg.includes('+')) ||
      (queryArg.startsWith('"') && queryArg.endsWith('"') && !queryArg.includes('+')) ||
      (queryArg.startsWith('`') && queryArg.endsWith('`') && !queryArg.includes('${'));
    if (isPureQuotedLiteral) {
      if (args.length > 1) {
        const bindHit = checkExpr(args.slice(1).join(', '), 'sql');
        if (bindHit) {
          hits.push({
            sinkKind: 'sql',
            origin: bindHit.origin,
            reaches: 'is bound to a parameter of the SQL query',
            sanitized: true,
          });
        }
      }
      break;
    }

    const hit = checkExpr(queryArg, 'sql');
    if (hit) {
      const looksInterpolated =
        queryArg.includes('${') ||
        queryArg.includes('+') ||
        queryArg.includes('f"') ||
        queryArg.includes("f'") ||
        queryArg.includes('.format(') ||
        queryArg.includes('Sprintf(') ||
        queryArg.includes('format!(') ||
        hit.origin.looksLikeSql === true ||
        SQL_VERB_RE.test(queryArg);
      if (looksInterpolated) {
        hits.push({
          sinkKind: 'sql',
          origin: hit.origin,
          reaches: 'interpolated into SQL query',
          sanitized: hit.guarded || hasSanitizerFor(queryArg, 'sql'),
        });
      }
    }
    break;
  }

  // 4. Filesystem path sinks
  const pythonOpen = isPython ? openOfMatch(line, /(?<![\w$])open\s*\(/) : -1;
  const fsOpenIdx = pythonOpen >= 0 ? pythonOpen : openOfFirst(line, FS_SINK_CALLS);
  if (fsOpenIdx >= 0) {
    const args = extractCallArgs(line, fsOpenIdx);
    const pathArg = args[0] ?? '';
    const hit = checkExpr(pathArg, 'fs-path');
    if (hit) {
      hits.push({
        sinkKind: 'fs-path',
        origin: hit.origin,
        reaches: 'flows into filesystem path operation',
        sanitized: hit.guarded || state.seenPathGuard || hasSanitizerFor(pathArg, 'fs-path'),
      });
    }
  }

  // 5. SSRF sinks (outbound HTTP/network client where URL/host is attacker-controlled)
  for (let si = 0; si < SSRF_SINK_CALLS.length; si++) {
    const spec = SSRF_SINK_CALLS[si]!;
    const idx = callIndex(line, spec.marker);
    if (idx < 0) continue;
    // Avoid matching `something.fetch(` unless standalone or `globalThis.fetch(` / `window.fetch(`
    if (spec.marker === 'fetch(' && idx > 0) {
      if (
        line[idx - 1] === '.' &&
        !line.slice(Math.max(0, idx - 12), idx).endsWith('globalThis.') &&
        !line.slice(Math.max(0, idx - 8), idx).endsWith('window.')
      ) {
        continue;
      }
    }
    const openIdx = idx + spec.marker.length - 1;
    const args = extractCallArgs(line, openIdx);
    const urlArg = args[spec.argIndex] ?? '';
    if (!urlArg || isConstantLocalBaseUrl(urlArg)) continue;
    if (hostIsFixed(urlArg, (part) => checkExpr(part, 'ssrf') !== null)) continue;
    const hit = checkExpr(urlArg, 'ssrf');
    if (hit) {
      hits.push({
        sinkKind: 'ssrf',
        origin: hit.origin,
        reaches: 'controls outbound request URL (SSRF)',
        sanitized: hit.guarded || hasSanitizerFor(urlArg, 'ssrf'),
      });
    }
    break;
  }

  // 6. Unsafe dynamic code execution sinks (`eval`, `new Function`, `vm.runInNewContext`, Python `exec`/`compile`)
  let dynOpenIdx = openOfFirst(line, DYNAMIC_EXEC_MARKERS);
  if (dynOpenIdx < 0) dynOpenIdx = openOfMatch(line, /(?<![\w$.])eval\s*\(/);
  if (dynOpenIdx < 0 && isPython) {
    dynOpenIdx = openOfMatch(line, /(?<![\w$.])(?:exec|compile)\s*\(/);
    // A pickle names the functions that run when it is read.
    if (dynOpenIdx < 0)
      dynOpenIdx = openOfMatch(line, /(?<!\w)(?:_|c)?(?:[pP]ickle|dill)\.loads?\(/);
  }
  if (dynOpenIdx >= 0) {
    const args = extractCallArgs(line, dynOpenIdx);
    const codeExpr = args.join(', ');
    const hit = checkExpr(codeExpr, 'dynamic-exec');
    if (hit) {
      hits.push({
        sinkKind: 'dynamic-exec',
        origin: hit.origin,
        reaches: 'flows into dynamic code execution sink',
        sanitized: hit.guarded || hasSanitizerFor(codeExpr, 'dynamic-exec'),
      });
    }
  }

  // 7. An answer that sends the browser on, where the address begins with the input
  const redirectOpen = openOfFirst(line, REDIRECT_CALLS);
  if (redirectOpen >= 0) {
    const [first = '', second] = extractCallArgs(line, redirectOpen);
    const address = second !== undefined && /^\d{3}$/.test(first.trim()) ? second : first;
    const value = leadingValue(address);
    const hit = value === null ? null : checkExpr(value, 'open-redirect');
    if (hit && value !== null) {
      hits.push({
        sinkKind: 'open-redirect',
        origin: hit.origin,
        reaches: 'decides where the browser is sent (open redirect)',
        sanitized:
          hit.guarded ||
          isPathGuarded(state, value.replaceAll('?.', '.'), 'open-redirect') ||
          hasSanitizerFor(address, 'open-redirect'),
      });
    }
  }

  return hits;
}

// ---------------------------------------------------------------------------
// Intra-Procedural CFG Interpreter & Return-Value Summaries
// ---------------------------------------------------------------------------

interface OutgoingTaintedCall {
  readonly calleeName: string;
  readonly argIndex: number;
  readonly line: number;
  readonly origin: TaintOrigin;
}

interface FunctionUnit {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly startLine: number;
  /** The first line behind the signature. */
  readonly bodyLine: number;
  /** What stands behind the signature on its own line, as in `function f() { return 1; }`. */
  readonly onHead: string;
  readonly endLine: number;
  readonly maxLines: number;
  readonly ext: string;
  readonly preciseId: number | null;
  readonly symbolId: number | null;
  readonly params: Array<{ name: string; raw: string }>;
  readonly isTauriCommand: boolean;
  readonly isHttpHandler: boolean;
  /** Names that hold what a request says from the first line on. */
  readonly given: readonly Given[];
  /** A function that stands in a call. The first and the last line belong to that call. */
  readonly inCall: boolean;
  /** Handlers inside this function. They are read on their own, and their lines not here. */
  readonly handlers: readonly Handler[];
  /** How this file starts a shell, besides the names that are always known. */
  readonly shellCalls: RegExp | null;
  /** How this file reads a request, besides the names that are always known. */
  readonly reads: RegExp | null;
  /** The ones of them that cannot hold a `/`. */
  readonly pathParts: RegExp | null;
}

interface ParamSinkSummary {
  readonly paramIdx: number;
  readonly sinkKind: DataflowSinkKind;
  readonly sinkLine: number;
  readonly reaches: string;
  readonly harmlessIn: HarmlessIn;
  readonly assignStep?: DataflowTraceStep;
}

interface ParamCallSummary {
  readonly paramIdx: number;
  readonly calleeName: string;
  readonly targetArgIdx: number;
  readonly callLine: number;
  readonly harmlessIn?: HarmlessIn;
}

interface ReturnSummary {
  readonly directSource: {
    readonly kind: DataflowSourceKind;
    readonly returnLine: number;
    readonly steps: readonly DataflowTraceStep[];
    readonly looksLikeSql?: boolean;
    readonly harmlessIn?: HarmlessIn;
  } | null;
  readonly directSourceFields: ReadonlyMap<
    string,
    {
      readonly kind: DataflowSourceKind;
      readonly returnLine: number;
      readonly steps: readonly DataflowTraceStep[];
      readonly harmlessIn?: HarmlessIn;
    }
  >;
  readonly fromParams: ReadonlySet<number>;
}

interface FunctionAnalysis {
  readonly unit: FunctionUnit;
  readonly directFindings: Array<{
    sourceKind: DataflowSourceKind;
    sinkKind: DataflowSinkKind;
    sinkLine: number;
    detail: string;
    origin: TaintOrigin;
  }>;
  readonly directOutgoing: OutgoingTaintedCall[];
  readonly paramSinks: ParamSinkSummary[];
  readonly paramCalls: ParamCallSummary[];
  readonly returnSummary: ReturnSummary;
  readonly sanitizedCount: number;
}

type ResolveReturnSummaryFn = (
  callerUnit: FunctionUnit,
  calleeName: string,
  callLine: number,
  taintedParamIdx: number | null,
) => {
  readonly calleeName: string;
  readonly calleePath: string;
  readonly summary: ReturnSummary;
} | null;

const JS_FAST_SOURCE_RE =
  /(?:process\.argv|searchParams\.get\(|ipcMain\.(?:handle|on)\(|(?:ev|event)\.data|addEventListener\(['"]message['"]|req\.(?:body|query|params|headers|url|(?:param|json|formData|parseBody)\()|ctx\.(?:query|params|headers)|request\.(?:body|query|params|headers|args|form|json|get_json|values|GET|POST))/;

function fileHasPotentialSource(text: string, ext: string): boolean {
  if (ext === '.py') {
    if (text.includes('sys.argv')) return true;
    if (text.includes('request.') && (hasRequestHttpField(text) || PY_REQUEST_RE.test(text)))
      return true;
    return mayHoldRoutes(text, ext);
  }
  if (ext === '.go') {
    return (
      text.includes('os.Args') ||
      text.includes('r.URL.Query(') ||
      text.includes('r.FormValue(') ||
      text.includes('r.PostFormValue(') ||
      text.includes('r.Header.Get(')
    );
  }
  if (ext === '.rs') {
    return (
      text.includes('env::args') ||
      text.includes('tauri::command') ||
      text.includes('Query<') ||
      text.includes('Path<') ||
      text.includes('Json<') ||
      text.includes('Form<')
    );
  }
  // JS/TS: single-pass compiled regex (2.4x faster than 10 sequential whole-file .includes() passes).
  return JS_FAST_SOURCE_RE.test(text) || mayHoldRoutes(text, ext);
}

/** The same for a whole file, whose place can say what is given to its functions. */
function fileMayHoldSource(path: string, text: string, ext: string): boolean {
  if (fileHasPotentialSource(text, ext)) return true;
  if (ext === '.go') return goRequestReads(text)?.test(text) ?? false;
  return ext !== '.py' && ext !== '.rs' && mayBeGiven(path, text);
}

function fileHasPotentialSink(text: string): boolean {
  return ANY_SINK_LINE_RE.test(text);
}

/** The text of the scripts in a Vue or a Svelte file. Everything else is an empty line. */
function onlyScripts(text: string): string {
  let out = '';
  let at = 0;
  const blank = (to: number): string => text.slice(at, to).replace(/[^\n]+/g, '');
  for (const { start, end } of scriptParts(text)) {
    out += `${blank(start)}${text.slice(start, end)}`;
    at = end;
  }
  return out + blank(text.length);
}

/** The lines that stand in no function, and null for the others. */
function linesOutside(lines: readonly string[], units: readonly FunctionUnit[]): (string | null)[] {
  const out: (string | null)[] = [...lines];
  for (const u of units) {
    const open = u.inCall ? 1 : 0;
    out.fill(null, u.startLine + open - 1, u.endLine - open);
  }
  return out;
}

/** What stands in no function of a file, as if it were one. */
function moduleUnit(
  file: { readonly path: string; readonly ext: string; readonly lines: number },
  endLine: number,
  shellCalls: RegExp | null,
): FunctionUnit {
  return {
    key: `${file.path}:1:<module>`,
    path: file.path,
    name: '<module>',
    startLine: 1,
    bodyLine: 1,
    onHead: '',
    endLine,
    maxLines: file.lines,
    ext: file.ext,
    preciseId: null,
    symbolId: null,
    params: [],
    isTauriCommand: false,
    isHttpHandler: false,
    given: [],
    inCall: false,
    handlers: [],
    shellCalls,
    reads: null,
    pathParts: null,
  };
}

interface UnitLine {
  readonly ln: number;
  readonly raw: string;
  readonly stripped: string;
}

/** The statements of a function, and why they are not all of them. */
function statementsOf(
  unit: FunctionUnit,
  lines: readonly string[],
): { list: UnitLine[]; left: string | null } {
  const isPython = unit.ext === '.py';
  const list: UnitLine[] = [];
  let left: string | null = null;
  const tooLong = (ln: number, text: string): void => {
    if (mayMatter(text, unit.ext)) left ??= `line ${ln} is too long to follow a data flow in it`;
  };
  const add = (ln: number, raw: string): boolean => {
    if (list.length >= MAX_AST_NODES) {
      if (!mayMatter(raw, unit.ext)) return true;
      left ??= `the function at line ${unit.startLine} is too long to follow a data flow to its end`;
      return false;
    }
    const last = list.at(-1);
    // Only the first of these lines names the program: `Command::new("sh")`, `.arg("-c")`, `.arg(dir)`.
    if (unit.ext === '.rs' && last?.stripped.includes('Command::new(') && /^\s*\./.test(raw)) {
      const stripped = `${last.stripped}${stripLineComment(raw, false).trim()}`;
      if (stripped.length > MAX_STATEMENT_CHARS) tooLong(ln, stripped);
      else list[list.length - 1] = { ...last, stripped };
    } else if (raw.length > MAX_STATEMENT_CHARS) tooLong(ln, raw);
    else list.push({ ln, raw, stripped: stripLineComment(raw, isPython) });
    return true;
  };
  if (unit.bodyLine > unit.startLine) {
    const head = lines
      .slice(unit.startLine - 1, unit.bodyLine - 1)
      .find((l) => l.length > MAX_LINE_CHARS);
    if (head !== undefined) tooLong(unit.bodyLine - 1, head);
  }
  // The signature itself is not among them, so that its `{` does not count as a block.
  for (const part of splitStatements(unit.onHead)) add(unit.bodyLine - 1, part);
  for (let ln = unit.bodyLine; ln <= Math.min(lines.length, unit.endLine); ln++) {
    if (unit.handlers.some((h) => ln > h.startLine && ln < h.endLine)) continue;
    const raw = lines[ln - 1] ?? '';
    if (raw === '') continue;
    if (raw.length > MAX_LINE_CHARS) {
      tooLong(ln, raw);
      continue;
    }
    const text = isPython && raw.includes(';') ? stripLineComment(raw, true) : raw;
    const parts = text.includes(';') ? splitStatements(text) : [text];
    // In Python the spaces before a statement say how deep it stands.
    if (isPython && parts.length > 1) {
      const deep = /^\s*/.exec(raw)?.[0] ?? '';
      for (const [i, part] of parts.entries()) parts[i] = `${deep}${part.trim()}`;
    }
    if (!parts.every((part) => add(ln, part))) break;
  }
  return { list, left };
}

/** Whether a text that was not searched holds an input or a dangerous call. */
function mayMatter(text: string, ext: string): boolean {
  return fileHasPotentialSource(text, ext) || fileHasPotentialSink(text);
}

function parseUnitAst(unit: FunctionUnit, lines: readonly string[]): StmtNode[] {
  const { list } = statementsOf(unit, lines);
  return unit.ext === '.py' ? parsePythonBodyAst(list) : parseBraceBodyAst(list);
}

const DATAFLOW_HEX64_RE = /^[0-9a-f]{64}$/;
const GLOBAL_SOURCE_FLAG_CACHE = new Map<string, boolean>();
const GLOBAL_SOURCE_FLAG_MAX = 8_000;
const GLOBAL_UNIT_AST_CACHE = new Map<string, StmtNode[]>();
const GLOBAL_UNIT_AST_MAX = 2_000;

function getCachedFileSourceFlag(path: string, sha256?: string): boolean | undefined {
  if (!sha256 || !DATAFLOW_HEX64_RE.test(sha256)) return undefined;
  return GLOBAL_SOURCE_FLAG_CACHE.get(`${path}\u0000${sha256}`);
}

function setCachedFileSourceFlag(path: string, sha256: string | undefined, value: boolean): void {
  if (!sha256 || !DATAFLOW_HEX64_RE.test(sha256)) return;
  if (GLOBAL_SOURCE_FLAG_CACHE.size >= GLOBAL_SOURCE_FLAG_MAX) {
    const oldest = GLOBAL_SOURCE_FLAG_CACHE.keys().next().value;
    if (oldest !== undefined) GLOBAL_SOURCE_FLAG_CACHE.delete(oldest);
  }
  GLOBAL_SOURCE_FLAG_CACHE.set(`${path}\u0000${sha256}`, value);
}

const SNAPSHOT_SOURCE_FLAG_CACHE = new WeakMap<OpenSnapshot, Map<string, boolean>>();
const SNAPSHOT_ALLOWED_FILES_CACHE = new WeakMap<
  OpenSnapshot,
  {
    readonly filesRef: readonly unknown[];
    readonly allowedFiles: ReadonlyArray<{
      path: string;
      lines: number;
      ext: string;
      sha256?: string;
    }>;
    readonly allowedByPath: ReadonlyMap<
      string,
      { path: string; lines: number; ext: string; sha256?: string }
    >;
  }
>();

const JS_BASE_SOURCE_NEEDLES = [
  'process.argv',
  'searchParams.get(',
  'ipcMain.handle(',
  'ipcMain.on(',
  'ev.data',
  'event.data',
  "addEventListener('message'",
  'addEventListener("message"',
] as const;
const REQ_FIELD_NEEDLES = [
  'req.body',
  'req.query',
  'req.params',
  'req.headers',
  'req.url',
  'req.param(',
  'req.json(',
  'req.formData(',
  'req.parseBody(',
] as const;
const CTX_FIELD_NEEDLES = ['ctx.query', 'ctx.params', 'ctx.headers'] as const;
const REQUEST_FIELD_NEEDLES = [
  'request.body',
  'request.query',
  'request.params',
  'request.headers',
  'request.args',
  'request.form',
  'request.json',
  'request.get_json',
  'request.values',
  'request.GET',
  'request.POST',
] as const;
const PY_BASE_SOURCE_NEEDLES = ['sys.argv'] as const;
const PY_REQUEST_NEEDLES = [
  'request.data',
  'request.get_data',
  'request.files',
  'request.cookies',
] as const;
const GO_SOURCE_NEEDLES = [
  'os.Args',
  'r.URL.Query(',
  'r.FormValue(',
  'r.PostFormValue(',
  'r.Header.Get(',
] as const;
const RS_SOURCE_NEEDLES = [
  'env::args',
  'tauri::command',
  'Query<',
  'Path<',
  'Json<',
  'Form<',
] as const;

/**
 * Finds all 1-based line numbers in `text` that contain a potential boundary source marker using
 * whole-file native SIMD `indexOf` jumps instead of scanning every line individually.
 */
function collectPotentialSourceLines(text: string, ext: string, reads: RegExp | null): number[] {
  const hitOffsets: number[] = [];
  const scanNeedles = (list: readonly string[]): void => {
    for (let ni = 0; ni < list.length; ni++) {
      const needle = list[ni]!;
      let pos = text.indexOf(needle, 0);
      while (pos !== -1) {
        hitOffsets.push(pos);
        if (hitOffsets.length >= 2_048) return;
        pos = text.indexOf(needle, pos + needle.length);
      }
    }
  };
  if (ext === '.py') {
    scanNeedles(PY_BASE_SOURCE_NEEDLES);
    if (text.includes('request.')) {
      scanNeedles(REQUEST_FIELD_NEEDLES);
      scanNeedles(PY_REQUEST_NEEDLES);
    }
  } else if (ext === '.go') {
    scanNeedles(GO_SOURCE_NEEDLES);
    if (reads) for (const m of text.matchAll(new RegExp(reads, 'g'))) hitOffsets.push(m.index);
  } else if (ext === '.rs') {
    scanNeedles(RS_SOURCE_NEEDLES);
  } else {
    scanNeedles(JS_BASE_SOURCE_NEEDLES);
    if (text.includes('req.')) scanNeedles(REQ_FIELD_NEEDLES);
    if (text.includes('ctx.')) scanNeedles(CTX_FIELD_NEEDLES);
    if (text.includes('request.')) scanNeedles(REQUEST_FIELD_NEEDLES);
  }
  if (hitOffsets.length === 0) return [];
  hitOffsets.sort((a, b) => a - b);
  const lines: number[] = [];
  let countedPos = 0;
  let currentLine = 1;
  let lastLine = -1;
  for (let i = 0; i < hitOffsets.length; i++) {
    const off = hitOffsets[i]!;
    let nl = text.indexOf('\n', countedPos);
    while (nl !== -1 && nl < off) {
      currentLine++;
      nl = text.indexOf('\n', nl + 1);
    }
    countedPos = off;
    if (currentLine !== lastLine) {
      lines.push(currentLine);
      lastLine = currentLine;
    }
  }
  return lines;
}

function hasLineInRange(
  sortedLines: readonly number[],
  startLine: number,
  endLine: number,
): boolean {
  if (sortedLines.length === 0) return false;
  let lo = 0;
  let hi = sortedLines.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = sortedLines[mid]!;
    if (v < startLine) lo = mid + 1;
    else if (v > endLine) hi = mid - 1;
    else return true;
  }
  return false;
}

function analyzeFunctionBody(
  unit: FunctionUnit,
  lines: readonly string[],
  sourceId: string,
  commit: string,
  modeOpts: {
    readonly runDirect: boolean;
    readonly onlyParamIdx?: number;
    readonly returnParamIdx?: number;
    readonly computeReturn?: boolean;
    readonly computeParamReturns?: boolean;
    readonly allowCallerReturnedSources?: boolean;
    readonly knownDirectSource?: boolean;
    readonly fileSha256?: string;
  },
  resolveReturnSummary?: ResolveReturnSummaryFn,
  astCache?: Map<string, StmtNode[]>,
): FunctionAnalysis {
  const isPython = unit.ext === '.py';
  const isRust = unit.ext === '.rs';
  const directFindings: FunctionAnalysis['directFindings'] = [];
  const directOutgoing: OutgoingTaintedCall[] = [];
  const paramSinks: ParamSinkSummary[] = [];
  const paramCalls: ParamCallSummary[] = [];
  let directReturnSource: ReturnSummary['directSource'] = null;
  const directReturnFields = new Map<
    string,
    {
      readonly kind: DataflowSourceKind;
      readonly returnLine: number;
      readonly steps: readonly DataflowTraceStep[];
      readonly harmlessIn?: HarmlessIn;
    }
  >();
  const returnFromParams = new Set<number>();
  let sanitizedCount = 0;

  const end = Math.min(lines.length, unit.endLine);
  if (
    modeOpts.runDirect &&
    !modeOpts.knownDirectSource &&
    !modeOpts.allowCallerReturnedSources &&
    !modeOpts.computeReturn &&
    !unit.isTauriCommand &&
    !unit.isHttpHandler
  ) {
    let anySource = false;
    for (let ln = unit.startLine; ln <= end; ln++) {
      const raw = lines[ln - 1] ?? '';
      if (raw.length <= MAX_LINE_CHARS && fileHasPotentialSource(raw, unit.ext)) {
        anySource = true;
        break;
      }
    }
    if (!anySource && modeOpts.onlyParamIdx === undefined) {
      return {
        unit,
        directFindings,
        directOutgoing,
        paramSinks,
        paramCalls,
        returnSummary: {
          directSource: null,
          directSourceFields: directReturnFields,
          fromParams: returnFromParams,
        },
        sanitizedCount,
      };
    }
  }

  const astKey =
    unit.name !== '<module>' && modeOpts.fileSha256 && DATAFLOW_HEX64_RE.test(modeOpts.fileSha256)
      ? `${unit.key}\u0000${modeOpts.fileSha256}`
      : '';
  let ast = astCache?.get(unit.key) ?? (astKey ? GLOBAL_UNIT_AST_CACHE.get(astKey) : undefined);
  if (!ast) {
    ast = parseUnitAst(unit, lines);
    if (astCache && unit.name !== '<module>') astCache.set(unit.key, ast);
    if (astKey) {
      if (GLOBAL_UNIT_AST_CACHE.size >= GLOBAL_UNIT_AST_MAX) {
        const oldest = GLOBAL_UNIT_AST_CACHE.keys().next().value;
        if (oldest !== undefined) GLOBAL_UNIT_AST_CACHE.delete(oldest);
      }
      GLOBAL_UNIT_AST_CACHE.set(astKey, ast);
    }
  }
  let redirects: boolean | null = null;
  /** Whether a redirect stands in this function. */
  const sendsOn = (): boolean => {
    redirects ??= lines.slice(unit.startLine - 1, end).some((l) => l.includes('.redirect('));
    return redirects;
  };
  const seenSinkLine = new Set<string>();
  const seenCallKey = new Set<string>();
  let evalSteps = 0;
  const MAX_EVAL_STEPS = 4 * MAX_AST_NODES;

  const sourceKindOf = (expr: string): DataflowSourceKind | null =>
    detectDirectSourceKind(expr, unit.ext) ?? (unit.reads?.test(expr) ? 'http' : null);

  /** Whether the request is read in a way that usually says which thing is meant. */
  const namesAThing = (expr: string): boolean =>
    isPython
      ? PY_REQUEST_RE.test(expr) && !hasRequestHttpField(expr)
      : unit.reads?.test(expr) === true && !GO_REQUEST_RE.test(expr);

  const bringsInput = (expr: string, state: TaintState, mode: 'direct' | 'param'): boolean => {
    if (hasAnySanitizer(expr)) return false;
    if (mode === 'direct' && sourceKindOf(expr)) return true;
    const hit = lookupExprTaint(expr, state, isPython);
    return hit !== null && !hit.guarded;
  };

  /** Whether all input in `text` is an ending of a file name or a part of the address without a `/`. */
  const holdsNoFolder = (text: string, isInput: (part: string) => boolean): boolean => {
    let rest = text.replace(FILE_ENDING_RE, '""');
    if (unit.pathParts) rest = rest.replace(unit.pathParts, '""');
    return rest !== text && !isInput(rest);
  };

  /** For which calls the value of `text` is harmless, when `was` says it of the input in it. */
  const harmlessAs = (
    text: string,
    state: TaintState,
    was?: HarmlessIn,
    /** What the called function gives back is known. */
    followed = false,
  ): HarmlessIn | undefined => {
    const out = new Set(stillHarmless(text, was));
    if (!was && namesAThing(text)) out.add('names a thing');
    if (leadingValue(text) === null || onlyWhereItCameFrom(text)) out.add('open-redirect');
    const isInput = (part: string): boolean =>
      sourceKindOf(part) !== null || lookupExprTaint(part, state, isPython) !== null;
    if (!followed && isAnswer(text, isInput)) out.add('answer');
    if (hostIsFixed(text, isInput)) out.add('ssrf');
    if (holdsNoFolder(text, isInput)) out.add('fs-path');
    if (SIGNED_RE.test(text)) out.add('dynamic-exec');
    return out.size > 0 ? [...out] : undefined;
  };

  /** The names of this function that begin as an SQL text, for one that grows with `+=`. */
  let sqlNames: ReadonlySet<string> | null = null;
  const beginsAsSql = (name: string): boolean => {
    sqlNames ??= new Set(
      [
        ...lines
          .slice(unit.startLine - 1, end)
          .join('\n')
          .matchAll(SQL_BEGINS_RE),
      ].map((m) => m[1] ?? ''),
    );
    return sqlNames.has(name);
  };

  const evalSimpleStmt = (
    ln: number,
    text: string,
    state: TaintState,
    mode: 'direct' | 'param',
    trackedParamIdx: number | null,
    recordSideEffects: boolean,
  ): void => {
    if (!text) return;

    const directStmtSource = mode === 'direct' ? sourceKindOf(text) : null;

    // Ultra-fast skip: when no variables are tainted and no direct boundary source appears on this
    // statement, the ONLY way taint can enter is an assignment whose RHS calls a source-returning helper.
    if (state.tainted.size === 0 && !directStmtSource) {
      if (!text.includes('=') || !text.includes('(')) return;
    } else if (
      // Inline assertion guard statement (`assertSafe(x)`, `assert(isSafe(x))`, `validateOrThrow(x)`).
      /^(?:assert|assertSafe|validateOrThrow|checkRepoRoot|confinePath)\s*\(/.test(text) ||
      /^(?:assert)\s+/.test(text)
    ) {
      const open = text.indexOf('(');
      const inner = open >= 0 ? extractCallArgs(text, open).join(', ') : text.slice(7);
      for (const g of extractAtomicGuard(inner, isPython)) {
        if (g.holdsWhenTrue) addGuard(state, g.accessPath, g.scope);
      }
      if (/^(?:assertSafe|validateOrThrow)\s*\(/.test(text) && open >= 0) {
        for (const p of extractAccessPaths(extractCallArgs(text, open)[0] ?? '', isPython)) {
          addGuard(state, p, '*');
        }
      }
    }

    // Werkzeug's check throws when the path leaves its folder.
    if (/^safe_join\s*\(/.test(text)) state.seenPathGuard = true;
    // Go asks this how a path stands to its folder, and turns back when it is not inside.
    if (text.includes('filepath.Rel(')) state.seenPathGuard = true;

    // 1. Assignment / field-sensitive propagation / inter-procedural return summary lookup
    const assign = parseAssignment(text);
    // What is put behind a text can only make it dangerous, never clean.
    const added = assign && assign.kind !== 'destructure' ? assign.added : undefined;
    const addsNothing = added !== undefined && !bringsInput(added, state, mode);
    if (assign && !addsNothing) {
      const loc = makeLoc(sourceId, commit, unit.path, ln, ln, unit.maxLines);

      if (assign.kind === 'vars' && assign.targets.length === 1) {
        const target = assign.targets[0]!;
        const objFields = parseObjectLiteralFields(assign.rhs);
        if (objFields !== null) {
          // Field-sensitive object literal: `{ raw: req.body.raw, safe: 'const' }`
          clearTaintPath(state, target);
          state.cleanPaths.delete(target);
          for (const entry of objFields) {
            const fieldPath = `${target}.${entry.key}`;
            const fSrc = directStmtSource ? sourceKindOf(entry.valueExpr) : null;
            const fTaint = lookupExprTaint(entry.valueExpr, state, isPython);
            const isSan = fSrc || fTaint ? hasAnySanitizer(entry.valueExpr) : false;
            if ((fSrc || fTaint) && !isSan && !(fTaint && fTaint.guarded && !fSrc)) {
              if (fSrc) {
                setTaintPath(state, fieldPath, {
                  kind: fSrc,
                  paramIdx: null,
                  varName: fieldPath,
                  harmlessIn: harmlessAs(entry.valueExpr, state),
                  steps: [
                    {
                      role: 'source',
                      symbol: fieldPath,
                      detail: `${fSrc.toUpperCase()} boundary input bound to "${fieldPath}"`,
                      loc,
                    },
                  ],
                });
              } else if (fTaint) {
                setTaintPath(state, fieldPath, {
                  kind: fTaint.origin.kind,
                  paramIdx: fTaint.origin.paramIdx,
                  varName: fieldPath,
                  looksLikeSql: fTaint.origin.looksLikeSql,
                  harmlessIn: harmlessAs(entry.valueExpr, state, fTaint.origin.harmlessIn),
                  steps: [
                    ...fTaint.origin.steps.slice(0, 6),
                    {
                      role: 'assign',
                      symbol: fieldPath,
                      detail: `Assigned from tainted "${fTaint.origin.varName}" to "${fieldPath}"`,
                      loc,
                    },
                  ],
                });
              }
            } else {
              if ((fSrc || fTaint) && recordSideEffects) sanitizedCount++;
              state.tainted.delete(fieldPath);
              if (state.tainted.size > 0) state.cleanPaths.add(fieldPath);
            }
          }
          // Fall through to sink/call checks only if needed (object literal itself isn't a sink).
          return;
        }
      }

      if (assign.kind === 'destructure') {
        const rhsSource = directStmtSource ? sourceKindOf(assign.rhs) : null;
        const rhsBasePath = ACCESS_PATH_RE.test(assign.rhs) ? assign.rhs : null;
        const rhsWholeHit = rhsBasePath ? null : lookupExprTaint(assign.rhs, state, isPython);
        for (const { prop, local } of assign.fields) {
          if (rhsSource) {
            setTaintPath(state, local, {
              kind: rhsSource,
              paramIdx: null,
              varName: local,
              harmlessIn: harmlessAs(assign.rhs, state),
              steps: [
                {
                  role: 'source',
                  symbol: local,
                  detail: `${rhsSource.toUpperCase()} boundary input destructured into "${local}"`,
                  loc,
                },
              ],
            });
            continue;
          }
          const fieldHit = rhsBasePath
            ? lookupPathInState(`${rhsBasePath}.${prop}`, state)
            : rhsWholeHit;
          if (fieldHit && !fieldHit.guarded) {
            setTaintPath(state, local, {
              kind: fieldHit.origin.kind,
              paramIdx: fieldHit.origin.paramIdx,
              varName: local,
              looksLikeSql: fieldHit.origin.looksLikeSql,
              harmlessIn: harmlessAs(assign.rhs, state, fieldHit.origin.harmlessIn),
              steps: [
                ...fieldHit.origin.steps.slice(0, 6),
                {
                  role: 'assign',
                  symbol: local,
                  detail: `Destructured field "${prop}" from tainted "${fieldHit.origin.varName}" into "${local}"`,
                  loc,
                },
              ],
            });
          } else {
            if (fieldHit?.guarded && recordSideEffects) sanitizedCount++;
            clearTaintPath(state, local);
          }
        }
        return;
      }

      // Evaluate RHS: direct source, helper return summary, or local/field taint
      const rhsSource = directStmtSource ? sourceKindOf(assign.rhs) : null;
      let rhsOrigin: TaintOrigin | null = null;
      let rhsGuarded = false;
      let followed = false;
      let returnedFields: ReturnSummary['directSourceFields'] | null = null;

      if (rhsSource) {
        rhsOrigin = {
          kind: rhsSource,
          paramIdx: null,
          varName:
            assign.kind === 'prop' ? `${assign.objectPath}.${assign.prop}` : assign.targets[0]!,
          steps: [
            {
              role: 'source',
              symbol:
                assign.kind === 'prop' ? `${assign.objectPath}.${assign.prop}` : assign.targets[0]!,
              detail: `${rhsSource.toUpperCase()} boundary input bound to "${assign.kind === 'prop' ? `${assign.objectPath}.${assign.prop}` : assign.targets[0]!}"`,
              loc,
            },
          ],
        };
      } else {
        // Check inter-procedural return summary if RHS is a call `callee(...)`
        const topCall =
          resolveReturnSummary &&
          assign.rhs.includes('(') &&
          (mode === 'direct' || state.tainted.size > 0)
            ? parseTopCallExpr(assign.rhs)
            : null;
        if (topCall && resolveReturnSummary) {
          let taintedArgIdx: number | null = null;
          if (state.tainted.size > 0) {
            for (let ai = 0; ai < topCall.args.length; ai++) {
              const argHit = lookupExprTaint(topCall.args[ai] ?? '', state, isPython);
              if (argHit && !argHit.guarded) {
                taintedArgIdx = ai;
                break;
              }
            }
          }
          const retInfo =
            mode === 'direct' || taintedArgIdx !== null
              ? resolveReturnSummary(unit, topCall.calleeName, ln, taintedArgIdx)
              : null;
          if (retInfo) {
            followed = true;
            if (mode === 'direct' && retInfo.summary.directSource) {
              const ds = retInfo.summary.directSource;
              rhsOrigin = {
                kind: ds.kind,
                paramIdx: null,
                varName:
                  assign.kind === 'prop'
                    ? `${assign.objectPath}.${assign.prop}`
                    : assign.targets[0]!,
                looksLikeSql: ds.looksLikeSql,
                harmlessIn: ds.harmlessIn,
                steps: [
                  ...ds.steps.slice(0, 5),
                  {
                    role: 'call',
                    symbol: retInfo.calleeName,
                    detail: `Returned tainted ${ds.kind} value from ${retInfo.calleeName}()`,
                    loc,
                  },
                ],
              };
            } else if (mode === 'direct' && retInfo.summary.directSourceFields.size > 0) {
              returnedFields = retInfo.summary.directSourceFields;
            } else if (retInfo.summary.fromParams.size > 0) {
              for (let ai = 0; ai < topCall.args.length; ai++) {
                if (!retInfo.summary.fromParams.has(ai)) continue;
                const argHit = lookupExprTaint(topCall.args[ai] ?? '', state, isPython);
                if (argHit && !argHit.guarded) {
                  rhsOrigin = {
                    kind: argHit.origin.kind,
                    paramIdx: argHit.origin.paramIdx,
                    varName:
                      assign.kind === 'prop'
                        ? `${assign.objectPath}.${assign.prop}`
                        : assign.targets[0]!,
                    looksLikeSql: argHit.origin.looksLikeSql,
                    harmlessIn: argHit.origin.harmlessIn,
                    steps: [
                      ...argHit.origin.steps.slice(0, 5),
                      {
                        role: 'call',
                        symbol: retInfo.calleeName,
                        detail: `Returned tainted arg #${ai + 1} via ${retInfo.calleeName}()`,
                        loc,
                      },
                    ],
                  };
                  break;
                }
              }
            }
          }
        }

        if (!rhsOrigin && !returnedFields && state.tainted.size > 0) {
          const exprHit = lookupExprTaint(assign.rhs, state, isPython);
          if (exprHit) {
            rhsOrigin = exprHit.origin;
            rhsGuarded = exprHit.guarded;
          }
        }
      }

      if ((rhsOrigin || returnedFields) && hasAnySanitizer(assign.rhs)) {
        if (recordSideEffects) sanitizedCount++;
        rhsOrigin = null;
        returnedFields = null;
      }
      const harmlessIn = rhsOrigin
        ? harmlessAs(assign.rhs, state, rhsOrigin.harmlessIn, followed)
        : undefined;

      if (assign.kind === 'prop') {
        const fullPath = `${assign.objectPath}.${assign.prop}`;
        if (rhsOrigin && !rhsGuarded) {
          const looksSql =
            SQL_VERB_RE.test(assign.rhs) &&
            (assign.rhs.includes('${') ||
              assign.rhs.includes('+') ||
              assign.rhs.includes('format'));
          setTaintPath(state, fullPath, {
            kind: rhsOrigin.kind,
            paramIdx: rhsOrigin.paramIdx,
            varName: fullPath,
            looksLikeSql: rhsOrigin.looksLikeSql || looksSql || undefined,
            harmlessIn,
            steps: rhsSource
              ? rhsOrigin.steps
              : [
                  ...rhsOrigin.steps.slice(0, 6),
                  {
                    role: 'assign',
                    symbol: fullPath,
                    detail: `Assigned from tainted "${rhsOrigin.varName}" to "${fullPath}"`,
                    loc,
                  },
                ],
          });
        } else {
          if (rhsGuarded && recordSideEffects) sanitizedCount++;
          state.tainted.delete(fullPath);
          if (state.tainted.size > 0) state.cleanPaths.add(fullPath);
        }
      } else if (returnedFields && assign.targets.length === 1) {
        const target = assign.targets[0]!;
        clearTaintPath(state, target);
        state.cleanPaths.delete(target);
        for (const [fk, fv] of returnedFields) {
          const fp = `${target}.${fk}`;
          setTaintPath(state, fp, {
            kind: fv.kind,
            paramIdx: null,
            varName: fp,
            harmlessIn: fv.harmlessIn,
            steps: [
              ...fv.steps.slice(0, 5),
              {
                role: 'assign',
                symbol: fp,
                detail: `Returned tainted field "${fk}" bound to "${fp}"`,
                loc,
              },
            ],
          });
        }
      } else if (rhsOrigin && !rhsGuarded) {
        const looksSql =
          (added !== undefined && beginsAsSql(assign.targets[0] ?? '')) ||
          (SQL_VERB_RE.test(assign.rhs) &&
            (assign.rhs.includes('${') ||
              assign.rhs.includes('+') ||
              assign.rhs.includes('format') ||
              assign.rhs.includes('Sprintf')));
        for (const target of assign.targets) {
          if (state.tainted.size >= MAX_TAINTED_VARS) break;
          setTaintPath(state, target, {
            kind: rhsOrigin.kind,
            paramIdx: rhsOrigin.paramIdx,
            varName: target,
            looksLikeSql: rhsOrigin.looksLikeSql || looksSql || undefined,
            harmlessIn,
            steps:
              rhsSource || rhsOrigin.steps[rhsOrigin.steps.length - 1]?.role === 'call'
                ? rhsOrigin.steps
                : [
                    ...rhsOrigin.steps.slice(0, 6),
                    {
                      role: 'assign',
                      symbol: target,
                      detail: `Assigned from tainted "${rhsOrigin.varName}" to "${target}"`,
                      loc,
                    },
                  ],
          });
        }
      } else {
        if (rhsGuarded && recordSideEffects) sanitizedCount++;
        for (const target of assign.targets) clearTaintPath(state, target);
      }
    }

    if (!recordSideEffects) return;

    // Fast path: when no tainted root identifier appears in this statement (and no direct boundary
    // source is present), neither sinks nor outgoing calls on this statement can observe taint.
    const hasTaintedRef = state.tainted.size > 0 && lineMentionsAnyTaintedRoot(text, state);
    if (!hasTaintedRef && !directStmtSource) {
      return;
    }

    const resolveInlineSource = directStmtSource
      ? (expr: string): TaintOrigin | null => {
          const kind = sourceKindOf(expr);
          if (!kind) return null;
          const label = expr.trim().slice(0, 64) || kind;
          const inlineLoc = makeLoc(sourceId, commit, unit.path, ln, ln, unit.maxLines);
          return {
            kind,
            paramIdx: null,
            varName: label,
            harmlessIn: harmlessAs(expr, state),
            steps: [
              {
                role: 'source',
                symbol: label,
                detail: `${kind.toUpperCase()} boundary input passed directly`,
                loc: inlineLoc,
              },
            ],
          };
        }
      : undefined;

    // 2. Check sinks on this statement (strictly using current CFG-dominated `state`).
    const sinkHits = detectSinksOnStmt(text, unit.ext, state, unit.shellCalls, resolveInlineSource);
    for (const hit of sinkHits) {
      if (hit.sanitized) {
        sanitizedCount++;
        continue;
      }
      const dedup = `${mode}:${trackedParamIdx ?? -1}:${hit.sinkKind}:${ln}`;
      if (seenSinkLine.has(dedup)) continue;
      seenSinkLine.add(dedup);
      if (mode === 'direct') {
        directFindings.push({
          sourceKind: hit.origin.kind,
          sinkKind: hit.sinkKind,
          sinkLine: ln,
          detail: `Untrusted ${hit.origin.kind} input ${hit.reaches}`,
          origin: hit.origin,
        });
      } else if (trackedParamIdx !== null) {
        paramSinks.push({
          paramIdx: trackedParamIdx,
          sinkKind: hit.sinkKind,
          sinkLine: ln,
          reaches: hit.reaches,
          harmlessIn: hit.origin.harmlessIn ?? [],
          ...(hit.origin.steps.length > 1
            ? { assignStep: hit.origin.steps[hit.origin.steps.length - 1] }
            : {}),
        });
      }
    }

    // 3. Check outgoing function calls passing tainted arguments (or direct inline sources).
    if ((hasTaintedRef || directStmtSource) && ln > unit.startLine) {
      let searchFrom = 0;
      let callsChecked = 0;
      while (searchFrom < text.length && callsChecked < 8) {
        const openIdx = text.indexOf('(', searchFrom);
        if (openIdx <= 0) break;
        searchFrom = openIdx + 1;
        let idEnd = openIdx;
        while (idEnd > 0 && (text[idEnd - 1] === ' ' || text[idEnd - 1] === '\t')) idEnd--;
        let idStart = idEnd;
        while (idStart > 0 && isIdentCharCode(text.charCodeAt(idStart - 1))) idStart--;
        const calleeName = text.slice(idStart, idEnd);
        if (!calleeName || calleeName === unit.name || BUILTIN_CALLEE_NAMES.has(calleeName)) {
          continue;
        }
        callsChecked++;
        const args = extractCallArgs(text, openIdx);
        for (let ai = 0; ai < args.length; ai++) {
          const argExpr = args[ai] ?? '';
          if (hasSanitizerFor(argExpr)) continue;
          const existingHit = lookupExprTaint(argExpr, state, isPython);
          const inlineOrigin =
            !existingHit && resolveInlineSource ? resolveInlineSource(argExpr) : null;
          const origin = existingHit && !existingHit.guarded ? existingHit.origin : inlineOrigin;
          if (!origin) continue;
          const ck = `${mode}:${trackedParamIdx ?? -1}:${calleeName}:${ai}:${ln}`;
          if (seenCallKey.has(ck)) continue;
          seenCallKey.add(ck);
          if (mode === 'direct') {
            directOutgoing.push({
              calleeName,
              argIndex: ai,
              line: ln,
              origin: { ...origin, harmlessIn: harmlessAs(argExpr, state, origin.harmlessIn) },
            });
          } else if (trackedParamIdx !== null) {
            paramCalls.push({
              paramIdx: trackedParamIdx,
              calleeName,
              targetArgIdx: ai,
              callLine: ln,
              harmlessIn: harmlessAs(argExpr, state, origin.harmlessIn),
            });
          }
        }
      }
    }
  };

  const evalReturnExpr = (
    ln: number,
    expr: string,
    state: TaintState,
    mode: 'direct' | 'param',
    trackedParamIdx: number | null,
  ): void => {
    if (!expr) return;
    if (hasSanitizerFor(expr)) return;
    const loc = makeLoc(sourceId, commit, unit.path, ln, ln, unit.maxLines);

    // Check object literal return `{ raw: req.query.id, safe: 'ok' }`
    if (mode === 'direct') {
      const retObj = parseObjectLiteralFields(expr);
      if (retObj !== null) {
        for (const entry of retObj) {
          if (hasSanitizerFor(entry.valueExpr)) continue;
          const fSrc = sourceKindOf(entry.valueExpr);
          const fHit = fSrc ? null : lookupExprTaint(entry.valueExpr, state, isPython);
          if (fSrc) {
            directReturnFields.set(entry.key, {
              kind: fSrc,
              returnLine: ln,
              harmlessIn: harmlessAs(entry.valueExpr, state),
              steps: [
                {
                  role: 'source',
                  symbol: `${unit.name}.${entry.key}`,
                  detail: `${fSrc.toUpperCase()} boundary input returned in "${entry.key}" by ${unit.name}()`,
                  loc,
                },
              ],
            });
          } else if (fHit && !fHit.guarded) {
            directReturnFields.set(entry.key, {
              kind: fHit.origin.kind,
              returnLine: ln,
              steps: fHit.origin.steps,
              harmlessIn: harmlessAs(entry.valueExpr, state, fHit.origin.harmlessIn),
            });
          }
        }
        return;
      }
    }

    const directSrc = mode === 'direct' ? sourceKindOf(expr) : null;
    if (directSrc && !directReturnSource) {
      directReturnSource = {
        kind: directSrc,
        returnLine: ln,
        harmlessIn: harmlessAs(expr, state),
        steps: [
          {
            role: 'source',
            symbol: unit.name,
            detail: `${directSrc.toUpperCase()} boundary input returned by ${unit.name}()`,
            loc,
          },
        ],
      };
      return;
    }

    // Check returning a direct call to another source-returning helper (`return readUserParam(req)`)
    if (mode === 'direct' && !directReturnSource && resolveReturnSummary) {
      const topCall = parseTopCallExpr(expr);
      if (topCall) {
        const retInfo = resolveReturnSummary(unit, topCall.calleeName, ln, null);
        if (retInfo?.summary.directSource) {
          const ds = retInfo.summary.directSource;
          directReturnSource = {
            kind: ds.kind,
            returnLine: ln,
            looksLikeSql: ds.looksLikeSql,
            harmlessIn: ds.harmlessIn,
            steps: [
              ...ds.steps.slice(0, 5),
              {
                role: 'call',
                symbol: retInfo.calleeName,
                detail: `Forwarded returned ${ds.kind} value from ${retInfo.calleeName}()`,
                loc,
              },
            ],
          };
          return;
        }
      }
    }

    const hit = lookupExprTaint(expr, state, isPython);
    if (hit && !hit.guarded) {
      if (mode === 'direct' && !directReturnSource) {
        directReturnSource = {
          kind: hit.origin.kind,
          returnLine: ln,
          looksLikeSql: hit.origin.looksLikeSql,
          harmlessIn: harmlessAs(expr, state, hit.origin.harmlessIn),
          steps: hit.origin.steps,
        };
      } else if (mode === 'param' && trackedParamIdx !== null) {
        returnFromParams.add(trackedParamIdx);
      }
    }
  };

  /**
   * Executes a block of statements through the CFG dominance interpreter.
   * Returns `{ state, terminated }` where `terminated` indicates guaranteed early exit.
   */
  const evalBlock = (
    stmts: readonly StmtNode[],
    inState: TaintState,
    mode: 'direct' | 'param',
    trackedParamIdx: number | null,
    recordSideEffects: boolean,
    depth = 0,
    insideLoop = false,
  ): { state: TaintState; terminated: boolean } => {
    if (depth > MAX_BLOCK_DEPTH || evalSteps >= MAX_EVAL_STEPS) {
      return { state: inState, terminated: false };
    }
    let cur = inState;

    for (let i = 0; i < stmts.length; i++) {
      if (++evalSteps > MAX_EVAL_STEPS) break;
      const st = stmts[i]!;
      if (st.kind === 'simple') {
        evalSimpleStmt(st.line, st.text, cur, mode, trackedParamIdx, recordSideEffects);
        continue;
      }
      if (st.kind === 'return') {
        if (st.expr) {
          // A `return sink(x)` or `return helper(x)` can ALSO hit a sink or outgoing call before returning!
          evalSimpleStmt(st.line, st.expr, cur, mode, trackedParamIdx, recordSideEffects);
          evalReturnExpr(st.line, st.expr, cur, mode, trackedParamIdx);
        }
        return { state: cur, terminated: true };
      }
      if (st.kind === 'exit') {
        return { state: cur, terminated: true };
      }
      if (st.kind === 'if') {
        // An address that was looked at is not reported, whatever was asked of it.
        if (sendsOn() && looksAtAddress(st.cond)) {
          for (const path of extractAccessPaths(st.cond, isPython)) {
            addGuard(cur, path, 'open-redirect');
            const [first = ''] = path.split('.');
            if (cur.tainted.has(first)) addGuard(cur, first, 'open-redirect');
          }
        }
        const shouldExtractGuards = cur.tainted.size > 0 && FAST_GUARD_COND_RE.test(st.cond);
        const { thenGuards, elseGuards } = shouldExtractGuards
          ? extractBranchGuards(st.cond, isPython)
          : { thenGuards: [], elseGuards: [] };
        const thenIn = cloneState(cur);
        for (const g of thenGuards) addGuard(thenIn, g.accessPath, g.scope);
        const elseIn = cloneState(cur);
        for (const g of elseGuards) addGuard(elseIn, g.accessPath, g.scope);

        const thenRes = evalBlock(
          st.thenBranch,
          thenIn,
          mode,
          trackedParamIdx,
          recordSideEffects,
          depth + 1,
          insideLoop,
        );
        const elseRes =
          st.elseBranch.length > 0
            ? evalBlock(
                st.elseBranch,
                elseIn,
                mode,
                trackedParamIdx,
                recordSideEffects,
                depth + 1,
                insideLoop,
              )
            : { state: elseIn, terminated: false };

        const thenTerm = thenRes.terminated || branchAlwaysTerminates(st.thenBranch);
        const elseTerm =
          st.elseBranch.length > 0 && (elseRes.terminated || branchAlwaysTerminates(st.elseBranch));

        if (thenTerm && elseTerm) {
          return { state: cur, terminated: true };
        }
        if (thenTerm && !elseTerm) {
          // Early return/throw in `then` strictly dominates subsequent statements with `elseRes.state`!
          cur = elseRes.state;
        } else if (!thenTerm && elseTerm) {
          // Early return/throw in `else` strictly dominates subsequent statements with `thenRes.state`!
          cur = thenRes.state;
        } else {
          // Neither branch guaranteed to exit: sound may-taint join!
          cur = joinStates(thenRes.state, elseRes.state);
        }
        continue;
      }
      if (st.kind === 'loop') {
        if (insideLoop) {
          // Strictly O(N): nested loops run a single linear pass inside the outer 2-pass fixpoint.
          const innerRes = evalBlock(
            st.body,
            cloneState(cur),
            mode,
            trackedParamIdx,
            recordSideEffects,
            depth + 1,
            true,
          );
          cur = joinStates(cur, innerRes.state);
        } else {
          // Bounded 2-pass fixpoint on outermost loop: run pass 1 with side effects, and only run
          // pass 2 if loop-carried taint or guard weakening occurred.
          const pass1 = evalBlock(
            st.body,
            cloneState(cur),
            mode,
            trackedParamIdx,
            recordSideEffects,
            depth + 1,
            true,
          );
          let hasNewTaint = false;
          for (const k of pass1.state.tainted.keys()) {
            if (!cur.tainted.has(k)) {
              hasNewTaint = true;
              break;
            }
          }
          const guardsWeakened = cur.guards.size > 0 && pass1.state.guards.size < cur.guards.size;
          const merged = joinStates(cur, pass1.state);
          if (hasNewTaint || guardsWeakened) {
            const pass2 = evalBlock(
              st.body,
              cloneState(merged),
              mode,
              trackedParamIdx,
              recordSideEffects,
              depth + 1,
              true,
            );
            cur = joinStates(merged, pass2.state);
          } else {
            cur = merged;
          }
        }
        continue;
      }
      if (st.kind === 'try') {
        const entryCopy = cloneState(cur);
        const tryRes = evalBlock(
          st.tryBody,
          cur,
          mode,
          trackedParamIdx,
          recordSideEffects,
          depth + 1,
          insideLoop,
        );
        const catchRes =
          st.catchBody.length > 0
            ? evalBlock(
                st.catchBody,
                joinStates(entryCopy, tryRes.state),
                mode,
                trackedParamIdx,
                recordSideEffects,
                depth + 1,
                insideLoop,
              )
            : null;
        // A `catch` that turns back leads nowhere, so what it knows is not true behind it.
        cur =
          catchRes && !catchRes.terminated
            ? joinStates(tryRes.state, catchRes.state)
            : tryRes.state;
        if (st.finallyBody.length > 0) {
          const finRes = evalBlock(
            st.finallyBody,
            cur,
            mode,
            trackedParamIdx,
            recordSideEffects,
            depth + 1,
            insideLoop,
          );
          cur = finRes.state;
          if (finRes.terminated) return { state: cur, terminated: true };
        }
        if (tryRes.terminated && (!catchRes || catchRes.terminated)) {
          return { state: cur, terminated: true };
        }
      }
    }

    return { state: cur, terminated: false };
  };

  // Seed direct boundary sources from function signature (`#[tauri::command]`, Rust HTTP extractors).
  const directSeedState = createEmptyState();
  const sigLoc = makeLoc(
    sourceId,
    commit,
    unit.path,
    unit.startLine,
    unit.startLine,
    unit.maxLines,
  );
  if (unit.isTauriCommand) {
    for (const p of unit.params) {
      setTaintPath(directSeedState, p.name, {
        kind: 'ipc',
        paramIdx: null,
        varName: p.name,
        steps: [
          {
            role: 'source',
            symbol: p.name,
            detail: `Tauri IPC command parameter "${p.name}" in ${unit.name}`,
            loc: sigLoc,
          },
        ],
      });
    }
  } else if (unit.isHttpHandler) {
    for (const { name, harmlessIn, checked = [] } of unit.given) {
      setTaintPath(directSeedState, name, {
        kind: 'http',
        paramIdx: null,
        varName: name,
        harmlessIn: [...(harmlessIn ?? []), 'names a thing'],
        steps: [
          {
            role: 'source',
            symbol: name,
            detail: `"${name}" holds what the request says in ${unit.name}`,
            loc: sigLoc,
          },
        ],
      });
      for (const field of checked) directSeedState.cleanPaths.add(`${name}.${field}`);
    }
    for (const p of unit.params) {
      if (isRust && /String\b/.test(p.raw) && !directSeedState.tainted.has(p.name)) {
        setTaintPath(directSeedState, p.name, {
          kind: 'http',
          paramIdx: null,
          varName: p.name,
          steps: [
            {
              role: 'source',
              symbol: p.name,
              detail: `HTTP handler parameter "${p.name}" in ${unit.name}`,
              loc: sigLoc,
            },
          ],
        });
      }
    }
  }

  // Pass A: Direct boundary sources inside this function.
  if (modeOpts.runDirect || (modeOpts.computeReturn && modeOpts.knownDirectSource !== false)) {
    evalBlock(ast, directSeedState, 'direct', null, modeOpts.runDirect);
  }

  // Pass B: Parameter-to-sink, parameter-to-callee, and parameter-to-return summary.
  if (
    modeOpts.onlyParamIdx !== undefined &&
    modeOpts.onlyParamIdx >= 0 &&
    modeOpts.onlyParamIdx < Math.min(6, unit.params.length)
  ) {
    const pi = modeOpts.onlyParamIdx;
    const p = unit.params[pi];
    if (p && !directSeedState.tainted.has(p.name)) {
      const seedState = createEmptyState();
      setTaintPath(seedState, p.name, {
        kind: 'http',
        paramIdx: pi,
        varName: p.name,
        steps: [
          {
            role: 'call',
            symbol: `${unit.name}(${p.name})`,
            detail: `Parameter #${pi + 1} "${p.name}" of ${unit.name}`,
            loc: sigLoc,
          },
        ],
      });
      evalBlock(ast, seedState, 'param', pi, true);
    }
  } else if (
    modeOpts.returnParamIdx !== undefined &&
    modeOpts.returnParamIdx >= 0 &&
    modeOpts.returnParamIdx < Math.min(6, unit.params.length)
  ) {
    const pi = modeOpts.returnParamIdx;
    const p = unit.params[pi];
    if (p && !directSeedState.tainted.has(p.name)) {
      const seedState = createEmptyState();
      setTaintPath(seedState, p.name, {
        kind: 'http',
        paramIdx: pi,
        varName: p.name,
        steps: [
          {
            role: 'call',
            symbol: `${unit.name}(${p.name})`,
            detail: `Parameter #${pi + 1} "${p.name}" of ${unit.name}`,
            loc: sigLoc,
          },
        ],
      });
      evalBlock(ast, seedState, 'param', pi, false);
    }
  } else if (modeOpts.computeParamReturns) {
    const paramCap = Math.min(4, unit.params.length);
    for (let pi = 0; pi < paramCap; pi++) {
      const p = unit.params[pi];
      if (!p || directSeedState.tainted.has(p.name)) continue;
      const seedState = createEmptyState();
      setTaintPath(seedState, p.name, {
        kind: 'http',
        paramIdx: pi,
        varName: p.name,
        steps: [
          {
            role: 'call',
            symbol: `${unit.name}(${p.name})`,
            detail: `Parameter #${pi + 1} "${p.name}" of ${unit.name}`,
            loc: sigLoc,
          },
        ],
      });
      evalBlock(ast, seedState, 'param', pi, false);
    }
  }

  return {
    unit,
    directFindings,
    directOutgoing,
    paramSinks,
    paramCalls,
    returnSummary: {
      directSource: directReturnSource,
      directSourceFields: directReturnFields,
      fromParams: returnFromParams,
    },
    sanitizedCount,
  };
}

/**
 * Searches a snapshot for data flows. See the head of this file for what it knows.
 */
export function analyzeBoundaryDataflow(
  input: AnalyzeBoundaryDataflowInput,
): BoundaryDataflowReport {
  const started = performance.now();
  const depth = Math.max(1, Math.min(4, Math.floor(input.archDepth ?? 2)));
  const maxHops = Math.max(
    1,
    Math.min(HARD_MAX_HOPS, Math.floor(input.maxHops ?? DEFAULT_MAX_HOPS)),
  );
  const maxFindings = Math.max(
    1,
    Math.min(HARD_MAX_FINDINGS, Math.floor(input.maxFindings ?? DEFAULT_MAX_FINDINGS)),
  );
  const roots = input.scrubRoots ?? [];

  const { sourceId, snapshot } = input;
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;

  const targetSet =
    input.targetPaths && input.targetPaths.length > 0 ? new Set(input.targetPaths) : null;
  // The files that are asked for are few, and only what they call is read besides.
  const maxFiles = targetSet
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.min(HARD_MAX_FILES, Math.floor(input.maxFiles ?? DEFAULT_MAX_FILES)));

  let filesNotRead = 0;
  let allowedFiles: Array<{ path: string; lines: number; ext: string; sha256?: string }>;
  let allowedByPath: Map<string, { path: string; lines: number; ext: string; sha256?: string }>;
  const hasPrefixes = Boolean(input.prefixes && input.prefixes.length > 0);
  const cachedAllowed = !hasPrefixes ? SNAPSHOT_ALLOWED_FILES_CACHE.get(snapshot) : undefined;
  if (
    cachedAllowed &&
    cachedAllowed.filesRef === snapshot.manifest.files &&
    cachedAllowed.allowedFiles.length <= maxFiles
  ) {
    allowedFiles = cachedAllowed.allowedFiles as Array<{
      path: string;
      lines: number;
      ext: string;
      sha256?: string;
    }>;
    allowedByPath = cachedAllowed.allowedByPath as Map<
      string,
      { path: string; lines: number; ext: string; sha256?: string }
    >;
  } else {
    allowedFiles = [];
    allowedByPath = new Map<
      string,
      { path: string; lines: number; ext: string; sha256?: string }
    >();
    for (const mf of snapshot.manifest.files) {
      if (safeRelPath(mf.path) !== mf.path) continue;
      if (excludeReason(mf.path) !== null || overlaySensitiveEntry(mf.path)) continue;
      if (isTestLikePath(mf.path)) continue;
      if (input.prefixes && input.prefixes.length > 0 && !inPrefixes(mf.path, input.prefixes)) {
        continue;
      }
      const written = extname(mf.path).toLowerCase();
      if (!CODE_EXTENSIONS.has(written)) continue;
      const ext = SCRIPT_IN_TAGS.test(mf.path) ? '.ts' : written;
      if (allowedFiles.length >= maxFiles) {
        filesNotRead++;
        continue;
      }
      const rec = { path: mf.path, lines: Math.max(1, mf.lines), ext, sha256: mf.sha256 };
      allowedFiles.push(rec);
      allowedByPath.set(mf.path, rec);
    }
    if (!hasPrefixes && filesNotRead === 0) {
      SNAPSHOT_ALLOWED_FILES_CACHE.set(snapshot, {
        filesRef: snapshot.manifest.files,
        allowedFiles,
        allowedByPath,
      });
    }
  }

  /** The text of a file. Of a Vue or a Svelte file, only its scripts, each on its own lines. */
  const codeOf = (p: string): string | undefined => {
    const text = snapshot.read(p)?.text;
    return text !== undefined && SCRIPT_IN_TAGS.test(p) ? onlyScripts(text) : text;
  };
  /** A function of a Vue or a Svelte file has no id, because the index does not hold it. */
  const declsInAllowedFile = (
    p: string,
  ): { id: number | null; name: string; line: number; endLine: number }[] => {
    const all = SCRIPT_IN_TAGS.test(p)
      ? (scanFile(`${p}.ts`, codeOf(p) ?? '')?.decls ?? []).map((d) => ({ ...d, id: null }))
      : symbols.declsInFile(p);
    return all.filter((d) => !d.local && (d.kind === 'function' || d.kind === 'method'));
  };

  const unitsByFile = new Map<string, FunctionUnit[]>();
  const unitsBySymbolId = new Map<number, FunctionUnit>();
  const unitsByPreciseId = new Map<number, FunctionUnit>();
  const fileLinesCache = new Map<string, string[]>();
  const fileSourceLinesCache = new Map<string, number[]>();
  const loadedUnitsPaths = new Set<string>();
  const scannedRootPaths = new Set<string>();
  const paramFlowCache = new Map<
    string,
    { paramSinks: ParamSinkSummary[]; paramCalls: ParamCallSummary[] }
  >();
  const returnSummaryCache = new Map<string, ReturnSummary>();
  let fileHasSourceMemo = SNAPSHOT_SOURCE_FLAG_CACHE.get(snapshot);
  if (!fileHasSourceMemo) {
    fileHasSourceMemo = new Map<string, boolean>();
    SNAPSHOT_SOURCE_FLAG_CACHE.set(snapshot, fileHasSourceMemo);
  }
  const astCache = new Map<string, StmtNode[]>();
  const fileSitesByLineCache = new Map<string, Map<number, ReturnType<SymbolIndex['sitesIn']>>>();
  const getSitesAtLine = (
    filePath: string,
    callLine: number,
  ): ReturnType<SymbolIndex['sitesIn']> => {
    let byLine = fileSitesByLineCache.get(filePath);
    if (!byLine) {
      byLine = new Map();
      const allSites = symbols.sitesIn(filePath, 1, 1_000_000, 100_000);
      for (let i = 0; i < allSites.length; i++) {
        const s = allSites[i]!;
        const list = byLine.get(s.line);
        if (list) list.push(s);
        else byLine.set(s.line, [s]);
      }
      fileSitesByLineCache.set(filePath, byLine);
    }
    return byLine.get(callLine) ?? [];
  };
  const visitingReturn = new Set<string>();

  const fileMayHaveDirectSource = (filePath: string): boolean => {
    const cached = fileHasSourceMemo.get(filePath);
    if (cached !== undefined) return cached;
    const file = allowedByPath.get(filePath);
    if (!file) {
      fileHasSourceMemo.set(filePath, false);
      return false;
    }
    const shaCached = getCachedFileSourceFlag(file.path, file.sha256);
    if (shaCached !== undefined) {
      fileHasSourceMemo.set(filePath, shaCached);
      return shaCached;
    }
    const existingLines = fileLinesCache.get(filePath);
    if (existingLines) {
      const res = fileMayHoldSource(filePath, existingLines.join('\n'), file.ext);
      fileHasSourceMemo.set(filePath, res);
      setCachedFileSourceFlag(file.path, file.sha256, res);
      return res;
    }
    const text = codeOf(file.path);
    const res = text === undefined ? false : fileMayHoldSource(filePath, text, file.ext);
    fileHasSourceMemo.set(filePath, res);
    setCachedFileSourceFlag(file.path, file.sha256, res);
    return res;
  };

  /** The fields of a class that its decorators check, when there is one class of that name. */
  const checkedIn = (type: string): string[] => {
    const [found, ...others] = symbols.defs(type).filter((d) => d.kind === 'class');
    if (!found || others.length > 0) return [];
    const body = snapshot.read(symbols.pathOf(found))?.text.split('\n') ?? [];
    return checkedFields(body.slice(found.line - 1, found.endLine).join('\n'));
  };

  let filesAnalyzed = 0;
  let totalSanitized = 0;

  const ensureFileUnitsLoaded = (
    filePath: string,
    preReadText?: string,
  ): { lines: string[]; units: FunctionUnit[]; rawText: string } | null => {
    const file = allowedByPath.get(filePath);
    if (!file) return null;

    if (loadedUnitsPaths.has(filePath)) {
      const cachedLines = fileLinesCache.get(filePath) ?? [];
      return {
        lines: cachedLines,
        units: unitsByFile.get(filePath) ?? [],
        rawText: preReadText ?? '',
      };
    }
    const text = preReadText ?? codeOf(file.path);
    if (text === undefined) return null;
    loadedUnitsPaths.add(filePath);
    const hasDir = fileHasSourceMemo.get(filePath);
    const fileHasSrc = hasDir !== undefined ? hasDir : fileMayHoldSource(filePath, text, file.ext);
    if (hasDir === undefined) fileHasSourceMemo.set(filePath, fileHasSrc);
    const reads = fileHasSrc && file.ext === '.go' ? goRequestReads(text) : null;
    const pathParts = reads ? goPathParts(text) : null;
    const sourceLines = fileHasSrc ? collectPotentialSourceLines(text, file.ext, reads) : [];
    fileSourceLinesCache.set(filePath, sourceLines);
    const lines = text.split('\n');
    fileLinesCache.set(filePath, lines);

    const fileDecls = declsInAllowedFile(file.path);
    const preciseDecls = precise ? precise.declsInFile(file.path) : [];
    const units: FunctionUnit[] = [];
    const isRust = file.ext === '.rs';
    const isGo = file.ext === '.go';
    const isPython = file.ext === '.py';
    const isScript = !isRust && !isGo && !isPython;
    const shellCalls = isScript ? shellCallsIn(text) : null;
    const signatureEnds = fileDecls.map((d) => signatureEnd(lines, d.line));
    const asDefault = isScript && fileHasSrc ? defaultExport(file.path, text) : null;
    const written = !fileHasSrc
      ? []
      : isGo
        ? goHandlersIn(lines)
        : isScript
          ? handlersIn(lines, file.path, asDefault)
          : [];
    const handlers = written.filter(
      (h) =>
        !signatureEnds.includes(h.startLine) &&
        (h.given.length > 0 || hasLineInRange(sourceLines, h.startLine, h.endLine)),
    );
    const byPlace = isScript && fileHasSrc && mayBeGiven(file.path, text);
    const inController = byPlace && isController(text);
    const givenTo = (name: string, line: number, last: number): Given[] => {
      if (isRust) return givenByExtractors(signatureArgs(lines, line, last, false));
      if (isPython) return routeParams(lines, line, last).map((n) => ({ name: n }));
      if (!byPlace) return [];
      const head = lines
        .slice(line - 1, last)
        .join(' ')
        .slice(0, 2 * MAX_STATEMENT_CHARS);
      const params = writtenParams(head, name);
      const isDefault = name === asDefault || /\bexport\s+default\b/.test(head);
      return [
        ...givenByNext(file.path, name, params, isDefault),
        ...(inController ? givenByNest(params, checkedIn) : []),
      ];
    };
    const inside = (from: number, to: number): Handler[] =>
      handlers.filter((h) => h.startLine > from && h.endLine <= to);

    for (const [di, d] of fileDecls.entries()) {
      const signatureLast = signatureEnds[di] ?? d.line;
      const prevLine = (lines[d.line - 2] ?? '') + ' ' + (lines[d.line - 3] ?? '');
      const isTauriCommand = isRust && prevLine.includes('tauri::command');
      const sigLine = lines[d.line - 1] ?? '';
      const given = fileHasSrc ? givenTo(d.name, d.line, signatureLast) : [];
      const isHttpHandler =
        given.length > 0 ||
        (isRust &&
          (sigLine.includes('Query<') ||
            sigLine.includes('Path<') ||
            sigLine.includes('Json<') ||
            sigLine.includes('Form<')));
      const pMatch = preciseDecls.find(
        (pd) => !pd.overload && pd.name === d.name && Math.abs(pd.line - d.line) <= 2,
      );
      const unit: FunctionUnit = {
        key: `${file.path}:${d.line}:${d.name}`,
        path: file.path,
        name: d.name,
        startLine: d.line,
        bodyLine: signatureLast + 1,
        onHead: bodyBehind(
          lines
            .slice(d.line - 1, signatureLast)
            .join(' ')
            .slice(0, MAX_LINE_CHARS),
          d.name,
          isPython,
        ),
        endLine: Math.max(d.line, d.endLine),
        maxLines: file.lines,
        ext: file.ext,
        preciseId: pMatch ? pMatch.id : null,
        symbolId: d.id,
        params: parseSignatureParams(lines, d.line, signatureLast, isRust, isGo),
        isTauriCommand,
        isHttpHandler,
        given,
        inCall: false,
        handlers: inside(d.line, d.endLine),
        shellCalls,
        reads,
        pathParts,
      };
      units.push(unit);
      if (unit.symbolId !== null) unitsBySymbolId.set(unit.symbolId, unit);
      if (unit.preciseId !== null) unitsByPreciseId.set(unit.preciseId, unit);
    }
    for (const h of handlers) {
      units.push({
        key: `${file.path}:${h.startLine}:${h.name}`,
        path: file.path,
        name: h.name,
        startLine: h.startLine,
        bodyLine: h.startLine + 1,
        onHead: '',
        endLine: h.endLine,
        maxLines: file.lines,
        ext: file.ext,
        preciseId: null,
        symbolId: null,
        params: [],
        isTauriCommand: false,
        isHttpHandler: h.given.length > 0,
        given: h.given,
        inCall: true,
        handlers: inside(h.startLine, h.endLine),
        shellCalls,
        reads,
        pathParts,
      });
    }
    unitsByFile.set(filePath, units);
    return { lines, units, rawText: text };
  };

  const calleeResolveCache = new Map<
    string,
    Array<{ unit: FunctionUnit; backend: 'compiler' | 'syntax' }>
  >();

  // Helper to resolve callee units via PreciseIndex (compiler-backed) or SymbolIndex.
  const resolveCallees = (
    callerUnit: FunctionUnit,
    calleeName: string,
    callLine: number,
    onlySourceFiles = false,
  ): Array<{ unit: FunctionUnit; backend: 'compiler' | 'syntax' }> => {
    const ck = `${callerUnit.path}:${callLine}:${calleeName}:${onlySourceFiles ? '1' : '0'}`;
    const cached = calleeResolveCache.get(ck);
    if (cached) return cached;
    const out: Array<{ unit: FunctionUnit; backend: 'compiler' | 'syntax' }> = [];
    const seen = new Set<string>();
    const finish = (): Array<{ unit: FunctionUnit; backend: 'compiler' | 'syntax' }> => {
      calleeResolveCache.set(ck, out);
      return out;
    };

    if (precise) {
      const callsAtLine = precise.callsInRange(callerUnit.path, callLine, callLine);
      for (const c of callsAtLine) {
        if (c.how !== 'resolved') continue;
        if (c.name !== calleeName) continue;
        for (const tid of c.targets) {
          const targetDecl = precise.decl(tid);
          if (targetDecl) {
            if (onlySourceFiles && !fileMayHaveDirectSource(targetDecl.path)) continue;
            if (!loadedUnitsPaths.has(targetDecl.path)) ensureFileUnitsLoaded(targetDecl.path);
          }
          const u = unitsByPreciseId.get(tid);
          if (u && !seen.has(u.key)) {
            seen.add(u.key);
            out.push({ unit: u, backend: 'compiler' });
          }
        }
      }
      if (out.length > 0) return finish();
    }

    const pushDeclTarget = (declId: number): void => {
      const targetDecl = symbols.decls[declId];
      if (!targetDecl || targetDecl.local) return;
      if (targetDecl.kind !== 'function' && targetDecl.kind !== 'method') return;
      const targetPath = symbols.pathOf(targetDecl);
      if (!allowedByPath.has(targetPath)) return;
      if (onlySourceFiles && !fileMayHaveDirectSource(targetPath)) return;
      if (!loadedUnitsPaths.has(targetPath)) ensureFileUnitsLoaded(targetPath);
      const u = unitsBySymbolId.get(declId);
      if (u && !seen.has(u.key)) {
        seen.add(u.key);
        out.push({ unit: u, backend: 'syntax' });
      }
    };

    // The index holds nothing of these files, so what one of them calls in itself is found by name.
    if (SCRIPT_IN_TAGS.test(callerUnit.path)) {
      for (const unit of unitsByFile.get(callerUnit.path) ?? [])
        if (unit.name === calleeName && !unit.inCall) out.push({ unit, backend: 'syntax' });
      if (out.length > 0) return finish();
    }

    // Check O(1) lexical binding BEFORE scanning all call sites in large files.
    const bound = symbols.bindingOf(callerUnit.path, calleeName);
    if (bound !== null) {
      pushDeclTarget(bound);
      if (out.length > 0) return finish();
    }

    const sitesAtLine = getSitesAtLine(callerUnit.path, callLine);
    for (const s of sitesAtLine) {
      if (s.name !== calleeName) continue;
      if (s.target !== null) pushDeclTarget(s.target);
    }
    if (out.length > 0) return finish();

    const defs = symbols.defs(calleeName);
    if (onlySourceFiles && defs.length > 16) return finish();
    const callerDir = callerUnit.path.includes('/')
      ? callerUnit.path.slice(0, callerUnit.path.lastIndexOf('/'))
      : '';
    for (const d of defs) {
      if (d.local || (d.kind !== 'function' && d.kind !== 'method')) continue;
      const dp = symbols.pathOf(d);
      if (!allowedByPath.has(dp)) continue;
      const dDir = dp.includes('/') ? dp.slice(0, dp.lastIndexOf('/')) : '';
      if (dp !== callerUnit.path && dDir !== callerDir) continue;
      pushDeclTarget(d.id);
      if (out.length >= 4) break;
    }
    return finish();
  };

  let activeReturnDepth = 0;
  const getReturnSummary = (unit: FunctionUnit, taintedParamIdx: number | null): ReturnSummary => {
    const needParamReturn = taintedParamIdx !== null;
    const cacheKey = `${unit.key}:${needParamReturn ? `p${taintedParamIdx}` : 'd'}`;
    const cached = returnSummaryCache.get(cacheKey);
    if (cached) return cached;
    const fileHasSrc = fileMayHaveDirectSource(unit.path);
    const lines = fileLinesCache.get(unit.path) ?? ensureFileUnitsLoaded(unit.path)?.lines ?? [];
    const srcLines = fileSourceLinesCache.get(unit.path) ?? [];
    const end = Math.min(lines.length, unit.endLine);
    const hasOwnSource =
      unit.isTauriCommand ||
      unit.isHttpHandler ||
      (fileHasSrc && hasLineInRange(srcLines, unit.startLine, end));
    if (!needParamReturn && !hasOwnSource) {
      const empty: ReturnSummary = {
        directSource: null,
        directSourceFields: new Map(),
        fromParams: new Set(),
      };
      returnSummaryCache.set(cacheKey, empty);
      return empty;
    }
    if (visitingReturn.has(unit.key) || activeReturnDepth >= MAX_RETURN_SUMMARY_DEPTH) {
      return { directSource: null, directSourceFields: new Map(), fromParams: new Set() };
    }
    if (unit.ext !== '.rs') {
      let hasReturn = false;
      for (let ln = unit.startLine; ln <= end; ln++) {
        if ((lines[ln - 1] ?? '').includes('return')) {
          hasReturn = true;
          break;
        }
      }
      if (!hasReturn) {
        const empty: ReturnSummary = {
          directSource: null,
          directSourceFields: new Map(),
          fromParams: new Set(),
        };
        returnSummaryCache.set(cacheKey, empty);
        return empty;
      }
    }
    visitingReturn.add(unit.key);
    activeReturnDepth++;
    try {
      const res = analyzeFunctionBody(
        unit,
        lines,
        sourceId,
        snapshot.commit,
        {
          runDirect: false,
          computeReturn: hasOwnSource,
          knownDirectSource: hasOwnSource,
          ...(taintedParamIdx !== null ? { returnParamIdx: taintedParamIdx } : {}),
        },
        needParamReturn ? undefined : resolveReturnSummary,
        astCache,
      );
      returnSummaryCache.set(cacheKey, res.returnSummary);
      return res.returnSummary;
    } finally {
      activeReturnDepth--;
      visitingReturn.delete(unit.key);
    }
  };

  const returnResolveMemo = new Map<
    string,
    {
      readonly calleeName: string;
      readonly calleePath: string;
      readonly summary: ReturnSummary;
    } | null
  >();
  const resolveReturnSummary: ResolveReturnSummaryFn = (
    callerUnit,
    calleeName,
    callLine,
    taintedParamIdx,
  ) => {
    const hasTaintedArg = taintedParamIdx !== null;
    const memoKey = !precise
      ? `${callerUnit.path}\u0000${calleeName}\u0000${hasTaintedArg ? taintedParamIdx : 'd'}`
      : '';
    if (memoKey && returnResolveMemo.has(memoKey)) {
      return returnResolveMemo.get(memoKey) ?? null;
    }
    const store = (
      val: {
        readonly calleeName: string;
        readonly calleePath: string;
        readonly summary: ReturnSummary;
      } | null,
    ) => {
      if (memoKey) returnResolveMemo.set(memoKey, val);
      return val;
    };
    if (!precise && symbols.defs(calleeName).length === 0) return store(null);
    const callees = resolveCallees(callerUnit, calleeName, callLine, !hasTaintedArg);
    for (let i = 0; i < callees.length; i++) {
      const c = callees[i]!.unit;
      if (c.key === callerUnit.key) continue;
      if (!hasTaintedArg && !fileMayHaveDirectSource(c.path)) continue;
      const summary = getReturnSummary(c, taintedParamIdx);
      if (
        summary.directSource !== null ||
        summary.directSourceFields.size > 0 ||
        (hasTaintedArg && summary.fromParams.size > 0)
      ) {
        return store({ calleeName: c.name, calleePath: c.path, summary });
      }
    }
    return store(null);
  };

  const sourceReturningUnits: FunctionUnit[] = [];

  const scanFileDirectSources = (
    filePath: string,
    forceAnalyzeEvenWithoutDirectMarker = false,
  ): { produced: FunctionAnalysis[]; rawText: string | null } => {
    const scanKey = forceAnalyzeEvenWithoutDirectMarker ? `${filePath}\u0000force` : filePath;
    if (scannedRootPaths.has(scanKey)) return { produced: [], rawText: null };
    const file = allowedByPath.get(filePath);
    if (!file) return { produced: [], rawText: null };
    scannedRootPaths.add(scanKey);

    const memoDirect =
      fileHasSourceMemo.get(filePath) ?? getCachedFileSourceFlag(file.path, file.sha256);
    if (memoDirect === false && !forceAnalyzeEvenWithoutDirectMarker) {
      fileHasSourceMemo.set(filePath, false);
      if (!scannedRootPaths.has(`counted:${filePath}`)) {
        scannedRootPaths.add(`counted:${filePath}`);
        filesAnalyzed++;
      }
      return { produced: [], rawText: null };
    }

    const text = codeOf(file.path);
    if (text === undefined) return { produced: [], rawText: null };
    if (!scannedRootPaths.has(`counted:${filePath}`)) {
      scannedRootPaths.add(`counted:${filePath}`);
      filesAnalyzed++;
    }

    const hasDirectMarker =
      memoDirect !== undefined ? memoDirect : fileMayHoldSource(filePath, text, file.ext);
    fileHasSourceMemo.set(filePath, hasDirectMarker);
    setCachedFileSourceFlag(file.path, file.sha256, hasDirectMarker);
    if (!hasDirectMarker && !forceAnalyzeEvenWithoutDirectMarker) {
      return { produced: [], rawText: text };
    }

    const loaded = ensureFileUnitsLoaded(filePath, text);
    if (!loaded) return { produced: [], rawText: text };
    const { lines, units } = loaded;
    const srcLines = fileSourceLinesCache.get(filePath) ?? [];
    const produced: FunctionAnalysis[] = [];

    const topLines = linesOutside(lines, units);
    if (topLines.some((l) => l !== null)) {
      const hasUncoveredSource = srcLines.some((ln) => topLines[ln - 1] !== null);
      if (forceAnalyzeEvenWithoutDirectMarker || hasUncoveredSource) {
        const topUnit = moduleUnit(file, lines.length, units[0]?.shellCalls ?? shellCallsIn(text));
        const topAnalysis = analyzeFunctionBody(
          topUnit,
          topLines.map((l) => l ?? ''),
          sourceId,
          snapshot.commit,
          {
            runDirect: true,
            knownDirectSource: hasUncoveredSource,
            allowCallerReturnedSources: forceAnalyzeEvenWithoutDirectMarker,
          },
          resolveReturnSummary,
          astCache,
        );
        if (topAnalysis.directFindings.length > 0 || topAnalysis.directOutgoing.length > 0) {
          produced.push(topAnalysis);
        }
        totalSanitized += topAnalysis.sanitizedCount;
      }
    }

    for (const unit of units) {
      const unitEnd = Math.min(lines.length, unit.endLine);
      const unitHasDirect =
        unit.isTauriCommand ||
        unit.isHttpHandler ||
        hasLineInRange(srcLines, unit.startLine, unitEnd);
      if (!forceAnalyzeEvenWithoutDirectMarker && !unitHasDirect) {
        continue;
      }
      const analysis = analyzeFunctionBody(
        unit,
        lines,
        sourceId,
        snapshot.commit,
        {
          runDirect: true,
          knownDirectSource: unitHasDirect,
          allowCallerReturnedSources: forceAnalyzeEvenWithoutDirectMarker,
          fileSha256: file.sha256,
        },
        resolveReturnSummary,
        astCache,
      );
      if (
        analysis.returnSummary.directSource !== null ||
        analysis.returnSummary.directSourceFields.size > 0
      ) {
        returnSummaryCache.set(unit.key, analysis.returnSummary);
        sourceReturningUnits.push(unit);
      }
      if (analysis.directFindings.length > 0 || analysis.directOutgoing.length > 0) {
        produced.push(analysis);
      }
      totalSanitized += analysis.sanitizedCount;
    }
    return { produced, rawText: text };
  };

  const getParamFlow = (
    unit: FunctionUnit,
    paramIdx: number,
  ): { paramSinks: ParamSinkSummary[]; paramCalls: ParamCallSummary[] } => {
    const cacheKey = `${unit.key}:${paramIdx}`;
    const hit = paramFlowCache.get(cacheKey);
    if (hit) return hit;
    const lines = fileLinesCache.get(unit.path) ?? ensureFileUnitsLoaded(unit.path)?.lines ?? [];
    const res = analyzeFunctionBody(
      unit,
      lines,
      sourceId,
      snapshot.commit,
      {
        runDirect: false,
        onlyParamIdx: paramIdx,
        fileSha256: allowedByPath.get(unit.path)?.sha256,
      },
      resolveReturnSummary,
      astCache,
    );
    totalSanitized += res.sanitizedCount;
    const summary = { paramSinks: res.paramSinks, paramCalls: res.paramCalls };
    paramFlowCache.set(cacheKey, summary);
    return summary;
  };

  const rootAnalyses: FunctionAnalysis[] = [];
  if (targetSet) {
    const checkCallersOfSinks = targetSet.size <= 32;
    for (const tp of targetSet) {
      const { produced, rawText } = scanFileDirectSources(tp);
      rootAnalyses.push(...produced);
      if (checkCallersOfSinks && rawText && fileHasPotentialSink(rawText)) {
        for (const d of declsInAllowedFile(tp).slice(0, 16)) {
          if (d.id === null) continue;
          const callers = symbols.callers(d.id);
          for (const site of callers.resolved.slice(0, 6)) {
            if (site.path && !scannedRootPaths.has(site.path)) {
              rootAnalyses.push(...scanFileDirectSources(site.path).produced);
            }
          }
        }
      }
    }
  } else {
    for (const file of allowedFiles) {
      rootAnalyses.push(...scanFileDirectSources(file.path).produced);
    }
  }

  // Cross-file return-value taint propagation: scan direct callers of source-returning helpers
  // (e.g. `const raw = readUserParam(req); db.query(raw);` where `readUserParam` lives in another file).
  const helperCallerPaths = new Set<string>();
  for (let hi = 0; hi < Math.min(sourceReturningUnits.length, 48); hi++) {
    const helper = sourceReturningUnits[hi]!;
    if (precise && helper.preciseId !== null) {
      for (const site of precise.callers(helper.preciseId).sites.slice(0, 16)) {
        if (site.path && allowedByPath.has(site.path)) helperCallerPaths.add(site.path);
      }
    } else if (helper.symbolId !== null) {
      for (const site of symbols.callers(helper.symbolId).resolved.slice(0, 16)) {
        if (site.path && allowedByPath.has(site.path)) helperCallerPaths.add(site.path);
      }
    }
  }
  for (const callerPath of helperCallerPaths) {
    if (targetSet && !targetSet.has(callerPath)) continue;
    rootAnalyses.push(...scanFileDirectSources(callerPath, true).produced);
  }

  /** Why a file was not searched to its end, or null. */
  const leftInScript = (path: string): string | null => {
    const file = allowedByPath.get(path);
    const text = file && codeOf(path);
    if (!text || !mayMatter(text, file.ext)) return null;
    const { lines, units } = ensureFileUnitsLoaded(path, text) ?? { lines: [], units: [] };
    /** What stands on a line around the functions that begin and end on it. */
    const around = new Map<number, string>();
    for (const unit of units) {
      const { left } = statementsOf(unit, lines);
      if (left) return left;
      if (unit.startLine !== unit.endLine || unit.inCall) continue;
      const rest = around.get(unit.startLine) ?? lines[unit.startLine - 1] ?? '';
      around.set(
        unit.startLine,
        rest.replace(unit.onHead, () => ''),
      );
    }
    for (const [line, rest] of around)
      if (mayMatter(rest, file.ext))
        return `line ${line} holds more than a data flow is followed in`;
    const outside = linesOutside(lines, units).map((l) => l ?? '');
    return statementsOf(moduleUnit(file, lines.length, null), outside).left;
  };

  const kept: Record<DataflowSeverity, Omit<DataflowFinding, 'id'>[]> = { high: [], medium: [] };
  const seenFindingKey = new Set<string>();
  const bySeverity: Record<DataflowSeverity, number> = { high: 0, medium: 0 };
  const bySink: Record<DataflowSinkKind, number> = {
    sql: 0,
    shell: 0,
    'fs-path': 0,
    'raw-html': 0,
    ssrf: 0,
    'dynamic-exec': 0,
    'open-redirect': 0,
  };
  const bySource: Record<DataflowSourceKind, number> = {
    http: 0,
    ipc: 0,
    cli: 0,
  };

  const pushFinding = (f: Omit<DataflowFinding, 'id'>): void => {
    if (
      targetSet &&
      !targetSet.has(f.path) &&
      !targetSet.has(f.sourceLoc.path) &&
      !f.trace.some((t) => targetSet.has(t.loc.path))
    ) {
      return;
    }
    const key = `${f.sourceKind}\u0000${f.sinkKind}\u0000${f.sinkLoc.path}:${f.sinkLoc.startLine}\u0000${f.sourceLoc.path}:${f.sourceLoc.startLine}`;
    if (seenFindingKey.has(key)) return;
    seenFindingKey.add(key);
    bySeverity[f.severity]++;
    bySink[f.sinkKind]++;
    bySource[f.sourceKind]++;
    if (kept[f.severity].length < MAX_KEPT_FINDINGS) kept[f.severity].push(f);
  };

  const severityOf = (sink: DataflowSinkKind): DataflowSeverity =>
    sink === 'sql' || sink === 'shell' || sink === 'ssrf' || sink === 'dynamic-exec'
      ? 'high'
      : 'medium';

  for (const analysis of rootAnalyses) {
    const { unit } = analysis;

    for (const df of analysis.directFindings) {
      const sinkLoc = makeLoc(
        sourceId,
        snapshot.commit,
        unit.path,
        df.sinkLine,
        df.sinkLine,
        unit.maxLines,
      );
      const sourceLoc = df.origin.steps[0]?.loc ?? sinkLoc;
      const callHopCount = df.origin.steps.filter((s) => s.role === 'call').length;
      const trace: DataflowTraceStep[] = [
        ...df.origin.steps,
        {
          role: 'sink',
          symbol: unit.name,
          detail: cleanText(df.detail, roots),
          loc: sinkLoc,
        },
      ];
      pushFinding({
        sourceKind: df.sourceKind,
        sinkKind: df.sinkKind,
        severity: severityOf(df.sinkKind),
        backend: precise && unit.preciseId !== null ? 'compiler' : 'syntax',
        confidence: 'high',
        title: cleanText(
          `${df.sourceKind.toUpperCase()} input flows to ${df.sinkKind} sink in ${unit.name}`,
          roots,
        ),
        detail: cleanText(
          `${df.detail} (${sourceLoc.path}:${sourceLoc.startLine} -> ${sinkLoc.path}:${sinkLoc.startLine}).`,
          roots,
        ),
        path: sinkLoc.path,
        subsystem: subsystemOfPath(sinkLoc.path, depth),
        sourceLoc,
        sinkLoc,
        hopCount: callHopCount,
        trace,
      });
    }

    interface QueueItem {
      readonly callee: FunctionUnit;
      readonly paramIdx: number;
      readonly hop: number;
      readonly sourceKind: DataflowSourceKind;
      readonly harmlessIn: HarmlessIn;
      readonly backend: 'compiler' | 'syntax';
      readonly trace: readonly DataflowTraceStep[];
    }

    const queue: QueueItem[] = [];
    const visited = new Set<string>();

    for (const outCall of analysis.directOutgoing) {
      const callLoc = makeLoc(
        sourceId,
        snapshot.commit,
        unit.path,
        outCall.line,
        outCall.line,
        unit.maxLines,
      );
      const callees = resolveCallees(unit, outCall.calleeName, outCall.line);
      for (const { unit: calleeUnit, backend } of callees) {
        const visitKey = `${calleeUnit.key}:${outCall.argIndex}:${outCall.origin.kind}:${outCall.origin.harmlessIn ?? ''}`;
        if (visited.has(visitKey)) continue;
        visited.add(visitKey);
        queue.push({
          callee: calleeUnit,
          paramIdx: outCall.argIndex,
          hop: 1,
          sourceKind: outCall.origin.kind,
          harmlessIn: outCall.origin.harmlessIn ?? [],
          backend,
          trace: [
            ...outCall.origin.steps,
            {
              role: 'call',
              symbol: calleeUnit.name,
              detail: `Passed tainted "${outCall.origin.varName}" as arg #${outCall.argIndex + 1} to ${calleeUnit.name}`,
              loc: callLoc,
            },
          ],
        });
      }
    }

    let qi = 0;
    while (qi < queue.length && qi < 256) {
      const cur = queue[qi++] as QueueItem;
      const calleeAnalysis = getParamFlow(cur.callee, cur.paramIdx);

      for (const ps of calleeAnalysis.paramSinks) {
        if (ps.paramIdx !== cur.paramIdx) continue;
        if (cannotHarm([...cur.harmlessIn, ...ps.harmlessIn], ps.sinkKind)) continue;
        const sinkLoc = makeLoc(
          sourceId,
          snapshot.commit,
          cur.callee.path,
          ps.sinkLine,
          ps.sinkLine,
          cur.callee.maxLines,
        );
        const sourceLoc = cur.trace[0]?.loc ?? sinkLoc;
        const fullTrace: DataflowTraceStep[] = [
          ...cur.trace,
          ...(ps.assignStep ? [ps.assignStep] : []),
          {
            role: 'sink',
            symbol: cur.callee.name,
            detail: cleanText(`Untrusted ${cur.sourceKind} input ${ps.reaches}`, roots),
            loc: sinkLoc,
          },
        ];
        pushFinding({
          sourceKind: cur.sourceKind,
          sinkKind: ps.sinkKind,
          severity: severityOf(ps.sinkKind),
          backend: cur.backend,
          confidence: cur.backend === 'compiler' ? 'high' : 'medium',
          title: cleanText(
            `${cur.sourceKind.toUpperCase()} input flows across ${cur.hop} call hop(s) to ${ps.sinkKind} sink in ${cur.callee.name}`,
            roots,
          ),
          detail: cleanText(
            `Untrusted ${cur.sourceKind} input from ${sourceLoc.path}:${sourceLoc.startLine} reaches ${ps.sinkKind} sink at ${sinkLoc.path}:${sinkLoc.startLine} via ${cur.hop} call hop(s) (${cur.backend}).`,
            roots,
          ),
          path: sinkLoc.path,
          subsystem: subsystemOfPath(sinkLoc.path, depth),
          sourceLoc,
          sinkLoc,
          hopCount: cur.hop,
          trace: fullTrace,
        });
      }

      if (cur.hop < maxHops) {
        for (const pc of calleeAnalysis.paramCalls) {
          if (pc.paramIdx !== cur.paramIdx) continue;
          const callLoc = makeLoc(
            sourceId,
            snapshot.commit,
            cur.callee.path,
            pc.callLine,
            pc.callLine,
            cur.callee.maxLines,
          );
          const nextCallees = resolveCallees(cur.callee, pc.calleeName, pc.callLine);
          for (const { unit: nextUnit, backend } of nextCallees) {
            const harmlessIn = [...new Set([...cur.harmlessIn, ...(pc.harmlessIn ?? [])])];
            const visitKey = `${nextUnit.key}:${pc.targetArgIdx}:${cur.sourceKind}:${harmlessIn}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            queue.push({
              callee: nextUnit,
              paramIdx: pc.targetArgIdx,
              hop: cur.hop + 1,
              sourceKind: cur.sourceKind,
              harmlessIn,
              backend: cur.backend === 'compiler' && backend === 'compiler' ? 'compiler' : 'syntax',
              trace: [
                ...cur.trace,
                {
                  role: 'call',
                  symbol: nextUnit.name,
                  detail: `Forwarded parameter #${pc.paramIdx + 1} as arg #${pc.targetArgIdx + 1} to ${nextUnit.name}`,
                  loc: callLoc,
                },
              ],
            });
          }
        }
      }
    }
  }

  // Sorted before it is cut, so that a serious flow is never left out for one that is not.
  const totalFindings = bySeverity.high + bySeverity.medium;
  const findings: DataflowFinding[] = [...kept.high, ...kept.medium]
    .sort(
      (a, b) =>
        (a.severity === 'high' ? 0 : 1) - (b.severity === 'high' ? 0 : 1) ||
        a.hopCount - b.hopCount ||
        a.path.localeCompare(b.path) ||
        a.sinkLoc.startLine - b.sinkLoc.startLine ||
        a.sourceLoc.path.localeCompare(b.sourceLoc.path) ||
        a.sourceLoc.startLine - b.sourceLoc.startLine,
    )
    .slice(0, maxFindings)
    .map((f, i) => ({ id: `DF-${String(i + 1).padStart(3, '0')}`, ...f }));

  const notRead: NotRead[] = [];
  for (const path of targetSet ?? []) {
    if (isTestLikePath(path) || excludeReason(path) !== null) continue;
    if (hasPrefixes && !inPrefixes(path, input.prefixes ?? [])) continue;
    const reason = OTHER_CODE_RE.test(path)
      ? 'data flows are not followed in this language'
      : (leftInScript(path) ??
        (SCRIPT_IN_TAGS.test(path) && TEMPLATE_HTML_RE.test(snapshot.read(path)?.text ?? '')
          ? 'data flows into the HTML of its template are not followed'
          : null));
    if (reason !== null) notRead.push({ path, reason });
  }

  const otherFiles = snapshot.manifest.files.filter(
    ({ path }) =>
      OTHER_CODE_RE.test(path) &&
      (!targetSet || targetSet.has(path)) &&
      (!hasPrefixes || inPrefixes(path, input.prefixes ?? [])) &&
      excludeReason(path) === null &&
      !isTestLikePath(path),
  ).length;

  return {
    sourceId,
    commit: snapshot.commit,
    summary: {
      filesAnalyzed,
      filesNotRead,
      totalFindings,
      notShown: totalFindings - findings.length,
      bySeverity,
      sanitizedFlowsRecognized: totalSanitized,
      bySink,
      bySource,
      compilerBacked: precise !== null,
      scope: scopeText(
        otherFiles,
        filesNotRead,
        notRead.filter(({ path }) => path && !OTHER_CODE_RE.test(path)).length,
      ),
    },
    findings,
    notRead,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
