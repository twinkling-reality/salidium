import type { CanonicalEvent, ExitStatus, FileChange, ToolInput } from '@salidium/protocol';
import { wholePath } from '../shell/nativePath.ts';
import { withinSteps } from '../shell/readingSteps.ts';
import { factsOfCommand, resultReader, sameEnds, sameFacts } from './facts.ts';
import { runsOnSensitiveFile } from './givenCommands.ts';
import type { Redactor } from './redactText.ts';
import {
  inFolderOf,
  isCredentialDumpCommand,
  isSensitiveByItself,
  isSensitiveFileWord,
  isSensitiveMcpFileRead,
  isSensitivePath,
  namesSensitiveMcpFile,
  namesSensitiveTree,
  SUPPRESSED,
  tellsOfFiles,
  UNTOLD,
  wholeName,
  withoutTeedValues,
} from './sensitivePaths.ts';
import { commandEnds, withoutSensitiveWrites } from './sensitiveWrites.ts';
import { withStoredIds } from './stepIds.ts';
import { withoutProgramValues, withoutTypedCommand } from './typedCommands.ts';
import { withheld, withoutQuotedLines } from './withheldOutput.ts';
import { withoutWrittenValues } from './writtenValues.ts';

export interface RedactionContext {
  /** Resolves the command string for a call id (tool.completed does not carry it). */
  commandForCall?: (callId: string) => string | undefined;
  /** Resolves the original input when a generic result needs call-aware structural suppression. */
  inputForCall?: (callId: string) => ToolInput | undefined;
  /** The command as it ran, where the stored one has lost what it wrote into a sensitive file. */
  originalForCall?: (callId: string) => string | undefined;
  /** The command that was typed after `!` in the request before this one. */
  typedBefore?: string | undefined;
  /** Whether a call shows what another one printed that reads a sensitive file. */
  isWithheld?: (callId: string) => boolean;
}

const hidesArguments = (input: ToolInput & { kind: 'mcp' }): boolean =>
  namesSensitiveMcpFile(input) || runsOnSensitiveFile(input);

/**
 * Whether a call touches a sensitive file, whatever shape its result takes: a native read, an MCP
 * filesystem read or command, a search inside one (Grep over `.env` returns its lines), or a change, whose
 * failure quotes the lines it looked for.
 */
