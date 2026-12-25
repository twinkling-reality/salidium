import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { claudeCodeConfigDir, extraClaudeDirs } from '@salidium/adapter-claude-code';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import { createRedactor, isRefusedRead, refusedReads } from '@salidium/core';
import { inOneLine, visible, wordsIn } from '@salidium/core/facts';
import type { Ask, Heard, PageTurn, SessionPage, StoredEvent } from '@salidium/protocol';
import { conversationText, type RecordOf } from './conversationText.ts';
import { type HelperEnd, helperEnvironment, startHelper } from './explainerBackends.ts';

/**
 * Asks a second agent about a finished request. Claude Code runs behind its own lock: it reads the
 * working tree and the one text of the conversation, and nothing else. The command line below was
 * tried against the real program. Each option in it is a part of that lock.
 */

/** Why no other agent is started from here. */
export type NotOffered = NonNullable<Ask['because']> | 'other-service';
/** Why no answer came. */
export type AskFailure = NonNullable<Ask['failed']> | 'limit';

const PROGRAM = 'claude';
const ASK_TIMEOUT_MS = 5 * 60_000;
/** The answer is asked for in 120 words. */
export const MAX_ANSWER_BYTES = 16 * 1024;
/** The answer inside the program's own report, which also lists each path that was refused. */
const MAX_REPORT_BYTES = 512 * 1024;
const MAX_UNSEEN_NAMES = 40;
const MAX_NAME_CHARS = 200;

const redactor = createRedactor();

export function askArguments(helperId: string, conversationFolder: string): string[] {
  return [
    '-p',
    '--restricted',
    '--safe-mode',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--permission-prompts',
    'none',
    '--session-id',
    helperId,
    '--tools',
    'Read,Grep,Glob',
    '--disallowedTools',
    ...refusedReads(),
    '--add-dir',
    conversationFolder,
    '--model',
    'sonnet',
    '--effort',
    'medium',
    '--output-format',
    'json',
  ];
}

/** What a Claude Code around the daemon left in its environment. How it signs in stays. */
const OF_ANOTHER_RUN = /^CLAUDE(?:CODE$|_CODE_(?!USE_|SKIP_|OAUTH_|CLIENT_|CERT_))/;

export function askEnvironment(environment: NodeJS.ProcessEnv, folder: string): NodeJS.ProcessEnv {
  const own = Object.entries(helperEnvironment(environment, [process.cwd(), folder]));
  return {
    ...Object.fromEntries(own.filter(([name]) => !OF_ANOTHER_RUN.test(name))),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    // With its own number of attempts a refused key takes three minutes.
    CLAUDE_CODE_MAX_RETRIES: '2',
  };
}

// ---------------------------------------------------------------------------------------------
// When it is not offered

export interface AskedSession {
  id: string;
  provider: string;
  /** The top of its working tree, else the folder in which it was started. */
  folder?: string;
  /** The folder in which it was started, when that is another one. */
  startedIn?: string;
  /** Whether anything of the conversation is recorded. */
  recorded: boolean;
}

export interface Computer {
  userHome: string;
  /** Salidium's own folder. */
  home: string;
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

/** Program files that refused an option of the lock. A new version is another file. */
const withoutLock = new Set<string>();

function fileMark(path: string): string {
  const { ino, size, mtimeMs } = statSync(path);
  return [path, ino, size, mtimeMs].join('\n');
}

const askProgram = (environment: NodeJS.ProcessEnv, folder: string) =>
  resolveTrustedExecutable(PROGRAM, { environment, untrustedRoots: [process.cwd(), folder] });

function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** The way from a folder to something in it, undefined when it lies elsewhere. */
function wayInto(folder: string, path: string): string | undefined {
  const way = relative(folder, path);
  return way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way) ? undefined : way;
}

/** The lock opens the whole folder, so none may hold the home folder or other conversations. */
function isWide(folder: string, { userHome, home, environment }: Computer): boolean {
  const claude = [claudeCodeConfigDir(userHome, environment), ...extraClaudeDirs(environment)];
  const codex = environment.CODEX_HOME || join(userHome, '.codex');
  const records = [home, join(codex, 'sessions'), ...claude.map((dir) => join(dir, 'projects'))];
  const real = realPath(folder);
  return (
    [userHome, codex, ...claude, ...records].some(
      (path) => wayInto(real, realPath(path)) !== undefined,
    ) || records.some((path) => wayInto(realPath(path), real) !== undefined)
  );
}

