import {
  EXECUTION_LINKS_FORMAT,
  EXECUTION_LINKS_LIMITS,
  type ExecutionLinks,
  type FileLink,
  type ImpactKind,
  type ModuleLink,
  type ModuleRef,
  type Neighbour,
  type RepositoryLink,
  type RevisionAnchor,
  type SurfaceChanged,
} from './executionLinks.ts';
import {
  type EdgeKind,
  FILE_EDGE_KINDS,
  type FileNode,
  fileNodeId,
  hasUnprintable,
  type MapEdge,
  type MapNode,
  type ModuleNode,
  type ProjectMap,
} from './schemas.ts';
import type { ProjectMapService } from './service.ts';

/**
 * Where Salidium found a changed file when the change was live: the working tree holding it, the
 * path relative to that tree, and for a linked worktree the repository it belongs to. `null` means
 * Salidium looked and no repository held the path; `undefined` means it never looked.
 */
export interface ObservedLocation {
  root: string;
  path: string;
  mainRoot?: string;
}

export type FileChangeKindInput = 'add' | 'update' | 'delete' | 'move';

export interface StructuredHunkInput {
  header?: string;
  added?: readonly string[];
  removed?: readonly string[];
  /** Unified-diff lines prefixed with ' ', '+', '-', or '@@ ... @@' (compatible with protocol Hunk). */
  lines?: readonly string[];
}

export type HunkLineInput = string | StructuredHunkInput;

export interface FileDiffSummaryInput {
  changeKinds?: readonly FileChangeKindInput[];
  changedSymbols?: readonly string[];
  hunkLines?: readonly HunkLineInput[];
  hunks?: readonly HunkLineInput[];
}

export interface ChangedFile extends FileDiffSummaryInput {
  path: string;
  location: ObservedLocation | null | undefined;
}

export type ExecutionLinkInputFile = ChangedFile;

export interface SessionAnchors {
  /** Each anchor names the main repository it was read in. */
  atStart: RevisionAnchor | null;
  atLatestTurnEnd: RevisionAnchor | null;
}

export type CommitChoice = 'latest-turn-end' | 'session-start';
export type MapUnavailable = 'over-bound' | 'busy' | 'repository-unsupported';

/** The service refusals that mean "a map cannot be had now", as opposed to "not this commit". */
const UNAVAILABLE = new Set<string>(['over-bound', 'busy', 'repository-unsupported']);

/** What the map service said about one repository, settled before linking. */
export type RepositoryResolution =
  | { status: 'mapped'; commit: string; chosen: CommitChoice; map: ProjectMap }
  | {
      status: 'map-unavailable';
      /** Null when the repository could not be read far enough to check the revision. */
      commit: string | null;
      chosen: CommitChoice | null;
      unavailable: MapUnavailable;
    }
  | { status: 'not-opted-in' | 'no-revision' | 'revision-gone' };

/** A file's repository is its main repository: a linked worktree shares its object store. */
export function repositoryOf(location: ObservedLocation): string {
  return location.mainRoot ?? location.root;
}

/**
 * The revisions that may anchor a repository's map, best first: HEAD at the latest turn end, then
 * HEAD at session start, each only if it was read in this repository. An anchor read anywhere else
 * says nothing about this one, even when its commit happens to exist here, as in a clone.
 */
export function revisionCandidates(
  anchors: SessionAnchors,
  repository: string,
): Array<{ commit: string; chosen: CommitChoice }> {
  const out: Array<{ commit: string; chosen: CommitChoice }> = [];
  const read = (a: RevisionAnchor | null) => (a?.repository === repository ? a.head : null);
  const end = read(anchors.atLatestTurnEnd);
  const start = read(anchors.atStart);
  if (end) out.push({ commit: end, chosen: 'latest-turn-end' });
  if (start && start !== end) out.push({ commit: start, chosen: 'session-start' });
  return out;
}

/**
 * Settles each repository through the map service, in the order the rule asks: opt-in first, so a
 * repository the person did not allow is never read, then the newest anchored revision that still
 * exists, then the map at it.
 */
export async function resolveRepository(
  maps: ProjectMapService,
  anchors: SessionAnchors,
  repository: string,
): Promise<RepositoryResolution> {
  if (!maps.isOptedIn(repository)) return { status: 'not-opted-in' };
  const candidates = revisionCandidates(anchors, repository);
  if (candidates.length === 0) return { status: 'no-revision' };
  for (const candidate of candidates) {
    const exists = await maps.commitExists(repository, candidate.commit);
    if (!exists.ok) {
      const code = exists.refusal.error;
      if (code === 'not-opted-in') return { status: 'not-opted-in' };
      // Whether the revision exists is not known, so no commit is claimed.
      if (UNAVAILABLE.has(code))
        return {
          status: 'map-unavailable',
          commit: null,
          chosen: null,
          unavailable: code as MapUnavailable,
        };
      continue;
    }
    if (!exists.exists) continue;
    const result = await maps.getMap(repository, candidate.commit);
    if (result.ok) return { status: 'mapped', ...candidate, map: result.map };
    const code = result.refusal.error;
    if (code === 'not-opted-in') return { status: 'not-opted-in' };
    if (UNAVAILABLE.has(code))
      return { status: 'map-unavailable', ...candidate, unavailable: code as MapUnavailable };
    // The commit vanished between the two reads, or the id was refused: try the next one.
  }
  return { status: 'revision-gone' };
}

