import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { StoreRawRecord } from '@salidium/adapter-kit';
import {
  askedWords,
  commandsNamedIn,
  createRedactor,
  inFolder,
  inFolderOf,
  isCredentialDumpCommand,
  isSensitiveMcpFileRead,
  isSensitivePath,
  isSensitiveUri,
  joinedWords,
  KnownValues,
  patchesSensitiveFile,
  recordsSensitiveCommand,
  redactEvent,
  SUPPRESSED,
  searchesSensitiveTree,
  unnumbered,
  valuesIn,
  withoutValues,
} from '@salidium/core';
import type { CanonicalEvent, EventSource, StoredEvent } from '@salidium/protocol';
import { MAX_INGEST_PAYLOAD_BYTES } from '../ingest/limits.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';

/** Reads a record of a program again for its events. */
export type EventsInRecord = (event: StoredEvent, line: string) => CanonicalEvent[];

export interface RawRecordDeps {
  registry: Pick<
    SessionRegistry,
    'eventById' | 'eventsAfter' | 'knownValues' | 'rawFingerprint' | 'sourcePaths' | 'summaryOf'
  >;
  /**
   * Raw records of providers whose durable record is a database. `read` answers undefined when the
   * provider is not enabled, and then nothing is read, even for events already stored.
   */
  storeRecords?: {
    isStoreProvider: (provider: string) => boolean;
    read: (provider: string, ref: NonNullable<EventSource['ref']>) => StoreRawRecord | undefined;
  };
  /** The events one line of a provider file stands for, read on their own. */
  eventsInRecord?: EventsInRecord;
}

/** An event with the record it came from, or with the reason why there is none to show. */
export interface RawRecord {
  event: StoredEvent;
  /** Cleaned with the rules for secrets. Null: there is none, or it is withheld. */
  raw: unknown;
  reason?: string | undefined;
  path?: string;
  line?: number;
  recordId?: string;
  fingerprint?: { capturedAt: string; origin: string };
}

const WITHHELD = 'suppressed: sensitive file contents or credential dump';
const CHANGED = 'provider record changed since ingestion';
/** How each mark begins, for a whole text and for a part of a line. An earlier build wrote the second one. */
const MARKS = ['[contents suppressed', '[not kept: the question asks for a secret]'];

/** The hook and the record of one happening are stored so close to each other. */
const NEAR = 1_000;

/** The records of the programs behind the stored events, read from their files when asked for. */
export class RawRecords {
  private readonly deps: RawRecordDeps;

  constructor(deps: RawRecordDeps) {
    this.deps = deps;
  }

  /** The record of an event alone. Undefined when it is withheld, gone or was never written. */
  async recordOf({ sessionId, id }: StoredEvent): Promise<unknown> {
    return (await this.read(sessionId, id))?.raw ?? undefined;
  }

