/**
 * Sandboxed, zero-network SCIP (SCIP Code Intelligence Protocol) binary index importer.
 *
 * Parses standard `scip.proto` binary indexes produced by compiler-backed indexers such as
 * `rust-analyzer scip`, `scip-python`, `scip-go`, and `scip-typescript`, and projects them into
 * Salidium's `PreciseFacts` / `Packed` compiler graph so `PreciseIndex`, `impact.ts`, and
 * `dead-code.ts` gain compiler-proved polyglot call, reference, and trait/interface
 * implementation edges with zero external daemon dependencies and zero eager `typescript` loads.
 *
 * Security & soundness invariants:
 * - Zero network calls, zero subprocesses, zero runtime `typescript` imports.
 * - Strict protobuf wire validation with hard caps on bytes, nesting depth, document count,
 *   occurrence count, symbol count, relationship count, string bytes, and unknown-field skips.
 * - Rejects deprecated protobuf group wire types (3, 4), invalid wire types (6, 7), truncated
 *   messages, varint overflow (> 10 bytes), malformed UTF-8, and invalid/negative ranges.
 * - Strict relative-path confinement on every `Document.relative_path`: refuses absolute paths,
 *   `..` traversal, backslashes, NUL bytes, Windows drive prefixes, and symlinks (`O_NOFOLLOW`).
 * - Soundness honesty: partial file coverage (`coveredFiles < repoSourceFiles`), unresolved
 *   occurrences, value-escaped callable references, or external trait/interface implementations
 *   explicitly mark `buildComplete = false` or open sites so `complete: false` is preserved.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  isDataFile,
  overlaySensitiveEntry,
  redactFile,
  safeRelPath,
} from '@salidium/views';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { READ_NO_LINK } from '../util/private-fs.ts';
import type {
  PreciseCall,
  PreciseDecl,
  PreciseDeclKind,
  PreciseFacts,
  PreciseHow,
  PreciseNameUse,
  PreciseValueRef,
} from './extract-types.ts';
import { HOWS, KINDS, type Packed, packFacts, USES } from './pack.ts';

const SCIP_PRECISE_SCHEMA = 3;

export const SCIP_IN_REPO_REL_PATH = '.salidium/index.scip';
export const SCIP_CACHE_FILE = 'index.scip';
export const SCIP_META_FILE = 'index.scip.meta.json';
/**
 * Beside the meta file and not in it: 0.10.0 leaves a meta file aside that is longer than 32 KB, and
 * with it the prefix of the paths.
 */
export const SCIP_FILES_FILE = 'index.scip.files.json';
const MAX_FILES_RECORD_BYTES = 64 * 1024 * 1024;
/** No snapshot holds a larger file. */
const MAX_HASHED_FILE_BYTES = 1_000_000;
export const SCIP_ANALYZER_PREFIX = 'scip-protobuf@1';

export const SCIP_SYMBOL_ROLE = {
  Definition: 0x1,
  Import: 0x2,
  WriteAccess: 0x4,
  ReadAccess: 0x8,
  Generated: 0x10,
  Test: 0x20,
  ForwardDefinition: 0x40,
} as const;

export const SCIP_SYMBOL_KIND = {
  UnspecifiedKind: 0,
  Class: 7,
  Constant: 8,
  Constructor: 9,
  Enum: 11,
  EnumMember: 12,
  Field: 15,
  Function: 17,
  Getter: 18,
  Interface: 21,
  Macro: 25,
  Method: 26,
  Module: 29,
  Namespace: 30,
  Object: 31,
  Parameter: 37,
  Property: 41,
  Protocol: 42,
  Setter: 46,
  Struct: 49,
  Trait: 53,
  Type: 54,
  TypeAlias: 55,
  TypeClass: 56,
  TypeParameter: 58,
  Union: 60,
  Variable: 61,
  AbstractMethod: 66,
  TraitMethod: 70,
  StaticDataMember: 77,
  StaticField: 78,
  SingletonMethod: 79,
  StaticMethod: 80,
  StaticVariable: 82,
} as const;

export const DEFAULT_SCIP_LIMITS = {
  maxBytes: 64 * 1024 * 1024,
  maxDepth: 16,
  maxDocuments: 50_000,
  maxOccurrences: 500_000,
  maxSymbols: 200_000,
  maxRelationships: 200_000,
  maxStringBytes: 65_536,
  maxFieldSkips: 2_000_000,
} as const;

export interface ScipDecodeLimits {
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxDocuments?: number;
  readonly maxOccurrences?: number;
  readonly maxSymbols?: number;
  readonly maxRelationships?: number;
  readonly maxStringBytes?: number;
  readonly maxFieldSkips?: number;
}

export interface ScipToolInfo {
  name: string;
  version: string;
  arguments: string[];
}

export interface ScipMetadata {
  version: number;
  toolInfo: ScipToolInfo;
  projectRoot: string;
  textDocumentEncoding: number;
}

export interface ScipRelationship {
  symbol: string;
  isReference: boolean;
  isImplementation: boolean;
  isTypeDefinition: boolean;
  isDefinition: boolean;
}

export interface ScipSymbolInformation {
  symbol: string;
  kind: number;
  displayName: string;
  enclosingSymbol: string;
  relationships: ScipRelationship[];
}

export interface ScipOccurrence {
  /** 0-based `[startLine, startCol, endCol]` or `[startLine, startCol, endLine, endCol]`. */
  range: number[];
  symbol: string;
  symbolRoles: number;
  syntaxKind: number;
  enclosingRange?: number[];
}

export interface ScipDocument {
  relativePath: string;
  language: string;
  positionEncoding: number;
  occurrences: ScipOccurrence[];
  symbols: ScipSymbolInformation[];
}

export interface ScipIndex {
  metadata: ScipMetadata;
  documents: ScipDocument[];
  externalSymbols: ScipSymbolInformation[];
}

export type ScipDecodeResult =
  | {
      readonly ok: true;
      readonly index: ScipIndex;
      readonly bytes: number;
      readonly decodeMs: number;
    }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface ScipInspection {
  readonly ok: true;
  readonly bytes: number;
  readonly sha256Hex: string;
  readonly toolName: string;
  readonly toolVersion: string;
  readonly documentCount: number;
  readonly occurrenceCount: number;
  readonly symbolCount: number;
  readonly relationshipCount: number;
  readonly languages: readonly string[];
  readonly samplePaths: readonly string[];
  readonly decodeMs: number;
}

export type ScipInspectResult =
  | ScipInspection
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface ScipToFactsOptions {
  /** Optional relative subdirectory prefix (e.g. `app/src-tauri`) applied to SCIP document paths. */
  readonly pathPrefix?: string;
  /** Optional custom source file extensions to count toward coverage completeness. */
  readonly sourceExtensions?: ReadonlySet<string>;
  /**
   * What each file held when the index was made, by path. A document whose file holds something else
   * by now, or that is not listed, is left out and counts as not covered.
   */
  readonly madeFrom?: ReadonlyMap<string, string>;
}

export interface ScipConversionSummary {
  readonly toolName: string;
  readonly toolVersion: string;
  readonly languages: readonly string[];
  readonly totalDocuments: number;
  readonly matchedDocuments: number;
  readonly unmatchedDocuments: number;
  readonly repoSourceFiles: number;
  readonly uncoveredSourceFiles: number;
  /** Files of the index that hold something else now, or of which nobody knows what they held. */
  readonly oldFiles: readonly string[];
  /** Files in a language of the index that it has nothing about. */
  readonly missingFiles: readonly string[];
  readonly declCount: number;
  readonly resolvedCalls: number;
  readonly externalCalls: number;
  readonly unresolvedCalls: number;
  readonly valueRefCount: number;
  readonly implementationLinks: number;
  readonly externalBases: number;
  readonly buildComplete: boolean;
  readonly convertMs: number;
}

export interface ScipConversionResult {
  readonly facts: PreciseFacts;
  readonly packed: Packed;
  readonly summary: ScipConversionSummary;
}

export interface ScipImportOptions {
  readonly scipPath: string;
  readonly repoRoot: string;
  readonly snapshotsRoot: string;
  readonly repoId: string;
  /** Also write verified copy to `<repoRoot>/.salidium/index.scip` (default false). */
  readonly inRepo?: boolean;
  /** Optional subdirectory prefix inside the repo (e.g. `app/src-tauri`). */
  readonly pathPrefix?: string;
  readonly limits?: ScipDecodeLimits;
  /**
   * When the indexer was started. A file written after that may not be what the indexer read, so it
   * is not taken as covered. Without it, the time the index file was written is used.
   */
  readonly startedAt?: number;
}

export type ScipImportOutcome =
  | {
      readonly ok: true;
      readonly sha256Hex: string;
      readonly bytes: number;
      readonly toolName: string;
      readonly toolVersion: string;
      readonly documentCount: number;
      readonly occurrenceCount: number;
      readonly symbolCount: number;
      readonly languages: readonly string[];
      readonly storedInCache: boolean;
      readonly storedInRepo: boolean;
      readonly pathPrefix: string | null;
      /** Files that the index speaks of and that are not there, and the first of them. */
      readonly notInRepo: { readonly count: number; readonly first: readonly string[] };
    }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

export interface DiscoveredRepoScip {
  readonly filePath: string;
  readonly source: 'in-repo' | 'cached';
  readonly pathPrefix?: string;
}

const REPO_ID_RE = /^[0-9a-f]{16}$/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

export const DEFAULT_SOURCE_EXTENSIONS = new Set<string>([
  '.rs',
  '.py',
  '.go',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.java',
  '.kt',
  '.cs',
  '.cpp',
  '.cc',
  '.c',
  '.h',
  '.hpp',
  '.rb',
  '.swift',
]);

class ScipValidationError extends Error {
  readonly reason: string;
  constructor(reason: string, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

/** Validates and normalizes a SCIP document relative path under strict path confinement. */
export function normalizeScipRelativePath(raw: string, pathPrefix?: string): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  if (raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/') || WINDOWS_DRIVE_RE.test(raw)) return null;
  const trimmed = raw.startsWith('./') ? raw.slice(2) : raw;
  if (trimmed.length === 0 || trimmed.startsWith('/')) return null;
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') return null;
  }
  const safeBase = safeRelPath(trimmed);
  if (!safeBase || safeBase !== trimmed) return null;
  if (!pathPrefix) return safeBase;
  const cleanPrefix = pathPrefix.replace(/^\.\//, '').replace(/\/+$/, '');
  const safePrefix = safeRelPath(cleanPrefix);
  if (!safePrefix || safePrefix !== cleanPrefix) return null;
  const joined = `${safePrefix}/${safeBase}`;
  return safeRelPath(joined) === joined ? joined : null;
}

/** Canonical per-repo cached SCIP index path (`<snapshotsRoot>/<repoId>/index.scip`). */
export function repoScipPath(snapshotsRoot: string, repoId: string): string {
  if (!REPO_ID_RE.test(repoId)) {
    throw new Error('Invalid repoId: expected 16 lowercase hex characters.');
  }
  const root = resolve(snapshotsRoot);
  const target = resolve(root, repoId, SCIP_CACHE_FILE);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('SCIP cache destination escaped snapshots root.');
  }
  return target;
}

function repoScipMetaPath(
  snapshotsRoot: string,
  repoId: string,
  file: string = SCIP_META_FILE,
): string {
  const root = resolve(snapshotsRoot);
  const target = resolve(root, repoId, file);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('SCIP metadata destination escaped snapshots root.');
  }
  return target;
}

