import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { claudeCodeConfigDir, extraClaudeDirs } from '@salidium/adapter-claude-code';
import { codexHomes } from '@salidium/adapter-codex';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import { openCodeStorePaths } from '@salidium/adapter-opencode';
import { createRedactor, isRefusedRead, type KnownValues, refusedReads } from '@salidium/core';
import { inOneLine, visible, wordsIn } from '@salidium/core/facts';
import type { Ask, Heard, SessionPage, StoredEvent } from '@salidium/protocol';
import type { AnotherAgent } from '../sessions/sessionPage.ts';
import { conversationText, inPieces, orGivenUp, type RecordOf } from './conversationText.ts';
import { type HelperEnd, helperEnvironment, startHelper } from './explainerBackends.ts';

/**
 * Asks a second agent about a finished request. Claude Code runs behind its own lock: it reads the
 * working tree and the one text of the conversation, and nothing else. The command line below was
 * tried against the real program. Each option in it is a part of that lock.
 */

/** Why no other agent is started from here. */
export type NotOffered = NonNullable<Ask['because']>;
/** No model at all is called, or only one on this computer, which cannot read files. */
export type BarringMode = Extract<NotOffered, 'no-calls' | 'local-only'>;
/** Why no answer came. */
export type AskFailure = NonNullable<Ask['failed']>;

const PROGRAM = 'claude';
const ASK_TIMEOUT_MS = 5 * 60_000;
/** The answer is asked for in 120 words. */
export const MAX_ANSWER_BYTES = 16 * 1024;
/** The answer inside the program's own report, which also lists each path that was refused. */
const MAX_REPORT_BYTES = 512 * 1024;
const MAX_UNSEEN_NAMES = 40;
const MAX_NAME_CHARS = 200;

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

