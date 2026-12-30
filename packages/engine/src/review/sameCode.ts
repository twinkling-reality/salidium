/**
 * Whether an edit changed only comments, blank lines and spaces. What cannot be told apart counts as
 * code, and so does a comment that a tool reads.
 */
import { type Lang, langOf, lex, MAX_TOKENS_PER_FILE, T } from '@salidium/views';

/** Comments that a compiler, a bundler, a linter or a test runner reads. */
const STEERS = new RegExp(
  [
    // JavaScript and TypeScript
    '@ts-|@jsx|@flow|@noflow|<reference|<amd-|sourceMappingURL|sourceURL|(?:web|turbo)pack\\w+\\s*:|@vite-|[@#]__\\w+__',
    '@(?:type|typedef|callback|import|satisfies|overload|template)\\b|@(?:jest|vitest)-|deno-|istanbul|\\b[cv]8\\s+ignore',
    '^/\\*\\s*(?:globals?|exported)\\s+[\\w$]+\\s*[,:*]',
    // Python
    '^#!|^#.*coding[:=]|^#\\s*type:|\\bnoqa\\b|\\bnosec\\b|\\b(?:pylint|mypy|pyright|ruff|flake8|fmt|yapf|isort|cython|distutils):|^#\\s*%%',
    // Go: `//go:build`, `//nolint:errcheck`
    '^//[a-z][\\w-]*(?::\\S|$)|^//(?:export|extern|line)\\s|\\+build\\b|Code generated',
    // C, Java, Kotlin, Swift, C#
    'NOLINT|NOSONAR|CHECKSTYLE|IWYU|\\bfalls?[ -]?(?:through|thru)|clang-format|swift-tools-version|swiftlint|noinspection|@formatter|LCOV_|cppcheck|coverity|^\\W*language=',
    // All of them
    'pragma|lint\\b|lint-|-ignore\\b|@generated|@preserve|prettier',
  ].join('|'),
  'i',
);
/** The types in a comment of JavaScript, which TypeScript reads. The words beside them are only text. */
const JSDOC_TYPE = /@\w+\s*\{[^}\n]*\}/g;

/** The code of a file in small parts, or null when the lexer did not get to its end. */
function codeOf(text: string, lang: Lang): string[] | null {
  const t = lex(text, lang);
  if (t.n >= MAX_TOKENS_PER_FILE) return null;
  const parts: string[] = [];
  // C code stands in the comment above `import "C"`.
  const cgo = lang === 'go' && /^\s*import\s+"C"/m.test(text);
  let script = false;
  const comment = (said: string, spaced: boolean): void => {
    if (lang === 'py' && /^#\s*\/\/\/\s*\w*\s*$/.test(said)) {
      script = !/\/\/\/\s*$/.test(said) || !script;
      parts.push(said);
      return;
    }
    if (
      cgo ||
      script ||
      STEERS.test(said) ||
      // Slashes in the text of a tag or in a pattern are no comment, and one with `\` goes on.
      (lang === 'js' && (!spaced || said.includes('</'))) ||
      (lang === 'c' && /\\\s*$/.test(said))
    )
      parts.push(said.trimEnd());
    else if (lang === 'js') parts.push(...(said.match(JSDOC_TYPE) ?? []));
  };
  /** What stands between two tokens: spaces, comments, quotes and the letters before them. */
  const between = (from: number, to: number): void => {
    let rest = '';
    let i = from;
    while (i < to) {
      const c = text[i] as string;
      if (/\s/.test(c)) {
        i++;
        continue;
      }
      const block = lang !== 'py' && text.startsWith('/*', i);
      if (block || (lang === 'py' ? c === '#' : text.startsWith('//', i))) {
        let end = block ? endOfBlock(text, i, lang) : text.indexOf('\n', i);
        if (end < 0 || end > to) end = to;
        if (rest !== '') parts.push(rest);
        rest = '';
        const before = text[i - 1];
        comment(text.slice(i, end), before === undefined || /[\s;,(){}[\]>*/]/.test(before));
        i = end;
        continue;
      }
      rest += c;
      i++;
    }
    if (rest !== '') parts.push(rest);
  };
  let at = 0;
  let directive = false;
  for (let i = 0; i < t.n; i++) {
    const start = t.start[i] as number;
    const first = t.bol[i] === 1;
    between(at, start);
    if (first) {
      // A line break can end a statement, and in Python the spaces at its start are code.
      parts.push(
        lang === 'py'
          ? `\n${/[ \t]*$/.exec(text.slice(Math.max(0, start - 400), start))?.[0]}`
          : '\n',
      );
      directive = lang === 'c' && text[start] === '#';
    } else if ((directive || lang === 'swift') && start > at) parts.push(' ');
    const end = t.end[i] as number;
    parts.push(`${t.kind[i] === T.Tpl ? '`' : ''}${text.slice(start, end)}`);
    at = end;
  }
  between(at, text.length);
  return parts;
}

function endOfBlock(text: string, from: number, lang: Lang): number {
  const nested = lang === 'rust' || lang === 'swift' || lang === 'kotlin';
  let depth = 1;
  let i = from + 2;
  while (i < text.length && depth > 0) {
    if (text.startsWith('*/', i)) {
      depth--;
      i += 2;
    } else if (nested && text.startsWith('/*', i)) {
      depth++;
      i += 2;
    } else i++;
  }
  return i;
}

/** Whether both texts of one file are the same code. */
export function sameCode(path: string, before: string, after: string): boolean {
  if (before === after) return true;
  const lang = /\.d\.[cm]?ts$/i.test(path) ? 'js' : langOf(path);
  if (lang === null) return false;
  const old = codeOf(before, lang);
  const now = codeOf(after, lang);
  return (
    old !== null &&
    now !== null &&
    old.length === now.length &&
    old.every((part, i) => part === now[i])
  );
}