  /** Undefined when there is no such event. */
  async read(sessionId: string, eventId: string): Promise<RawRecord | undefined> {
    const { registry, storeRecords } = this.deps;
    const asked = registry.eventById(sessionId, eventId);
    if (!asked) return undefined;
    // A hook has no record to show. What it saw first may since have been read from the session file.
    const told = this.recorded(asked) ?? asked;
    const event = withTheSameHidden(told, asked);
    const without = (reason: string | undefined): RawRecord => ({ event, raw: null, reason });
    if (isSuppressedRecord(asked) || isSuppressedRecord(event)) return without(WITHHELD);
    const { provider, ref } = event.source;
    if (storeRecords?.isStoreProvider(provider)) {
      if (!ref?.path || !ref.recordId) return without('no provider record (derived event)');
      const read = storeRecords.read(provider, ref);
      if (!read)
        return without('this provider is not enabled in Salidium, so its store is not read');
      if (read.raw === undefined) return without(read.reason);
      // The source names the paths and commands in what it returned; suppress as for events.
      const input = event.kind === 'tool.called' ? event.input : undefined;
      const namesSensitive = () =>
        read.paths.some(isSensitivePath) ||
        read.uris?.some(isSensitiveUri) ||
        read.commands.some(isCredentialDumpCommand);
      const { cwd } = registry.summaryOf(sessionId) ?? {};
      if (inFolderOf(input, cwd, namesSensitive)) return without(WITHHELD);
      return {
        event,
        raw: this.cleaned(asked, read.raw, read.commands),
        path: ref.path,
        recordId: ref.recordId,
      };
    }
    if (!ref?.path || ref.line === undefined) {
      const { eventsInRecord } = this.deps;
      const found =
        eventsInRecord &&
        (await findRequest(event, registry.sourcePaths(sessionId), eventsInRecord));
      if (!found) return without('no provider record (hook or derived event)');
      const { record, words, ...place } = found;
      const source = { ...event.source, ref: place };
      if (this.isWithheld({ ...event, source }, record)) return without(WITHHELD);
      const raw = this.cleaned(asked, record, this.commandsIn(event, record), words);
      return { event, raw, ...place };
    }
    // An archived Codex session moves with its name. The hash below says whether it is the record.
    const { path: readFrom } = ref;
    const path = existsSync(readFrom)
      ? readFrom
      : registry
          .sourcePaths(sessionId)
          .find((source) => basename(source) === basename(readFrom) && existsSync(source));
    if (!path) return without('provider file no longer on disk');
    const { line, oversized } = await readLine(path, ref.line, MAX_INGEST_PAYLOAD_BYTES);
    if (oversized)
      return without(`provider record exceeds ${MAX_INGEST_PAYLOAD_BYTES} bytes; raw suppressed`);
    if (line === undefined) return without('record not found at recorded line');
    const sidecar = ref.recordHash
      ? undefined
      : registry.rawFingerprint(sessionId, eventId, ref.path, ref.line);
    const expectedHash = ref.recordHash ?? sidecar?.recordHash;
    if (expectedHash && recordHash(line.trim()) !== expectedHash) return without(CHANGED);
    // Codex rollout rows historically had no stable provider record id. Without an ingestion-time
    // hash, reading the current line would present mutable file contents as historical evidence.
    if (!expectedHash && provider === 'codex')
      return without(
        'raw fingerprint unavailable; re-ingest this session to verify the provider line',
      );
    if (!expectedHash && ref.recordId && providerRecordId(line) !== ref.recordId)
      return without(CHANGED);
    if (!expectedHash && !ref.recordId)
      return without('raw record identity unavailable; re-ingest this session');
    // What a person typed after `!` stands in the line before what it printed.
    const before =
      line.includes('<bash-std') && ref.line > 0
        ? await readLine(path, ref.line - 1, MAX_INGEST_PAYLOAD_BYTES)
        : undefined;
    if (this.isWithheld(event, line, before?.line)) return without(WITHHELD);
    return {
      event,
      raw: this.cleaned(asked, line, this.commandsIn(event, line), textOf(told)),
      path: ref.path,
      line: ref.line,
      ...(sidecar
        ? { fingerprint: { capturedAt: sidecar.capturedAt, origin: sidecar.origin } }
        : {}),
    };
  }

  /**
   * What the session file tells of the same happening, for an event of a hook. A turn can end more
   * than once, and so can a helper, and the person can add to a request. There the id also names
   * the hook, and the words say which one it is. The id of the record can name its line, too.
   */
  private recorded(asked: StoredEvent): StoredEvent | undefined {
    const { registry } = this.deps;
    const [, name, hook] = /^(.*):hook(:[\w-]+)?$/.exec(asked.id) ?? [];
    const found = name ? registry.eventById(asked.sessionId, name) : undefined;
    if (!name || !hook) return found;
    const words = wordsOf(asked);
    if (!words) return undefined;
    const told = [
      ...(found ? [found] : []),
      ...registry
        .eventsAfter(asked.sessionId, asked.seq - NEAR, undefined, 2 * NEAR)
        .filter(({ id, source }) => source.channel !== 'hook' && id.startsWith(`${name}:`)),
    ];
    return (
      told.find((event) => wordsOf(event) === words) ??
      told.find((event) => isOneText(textOf(event), textOf(asked)))
    );
  }

  /**
   * Without its secrets, also those that the session hid elsewhere. A look teaches it none. After a
   * start nobody remembers them, but where the entry has a placeholder, `words` show the value.
   */
  private cleaned(
    asked: StoredEvent,
    record: string,
    commands: readonly string[],
    words = '',
  ): unknown {
    const known = this.deps.registry.knownValues(asked.sessionId)?.copy() ?? new KnownValues();
    for (const [value] of hiddenIn(asked, words)) known.learn(value);
    const redactor = createRedactor(0, known);
    // Only a command itself tells which of its words is a password.
    if (commands.length > MOST_COMMANDS) return SUPPRESSED;
    const lost: string[] = [];
    const callSecrets: CallSecret[] = [];
    let left = record;
    for (const command of commands) {
      const { text: kept, findings } = redactor.redactCommand(command);
      if (kept === command) continue;
      for (const { ruleId, start, end, from, to } of findings)
        if (ruleId === 'given-secret')
          callSecrets.push({
            secret: command.slice(from, to),
            placeholder: kept.slice(start, end),
          });
      // Codex writes its arguments as a text in the record, so there it is quoted twice.
      const quoted = [inText, (text: string) => inText(inText(text))];
      for (const quote of quoted) left = left.replaceAll(quote(command), () => quote(kept));
      if (!quoted.some((quote) => record.includes(quote(command))))
        lost.push(...findings.map(({ from, to }) => command.slice(from, to)));
    }
    const { text } = redactor.redact(left);
    // A script writes its commands in its own way, so nobody can say where the password stands.
    const plain = lost.length > 0 ? withoutEscapes(text) : '';
    if (lost.some((value) => plain.includes(withoutEscapes(value)))) return SUPPRESSED;
    try {
      const parsed = JSON.parse(text);
      return callSecrets.length > 0 ? withoutCallSecretsInMeta(parsed, callSecrets) : parsed;
    } catch {
      return callSecrets.length > 0 ? withoutCallSecrets(text, callSecrets) : text;
    }
  }