/** Settings and variables with which Claude Code goes to another service, key or login. */
const CHOOSES_SERVICE =
  /ANTHROPIC_(?!\w*MODEL|(?:BETAS|LOG)\b)\w|CLAUDE_CODE_USE_(?!POWERSHELL|NATIVE)\w|CLAUDE_CODE_(?:OAUTH_TOKEN|CLIENT_CERT|CLIENT_KEY)|AWS_BEARER_TOKEN_BEDROCK|apiKeyHelper|customHeadersHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh|forceLoginGatewayUrl|inferenceIdpOidc/;

/** Whether a file of settings names one of them. Only names are looked at, never what they are set to. */
function choosesService(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, 'latin1');
  } catch (error) {
    // One that is there and cannot be read may name anything.
    const { code } = error as NodeJS.ErrnoException;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
  try {
    const settings = JSON.parse(text);
    const names = [...Object.keys(settings ?? {}), ...Object.keys(settings?.env ?? {})];
    return names.some((name) => CHOOSES_SERVICE.test(name));
  } catch {
    // The profile of a company in Apple's form, or a file with a mistake in it.
    return CHOOSES_SERVICE.test(text);
  }
}

function filesIn(folder: string): string[] {
  try {
    return readdirSync(folder).map((name) => join(folder, name));
  } catch {
    return [];
  }
}

/** Every file from which Claude Code takes settings here. The lock leaves all of them out. */
function settingsFiles(folders: string[], { userHome, environment }: Computer): string[] {
  const managed = '/Library/Application Support/ClaudeCode';
  const profile = 'com.anthropic.claudecode.plist';
  return [
    ...[claudeCodeConfigDir(userHome, environment), ...extraClaudeDirs(environment)].flatMap(
      (dir) => [join(dir, 'settings.json'), join(dir, 'remote-settings.json')],
    ),
    ...folders.flatMap((folder) => [
      join(folder, '.claude', 'settings.json'),
      join(folder, '.claude', 'settings.local.json'),
    ]),
    join(managed, 'managed-settings.json'),
    ...filesIn(join(managed, 'managed-settings.d')),
    join('/Library/Managed Preferences', profile),
    join('/Library/Managed Preferences', userInfo().username, profile),
  ];
}