/**
 * Repositories the changed files were found in, in order of first appearance. A file this version
 * cannot carry names no repository, so a root it cannot print never becomes one.
 */
export function repositoriesOf(files: readonly ChangedFile[]): string[] {
  const seen = new Set<string>();
  for (const file of files)
    if (file.location && representable(file)) seen.add(repositoryOf(file.location));
  return [...seen];
}

function absolute(path: string): boolean {
  return (
    path.startsWith('/') &&
    path.length <= EXECUTION_LINKS_LIMITS.pathLength &&
    !hasUnprintable(path)
  );
}

/**
 * Whether the document can carry a changed file whole: its path and, when it was located, its
 * working tree, main repository and relative path, each absolute where it must be, within bounds,
 * and printable by the map's rule. One that cannot is counted as omitted, never shown in part.
 */
export function representable(file: ChangedFile): boolean {
  if (!absolute(file.path)) return false;
  const location = file.location;
  if (!location) return true;
  return (
    absolute(location.root) &&
    (location.mainRoot === undefined || absolute(location.mainRoot)) &&
    location.path.length > 0 &&
    location.path.length <= EXECUTION_LINKS_LIMITS.pathLength &&
    !hasUnprintable(location.path)
  );
}

const FILE_EDGES = new Set<EdgeKind>(FILE_EDGE_KINDS);

/** One map, indexed for the questions a link asks of it. */
class MapIndex {
  readonly nodes = new Map<string, MapNode>();
  readonly outgoing = new Map<string, MapEdge[]>();
  readonly incoming = new Map<string, MapEdge[]>();

  constructor(map: ProjectMap) {
    for (const node of map.nodes) this.nodes.set(node.id, node);
    for (const edge of map.edges) {
      push(this.outgoing, edge.from, edge);
      push(this.incoming, edge.to, edge);
    }
  }

  file(path: string) {
    const node = this.nodes.get(fileNodeId(path));
    return node?.kind === 'file' ? node : undefined;
  }

  module(id: string): ModuleNode | undefined {
    const node = this.nodes.get(id);
    return node?.kind === 'module' ? node : undefined;
  }
}

/**
 * Indexes by map object. A map the service keeps in memory is the same object on every request, so
 * its index is built once and released with it.
 */
const INDEXES = new WeakMap<ProjectMap, MapIndex>();

