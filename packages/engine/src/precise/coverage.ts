/**
 * What an index could not look at.
 *
 * "Nothing else calls it" may only be said when every file that could hold a call was read. This
 * looks at the rest, straight from the snapshot in hand, so that no stored index carries an old
 * answer over:
 * - `unread`: files that may hold code and are not in the snapshot, or whose code is hidden in part;
 * - `named`: words in files that are read but not compiled, where code can stand in them: a script
 *   with a node first line, a template, `node -e` in a workflow, a notebook, the handler of a
 *   platform. Only a declaration with one of these names is in doubt then.
 */
import { posix } from 'node:path';
import type { NotRead } from '../review/notRead.ts';
import { extractHtmlRegions, SOURCE } from './projects.ts';
import type { SnapshotReader } from './vfs.ts';

export interface UnreadSource {
  /** Null when the name itself stays hidden, or when it is not about one file. */
  readonly path: string | null;
  readonly why: string;
  /** Null when it can be any language. */
  readonly language: string | null;
}

export interface SourceGaps {
  readonly unread: readonly UnreadSource[];
  /** Each word with the files that hold it. */
  readonly named: ReadonlyMap<string, readonly string[]>;
}

const MAX_TOTAL_CHARS = 64_000_000;

/** Copies of other people's code. Under `src` a folder `lib/vendor` is about vendors. */
const NOT_OURS =
  /(?:^|\/)(?:node_modules|bower_components|\.yarn|\.pnp[^/]*|third[_-]party)(?:\/|$)|^vendor\/|(?:^|\/)(?:public|static|assets|www)\/vendor\//i;
/** Build output holds a copy of the code, not a call to it. */
const BUILT =
  /[.-](?:min|bundle|umd|iife)\.[cm]?js$|^(?:(?!(?:src|source)\/)[^/]+\/)*(?:dist|build|out|\.next|\.nuxt|\.output|coverage)\//i;
const DECLARATION = /\.d\.[cm]?ts$/i;

const COMPONENT = /\.(?:vue|svelte|astro|marko|mdx|x?html?)$/i;
/** JavaScript in a form that the compiler does not build. */
const OTHER_SCRIPT =
  /\.(?:coffee|litcoffee|ls|civet|es6|jsm|gs|jsfl|[cm]?[jt]sx?\.(?:flow|tmpl|tpl))$/i;
/** Templates of another language: only their inline scripts are JavaScript. */
const PAGE_TEMPLATE =
  /\.(?:php\d?|phtml|erb|rhtml|jspx?|jspf|ftlh?|vm|cshtml|vbhtml|razor|aspx|ascx|twig|jinja2?|j2|tmpl|gohtml|heex|leex|eex)$/i;
/** Templates that JavaScript renders: a call can also stand between their marks. */
const SCRIPT_TEMPLATE =
  /\.(?:ejs|eta|hbs|handlebars|njk|nunjucks|liquid|mustache|pug|jade|vto|edge|dot|jst|art|tpl)$/i;
const NOTEBOOK = /\.ipynb$/i;
/** Settings and shell files hold a call only where they hand JavaScript to a runtime. */
const SETTINGS =
  /\.(?:ya?ml|toml|ini|cfg|conf|sh|bash|zsh|fish|ps1|bat|cmd|mk|tf|hcl|nix|just)$|(?:^|\/)(?:[^/.]+|\.[^/.]+)$/i;
const COMMAND_JSON =
  /(?:^|\/)(?:package|project|nx|turbo|lerna|vercel|now|deno|app|firebase|serverless|template|sam|tasks|launch|nodemon)\.jsonc?$/i;
const COMMAND_FILE = /(?:^|\/)(?:bin|scripts?|\.husky|\.githooks)\/(?:.*\/)?[^/.]+$/i;
const OTHER_LANGUAGE =
  /\.(?:rs|py|pyi|go|java|kt|kts|scala|rb|cs|c|cc|cpp|cxx|h|hh|hpp|swift|php|dart|ex|exs)$/i;

const NODE_FIRST_LINE =
  /^#![^\n]{0,200}\b(?:node|nodejs|bun|deno|tsx|ts-node(?:-esm|-script)?|esno|jiti|vite-node|babel-node|zx)\b/;