function touchesSensitiveFile(input: ToolInput | undefined): boolean {
  if (input?.kind === 'other') return input.sensitive === true;
  if (input?.kind === 'mcp') return isSensitiveMcpFileRead(input) || hidesArguments(input);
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
 * The path of a file, whole where only that says that it is a sensitive one. Whoever reads the event
 * later does not have to know from where it was named.
 */
function toldWhole(path: string): string {
  const whole = isSensitiveByItself(path) ? undefined : wholeName(path);
  return whole !== undefined && isSensitiveByItself(whole) ? whole : path;
}

/** Tools that find files by their names, and print no line of one. */
const LISTS_FILES = /^(?:glob|ls|list)$/i;
/** What a search prints that was only asked which files hold a word. */
const ONLY_FILES = /^(?:Found \d+ files?\b|No (?:files|matches) found)/;

/** Whether a search printed lines out of a folder where every file is sensitive. */
export const searchesSensitiveTree = (
  input: ToolInput | undefined,
  toolName: string,
  printed = '',
): boolean =>
  input?.kind === 'search' &&
  !LISTS_FILES.test(toolName) &&
  !ONLY_FILES.test(printed) &&
  isSensitiveFileWord(input.path || '.', namesSensitiveTree);

const MAX_SPLITS = 20;
/** A port with its path and quote, also behind the rest of an IPv6 address or a name with a default. */
const PORT =
  /^(?:(?:[\da-f:.]*\]|[-+=?][^\s}@]*\}):?)?(?:\d{1,5}|\$\w+|\$\{[^}]*\}|\$\(\([^)]*\)\))?(?:\/[^\s@"']*)?["']?$/i;
/** A setting for the next command that holds an `@`, and no more of the address before it. */
const SETS_ONE = /^[;&|(]+[A-Z_][A-Z\d_]+=(?:[^@\s]*:\/\/|[^@\s]*@(?![\w.-]+(?::\d|\/)))/;

const UNKNOWN: ExitStatus = { observation: 'unknown' };

const exitOf = (event: CanonicalEvent): ExitStatus =>
  (event.kind === 'tool.failed' && event.exit) ||
  (event.kind === 'tool.completed' && event.result.kind === 'command' && event.result.exit) ||
  UNKNOWN;

/**
 * Redacts each command of a text alone where a secret would take the start of the next one with it,
 * as in `TOKEN=abc&&npm test`. A key has lines, so nothing else is read apart. The password of an
 * address goes to its `@`, whatever sign it holds. Only a port ends before one, and since a password
 * can begin like a port, only where the next command is given a setting with an `@` in it, as in
 * `curl http://localhost:3000;MAIL=a@b npm test`.
 */
function redactApart(text: string, ends: number[], redactor: Redactor, depth = 0): string {
  const { text: hidden, findings } = redactor.redactCommand(text);
  const cuts = findings.flatMap(({ ruleId, from, to }) => {
    const end = ends.find((at) => from < at && at < to);
    if (end === undefined) return [];
    const isPort = PORT.test(text.slice(from, end)) && SETS_ONE.test(text.slice(end));
    return ruleId !== 'url-credentials' || isPort ? [end] : [];
  });
  if (cuts.length === 0 || depth > MAX_SPLITS) return hidden;
  return [0, ...cuts]
    .map((from, i) => {
      const to = cuts[i] ?? text.length;
      const inside = ends.filter((at) => from < at && at < to).map((at) => at - from);
      return redactApart(text.slice(from, to), inside, redactor, depth + 1);
    })
    .join('');
}

/** A shorter command can neither be nested too deep to be read, nor take long. */
const MAY_BE_TOO_MUCH = 1000;

/**
 * A command as it is stored. What it did and what it printed is judged by this text, also later, so
 * a secret in it must not take the next command with it.
 */
function storedCommand(whole: string, redactor: Redactor): Omit<StoredCommand, 'writes'> {
  const { writes, ...stored } = readCommand(whole, redactor);
  if (writes) redactor.known?.learnWritten(whole);
  return stored;
}

interface CallSecret {
  secret: string;
  placeholder: string;
}

const CALL_WORD_CHAR = /[\p{L}\p{N}_-]/u;

/** Replaces standalone repeats of a short secret given by this same command call. */
function withoutCallSecrets(text: string, secrets: readonly CallSecret[]): string {
  if (secrets.length === 0 || !text) return text;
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
        from = at + secret.length;
      } else {
        next += out.slice(from, at + secret.length);
        from = at + secret.length;
      }
    }
    if (from > 0) out = next + out.slice(from);
  }
  return out;
}

interface StoredCommand {
  text: string;
  findings: number;
  /** Whether it writes into a sensitive file. */
  writes: boolean;
  /** Passwords that `given-secret` found in this command, including ones under eight characters. */
  given: CallSecret[];
}

function readCommand(whole: string, redactor: Redactor): StoredCommand {
  try {
    return withinSteps(whole.length, () => {
      // What is stored is read again for each view of the session, so it has to be readable.
      if (whole.length > MAY_BE_TOO_MUCH) factsOfCommand(whole);
      const command = withoutSensitiveWrites(whole);
      return { ...withoutSecrets(whole, command, redactor), writes: command !== whole };
    });
  } catch {
    // It may hold a secret. The event stays, or the ones beside it would be lost with it.
    return { text: SUPPRESSED, findings: 0, writes: false, given: [] };
  }
}

