import type { CanonicalEvent, FileChange, ToolInput } from '@salidium/protocol';
import { ENDS_IN_PLACEHOLDER, type RedactionResult, type Redactor } from './redactText.ts';
import {
  isCredentialDumpCommand,
  isSensitiveMcpFileRead,
  isSensitivePath,
  namesSensitiveMcpFile,
  SUPPRESSED,
} from './sensitivePaths.ts';
import { commandEnds, patchesSensitiveFile, withoutSensitiveWrites } from './sensitiveWrites.ts';

export interface RedactionContext {
  /** Resolves the command string for a call id (tool.completed does not carry it). */
  commandForCall?: (callId: string) => string | undefined;
  /** Resolves the original input when a generic result needs call-aware structural suppression. */
  inputForCall?: (callId: string) => ToolInput | undefined;
}

/**
 * Whether a call touches a sensitive file, whatever shape its result takes: a native read, an MCP
 * filesystem read, a search inside one (Grep over `.env` returns its lines), or a change, whose
 * failure quotes the lines it looked for.
 */
function touchesSensitiveFile(input: ToolInput | undefined): boolean {
  if (input?.kind === 'other') return input.sensitive === true;
  if (input?.kind === 'mcp') return isSensitiveMcpFileRead(input) || namesSensitiveMcpFile(input);
  if (
    input?.kind === 'fileRead' ||
    input?.kind === 'fileEdit' ||
    input?.kind === 'fileWrite' ||
    input?.kind === 'search'
  )
    return input.path !== undefined && isSensitivePath(input.path);
  return false;
}

/**
 * The title of a command is the start of its first line, which can hold a text without the file it
 * is written into. So it is made again from the whole command, where that is known.
 */
function commandTitle(title: string, command?: string): string {
  const shown = /^Run: (.*)$/s.exec(title)?.[1];
  if (shown === undefined) return title;
  const kept = withoutSensitiveWrites(command ?? shown);
  if (kept === (command ?? shown)) return title;
  const line = kept.split('\n')[0] ?? '';
  return `Run: ${line.length > 120 ? `${line.slice(0, 119)}…` : line}`;
}

const ESCAPED = { apos: "'", lt: '<', gt: '>', quot: '"', amp: '&' };

/**
 * The notice that a command in the background ended can repeat the whole command. Older versions
 * stored it as a request of the person, so what the command wrote into a sensitive file stands there.
 */
function withoutNotedWrites(prompt: string): string {
  return prompt.replace(
    /(<summary>Background command ")([\s\S]*?)(?=" (?:completed|failed|was)|<\/summary>|$)/g,
    (whole, start: string, said: string) => {
      const command = said.replace(
        /&(lt|gt|quot|apos|amp);/g,
        (_, name: keyof typeof ESCAPED) => ESCAPED[name],
      );
      return withoutSensitiveWrites(command) === command ? whole : `${start}${SUPPRESSED}`;
    },
  );
}

const MAX_ENDS = 20;

/**
 * A command as it is stored. What it printed is judged by this text, also later, so a secret in it
 * must not take the next command with it, as in `TOKEN=abc&&cat .env`. Then what stands after the
 * end of a command for the shell is put back, and nothing else: a key has lines, and a password may
 * hold a `;`.
 */
function storedCommand(command: string, redactor: Redactor): RedactionResult {
  const kept = withoutSensitiveWrites(command);
  const stored = redactor.redact(kept);
  const { text, findings } = stored;
  if (text === kept || isCredentialDumpCommand(text) || !isCredentialDumpCommand(kept))
    return stored;
  for (const at of commandEnds(kept).slice(-MAX_ENDS).reverse()) {
    const found = findings.find(({ from, to }) => from < at && at < to);
    if (!found) continue;
    const { start, end, from, to } = found;
    // What was redacted before stays as it is.
    const before = kept.slice(from, at);
    const known = ENDS_IN_PLACEHOLDER.test(before);
    const hidden = known ? before : text.slice(start, end);
    const whole = `${text.slice(0, start)}${hidden}${kept.slice(at, to)}${text.slice(end)}`;
    if (isCredentialDumpCommand(whole))
      return { text: whole, findings: known ? findings.filter((one) => one !== found) : findings };
  }
  return { text: `cat '${SUPPRESSED}/.env'; ${text}`, findings };
}

/**
 * Versions up to 0.9.0 took the reader of a file away with a secret before it, so that
 * `TOKEN=x&&cat .env` stands as `TOKEN=[SECRET#1] .env` in an old session.
 */