/** `node -e`, `bun --eval`, `node <<'JS'`, a workflow step in JavaScript. */
const RUNS_CODE =
  /\b(?:node|nodejs|bun|deno|tsx|ts-node|esno|jiti|vite-node|babel-node|zx)\b[^\n]{0,500}?(?:[\s"'](?:-[a-z]{0,4}[ep]|--eval|--print|eval)(?![\w-])|<<|\s-(?=\s|$))|<<[^\n]{0,200}\|\s{0,8}(?:node|bun|deno|tsx)\b|actions\/github-script@|\bshell:\s{0,8}["']?(?:node|bun|deno)\b/;
const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;
const CALL_FORM =
  /(?<![\p{ID_Continue}$])([\p{ID_Start}$_][\p{ID_Continue}$]*)\s{0,8}(?:\?\.\s{0,8})?\(/gu;
const TAKEN_BY_NAME = /\{([^{}]{1,2000})\}\s{0,8}(?:=(?!=)|from\b)/g;
const LOADED = /\b(?:from|require|import)\s{0,8}\(?\s{0,8}\\{0,3}["'`]([^"'`\\\n]{1,300})/g;
const TEMPLATE_MARKS =
  /<%([\s\S]{1,4000}?)%>|\{\{([\s\S]{1,4000}?)\}\}|\{%([\s\S]{1,4000}?)%\}|[#$]\{([^}]{1,4000})\}/g;
/** `handler: src/orders.checkout`: a platform starts it by this name. */
const HANDLER =
  /\b(?:handler|entry[-_]?point|functionTarget|function-target)\b["']?\s{0,8}[:=]\s{0,8}["']?([\w$./\\:#-]{1,300})/gi;

/** TypeScript and JavaScript count as one language: one compiler reads both. */
export function languageOf(path: string): string {
  if (SOURCE.test(path) || COMPONENT.test(path)) return 'js';
  return posix.extname(path).toLowerCase();
}

/** The language of a call that a file of this name can hold, null for any, or undefined for none. */
function couldCall(path: string): string | null | undefined {
  if (DECLARATION.test(path) || NOT_OURS.test(path) || BUILT.test(path)) return undefined;
  if (SOURCE.test(path) || COMPONENT.test(path) || OTHER_SCRIPT.test(path)) return 'js';
  if (PAGE_TEMPLATE.test(path) || SCRIPT_TEMPLATE.test(path)) return 'js';
  if (COMMAND_FILE.test(path)) return null;
  return OTHER_LANGUAGE.test(path) ? posix.extname(path).toLowerCase() : undefined;
}

const WHY: Readonly<Record<string, string>> = {
  'too-large': 'too large',
  binary: 'not plain text',
  'not-text': 'not plain text',
  'lone-carriage-return': 'old line endings',
  symlink: 'a link',
  'over-limit': 'over the reading limit',
};

type Manifest = {
  files: { path: string; redactions?: { line: number; code?: string }[] }[];
  dropped?: { path: string; reason: string }[];
};

/** Files of the commit that may hold code and were not read, or not in full. */
export function unreadIn(manifest: Manifest): UnreadSource[] {
  const out: UnreadSource[] = [];
  const read = new Set(manifest.files.map((f) => f.path));
  for (const { path, reason } of manifest.dropped ?? []) {
    // An edit on top can have made it readable.
    if (read.has(path) || reason === 'agent-config' || reason === 'git-metadata') continue;
    if (reason === 'submodule') {
      if (!NOT_OURS.test(path)) out.push({ path, why: 'a submodule', language: null });
      continue;
    }
    const language = couldCall(path);
    if (language === undefined) continue;
    // Without an ending, a private file is a key, a large one is a program, and a link is a folder.
    if (language === null && reason !== 'not-text' && reason !== 'lone-carriage-return') continue;
    out.push({
      path: reason === 'sensitive' ? null : path,
      why: reason === 'sensitive' ? 'private' : (WHY[reason] ?? 'not read'),
      language,
    });
  }
  for (const { path, redactions } of manifest.files) {
    const hidden = redactions?.find((r) => r.code !== undefined);
    const language = hidden ? couldCall(path) : undefined;
    if (hidden && language !== undefined)
      out.push({ path, why: `code in line ${hidden.line} is hidden with a secret`, language });
  }
  return out;
}

/** The edits that git shows and nobody read, as far as they may hold a call. */
export function unreadEdits(edits: readonly NotRead[]): UnreadSource[] {
  return edits.flatMap(({ path, reason: why }): UnreadSource[] => {
    if (path === null) return [{ path, why, language: null }];
    const language = couldCall(path);
    return language === undefined || language === null ? [] : [{ path, why, language }];
  });
}

function notebookCode(text: string): string {
  try {
    const book = JSON.parse(text) as { cells?: { cell_type?: string; source?: unknown }[] };
    return (book.cells ?? [])
      .filter((c) => c?.cell_type === 'code')
      .map((c) => (Array.isArray(c.source) ? c.source.join('') : String(c.source ?? '')))
      .join('\n');
  } catch {
    return text;
  }
}

/** Calls `take` for each word of a file that stands where JavaScript can stand. */
function wordsIn(path: string, text: string, take: (word: string) => void): void {
  const all = (code: string): void => {
    for (const m of code.matchAll(WORD)) take(m[0]);
  };
  const calls = (): void => {
    for (const m of text.matchAll(CALL_FORM)) take(m[1] as string);
    for (const m of text.matchAll(TAKEN_BY_NAME)) all(m[1] as string);
    for (const m of text.matchAll(LOADED)) all(m[1] as string);
  };
  if (NODE_FIRST_LINE.test(text) || OTHER_SCRIPT.test(path)) all(text);
  else if (NOTEBOOK.test(path)) all(notebookCode(text));
  else if (PAGE_TEMPLATE.test(path) || SCRIPT_TEMPLATE.test(path)) {
    const { regions, unclosed } = extractHtmlRegions(text);
    for (const region of unclosed ? [text] : regions) all(region);
    if (SCRIPT_TEMPLATE.test(path)) {
      calls();
      for (const m of text.matchAll(TEMPLATE_MARKS)) all(m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');
    }
  } else {
    // A command can go on over many lines.
    if (RUNS_CODE.test(text.replace(/\\\r?\n/g, '  '))) calls();
    for (const m of text.matchAll(HANDLER)) {
      const last = /[\w$]+$/.exec(m[1] as string);
      if (last) take(last[0]);
    }
  }
}

const canHoldScript = (path: string): boolean =>
  !SOURCE.test(path) &&
  !COMPONENT.test(path) &&
  !NOT_OURS.test(path) &&
  [OTHER_SCRIPT, PAGE_TEMPLATE, SCRIPT_TEMPLATE, NOTEBOOK, SETTINGS, COMMAND_JSON].some((kind) =>
    kind.test(path),
  );

const known = new WeakMap<object, { named: Map<string, string[]>; over: UnreadSource[] }>();

/** What an index made from this snapshot does not know. */
export function sourceGaps(snapshot: SnapshotReader): SourceGaps {
  let words = known.get(snapshot);
  if (!words) {
    words = wordsOutside(snapshot);
    known.set(snapshot, words);
  }
  return {
    unread: [...unreadIn(snapshot.manifest as Manifest), ...words.over],
    named: words.named,
  };
}

function wordsOutside(snapshot: SnapshotReader) {
  const named = new Map<string, string[]>();
  const over: UnreadSource[] = [];
  let left = MAX_TOTAL_CHARS;
  for (const { path } of snapshot.manifest.files) {
    if (!canHoldScript(path)) continue;
    const text = left > 0 ? snapshot.read(path)?.text : undefined;
    if (text === undefined) {
      if (left <= 0) over.push({ path, why: 'over the reading limit', language: 'js' });
      continue;
    }
    left -= text.length;
    wordsIn(path, text, (word) => {
      const paths = named.get(word);
      if (!paths) named.set(word, [path]);
      else if (paths.at(-1) !== path) paths.push(path);
    });
  }
  return { named, over };
}
