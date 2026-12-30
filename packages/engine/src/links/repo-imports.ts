/**
 * All imports between the files of one snapshot, and all that could not be followed.
 *
 * A rule about imports may only say "none" when it saw every one. So nothing is left out in silence
 * here: a file that was not read, an import that leads to no known file and a language whose imports
 * are not followed are each in the result.
 */
import { createHash } from 'node:crypto';
import type { DroppedFile, ManifestFile, OpenSnapshot } from '../repo/snapshot.ts';
import {
  followsImports,
  importLanguage,
  importResolver,
  isImportConfig,
  MAX_SPECS_PER_FILE,
  scanImports,
} from './import-map.ts';

export interface FileImport {
  readonly line: number;
  /** The import as it is written. */
  readonly spec: string;
  readonly toPath: string;
  /** False when the import names this path and no file was read there, as for what a build writes. */
  readonly read: boolean;
}

/** An import of the repository's own code that does not say where it leads. */
export interface OpenImport {
  readonly line: number;
  readonly spec: string;
  /** The files that fit it. Empty when it may be any. */
  readonly places: readonly string[];
}

export interface FileImports {
  readonly sha256: string;
  readonly edges: readonly FileImport[];
  readonly open: readonly OpenImport[];
}

export interface UnreadCode {
  readonly path: string;
  readonly reason: string;
}

export interface RepoImports {
  /** By path, for each code file whose imports were read. */
  readonly files: ReadonlyMap<string, FileImports>;
  /** Code files whose imports were not read, and why. */
  readonly notRead: readonly UnreadCode[];
  /** The files of languages whose imports are not followed, by the name of the language. */
  readonly notFollowed: ReadonlyMap<string, readonly string[]>;
  /** Every code file by the family it belongs to: an import that is not clear leads to one of them. */
  readonly families: ReadonlyMap<string, readonly string[]>;
  /** The paths and settings the imports were followed with. The same ones give the same edges. */
  readonly world: string;
}

/** About five seconds of reading, which is less than making a snapshot of so much code takes. */
const MAX_BYTES = 128_000_000;
const MAX_SCANS_KEPT = 20_000;

/**
 * Languages in which files name each other in a way that is not followed here, by the end of the file
 * name. Behind some is the family of files they can name beside their own.
 */
const NOT_FOLLOWED: Readonly<Record<string, readonly [language: string, family?: string]>> = {
  astro: ['Astro', 'js'],
  clj: ['Clojure', 'java'],
  cr: ['Crystal'],
  cs: ['C#'],
  dart: ['Dart'],
  erl: ['Erlang'],
  ex: ['Elixir'],
  exs: ['Elixir'],
  fs: ['F#'],
  groovy: ['Groovy', 'java'],
  hs: ['Haskell'],
  jl: ['Julia'],
  lua: ['Lua'],
  m: ['Objective-C', 'c'],
  ml: ['OCaml'],
  mm: ['Objective-C', 'c'],
  php: ['PHP'],
  pl: ['Perl'],
  pm: ['Perl'],
  r: ['R'],
  rb: ['Ruby'],
  scala: ['Scala', 'java'],
  swift: ['Swift', 'c'],
  zig: ['Zig', 'c'],
};

const languageNotFollowed = (path: string): readonly [string, string?] | undefined =>
  NOT_FOLLOWED[/[^/]\.(\w+)$/.exec(path)?.[1]?.toLowerCase() ?? ''];

/** The files that one of this kind can import: a Python file never leads to a style sheet or a page. */
export function importFamily(path: string): string | undefined {
  const other = languageNotFollowed(path);
  return other ? (other[1] ?? other[0]) : (importLanguage(path) ?? undefined);
}

/** Why a snapshot does not hold the text of a file, in the words of a result. */
export const LEFT_OUT: Readonly<Record<string, string>> = {
  'too-large': 'it is too large to be read',
  binary: 'it is not text',
  'not-text': 'it is not UTF-8 text',
  'lone-carriage-return': 'its line ends are not read',
  sensitive: 'its path is one that Salidium does not read',
  collision: 'another file has the same path here',
};

const TOO_MUCH = 'the repository has more imports than are followed';

const SCANS = new Map<string, ReturnType<typeof scanImports>>();