function resolveLimits(raw?: ScipDecodeLimits) {
  const clamp = (val: number | undefined, def: number, hardMax: number): number => {
    if (val === undefined || !Number.isFinite(val)) return def;
    return Math.max(1, Math.min(hardMax, Math.floor(val)));
  };
  return {
    maxBytes: clamp(raw?.maxBytes, DEFAULT_SCIP_LIMITS.maxBytes, 128 * 1024 * 1024),
    maxDepth: clamp(raw?.maxDepth, DEFAULT_SCIP_LIMITS.maxDepth, 32),
    maxDocuments: clamp(raw?.maxDocuments, DEFAULT_SCIP_LIMITS.maxDocuments, 200_000),
    maxOccurrences: clamp(raw?.maxOccurrences, DEFAULT_SCIP_LIMITS.maxOccurrences, 2_000_000),
    maxSymbols: clamp(raw?.maxSymbols, DEFAULT_SCIP_LIMITS.maxSymbols, 1_000_000),
    maxRelationships: clamp(raw?.maxRelationships, DEFAULT_SCIP_LIMITS.maxRelationships, 1_000_000),
    maxStringBytes: clamp(raw?.maxStringBytes, DEFAULT_SCIP_LIMITS.maxStringBytes, 262_144),
    maxFieldSkips: clamp(raw?.maxFieldSkips, DEFAULT_SCIP_LIMITS.maxFieldSkips, 5_000_000),
  };
}

interface ReaderState {
  readonly buf: Uint8Array;
  readonly limits: ReturnType<typeof resolveLimits>;
  occurrences: number;
  symbols: number;
  relationships: number;
  skips: number;
}

/** Reads an unsigned 64-bit protobuf varint (strictly <= 10 bytes) returning `[value, nextPos]`. */
function readVarint(buf: Uint8Array, pos: number, end: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let p = pos;
  for (let i = 0; i < 10; i++) {
    if (p >= end) {
      throw new ScipValidationError('truncated-varint', 'Unexpected EOF while decoding varint.');
    }
    const byte = buf[p++] as number;
    if (i === 9 && byte > 1) {
      throw new ScipValidationError('varint-overflow', 'Varint exceeds 64-bit limit.');
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, p];
    shift += 7n;
  }
  throw new ScipValidationError('varint-overflow', 'Varint exceeded 10 bytes.');
}

function readInt32Varint(buf: Uint8Array, pos: number, end: number): [number, number] {
  const [raw, next] = readVarint(buf, pos, end);
  // Protobuf int32 negative values are sign-extended to 64-bit two's complement.
  const signed = Number(BigInt.asIntN(32, raw));
  return [signed, next];
}

function readUint32Length(buf: Uint8Array, pos: number, end: number): [number, number] {
  const [raw, next] = readVarint(buf, pos, end);
  if (raw < 0n || raw > BigInt(end - next)) {
    throw new ScipValidationError(
      'truncated-length-delimited',
      'Length-delimited field extends past message boundary.',
    );
  }
  return [Number(raw), next];
}

function readTag(buf: Uint8Array, pos: number, end: number): [number, number, number] {
  const [raw, next] = readVarint(buf, pos, end);
  if (raw <= 0n || raw > 0xffffffffn) {
    throw new ScipValidationError('invalid-tag', 'Protobuf tag out of valid range.');
  }
  const tag = Number(raw);
  const wireType = tag & 0x7;
  const fieldNumber = tag >>> 3;
  if (fieldNumber <= 0) {
    throw new ScipValidationError('invalid-tag', 'Protobuf field number must be positive.');
  }
  if (wireType === 3 || wireType === 4 || wireType === 6 || wireType === 7) {
    throw new ScipValidationError(
      'unsupported-wire-type',
      `Unsupported or deprecated protobuf wire type ${wireType}.`,
    );
  }
  return [fieldNumber, wireType, next];
}

function readString(
  state: ReaderState,
  pos: number,
  end: number,
  maxBytes = state.limits.maxStringBytes,
): [string, number] {
  const [len, start] = readUint32Length(state.buf, pos, end);
  if (len > maxBytes) {
    throw new ScipValidationError(
      'string-too-large',
      `String length ${len} exceeds cap of ${maxBytes} bytes.`,
    );
  }
  try {
    const text = utf8Decoder.decode(state.buf.subarray(start, start + len));
    return [text, start + len];
  } catch {
    throw new ScipValidationError('invalid-utf8', 'Malformed UTF-8 bytes in SCIP string field.');
  }
}

function skipField(
  state: ReaderState,
  wireType: number,
  pos: number,
  end: number,
  depth: number,
): number {
  if (++state.skips > state.limits.maxFieldSkips) {
    throw new ScipValidationError('too-many-fields', 'Exceeded maximum skipped protobuf fields.');
  }
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'Exceeded maximum protobuf nesting depth.');
  }
  switch (wireType) {
    case 0: {
      const [, next] = readVarint(state.buf, pos, end);
      return next;
    }
    case 1: {
      if (pos + 8 > end) {
        throw new ScipValidationError('truncated-fixed64', 'Truncated 64-bit fixed field.');
      }
      return pos + 8;
    }
    case 2: {
      const [len, start] = readUint32Length(state.buf, pos, end);
      return start + len;
    }
    case 5: {
      if (pos + 4 > end) {
        throw new ScipValidationError('truncated-fixed32', 'Truncated 32-bit fixed field.');
      }
      return pos + 4;
    }
    default:
      throw new ScipValidationError('unsupported-wire-type', `Unsupported wire type ${wireType}.`);
  }
}

function parseToolInfo(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipToolInfo {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'ToolInfo exceeded max nesting depth.');
  }
  const out: ScipToolInfo = { name: '', version: '', arguments: [] };
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1 && wire === 2) {
      [out.name, pos] = readString(state, pos, end, 1024);
    } else if (field === 2 && wire === 2) {
      [out.version, pos] = readString(state, pos, end, 1024);
    } else if (field === 3 && wire === 2) {
      const [arg, p2] = readString(state, pos, end, 4096);
      if (out.arguments.length < 64) out.arguments.push(arg);
      pos = p2;
    } else {
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  return out;
}

function parseMetadata(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipMetadata {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'Metadata exceeded max nesting depth.');
  }
  const out: ScipMetadata = {
    version: 0,
    toolInfo: { name: '', version: '', arguments: [] },
    projectRoot: '',
    textDocumentEncoding: 0,
  };
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1 && wire === 0) {
      [out.version, pos] = readInt32Varint(state.buf, pos, end);
    } else if (field === 2 && wire === 2) {
      const [len, subStart] = readUint32Length(state.buf, pos, end);
      out.toolInfo = parseToolInfo(state, subStart, subStart + len, depth + 1);
      pos = subStart + len;
    } else if (field === 3 && wire === 2) {
      [out.projectRoot, pos] = readString(state, pos, end, 4096);
    } else if (field === 4 && wire === 0) {
      [out.textDocumentEncoding, pos] = readInt32Varint(state.buf, pos, end);
    } else {
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  return out;
}

function parseRelationship(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipRelationship {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'Relationship exceeded max nesting depth.');
  }
  if (++state.relationships > state.limits.maxRelationships) {
    throw new ScipValidationError(
      'too-many-relationships',
      `Exceeded max relationships cap (${state.limits.maxRelationships}).`,
    );
  }
  const out: ScipRelationship = {
    symbol: '',
    isReference: false,
    isImplementation: false,
    isTypeDefinition: false,
    isDefinition: false,
  };
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1 && wire === 2) {
      [out.symbol, pos] = readString(state, pos, end);
    } else if (field === 2 && wire === 0) {
      const [v, p2] = readVarint(state.buf, pos, end);
      out.isReference = v !== 0n;
      pos = p2;
    } else if (field === 3 && wire === 0) {
      const [v, p2] = readVarint(state.buf, pos, end);
      out.isImplementation = v !== 0n;
      pos = p2;
    } else if (field === 4 && wire === 0) {
      const [v, p2] = readVarint(state.buf, pos, end);
      out.isTypeDefinition = v !== 0n;
      pos = p2;
    } else if (field === 5 && wire === 0) {
      const [v, p2] = readVarint(state.buf, pos, end);
      out.isDefinition = v !== 0n;
      pos = p2;
    } else {
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  return out;
}

function parseSymbolInformation(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipSymbolInformation {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError(
      'max-depth-exceeded',
      'SymbolInformation exceeded max nesting depth.',
    );
  }
  if (++state.symbols > state.limits.maxSymbols) {
    throw new ScipValidationError(
      'too-many-symbols',
      `Exceeded max symbols cap (${state.limits.maxSymbols}).`,
    );
  }
  const out: ScipSymbolInformation = {
    symbol: '',
    kind: 0,
    displayName: '',
    enclosingSymbol: '',
    relationships: [],
  };
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1 && wire === 2) {
      [out.symbol, pos] = readString(state, pos, end);
    } else if (field === 4 && wire === 2) {
      const [len, subStart] = readUint32Length(state.buf, pos, end);
      out.relationships.push(parseRelationship(state, subStart, subStart + len, depth + 1));
      pos = subStart + len;
    } else if (field === 5 && wire === 0) {
      [out.kind, pos] = readInt32Varint(state.buf, pos, end);
    } else if (field === 6 && wire === 2) {
      [out.displayName, pos] = readString(state, pos, end, 4096);
    } else if (field === 8 && wire === 2) {
      [out.enclosingSymbol, pos] = readString(state, pos, end);
    } else {
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  return out;
}

function readInt32ListInto(
  buf: Uint8Array,
  pos: number,
  end: number,
  wire: number,
  target: number[],
): number {
  if (wire === 0) {
    const [v, next] = readInt32Varint(buf, pos, end);
    if (target.length < 8) target.push(v);
    else throw new ScipValidationError('invalid-range', 'SCIP range exceeded 4 coordinates.');
    return next;
  }
  if (wire === 2) {
    const [len, start] = readUint32Length(buf, pos, end);
    let p = start;
    const subEnd = start + len;
    while (p < subEnd) {
      const [v, next] = readInt32Varint(buf, p, subEnd);
      if (target.length < 8) target.push(v);
      else
        throw new ScipValidationError('invalid-range', 'Packed SCIP range exceeded 4 coordinates.');
      p = next;
    }
    return subEnd;
  }
  throw new ScipValidationError('invalid-range', `Unexpected wire type ${wire} for SCIP range.`);
}

