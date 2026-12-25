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
export const ROW_VERSION = 1;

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
 * sensitive file. A reader takes a value that it does not know for 'unread'.
 */
export type Why =
  | 'unread'
  | 'empty'
  | 'absent'
  | 'missing'
  | 'timeout'
  | 'broken'
  | 'open'
  | 'withheld';

/** One run in few words: for the row of the list, for an earlier request and for a step. */
export interface ShortRun {
  /** Core's name of the check, without folder and wrappers. */
  check: string;
  /** The piece of the command line as it was typed, to show and to run again. */
  command: string;
  at: string;
  /** With `counts` and 'unknown', a part of the output is missing: the numbers are not the result. */
  end: 'passed' | 'failed' | 'unknown';
  counts?: Counts;
  /**
   * The command failed, and the record does not say whether this check did: one of these others may
   * have, or, when none is named, another step of the command.
   */
  among?: string[];
  why?: Why;
  /** With 'open': when it began. */
  since?: string;
  /** The command is not here to its end, or was not kept whole, so it cannot be run again from here. */
  half?: true;
  /** The check of a tool. `command` is its name and no command line. */
  tool?: true;
}

export interface Run extends ShortRun {
  step?: string;
  raw?: string;
  /** The numbers of so many runs are added up. 1: of several, and nobody knows how many. */
  sum?: number;
  /** The printed results passed, and the command itself ended with an error. */
  broke?: true;
  /** The records of this run contradict each other. */
  conflict?: true;
  /** Its command names only a part of the tests. */
  part?: true;
  /** Where it ran, when that was another folder. An empty name: not recorded. */
  where?: { name: string; inside: boolean };
  /** Later runs of the same check without a known result, and the last one of them. */
  again?: { times: number; at: string; why: Why; since?: string };
  failed?: Array<{ name: string; reason?: string; at?: string; step?: string }>;
  /** What a failed run printed. `more`: the command line did more than this check. */
  printed?: { text: string; more: boolean; withheld?: true };
  /** Its place in `Facts.after`. Runs with the same later changes share one. */
  after: number;
  /** The same for its last try, when it ran again without a known result. */
  late: number;
}

export interface OtherChange {
  path: string;
  at: string;
  session: string;
  /** Only a name that was given to that session. */
  name?: string;
  /** 'other': in another working tree of the same repository. */
  tree: 'same' | 'other';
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
  changed: Array<{ path: string; at: string; kind: 'code' | 'text'; gone?: true; touched?: true }>;
  /** So many more changed. They stand in the list of files, with `late`. */
  more?: number;
  /** Files that a later command names, of which nobody knows whether they changed. */
  perhaps: string[];
  wrote: Wrote[];
  others: OtherChange[];
  less?: Less<'perhaps' | 'wrote' | 'others'>;
  pauses: number;
  /** Nothing changed after it: read from the steps, or seen by a look at the files. */
  held?: 'record' | 'files';
}

/** A run that says nothing about the files as the agent left them. */
export interface Apart {
  kind: 'trial' | 'stash';
  run: ShortRun;
  file?: string;
  was?: string;
  now?: string;
}

export interface Facts {
  known: 'runs' | 'no-check' | 'no-command' | 'nothing';
  /** The last run of each check, failed ones first. */
  runs: Run[];
  more: number;
  after: After[];
  /** Checks that were started and have no end in the record. */
  started: Array<{ label: string; at: string; step?: string }>;
  apart: Apart[];
  /** Without any run: files of this session that another one changed later. */
  others: OtherChange[];
  /** So many later sessions of this project were not compared. */
  uncompared?: number;
  /** Long commands of which only the beginning is recorded, when another run could stand in the rest. */
  cut: number;
  /** Lines in test files in which only a number changed. */
  numbers: Array<{ path: string; test?: string; before: string; now: string }>;
  git: {
    commits: number;
    last?: { sha?: string; at: string; changedAfter: number };
    pushed?: string;
  };
  pauses: Array<{ from: string; to: string }>;
  /** The agent's own list. `open`: three at most. */
  plan?: { done: number; all: number; open: string[] };
  /** The sentence in which the agent says that tests pass, when no passed run is recorded. */
  claim?: { quote: string; at: string };
  less?: Less<'started' | 'apart' | 'others' | 'numbers' | 'pauses'>;
}

export interface FileSum {
  files: number;
  made: number;
  gone: number;
  perhaps: number;
  added: number;
  removed: number;
  /** The lines of some changes are not recorded, so more were changed. */
  least?: true;
}