/** `command` is the whole one without what it writes into a sensitive file. */
function withoutSecrets(
  whole: string,
  command: string,
  redactor: Redactor,
): { text: string; findings: number; given: CallSecret[] } {
  const stored = redactor.redactCommand(command);
  const { text } = stored;
  const findings = stored.findings.length;
  const given = stored.findings
    .filter(({ ruleId }) => ruleId === 'given-secret')
    .map(({ start, end, from, to }) => ({
      secret: command.slice(from, to),
      placeholder: text.slice(start, end),
    }));
  if (text === command) return { text, findings, given };
  const prints = isCredentialDumpCommand(command);
  const original = factsOfCommand(whole);
  const written = command === whole ? original : factsOfCommand(command);
  // What itself went into a sensitive file is gone, also where a reader took it for a command.
  const facts = sameFacts(original, written) ? original : written;
  const isTrue = (one: string) =>
    (!prints || isCredentialDumpCommand(one)) && sameFacts(facts, factsOfCommand(one));
  if (isTrue(text)) return { text, findings, given };
  const apart = redactApart(command, commandEnds(command), redactor);
  if (isTrue(apart)) return { text: apart, findings, given };
  return {
    text: prints && !isCredentialDumpCommand(apart) ? `cat '${SUPPRESSED}/.env'; ${apart}` : apart,
    findings,
    given,
  };
}

/**
 * The title of a command is the start of its first line, which can hold a text without the file it
 * is written into, or half a secret. So it is made again from the whole command as it is stored.
 */
function commandTitle(title: string, command: string, stored: string): string {
  if (command === stored || !title.startsWith('Run: ')) return title;
  const line = stored.split('\n')[0] ?? '';
  const more = / \(\+\d+ more\)$/.exec(title)?.[0] ?? '';
  return `Run: ${line.length > 120 ? `${line.slice(0, 119)}…` : line}${more}`;
}

/**
 * Versions up to 0.9.0 took the reader of a file away with a secret before it, so that
 * `TOKEN=x&&cat .env` stands as `TOKEN=[SECRET#1] .env` in an old session.
 */