function indexOf(map: ProjectMap): MapIndex {
  let index = INDEXES.get(map);
  if (!index) {
    index = new MapIndex(map);
    INDEXES.set(map, index);
  }
  return index;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function moduleRef(node: ModuleNode): ModuleRef {
  return { id: node.id, name: node.name, manifest: node.manifest, ecosystem: node.ecosystem };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

interface NormalizedHunk {
  header: string | undefined;
  orderedLines: Array<{ kind: ' ' | '+' | '-'; text: string }>;
}

const HUNK_HEADER_RE = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@(.*)$/;

function normalizeHunks(raw: readonly HunkLineInput[]): NormalizedHunk[] {
  const out: NormalizedHunk[] = [];
  let pendingRaw: NormalizedHunk | undefined;

  const flushRaw = () => {
    if (pendingRaw) {
      out.push(pendingRaw);
      pendingRaw = undefined;
    }
  };

  for (const item of raw) {
    if (typeof item === 'string') {
      const headerMatch = HUNK_HEADER_RE.exec(item);
      if (headerMatch) {
        flushRaw();
        pendingRaw = { header: (headerMatch[1] ?? '').trim() || undefined, orderedLines: [] };
        continue;
      }
      if (item.startsWith('--- ') || item.startsWith('+++ ')) continue;
      if (!pendingRaw) pendingRaw = { header: undefined, orderedLines: [] };
      if (item.startsWith('+')) {
        pendingRaw.orderedLines.push({ kind: '+', text: item.slice(1) });
      } else if (item.startsWith('-')) {
        pendingRaw.orderedLines.push({ kind: '-', text: item.slice(1) });
      } else if (item.startsWith(' ')) {
        pendingRaw.orderedLines.push({ kind: ' ', text: item.slice(1) });
      } else {
        pendingRaw.orderedLines.push({ kind: '+', text: item });
      }
      continue;
    }

    flushRaw();
    let header = item.header;
    if (header !== undefined) {
      const m = HUNK_HEADER_RE.exec(header.trim());
      header = m ? (m[1] ?? '').trim() || undefined : header.trim() || undefined;
    }
    const orderedLines: NormalizedHunk['orderedLines'] = [];
    if (item.lines && item.lines.length > 0) {
      for (const line of item.lines) {
        const hm = HUNK_HEADER_RE.exec(line);
        if (hm) {
          if (!header) header = (hm[1] ?? '').trim() || undefined;
          continue;
        }
        if (line.startsWith('+')) orderedLines.push({ kind: '+', text: line.slice(1) });
        else if (line.startsWith('-')) orderedLines.push({ kind: '-', text: line.slice(1) });
        else if (line.startsWith(' ')) orderedLines.push({ kind: ' ', text: line.slice(1) });
        else orderedLines.push({ kind: ' ', text: line });
      }
    } else {
      for (const r of item.removed ?? []) orderedLines.push({ kind: '-', text: r });
      for (const a of item.added ?? []) orderedLines.push({ kind: '+', text: a });
    }
    out.push({ header, orderedLines });
  }
  flushRaw();
  return out;
}

/**
 * Strips comments completely and blanks out string literal bodies (`""`) across a hunk's lines so
 * comment-only edits become empty while string changes stay non-empty without leaking words inside
 * strings as symbol identifiers.
 */
function stripLineCode(
  line: string,
  language: string,
  state: { inBlockComment: boolean; tripleQuote: "'" | '"' | null },
): string {
  const isPython = language === 'python';
  let out = '';
  let i = 0;
  const n = line.length;

  if (!isPython && !state.inBlockComment && /^\s*\*(?:\s.*)?$/.test(line) && !/[;=()]/.test(line)) {
    return '';
  }

  while (i < n) {
    const c = line[i] as string;
    if (isPython) {
      if (state.tripleQuote) {
        const q = state.tripleQuote;
        if (c === q && line[i + 1] === q && line[i + 2] === q) {
          state.tripleQuote = null;
          i += 3;
          out += '""';
          continue;
        }
        i += 1;
        continue;
      }
      if (c === '#') break;
      if ((c === "'" || c === '"') && line[i + 1] === c && line[i + 2] === c) {
        const q = c;
        i += 3;
        let closed = false;
        while (i < n) {
          if (line[i] === '\\') {
            i += 2;
            continue;
          }
          if (line[i] === q && line[i + 1] === q && line[i + 2] === q) {
            i += 3;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) state.tripleQuote = q;
        out += '""';
        continue;
      }
    } else {
      if (state.inBlockComment) {
        if (c === '*' && line[i + 1] === '/') {
          state.inBlockComment = false;
          i += 2;
          out += ' ';
          continue;
        }
        i += 1;
        continue;
      }
      if (c === '/' && line[i + 1] === '/') break;
      if (c === '/' && line[i + 1] === '*') {
        i += 2;
        let closed = false;
        while (i < n) {
          if (line[i] === '*' && line[i + 1] === '/') {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) state.inBlockComment = true;
        out += ' ';
        continue;
      }
      if (c === '*' && line[i + 1] === '/' && out.trim() === '') {
        out = '';
        i += 2;
        continue;
      }
    }

    if (c === "'" || c === '"' || (!isPython && c === '`')) {
      const quote = c;
      i += 1;
      while (i < n && line[i] !== quote) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (i < n && line[i] === quote) i += 1;
      out += '""';
      continue;
    }

    out += c;
    i += 1;
  }

  return out;
}

const JS_KEYWORDS = new Set([
  'export',
  'import',
  'from',
  'as',
  'default',
  'type',
  'interface',
  'function',
  'class',
  'const',
  'let',
  'var',
  'enum',
  'namespace',
  'module',
  'declare',
  'abstract',
  'async',
  'return',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'new',
  'throw',
  'try',
  'catch',
  'finally',
  'true',
  'false',
  'null',
  'undefined',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'await',
  'yield',
  'public',
  'private',
  'protected',
  'readonly',
  'static',
  'override',
  'implements',
  'extends',
  'pub',
  'fn',
  'struct',
  'trait',
  'impl',
  'mod',
  'use',
  'crate',
  'super',
  'self',
  'mut',
  'def',
  'pass',
  'None',
  'True',
  'False',
  'func',
  'package',
  'open',
  'internal',
  'fileprivate',
  'protocol',
  'actor',
  'typealias',
]);

function extractBraceExportList(inner: string): string[] {
  const names: string[] = [];
  for (const part of inner.split(',')) {
    const trimmed = part
      .trim()
      .replace(/^type\s+/, '')
      .trim();
    if (!trimmed) continue;
    const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(trimmed);
    if (asMatch) {
      if (asMatch[1]) names.push(asMatch[1]);
      if (asMatch[2]) names.push(asMatch[2]);
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(trimmed)) {
      names.push(trimmed);
    }
  }
  return names;
}

/**
 * Extracts declared/signature symbol names from a single stripped code line.
 */
function extractDeclaredSymbolsFromLine(
  codeLine: string,
  language: string,
): { symbols: string[]; hasExportKeyword: boolean; wildcardReExport: boolean } {
  const symbols: string[] = [];
  let hasExportKeyword = false;
  let wildcardReExport = false;
  const trimmed = codeLine.trim();
  if (!trimmed) return { symbols, hasExportKeyword, wildcardReExport };

  if (language === 'python') {
    const pyDecl = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (pyDecl?.[1]) {
      symbols.push(pyDecl[1]);
      if (!pyDecl[1].startsWith('_')) hasExportKeyword = true;
    } else if (/^[A-Za-z_][A-Za-z0-9_]*\s*(?::[^=]+)?=/.test(codeLine)) {
      const assign = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(codeLine);
      if (assign?.[1]) {
        symbols.push(assign[1]);
        if (!assign[1].startsWith('_')) hasExportKeyword = true;
      }
    }
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  if (language === 'go') {
    const goMethod =
      /^func\s*\(\s*(?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(
        trimmed,
      );
    if (goMethod?.[1] && goMethod[2]) {
      symbols.push(goMethod[2]);
      if (/^[A-Z]/.test(goMethod[2])) {
        symbols.push(goMethod[1]);
        hasExportKeyword = true;
      }
      return { symbols, hasExportKeyword, wildcardReExport };
    }
    const goDecl = /^(?:func|type|var|const)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(trimmed);
    if (goDecl?.[1]) {
      symbols.push(goDecl[1]);
      if (/^[A-Z]/.test(goDecl[1])) hasExportKeyword = true;
    }
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  if (language === 'rust') {
    if (/^\bpub\b/.test(trimmed)) hasExportKeyword = true;
    if (/^pub\s+use\s+[^;]*::\*/.test(trimmed)) wildcardReExport = true;
    const rsDecl =
      /^(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?(?:extern(?:\s+""\s*)?\s+)?(?:fn|struct|enum|trait|type|const|static|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
        trimmed,
      );
    if (rsDecl?.[1]) symbols.push(rsDecl[1]);
    const rsPubUse = /^pub\s+use\s+(?:[A-Za-z0-9_:]+::)?([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(trimmed);
    if (rsPubUse?.[1]) symbols.push(rsPubUse[1]);
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  if (language === 'swift') {
    const isPrivate = /\b(?:private|fileprivate)\b/.test(trimmed);
    const swDecl =
      /^(?:@[A-Za-z_][A-Za-z0-9_]*(?:\([^)]*\))?\s+)*(?:(?:public|open|internal|private|fileprivate|final|static|class|mutating|nonisolated|override)\s+)*(?:func|struct|class|enum|protocol|actor|typealias|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
        trimmed,
      );
    if (swDecl?.[1]) {
      symbols.push(swDecl[1]);
      if (!isPrivate) hasExportKeyword = true;
    }
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  // JS / TS and default C-like declarations
  if (/^export\b/.test(trimmed)) {
    hasExportKeyword = true;
    if (/^export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.test(trimmed)) {
      const ns = /^export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(trimmed);
      if (ns?.[1]) symbols.push(ns[1]);
      return { symbols, hasExportKeyword, wildcardReExport };
    }
    if (/^export\s+(?:type\s+)?\*\s+from\b/.test(trimmed)) {
      wildcardReExport = true;
      return { symbols, hasExportKeyword, wildcardReExport };
    }
    if (/^export\s+default\b/.test(trimmed)) {
      symbols.push('default');
      const defNamed =
        /^export\s+default\s+(?:async\s+)?(?:abstract\s+)?(?:function\s*\*?|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
          trimmed,
        );
      if (defNamed?.[1]) symbols.push(defNamed[1]);
      return { symbols, hasExportKeyword, wildcardReExport };
    }
    const braceExport = /^export\s+(?:type\s+)?\{([^}]*)\}/.exec(trimmed);
    if (braceExport?.[1] !== undefined) {
      symbols.push(...extractBraceExportList(braceExport[1]));
      return { symbols, hasExportKeyword, wildcardReExport };
    }
  }

  const jsDecl =
    /^(?:export\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:const\s+enum|function\s*\*?|class|interface|type|enum|namespace|module)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
      trimmed,
    );
  if (jsDecl?.[1]) {
    symbols.push(jsDecl[1]);
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  const jsVar = /^(?:export\s+)?(?:declare\s+)?(?:const|let|var)\s+(.+)$/.exec(trimmed);
  if (jsVar?.[1]) {
    const rest = jsVar[1].trim();
    if (rest.startsWith('{') || rest.startsWith('[')) {
      const closeIdx = rest.indexOf(rest.startsWith('{') ? '}' : ']');
      const inner = closeIdx >= 0 ? rest.slice(1, closeIdx) : rest.slice(1);
      for (const item of inner.split(',')) {
        const cleanItem = item.split('=')[0]?.trim() ?? '';
        const colonParts = cleanItem.split(':').map((p) => p.trim());
        const target = colonParts.length > 1 ? colonParts[1] : colonParts[0];
        if (target && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(target)) symbols.push(target);
      }
    } else {
      const firstId = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(rest);
      if (firstId?.[1]) symbols.push(firstId[1]);
    }
    return { symbols, hasExportKeyword, wildcardReExport };
  }

  const cjsExport = /^(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(trimmed);
  if (cjsExport?.[1]) {
    hasExportKeyword = true;
    symbols.push(cjsExport[1]);
  } else if (/^module\.exports\s*=/.test(trimmed)) {
    hasExportKeyword = true;
    symbols.push('default');
    wildcardReExport = true;
  }

  return { symbols, hasExportKeyword, wildcardReExport };
}

export interface HunkSurfaceClassification {
  hasDiffData: boolean;
  surfaceChanged: SurfaceChanged | undefined;
  touchedSymbols: ReadonlySet<string>;
  wildcardTouched: boolean;
}

/**
 * Classifies whether a file's diff hunks or explicit symbol edits touch its exported surface or
 * remain internal-only. Pure and zero-dependency.
 */
export function classifyHunkSurface(
  file: FileDiffSummaryInput,
  node: Pick<FileNode, 'language' | 'exports'>,
): HunkSurfaceClassification {
  const hasKnownExports = node.exports !== undefined;
  const knownExports = new Set(node.exports ?? []);
  const isAddedOrDeleted = file.changeKinds?.some((k) => k === 'add' || k === 'delete') ?? false;

  if (isAddedOrDeleted) {
    return {
      hasDiffData: true,
      surfaceChanged: 'exports-touched',
      touchedSymbols: new Set(node.exports ?? ['*']),
      wildcardTouched: true,
    };
  }

  if (file.changedSymbols !== undefined) {
    const touchedSymbols = new Set(file.changedSymbols);
    const wildcardTouched = touchedSymbols.has('*');
    let surfaceChanged: SurfaceChanged;
    if (wildcardTouched) {
      surfaceChanged = 'exports-touched';
    } else if (hasKnownExports) {
      surfaceChanged = [...touchedSymbols].some((s) => knownExports.has(s))
        ? 'exports-touched'
        : 'internal-only';
    } else {
      surfaceChanged = touchedSymbols.size > 0 ? 'exports-touched' : 'internal-only';
    }
    return { hasDiffData: true, surfaceChanged, touchedSymbols, wildcardTouched };
  }

  const rawHunks = file.hunkLines ?? file.hunks;
  if (!rawHunks || rawHunks.length === 0) {
    return {
      hasDiffData: false,
      surfaceChanged: hasKnownExports ? 'unknown' : undefined,
      touchedSymbols: new Set(),
      wildcardTouched: false,
    };
  }

  const normalized = normalizeHunks(rawHunks);
  if (normalized.length === 0) {
    return {
      hasDiffData: false,
      surfaceChanged: hasKnownExports ? 'unknown' : undefined,
      touchedSymbols: new Set(),
      wildcardTouched: false,
    };
  }

  const touchedSymbols = new Set<string>();
  let wildcardTouched = false;
  let sawExportKeyword = false;

  for (const hunk of normalized) {
    const commentState = { inBlockComment: false, tripleQuote: null as "'" | '"' | null };
    const strippedLines = hunk.orderedLines.map((entry) => ({
      kind: entry.kind,
      raw: entry.text,
      code: stripLineCode(entry.text, node.language, commentState),
    }));

    const modifiedLines = strippedLines.filter(
      (entry) => (entry.kind === '+' || entry.kind === '-') && entry.code.trim().length > 0,
    );
    // Pure comment or whitespace edit: zero code tokens changed.
    if (modifiedLines.length === 0) continue;

    let foundDeclarationOrContext = false;

    for (const mod of modifiedLines) {
      const decl = extractDeclaredSymbolsFromLine(mod.code, node.language);
      if (decl.hasExportKeyword) sawExportKeyword = true;
      if (decl.wildcardReExport) wildcardTouched = true;
      if (decl.symbols.length > 0) {
        foundDeclarationOrContext = true;
        for (const sym of decl.symbols) touchedSymbols.add(sym);
      }
    }

    if (hunk.header) {
      const headerCode = stripLineCode(hunk.header, node.language, {
        inBlockComment: false,
        tripleQuote: null,
      });
      const headerDecl = extractDeclaredSymbolsFromLine(headerCode, node.language);
      if (headerDecl.hasExportKeyword) sawExportKeyword = true;
      if (headerDecl.symbols.length > 0) {
        foundDeclarationOrContext = true;
        for (const sym of headerDecl.symbols) touchedSymbols.add(sym);
      } else {
        for (const m of headerCode.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
          const id = m[0];
          if (id && !JS_KEYWORDS.has(id)) {
            foundDeclarationOrContext = true;
            touchedSymbols.add(id);
          }
        }
      }
    }

    // Check nearest enclosing declaration in preceding context lines of this hunk.
    const firstModIdx = strippedLines.findIndex(
      (e) => (e.kind === '+' || e.kind === '-') && e.code.trim().length > 0,
    );
    if (firstModIdx > 0) {
      for (let i = firstModIdx - 1; i >= 0; i -= 1) {
        const ctx = strippedLines[i];
        if (ctx?.kind !== ' ') continue;
        // A top-level closing brace means an earlier sibling block ended above this change.
        if (/^}\s*;?\s*$/.test(ctx.code)) break;
        const ctxDecl = extractDeclaredSymbolsFromLine(ctx.code, node.language);
        if (ctxDecl.symbols.length > 0) {
          if (ctxDecl.hasExportKeyword) sawExportKeyword = true;
          foundDeclarationOrContext = true;
          for (const sym of ctxDecl.symbols) touchedSymbols.add(sym);
          break;
        }
      }
    }

    // Fallback when neither modified declarations nor hunk header/context named an enclosing scope.
    if (!foundDeclarationOrContext) {
      for (const mod of modifiedLines) {
        for (const m of mod.code.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
          const id = m[0];
          if (id && !JS_KEYWORDS.has(id)) touchedSymbols.add(id);
        }
      }
    }
  }

  let surfaceChanged: SurfaceChanged;
  if (wildcardTouched) {
    surfaceChanged = 'exports-touched';
  } else if (hasKnownExports) {
    const hitsExport = [...touchedSymbols].some((s) => knownExports.has(s));
    surfaceChanged = hitsExport ? 'exports-touched' : 'internal-only';
  } else if (sawExportKeyword) {
    surfaceChanged = 'exports-touched';
  } else if (touchedSymbols.size === 0) {
    surfaceChanged = 'internal-only';
  } else {
    surfaceChanged = 'unknown';
  }

  return { hasDiffData: true, surfaceChanged, touchedSymbols, wildcardTouched };
}

function classifyNeighbourImpact(
  edgeSymbols: readonly string[] | undefined,
  surface: HunkSurfaceClassification,
): ImpactKind | undefined {
  if (!surface.hasDiffData && edgeSymbols === undefined) return undefined;
  const syms = edgeSymbols ?? [];
  const named = syms.filter((s) => s !== '*');
  const hasWildcardOrUnknown = syms.length === 0 || syms.includes('*');

  if (surface.hasDiffData) {
    if (
      named.length > 0 &&
      (surface.wildcardTouched || named.some((s) => surface.touchedSymbols.has(s)))
    ) {
      return 'symbol-impacted';
    }
    if (hasWildcardOrUnknown) return 'namespace-imported';
    return 'file-coupled';
  }

  // No diff hunks on the edited file, so only namespace/wildcard edges can be labelled upfront.
  return hasWildcardOrUnknown ? 'namespace-imported' : undefined;
}

function cleanImportedSymbols(symbols: readonly string[] | undefined): string[] | undefined {
  if (!symbols || symbols.length === 0) return undefined;
  const cleaned = symbols
    .filter((s) => s.length >= 1 && s.length <= 120 && !hasUnprintable(s))
    .slice(0, 128);
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Links one session's changed files to the maps of their repositories. Pure: every fact it needs
 * (where each file was found, the session's anchors, each repository's settled map) is an input,
 * and the same inputs give the same document.
 *
 * A file links only by path equality with a node the map's commit tracks. Ring 1 is its module
 * membership and the edges that touch it; ring 2 is each containing module and the modules that
 * depend on it. Every element keeps the map's provenance and rule.
 */
export function linkExecution(input: {
  sessionId: string;
  generatedAt: string;
  anchors: SessionAnchors;
  /** Newest change first. */
  files: readonly ChangedFile[];
  /** Optional per-file diff metadata keyed by path or repository-relative path. */
  fileChanges?: ReadonlyMap<string, FileDiffSummaryInput>;
  /** Changed files the caller did not pass, counted as omitted: for example ones redaction alters. */
  withheld?: number;
  /** Map nodes and edges the caller left out, for example ones redaction alters. */
  mapElementsWithheld?: number;
  repositories: ReadonlyMap<string, RepositoryResolution>;
}): ExecutionLinks {
  const indexes = new Map<string, MapIndex>();
  for (const [root, resolution] of input.repositories)
    if (resolution.status === 'mapped') indexes.set(root, indexOf(resolution.map));

  const carried = input.files.filter(representable);
  const kept = carried.slice(0, EXECUTION_LINKS_LIMITS.files);

  // Which repository paths the session changed, so a neighbour can say it was changed too.
  const changedPaths = new Map<string, Set<string>>();
  const worktrees = new Map<string, string[]>();
  for (const file of kept) {
    if (!file.location) continue;
    const repository = repositoryOf(file.location);
    const paths = changedPaths.get(repository) ?? new Set<string>();
    paths.add(file.location.path);
    changedPaths.set(repository, paths);
    const trees = worktrees.get(repository) ?? [];
    if (!trees.includes(file.location.root)) trees.push(file.location.root);
    worktrees.set(repository, trees);
  }

  const moduleFiles = new Map<
    string,
    { repository: string; module: ModuleNode; files: Set<string> }
  >();

  const files: FileLink[] = kept.map((file) => {
    const base = {
      path: file.path,
      repository: null,
      worktree: null,
      relativePath: null,
      node: null,
      role: null,
      modules: [],
      neighbours: [],
      neighboursTotal: 0,
      neighboursTruncated: false,
    } satisfies Omit<FileLink, 'status'>;
    if (file.location === undefined) return { ...base, status: 'repository-unknown' };
    if (file.location === null) return { ...base, status: 'outside-repository' };
    const repository = repositoryOf(file.location);
    const located = {
      ...base,
      repository,
      worktree: file.location.root,
      relativePath: file.location.path,
    };
    const index = indexes.get(repository);
    if (!index) return { ...located, status: 'repository-not-mapped' };
    const node = index.file(file.location.path);
    if (!node) return { ...located, status: 'not-in-map' };

    const modules: FileLink['modules'] = [];
    for (const edge of index.incoming.get(node.id) ?? []) {
      if (edge.kind !== 'contains' && edge.kind !== 'compiles') continue;
      const owner = index.module(edge.from);
      if (!owner) continue;
      modules.push({
        module: moduleRef(owner),
        kind: edge.kind,
        provenance: edge.provenance,
        rule: edge.rule,
      });
      const key = `${repository}\0${owner.id}`;
      const entry = moduleFiles.get(key) ?? { repository, module: owner, files: new Set() };
      entry.files.add(node.path);
      moduleFiles.set(key, entry);
    }
    modules.sort((a, b) => byText(a.module.id, b.module.id));

    const extraDiff =
      input.fileChanges?.get(file.path) ?? input.fileChanges?.get(file.location.path);
    const mergedDiff: FileDiffSummaryInput = extraDiff
      ? {
          ...((file.changeKinds ?? extraDiff.changeKinds)
            ? { changeKinds: file.changeKinds ?? extraDiff.changeKinds }
            : {}),
          ...((file.changedSymbols ?? extraDiff.changedSymbols)
            ? { changedSymbols: file.changedSymbols ?? extraDiff.changedSymbols }
            : {}),
          ...((file.hunkLines ?? extraDiff.hunkLines)
            ? { hunkLines: file.hunkLines ?? extraDiff.hunkLines }
            : {}),
          ...((file.hunks ?? extraDiff.hunks) ? { hunks: file.hunks ?? extraDiff.hunks } : {}),
        }
      : file;
    const surface = classifyHunkSurface(mergedDiff, node);

    const changed = changedPaths.get(repository) ?? new Set<string>();
    const neighbours: Neighbour[] = [];
    const add = (edge: MapEdge, direction: Neighbour['direction'], otherId: string) => {
      const other = index.nodes.get(otherId);
      if (!other) return;
      const importedSymbols = cleanImportedSymbols(edge.symbols);
      const impactKind =
        direction === 'imported-by' && other.kind === 'file'
          ? classifyNeighbourImpact(importedSymbols, surface)
          : undefined;
      const neighbourOverlay =
        edge.overlay === 'working-tree' ||
        (other.kind === 'file' && other.overlay === 'working-tree')
          ? ('working-tree' as const)
          : undefined;
      neighbours.push({
        direction,
        edge: edge.id,
        kind: edge.kind,
        provenance: edge.provenance,
        rule: edge.rule,
        node: other.id,
        nodeKind: other.kind,
        path: other.kind === 'file' ? other.path : null,
        name: other.kind === 'file' ? null : other.name,
        role: other.kind === 'file' ? other.role : null,
        changed: other.kind === 'file' && changed.has(other.path),
        evidence: edge.evidence.slice(0, EXECUTION_LINKS_LIMITS.evidencePerNeighbour),
        ...(impactKind !== undefined ? { impactKind } : {}),
        ...(importedSymbols !== undefined ? { importedSymbols } : {}),
        ...(neighbourOverlay !== undefined ? { overlay: neighbourOverlay } : {}),
      });
    };
    for (const edge of index.outgoing.get(node.id) ?? [])
      if (FILE_EDGES.has(edge.kind)) add(edge, 'imports', edge.to);
    for (const edge of index.incoming.get(node.id) ?? [])
      if (FILE_EDGES.has(edge.kind)) add(edge, 'imported-by', edge.from);
    neighbours.sort(compareNeighbours);

    return {
      ...located,
      status: 'linked',
      node: node.id,
      role: node.role,
      ...(surface.surfaceChanged !== undefined ? { surfaceChanged: surface.surfaceChanged } : {}),
      ...(node.overlay !== undefined ? { overlay: node.overlay } : {}),
      modules: modules.slice(0, EXECUTION_LINKS_LIMITS.modulesPerFile),
      neighbours: neighbours.slice(0, EXECUTION_LINKS_LIMITS.neighboursPerFile),
      neighboursTotal: neighbours.length,
      neighboursTruncated: neighbours.length > EXECUTION_LINKS_LIMITS.neighboursPerFile,
    };
  });

  const allModules: ModuleLink[] = [...moduleFiles.values()].map(
    ({ repository, module, files: paths }) => {
      const index = indexes.get(repository) as MapIndex;
      const dependents: ModuleLink['dependents'] = [];
      for (const edge of index.incoming.get(module.id) ?? []) {
        if (edge.kind !== 'depends-on') continue;
        const dependent = index.module(edge.from);
        if (!dependent) continue;
        dependents.push({
          module: moduleRef(dependent),
          edge: edge.id,
          provenance: edge.provenance,
          rule: edge.rule,
        });
      }
      dependents.sort((a, b) => byText(a.module.id, b.module.id));
      const changedFiles = [...paths].sort(byText);
      return {
        repository,
        module: moduleRef(module),
        changedFiles: changedFiles.slice(0, EXECUTION_LINKS_LIMITS.changedPerModule),
        dependents: dependents.slice(0, EXECUTION_LINKS_LIMITS.dependentsPerModule),
        dependentsTotal: dependents.length,
        dependentsTruncated: dependents.length > EXECUTION_LINKS_LIMITS.dependentsPerModule,
      };
    },
  );
  allModules.sort(
    (a, b) => b.changedFiles.length - a.changedFiles.length || byText(a.module.id, b.module.id),
  );

  const repositories: RepositoryLink[] = [];
  for (const [root, resolution] of input.repositories) {
    if (repositories.length >= EXECUTION_LINKS_LIMITS.repositories) break;
    repositories.push({
      root,
      worktrees: (worktrees.get(root) ?? []).slice(
        0,
        EXECUTION_LINKS_LIMITS.worktreesPerRepository,
      ),
      status: resolution.status,
      commit:
        (resolution.status === 'mapped' || resolution.status === 'map-unavailable') &&
        resolution.commit !== null &&
        resolution.chosen !== null
          ? { id: resolution.commit, chosen: resolution.chosen, provenance: 'observed' }
          : null,
      unavailable: resolution.status === 'map-unavailable' ? resolution.unavailable : null,
      commitTime: resolution.status === 'mapped' ? resolution.map.repository.commitTime : null,
      mapComplete: resolution.status === 'mapped' ? resolution.map.coverage.complete : null,
    });
  }

  return {
    format: EXECUTION_LINKS_FORMAT,
    version: 0,
    experimental: true,
    generatedAt: input.generatedAt,
    sessionId: input.sessionId,
    anchors: input.anchors,
    repositories,
    files,
    filesTotal: input.files.length + (input.withheld ?? 0),
    filesOmitted: input.files.length - carried.length + (input.withheld ?? 0),
    mapElementsWithheld: input.mapElementsWithheld ?? 0,
    modules: allModules.slice(0, EXECUTION_LINKS_LIMITS.modules),
    modulesTruncated: allModules.length > EXECUTION_LINKS_LIMITS.modules,
  };
}

const NODE_ORDER: Record<Neighbour['nodeKind'], number> = {
  file: 0,
  module: 1,
  'external-package': 2,
  builtin: 3,
};

/** Imports before importers, files before modules and packages, then by path or name. */
function compareNeighbours(a: Neighbour, b: Neighbour): number {
  if (a.direction !== b.direction) return a.direction === 'imports' ? -1 : 1;
  if (a.nodeKind !== b.nodeKind) return NODE_ORDER[a.nodeKind] - NODE_ORDER[b.nodeKind];
  return byText(a.path ?? a.name ?? a.node, b.path ?? b.name ?? b.node) || byText(a.kind, b.kind);
}
