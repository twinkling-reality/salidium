import type { CanonicalEvent, Hunk } from './events.ts';

/**
 * What the daemon answers for the page of one session and for its row in the list. The daemon works
 * all of it out. A reader prints it: it checks `format` of a page and `v` of a row, and takes the
 * rest as it comes, because daemon and interface are delivered together.
 *
 * Everything here is recorded or quoted. A field that is absent says that the fact is not known,
 * never that there was nothing.
 */
export const PAGE_FORMAT = 1;
/** Rows that were made by another version count as missing and are made again. */
export const ROW_VERSION = 9;

type ExplanationEvent = Extract<CanonicalEvent, { kind: 'salidium.explanation' }>;

/** Quoted words as recorded. */
export interface Words {
  text: string;
  /**
   * `n` characters were cut out at this place when the words were recorded; 0 when nobody counted
   * them. `raw` is the record that still holds them.
   */
  gap?: { at: number; n: number; raw?: string };
  /** So many characters are not in this answer and come on a press. */
  left?: number;
}

export interface Said extends Words {
  at: string;
}

export interface Counts {
  passed?: number;
  failed?: number;
  skipped?: number;
}

/** How many entries of a list were left out. A list that is not named here is whole. */
export type Less<List extends string> = Partial<Record<List, number>>;

/**
 * Why no result is known. 'absent': the check itself did not start. 'missing': another program of
 * its command was not found. 'withheld': its output was not kept, because the command read a
 * sensitive file. 'maybe-refused': its command was interrupted or never allowed to begin, and the
 * record does not show which. 'not-reached': an earlier step of its command failed. 'port-in-use': the
 * address of its server was taken. 'no-end': its command went on, or left no end in the record.
 * 'exit-hidden': the command ended well, and the exit code of the check is not in the record.
 * 'part-hidden': the output lacks something. 'tests-only': its tests all passed, and an error outside
 * of them would not stand in the output. 'result-shared', 'failure-shared': a result or a failure
 * was printed, and it may be that of another step. 'script-goes-on', 'script': of a script of the
 * project, whose output does not say how it ended or what it checked. 'maybe-skipped': the command may
 * have passed the check over. A reader takes a value that it does not know for 'unread'.
 */
export type Why =
  | 'unread'
  | 'empty'
  | 'absent'
  | 'missing'
  | 'timeout'
  | 'broken'
  | 'maybe-refused'
  | 'open'
  | 'withheld'
  | 'not-reached'
  | 'port-in-use'
  | 'no-end'
  | 'exit-hidden'
  | 'part-hidden'
  | 'tests-only'
  | 'result-shared'
  | 'failure-shared'
  | 'script-goes-on'
  | 'script'
  | 'maybe-skipped';

/**
 * Where a check ran. Without a name: in the folder of the session (`inside`), in several folders, or
 * not recorded.
 */
export interface RunFolder {
  name: string;
  inside: boolean;
  several?: true;
}

/**
 * One run in few words: for the row of the list, for an earlier request and for a step. It has every
 * mark that limits the result, so that none of these says more than the page says of the same run.
 */
export interface ShortRun {
  /** Core's name of the check, without folder and wrappers. */
  check: string;
  /** Its command ran it so many times, and nobody can tell their results apart. */
  runs?: number;
  /** The piece of the command line as it was typed, to show. What runs it again is `Run.rerun`. */
  command: string;
  at: string;
  /** 'unknown': no result, and `why` says why. */
  end: 'passed' | 'failed' | 'unknown';
  counts?: Counts;
  /**
   * The command failed, and the record does not say whether this check did: one of these others may
   * have. Three are named, `amongMore` counts the rest. `amongStep`: another step may have, which is
   * no check. It is always there when no other check is named.
   */
  among?: string[];
  amongMore?: number;
  amongStep?: true;
  /**
   * The printed results passed, and the command ended with an error. 'check': nothing else in it can
   * have failed. 'command': another step may have, and the record does not say which one did.
   */
  broke?: 'check' | 'command';
  /** The records of this run contradict each other. */
  conflict?: true;
  /**
   * Its command names files or tests, or it is a script of the project. Whether it covered all tests
   * is not recorded.
   */
  part?: true;
  /** The numbers of so many runs are added up. 1: of several, and nobody knows how many. */
  sum?: number;
  /** Where it ran, when that was another folder. */
  where?: RunFolder;
  /**
   * Later runs of the same check without a known result, and the last one of them. `counts`: what was
   * printed then, which may not be its result.
   */
  again?: { times: number; at: string; why: Why; counts?: Counts };
  /**
   * A later run of the same check has no end in the record. It stands in `Facts.started`. 'call':
   * nobody knows whether it began.
   */
  later?: 'run' | 'call';
  /**
   * With 'tests-only': an earlier run of the same check had these numbers. Tests failed in it, and it
   * ran more of them, so nobody knows whether this run holds those.
   */
  before?: Counts;
  /** Why no result is known. The numbers in `counts` were printed then and may not be the result. */
  why?: Why;
  /** With 'open': when it began. */
  since?: string;
  /** With 'open': it runs no more, and only its end is not recorded. */
  left?: true;
  /**
   * With 'open': when recording was paused after that. It can have ended in the pause, so nobody knows
   * whether it still runs.
   */
  paused?: string;
  /** The command is not here to its end, or was not kept whole. */
  half?: true;
  /** The check of a tool. `command` is its name and no command line. */
  tool?: true;
  /** The person ran it, and not the agent. Of the run at a step the step says it. */
  byPerson?: true;
}