export interface ChangedFile {
  path: string;
  at: string;
  kind: 'code' | 'text';
  step?: string;
  raw?: string;
  made?: true;
  gone?: true;
  /** Its path before it was moved. */
  from?: string;
  added: number;
  removed: number;
  least?: true;
  /** Without those that only moved it. */
  changes: number;
  /** The check after whose last run it changed. */
  late?: string;
  /** The person changed an edit of the agent before allowing it. */
  yours?: true;
  /** It holds credentials, so its lines were never kept. */
  withheld?: true;
  /**
   * The lines of the last change. Absent: not recorded. Empty: the file only moved. `left`: at least
   * so many pieces come on a press.
   */
  hunks?: Hunk[];
  left?: number;
}

export interface Files {
  sum: FileSum;
  list: ChangedFile[];
  more: number;
  perhaps: string[];
  wrote: Wrote[];
  less?: Less<'perhaps' | 'wrote'>;
  /** More commands may have written than Salidium keeps. */
  wroteMore?: true;
  /** Changed outside of the project; `scratch` of them in folders for temporary files. */
  outside?: { files: number; scratch: number; paths: string[] };
  /** So many in the project that another agent cannot open: they can hold credentials, by their name. */
  closed?: number;
}

/** How a request ended that has no answer. The error is quoted. */
export interface End {
  how: 'stopped' | 'error' | 'silent';
  at?: string;
  error?: string;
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
  /** Its last words on the way, when there is no answer. */
  spoke?: Said & { id: string };
  end?: End;
  heard?: Heard;
  did: {
    steps: number;
    runs: ShortRun[];
    more: number;
    files: FileSum;
    commits: Array<{ sha?: string; at: string }>;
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
    | 'local-only'
    | 'paired'
    | 'not-this-program'
    | 'not-here'
    | 'other-service'
    | 'busy';
  /** The file of the conversation, for the question to copy. */
  file?: string;
  state?: 'looking' | 'failed';
  since?: string;
  /** Why no answer came, as far as it is known. */
  failed?: 'time' | 'ended' | 'too-long' | 'login' | 'limit' | 'stopped';
}

export type State = 'waits' | 'works' | 'answered' | 'ended';

export interface Waits {
  for: 'permission' | 'answer' | 'person';
  since: string;
  words?: string;
  command?: string;
  /** So many more questions were asked together with this one. */
  more?: number;
}

export interface SessionPage {
  format: typeof PAGE_FORMAT;
  /** Changes with anything in this answer. The page sends it back as `have`. */
  version: string;
  id: string;
  /** The name given to it, when that says more than its first request. */
  name?: string;
  /** How its first request begins. */
  first?: string;
  project: string;
  cwd: string;
  home?: string;
  branch?: string;
  program: string;
  app?: string;
  model?: string;
  /** The recorded span without the pauses at its ends, and the time of the last entry. */
  from?: string;
  to?: string;
  last?: string;
  /** 'ended': over without an answer. 'works' only while the last entry is younger than 15 minutes. */
  state: State;
  waits?: Waits;
  /** All requests. `turns` holds the newest of them, the last one at the end. */
  requests: number;
  turns: PageTurn[];
  facts: Facts;
  files: Files;
  way: { steps: number; from?: string; to?: string };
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
  title?: string;
  command?: string;
  path?: string;
  how: 'done' | 'failed' | 'refused' | 'not-applied' | 'open' | 'unknown';
  exit?: number;
  /** Also a run without a result, so that its exit code never stands there alone. */
  runs: ShortRun[];
  files: number;
  commit?: { sha?: string };
  /** `of`: so many characters were printed. */
  printed?: Words & { of: number; withheld?: true };
}

/** Another agent that did a part of the work, with its report and its steps. */
export interface WayHelper {
  is: 'helper';
  id: string;
  at: string;
  what?: string;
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
  started?: { label: string; at: string };
  apart?: Apart;
  /** Files that changed after the last run of `check`, two of them by name. */
  late?: {
    names: Array<{ name: string; kind: 'code' | 'text' }>;
    more: number;
    check: string;
    gone?: true;
  };
  /** What another agent answered: its first sentence and the number of its points. */
  asked?: { first: string; points: number };
}

/** The answer of the search in all sessions, for as many of them as one answer looks at. */
export interface Found {
  word: string;
  /** So many sessions were searched. */
  of: number;
  /** With what the list may not hold: its title, its project and the time of its last entry. */
  hits: Array<{
    id: string;
    in: 'name' | 'project' | 'id' | 'request' | 'answer' | 'command' | 'file' | 'line' | 'printed';
    text: string;
    title?: string;
    project: string;
    last?: string;
  }>;
  /** So many more sessions hold the word than are listed. */
  more?: number;
  /** Where the next answer goes on. Absent: all sessions were searched. */
  next?: string;
  /** Sessions of which only a part is searched, and sessions that are not read yet. */
  part: number;
  waiting: number;
}