/** The reason why no other agent is started for this session, or nothing. */
export function notOffered(
  { provider, folder, startedIn = folder, recorded }: AskedSession,
  computer: Computer,
  asked: { paired?: boolean; localOnly?: boolean } = {},
): NotOffered | undefined {
  if (asked.paired) return 'paired';
  if (provider !== 'claude-code') return 'not-this-program';
  if (computer.platform !== 'darwin') return 'not-here';
  if (asked.localOnly) return 'local-only';
  if (!recorded) return 'no-file';
  if (!folder || !statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return 'no-folder';
  if (isWide(folder, computer)) return 'wide-folder';
  const program = askProgram(computer.environment, folder);
  if (!program) return 'no-program';
  if (withoutLock.has(fileMark(program))) return 'no-lock';
  if (settingsFiles([folder, startedIn ?? folder], computer).some(choosesService))
    return 'other-service';
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// What it is asked

/**
 * The changed files that the other agent cannot open: they lie outside of its folder, or their name
 * or a folder above them can hold credentials. A search leaves such a file out without a word.
 */
export function unseenFiles(folder: string, files: readonly string[]): string[] {
  const real = realPath(folder);
  return files.flatMap((file) => {
    const path = resolve(folder, file);
    const way = wayInto(folder, path) ?? wayInto(real, path);
    const realWay = wayInto(real, realPath(path));
    if (way === undefined) return [path];
    const gone = !statSync(path, { throwIfNoEntry: false });
    const seen = gone || (realWay !== undefined && !isRefusedRead(realWay));
    return seen && !isRefusedRead(way) ? [] : [way];
  });
}

/** The measured question, and one line behind it when there are files that the agent cannot see. */
export function askQuestion(
  page: SessionPage,
  conversationFile: string,
  unseen: readonly string[],
  turns: readonly PageTurn[] = page.turns,
): string {
  const question = wordsIn(undefined).prompt(
    { ...page, ask: { ...page.ask, file: conversationFile } },
    turns,
  );
  if (unseen.length === 0) return question;
  const names = unseen
    .slice(0, MAX_UNSEEN_NAMES)
    .map((name) => `"${inOneLine(name).slice(0, MAX_NAME_CHARS)}"`);
  const more = unseen.length - names.length;
  const list = names.join(', ') + (more > 0 ? ` and ${more} more` : '');
  return `${question}\n\nThe agent also changed files that you cannot open or find here: ${list}. Do not report them as missing.`;
}

// ---------------------------------------------------------------------------------------------
// Its answer

export type Reading = { text: string; model: string } | { failed: AskFailure; noLock?: true };

/** The model that wrote most. The report also names small ones that did something beside it. */
function answeringModel(usage: unknown): string {
  const wrote = (use: unknown) =>
    Number((use as { outputTokens?: number } | null)?.outputTokens) || 0;
  const [first] = Object.entries(usage && typeof usage === 'object' ? usage : {}).sort(
    ([, a], [, b]) => wrote(b) - wrote(a),
  );
  return inOneLine(first?.[0] ?? '').slice(0, MAX_NAME_CHARS);
}

/**
 * Takes the text only when the program ended well and says that this is no error: on every error of
 * the service its report still says "success". What it prints otherwise can hold paths and words of
 * the project, so only which of the fixed failures it was goes on from here.
 */
export function readAnswer(end: HelperEnd): Reading {
  if (end.how === 'time') return { failed: 'time' };
  if (end.how === 'canceled') return { failed: 'stopped' };
  if (end.how === 'too much') return { failed: 'too-long' };
  if (end.how === 'not started') return { failed: 'ended' };
  let report: Record<string, unknown> | null;
  try {
    report = JSON.parse(end.out);
  } catch {
    const refused = end.code !== 0 && /^error: unknown option/m.test(end.err);
    return refused && !end.out.trim() ? { failed: 'ended', noLock: true } : { failed: 'ended' };
  }
  if (end.code !== 0 || report?.is_error !== false || typeof report.result !== 'string') {
    if (report?.api_error_status === 429) return { failed: 'limit' };
    const signedOut =
      report?.api_error_status === 401 ||
      report?.api_error_type === 'authentication_error' ||
      report?.api_error === 'no_credential';
    return { failed: signedOut ? 'login' : 'ended' };
  }
  if (Buffer.byteLength(report.result) > MAX_ANSWER_BYTES) return { failed: 'too-long' };
  const text = visible(redactor.redact(report.result).text).trim();
  // Each hidden sign that is shown makes it longer.
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return { failed: 'too-long' };
  return text ? { text, model: answeringModel(report.modelUsage) } : { failed: 'ended' };
}

// ---------------------------------------------------------------------------------------------
// One question at a time

const askedFolder = (home: string) => join(home, 'asked');

/** Removes what a daemon that was killed left behind. For the start of the daemon. */
export function emptyAsked(home: string): void {
  rmSync(askedFolder(home), { recursive: true, force: true });
}

/** What the asker needs from the store, the registry and the routes. */
export interface AskHands {
  computer: Computer;
  /**
   * Writes down that this session id belongs to a helper, so that its session is refused at intake.
   * It must be on disk when this returns: the program starts right after it.
   */
  markHelper(helperId: string): void;
  /** Every stored event of a session, in the order in which they came in. */
  events(sessionId: string): Iterable<StoredEvent>;
  recordOf?: RecordOf;
  /** Keeps the answer beside its request. Never called for a session that was given up. */
  answered(sessionId: string, turnId: string, heard: Heard): void;
  /** The page of this session says something else now. */
  changed(sessionId: string): void;
  /** Fixed words about what went wrong, for the log. */
  warn?(what: string): void;
  timeoutMs?: number;
}

export interface AskOrder {
  session: AskedSession;
  page: SessionPage;
  /** All requests with their whole words, when the page holds only the newest. */
  turns?: readonly PageTurn[];
  /** Every file that the session changed, as a full path or from the folder on. */
  changedFiles: readonly string[];
  paired?: boolean;
  localOnly?: boolean;
}

export interface Asker {
  /** Starts at once and answers later through its hands. Else the reason why it did not start. */
  start(order: AskOrder): NotOffered | undefined;
  /** Whether a question is being answered, for any session. */
  busy(): boolean;
  /** What the page of a session says about its last request. */
  state(sessionId: string, turnId: string): Pick<Ask, 'state' | 'since'> & { failed?: AskFailure };
  /** The person pressed Stop. */
  stop(sessionId: string): Promise<void>;
  /** The session is deleted: its question ends, and nothing of it is kept. */
  drop(sessionId: string): Promise<void>;
  /** The daemon ends. */
  close(): Promise<void>;
}

interface Run {
  sessionId: string;
  turnId: string;
  since: string;
  /** Set when nobody waits for it any more. */
  given?: 'up';
  halt: AbortController;
  done: Promise<void>;
}

export function createAsker(hands: AskHands): Asker {
  const { computer } = hands;
  const failures = new Map<string, { turnId: string; failed: AskFailure }>();
  let current: Run | undefined;

  async function look(order: AskOrder, folder: string, turnId: string, signal: AbortSignal) {
    const from = performance.now();
    const own = join(askedFolder(computer.home), randomUUID());
    try {
      const { text, seq } = await conversationText(
        hands.events(order.session.id),
        hands.recordOf,
        signal,
      );
      signal.throwIfAborted();
      mkdirSync(own, { recursive: true, mode: 0o700 });
      const file = join(own, 'conversation.txt');
      writeFileSync(file, text, { mode: 0o600 });
      const command = askProgram(computer.environment, folder);
      if (!command) return { failed: 'ended' } as const;
      const mark = fileMark(command);
      const helperId = randomUUID();
      hands.markHelper(helperId);
      const helper = startHelper({
        command,
        args: askArguments(helperId, own),
        cwd: folder,
        environment: askEnvironment(computer.environment, folder),
        input: askQuestion(order.page, file, unseenFiles(folder, order.changedFiles), order.turns),
        timeoutMs: hands.timeoutMs ?? ASK_TIMEOUT_MS,
        maxOutputBytes: MAX_REPORT_BYTES,
        signal,
      });
      const reading = readAnswer(await helper.end);
      await helper.gone;
      if ('failed' in reading) {
        if (reading.noLock) withoutLock.add(mark);
        return reading;
      }
      signal.throwIfAborted();
      hands.answered(order.session.id, turnId, {
        at: new Date().toISOString(),
        seq,
        seconds: Math.max(1, Math.round((performance.now() - from) / 1000)),
        program: 'Claude Code',
        ...reading,
      });
      return undefined;
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  }

  async function run(order: AskOrder, folder: string, mine: Run): Promise<void> {
    const { sessionId, turnId, halt } = mine;
    let failed: AskFailure | undefined;
    try {
      failed = (await look(order, folder, turnId, halt.signal))?.failed;
    } catch (error) {
      failed = halt.signal.aborted ? 'stopped' : 'ended';
      if (failed === 'ended')
        hands.warn?.(
          `another agent could not be asked: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`,
        );
    }
    current = undefined;
    if (mine.given) return;
    if (failed) failures.set(sessionId, { turnId, failed });
    hands.changed(sessionId);
  }

  const end = async (which: Run | undefined, given?: 'up') => {
    if (!which) return;
    which.given ??= given;
    which.halt.abort();
    await which.done;
  };
  const of = (sessionId: string) => (current?.sessionId === sessionId ? current : undefined);

  return {
    start(order) {
      if (current) return 'busy';
      const { session, page, paired, localOnly } = order;
      const reason = notOffered(session, computer, { paired, localOnly });
      const turnId = (order.turns ?? page.turns).at(-1)?.id;
      if (reason) return reason;
      if (!session.folder || !turnId) return 'no-file';
      failures.delete(session.id);
      const mine: Run = {
        sessionId: session.id,
        turnId,
        since: new Date().toISOString(),
        halt: new AbortController(),
        done: Promise.resolve(),
      };
      current = mine;
      mine.done = run(order, realPath(session.folder), mine).catch(() =>
        hands.warn?.('the end of a question to another agent was not told'),
      );
      hands.changed(session.id);
      return undefined;
    },
    busy: () => current !== undefined,
    state(sessionId, turnId) {
      const looking = of(sessionId);
      if (looking) return { state: 'looking', since: looking.since };
      const failure = failures.get(sessionId);
      return failure?.turnId === turnId ? { state: 'failed', failed: failure.failed } : {};
    },
    stop: (sessionId) => end(of(sessionId)),
    async drop(sessionId) {
      failures.delete(sessionId);
      await end(of(sessionId), 'up');
    },
    close: () => end(current, 'up'),
  };
}