export interface Run extends ShortRun {
  step?: string;
  raw?: string;
  /**
   * Only where all of a command stands, because nobody knows which step of it failed: the folder in
   * which it began, when that was not the one of the session. `where` is the folder of the check.
   */
  began?: ShortRun['where'];
  /** The branch on which it began. Only in a session that was on several, and when it is recorded. */
  branch?: string;
  /**
   * What runs this check again when it is pasted in the folder of the session, with the folder, the
   * variables, the brackets and the checks that its command has before it. It ends behind the check.
   * `entire`: that is all of its command, and more than the piece that is shown. Absent: not known,
   * or something else would run with it, so nothing may be offered.
   */
  rerun?: { command: string; entire?: true };
  failed?: Array<{ name: string; reason?: string; at?: string; step?: string }>;
  /**
   * What a failed run printed. `more`: the command line did more than this check. `tail`: only the
   * end stands here, and more is recorded before it. `rest`: it ends with the result of the run, and
   * more was printed after that. `withheld`: the rest of it was not kept, and without a text nothing
   * was.
   */
  printed?: { text: string; more: boolean; tail?: true; rest?: true; withheld?: true };
  /** Its place in `Facts.after`. Runs with the same later changes share one. */
  after: number;
}

export interface OtherChange {
  path: string;
  at: string;
  session: string;
  /** Only a name that was given to that session. */
  name?: string;
  /** 'other': in another working tree of the same repository. */
  tree: 'same' | 'other';
  /** It is the session of a subagent that this one began. */
  helper?: true;
}

/** What all changes of other sessions have in common. */
export interface OtherSum {
  sessions: number;
  /** So many of them are those of subagents that this one began. */
  helpers?: number;
  /** The time of the newest one. */
  at: string;
  trees: Array<OtherChange['tree']>;
}

/** A command that may have written files that nobody listed. */
export interface Wrote {
  /** The name of its program, as `npm run build`, or how the command begins. */
  what: string;
  times: number;
  step?: string;
  /** It is the name of a tool and no command. */
  tool?: true;
}

/** What came after a run. */
export interface After {
  /** `back`, `lost`, `mayGo`: as in `ChangedFile`. One that may be there again is not `gone`. */
  changed: Array<{
    path: string;
    at: string;
    kind: 'code' | 'text';
    gone?: true;
    back?: true;
    lost?: true;
    mayGo?: true;
  }>;
  /** So many more changed. They stand in the list of files, with `late`. */
  more?: number;
  /** Files that a later command names, of which nobody knows whether they changed. */
  perhaps: string[];
  /** As in `Files`, when they changed after the run. */
  shared?: string[];
  wrote: Wrote[];
  /** Each file once, those of this session first, and five at most. */
  others: OtherChange[];
  /** When not all changes of other sessions stand in `others`: over all of them. */
  otherSum?: OtherSum;
  less?: Less<'perhaps' | 'shared' | 'wrote' | 'others'>;
  pauses: number;
  /** Nothing changed after it: read from the steps, or seen by a look at the files. */
  held?: 'record' | 'files';
}

/** A run that says nothing about the files as the agent left them. */
export interface Apart {
  /** 'other': another branch or commit was checked out, and it is `on`. */
  kind: 'trial' | 'stash' | 'other';
  run: ShortRun;
  on?: string;
  file?: string;
  was?: string;
  now?: string;
}