function validateScipRange(range: readonly number[], fieldName: string): void {
  if (range.length === 0) return;
  if (range.length !== 3 && range.length !== 4) {
    throw new ScipValidationError(
      'invalid-range',
      `SCIP ${fieldName} must have 3 or 4 coordinates, got ${range.length}.`,
    );
  }
  for (const n of range) {
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000) {
      throw new ScipValidationError(
        'invalid-range',
        `SCIP ${fieldName} contains out-of-bounds coordinate ${n}.`,
      );
    }
  }
  if (range.length === 4 && (range[2] as number) < (range[0] as number)) {
    throw new ScipValidationError('invalid-range', `SCIP ${fieldName} has endLine < startLine.`);
  }
}

function parseOccurrence(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipOccurrence {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'Occurrence exceeded max nesting depth.');
  }
  if (++state.occurrences > state.limits.maxOccurrences) {
    throw new ScipValidationError(
      'too-many-occurrences',
      `Exceeded max occurrences cap (${state.limits.maxOccurrences}).`,
    );
  }
  const range: number[] = [];
  const enclosingRange: number[] = [];
  let symbol = '';
  let symbolRoles = 0;
  let syntaxKind = 0;
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1) {
      pos = readInt32ListInto(state.buf, pos, end, wire, range);
    } else if (field === 2 && wire === 2) {
      [symbol, pos] = readString(state, pos, end);
    } else if (field === 3 && wire === 0) {
      [symbolRoles, pos] = readInt32Varint(state.buf, pos, end);
    } else if (field === 5 && wire === 0) {
      [syntaxKind, pos] = readInt32Varint(state.buf, pos, end);
    } else if (field === 7) {
      pos = readInt32ListInto(state.buf, pos, end, wire, enclosingRange);
    } else {
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  validateScipRange(range, 'range');
  if (enclosingRange.length > 0) validateScipRange(enclosingRange, 'enclosing_range');
  return {
    range,
    symbol,
    symbolRoles,
    syntaxKind,
    ...(enclosingRange.length > 0 ? { enclosingRange } : {}),
  };
}

function parseDocument(
  state: ReaderState,
  start: number,
  end: number,
  depth: number,
): ScipDocument {
  if (depth > state.limits.maxDepth) {
    throw new ScipValidationError('max-depth-exceeded', 'Document exceeded max nesting depth.');
  }
  let rawPath = '';
  let language = '';
  let positionEncoding = 0;
  const occurrences: ScipOccurrence[] = [];
  const symbols: ScipSymbolInformation[] = [];
  let pos = start;
  while (pos < end) {
    const [field, wire, next] = readTag(state.buf, pos, end);
    pos = next;
    if (field === 1 && wire === 2) {
      [rawPath, pos] = readString(state, pos, end, 4096);
    } else if (field === 2 && wire === 2) {
      const [len, subStart] = readUint32Length(state.buf, pos, end);
      occurrences.push(parseOccurrence(state, subStart, subStart + len, depth + 1));
      pos = subStart + len;
    } else if (field === 3 && wire === 2) {
      const [len, subStart] = readUint32Length(state.buf, pos, end);
      symbols.push(parseSymbolInformation(state, subStart, subStart + len, depth + 1));
      pos = subStart + len;
    } else if (field === 4 && wire === 2) {
      [language, pos] = readString(state, pos, end, 256);
    } else if (field === 6 && wire === 0) {
      [positionEncoding, pos] = readInt32Varint(state.buf, pos, end);
    } else {
      // Field 5 (`text`) and any future/unknown fields are skipped without buffering in RAM.
      pos = skipField(state, wire, pos, end, depth + 1);
    }
  }
  const cleanPath = normalizeScipRelativePath(rawPath);
  if (!cleanPath) {
    throw new ScipValidationError(
      'path-escape',
      'SCIP document relative_path failed strict relative path confinement.',
    );
  }
  return {
    relativePath: cleanPath,
    language,
    positionEncoding,
    occurrences,
    symbols,
  };
}

/** Strictly parses a binary SCIP protobuf payload with bounded memory, depth, and path confinement. */
export function decodeScipIndex(bytes: Uint8Array, limits?: ScipDecodeLimits): ScipDecodeResult {
  const started = performance.now();
  const resolved = resolveLimits(limits);
  if (!(bytes instanceof Uint8Array)) {
    return { ok: false, reason: 'invalid-input', detail: 'Expected Uint8Array SCIP payload.' };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: 'empty-file', detail: 'SCIP index payload is empty.' };
  }
  if (bytes.byteLength > resolved.maxBytes) {
    return {
      ok: false,
      reason: 'file-too-large',
      detail: `SCIP payload (${bytes.byteLength} bytes) exceeds cap of ${resolved.maxBytes} bytes.`,
    };
  }

  const state: ReaderState = {
    buf: bytes,
    limits: resolved,
    occurrences: 0,
    symbols: 0,
    relationships: 0,
    skips: 0,
  };

  let metadata: ScipMetadata = {
    version: 0,
    toolInfo: { name: '', version: '', arguments: [] },
    projectRoot: '',
    textDocumentEncoding: 0,
  };
  const documents: ScipDocument[] = [];
  const externalSymbols: ScipSymbolInformation[] = [];

  try {
    let pos = 0;
    const end = bytes.byteLength;
    while (pos < end) {
      const [field, wire, next] = readTag(bytes, pos, end);
      pos = next;
      if (field === 1 && wire === 2) {
        const [len, subStart] = readUint32Length(bytes, pos, end);
        metadata = parseMetadata(state, subStart, subStart + len, 1);
        pos = subStart + len;
      } else if (field === 2 && wire === 2) {
        if (documents.length >= resolved.maxDocuments) {
          throw new ScipValidationError(
            'too-many-documents',
            `Exceeded max documents cap (${resolved.maxDocuments}).`,
          );
        }
        const [len, subStart] = readUint32Length(bytes, pos, end);
        documents.push(parseDocument(state, subStart, subStart + len, 1));
        pos = subStart + len;
      } else if (field === 3 && wire === 2) {
        const [len, subStart] = readUint32Length(bytes, pos, end);
        externalSymbols.push(parseSymbolInformation(state, subStart, subStart + len, 1));
        pos = subStart + len;
      } else {
        pos = skipField(state, wire, pos, end, 1);
      }
    }
  } catch (err) {
    if (err instanceof ScipValidationError) {
      return { ok: false, reason: err.reason, detail: err.message };
    }
    return {
      ok: false,
      reason: 'decode-error',
      detail: err instanceof Error ? err.message : 'Failed to parse SCIP protobuf payload.',
    };
  }

  return {
    ok: true,
    index: { metadata, documents, externalSymbols },
    bytes: bytes.byteLength,
    decodeMs: Math.round((performance.now() - started) * 100) / 100,
  };
}

// ---------------------------------------------------------------------------
// Deterministic SCIP protobuf encoder (used for tests and round-trip checks)
// ---------------------------------------------------------------------------

function pushVarint(out: number[], value: number | bigint): void {
  let v = typeof value === 'bigint' ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(value));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function pushTag(out: number[], fieldNumber: number, wireType: number): void {
  pushVarint(out, (fieldNumber << 3) | wireType);
}

function pushBytesField(out: number[], fieldNumber: number, data: Uint8Array): void {
  pushTag(out, fieldNumber, 2);
  pushVarint(out, data.byteLength);
  for (let i = 0; i < data.byteLength; i++) out.push(data[i] as number);
}

function pushStringField(out: number[], fieldNumber: number, value: string): void {
  if (!value) return;
  pushBytesField(out, fieldNumber, utf8Encoder.encode(value));
}

function pushInt32Field(out: number[], fieldNumber: number, value: number): void {
  if (value === 0) return;
  pushTag(out, fieldNumber, 0);
  pushVarint(out, value);
}

function pushBoolField(out: number[], fieldNumber: number, value: boolean): void {
  if (!value) return;
  pushTag(out, fieldNumber, 0);
  out.push(1);
}

function pushPackedInt32Field(out: number[], fieldNumber: number, values: readonly number[]): void {
  if (values.length === 0) return;
  const inner: number[] = [];
  for (const v of values) pushVarint(inner, v);
  pushBytesField(out, fieldNumber, Uint8Array.from(inner));
}

function encodeRelationship(r: ScipRelationship): Uint8Array {
  const out: number[] = [];
  pushStringField(out, 1, r.symbol);
  pushBoolField(out, 2, r.isReference);
  pushBoolField(out, 3, r.isImplementation);
  pushBoolField(out, 4, r.isTypeDefinition);
  pushBoolField(out, 5, r.isDefinition);
  return Uint8Array.from(out);
}

function encodeSymbolInformation(s: ScipSymbolInformation): Uint8Array {
  const out: number[] = [];
  pushStringField(out, 1, s.symbol);
  for (const rel of s.relationships) pushBytesField(out, 4, encodeRelationship(rel));
  pushInt32Field(out, 5, s.kind);
  pushStringField(out, 6, s.displayName);
  pushStringField(out, 8, s.enclosingSymbol);
  return Uint8Array.from(out);
}

function encodeOccurrence(o: ScipOccurrence): Uint8Array {
  const out: number[] = [];
  pushPackedInt32Field(out, 1, o.range);
  pushStringField(out, 2, o.symbol);
  pushInt32Field(out, 3, o.symbolRoles);
  pushInt32Field(out, 5, o.syntaxKind);
  if (o.enclosingRange && o.enclosingRange.length > 0) {
    pushPackedInt32Field(out, 7, o.enclosingRange);
  }
  return Uint8Array.from(out);
}

function encodeDocument(d: ScipDocument): Uint8Array {
  const out: number[] = [];
  pushStringField(out, 1, d.relativePath);
  for (const occ of d.occurrences) pushBytesField(out, 2, encodeOccurrence(occ));
  for (const sym of d.symbols) pushBytesField(out, 3, encodeSymbolInformation(sym));
  pushStringField(out, 4, d.language);
  pushInt32Field(out, 6, d.positionEncoding);
  return Uint8Array.from(out);
}

function encodeMetadata(m: ScipMetadata): Uint8Array {
  const out: number[] = [];
  pushInt32Field(out, 1, m.version);
  const ti: number[] = [];
  pushStringField(ti, 1, m.toolInfo.name);
  pushStringField(ti, 2, m.toolInfo.version);
  for (const arg of m.toolInfo.arguments) pushStringField(ti, 3, arg);
  if (ti.length > 0) pushBytesField(out, 2, Uint8Array.from(ti));
  pushStringField(out, 3, m.projectRoot);
  pushInt32Field(out, 4, m.textDocumentEncoding);
  return Uint8Array.from(out);
}