export function askEnvironment(
  environment: NodeJS.ProcessEnv,
  folder: string,
  own: string,
): NodeJS.ProcessEnv {
  const all = Object.entries(helperEnvironment(environment, [process.cwd(), folder]));
  const settings = /^\d+$/.test(environment.GIT_CONFIG_COUNT ?? '')
    ? Number(environment.GIT_CONFIG_COUNT)
    : 0;
  return {
    ...Object.fromEntries(all.filter(([name]) => !OF_ANOTHER_RUN.test(name))),
    // It reads the files of a repository, and among them can be a whole git folder (`HEAD`,
    // `config`, `objects/`). Git then takes none for a repository by itself, so that nothing its
    // settings name is started.
    GIT_CONFIG_COUNT: String(settings + 1),
    [`GIT_CONFIG_KEY_${settings}`]: 'safe.bareRepository',
    [`GIT_CONFIG_VALUE_${settings}`]: 'explicit',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    // It always reads the place there of its project, where other sessions leave notes and outputs.
    CLAUDE_CODE_TMPDIR: own,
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
  folder?: string | undefined;
  /** The folder in which it was started, when that is another one. */
  startedIn?: string | undefined;
  /** The folder of Claude Code with its record, such as `~/.claude`. Each has a login of its own. */
  claudeFolder?: string | undefined;
  /** The model it named last, as it is recorded. */
  model?: string | undefined;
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

/** What is there, or nothing when it is gone or cannot be looked at. */
function lookAt(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function fileMark(path: string): string | undefined {
  const file = lookAt(path);
  return file && [path, file.ino, file.size, file.mtimeMs].join('\n');
}

const askProgram = (environment: NodeJS.ProcessEnv, folder: string) =>
  resolveTrustedExecutable(PROGRAM, { environment, untrustedRoots: [process.cwd(), folder] });

/** The same folder has the same name, also when macOS names it from the volume on. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path).replace(/^\/System\/Volumes\/Data(?=\/)/, '');
  } catch {
    return resolve(path);
  }
}

/** The same for a file that is gone: behind the nearest folder that is still there. */
function realPathOfGone(path: string): string {
  const folder = dirname(path);
  if (folder === path) return path;
  return join(lookAt(folder) ? realPath(folder) : realPathOfGone(folder), basename(path));
}

/** The way from a folder to something in it, undefined when it lies elsewhere. */
function wayInto(folder: string, path: string): string | undefined {
  const way = relative(folder, path);
  return way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way) ? undefined : way;
}

/**
 * Names that Claude Code opens for nobody who cannot be asked, whatever its rules allow, because
 * Windows reads some of them as another name. It says this nowhere: seen with 2.1.346 on macOS.
 */
const HELD_BACK = /~\d|[. ](?:\/|$)|(?:^|\/)[^/]*\.(?:con|prn|aux|nul|com\d|lpt\d)(?:\/|$)/i;

/** The daemon's own folder of Claude Code, then the extra ones. Those can be named by `projects`. */
const claudeFolders = ({ userHome, environment }: Computer): [string, ...string[]] => [
  claudeCodeConfigDir(userHome, environment),
  ...extraClaudeDirs(environment).map((dir) => dir.replace(/\/projects\/*$/, '')),
];

/** Whether its record lies where the other agent would sign in. */
function hasOwnLogin({ claudeFolder }: AskedSession, computer: Computer): boolean {
  const [own, ...extra] = claudeFolders(computer);
  return claudeFolder ? realPath(claudeFolder) === realPath(own) : extra.length === 0;
}

/** The lock opens the whole folder, so none may hold the home folder or other conversations. */
function isWide(folder: string, computer: Computer): boolean {
  const { userHome, home, environment } = computer;
  const claude = claudeFolders(computer);
  const codex = codexHomes(userHome, environment);
  const records = [
    home,
    ...claude.map((dir) => join(dir, 'projects')),
    ...codex.flatMap((dir) => [join(dir, 'sessions'), join(dir, 'archived_sessions')]),
    ...openCodeStorePaths(userHome, environment),
  ];
  // Where Claude Code keeps what the commands of every project printed. Projects lie in it as well.
  const temporary = ['/tmp', environment.CLAUDE_CODE_TMPDIR || '/tmp'].map((dir) =>
    join(realPath(dir), `claude-${userInfo().uid}`),
  );
  const real = realPath(folder);
  return (
    [userHome, ...codex, ...claude, ...temporary, ...records].some(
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

/**
 * Whether the environment of the daemon leads to another service: the other agent gets it. A key
 * alone does not, the person set that for this program.
 */
function leadsElsewhere(environment: NodeJS.ProcessEnv): boolean {
  const address = environment.ANTHROPIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (address && address !== 'https://api.anthropic.com') return true;
  return Object.entries(environment).some(
    ([name, value]) =>
      /^CLAUDE_CODE_USE_(?!POWERSHELL|NATIVE)/.test(name) &&
      !/^(?:|0|false|no|off)$/i.test(value ?? ''),
  );
}

/**
 * Whether the recorded name of a model is one of another service, such as `us.anthropic.claude-...`
 * of Bedrock, an `arn:...` or `claude-...@20251101` of Vertex. So a service that was chosen in a
 * shell alone shows as well. A name in `<...>` stands at words of the program itself.
 */
const isOfOtherService = (model: string | undefined) =>
  !!model && !/^(?:claude-[\w.-]+(?:\[\w+\])?|<\w+>)$/.test(model);

function filesIn(folder: string): string[] {
  try {
    return readdirSync(folder).map((name) => join(folder, name));
  } catch {
    return [];
  }
}

/**
 * Every file from which Claude Code takes settings here. The lock leaves out those of the person and
 * of the project. Those of a company still apply, also the hooks of its plugins.
 */
function settingsFiles(folders: string[], computer: Computer): string[] {
  const managed = '/Library/Application Support/ClaudeCode';
  const profile = 'com.anthropic.claudecode.plist';
  return [
    ...claudeFolders(computer).flatMap((dir) => [
      join(dir, 'settings.json'),
      join(dir, 'remote-settings.json'),
    ]),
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
  session: AskedSession,
  computer: Computer,
  asked: { paired?: boolean; mode?: BarringMode | undefined } = {},
): NotOffered | undefined {
  const { provider, folder, startedIn = folder, model, recorded } = session;
  if (asked.paired) return 'paired';
  if (provider !== 'claude-code') return 'not-this-program';
  if (computer.platform !== 'darwin') return 'not-here';
  if (asked.mode) return asked.mode;
  if (!recorded) return 'no-file';
  if (!folder || !lookAt(folder)?.isDirectory()) return 'no-folder';
  if (isWide(folder, computer)) return 'wide-folder';
  if ([folder, computer.home].some((path) => HELD_BACK.test(realPath(path)))) return 'held-back';
  const program = askProgram(computer.environment, folder);
  const mark = program && fileMark(program);
  if (!mark) return 'no-program';
  if (withoutLock.has(mark)) return 'no-lock';
  if (
    !hasOwnLogin(session, computer) ||
    isOfOtherService(model) ||
    leadsElsewhere(computer.environment) ||
    settingsFiles([folder, startedIn ?? folder], computer).some(choosesService)
  )
    return 'other-service';
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// What it is asked

function isGone(path: string): boolean {
  try {
    return !statSync(path, { throwIfNoEntry: false });
  } catch {
    // It lies where nobody may look.
    return false;
  }
}

/**
 * The changed files that the other agent cannot open: they lie outside of its folder, or their name
 * or a folder above them can hold credentials or is held back. A search leaves such a file out
 * without a word.
 */
export function unseenFiles(folder: string, files: readonly string[]): string[] {
  const isClosed = (way: string) => isRefusedRead(way) || HELD_BACK.test(way);
  const real = realPath(folder);
  return files.flatMap((file) => {
    const path = resolve(folder, file);
    const realWay = lookAt(path) && wayInto(real, realPath(path));
    // The file can be recorded under another spelling of the folder, as /tmp for /private/tmp.
    const way =
      wayInto(folder, path) ??
      wayInto(real, path) ??
      realWay ??
      wayInto(real, realPathOfGone(path));
    if (way === undefined) return [path];
    const seen = isGone(path) || (realWay !== undefined && !isClosed(realWay));
    return seen && !isClosed(way) ? [] : [way];
  });
}

/** The measured question, and one line behind it when there are files that the agent cannot see. */
export function askQuestion(
  page: SessionPage,
  conversationFile: string,
  unseen: readonly string[],
): string {
  const question = wordsIn(undefined).prompt({
    ...page,
    ask: { ...page.ask, file: conversationFile },
  });
  if (unseen.length === 0) return question;
  const names = unseen
    .slice(0, MAX_UNSEEN_NAMES)
    // A quote inside a name does not end it.
    .map((name) => JSON.stringify(inOneLine(name).slice(0, MAX_NAME_CHARS)));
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
  // Cut first: a long run of blanks takes long.
  const name = (first?.[0] ?? '').slice(0, MAX_NAME_CHARS);
  return inOneLine(name).slice(0, MAX_NAME_CHARS);
}

/**
 * Takes the text only when the program ended well and says that this is no error: on every error of
 * the service its report still says "success". What it prints otherwise can hold paths and words of
 * the project, so only which of the fixed failures it was goes on from here.
 */
export function readAnswer(end: HelperEnd, known?: KnownValues): Reading {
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
  const text = visible(createRedactor(0, known?.copy()).redact(report.result).text).trim();
  // Each hidden sign that is shown makes it longer.
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) return { failed: 'too-long' };
  return text ? { text, model: answeringModel(report.modelUsage) } : { failed: 'ended' };
}

// ---------------------------------------------------------------------------------------------
// One question at a time

/** Holds one folder for each question that is being answered. */
export const askedFolder = (home: string) => join(home, 'asked');

/** Removes every text for another agent. For the start and the end of the daemon. */
export function emptyAsked(home: string): void {
  rmSync(askedFolder(home), { recursive: true, force: true });
}

/** What a question is made of, gathered when it begins. */
export interface AskMaterial {
  page: SessionPage;
  /** The last entry that the page knows. The text of the conversation ends there. */
  seq: number;
  /** Every file that the session changed, as a full path or from the folder on. */
  changedFiles: readonly string[];
}

/** What it needs from the store, the registry and the settings. */
export interface AskHands {
  computer: Computer;
  /** The mode the person chose, when it lets no other agent look at their work. */
  mode(): BarringMode | undefined;
  /** Undefined when there is no such session any more. */
  session(sessionId: string): AskedSession | undefined;
  material(sessionId: string): AskMaterial | Promise<AskMaterial>;
  /** `eventsAfter` of the registry. It is asked for a few at a time. */
  eventsAfter(
    sessionId: string,
    afterSeq: number,
    untilSeq: number | undefined,
    limit: number,
  ): readonly StoredEvent[];
  recordOf?: RecordOf;
  /** What was hidden in the session, as far as it is known. */
  knownValues(sessionId: string): KnownValues | undefined;
  /**
   * Writes down that this session id belongs to a helper, so that its session is refused at intake.
   * It must be on disk when this returns: the program starts right after it.
   */
  markHelper(helperId: string): void;
  /** Keeps the answer beside its request, only while its session is still there. */
  writeAnswer(sessionId: string, answer: Heard & { turnId: string }): void;
  /** The page of this session says something else now. */
  announce(sessionId: string): void;
  /** Tells of each session that is deleted: its question ends, and nothing of it is kept. */
  subscribeRemovals(removed: (sessionId: string) => void): void;
  /** Aborted when the daemon ends. */
  ending: AbortSignal;
  /** Fixed words about what went wrong, for the log. */
  warn?(what: string): void;
  timeoutMs?: number;
}

interface Run {
  sessionId: string;
  since: string;
  /** The request it is about, known when it is gathered. */
  turnId?: string;
  request?: number;
  /** Nobody waits for it any more, so nothing is kept or told. */
  givenUp?: true;
  /** It ran out of time, which begins at the press. */
  isLate?: true;
  timer: NodeJS.Timeout;
  halt: AbortController;
}

export function createAnotherAgent(hands: AskHands): AnotherAgent {
  const { computer, timeoutMs = ASK_TIMEOUT_MS } = hands;
  const failures = new Map<string, { turnId: string; since: string; failed: AskFailure }>();
  /** Sessions whose page says that another question is being answered. */
  const waiting = new Set<string>();
  let current: Run | undefined;

  const reasonFor = (session: AskedSession) =>
    notOffered(session, computer, { mode: hands.mode() });
  const warn = (what: string, error: unknown) =>
    hands.warn?.(`${what}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name}`);

  async function look(
    sessionId: string,
    folder: string,
    { page, seq: untilSeq, changedFiles }: AskMaterial,
    turnId: string,
    signal: AbortSignal,
  ): Promise<AskFailure | undefined> {
    const from = performance.now();
    const own = join(askedFolder(computer.home), randomUUID());
    try {
      mkdirSync(own, { recursive: true, mode: 0o700 });
      const file = join(own, 'conversation.txt');
      const out = await open(file, 'wx', 0o600);
      let seq: number;
      try {
        seq = await conversationText(
          (...which) => hands.eventsAfter(sessionId, ...which),
          (part) => out.appendFile(part),
          { recordOf: hands.recordOf, signal, untilSeq, known: hands.knownValues(sessionId) },
        );
      } finally {
        await out.close();
      }
      const unseen: string[] = [];
      const pause = inPieces(signal);
      for (const changed of changedFiles) {
        unseen.push(...unseenFiles(folder, [changed]));
        await pause();
      }
      signal.throwIfAborted();
      const command = askProgram(computer.environment, folder);
      const mark = command && fileMark(command);
      if (!mark) return 'ended';
      const helperId = randomUUID();
      hands.markHelper(helperId);
      const helper = startHelper({
        command,
        args: askArguments(helperId, own),
        cwd: folder,
        environment: askEnvironment(computer.environment, folder, own),
        input: askQuestion(page, file, unseen),
        timeoutMs,
        maxOutputBytes: MAX_REPORT_BYTES,
        signal,
      });
      const reading = readAnswer(await helper.end, hands.knownValues(sessionId));
      await helper.gone;
      if ('failed' in reading) {
        if (reading.noLock) withoutLock.add(mark);
        return reading.failed;
      }
      signal.throwIfAborted();
      hands.writeAnswer(sessionId, {
        turnId,
        at: new Date().toISOString(),
        seq,
        seconds: Math.max(1, Math.round((performance.now() - from) / 1000)),
        program: 'Claude Code',
        ...reading,
      });
      return undefined;
    } finally {
      try {
        rmSync(own, { recursive: true, force: true });
      } catch (error) {
        // The answer stays good. The next start of the daemon removes the text.
        warn('the conversation for another agent could not be removed', error);
      }
    }
  }

  /** The place is free again. Every page that waited for it is told. */
  function free(mine: Run): void {
    clearTimeout(mine.timer);
    current = undefined;
    const told = new Set(mine.givenUp ? waiting : [mine.sessionId, ...waiting]);
    waiting.clear();
    for (const sessionId of told) hands.announce(sessionId);
  }

  async function run(mine: Run, folder: string, material: AskMaterial, turnId: string) {
    const { sessionId, since, halt } = mine;
    let failed: AskFailure | undefined;
    try {
      failed = await look(sessionId, folder, material, turnId, halt.signal);
    } catch (error) {
      failed = halt.signal.aborted ? 'stopped' : 'ended';
      if (failed === 'ended') warn('another agent could not be asked', error);
    }
    if (failed === 'stopped' && mine.isLate) failed = 'time';
    if (failed && !mine.givenUp) failures.set(sessionId, { turnId, since, failed });
    free(mine);
  }

  async function begin(mine: Run, session: AskedSession): Promise<NotOffered | undefined> {
    let material: AskMaterial;
    try {
      material = await orGivenUp(hands.material(mine.sessionId), mine.halt.signal);
    } catch (error) {
      const isStopped = mine.halt.signal.aborted && !mine.isLate;
      if (!isStopped) warn('a session could not be read for another agent', error);
      free(mine);
      return isStopped ? undefined : 'no-file';
    }
    const { page } = material;
    const turn = page.turns.at(-1);
    // One that was asked about has its answer on the page, and one that goes on has nothing to compare.
    const isDone = turn?.heard || page.ask.can === 'none';
    if (mine.halt.signal.aborted || !turn || isDone || !session.folder) {
      free(mine);
      return turn ? undefined : 'no-file';
    }
    mine.turnId = turn.id;
    mine.request = turn.n;
    failures.delete(mine.sessionId);
    void run(mine, realPath(session.folder), material, turn.id).catch((error) =>
      warn('the end of a question to another agent was not told', error),
    );
    hands.announce(mine.sessionId);
    return undefined;
  }

  const of = (sessionId: string) => (current?.sessionId === sessionId ? current : undefined);

  const giveUp = (which: Run | undefined) => {
    if (!which) return;
    which.givenUp = true;
    which.halt.abort();
  };
  const end = () => {
    waiting.clear();
    giveUp(current);
  };
  hands.ending.addEventListener('abort', end, { once: true });
  hands.subscribeRemovals((sessionId) => {
    failures.delete(sessionId);
    waiting.delete(sessionId);
    giveUp(of(sessionId));
  });

  return {
    ask({ id, turns, ask: { can, file } }) {
      const session = hands.session(id);
      const turn = turns.at(-1);
      const looking = of(id);
      // The agent goes on meanwhile. The page says of the question only that it runs.
      if (can === 'none' || !session || !turn)
        return { can: 'none', ...(looking && { since: looking.since, request: looking.request }) };
      // Of the next request nobody asked yet. For that one the place is taken.
      if (looking && (looking.turnId ?? turn.id) === turn.id)
        return { can: 'start', file, state: 'looking', since: looking.since };
      const failure = failures.get(id);
      const shown =
        failure?.turnId === turn.id
          ? { file, state: 'failed' as const, since: failure.since, failed: failure.failed }
          : { file };
      const because = reasonFor(session);
      if (because) return { can: 'copy', because, ...shown };
      if (!current) return { can: 'start', ...shown };
      waiting.add(id);
      // With `since` it is a question about an earlier request here, which can be stopped here too.
      return { can: 'start', because: 'busy', ...shown, ...(looking && { since: looking.since }) };
    },
    async start(sessionId) {
      if (current || hands.ending.aborted) return 'busy';
      const session = hands.session(sessionId);
      const reason = session ? reasonFor(session) : 'no-file';
      if (!session || reason) return reason;
      const late = () => {
        mine.isLate = true;
        mine.halt.abort();
      };
      const mine: Run = {
        sessionId,
        since: new Date().toISOString(),
        halt: new AbortController(),
        timer: setTimeout(late, timeoutMs).unref(),
      };
      current = mine;
      return begin(mine, session);
    },
    stop: (sessionId) => (sessionId === undefined ? current : of(sessionId))?.halt.abort(),
    isClosed: isRefusedRead,
  };
}