export interface LostTest {
  kind: 'deleted' | 'moved' | 'renamed' | 'skipped';
  name: string;
  folder?: true;
}

export interface Facts {
  /**
   * 'waits': no check ran, and one waits for a permission. 'unanswered': one did, and no answer is
   * recorded. 'refused': one was not permitted. 'blocked': a hook kept it from beginning.
   */
  known:
    | 'runs'
    | 'waits'
    | 'unanswered'
    | 'refused'
    | 'blocked'
    | 'no-check'
    | 'no-command'
    | 'nothing';
  /** The last run of each check, failed ones first. */
  runs: Run[];
  more: number;
  after: After[];
  /**
   * Checks that were started and have no end in the record, and at the end the command at which the
   * agent was when nothing more came. `called`: as in `WayStep`. `left`, `paused`: as in `ShortRun`.
   */
  started: Array<{
    label: string;
    at: string;
    step?: string;
    where?: RunFolder;
    called?: true;
    left?: true;
    paused?: string;
  }>;
  /** Test files or folders deleted, moved, renamed, or with skipped tests before a passing check. */
  lostTests?: LostTest[];
  /**
   * What else went on beside the agent and has no end in the record. `lately`: the last entry is so
   * new that it can still run.
   */
  background?: { helpers: number; commands: string[]; lately?: true };
  apart: Apart[];
  /** Stashes made in this session that have not been popped or dropped. */
  stashes?: Array<{ at: string; where?: RunFolder; step?: string }>;
  /** Without any run: files of this session that another one changed later. As in `After`. */
  others: OtherChange[];
  otherSum?: OtherSum;
  /** So many later sessions of this project were not compared. */
  uncompared?: number;
  /** Long commands of which only the beginning is recorded, when another run could stand in the rest. */
  cut: number;
  /** Lines in test files in which only a number changed. */
  numbers: Array<{ path: string; test?: string; before: string; now: string }>;
  git: {
    /** Of the project in which the session took place. */
    commits: number;
    /**
     * `perhapsAfter`: so many more files are named by a command after it that may have changed them.
     * `leftOut`: these changed before it, and no recorded commit has their last change.
     */
    last?: PageCommit & {
      changedAfter: number;
      perhapsAfter?: number;
      leftOut?: LeftOut;
    };
    pushed?: string;
    /** What was pushed then, when it was only another branch than that of the page. */
    pushedBranch?: string;
    /** So many of `commits` were made after that push, so it did not take them with it. */
    pushedBefore?: number;
    /** Commits outside of the project, in so many folders. */
    elsewhere?: { n: number; folders: number; last: PageCommit };
    /** Of these the record does not show whether they were made. `at`: that of the last one. */
    unsure?: { commits?: { n: number; at: string }; pushes?: { n: number; at: string } };
  };
  pauses: Array<{ from: string; to: string }>;
  /** The agent's own list. `open`: three at most. */
  plan?: { done: number; all: number; open: string[] };
  /** The sentence in which the agent says that tests pass, when no passed run is recorded. */
  claim?: { quote: string; at: string; tests: boolean };
  less?: Less<'started' | 'background' | 'apart' | 'others' | 'numbers' | 'pauses'>;
}

export interface FileSum {
  files: number;
  made: number;
  gone: number;
  /** So many of them a later command may have put back. `lost`: of those. `mayGo`: none of those. */
  back?: number;
  lost?: number;
  mayGo?: number;
  perhaps: number;
  /** Of a request: a command of it may have changed files that nobody can name. */
  more?: true;
  added: number;
  removed: number;
  /** The lines of some changes are not recorded, so more were changed. */
  least?: true;
  /**
   * So many changes made these lines, when the lines of one of the files are added up over several:
   * then a line that was changed twice counts twice.
   */
  changes?: number;
}

