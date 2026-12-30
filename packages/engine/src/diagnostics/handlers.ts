/**
 * Request handlers that have no name of their own, and the names a file gives to `exec`.
 *
 * `app.get('/u', async (req, res) => { ... })` is no declaration, so the symbol index does not know
 * it. The data flow analysis read such a handler as one long statement of its file and found nothing
 * in it. Here it gets its lines, a name, and the names that hold what the request says.
 */
import { countDelimBalance, extractCallArgs, findMatchingDelim } from './call-text.ts';
import { type Given, givenByNext } from './frameworks.ts';

export interface Handler {
  readonly name: string;
  /** The line that opens the body, and the one that closes it. */
  readonly startLine: number;
  readonly endLine: number;
  /** What holds the request when it is not called `req`: `r.body`, or `body` when it is taken apart. */
  readonly given: readonly Given[];
}

const FIELDS = ['body', 'query', 'params', 'headers', 'url'];
const MAX_HEAD_LINES = 10;
const MAX_HEAD_CHARS = 1_024;
const MAX_SIGNATURE_LINES = 30;

/** Only what is called like a router: `client.get('/u', ...)` asks another server. */
const JS_ROUTE_RE =
  /(?<![\w$])(?:\w{0,40}(?:[Aa]pp|[Aa]pi|[Ss]erver|[Rr]outer|[Rr]outes?)|fastify)\.(all|delete|get|head|options|patch|post|put|use)\(\s*(['"`])(\/[^'"`\n]*)\2/;
const PY_ROUTE_RE =
  /@[\w.]+\.(?:api_route|delete|get|head|options|patch|post|put|route|websocket)\(\s*(?:(?:path|rule)\s*=\s*)?(['"])(\/[^'"\n]*)\1/;
/** The request types of Express, Next and Fastify. A type such as `SearchRequest` is the project's own. */
const REQUEST_TYPE_RE = /^[^:]*:\s*(?:\w+\.)?(?:Request|NextApiRequest|FastifyRequest)\b/;

/** Whether a file can hold a handler whose request is not called `req` or `request`. */
export function mayHoldRoutes(text: string, ext: string): boolean {
  if (ext === '.py') return text.includes('@') && PY_ROUTE_RE.test(text);
  return JS_ROUTE_RE.test(text);
}

/** The last line of the signature that begins on `line`, both counted from 1. */
export function signatureEnd(lines: readonly string[], line: number): number {
  let open = 0;
  for (let ln = line; ln <= Math.min(lines.length, line + MAX_SIGNATURE_LINES); ln++) {
    if ((lines[ln - 1] ?? '').length > MAX_HEAD_CHARS) return line;
    open += countDelimBalance(lines[ln - 1] ?? '').paren;
    if (open <= 0) return ln;
  }
  return line;
}

/** `asDefault` is the name of what the file at `path` exports by default, when Next.js calls it. */
export function handlersIn(
  lines: readonly string[],
  path: string,
  asDefault: string | null,
): Handler[] {
  const out: Handler[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.length > MAX_HEAD_CHARS || !line.trimEnd().endsWith('{')) continue;
    if (!line.includes('=>') && !line.includes('function')) continue;
    const head = headOf(lines, i);
    const params = paramsOf(head);
    // An error handler has the error before the request.
    const request = params[params.length === 4 ? 1 : 0];
    if (request === undefined) continue;
    const named = params.slice(0, 2).some((p) => /^(?:_?req|_?request|ctx|c)(?![\w$])/.test(p));
    const route = JS_ROUTE_RE.exec(head);
    const kept = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(head)?.[1];
    const byPlace = kept ? givenByNext(path, kept, params, kept === asDefault) : [];
    if (!named && !route && byPlace.length === 0 && !REQUEST_TYPE_RE.test(request)) continue;
    const endLine = endOfBody(lines, i);
    if (endLine === 0) continue;
    const address = route ? `${route[1]?.toUpperCase()} ${route[3]}` : 'a request handler';
    out.push({
      name: kept ?? address,
      startLine: i + 1,
      endLine,
      given: byPlace.length > 0 || named ? byPlace : givenBy(request).map((name) => ({ name })),
    });
  }
  return out;
}

const GO_HANDLER_RE =
  /(?<![\w.])func\([^()]*(?:\*http\.Request|\*gin\.Context|\becho\.Context|\bfiber\.Ctx)\)[^{}]*\{$/;

/** The handlers of a Go file that stand in a call or are returned: `r.GET("/u", func(c *gin.Context) {`. */
export function goHandlersIn(lines: readonly string[]): Handler[] {
  const out: Handler[] = [];
  for (const [i, line] of lines.entries()) {
    const head = line.trim();
    if (!head.endsWith('{') || head.length > MAX_HEAD_CHARS || !GO_HANDLER_RE.test(head)) continue;
    const endLine = endOfBody(lines, i);
    if (endLine === 0) continue;
    const [, method, address] = /\.(\w+)\(\s*"([^"]*)"/.exec(head) ?? [];
    out.push({
      name: address ? `${method?.toUpperCase()} ${address}` : 'a request handler',
      startLine: i + 1,
      endLine,
      given: [],
    });
  }
  return out;
}

/** The line that opens a function, with the ones above it that hold its parameters. */
function headOf(lines: readonly string[], at: number): string {
  let head = (lines[at] ?? '').trim();
  if (!head.startsWith(')')) return head;
  let open = countDelimBalance(head).paren;
  for (let i = at - 1; i >= 0 && at - i <= MAX_HEAD_LINES && open < 0; i--) {
    const above = (lines[i] ?? '').trim();
    head = `${above} ${head}`;
    open += countDelimBalance(above).paren;
  }
  return head.length > 4 * MAX_HEAD_CHARS ? '' : head;
}

/** The parameters of the function whose body `head` opens. */
function paramsOf(head: string): string[] {
  let text = head.slice(0, -1).trim();
  const arrow = text.endsWith('=>');
  if (arrow) text = text.slice(0, -2).trim();
  for (let open = text.indexOf('('); open >= 0; open = text.indexOf('(', open + 1)) {
    const close = findMatchingDelim(text, open, '(', ')');
    // Behind them stands nothing but a return type.
    if (close < 0 || !/^\s*(?::[^()=]*)?$/.test(text.slice(close + 1))) continue;
    if (!arrow && !/\bfunction\b[\s*]*[\w$]*\s*$/.test(text.slice(0, open))) continue;
    return extractCallArgs(text, open);
  }
  const alone = arrow ? /(?:^|[(,=:\s])([A-Za-z_$][\w$]*)$/.exec(text)?.[1] : undefined;
  return alone ? [alone] : [];
}

function givenBy(request: string): string[] {
  if (!request.startsWith('{')) {
    const name = /^[A-Za-z_$][\w$]*/.exec(request)?.[0];
    return name ? FIELDS.map((field) => `${name}.${field}`) : [];
  }
  const out: string[] = [];
  for (const part of request.slice(1, findMatchingDelim(request, 0, '{', '}')).split(',')) {
    const m = /^\s*(\w+)\s*(?::\s*(\w+)\s*)?$/.exec(part);
    if (m?.[1] && FIELDS.includes(m[1])) out.push(m[2] ?? m[1]);
  }
  return out;
}

/** The line (from 1) of the brace that closes the one at the end of `lines[at]`, or 0. */
function endOfBody(lines: readonly string[], at: number): number {
  let depth = 1;
  let quote = '';
  let comment = false;
  for (let i = at + 1; i < lines.length; i++) {
    const line = lines[i] ?? '';
    // Only a template goes on to the next line.
    if (quote !== '`') quote = '';
    for (let j = 0; j < line.length; j++) {
      const ch = line[j] as string;
      if (comment) {
        if (ch === '*' && line[j + 1] === '/') {
          comment = false;
          j++;
        }
      } else if (ch === '\\') j++;
      else if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '/' && line[j + 1] === '/') break;
      else if (ch === '/' && line[j + 1] === '*') {
        comment = true;
        j++;
      } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) return i + 1;
    }
  }
  return 0;
}

/**
 * The parameters of a Python function, whose signature is on `line` to `last`, that a FastAPI or Flask route fills with text of the
 * request. One with a type such as `int` is changed or turned back before the function runs.
 */
export function routeParams(lines: readonly string[], line: number, last: number): string[] {
  let above = '';
  for (let ln = line - 1; ln >= 1 && line - ln <= MAX_HEAD_LINES; ln--) {
    const text = lines[ln - 1] ?? '';
    if (!text.trim() || /^\s*(?:async\s+)?(?:def|class)\s/.test(text)) break;
    above = `${text}\n${above}`;
  }
  const route = PY_ROUTE_RE.exec(above);
  if (!route) return [];
  const head = lines.slice(line - 1, last).join(' ');
  const out: string[] = [];
  for (const param of extractCallArgs(head, head.indexOf('('))) {
    const [, name, type] = /^([A-Za-z_]\w*)\s*(?::\s*([^=]*))?/.exec(param) ?? [];
    if (!name || /\b(?:Depends|Security|Literal)\b/.test(param)) continue;
    const inAddress = new RegExp(`(?:\\{|<(?:string:|path:)?)${name}(?::path)?[}>]`);
    if (type ? /\bstr\b/.test(type) : inAddress.test(route[2] ?? '')) out.push(name);
  }
  return out;
}

/**
 * The calls by which a file starts a shell: `run(` after `import { exec as run }`, `cp.exec(` after
 * `import * as cp`, or the promise that `promisify(exec)` gives. `exec(` itself is always known.
 */
export function shellCallsIn(text: string): RegExp | null {
  if (!text.includes('child_process')) return null;
  const names = new Set<string>();
  const imports =
    /\b(?:import|const|let|var)\s+([^;'"`()=]{1,400}?)\s*(?:from|=\s*(?:await\s+)?(?:require|import)\()\s*['"](?:node:)?child_process['"]/g;
  for (const [, what = ''] of text.matchAll(imports)) {
    const whole = /^(?:\*\s*as\s+)?([A-Za-z_$][\w$]*)/.exec(what)?.[1];
    if (whole) names.add(`${whole}.exec`);
    for (const m of what.matchAll(/(?<![\w$])exec\s*(?:as\s|:)\s*([A-Za-z_$][\w$]*)/g)) {
      if (m[1]) names.add(m[1]);
    }
  }
  for (const m of text.matchAll(
    /([A-Za-z_$][\w$]*)\s*=\s*(?:\w+\.)?promisify\(\s*([\w$.]+)\s*\)/g,
  )) {
    if (m[1] && (m[2] === 'exec' || names.has(m[2] ?? ''))) names.add(m[1]);
  }
  if (names.size === 0) return null;
  const any = [...names].map((n) => n.replace(/[$.]/g, '\\$&')).join('|');
  return new RegExp(`(?<![\\w$.])(?:${any})\\s*\\(`);
}