function lostItsReader(command: string): boolean {
  return [...command.matchAll(/\w=\S*\[[A-Z_]+#\d+\]['"]?[ \t]+([^\s;&|]+)/g)].some(([, file]) =>
    isSensitivePath(file ?? ''),
  );
}

/** Whether a script reads a sensitive file, or writes one, by its commands and texts. */
function touchesSensitiveText(text: string): boolean {
  return (
    isSensitivePath(text) ||
    isCredentialDumpCommand(text) ||
    patchesSensitiveFile(text) ||
    withoutSensitiveWrites(text) !== text
  );
}

/** Ids that versions up to 0.9.0 made of the words of an item, often lowercased. */
const WORDS_AS_ID = /^(?:todo:|plan:|task-)(?![0-9a-f]{16}(?:#\d+)?$)/;

/**
 * An id made from text, or given by a provider, can hold a secret. It is replaced whole, by a value
 * that is the same for the same id, since an id is what ties one update of a plan to the next.
 */
function withoutSecret(id: string, redact: (text: string) => string): string {
  if (!WORDS_AS_ID.test(id) && redact(id) === id) return id;
  let hash = 0xcbf29ce484222325n;
  for (const unit of id)
    hash = ((hash ^ BigInt(unit.codePointAt(0) ?? 0)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return `redacted:${hash.toString(16)}`;
}

/**
 * Applies redaction to every free-text field of an event, and structural suppression to reads
 * or dumps of sensitive files. Returns the (possibly new) event and the number of findings.
 * Never modifies the caller's object.
 */
export function redactEvent(
  event: CanonicalEvent,
  redactor: Redactor,
  context: RedactionContext = {},
): { event: CanonicalEvent; findings: number } {
  let findings = 0;
  const r = (s: string): string => {
    const out = redactor.redact(s);
    findings += out.findings.length;
    return out.text;
  };
  // A hunk is one text, read without the mark that opens each of its lines.
  const hunk = (lines: string[]): string[] => {
    const marks = lines.map((line) => /^[ +-]/.exec(line)?.[0] ?? '');
    const out = redactor.redactLines(lines.map((line, i) => line.slice(marks[i]?.length)));
    findings += out.findings;
    return out.lines.map((line, i) => `${marks[i]}${line}`);
  };
  const withoutHunks = (list: FileChange[]) => list.map((c) => ({ ...c, hunks: undefined }));
  // A file moved out of a sensitive path carries that file's contents in its hunks.
  const changes = (list: FileChange[]): FileChange[] =>
    list.map((c) =>
      isSensitivePath(c.path) || (c.movedFrom !== undefined && isSensitivePath(c.movedFrom))
        ? { ...c, hunks: undefined }
        : c.hunks
          ? { ...c, hunks: c.hunks.map((h) => ({ ...h, lines: hunk(h.lines) })) }
          : c,
    );
  const opt = (s: string | undefined): string | undefined => (s === undefined ? undefined : r(s));

  switch (event.kind) {
    case 'turn.started':
      return { event: { ...event, prompt: r(withoutNotedWrites(event.prompt)) }, findings };
    case 'turn.ended':
      return {
        event: { ...event, lastMessage: opt(event.lastMessage), error: opt(event.error) },
        findings,
      };
    case 'agent.message':
      return { event: { ...event, text: r(event.text) }, findings };
    case 'tool.called': {
      const input = event.input;
      const title = r(
        commandTitle(event.title, input.kind === 'command' ? input.command : undefined),
      );
      switch (input.kind) {
        case 'command': {
          const stored = storedCommand(input.command, redactor);
          findings += stored.findings.length;
          const description = opt(input.description);
          return {
            event: {
              ...event,
              title,
              input: {
                ...input,
                command: stored.text,
                description,
              },
            },
            findings,
          };
        }
        case 'mcp':
          return {
            event: {
              ...event,
              title,
              input: {
                ...input,
                ...(input.pathArgs ? { pathArgs: input.pathArgs.map(r) } : {}),
                argsExcerpt:
                  input.argsExcerpt !== undefined && namesSensitiveMcpFile(input)
                    ? SUPPRESSED
                    : opt(input.argsExcerpt),
              },
            },
            findings,
          };
        case 'question':
          return {
            event: { ...event, title, input: { ...input, questions: input.questions.map(r) } },
            findings,
          };
        case 'webFetch':
        case 'webSearch':
          return {
            event: { ...event, title, input: { ...input, target: r(input.target) } },
            findings,
          };
        case 'search':
          return {
            event: {
              ...event,
              title,
              input: {
                ...input,
                query: r(input.query),
                ...(input.path !== undefined ? { path: r(input.path) } : {}),
              },
            },
            findings,
          };
        case 'subagent':
          return {
            event: { ...event, title, input: { ...input, description: opt(input.description) } },
            findings,
          };
        case 'other': {
          const { scriptTexts, ...kept } = input;
          const sensitive = input.sensitive || scriptTexts?.some(touchesSensitiveText);
          return {
            event: { ...event, title, input: { ...kept, ...(sensitive ? { sensitive } : {}) } },
            findings,
          };
        }
        default:
          return { event: { ...event, title }, findings };
      }
    }
    case 'tool.completed': {
      const result = event.result;
      switch (result.kind) {
        case 'command': {
          const command = context.commandForCall?.(event.callId);
          // A result can be delivered before, or without, the call it belongs to. Then nobody can
          // say what the command printed.
          const dump =
            command === undefined
              ? event.source.channel === 'hook'
              : isCredentialDumpCommand(command) || lostItsReader(command);
          const outputExcerpt = dump ? SUPPRESSED : r(result.outputExcerpt);
          const { changed } = result;
          const kept = changed && {
            changed: {
              ...changed,
              files: changes(dump ? withoutHunks(changed.files) : changed.files),
            },
          };
          return { event: { ...event, result: { ...result, outputExcerpt, ...kept } }, findings };
        }
        case 'fileChanges':
          return {
            event: {
              ...event,
              result: {
                ...result,
                changes: changes(result.changes),
              },
            },
            findings,
          };
        case 'fileRead':
          return {
            event: {
              ...event,
              result: { ...result, suppressed: result.suppressed || isSensitivePath(result.path) },
            },
            findings,
          };
        case 'subagent':
          return {
            event: { ...event, result: { ...result, summaryExcerpt: opt(result.summaryExcerpt) } },
            findings,
          };
        case 'generic': {
          const input = context.inputForCall?.(event.callId);
          if (touchesSensitiveFile(input)) {
            return {
              event: { ...event, result: { ...result, excerpt: SUPPRESSED } },
              findings,
            };
          }
          return {
            event: { ...event, result: { ...result, excerpt: opt(result.excerpt) } },
            findings,
          };
        }
        default:
          return { event, findings };
      }
    }
    case 'tool.failed': {
      // A failure keeps the output before it: `cat .env; exit 1` fails with the file in it.
      const command = context.commandForCall?.(event.callId);
      const input = context.inputForCall?.(event.callId);
      if (
        (command !== undefined && (isCredentialDumpCommand(command) || lostItsReader(command))) ||
        touchesSensitiveFile(input) ||
        (command === undefined && input === undefined && event.source.channel === 'hook')
      )
        return { event: { ...event, errorExcerpt: SUPPRESSED }, findings };
      return { event: { ...event, errorExcerpt: r(event.errorExcerpt) }, findings };
    }
    case 'subagent.started':
      return { event: { ...event, description: opt(event.description) }, findings };
    case 'subagent.ended':
      return { event: { ...event, lastMessage: opt(event.lastMessage) }, findings };
    case 'plan.updated':
      return {
        event: {
          ...event,
          items: event.items.map((i) => ({
            ...i,
            id: withoutSecret(i.id, r),
            text: r(i.text),
            activeForm: opt(i.activeForm),
          })),
          explanation: opt(event.explanation),
        },
        findings,
      };
    case 'session.started':
      return { event: { ...event, title: opt(event.title) }, findings };
    case 'session.updated':
      return { event: { ...event, title: opt(event.title) }, findings };
    case 'compaction':
      return { event: { ...event, summaryExcerpt: opt(event.summaryExcerpt) }, findings };
    case 'permission.requested': {
      const { command, ...kept } = event;
      return { event: { ...kept, summary: r(commandTitle(kept.summary, command)) }, findings };
    }
    case 'notification':
      return { event: { ...event, message: r(event.message) }, findings };
    case 'salidium.explanation':
      return {
        event: {
          ...event,
          model: r(event.model),
          what: {
            summary: r(event.what.summary),
            currently: event.what.currently === null ? null : r(event.what.currently),
          },
          why: {
            summary: r(event.why.summary),
            lanes: event.why.lanes.map((lane) => ({
              title: r(lane.title),
              steps: lane.steps.map(r),
            })),
            chain: event.why.chain.map(r),
          },
          how: {
            summary: r(event.how.summary),
            root: event.how.root === null ? null : r(event.how.root),
            steps: event.how.steps.map(r),
          },
          approachChange:
            event.approachChange === null
              ? null
              : {
                  from: r(event.approachChange.from),
                  fromSteps: event.approachChange.fromSteps.map(r),
                  why: r(event.approachChange.why),
                  to: r(event.approachChange.to),
                  toSteps: event.approachChange.toSteps.map(r),
                },
        },
        findings,
      };
    default:
      return { event, findings };
  }
}
