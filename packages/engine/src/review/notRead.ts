/**
 * Edits that Salidium did not look at, and what a gate says when there are any.
 *
 * Every result about a change carries the list `notRead`. An empty list says that everything
 * `git status` shows was looked at. A gate that broke no rule but could not look at an edit that may
 * hold code is `incomplete`. It never passes in silence.
 */

import { isDeepStrictEqual } from 'node:util';
import { inPrefixes } from '@salidium/views';
import type { OpenSnapshot } from '../repo/snapshot.ts';

/**
 * How long a gate gives the index of names. A page has to answer soon, and says what is missing. A
 * check that cannot answer stops a commit, so it had better wait.
 */
export const GATE_INDEX_MS = 60_000;

/** One edit that was not looked at, or a file whose use of an edit was not followed. */
export interface NotRead {
  /** The path as `git status` shows it. Null when the reason is not about one file. */
  readonly path: string | null;
  /** Why, in plain words that can stand behind the path: no capital letter and no full stop. */
  readonly reason: string;
}

/** `incomplete`: no rule is broken in what was looked at, and something was not looked at. */
export type GateStatus = 'pass' | 'fail' | 'incomplete';

/** What a command with a gate ends with. 2 stays the code for a wrong command line. */
export const GATE_EXIT_CODES: Readonly<Record<GateStatus, number>> = {
  pass: 0,
  fail: 1,
  incomplete: 3,
};

/** A list names this many edits. When there are more, the last one says how many. */
export const MAX_NOT_READ = 100;

/**
 * Files that no answer about code comes from: pictures, sound, fonts, archives, programs, documents,
 * tables, lock files, keys, what an agent is told, and a link to the installed packages. They are
 * named, and they stop no gate. One of them changes in most projects most of the time, and a gate
 * that never passes is switched off.
 */
const NEVER_CODE =
  /\.(?:png|jpe?g|gif|webp|avif|heic|ico|icns|bmp|tiff?|psd|ai|sketch|fig|pdf|mp[34]|m4[av]|mov|webm|wav|ogg|flac|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|dylib|so|dll|exe|bin|dat|wasm|node|pyc|class|o|a|onnx|pt|safetensors|gguf|parquet|docx?|xlsx?|pptx?|csv|tsv|txt|log|mdx?|rst|adoc|map|snap|lock|sum|pem|key|p12|pfx|crt|cer|asc|gpg|sqlite3?|db|ds_store)$/i;
const NEVER_CODE_NAME =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.envrc|\.npmrc|\.mcp\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|node_modules|\.claude\/.*)$/i;

/** Whether an answer about the code could be another one with this edit. */
export function mayHoldCode(edit: NotRead): boolean {
  return edit.path === null || !(NEVER_CODE.test(edit.path) || NEVER_CODE_NAME.test(edit.path));
}

const SETTINGS = /(?:^|\/)[^./][^/]*\.(?:jsonc?|json5|ya?ml|toml|ini|cfg|conf|properties)$/i;
const SETTINGS_NAME =
  /(?:^|\/)(?:\.[\w-]+(?:\.(?:jsonc?|json5|ya?ml|toml))?|LICEN[CS]E|NOTICE|AUTHORS|CODEOWNERS|VERSION)$/;
/** What `package.json` says without changing which code runs. */
const PACKAGE_TEXT = new Set(
  'name version private description keywords homepage bugs license author contributors funding repository scripts lint-staged publishConfig'.split(
    ' ',
  ),
);

/**
 * Whether an edited file holds only settings for tools, which no test covers: how CI runs, dot files,
 * and `package.json` as long as what it installs and gives out is the same. Settings that lie among
 * the code are not meant, because the code may read them.
 */
export function holdsNoCode(path: string, before?: string, after?: string): boolean {
  if (/(?:^|\/)package\.json$/.test(path)) {
    try {
      const [old, now] = [before, after].map((text) => JSON.parse(text ?? '{}') ?? {}) as Record<
        string,
        unknown
      >[];
      return [...Object.keys(old ?? {}), ...Object.keys(now ?? {})].every(
        (key) => PACKAGE_TEXT.has(key) || isDeepStrictEqual(old?.[key], now?.[key]),
      );
    } catch {
      return false;
    }
  }
  if (SETTINGS_NAME.test(path)) return true;
  return SETTINGS.test(path) && (/(?:^|\/)\./.test(path) || /^[^/]+\.ya?ml$/i.test(path));
}

/** The word for a gate, from whether a rule is broken and from what it could not look at. */
export function gateStatus(broken: boolean, notRead: readonly NotRead[]): GateStatus {
  if (broken) return 'fail';
  return notRead.some(mayHoldCode) ? 'incomplete' : 'pass';
}

/** The list of a result: edits that may hold code first, and never longer than `MAX_NOT_READ`. */
export function notReadList(edits: readonly NotRead[]): NotRead[] {
  const list = [...edits.filter(mayHoldCode), ...edits.filter((edit) => !mayHoldCode(edit))];
  if (list.length <= MAX_NOT_READ) return list;
  const named = list.slice(0, MAX_NOT_READ);
  const last = named.pop() as NotRead;
  const more = (list.length - MAX_NOT_READ).toLocaleString('en-US');
  return [...named, { ...last, reason: `${last.reason} (and ${more} more)` }];
}

/** The folders that were asked for and are in none of these states, so nothing below them was looked at. */
export function foldersNotThere(
  prefixes: readonly string[] | undefined,
  states: readonly OpenSnapshot[],
): NotRead[] {
  return (prefixes ?? []).flatMap((prefix) => {
    const isBelow = ({ path }: { path: string }): boolean => inPrefixes(path, [prefix]);
    return states.some((s) => s.manifest.files.some(isBelow) || s.manifest.dropped.some(isBelow))
      ? []
      : [
          {
            path: null,
            reason: `no file is named ${prefix} or lies below it, so nothing was looked at there`,
          },
        ];
  });
}

/** `src/a.ts: not UTF-8 text`, for a line of its own. */
export function notReadText(edit: NotRead): string {
  return edit.path === null ? edit.reason : `${edit.path}: ${edit.reason}`;
}