export interface ChangedFile {
  path: string;
  at: string;
  kind: 'code' | 'text';
  step?: string;
  raw?: string;
  made?: true;
  gone?: true;
  /** The step of a later command that may have put it back as it was. */
  back?: string;
  /** With `back`: it was new, so then it is gone. */
  lost?: true;
  /** With `lost`: it was not new, and that command may have moved or deleted it. */
  mayGo?: true;
  /** Its path before it was moved. */
  from?: string;
  added: number;
  removed: number;
  least?: true;
  /** Without those that only moved it. */
  changes: number;
  /**
   * The check after whose last run with a result it changed. `lateAgain`: a later run of it has none.
   * `lateApart`: a later run of it stands in `Facts.apart`.
   * `lateWhere`: where that run took place, when another run on the page has the same name.
   * `lateRuns`: as `ShortRun.runs`.
   */
  late?: string;
  lateAgain?: true;
  lateApart?: true;
  lateWhere?: RunFolder;
  lateRuns?: number;
  /** The person changed an edit of the agent before allowing it. */
  yours?: true;
  /** It holds credentials, so its lines were never kept. */
  withheld?: true;
  /** A new file whose lines stand in the record `raw` and not here. */
  inRecord?: true;
  /**
   * The lines of the last change. Absent: not recorded. Empty: the file only moved. `left`: at least
   * so many pieces come on a press.
   */
  hunks?: Hunk[];
  left?: number;
}

/** So many files, and the paths of the first of them. */
export interface NamedFiles {
  files: number;
  paths: string[];
}

/**
 * `least`: others may be left out too. `perhaps`: a command came after the change of each of these, and
 * nothing tells what it did.
 */
export interface LeftOut extends NamedFiles {
  least?: true;
  perhaps?: true;
}

export interface Files {
  sum: FileSum;
  list: ChangedFile[];
  more: number;
  /** Files that a command names, of which nobody knows whether they changed. */
  perhaps: string[];
  /**
   * Files whose change is recorded, and not whose it was: another command or another session worked
   * here at the same time. `sum.perhaps` counts them too.
   */
  shared?: string[];
  wrote: Wrote[];
  less?: Less<'perhaps' | 'shared' | 'wrote'>;
  /** Created here and deleted again. Only the requests that did it count them. */
  passed?: NamedFiles;
  /** More commands may have written than Salidium keeps. */
  wroteMore?: true;
  /** All of these files lie in another folder of the project. */
  folder?: RunFolder;
  /**
   * Changed outside of this folder; `scratch` of them in folders for temporary files. `own`: so many
   * are settings, plans or memory of a program that runs agents. `trees`: these lie in other working
   * trees of the project, and of `perhaps` more only the words of commands tell. The other `perhaps`:
   * so many more elsewhere that only such words name. Their paths stand behind those of `files`.
   */
  outside?: {
    files: number;
    scratch: number;
    own?: Array<{ program: string; files: number }>;
    trees?: { files: number; perhaps: number; names: string[]; more?: number };
    perhaps?: number;
    paths: string[];
  };
  /** So many in the project that another agent cannot open: they can hold credentials, by their name. */
  closed?: number;
}

/**
 * How a request ended whose last turn gave no answer. The error is quoted. With 'stopped' it is the
 * reason for which its program ended the turn. Without one the person stopped it.
 */
export interface End {
  how: 'stopped' | 'error' | 'silent';
  at?: string;
  error?: string;
  /** With 'silent': when recording was paused, when nothing of the request came after that. */
  paused?: string;
}

/** What another agent answered about one request. `seq`: up to which entry the record went then. */
export interface Heard {
  at: string;
  seq: number;
  seconds: number;
  program: string;
  model: string;
  text: string;
}

export interface PageCommit {
  sha?: string;
  at: string;
  /** Where it was made, when that was outside of the project. */
  where?: RunFolder;
  /** In the project: the branch that Git named with it, when that is not the one of the page. */
  branch?: string;
}

export interface PageTurn {
  id: string;
  n: number;
  at?: string;
  /** Absent: the record has no words of the person here. */
  asked?: Words;
  added: Said[];
  answer?: Said;
  /** What the agent added after its answer without a new request. */
  later: Said[];
  /**
   * How it ended when the agent went on and gave no answer to that, and its last words on the way.
   * Both can stand beside an earlier answer to the same request, and came after it.
   */
  spoke?: Said & { id: string };
  end?: End;
  /** By the person, with a later request. Whether its changes were undone too is in no record. */
  takenBack?: true;
  heard?: Heard;
  did: {
    steps: number;
    runs: ShortRun[];
    more: number;
    files: FileSum;
    commits: PageCommit[];
  };
  less?: Less<'added' | 'later' | 'commits'>;
}