function lostItsReader(command: string): boolean {
  const words = command.split(/[ \t]+/);
  return words.some((word, i) => {
    const mark = /\[[A-Z_]+#\d+\]['"]?$/.exec(word);
    const setting = mark && word.slice(0, mark.index).split(/\s/).at(-1);
    const file = /^[^\s;&|]+/.exec(words[i + 1] ?? '')?.[0];
    return !!setting && /\w=/.test(setting) && file !== undefined && isSensitivePath(file);
  });
}

/**
 * Whether Codex refused a patch at a sensitive file. It then prints the lines that it did not find,
 * and a patch of several files is stored with the name of its first one only.
 */
export function refusesSensitiveFile(output: string): boolean {
  return output.split('\n').some((line) => {
    if (!/Failed to find (?:expected lines|context) /.test(line)) return false;
    const at = line.lastIndexOf(' in ');
    return (
      at >= 0 &&
      isSensitivePath(
        line
          .slice(at + 4)
          .trim()
          .replace(/:$/, ''),
      )
    );
  });
}

/**
 * Applies redaction to every free-text field of an event, and structural suppression to reads
 * or dumps of sensitive files. Returns the (possibly new) event and the number of findings.
 * Never modifies the caller's object.
 */
export function redactEvent(
  { secrets, withheld, folder, ...event }: CanonicalEvent,
  redactor: Redactor,
  context: RedactionContext = {},
): { event: CanonicalEvent; findings: number } {
  const { known } = redactor;
  if (known) known.at = event.ts;
  for (const secret of secrets ?? []) {
    known?.learn(secret);
    // It can also be a text or an address with a secret in it.
    redactor.learnFrom(secret);
  }
  if (withheld) redactor.learnFrom(withheld);
  const before = known?.learned;
  const redacted = () => {
    const whole = withItsFolder(event, folder);
    if (known) {
      const { cwd = '' } = whole.kind === 'tool.called' && 'cwd' in whole.input ? whole.input : {};
      known.where = cwd ? wholePath(cwd, known.folder) : known.folder;
    }
    return redactParts(whole, redactor, context);
  };
  return inFolderOf(inputOf(event, context), folder, () => {
    const once = redacted();
    // One part of an event can show openly what a later one says is a secret, as the title of a
    // command, or its first lines when a last one writes the file.
    return known?.learned === before ? once : redacted();
  });
}

/**
 * A command and a search with the folder that they were started in, where only that can say what they
 * read. Their result is judged by them, and it can be told from another folder, or from none.
 */
function withItsFolder(event: CanonicalEvent, folder: string | undefined): CanonicalEvent {
  if (event.kind !== 'tool.called' || !folder || !tellsOfFiles(folder)) return event;
  const { input } = event;
  if (input.kind === 'command' && !input.cwd) return { ...event, input: { ...input, cwd: folder } };
  if (input.kind === 'search' && !input.path)
    return { ...event, input: { ...input, path: folder } };
  return event;
}

function inputOf(event: CanonicalEvent, { inputForCall }: RedactionContext): ToolInput | undefined {
  if (event.kind === 'tool.called') return event.input;
  return 'callId' in event && event.callId !== undefined ? inputForCall?.(event.callId) : undefined;
}

function redactParts(
  event: CanonicalEvent,
  redactor: Redactor,
  context: RedactionContext,
): { event: CanonicalEvent; findings: number } {
  let findings = 0;
  const redact: Redactor['redact'] = (s) => {
    const out = redactor.redact(s);
    findings += out.findings.length;
    return out;
  };
  const r = (s: string): string => redact(s).text;
  /** The command that a text names. */
  const asStored = (command: string): string => {
    const { text, findings: found } = storedCommand(command, redactor);
    findings += found;
    return text;
  };
  // A hunk is one text, read without the mark that opens each of its lines.
  const hunk = (lines: string[]): string[] => {
    const marks = lines.map((line) => /^[ +-]/.exec(line)?.[0] ?? '');
    const out = redactor.redactLines(lines.map((line, i) => line.slice(marks[i]?.length)));
    findings += out.findings;
    return out.lines.map((line, i) => `${marks[i]}${line}`);
  };
  const withoutHunks = (list: FileChange[]) => list.map((c) => ({ ...c, hunks: undefined }));
  /** The mark for a text that is not stored. What it holds of values is known from here on. */
  const withheldText = (text: string): string => {
    redactor.learnFrom(text);
    return SUPPRESSED;
  };
  const nameOf = (path: string): string => redactor.redactName(toldWhole(path));
  const named = (change: FileChange): FileChange => ({
    ...change,
    path: nameOf(change.path),
    ...(change.movedFrom === undefined ? {} : { movedFrom: nameOf(change.movedFrom) }),
  });
  // A file moved out of a sensitive path carries that file's contents in its hunks.
  const changes = (list: FileChange[]): FileChange[] =>
    list.map((c) => {
      if (isSensitivePath(c.path) || (c.movedFrom !== undefined && isSensitivePath(c.movedFrom))) {
        for (const { lines } of c.hunks ?? [])
          withheldText(lines.map((line) => line.slice(1)).join('\n'));
        return named({ ...c, hunks: undefined });
      }
      const hunks = c.hunks?.map((h) => ({ ...h, lines: hunk(h.lines) }));
      return named(hunks ? { ...c, hunks } : c);
    });
  const opt = (s: string | undefined): string | undefined => (s === undefined ? undefined : r(s));
  /** The exit code, where it would tell something wrong beside what is left of the output. */
  let ownExit: { exit?: ExitStatus } = {};
  const untold = (exit: ExitStatus): string => {
    ownExit = { exit };
    // An exit that was not known before is one of a command that goes on, and is told apart by it.
    return exitOf(event).observation === 'unknown' ? SUPPRESSED : UNTOLD;
  };
  /** What a command printed. `ended` is this event with another output. */
  const printed = (...given: Parameters<typeof readPrinted>): string => {
    const [command = '', dump, output] = given;
    // Of a command that nobody knows, the output is only withheld to be sure.
    if (dump && command) redactor.learnFrom(output, command);
    try {
      return withinSteps(command.length + output.length, () => readPrinted(...given));
    } catch {
      const { observation, code = 0 } = exitOf(event);
      const isFailure = observation === 'inferred-failure' || code !== 0;
      return untold(isFailure ? exitOf(event) : UNKNOWN);
    }
  };
  const readPrinted = (
    command: string | undefined,
    dump: boolean,
    output: string,
    ended: (output: string) => Parameters<ReturnType<typeof resultReader>>[0],
  ): string => {
    if (output === UNTOLD) return output;
    if (command === undefined) return dump ? SUPPRESSED : r(withoutQuotedLines('', output));
    const { callId } = ended(output);
    const original = context.originalForCall?.(callId) ?? command;
    const unwritten = (text: string) =>
      withoutWrittenValues(original, withoutQuotedLines(command, text), redact);
    const untaught = withoutTeedValues(command, output);
    if (untaught !== output) redactor.learnFrom(output, command);
    const left = dump ? undefined : unwritten(untaught);
    const text = left === undefined ? undefined : r(left);
    if (text === output) return output;
    const input = context.inputForCall?.(callId);
    const cwd = input?.kind === 'command' ? input.cwd : undefined;
    const read = resultReader(command, cwd);
    const factsWith = (one: string) => read(ended(one));
    if (text !== undefined && sameFacts(factsWith(output), factsWith(text))) return text;
    const told = withoutSensitiveWrites(command);
    const kept = withheld(told, output, factsWith, (text) => r(unwritten(text) ?? text), r);
    return sameEnds(factsWith(output), factsWith(kept)) ? kept : untold(UNKNOWN);
  };

  switch (event.kind) {
    case 'turn.started': {
      const kept = withoutProgramValues(event.prompt, context.typedBefore, {
        redact,
        stored: asStored,
      });
      // The tags stand around a command that a person typed, and around what it printed.
      if (kept !== event.prompt)
        redactor.learnFrom(event.prompt.replace(/<\/?bash-[a-z]+>/g, '\n'));
      const prompt = r(kept);
      return { event: { ...event, prompt }, findings };
    }
    case 'turn.ended':
      return {
        event: { ...event, lastMessage: opt(event.lastMessage), error: opt(event.error) },
        findings,
      };
    case 'agent.message':
      return { event: { ...event, text: r(event.text) }, findings };
    case 'tool.called': {
      const input = event.input;
      const stored = input.kind === 'command' ? storedCommand(input.command, redactor) : undefined;
      findings += stored?.findings ?? 0;
      const title = r(
        stored && input.kind === 'command'
          ? withoutCallSecrets(commandTitle(event.title, input.command, stored.text), stored.given)
          : event.title,
      );
      switch (input.kind) {
        case 'command': {
          const description = opt(
            input.description === undefined || !stored
              ? input.description
              : withoutCallSecrets(input.description, stored.given),
          );
          return {
            event: {
              ...event,
              title,
              input: {
                ...input,
                command: stored?.text ?? '',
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
                ...(input.pathArgs
                  ? { pathArgs: input.pathArgs.map((path) => r(toldWhole(path))) }
                  : {}),
                argsExcerpt:
                  input.argsExcerpt !== undefined && hidesArguments(input)
                    ? withheldText(input.argsExcerpt)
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
                ...(input.path !== undefined ? { path: r(toldWhole(input.path)) } : {}),
              },
            },
            findings,
          };
        case 'subagent':
          return {
            event: { ...event, title, input: { ...input, description: opt(input.description) } },
            findings,
          };
        case 'fileRead':
        case 'fileEdit':
        case 'fileWrite': {
          const path = nameOf(input.path);
          return { event: { ...event, title, input: { ...input, path } }, findings };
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
            context.isWithheld?.(event.callId) ||
            refusesSensitiveFile(result.outputExcerpt) ||
            (command === undefined
              ? event.source.channel === 'hook'
              : isCredentialDumpCommand(command) || lostItsReader(command));
          const outputExcerpt = printed(command, dump, result.outputExcerpt, (outputExcerpt) => ({
            ...event,
            result: { ...result, outputExcerpt },
          }));
          const { changed } = result;
          const kept = changed && {
            changed: {
              ...changed,
              files: changes(dump ? withoutHunks(changed.files) : changed.files),
            },
          };
          // Beside the exit code alone a failed test that a pipe hid would be one that passed.
          return {
            event: { ...event, result: { ...result, outputExcerpt, ...ownExit, ...kept } },
            findings,
          };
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
              result: {
                ...result,
                path: nameOf(result.path),
                suppressed: result.suppressed || isSensitivePath(result.path),
              },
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
          if (
            context.isWithheld?.(event.callId) ||
            touchesSensitiveFile(input) ||
            searchesSensitiveTree(input, event.toolName, result.excerpt ?? '')
          ) {
            return {
              event: {
                ...event,
                result: { ...result, excerpt: withheldText(result.excerpt ?? '') },
              },
              findings,
            };
          }
          // The step around a command, or the output of one in the background.
          const quoted = (text?: string) =>
            text === undefined ? undefined : withoutQuotedLines('', text);
          return {
            event: { ...event, result: { ...result, excerpt: opt(quoted(result.excerpt)) } },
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
      const dump =
        context.isWithheld?.(event.callId) ||
        refusesSensitiveFile(event.errorExcerpt) ||
        (command === undefined
          ? touchesSensitiveFile(input) ||
            searchesSensitiveTree(input, event.toolName, event.errorExcerpt) ||
            (!input && event.source.channel === 'hook')
          : isCredentialDumpCommand(command) || lostItsReader(command));
      if (dump && (touchesSensitiveFile(input) || refusesSensitiveFile(event.errorExcerpt)))
        redactor.learnFrom(event.errorExcerpt);
      const errorExcerpt = printed(command, dump, event.errorExcerpt, (errorExcerpt) => ({
        ...event,
        errorExcerpt,
      }));
      return { event: { ...event, errorExcerpt, ...ownExit }, findings };
    }
    case 'subagent.started':
      return { event: { ...event, description: opt(event.description) }, findings };
    case 'subagent.ended':
      return { event: { ...event, lastMessage: opt(event.lastMessage) }, findings };
    case 'plan.updated':
      return {
        event: {
          ...event,
          items: withStoredIds(
            event.items.map((i) => ({ ...i, text: r(i.text), activeForm: opt(i.activeForm) })),
            r,
          ),
          explanation: opt(event.explanation),
        },
        findings,
      };
    case 'session.started':
    case 'session.updated': {
      const { known } = redactor;
      // An update of Codex names the folder of one turn. The session stays in its own.
      const isOfTurn = event.kind === 'session.updated' && event.source.channel === 'rollout';
      if (known && event.cwd && !(isOfTurn && known.folder)) known.folder = event.cwd;
      const gitBranch = event.gitBranch && r(event.gitBranch);
      return {
        event: { ...event, title: opt(event.title), ...(gitBranch ? { gitBranch } : {}) },
        findings,
      };
    }
    case 'git.snapshot': {
      const branch = event.branch && r(event.branch);
      return { event: { ...event, ...(branch ? { branch } : {}) }, findings };
    }
    case 'compaction':
      return { event: { ...event, summaryExcerpt: opt(event.summaryExcerpt) }, findings };
    case 'permission.requested': {
      const { command, ...kept } = event;
      const whole = command ?? /^Run: (.*)$/s.exec(kept.summary)?.[1] ?? '';
      const stored = storedCommand(whole, redactor);
      findings += stored.findings;
      return {
        event: { ...kept, summary: r(commandTitle(kept.summary, whole, stored.text)) },
        findings,
      };
    }
    case 'notification':
      return { event: { ...event, message: r(withoutTypedCommand(event, asStored)) }, findings };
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
    case 'file.located': {
      // Hidden like the path of the change, or nobody finds the place of that file.
      const { redactName: name } = redactor;
      const files = event.files.map(({ path, repository }) => ({
        path: name(path),
        repository: repository && { ...repository, path: name(repository.path) },
      }));
      const shared = event.shared && { ...event.shared, paths: event.shared.paths.map(name) };
      return { event: { ...event, files, ...(shared ? { shared } : {}) }, findings };
    }
    default:
      return { event, findings };
  }
}