/** The imports written in a file. Kept by content, because a review reads a commit twice. */
function scan(snapshot: OpenSnapshot, file: ManifestFile): ReturnType<typeof scanImports> | null {
  const key = /^[0-9a-f]{64}$/.test(file.sha256) ? `${file.path}\0${file.sha256}` : '';
  const known = SCANS.get(key);
  if (known) return known;
  const text = snapshot.read(file.path)?.text;
  if (text === undefined) return null;
  // Copies, so that a kept word does not keep the text of its file in memory.
  const copy = (word: string): string => Buffer.from(word, 'utf8').toString('utf8');
  const found = scanImports(file.path, text).map((s) => ({
    ...s,
    spec: copy(s.spec),
    ...(s.name !== undefined ? { name: copy(s.name) } : {}),
  }));
  if (key !== '') {
    if (SCANS.size >= MAX_SCANS_KEPT) SCANS.delete(SCANS.keys().next().value as string);
    SCANS.set(key, found);
  }
  return found;
}

/**
 * Follows the imports of `files`. `everyFile` also holds the files outside of the folders that were asked
 * for: an import may lead there, and the aliases are often declared above. `leftOut` are the files of the
 * commit that the snapshot does not hold. `known` is the result for a snapshot with nearly the same files.
 */
export function readRepoImports(
  snapshot: OpenSnapshot,
  files: readonly ManifestFile[],
  everyFile: readonly ManifestFile[],
  leftOut: readonly DroppedFile[],
  known?: RepoImports,
): RepoImports {
  // Where a link leads is not known here: the snapshot leaves it out.
  const links = leftOut.filter((f) => f.reason === 'symlink').map((f) => f.path);
  const throughLink = (place: string): boolean =>
    links.some(
      (l) => l === place || place.startsWith(`${l}/`) || l.replace(/\.\w+$/, '') === place,
    );
  const hash = createHash('sha256');
  for (const link of links) hash.update(`${link}\0link\0`);
  for (const f of everyFile) hash.update(`${f.path}\0${isImportConfig(f.path) ? f.sha256 : ''}\0`);
  const world = hash.digest('hex');
  const same = known?.world === world ? known.files : undefined;

  const resolver = importResolver(
    new Set(everyFile.map((f) => f.path)),
    (path) => snapshot.read(path)?.text ?? null,
  );
  const read = new Map<string, FileImports>();
  const notRead: { path: string; reason: string }[] = [];
  const notFollowed = new Map<string, string[]>();
  for (const { path, reason } of leftOut) {
    const words = LEFT_OUT[reason];
    if (words !== undefined && (followsImports(path) || languageNotFollowed(path) !== undefined))
      notRead.push({ path, reason: words });
  }
  const families = new Map<string, string[]>();
  for (const { path } of [...files, ...notRead]) {
    const family = importFamily(path);
    if (family === undefined) continue;
    const list = families.get(family);
    if (list) list.push(path);
    else families.set(family, [path]);
  }
  let bytes = 0;

  for (const file of files) {
    const { path } = file;
    if (!followsImports(path)) {
      const language = languageNotFollowed(path)?.[0];
      if (language === undefined) continue;
      const list = notFollowed.get(language);
      if (list) list.push(path);
      else notFollowed.set(language, [path]);
      continue;
    }
    const before = file.sha256 ? same?.get(path) : undefined;
    if (before?.sha256 === file.sha256) {
      read.set(path, before as FileImports);
      bytes += file.size;
      continue;
    }
    if (bytes + file.size > MAX_BYTES || resolver.spent()) {
      notRead.push({ path, reason: TOO_MUCH });
      continue;
    }
    const specs = scan(snapshot, file);
    if (specs === null) {
      notRead.push({ path, reason: 'its text could not be read' });
      continue;
    }
    bytes += file.size;
    if (specs.length >= MAX_SPECS_PER_FILE)
      notRead.push({
        path,
        reason: `it has more than ${MAX_SPECS_PER_FILE.toLocaleString('en-US')} imports`,
      });
    const edges: FileImport[] = [];
    const open: OpenImport[] = [];
    for (const entry of specs) {
      const { line, spec } = entry;
      const target = resolver.resolve(path, entry);
      if (target === 'outside') continue;
      if (target !== 'unknown') {
        if (target.to !== path) edges.push({ line, spec, toPath: target.to, read: true });
        continue;
      }
      const places = resolver.places(path, entry);
      if (links.length > 0 && places.some(throughLink)) open.push({ line, spec, places: [] });
      else if (places.length === 1)
        edges.push({ line, spec, toPath: places[0] as string, read: false });
      else open.push({ line, spec, places });
    }
    // The work ran out in the middle of this file.
    if (resolver.spent()) notRead.push({ path, reason: TOO_MUCH });
    else read.set(path, { sha256: file.sha256, edges, open });
  }

  return { files: read, notRead, notFollowed, families, world };
}