/** The one question to another agent, about the last request. Its answer stands there as `heard`. */
export interface Ask {
  /** 'none' also while there is no answer that could be compared. */
  can: 'start' | 'copy' | 'none';
  because?:
    | 'no-file'
    | 'no-program'
    | 'no-lock'
    | 'wide-folder'
    | 'no-folder'
    | 'no-calls'
    | 'local-only'
    | 'paired'
    | 'not-this-program'
    | 'not-here'
    | 'other-service'
    | 'held-back'
    | 'busy';
  /** The file of the conversation, for the question to copy. */
  file?: string;
  state?: 'looking' | 'failed';
  /** With 'none' and with 'busy': another agent looks at an earlier request here since then. */
  since?: string;
  /** With 'none': the number of that request, when it is known. */
  request?: number;
  /** Why no answer came, as far as it is known. */
  failed?: 'time' | 'ended' | 'too-long' | 'login' | 'limit' | 'stopped';
}

export type State = 'waits' | 'works' | 'answered' | 'ended';

/**
 * What the agent waits for. With the state 'ended' it asked for that and does not wait any more: its
 * program is not there, and no answer is recorded.
 */
export interface Waits {
  for: 'permission' | 'answer' | 'person';
  since: string;
  words?: string;
  /** Of a long one the beginning and the end, with a line of three dots between them. */
  command?: string;
  /** So many characters are left out there. */
  left?: number;
  /** So many more questions were asked together with this one. */
  more?: number;
}