/** Encodes a `ScipIndex` into canonical `scip.proto` binary wire format. */
export function encodeScipIndex(index: ScipIndex): Uint8Array {
  const out: number[] = [];
  const metaBytes = encodeMetadata(index.metadata);
  if (metaBytes.byteLength > 0) pushBytesField(out, 1, metaBytes);
  for (const doc of index.documents) pushBytesField(out, 2, encodeDocument(doc));
  for (const ext of index.externalSymbols) pushBytesField(out, 3, encodeSymbolInformation(ext));
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------
// Safe file I/O (O_NOFOLLOW, regular-file & byte cap enforcement)
// ---------------------------------------------------------------------------

export function readScipFileSafe(
  filePath: string,
  limits?: ScipDecodeLimits,
):
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: string; readonly detail: string } {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return { ok: false, reason: 'invalid-path', detail: 'SCIP file path is invalid.' };
  }
  const resolved = resolveLimits(limits);
  let fd = -1;
  try {
    fd = openSync(resolve(filePath), READ_NO_LINK);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, reason: 'not-regular-file', detail: 'SCIP path must be a regular file.' };
    }
    if (st.size === 0) {
      return { ok: false, reason: 'empty-file', detail: 'SCIP file is empty.' };
    }
    if (st.size > resolved.maxBytes) {
      return {
        ok: false,
        reason: 'file-too-large',
        detail: `SCIP file (${st.size} bytes) exceeds cap of ${resolved.maxBytes} bytes.`,
      };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { ok: true, bytes: offset === st.size ? buf : buf.subarray(0, offset) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ELOOP') {
      return {
        ok: false,
        reason: 'symlink-refused',
        detail: 'Refusing to read symlinked SCIP file.',
      };
    }
    if (code === 'ENOENT') {
      return { ok: false, reason: 'not-found', detail: 'SCIP file does not exist.' };
    }
    return {
      ok: false,
      reason: 'read-failed',
      detail: err instanceof Error ? err.message : 'Failed to read SCIP file.',
    };
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function atomicWritePrivateBytes(destPath: string, bytes: Uint8Array, mode = 0o600): string | null {
  const dir = dirname(destPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return 'invalid-dir';
  } catch {
    return 'dir-failed';
  }

  const tmpPath = join(dir, `.scip-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd = -1;
  try {
    fd = openSync(tmpPath, flags, mode);
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    let offset = 0;
    while (offset < buf.byteLength) {
      const n = writeSync(fd, buf, offset, buf.byteLength - offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    try {
      const targetSt = lstatSync(destPath);
      if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
        rmSync(tmpPath, { force: true });
        return 'target-unsafe';
      }
    } catch {
      // Destination does not exist yet.
    }

    renameSync(tmpPath, destPath);
    try {
      chmodSync(destPath, mode);
    } catch {
      // best-effort chmod
    }
    return null;
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    return 'write-failed';
  }
}

/** Read-only inspection of a SCIP index file on disk (zero mutations, strict validation). */
export function inspectScipFile(filePath: string, limits?: ScipDecodeLimits): ScipInspectResult {
  const read = readScipFileSafe(filePath, limits);
  if (!read.ok) return read;
  const decoded = decodeScipIndex(read.bytes, limits);
  if (!decoded.ok) return decoded;
  const { index } = decoded;
  let occurrenceCount = 0;
  let symbolCount = index.externalSymbols.length;
  let relationshipCount = 0;
  const langs = new Set<string>();
  for (const s of index.externalSymbols) relationshipCount += s.relationships.length;
  for (const doc of index.documents) {
    occurrenceCount += doc.occurrences.length;
    symbolCount += doc.symbols.length;
    for (const s of doc.symbols) relationshipCount += s.relationships.length;
    if (doc.language) langs.add(doc.language);
  }
  const sha256Hex = createHash('sha256').update(read.bytes).digest('hex');
  return {
    ok: true,
    bytes: read.bytes.byteLength,
    sha256Hex,
    toolName: index.metadata.toolInfo.name || 'unknown',
    toolVersion: index.metadata.toolInfo.version || 'unknown',
    documentCount: index.documents.length,
    occurrenceCount,
    symbolCount,
    relationshipCount,
    languages: [...langs].sort(),
    samplePaths: index.documents.slice(0, 10).map((d) => d.relativePath),
    decodeMs: decoded.decodeMs,
  };
}

/** Imports a validated SCIP file into the private repo cache (and optionally `.salidium/index.scip`). */
export function importScipFileToRepo(options: ScipImportOptions): ScipImportOutcome {
  const read = readScipFileSafe(options.scipPath, options.limits);
  if (!read.ok) return read;
  const decoded = decodeScipIndex(read.bytes, options.limits);
  if (!decoded.ok) return decoded;

  let cleanPrefix: string | null = null;
  if (options.pathPrefix) {
    const stripped = options.pathPrefix.replace(/^\.\//, '').replace(/\/+$/, '');
    const safe = safeRelPath(stripped);
    if (!safe || safe !== stripped) {
      return {
        ok: false,
        reason: 'invalid-prefix',
        detail: 'SCIP path prefix must be a safe relative path.',
      };
    }
    cleanPrefix = safe;
  }

  const cacheDest = repoScipPath(options.snapshotsRoot, options.repoId);
  const cacheErr = atomicWritePrivateBytes(cacheDest, read.bytes, 0o600);
  if (cacheErr) {
    return {
      ok: false,
      reason: cacheErr,
      detail: `Failed to store SCIP index in cache (${cacheErr}).`,
    };
  }

  const metaPath = repoScipMetaPath(options.snapshotsRoot, options.repoId);
  const sha256Hex = createHash('sha256').update(read.bytes).digest('hex');
  const metaPayload = Buffer.from(
    JSON.stringify({
      schema: 1,
      sha256Hex,
      pathPrefix: cleanPrefix,
      toolName: decoded.index.metadata.toolInfo.name || 'unknown',
      toolVersion: decoded.index.metadata.toolInfo.version || 'unknown',
      importedAt: Date.now(),
    }),
    'utf8',
  );
  atomicWritePrivateBytes(metaPath, metaPayload, 0o600);
  const madeFrom = whatTheIndexRead(options, decoded.index, cleanPrefix ?? undefined);
  atomicWritePrivateBytes(
    repoScipMetaPath(options.snapshotsRoot, options.repoId, SCIP_FILES_FILE),
    Buffer.from(JSON.stringify({ schema: 1, sha256Hex, files: madeFrom }), 'utf8'),
    0o600,
  );

  let storedInRepo = false;
  if (options.inRepo === true) {
    const repoAbs = resolve(options.repoRoot);
    const salidiumDir = resolve(repoAbs, '.salidium');
    try {
      const st = lstatSync(salidiumDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return {
          ok: false,
          reason: 'target-unsafe',
          detail: 'Refusing to write into symlinked or non-directory .salidium path.',
        };
      }
    } catch {
      // `.salidium` does not exist yet; atomicWritePrivateBytes will create it.
    }
    const inRepoDest = resolve(repoAbs, SCIP_IN_REPO_REL_PATH);
    const rel = relative(repoAbs, inRepoDest);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      return { ok: false, reason: 'path-escape', detail: 'In-repo SCIP destination escaped repo.' };
    }
    const repoErr = atomicWritePrivateBytes(inRepoDest, read.bytes, 0o600);
    if (repoErr) {
      return {
        ok: false,
        reason: repoErr,
        detail: `Failed to store in-repo SCIP index (${repoErr}).`,
      };
    }
    storedInRepo = true;
  }

  const langs = new Set<string>();
  let occurrenceCount = 0;
  let symbolCount = decoded.index.externalSymbols.length;
  for (const doc of decoded.index.documents) {
    occurrenceCount += doc.occurrences.length;
    symbolCount += doc.symbols.length;
    if (doc.language) langs.add(doc.language);
  }

  return {
    ok: true,
    sha256Hex,
    bytes: read.bytes.byteLength,
    toolName: decoded.index.metadata.toolInfo.name || 'unknown',
    toolVersion: decoded.index.metadata.toolInfo.version || 'unknown',
    documentCount: decoded.index.documents.length,
    occurrenceCount,
    symbolCount,
    languages: [...langs].sort(),
    storedInCache: true,
    storedInRepo,
    pathPrefix: cleanPrefix,
    notInRepo: notInRepo(options.repoRoot, decoded.index, cleanPrefix ?? undefined),
  };
}

function notInRepo(
  repoRoot: string,
  index: ScipIndex,
  pathPrefix: string | undefined,
): { count: number; first: string[] } {
  const first: string[] = [];
  let count = 0;
  for (const doc of index.documents) {
    const path = normalizeScipRelativePath(doc.relativePath, pathPrefix);
    if (path && existsSync(resolve(repoRoot, path))) continue;
    count++;
    if (path && first.length < 3) first.push(path);
  }
  return { count, first };
}

/** TypeScript and JavaScript count as one language: one indexer reads both. */
function languageOf(path: string): string {
  const ext = extname(path).toLowerCase();
  return /^\.[cm]?[jt]sx?$/.test(ext) ? 'js' : ext;
}

/**
 * One hash for the same text, whether a commit holds it or the folder: a snapshot keeps the line
 * breaks and the byte order mark of a committed file and drops both in an edited one.
 */
function textHash(cleanText: string): string {
  const text = cleanText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * What the files of an index hold at the moment it is stored. A SCIP index names its files by path
 * only, so this is what tells later whether it still speaks of the same text.
 */
function whatTheIndexRead(
  options: ScipImportOptions,
  index: ScipIndex,
  pathPrefix: string | undefined,
): Record<string, string> {
  const root = resolve(options.repoRoot);
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  let indexWritten = 0;
  try {
    indexWritten = lstatSync(options.scipPath).mtimeMs;
  } catch {
    // Read a moment ago, and gone since. Then no file can be older.
  }
  for (const doc of index.documents) {
    const path = normalizeScipRelativePath(doc.relativePath, pathPrefix);
    if (!path || files[path] !== undefined) continue;
    if (excludeReason(path) !== null || overlaySensitiveEntry(path)) continue;
    let fd = -1;
    try {
      fd = openSync(resolve(root, path), READ_NO_LINK);
      const st = fstatSync(fd);
      const changedSince =
        options.startedAt !== undefined
          ? Math.max(st.mtimeMs, st.ctimeMs) >= options.startedAt
          : st.mtimeMs > indexWritten;
      if (!st.isFile() || st.size > MAX_HASHED_FILE_BYTES || changedSince) continue;
      const text = utf8Decoder.decode(readFileSync(fd));
      // Cleaned like the text of a snapshot, since that is what it is compared with.
      files[path] = textHash(redactFile(text, { data: isDataFile(path) }).text);
    } catch {
      // Not there, a link, or not text: it stays unlisted.
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }
  return files;
}

/** What the files held when this index was stored, or null when that is not known. */
export function readScipMadeFrom(
  snapshotsRoot: string | undefined,
  repoId: string | undefined,
  indexSha256: string,
): ReadonlyMap<string, string> | null {
  if (!snapshotsRoot || !repoId || !REPO_ID_RE.test(repoId)) return null;
  try {
    const path = repoScipMetaPath(snapshotsRoot, repoId, SCIP_FILES_FILE);
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILES_RECORD_BYTES) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      schema?: unknown;
      sha256Hex?: unknown;
      files?: unknown;
    };
    if (parsed.schema !== 1 || parsed.sha256Hex !== indexSha256) return null;
    if (!parsed.files || typeof parsed.files !== 'object') return null;
    return new Map(
      Object.entries(parsed.files).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return null;
  }
}

/** The size of an index file, and 0 when there is none that can be used. */
function indexFileSize(path: string): number {
  try {
    const st = lstatSync(path);
    return lstatSync(dirname(path)).isDirectory() && st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * The index that was imported for a repository, or else the one that lies in it. What somebody
 * committed does not take the place of what was imported here.
 */
export function findRepoScipFile(
  repoRoot: string,
  snapshotsRoot?: string,
  repoId?: string,
): DiscoveredRepoScip | null {
  let pathPrefix: string | undefined;
  let cachedPath: string | null = null;
  if (snapshotsRoot && repoId && REPO_ID_RE.test(repoId)) {
    try {
      cachedPath = repoScipPath(snapshotsRoot, repoId);
      const metaPath = repoScipMetaPath(snapshotsRoot, repoId);
      const st = lstatSync(metaPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= 32_768) {
        const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as { pathPrefix?: unknown };
        if (
          typeof parsed.pathPrefix === 'string' &&
          safeRelPath(parsed.pathPrefix) === parsed.pathPrefix
        ) {
          pathPrefix = parsed.pathPrefix;
        }
      }
    } catch {
      // Optional metadata absent.
    }
  }

  const inRepoPath = resolve(repoRoot, SCIP_IN_REPO_REL_PATH);
  const inRepo = indexFileSize(inRepoPath);
  const cached = cachedPath ? indexFileSize(cachedPath) : 0;
  const prefix = pathPrefix ? { pathPrefix } : {};
  // `scip import --in-repo` puts the same file in both places.
  if (cachedPath && cached > 0)
    return { filePath: cachedPath, source: inRepo === cached ? 'in-repo' : 'cached', ...prefix };
  if (inRepo > 0) return { filePath: inRepoPath, source: 'in-repo', ...prefix };
  return null;
}

// ---------------------------------------------------------------------------
// SCIP -> PreciseFacts compiler-graph projection (soundness-honest)
// ---------------------------------------------------------------------------

/**
 * The name of a symbol. An index can claim any text as a name, and names go to a terminal and to an
 * agent. So one with spaces or invisible characters counts only when the line of code has it too.
 */
function symbolName(
  scipSymbol: string,
  displayName: string,
  lineText: string | undefined,
  range: readonly number[],
): string {
  const inCode = range.length === 3 ? lineText?.slice(range[1], range[2]) : undefined;
  for (const claimed of [displayName, descriptorName(scipSymbol), inCode]) {
    const name = claimed?.trim();
    if (!name || /\p{Cc}/u.test(name)) continue;
    if (!/[\s\p{C}]/u.test(name) || lineText?.includes(name)) return name;
  }
  return '';
}

function descriptorName(scipSymbol: string): string {
  if (!scipSymbol) return '';
  // Global SCIP symbol has 4 space-separated package header fields followed by descriptors.
  // Descriptors end with `().`, `(+disambig).`, `#`, `.`, `/`, `:`, or `[param]`.
  let desc = scipSymbol;
  let spaces = 0;
  let inBacktick = false;
  for (let i = 0; i < scipSymbol.length; i++) {
    const ch = scipSymbol[i];
    if (ch === '`') {
      inBacktick = !inBacktick;
    } else if (ch === ' ' && !inBacktick) {
      spaces++;
      if (spaces === 4) {
        desc = scipSymbol.slice(i + 1);
        break;
      }
    }
  }
  // Strip trailing method/term/type punctuation.
  let cleaned = desc.replace(/\([^)]*\)\.?$/, '').replace(/[#./:]+$/, '');
  // Take final component after `/`, `#`, `.`, or `:`.
  const lastSep = Math.max(
    cleaned.lastIndexOf('/'),
    cleaned.lastIndexOf('#'),
    cleaned.lastIndexOf('.'),
    cleaned.lastIndexOf(':'),
  );
  if (lastSep >= 0) cleaned = cleaned.slice(lastSep + 1);
  cleaned = cleaned.replace(/^`+|`+$/g, '').trim();
  return cleaned;
}

function mapScipKindToPreciseKind(
  scipKind: number,
  scipSymbol: string,
  hasContainer: boolean,
): PreciseDeclKind | null {
  switch (scipKind) {
    case SCIP_SYMBOL_KIND.Parameter:
    case SCIP_SYMBOL_KIND.TypeParameter:
    case SCIP_SYMBOL_KIND.Module:
    case SCIP_SYMBOL_KIND.Namespace:
      return null;
    case SCIP_SYMBOL_KIND.Function:
    case SCIP_SYMBOL_KIND.Macro:
    case SCIP_SYMBOL_KIND.StaticMethod:
      return 'function';
    case SCIP_SYMBOL_KIND.Method:
    case SCIP_SYMBOL_KIND.AbstractMethod:
    case SCIP_SYMBOL_KIND.TraitMethod:
    case SCIP_SYMBOL_KIND.SingletonMethod:
      return 'method';
    case SCIP_SYMBOL_KIND.Constructor:
      return 'constructor';
    case SCIP_SYMBOL_KIND.Getter:
    case SCIP_SYMBOL_KIND.Setter:
      return 'accessor';
    case SCIP_SYMBOL_KIND.Class:
    case SCIP_SYMBOL_KIND.Struct:
    case SCIP_SYMBOL_KIND.Enum:
    case SCIP_SYMBOL_KIND.Union:
    case SCIP_SYMBOL_KIND.Object:
      return 'class';
    case SCIP_SYMBOL_KIND.Interface:
    case SCIP_SYMBOL_KIND.Trait:
    case SCIP_SYMBOL_KIND.Protocol:
    case SCIP_SYMBOL_KIND.TypeClass:
    case SCIP_SYMBOL_KIND.Type:
    case SCIP_SYMBOL_KIND.TypeAlias:
      return 'interface';
    case SCIP_SYMBOL_KIND.Field:
    case SCIP_SYMBOL_KIND.Property:
    case SCIP_SYMBOL_KIND.EnumMember:
      return 'property';
    case SCIP_SYMBOL_KIND.Constant:
    case SCIP_SYMBOL_KIND.Variable:
    case SCIP_SYMBOL_KIND.StaticVariable:
    case SCIP_SYMBOL_KIND.StaticDataMember:
    case SCIP_SYMBOL_KIND.StaticField:
      return 'variable';
    default:
      break;
  }
  // Infer from SCIP descriptor suffix when SymbolInformation.kind is UnspecifiedKind (0).
  if (scipSymbol.endsWith(').')) {
    return hasContainer || scipSymbol.includes('#') ? 'method' : 'function';
  }
  if (scipSymbol.endsWith('#')) return 'class';
  if (scipSymbol.endsWith('.')) return hasContainer ? 'property' : 'variable';
  if (scipSymbol.endsWith('!')) return 'function';
  if (scipSymbol.endsWith('/')) return null;
  return 'function';
}

/** A symbol defined more often than this says nothing about which one is meant. */
const MAX_DEFINITIONS = 100;

interface Lines {
  readonly line: number;
  readonly endLine: number;
}

const lineOf = (occ: ScipOccurrence, maxLines: number): number =>
  Math.max(1, Math.min(maxLines, (occ.range[0] ?? 0) + 1));

/**
 * For each span the two best of `items` that reach around it: `result[2 * i]` and the one after it
 * are positions in `items`, which come best first, and `items.length` stands for none. It goes over
 * the lines once, so a file with thousands of declarations takes no longer than it has to.
 */
function aroundEach(items: readonly Lines[], spans: readonly Lines[], lines: number): Int32Array {
  const none = items.length;
  const keepTwo = (into: Int32Array, at: number, item: number) => {
    if (item < (into[at] as number)) {
      into[at + 1] = into[at] as number;
      into[at] = item;
    } else if (item > (into[at] as number) && item < (into[at + 1] as number)) into[at + 1] = item;
  };
  const byLine = (list: readonly Lines[]) =>
    list.map((_, i) => i).sort((a, b) => (list[a] as Lines).line - (list[b] as Lines).line);
  // A binary indexed tree over the last lines of the items that have started.
  const tree = new Int32Array((lines + 1) * 2).fill(none);
  const result = new Int32Array(spans.length * 2).fill(none);
  const starts = byLine(items);
  let started = 0;
  for (const i of byLine(spans)) {
    const span = spans[i] as Lines;
    for (; started < starts.length; started++) {
      const item = starts[started] as number;
      if ((items[item] as Lines).line > span.line) break;
      for (let at = (items[item] as Lines).endLine; at > 0; at -= at & -at)
        keepTwo(tree, at * 2, item);
    }
    for (let at = span.endLine; at <= lines; at += at & -at) {
      keepTwo(result, i * 2, tree[at * 2] as number);
      keepTwo(result, i * 2, tree[at * 2 + 1] as number);
    }
  }
  return result;
}

function isCallableKind(kind: PreciseDeclKind): boolean {
  return kind === 'function' || kind === 'method' || kind === 'constructor';
}

function looksLikeCallAtPosition(lineText: string | undefined, endCol: number): boolean {
  if (!lineText) return true;
  let i = Math.max(0, Math.min(lineText.length, endCol));
  // Skip optional whitespace, Rust turbofish `::<...>`, Go/TS generic type args `<...>`, or Rust macro `!`.
  while (i < lineText.length && (lineText[i] === ' ' || lineText[i] === '\t')) i++;
  if (lineText[i] === '!') i++;
  if (lineText.startsWith('::<', i) || lineText[i] === '<') {
    const open = lineText.indexOf('<', i);
    if (open >= 0) {
      let depth = 0;
      let j = open;
      for (; j < lineText.length && j < open + 120; j++) {
        if (lineText[j] === '<') depth++;
        else if (lineText[j] === '>') {
          depth--;
          if (depth === 0) {
            i = j + 1;
            break;
          }
        }
      }
    }
  }
  while (i < lineText.length && (lineText[i] === ' ' || lineText[i] === '\t')) i++;
  return lineText[i] === '(';
}

function looksLikeArgUse(lineText: string | undefined, startCol: number): boolean {
  if (!lineText) return false;
  let i = Math.min(lineText.length - 1, Math.max(0, startCol - 1));
  while (i >= 0 && (lineText[i] === ' ' || lineText[i] === '\t')) i--;
  return i >= 0 && (lineText[i] === '(' || lineText[i] === ',');
}

function estimateDeclEndLine(
  lines: readonly string[],
  startLine1: number,
  explicitEndLine1: number,
): number {
  const maxLines = Math.max(1, lines.length);
  if (explicitEndLine1 > startLine1) return Math.min(maxLines, explicitEndLine1);
  // Lightweight single-pass brace / Python-indent span estimation when enclosing_range is absent.
  const firstLine = lines[startLine1 - 1] ?? '';
  const isPython =
    /^\s*(?:async\s+)?(?:def|class)\s+/.test(firstLine) && firstLine.trimEnd().endsWith(':');
  if (isPython) {
    const baseIndent = firstLine.length - firstLine.trimStart().length;
    let end = startLine1;
    const cap = Math.min(maxLines, startLine1 + 400);
    for (let ln = startLine1 + 1; ln <= cap; ln++) {
      const cur = lines[ln - 1] ?? '';
      if (cur.trim().length === 0) continue;
      const indent = cur.length - cur.trimStart().length;
      if (indent <= baseIndent) break;
      end = ln;
    }
    return end;
  }
  let braceDepth = 0;
  let sawBrace = false;
  const cap = Math.min(maxLines, startLine1 + 400);
  for (let ln = startLine1; ln <= cap; ln++) {
    const cur = lines[ln - 1] ?? '';
    for (let i = 0; i < cur.length; i++) {
      const ch = cur[i];
      if (ch === '{') {
        braceDepth++;
        sawBrace = true;
      } else if (ch === '}') {
        braceDepth--;
        if (sawBrace && braceDepth <= 0) return ln;
      }
    }
    if (!sawBrace && cur.includes(';')) return ln;
  }
  return startLine1;
}

/**
 * Converts a decoded `ScipIndex` against an `OpenSnapshot` into soundness-honest
 * `PreciseFacts` and `Packed` columns ready for `new PreciseIndex(packed)`.
 */
export function scipToPreciseFacts(
  scip: ScipIndex,
  snapshot: OpenSnapshot,
  options: ScipToFactsOptions = {},
): ScipConversionResult {
  const started = performance.now();
  const sourceExts = options.sourceExtensions ?? DEFAULT_SOURCE_EXTENSIONS;

  const manifestByPath = new Map<string, { sha256: string; lines: number }>();
  const repoSourceFiles = new Set<string>();
  for (const mf of snapshot.manifest.files) {
    if (safeRelPath(mf.path) !== mf.path) continue;
    if (excludeReason(mf.path) !== null || overlaySensitiveEntry(mf.path)) continue;
    manifestByPath.set(mf.path, { sha256: mf.sha256, lines: Math.max(1, mf.lines) });
    if (sourceExts.has(extname(mf.path).toLowerCase())) {
      repoSourceFiles.add(mf.path);
    }
  }

  // Merge symbol information from external_symbols and all documents.
  const symInfoByScip = new Map<string, ScipSymbolInformation>();
  for (const s of scip.externalSymbols) {
    if (s.symbol) symInfoByScip.set(s.symbol, s);
  }
  for (const doc of scip.documents) {
    for (const s of doc.symbols) {
      if (!s.symbol) continue;
      const existing = symInfoByScip.get(s.symbol);
      if (!existing) {
        symInfoByScip.set(s.symbol, s);
      } else {
        // Merge non-empty metadata and relationships.
        if (!existing.displayName && s.displayName) existing.displayName = s.displayName;
        if (existing.kind === 0 && s.kind !== 0) existing.kind = s.kind;
        if (!existing.enclosingSymbol && s.enclosingSymbol) {
          existing.enclosingSymbol = s.enclosingSymbol;
        }
        if (s.relationships.length > 0) {
          for (const one of s.relationships) existing.relationships.push(one);
        }
      }
    }
  }

  const oldFiles: string[] = [];
  const seenOld = new Set<string>();
  const matchedDocs: Array<{ path: string; doc: ScipDocument; lines: string[]; maxLines: number }> =
    [];
  const coveredPaths = new Set<string>();
  const languages = new Set<string>();
  let unmatchedDocuments = 0;

  for (const doc of scip.documents) {
    if (doc.language) languages.add(doc.language);
    const resolvedPath = normalizeScipRelativePath(doc.relativePath, options.pathPrefix);
    if (!resolvedPath) {
      unmatchedDocuments++;
      continue;
    }
    const mf = manifestByPath.get(resolvedPath);
    if (!mf) {
      unmatchedDocuments++;
      continue;
    }
    if (coveredPaths.has(resolvedPath)) continue;
    const read = snapshot.read(resolvedPath);
    if (options.madeFrom && (!read || options.madeFrom.get(resolvedPath) !== textHash(read.text))) {
      if (!seenOld.has(resolvedPath)) oldFiles.push(resolvedPath);
      seenOld.add(resolvedPath);
      continue;
    }
    coveredPaths.add(resolvedPath);
    const lines = read ? read.text.split('\n') : [];
    matchedDocs.push({ path: resolvedPath, doc, lines, maxLines: mf.lines });
  }

  const decls: PreciseDecl[] = [];
  const declIdsByScip = new Map<string, number[]>();
  const scipByDeclId = new Map<number, string>();
  const declsByPath = new Map<string, PreciseDecl[]>();
  const seenDeclKey = new Set<string>();

  // Pass 1: collect compiler-proved declarations from Definition occurrences.
  for (const { path, doc, lines, maxLines } of matchedDocs) {
    const fileDecls: PreciseDecl[] = [];
    for (const occ of doc.occurrences) {
      if ((occ.symbolRoles & SCIP_SYMBOL_ROLE.Definition) === 0) continue;
      if ((occ.symbolRoles & SCIP_SYMBOL_ROLE.ForwardDefinition) !== 0) continue;
      if (!occ.symbol || occ.symbol.startsWith('local ') || occ.range.length < 3) continue;

      const info = symInfoByScip.get(occ.symbol);
      const startLine = lineOf(occ, maxLines);
      const name = symbolName(occ.symbol, info?.displayName ?? '', lines[startLine - 1], occ.range);
      if (!name) continue;
      const kind = mapScipKindToPreciseKind(
        info?.kind ?? 0,
        occ.symbol,
        Boolean(info?.enclosingSymbol),
      );
      if (!kind) continue;

      const rawEnd =
        occ.enclosingRange && occ.enclosingRange.length === 4
          ? (occ.enclosingRange[2] as number) + 1
          : occ.enclosingRange && occ.enclosingRange.length === 3
            ? (occ.enclosingRange[0] as number) + 1
            : occ.range.length === 4
              ? (occ.range[2] as number) + 1
              : startLine;
      const endLine = estimateDeclEndLine(lines, startLine, rawEnd);

      const dedup = `${path}\u0000${occ.symbol}\u0000${startLine}`;
      if (seenDeclKey.has(dedup)) continue;
      seenDeclKey.add(dedup);

      const id = decls.length;
      const decl: PreciseDecl = {
        id,
        path,
        name,
        kind,
        line: startLine,
        endLine: Math.max(startLine, Math.min(maxLines, endLine)),
        container: null,
      };
      decls.push(decl);
      fileDecls.push(decl);
      scipByDeclId.set(id, occ.symbol);
      const ids = declIdsByScip.get(occ.symbol);
      if (ids) ids.push(id);
      else declIdsByScip.set(occ.symbol, [id]);
    }
    declsByPath.set(path, fileDecls);
  }

  // Pass 2: resolve declaration containers via `enclosingSymbol` or innermost enclosing type span.
  const smallestFirst = (a: PreciseDecl, b: PreciseDecl) =>
    a.endLine - a.line - (b.endLine - b.line) ||
    Number(isCallableKind(b.kind)) - Number(isCallableKind(a.kind));
  for (const { path, maxLines } of matchedDocs) {
    const fileDecls = declsByPath.get(path) ?? [];
    const types = fileDecls
      .filter((d) => d.kind === 'class' || d.kind === 'interface')
      .sort(smallestFirst);
    const around = aroundEach(types, fileDecls, maxLines);
    fileDecls.forEach((decl, i) => {
      const info = symInfoByScip.get(scipByDeclId.get(decl.id) ?? '');
      const enclosing = info?.enclosingSymbol && declIdsByScip.get(info.enclosingSymbol)?.[0];
      if (typeof enclosing === 'number' && enclosing !== decl.id) {
        decl.container = enclosing;
        return;
      }
      const first = types[around[i * 2] as number];
      const type = first?.id === decl.id ? types[around[i * 2 + 1] as number] : first;
      if (type) decl.container = type.id;
    });
  }

  // Pass 3: extract compiler-proved calls, value references, and unresolved sites.
  const calls: PreciseCall[] = [];
  const valueRefs: PreciseValueRef[] = [];
  const nameUses: PreciseNameUse[] = [];
  const callCounts: Record<PreciseHow, number> = {
    resolved: 0,
    external: 0,
    local: 0,
    unresolved: 0,
  };
  const seenCallKey = new Set<string>();
  const seenValueKey = new Set<string>();

  for (const { path, doc, lines, maxLines } of matchedDocs) {
    const fileDecls = [...(declsByPath.get(path) ?? [])].sort(smallestFirst);
    const places = doc.occurrences.map((occ) => {
      const line = lineOf(occ, maxLines);
      return { line, endLine: line };
    });
    const around = aroundEach(fileDecls, places, maxLines);
    for (const [i, occ] of doc.occurrences.entries()) {
      if ((occ.symbolRoles & SCIP_SYMBOL_ROLE.Definition) !== 0) continue;
      if ((occ.symbolRoles & SCIP_SYMBOL_ROLE.ForwardDefinition) !== 0) continue;
      if (occ.range.length < 3) continue;

      const isImportOnly =
        (occ.symbolRoles & SCIP_SYMBOL_ROLE.Import) !== 0 &&
        (occ.symbolRoles & (SCIP_SYMBOL_ROLE.ReadAccess | SCIP_SYMBOL_ROLE.WriteAccess)) === 0;
      if (isImportOnly) continue;

      const { line } = places[i] as Lines;
      // The innermost declaration around it, but not the one whose own first line this is.
      const caller =
        [around[i * 2] as number, around[i * 2 + 1] as number]
          .map((at) => fileDecls[at])
          .find((d) => d && !(d.line === line && scipByDeclId.get(d.id) === occ.symbol))?.id ??
        null;
      const startCol = occ.range[1] as number;
      const endCol = occ.range.length === 3 ? (occ.range[2] as number) : (occ.range[3] as number);
      const lineText = lines[line - 1];

      const targetIds = declIdsByScip.get(occ.symbol);
      const unclear = targetIds !== undefined && targetIds.length > MAX_DEFINITIONS;
      if (!occ.symbol || occ.symbol === 'unresolved' || unclear) {
        const snippet = lineText ? lineText.slice(startCol, endCol).trim() : '';
        const unresolvedName = snippet || 'unknown';
        calls.push({
          path,
          line,
          name: unresolvedName,
          caller,
          targets: [],
          how: 'unresolved',
        });
        callCounts.unresolved++;
        if (snippet) nameUses.push({ path, line, name: snippet });
        continue;
      }

      if (occ.symbol.startsWith('local ')) {
        // Local variable/parameter reference; skip unless invoked as dynamic callback.
        continue;
      }

      if (targetIds && targetIds.length > 0) {
        const primaryTarget = decls[targetIds[0] as number] as PreciseDecl;
        const isCallSite = looksLikeCallAtPosition(lineText, endCol);

        if (isCallableKind(primaryTarget.kind)) {
          if (isCallSite) {
            const cKey = `${path}\u0000${line}\u0000${primaryTarget.name}\u0000${targetIds.join(',')}`;
            if (!seenCallKey.has(cKey)) {
              seenCallKey.add(cKey);
              calls.push({
                path,
                line,
                name: primaryTarget.name,
                caller,
                targets: [...targetIds],
                how: 'resolved',
                ...(primaryTarget.kind === 'method' ? { member: true as const } : {}),
              });
              callCounts.resolved++;
            }
          } else {
            // Callable referenced as a first-class value (e.g. function pointer / callback).
            // Preserves soundness honesty (`used-as-value` keeps `complete: false`).
            const useKind = looksLikeArgUse(lineText, startCol) ? 'argument' : 'other';
            for (const tid of targetIds) {
              const vKey = `${path}\u0000${line}\u0000${tid}\u0000${useKind}`;
              if (!seenValueKey.has(vKey)) {
                seenValueKey.add(vKey);
                valueRefs.push({ path, line, target: tid, use: useKind });
              }
            }
          }
        } else if (
          isCallSite &&
          (primaryTarget.kind === 'class' || primaryTarget.kind === 'variable')
        ) {
          const cKey = `${path}\u0000${line}\u0000${primaryTarget.name}\u0000${targetIds.join(',')}`;
          if (!seenCallKey.has(cKey)) {
            seenCallKey.add(cKey);
            calls.push({
              path,
              line,
              name: primaryTarget.name,
              caller,
              targets: [...targetIds],
              how: 'resolved',
            });
            callCounts.resolved++;
          }
        } else {
          for (const tid of targetIds) {
            const vKey = `${path}\u0000${line}\u0000${tid}\u0000other`;
            if (!seenValueKey.has(vKey)) {
              seenValueKey.add(vKey);
              valueRefs.push({ path, line, target: tid, use: 'other' });
            }
          }
        }
      } else {
        // External crate / stdlib / third-party package symbol.
        if (looksLikeCallAtPosition(lineText, endCol)) {
          const extInfo = symInfoByScip.get(occ.symbol);
          const extName = symbolName(occ.symbol, extInfo?.displayName ?? '', lineText, occ.range);
          if (extName) {
            calls.push({
              path,
              line,
              name: extName,
              caller,
              targets: [],
              how: 'external',
            });
            callCounts.external++;
          }
        }
      }
    }
  }

  // Pass 4: extract trait/interface implementation links & external base types.
  const links: { member: number; impl: number }[] = [];
  const seenLink = new Set<string>();
  const externalBasesSet = new Set<number>();

  for (const [declId, scipSym] of scipByDeclId.entries()) {
    const info = symInfoByScip.get(scipSym);
    if (!info || info.relationships.length === 0) continue;
    for (const rel of info.relationships) {
      if (!rel.isImplementation || !rel.symbol) continue;
      const baseIds = declIdsByScip.get(rel.symbol);
      if (baseIds && baseIds.length > 0) {
        for (const baseId of baseIds) {
          if (baseId === declId) continue;
          const key = `${baseId}\u0000${declId}`;
          if (!seenLink.has(key)) {
            seenLink.add(key);
            links.push({ member: baseId, impl: declId });
          }
        }
      } else {
        // Implements a trait/interface declared outside the snapshot -> mark external base
        // so methods cannot be falsely proved dead when invoked via external dynamic dispatch.
        const decl = decls[declId] as PreciseDecl;
        if (decl.container !== null) externalBasesSet.add(decl.container);
        else externalBasesSet.add(declId);
      }
    }
  }

  // Soundness coverage accounting: count every repo source file NOT covered by this SCIP index.
  let uncoveredSourceFiles = 0;
  const missingFiles: string[] = [];
  const indexed = new Set([...coveredPaths, ...seenOld].map(languageOf));
  for (const srcPath of repoSourceFiles) {
    if (coveredPaths.has(srcPath)) continue;
    uncoveredSourceFiles++;
    if (!seenOld.has(srcPath) && indexed.has(languageOf(srcPath))) missingFiles.push(srcPath);
  }

  const files = matchedDocs
    .map((m) => ({
      path: m.path,
      sha256: manifestByPath.get(m.path)?.sha256 ?? '',
    }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const toolName = scip.metadata.toolInfo.name || 'scip';
  const toolVersion = scip.metadata.toolInfo.version || '0';
  const partial = matchedDocs.length === 0 || unmatchedDocuments > 0;
  const convertMs = Math.round((performance.now() - started) * 100) / 100;

  const facts: PreciseFacts = {
    schema: SCIP_PRECISE_SCHEMA,
    commit: snapshot.commit,
    analyzer: `${SCIP_ANALYZER_PREFIX} (${toolName}@${toolVersion})`,
    decls,
    calls,
    valueRefs,
    links,
    externalBases: [...externalBasesSet].sort((a, b) => a - b),
    unresolvedImports: [],
    files,
    ...(nameUses.length > 0 ? { nameUses } : {}),
    stats: {
      projects: 1,
      files: files.length,
      leftOut: uncoveredSourceFiles,
      parseFailures: 0,
      partial,
      calls: callCounts,
      vfs: {
        reads: files.length,
        readBytes: 0,
        libReads: 0,
        refused: 0,
        refusedSample: [],
        overBudget: false,
      },
      timingsMs: { scipConvert: convertMs },
      ignoredConfig: [],
    },
  };

  const packed = packFacts(facts);
  const buildComplete =
    !facts.stats.partial &&
    facts.stats.leftOut === 0 &&
    facts.stats.parseFailures === 0 &&
    !facts.stats.vfs.overBudget;

  return {
    facts,
    packed,
    summary: {
      toolName,
      toolVersion,
      languages: [...languages].sort(),
      totalDocuments: scip.documents.length,
      matchedDocuments: matchedDocs.length,
      unmatchedDocuments,
      repoSourceFiles: repoSourceFiles.size,
      uncoveredSourceFiles,
      oldFiles,
      missingFiles,
      declCount: decls.length,
      resolvedCalls: callCounts.resolved,
      externalCalls: callCounts.external,
      unresolvedCalls: callCounts.unresolved,
      valueRefCount: valueRefs.length,
      implementationLinks: links.length,
      externalBases: externalBasesSet.size,
      buildComplete,
      convertMs,
    },
  };
}

// ---------------------------------------------------------------------------
// Packed unpacking + multi-backend merge (TS7 + SCIP polyglot fusion)
// ---------------------------------------------------------------------------

/** Reconstructs `PreciseFacts` from a `Packed` compiler index so two backends can be merged cleanly. */
export function unpackPackedToFacts(packed: Packed): PreciseFacts {
  const { meta, strings, cols: c } = packed;
  const nd = c.dName.length;
  const nc = c.cPath.length;
  const nv = c.vTarget.length;

  const decls: PreciseDecl[] = [];
  for (let i = 0; i < nd; i++) {
    const container = c.dContainer[i] as number;
    decls.push({
      id: i,
      path: strings[c.dPath[i] as number] as string,
      name: strings[c.dName[i] as number] as string,
      kind: KINDS[c.dKind[i] as number] as PreciseDeclKind,
      line: c.dLine[i] as number,
      endLine: c.dEnd[i] as number,
      container: container < 0 ? null : container,
      ...(((c.dFlags[i] ?? 0) & 1) !== 0 ? { overload: true as const } : {}),
    });
  }

  const calls: PreciseCall[] = [];
  for (let i = 0; i < nc; i++) {
    const caller = c.cCaller[i] as number;
    const imported = c.cImported[i] as number;
    const flags = c.cFlags[i] as number;
    calls.push({
      path: strings[c.cPath[i] as number] as string,
      line: c.cLine[i] as number,
      name: strings[c.cName[i] as number] as string,
      caller: caller < 0 ? null : caller,
      targets: Array.from(
        c.cTargets.subarray(c.cTargetStart[i] as number, c.cTargetStart[i + 1] as number),
      ),
      how: HOWS[c.cHow[i] as number] as PreciseHow,
      ...((flags & 1) !== 0 ? { super: true as const } : {}),
      ...((flags & 2) !== 0 ? { member: true as const } : {}),
      ...(imported >= 0 ? { imported: strings[imported] as string } : {}),
    });
  }

  const valueRefs: PreciseValueRef[] = [];
  for (let i = 0; i < nv; i++) {
    valueRefs.push({
      path: strings[c.vPath[i] as number] as string,
      line: c.vLine[i] as number,
      target: c.vTarget[i] as number,
      use: USES[c.vUse[i] as number] ?? 'other',
    });
  }

  const links: { member: number; impl: number }[] = [];
  for (let implId = 0; implId < nd; implId++) {
    const start = c.overridesStart[implId] as number;
    const end = c.overridesStart[implId + 1] as number;
    for (let k = start; k < end; k++) {
      links.push({ member: c.overridesList[k] as number, impl: implId });
    }
  }

  const externalBases: number[] = [];
  for (let i = 0; i < nd; i++) {
    if (c.external[i] === 1) externalBases.push(i);
  }

  const aliasNames: { target: number; name: string }[] = [];
  for (let i = 0; i < c.aliasDecl.length; i++) {
    aliasNames.push({
      target: c.aliasDecl[i] as number,
      name: strings[c.aliasName[i] as number] as string,
    });
  }

  const memberReads: PreciseNameUse[] = [];
  for (let i = 0; i < c.memberOutsideKeys.length; i++) {
    const name = strings[c.memberOutsideKeys[i] as number] as string;
    const count = c.memberOutsideCounts[i] as number;
    for (let k = 0; k < count; k++) memberReads.push({ path: '', line: 0, name });
  }

  const moduleEscapes: { path: string; line: number; file: string }[] = [];
  for (let i = 0; i < c.escapeKeys.length; i++) {
    const file = strings[c.escapeKeys[i] as number] as string;
    const count = c.escapeCounts[i] as number;
    for (let k = 0; k < count; k++) moduleEscapes.push({ path: file, line: 0, file });
  }

  const typeOpens: PreciseFacts['typeOpens'] = [];
  for (let i = 0; i < c.typeOpenKeys.length; i++) {
    const encoded = c.typeOpenKeys[i] as number;
    const count = c.typeOpenCounts[i] as number;
    const target = encoded >> 1;
    const why = (encoded & 1) === 0 ? 'computed' : 'outside';
    for (let k = 0; k < count; k++) typeOpens.push({ path: '', line: 0, target, why });
  }

  const decorated: number[] = [];
  for (let i = 0; i < c.decoratedKeys.length; i++) {
    decorated.push(c.decoratedKeys[i] as number);
  }

  // Reconstruct non-call unresolved nameUses (subtracting unresolved calls already counted by packFacts).
  const unresolvedFromCalls = new Map<string, number>();
  let anyFromCalls = 0;
  for (const call of calls) {
    if (call.how !== 'unresolved') continue;
    if (call.imported === 'default') anyFromCalls++;
    else {
      const k = call.imported ?? call.name;
      unresolvedFromCalls.set(k, (unresolvedFromCalls.get(k) ?? 0) + 1);
    }
  }
  const nameUses: PreciseNameUse[] = [];
  for (let sid = 0; sid < c.unresolvedByName.length; sid++) {
    const total = c.unresolvedByName[sid] as number;
    if (total <= 0) continue;
    const name = strings[sid] as string;
    const rem = total - (unresolvedFromCalls.get(name) ?? 0);
    for (let k = 0; k < rem; k++) nameUses.push({ path: '', line: 0, name });
  }
  const remAny = Math.max(0, meta.unresolvedAnyName - anyFromCalls);
  for (let k = 0; k < remAny; k++) nameUses.push({ path: '', line: 0, name: 'default' });

  return {
    schema: meta.schema,
    commit: meta.commit,
    analyzer: meta.analyzer,
    decls,
    calls,
    valueRefs,
    links,
    externalBases,
    unresolvedImports: [...meta.unresolvedImports],
    files: [...meta.files],
    ...(nameUses.length > 0 ? { nameUses } : {}),
    ...(memberReads.length > 0 ? { memberReads } : {}),
    ...(aliasNames.length > 0 ? { aliasNames } : {}),
    ...(moduleEscapes.length > 0 ? { moduleEscapes } : {}),
    ...(typeOpens.length > 0 ? { typeOpens } : {}),
    ...(decorated.length > 0 ? { decorated } : {}),
    stats: {
      ...meta.stats,
      calls: { ...meta.stats.calls },
      vfs: { ...meta.stats.vfs },
      timingsMs: { ...meta.stats.timingsMs },
      ignoredConfig: [...meta.stats.ignoredConfig],
    },
  };
}

/**
 * Merges a primary `PreciseFacts` (typically TS7) with a secondary `PreciseFacts` (typically SCIP),
 * retaining primary's facts for overlapping files and adding secondary's files, decls, calls,
 * valueRefs, links, and soundness metadata while recomputing honest coverage against the snapshot.
 */
export function mergePreciseFacts(
  primary: PreciseFacts,
  secondary: PreciseFacts,
  snapshot?: OpenSnapshot,
): PreciseFacts {
  const primaryPaths = new Set(primary.files.map((f) => f.path));
  const secondaryFilesToAdd = secondary.files.filter((f) => !primaryPaths.has(f.path));
  if (secondaryFilesToAdd.length === 0) return primary;

  const allowedSecondaryPaths = new Set(secondaryFilesToAdd.map((f) => f.path));
  const mergedDecls: PreciseDecl[] = primary.decls.map((d) => ({ ...d }));
  const remapDecl = new Map<number, number>();

  for (const d of secondary.decls) {
    if (!allowedSecondaryPaths.has(d.path)) continue;
    const newId = mergedDecls.length;
    remapDecl.set(d.id, newId);
    mergedDecls.push({
      ...d,
      id: newId,
      container: null,
    });
  }
  for (const d of secondary.decls) {
    const newId = remapDecl.get(d.id);
    if (newId === undefined || d.container === null) continue;
    const mappedContainer = remapDecl.get(d.container);
    if (mappedContainer !== undefined) {
      (mergedDecls[newId] as PreciseDecl).container = mappedContainer;
    }
  }

  const mergedCalls: PreciseCall[] = [...primary.calls];
  const mergedCallCounts: Record<PreciseHow, number> = { ...primary.stats.calls };
  for (const c of secondary.calls) {
    if (!allowedSecondaryPaths.has(c.path)) continue;
    const mappedTargets: number[] = [];
    for (const t of c.targets) {
      const mt = remapDecl.get(t);
      if (mt !== undefined) mappedTargets.push(mt);
    }
    const mappedCaller = c.caller === null ? null : (remapDecl.get(c.caller) ?? null);
    mergedCalls.push({
      ...c,
      caller: mappedCaller,
      targets: mappedTargets,
    });
    mergedCallCounts[c.how] = (mergedCallCounts[c.how] ?? 0) + 1;
  }

  const mergedValueRefs: PreciseValueRef[] = [...primary.valueRefs];
  for (const v of secondary.valueRefs) {
    if (!allowedSecondaryPaths.has(v.path)) continue;
    const mt = remapDecl.get(v.target);
    if (mt !== undefined) mergedValueRefs.push({ ...v, target: mt });
  }

  const mergedLinks: { member: number; impl: number }[] = [...primary.links];
  for (const l of secondary.links) {
    const mm = remapDecl.get(l.member);
    const mi = remapDecl.get(l.impl);
    if (mm !== undefined && mi !== undefined) mergedLinks.push({ member: mm, impl: mi });
  }

  const mergedExternalBases = new Set<number>(primary.externalBases);
  for (const b of secondary.externalBases) {
    const mb = remapDecl.get(b);
    if (mb !== undefined) mergedExternalBases.add(mb);
  }

  const mergedFiles = [...primary.files, ...secondaryFilesToAdd].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  const coveredSet = new Set(mergedFiles.map((f) => f.path));

  let leftOut = primary.stats.leftOut;
  if (snapshot) {
    let uncovered = 0;
    for (const mf of snapshot.manifest.files) {
      if (safeRelPath(mf.path) !== mf.path) continue;
      if (excludeReason(mf.path) !== null || overlaySensitiveEntry(mf.path)) continue;
      if (
        DEFAULT_SOURCE_EXTENSIONS.has(extname(mf.path).toLowerCase()) &&
        !coveredSet.has(mf.path)
      ) {
        uncovered++;
      }
    }
    leftOut = Math.max(primary.stats.leftOut, uncovered);
  }

  const mergedNameUses = [...(primary.nameUses ?? []), ...(secondary.nameUses ?? [])];
  const mergedMemberReads = [...(primary.memberReads ?? []), ...(secondary.memberReads ?? [])];
  const mergedAliasNames = [
    ...(primary.aliasNames ?? []),
    ...(secondary.aliasNames ?? [])
      .map((a) => ({ target: remapDecl.get(a.target) ?? -1, name: a.name }))
      .filter((a) => a.target >= 0),
  ];
  const mergedModuleEscapes = [
    ...(primary.moduleEscapes ?? []),
    ...(secondary.moduleEscapes ?? []),
  ];
  const mergedTypeOpens = [
    ...(primary.typeOpens ?? []),
    ...(secondary.typeOpens ?? [])
      .map((o) => ({ ...o, target: remapDecl.get(o.target) ?? -1 }))
      .filter((o) => o.target >= 0),
  ];
  const mergedDecorated = [
    ...(primary.decorated ?? []),
    ...(secondary.decorated ?? []).map((d) => remapDecl.get(d) ?? -1).filter((d) => d >= 0),
  ];

  return {
    schema: primary.schema,
    commit: primary.commit,
    analyzer: `${primary.analyzer} + ${secondary.analyzer}`,
    decls: mergedDecls,
    calls: mergedCalls,
    valueRefs: mergedValueRefs,
    links: mergedLinks,
    externalBases: [...mergedExternalBases].sort((a, b) => a - b),
    unresolvedImports: [...primary.unresolvedImports, ...secondary.unresolvedImports],
    files: mergedFiles,
    ...(mergedNameUses.length > 0 ? { nameUses: mergedNameUses } : {}),
    ...(mergedMemberReads.length > 0 ? { memberReads: mergedMemberReads } : {}),
    ...(mergedAliasNames.length > 0 ? { aliasNames: mergedAliasNames } : {}),
    ...(mergedModuleEscapes.length > 0 ? { moduleEscapes: mergedModuleEscapes } : {}),
    ...(mergedTypeOpens.length > 0 ? { typeOpens: mergedTypeOpens } : {}),
    ...(mergedDecorated.length > 0 ? { decorated: mergedDecorated } : {}),
    stats: {
      projects: primary.stats.projects + secondary.stats.projects,
      files: mergedFiles.length,
      leftOut,
      parseFailures: primary.stats.parseFailures + secondary.stats.parseFailures,
      partial: primary.stats.partial || secondary.stats.partial,
      calls: mergedCallCounts,
      vfs: {
        reads: primary.stats.vfs.reads + secondary.stats.vfs.reads,
        readBytes: primary.stats.vfs.readBytes + secondary.stats.vfs.readBytes,
        libReads: primary.stats.vfs.libReads + secondary.stats.vfs.libReads,
        refused: primary.stats.vfs.refused + secondary.stats.vfs.refused,
        refusedSample: [
          ...primary.stats.vfs.refusedSample,
          ...secondary.stats.vfs.refusedSample,
        ].slice(0, 20),
        overBudget: primary.stats.vfs.overBudget || secondary.stats.vfs.overBudget,
      },
      timingsMs: { ...primary.stats.timingsMs, ...secondary.stats.timingsMs },
      ignoredConfig: [...primary.stats.ignoredConfig, ...secondary.stats.ignoredConfig],
      ...(primary.stats.computedAny !== undefined
        ? { computedAny: primary.stats.computedAny }
        : {}),
      ...(primary.stats.contexts !== undefined ? { contexts: primary.stats.contexts } : {}),
      ...(primary.stats.typeErrors !== undefined ? { typeErrors: primary.stats.typeErrors } : {}),
      ...((primary.stats.scriptFiles ?? 0) + (secondary.stats.scriptFiles ?? 0) > 0
        ? { scriptFiles: (primary.stats.scriptFiles ?? 0) + (secondary.stats.scriptFiles ?? 0) }
        : {}),
    },
  };
}