  private commandsIn(event: StoredEvent, line: string): string[] {
    const events = this.deps.eventsInRecord?.(event, line) ?? [];
    const run = events.flatMap((read) =>
      read.kind === 'tool.called' && read.input.kind === 'command' ? [read.input.command] : [],
    );
    return [...run, ...commandsNamedIn(line)];
  }

  /**
   * One provider record can stand for several events: a tool call and the usage of the message it
   * was in, or two calls. The whole record is shown, so it is withheld when any of them is. The
   * record is read again for its events, and what was stored for each, or beside this one from the
   * same line, is asked too: a result does not say which file it came from, its stored event does.
   */
  private isWithheld(event: StoredEvent, line: string, before?: string): boolean {
    const { registry, eventsInRecord } = this.deps;
    const events = eventsInRecord?.(event, line) ?? [];
    // Codex says once for many records where it stands.
    const folder =
      events.find((read) => read.folder)?.folder ??
      (event.kind === 'session.updated' ? event.cwd : undefined) ??
      registry.summaryOf(event.sessionId)?.cwd;
    // A patch is one step with the name of its first file; the record holds them all.
    // Nobody can say what one that could not be read did with the files that it names.
    const isUnread = event.kind === 'ingest.warning';
    const isSensitive = () =>
      patchesSensitiveFile(line) ||
      recordsSensitiveCommand(line, before) ||
      hasDynamicPasswordCommand(line) ||
      (isUnread && isSensitiveUnread(line));
    if (inFolder(folder || undefined, isSensitive)) return true;
    const { ref } = event.source;
    const beside = registry
      .eventsAfter(event.sessionId, event.seq - 64, event.seq + 64, 128)
      .filter(
        (other) => other.source.ref?.path === ref?.path && other.source.ref?.line === ref?.line,
      );
    if (beside.some(isSuppressedRecord)) return true;
    // The notice that a command in the background ended can repeat the whole command.
    const call = /^(.*):(?:result|failed):final$/.exec(event.id)?.[1];
    const called = call && registry.eventById(event.sessionId, `${call}:call`);
    if (called && isSuppressedRecord(called)) return true;
    return events.some((read) => {
      const stored = registry.eventById(event.sessionId, read.id);
      return (
        isSuppressedRecord(redactEvent(read, createRedactor()).event) ||
        (stored !== undefined && isSuppressedRecord(stored))
      );
    });
  }
}

/** No record of a program names more, and the whole record is searched for each. */
const MOST_COMMANDS = 100;
/** A text as it stands in a record. */
const inText = (text: string) => JSON.stringify(text).slice(1, -1);
/** The same letters for a text that is quoted, however often and by whom. */
const withoutEscapes = (text: string) =>
  text
    .replace(/(?<!\\)\\+u([\da-f]{4})/gi, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    )
    .replaceAll('\\', '');

/** No path is longer, and what is counts as a sensitive one. */
const isSensitiveName = (text: string) => text.length <= 4096 && isSensitivePath(text);
const isSensitiveUnread = (line: string) =>
  line.split('"').some(isSensitiveName) ||
  line
    .replaceAll('\\"', '"')
    .replaceAll('\\/', '/')
    .replace(/\\u002f/gi, '/')
    .split(/["'`\s,:{}[\]()<>|;&=#?]+/)
    .some(isSensitiveName);

interface CallSecret {
  secret: string;
  placeholder: string;
}

const CALL_WORD_CHAR = /[\p{L}\p{N}_-]/u;

function withoutCallSecrets(text: string, secrets: readonly CallSecret[]): string {
  let out = text;
  for (const { secret, placeholder } of secrets) {
    if (!secret) continue;
    let next = '';
    let from = 0;
    for (let at = out.indexOf(secret, from); at >= 0; at = out.indexOf(secret, from)) {
      const before = at > 0 ? (out[at - 1] ?? '') : '';
      const after = out[at + secret.length] ?? '';
      if (!CALL_WORD_CHAR.test(before) && !CALL_WORD_CHAR.test(after)) {
        next += out.slice(from, at) + placeholder;
      } else {
        next += out.slice(from, at + secret.length);
      }
      from = at + secret.length;
    }
    if (from > 0) out = next + out.slice(from);
  }
  return out;
}

function withoutCallSecretsInMeta(value: unknown, secrets: readonly CallSecret[]): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutCallSecretsInMeta(item, secrets));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      typeof inner === 'string' && (key === 'description' || key === 'title')
        ? withoutCallSecrets(inner, secrets)
        : withoutCallSecretsInMeta(inner, secrets),
    ]),
  );
}