export interface SessionPage {
  format: typeof PAGE_FORMAT;
  /** Changes with anything in this answer. The page sends it back as `have`. */
  version: string;
  id: string;
  /**
   * The name given to it, when that says more than its first request. Where neither is recorded, how
   * the last answer begins.
   */
  name?: string;
  /** How its first request begins. */
  first?: string;
  project: string;
  cwd: string;
  home?: string;
  /** The one at the end. */
  branch?: string;
  /** The record names another one before. Then `Run.branch` is that of a run, and not `branch`. */
  switched?: true;
  program: string;
  app?: string;
  /** The last one. */
  model?: string;
  /** When more than one answered: each once, in the order of its first use. */
  models?: string[];
  /**
   * When the record begins, how far it goes, and the time of the last entry. A session that began in
   * a pause is recorded since the end of that pause.
   */
  from?: string;
  to?: string;
  last?: string;
  /** When its program was closed. Only when the record says so, and nothing came after it. */
  closed?: string;
  /**
   * 'ended': the last turn gave no answer. 'works' only while the last entry is younger than 15
   * minutes, 'waits' while it is younger than three days, and both only when this computer was not
   * started since. Neither, once recording was paused after the last entry.
   */
  state: State;
  /**
   * Since when recording is paused, in a session that was not over then. What happens in it now is
   * not recorded, so this is said in the place of its state.
   */
  paused?: string;
  waits?: Waits;
  /**
   * The command at which the agent is while it works. A check stands in `facts.started`. `called`: as
   * in `WayStep`.
   */
  now?: { command: string; title?: string; since: string; called?: true };
  /** All requests. `turns` holds the newest of them, the last one at the end. */
  requests: number;
  turns: PageTurn[];
  facts: Facts;
  files: Files;
  /**
   * `titled`: some of its commands have a title in the words of the agent. `helpers`: so many other
   * agents worked for it. `said`: it has no step, but the agent said more than stands at the top.
   */
  way: { steps: number; from?: string; to?: string; titled?: true; helpers?: number; said?: true };
  written: {
    state: 'ready' | 'writing' | 'failed' | 'off' | 'not-here' | 'none';
    at?: string;
  } & Partial<Pick<ExplanationEvent, 'model' | 'what' | 'why' | 'how' | 'approachChange'>>;
  ask: Ask;
  /** When the person put it away. */
  away?: string;
  /** For Settings. */
  usage?: {
    messages: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
}

/** What a page left out, on a press: older requests or further changed files. */
export interface PageMore {
  turns?: PageTurn[];
  files?: ChangedFile[];
  more: number;
}

/** The steps of one request, on a press. */
export interface PageWay {
  turn: string;
  entries: WayEntry[];
  /** So many entries of the request follow. Behind a step of another agent only `WayHelper.more` counts. */
  more: number;
}

export type WayEntry = WaySaid | WayStep | WayHelper;

export interface WaySaid extends Said {
  is: 'said';
  id: string;
}

export interface WayStep {
  is: 'step';
  id: string;
  raw?: string;
  at: string;
  end?: string;
  /** What a command is for, in the words of the agent. */
  title?: string;
  /** What Salidium calls a step that is no command, as "Read src/cart.ts". */
  name?: string;
  command?: string;
  path?: string;
  /** 'blocked': by a hook. 'maybe-refused': as in `Why`. */
  how:
    | 'done'
    | 'failed'
    | 'interrupted'
    | 'refused'
    | 'blocked'
    | 'maybe-refused'
    | 'not-applied'
    | 'open'
    | 'unknown';
  /** With 'open': only its call is recorded and nobody knows that it began. It may wait for a yes. */
  called?: true;
  /** With 'open': as in `ShortRun`. */
  left?: true;
  /** With 'open': as in `ShortRun`. */
  paused?: string;
  exit?: number;
  /** As in `ShortRun`. */
  byPerson?: true;
  /** Also a run without a result, so that its exit code never stands there alone. */
  runs: ShortRun[];
  files: number;
  /** `more`: so many others were made in the same step. */
  commit?: { sha?: string; more?: number };
  /**
   * `of`: so many characters were printed. In a list a long output has its beginning and its end:
   * then `gap` counts all that is missing between them, and `left` of that comes with the step alone.
   * `withheld`: the rest of it was not kept, and without a text nothing was.
   */
  printed?: Words & { of: number; withheld?: true };
}

/** Another agent that did a part of the work, with its report and its steps. */
export interface WayHelper {
  is: 'helper';
  id: string;
  at: string;
  what?: string;
  /** Which of its agents the program took, by the name that it has there. */
  kind?: string;
  report?: Words;
  steps: WayStep[];
  /** So many of its steps were left out. */
  more?: number;
}

/** A row of the list, made out of the page and of nothing else. */
export interface SessionRow {
  /** `ROW_VERSION` when it was made. */
  v: number;
  name?: string;
  first?: string;
  /** The branch on which it worked last. */
  branch?: string;
  /** How its last request begins, when it has more than one. */
  latest?: string;
  requests: number;
  /** 'blank': no request, no answer, no command and no change is recorded. */
  state: State | 'blank';
  waits?: Waits;
  /** Sentences of the answer that end with a question mark: two at most. */
  questions?: { list: string[]; more: number };
  end?: End;
  /** The last title of the answer and the number of points under it. */
  ends?: { title: string; points: number };
  known: Facts['known'];
  run?: ShortRun;
  more: number;
  started?: { label: string; at: string; called?: true; left?: true; paused?: string };
  lostTests?: LostTest[];
  apart?: Apart;
  /**
   * Files that changed after the last run of `check` with a result, two of them by name. `again`: a
   * later run of it has none. `where`, `runs`, `apart`: as in `ChangedFile`. `gone`: whether all of these files
   * or some of them were deleted.
   */
  late?: {
    names: Array<{ name: string; kind: 'code' | 'text' }>;
    more: number;
    check: string;
    where?: RunFolder;
    runs?: number;
    again?: true;
    apart?: true;
    /** As `ChangedFile.back`, of all of these files or some of them. `lost`: of all of those or some. */
    back?: 'all' | 'some';
    lost?: 'all' | 'some';
    gone?: 'all' | 'some';
  };
  /**
   * No code is known to have changed after the result in `run`, but some may have: by a command of
   * which only the words are known, or while something else worked in the project too.
   */
  perhaps?: true;
  /** So many files changed outside of this folder, without `own`, when none in it did. */
  outside?: number;
  /** As in `Files.outside`, when no other file changed. */
  own?: Array<{ program: string; files: number }>;
  /** What another agent answered: its first sentence and the number of its points. */
  asked?: { first: string; points: number };
}

/** The answer of the search in all sessions, for as many of them as one answer looks at. */
export interface Found {
  word: string;
  /** So many sessions were searched. */
  of: number;
  /**
   * With what the list may not hold: its title, the name and the folder of its project, and the time
   * of its last entry.
   */
  hits: Array<{
    id: string;
    in: 'name' | 'project' | 'id' | 'request' | 'answer' | 'command' | 'file' | 'line' | 'printed';
    text: string;
    title?: string;
    project: string;
    root?: string;
    last?: string;
  }>;
  /** So many more sessions hold the word than are listed. */
  more?: number;
  /** Where the next answer goes on. Absent: all sessions were searched. */
  next?: string;
  /**
   * Sessions of which a request, an answer, the name of a file or a command is searched only in part,
   * and sessions that are not read yet.
   */
  part: number;
  waiting: number;
}