const ENV_REF = /^(?:process\.)?env(?:\.[A-Za-z_]\w*|\[["'][A-Za-z_]\w*["']\])$/;
const ENV_ASSIGNED =
  /\benv\s*=(?!=)(?!\s*process\.env\b)|\bfor\s*(?:await\s*)?\(\s*(?:(?:const|let|var)\s+)?env\s+(?:of|in)\b|\b(?:const|let|var)\s*(?:\{[^{}=;\n]{0,128}|\[[^\]=;\n]{0,128})\benv\b(?!\s*:)|\benv\s*=>|\bfunction\b[^{;\n]{0,64}\([^);\n]{0,128}\benv\b|[(,]\s*env\s*(?:,\s*[^);\n]{0,128})?\)\s*=>/;
const CONSOLE_LOG_OPEN = /(?:^|[^\w.$])console\.(?:log|info|warn|error|debug)\s*\(\s*$/;
const ASSIGN_TARGET = /(?:^|[^=!<>+\-*/%&|^~.\w$])([A-Za-z_$][\w$]*)\s*(\+?=)\s*(?:\(\s*)*$/;
const NO_FLAG_PREFIX = /(?:^|[\s;|&(])--no-[\w.-]*=$/i;
const DYNAMIC_TOKEN = 'SalidiumJsArg0';
const MAX_TRACKED_VARS = 64;
const MAX_VAR_LENGTH = 8_192;
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'yield',
  'await',
  'in',
  'instanceof',
  'new',
  'of',
  'else',
  'do',
]);
const CONDITIONAL_KEYWORDS = new Set(['if', 'for', 'while', 'with']);

interface TrackedVar {
  parts: string[];
  dynamic: Array<[number, number]>;
  length: number;
  appended: boolean;
}

const assignmentTarget = (
  script: string,
  pos: number,
): { name: string; op: '=' | '+=' } | undefined => {
  const match = ASSIGN_TARGET.exec(script.slice(Math.max(0, pos - 80), pos));
  if (!match?.[1] || (match[2] !== '=' && match[2] !== '+=')) return undefined;
  return { name: match[1], op: match[2] };
};

const isConsoleLogArg = (script: string, pos: number): boolean =>
  CONSOLE_LOG_OPEN.test(script.slice(Math.max(0, pos - 64), pos));

const hasSecretOverlap = (text: string, dynamic: Array<[number, number]>): boolean => {
  if (dynamic.length === 0) return false;
  const { findings } = createRedactor(0, new KnownValues()).redactCommand(text);
  let d = 0;
  for (const { ruleId, from, to } of findings) {
    while (d < dynamic.length && (dynamic[d]?.[1] ?? 0) <= from) d++;
    const span = dynamic[d];
    if (!span || span[0] >= to) continue;
    if (ruleId === 'generic-secret' || ruleId === 'known-value') {
      const before = text.slice(Math.max(0, from - 64), from);
      if (NO_FLAG_PREFIX.test(before)) continue;
    }
    return true;
  }
  return false;
};

/**
 * Whether a Codex `custom_tool_call` JS script builds a password-giving command using a JS
 * variable, template interpolation, string concatenation, array join, or `+=` accumulation
 * (without trying to execute the script).
 */
function hasDynamicPasswordCommand(line: string): boolean {
  if (!line.includes('"custom_tool_call"')) return false;
  let script = '';
  try {
    const parsed = JSON.parse(line) as {
      payload?: { type?: unknown; name?: unknown; input?: unknown };
    } | null;
    if (parsed?.payload?.type !== 'custom_tool_call') return false;
    if (parsed.payload.name === 'apply_patch' || typeof parsed.payload.input !== 'string')
      return false;
    script = parsed.payload.input;
  } catch {
    return false;
  }
  const envBound = ENV_ASSIGNED.test(script);
  const isEnvRef = (expr: string): boolean =>
    ENV_REF.test(expr) && (!envBound || expr.startsWith('process.'));
  const vars = new Map<string, TrackedVar>();
  const setVar = (name: string, text: string, dynamic: Array<[number, number]>): boolean => {
    const prev = vars.get(name);
    if (prev?.appended && hasSecretOverlap(prev.parts.join(''), prev.dynamic)) return true;
    vars.delete(name);
    if (vars.size >= MAX_TRACKED_VARS) {
      const oldest = vars.keys().next().value;
      if (oldest !== undefined) {
        const evicted = vars.get(oldest);
        if (evicted?.appended && hasSecretOverlap(evicted.parts.join(''), evicted.dynamic))
          return true;
        vars.delete(oldest);
      }
    }
    vars.set(name, { parts: [text], dynamic: [...dynamic], length: text.length, appended: false });
    return false;
  };
  const appendVar = (
    name: string,
    text: string,
    isWholeDynamic: boolean,
    innerDynamic: Array<[number, number]> = [],
  ): void => {
    const entry = vars.get(name);
    if (!entry || entry.length + text.length > MAX_VAR_LENGTH) return;
    const start = entry.length;
    entry.parts.push(text);
    if (isWholeDynamic) entry.dynamic.push([start, start + text.length]);
    else for (const [a, b] of innerDynamic) entry.dynamic.push([start + a, start + b]);
    entry.length += text.length;
    entry.appended = true;
  };

  let i = 0;
  let canDivide = false;
  let lastWord = '';
  const parenCond: boolean[] = [];
  const readLiteral = (): { text: string; dynamic: Array<[number, number]> } => {
    const quote = script[i++] ?? '';
    let out = '';
    const dynamic: Array<[number, number]> = [];
    while (i < script.length) {
      const ch = script[i++] ?? '';
      if (ch === '\\' && i < script.length) {
        const next = script[i++] ?? '';
        out += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
        continue;
      }
      if (ch === quote) break;
      if (quote === '`' && ch === '$' && script[i] === '{') {
        i++;
        const startExpr = i;
        let depth = 1;
        while (i < script.length && depth > 0) {
          const inner = script[i++] ?? '';
          if (inner === '{') depth++;
          else if (inner === '}') depth--;
        }
        const expr = script.slice(startExpr, Math.max(startExpr, i - 1)).trim();
        if (isEnvRef(expr)) {
          out += '$ENV';
        } else {
          dynamic.push([out.length, out.length + DYNAMIC_TOKEN.length]);
          out += DYNAMIC_TOKEN;
        }
        continue;
      }
      out += ch;
    }
    return { text: out, dynamic };
  };

  const tryReadJoinedArray = (): { text: string; dynamic: Array<[number, number]> } | undefined => {
    let k = i + 1;
    const items: Array<{ text: string; isDynamic: boolean; dynamic: Array<[number, number]> }> = [];
    let closed = false;
    while (k < script.length) {
      while (k < script.length && /\s/.test(script[k] ?? '')) k++;
      if (script[k] === ']') {
        k++;
        closed = true;
        break;
      }
      const elemStart = k;
      let opens = 0;
      while (script[k] === '(') {
        opens++;
        k++;
        while (k < script.length && /\s/.test(script[k] ?? '')) k++;
      }
      const cur = script[k] ?? '';
      if (cur === "'" || cur === '"' || cur === '`') {
        i = k;
        const part = readLiteral();
        k = i;
        while (opens > 0) {
          while (k < script.length && /\s/.test(script[k] ?? '')) k++;
          if (script[k] !== ')') break;
          k++;
          opens--;
        }
        while (k < script.length && /\s/.test(script[k] ?? '')) k++;
        if (script[k] === '+') {
          i = elemStart;
          return undefined;
        }
        items.push({ text: part.text, isDynamic: items.length > 0, dynamic: part.dynamic });
      } else if (/[A-Za-z_$]/.test(cur)) {
        const idStart = k;
        while (k < script.length && /[A-Za-z0-9_$.]/.test(script[k] ?? '')) k++;
        const expr = script.slice(idStart, k);
        if (isEnvRef(expr)) items.push({ text: '$ENV', isDynamic: false, dynamic: [] });
        else
          items.push({
            text: DYNAMIC_TOKEN,
            isDynamic: true,
            dynamic: [[0, DYNAMIC_TOKEN.length]],
          });
        while (opens > 0) {
          while (k < script.length && /\s/.test(script[k] ?? '')) k++;
          if (script[k] !== ')') break;
          k++;
          opens--;
        }
        while (k < script.length && /\s/.test(script[k] ?? '')) k++;
      } else {
        i = k;
        return undefined;
      }
      if (script[k] === ',') {
        k++;
        continue;
      }
      if (script[k] === ']') {
        k++;
        closed = true;
        break;
      }
      i = k;
      return undefined;
    }
    if (!closed) {
      i = k;
      return undefined;
    }
    i = k;
    let j = i;
    while (j < script.length && /\s/.test(script[j] ?? '')) j++;
    if (!script.startsWith('.join', j)) return undefined;
    j += 5;
    while (j < script.length && /\s/.test(script[j] ?? '')) j++;
    if (script[j] !== '(') return undefined;
    j++;
    while (j < script.length && /\s/.test(script[j] ?? '')) j++;
    let sep = ',';
    const q = script[j] ?? '';
    if (q === "'" || q === '"' || q === '`') {
      i = j;
      sep = readLiteral().text;
      j = i;
      while (j < script.length && /\s/.test(script[j] ?? '')) j++;
    }
    if (script[j] !== ')') {
      i = j;
      return undefined;
    }
    i = j + 1;
    let text = '';
    const dynamic: Array<[number, number]> = [];
    for (const [idx, item] of items.entries()) {
      if (idx > 0) text += sep;
      const start = text.length;
      text += item.text;
      if (item.isDynamic) dynamic.push([start, start + item.text.length]);
      else for (const [a, b] of item.dynamic) dynamic.push([start + a, start + b]);
    }
    return { text, dynamic };
  };

  const readPlusChain = (
    initialText: string,
    initialDynamic: Array<[number, number]>,
    initialEnvTail = false,
  ): { text: string; dynamic: Array<[number, number]>; hasConcat: boolean } => {
    let combined = initialText;
    const dynamic = [...initialDynamic];
    let hasConcat = false;
    let envTail = initialEnvTail;
    for (;;) {
      let j = i;
      while (j < script.length && /\s/.test(script[j] ?? '')) j++;
      if (script[j] !== '+') break;
      j++;
      while (j < script.length && /\s/.test(script[j] ?? '')) j++;
      i = j;
      let opens = 0;
      while (script[i] === '(') {
        opens++;
        i++;
        while (i < script.length && /\s/.test(script[i] ?? '')) i++;
      }
      const next = script[i] ?? '';
      if (next === "'" || next === '"' || next === '`') {
        const part = readLiteral();
        if (part.text.length > 0) {
          if (envTail && !/^[\s;|&)'"]/.test(part.text)) combined = combined.slice(0, -4);
          envTail = false;
        }
        const start = combined.length;
        combined += part.text;
        dynamic.push([start, start + part.text.length]);
        hasConcat = true;
      } else if (/[A-Za-z_$]/.test(next)) {
        const idStart = i;
        while (i < script.length && /[A-Za-z0-9_$.]/.test(script[i] ?? '')) i++;
        const expr = script.slice(idStart, i);
        if (isEnvRef(expr)) {
          combined += '$ENV';
          envTail = true;
        } else {
          if (envTail) combined = combined.slice(0, -4);
          dynamic.push([combined.length, combined.length + DYNAMIC_TOKEN.length]);
          combined += DYNAMIC_TOKEN;
          envTail = false;
        }
        hasConcat = true;
      } else break;
      while (opens > 0) {
        let k = i;
        while (k < script.length && /\s/.test(script[k] ?? '')) k++;
        if (script[k] !== ')') break;
        i = k + 1;
        opens--;
      }
    }
    return { text: combined, dynamic, hasConcat };
  };

  while (i < script.length) {
    const ch = script[i] ?? '';
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && script[i + 1] === '/') {
      const nl = script.indexOf('\n', i + 2);
      i = nl < 0 ? script.length : nl + 1;
      continue;
    }
    if (ch === '/' && script[i + 1] === '*') {
      const end = script.indexOf('*/', i + 2);
      i = end < 0 ? script.length : end + 2;
      continue;
    }
    if (ch === '/') {
      i++;
      if (!canDivide) {
        let inClass = false;
        while (i < script.length) {
          const inner = script[i++] ?? '';
          if (inner === '\\') {
            if (i < script.length) i++;
          } else if (inner === '[') {
            inClass = true;
          } else if (inner === ']') {
            inClass = false;
          } else if (inner === '/' && !inClass) {
            while (i < script.length && /[a-z]/i.test(script[i] ?? '')) i++;
            break;
          } else if (inner === '\n' || inner === '\r') {
            break;
          }
        }
        canDivide = true;
      } else {
        canDivide = false;
      }
      lastWord = '';
      continue;
    }
    if (ch === '[') {
      const arrayStart = i;
      const joined = tryReadJoinedArray();
      if (joined) {
        if (!isConsoleLogArg(script, arrayStart) && hasSecretOverlap(joined.text, joined.dynamic))
          return true;
        canDivide = true;
      } else {
        canDivide = false;
      }
      lastWord = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const litStart = i;
      const target = assignmentTarget(script, litStart);
      const first = readLiteral();
      const { text: combined, dynamic, hasConcat } = readPlusChain(first.text, first.dynamic);
      if (target?.op === '=') {
        if (setVar(target.name, combined, dynamic)) return true;
      } else if (target?.op === '+=') {
        appendVar(target.name, combined, !hasConcat && dynamic.length === 0, dynamic);
      }
      if (!isConsoleLogArg(script, litStart) && hasSecretOverlap(combined, dynamic)) return true;
      canDivide = true;
      lastWord = '';
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < script.length && /[0-9._a-zA-Z]/.test(script[i] ?? '')) i++;
      canDivide = true;
      lastWord = '';
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const idStart = i;
      while (i < script.length && /[A-Za-z0-9_$]/.test(script[i] ?? '')) i++;
      const word = script.slice(idStart, i);
      const isProp = script[idStart - 1] === '.';
      const target = assignmentTarget(script, idStart);
      if (target?.op === '+=') {
        while (script[i] === '.' && /[A-Za-z_$]/.test(script[i + 1] ?? '')) {
          i++;
          while (i < script.length && /[A-Za-z0-9_$]/.test(script[i] ?? '')) i++;
        }
        const expr = script.slice(idStart, i);
        const envRef = isEnvRef(expr);
        if (envRef) {
          const chain = readPlusChain('$ENV', [], true);
          appendVar(target.name, chain.text, false, chain.dynamic);
        } else {
          appendVar(target.name, DYNAMIC_TOKEN, true);
        }
      }
      canDivide = isProp || !REGEX_PRECEDING_KEYWORDS.has(word);
      lastWord = isProp ? '' : word;
      continue;
    }
    if (ch === '(') {
      parenCond.push(CONDITIONAL_KEYWORDS.has(lastWord));
      canDivide = false;
    } else if (ch === ')') {
      canDivide = !(parenCond.pop() ?? false);
    } else {
      canDivide = ch === ']';
    }
    lastWord = '';
    i++;
  }
  for (const entry of vars.values()) {
    if (entry.appended && hasSecretOverlap(entry.parts.join(''), entry.dynamic)) return true;
  }
  return false;
}

/** What was asked or reported. */
const textOf = (event: StoredEvent) =>
  (event.kind === 'turn.started' ? event.prompt : 'lastMessage' in event && event.lastMessage) ||
  '';

/** The same, as both accounts have it. */
const wordsOf = (event: StoredEvent) =>
  event.kind === 'turn.started' ? askedWords(event.prompt) : unnumbered(textOf(event)).trim();

/** So much of the begin or of the end has to be the same in a request of the same turn. */
const SAME_LETTERS = 200;

/** Whether only one of two accounts hides what the other shows. */
const isOneText = (a: string, b: string) => joinedWords(a, b, true) !== undefined;

/** What an entry hides of the words that another account of it shows. */
const hiddenIn = (asked: StoredEvent, words: string) => valuesIn(textOf(asked), words, true) ?? [];

/** What the record tells in place of a hook, which can have come when more was known to be secret. */
function withTheSameHidden(told: StoredEvent, asked: StoredEvent): StoredEvent {
  const text = withoutValues(textOf(told), hiddenIn(asked, textOf(told)));
  if (text === textOf(told)) return told;
  return told.kind === 'turn.started'
    ? { ...told, prompt: text }
    : ({ ...told, lastMessage: text } as StoredEvent);
}

function recordHash(line: string): string {
  return `sha256:${createHash('sha256').update(line).digest('hex')}`;
}

function providerRecordId(line: string): string | undefined {
  try {
    const parsed = JSON.parse(line) as { uuid?: unknown; id?: unknown };
    return typeof parsed.uuid === 'string'
      ? parsed.uuid
      : typeof parsed.id === 'string'
        ? parsed.id
        : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The ingest layer structurally suppresses reads of credential files and env dumps; the raw
 * drill-through must not reopen them from disk. Regex redaction alone cannot cover a whole .env.
 */
function isSuppressedRecord(event: CanonicalEvent): boolean {
  // Whatever ingest withheld, in any field: a command that writes `.env`, a failed edit of it.
  const words = JSON.stringify(event);
  if (MARKS.some((mark) => words.includes(mark))) return true;
  if (event.kind === 'tool.called') {
    const i = event.input;
    if (
      (i.kind === 'fileRead' || i.kind === 'fileWrite' || i.kind === 'fileEdit') &&
      isSensitivePath(i.path)
    )
      return true;
    if (i.kind === 'command')
      return inFolderOf(i, undefined, () => isCredentialDumpCommand(i.command));
    if (i.kind === 'other' && i.sensitive) return true;
    if (i.kind === 'mcp' && isSensitiveMcpFileRead(i)) return true;
    if (i.kind !== 'search' || i.path === undefined) return false;
    return isSensitivePath(i.path) || searchesSensitiveTree(i, event.toolName);
  }
  if (event.kind === 'tool.completed') {
    const r = event.result;
    if (r.kind === 'fileRead' && (r.suppressed || isSensitivePath(r.path))) return true;
    if (r.kind !== 'fileChanges') return false;
    return r.changes.some(
      (c) => isSensitivePath(c.path) || (c.movedFrom !== undefined && isSensitivePath(c.movedFrom)),
    );
  }
  return false;
}

/** An adapter stores a request up to this length whole. */
const WHOLE_REQUEST = 5_000;
/** One of these stands in every record that can hold a request. */
const REQUESTS = ['"user"', '"user_message"', '"UserMessage"', '"queued_command"'];
/** A program can write a request down a moment before its hook has arrived, and not much earlier. */
const BEFORE_HOOK_MS = 5_000;

/** A record with its place, as it stood there when it was found. */
interface FoundRecord {
  path: string;
  line: number;
  record: string;
  /** The request in it. */
  words: string;
}

/**
 * Where a request stands in the files of its session. A request that a hook delivered was stored at
 * once, without its line, and a long one without its middle. The record of the program has all of
 * it: it is known by its turn, and by how it begins and ends. Where a program names no turn in the
 * record, the same words nearest in time are taken, and none of an earlier request: that one can
 * differ in the part that the stored request lacks. For the same reason a request whose hook named
 * no turn is not looked for among records that name theirs.
 */
export async function findRequest(
  event: StoredEvent,
  paths: readonly string[],
  eventsIn: EventsInRecord,
): Promise<FoundRecord | undefined> {
  if (event.kind !== 'turn.started' || !event.promptTruncated || !event.prompt) return undefined;
  const { prompt: asked, turnId } = event;
  const redactor = createRedactor();
  let nearest: (FoundRecord & { away: number }) | undefined;
  for (const path of paths)
    for await (const { line, bytes } of longLines(path)) {
      // Most of a file is what the agent wrote and what tools gave back. That is not parsed here. In
      // a request that quotes these names a backslash stands before the quotation marks.
      if (!REQUESTS.some((name) => bytes.includes(name)) || bytes.includes('"toolUseResult"'))
        continue;
      const source = { ...event.source, ref: { path, line } };
      const record = bytes.toString('utf8');
      for (const read of eventsIn({ ...event, source }, record)) {
        if (read.kind !== 'turn.started') continue;
        const { event: found } = redactEvent(read, redactor);
        const words = (found.kind === 'turn.started' && found.prompt) || '';
        // The rules for secrets can have changed since, and then not every letter is the same.
        const isSimilar =
          words.slice(0, SAME_LETTERS) === asked.slice(0, SAME_LETTERS) ||
          words.slice(-SAME_LETTERS) === asked.slice(-SAME_LETTERS) ||
          isOneText(words, asked);
        if (read.turnId === turnId && isSimilar) return { path, line, record, words };
        // The parser names a turn after the line when the record names none.
        if (read.turnId !== `line${line}`) continue;
        if (words !== asked && !isOneText(words, asked)) continue;
        const later = Date.parse(read.ts) - Date.parse(event.ts);
        const away = Math.abs(later);
        if (later >= -BEFORE_HOOK_MS && away < (nearest?.away ?? Number.POSITIVE_INFINITY))
          nearest = { path, line, record, words, away };
      }
    }
  if (!nearest) return undefined;
  const { away: _, ...found } = nearest;
  return found;
}

/** The lines that are long enough for a cut request, and not too long to be read, counted from 0. */
async function* longLines(path: string): AsyncGenerator<{ line: number; bytes: Buffer }> {
  let line = 0;
  let size = 0;
  let parts: Buffer[] = [];
  const whole = () =>
    size > WHOLE_REQUEST && size <= MAX_INGEST_PAYLOAD_BYTES ? Buffer.concat(parts) : undefined;
  try {
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      for (let start = 0; start <= chunk.length; ) {
        const newline = chunk.indexOf(0x0a, start);
        const piece = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        size += piece.length;
        if (size <= MAX_INGEST_PAYLOAD_BYTES) parts.push(piece);
        else parts = [];
        if (newline < 0) break;
        const bytes = whole();
        if (bytes) yield { line, bytes };
        line += 1;
        size = 0;
        parts = [];
        start = newline + 1;
      }
    }
  } catch (error) {
    // The program removed its file, or it cannot be read: then the request is not found in it.
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    return;
  }
  const bytes = whole();
  if (bytes) yield { line, bytes };
}

/**
 * Reads the Nth `\n`-delimited line (same splitting as the tailer, so line numbers agree) without
 * buffering preceding records and with the same hostile-record ceiling as ingest.
 */
function readLine(
  path: string,
  lineNo: number,
  limit: number,
): Promise<{ line?: string; oversized?: true }> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path);
    let current = 0;
    let size = 0;
    const parts: Buffer[] = [];
    let settled = false;
    const finish = (result: { line?: string; oversized?: true }) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(result);
    };
    stream.on('data', (chunk: Buffer | string) => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      let start = 0;
      while (start < data.length) {
        const nl = data.indexOf(0x0a, start);
        const end = nl === -1 ? data.length : nl;
        if (current === lineNo && end > start) {
          const piece = data.subarray(start, end);
          size += piece.length;
          if (size > limit) {
            finish({ oversized: true });
            return;
          }
          parts.push(Buffer.from(piece));
        }
        if (nl === -1) return;
        if (current === lineNo) {
          finish({ line: Buffer.concat(parts, size).toString('utf8') });
          return;
        }
        current++;
        start = nl + 1;
      }
    });
    stream.on('end', () => {
      if (settled) return;
      resolve(
        current === lineNo && size ? { line: Buffer.concat(parts, size).toString('utf8') } : {},
      );
    });
    stream.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}
