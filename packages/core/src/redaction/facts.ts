import type { CanonicalEvent, StoredEvent, ToolResult } from '@salidium/protocol';
import { type CommandWrites, commandWrites, type Strayed } from '../shell/commandWrites.ts';
import { spend } from '../shell/readingSteps.ts';
import { judgeCommand, namesFiles } from '../state/didWrite.ts';
import type { Activity } from '../state/runState.ts';
import {
  type CommandReading,
  detectDestructiveCommand,
  readCommand,
} from '../verification/classifyCommand.ts';
import { deriveVerifications } from '../verification/deriveVerification.ts';
import { SUPPRESSED } from './sensitivePaths.ts';

/**
 * What a session records of a command beside its words: which files it changes, which checks it runs
 * and how they ended. Redaction may hide any text, but it never changes one of these.
 */
export type Facts = readonly Fact[];
type Fact = Readonly<Record<string, unknown>>;

/** Names in a command are read from here where the event does not say in which folder it ran. */
const FOLDER = '/work/project';

/** Which files the words of a command change, and which checks they run. */
export function factsOfCommand(command: string, cwd = FOLDER): Facts {
  const writes = commandWrites(command, cwd);
  const read = readCommand(command, cwd, writes);
  const { checks, lastWorkingStep, git, outputs, writers, worksBesideGit } = read;
  const steps = [
    // Whether a file has its whole text from the command only counts while the command is read.
    ...writes.files.map(({ whole: _, tries: __, ...file }) => ({ is: 'file', ...file })),
    ...writes.files.flatMap(({ path, tries = [] }) =>
      tries.map((one) => ({ is: 'tried before', path, ...one })),
    ),
    ...writes.unread.map((step) => ({ is: 'unread', ...step })),
    ...checks.map((check) => ({ is: 'check', ...check })),
    // The words of other programs can be hidden: they are no names that the record is asked for.
    ...(writes.steps ?? []).map(({ words, ...step }) => ({
      is: 'step',
      ...step,
      ...(namesFiles(step) ? { words } : {}),
    })),
    ...(lastWorkingStep === undefined ? [] : [{ is: 'works', place: lastWorkingStep }]),
  ];
  // A hidden text is shorter or longer than it was, so only the order of the places can stay.
  const places = [
    ...new Set(
      steps.flatMap(({ place, ...one }) => ['needs' in one ? (one.needs ?? place) : place, place]),
    ),
  ].sort((a, b) => a - b);
  const nths = new Map(places.map((place, nth) => [place, nth]));
  const nth = (place: unknown) => (typeof place === 'number' ? nths.get(place) : undefined);
  return [
    ...steps.map((step) => ({
      ...step,
      place: nth(step.place),
      ...('needs' in step ? { needs: nth(step.needs) } : {}),
    })),
    {
      is: 'command',
      git,
      outputs,
      writers,
      worksBesideGit,
      destroys: detectDestructiveCommand(command)?.id,
    },
  ];
}

type Failed = Extract<CanonicalEvent, { kind: 'tool.failed' }>;
type Completed = Extract<CanonicalEvent, { kind: 'tool.completed' }>;
type Ended = Failed | Completed;
type CommandResult = Extract<ToolResult, { kind: 'command' }>;

/** The result of a command as a session keeps it, also of a call that failed. */
function resultOf(event: Ended): CommandResult | undefined {
  if (event.kind === 'tool.completed')
    return event.result.kind === 'command' ? event.result : undefined;
  return {
    kind: 'command',
    exit: event.exit?.observation === 'explicit' ? event.exit : { observation: 'unknown' },
    outputExcerpt: event.errorExcerpt,
    outputChars: event.errorExcerpt.length,
    truncated: false,
    interrupted: event.interrupted || event.cause === 'interrupted' || undefined,
    timedOut: event.cause === 'timeout' || undefined,
  };
}

/** Tells of each result of a command how its checks and changes ended. */
export function resultReader(command: string, cwd = FOLDER): (event: Ended) => Facts {
  const known = new Map<string, CommandWrites>();
  const writesFrom = (strayed: Strayed): CommandWrites => {
    const key = JSON.stringify([...strayed]);
    const writes = known.get(key) ?? commandWrites(command, cwd, strayed);
    known.set(key, writes);
    return writes;
  };
  const reading = readCommand(command, cwd, writesFrom(new Map()));
  return (event) => factsOfResult(command, cwd, event, reading, writesFrom);
}

function factsOfResult(
  command: string,
  cwd: string,
  event: Ended,
  reading: CommandReading,
  /** What the command writes when it did not get into some of the folders it went to. */
  writesFrom: (strayed: Strayed) => CommandWrites,
): Facts {
  const result = resultOf(event);
  if (!result) return [];
  // A letter of an output costs less than one of a command, where each reader looks at it.
  spend(200 + Math.ceil((command.length + result.outputExcerpt.length) / 3));
  const stored = { ...event, seq: 0 } as StoredEvent;
  const activity: Activity = {
    callId: event.callId,
    toolName: 'Bash',
    kind: 'command',
    title: '',
    input: { kind: 'command', command, cwd },
    reading,
    status: event.kind === 'tool.failed' ? 'failed' : 'completed',
    startedAt: event.ts,
    seqCalled: 0,
    result,
    exit: result.exit,
    isError: event.kind === 'tool.failed',
    eventIds: [],
  };
  const { steps } = writesFrom(new Map());
  const judged = steps && judgeCommand(steps, stored);
  const strayed: Strayed = judged?.strayed ?? new Map();
  const writes = writesFrom(strayed);
  return [
    ...deriveVerifications(activity, 0, cwd).map((one) => ({
      is: 'result',
      check: one.check,
      folder: one.folder,
      method: one.method,
      runner: one.runner,
      scope: one.scope,
      outcome: one.outcome,
      outcomeEpistemic: one.outcomeEpistemic,
      counts: one.counts,
      caveats: one.caveats,
      others: one.others,
    })),
    ...writes.files.map((write) => ({
      is: 'change',
      path: write.path,
      did: judged?.did(write),
      passed: judged?.hasPassed(write.place),
    })),
    ...writes.unread.map(({ what, place }) => ({
      is: 'unread',
      what,
      mayWrite: judged?.mayWrite(place),
    })),
    {
      is: 'output',
      strayed: steps?.flatMap(({ place }, nth) =>
        strayed.has(place) ? [[nth, strayed.get(place)]] : [],
      ),
      inCommit: /(?:^|\s)(\d+) files? changed(?=,|\s|$)/.exec(result.outputExcerpt)?.[1],
    },
  ];
}

/** Whether each check and each change ended the same at the same place, whatever else is told of it. */
export function sameEnds(before: Facts, after: Facts): boolean {
  const ends = (facts: Facts) =>
    facts.map(({ is, folder, outcome, path, did, passed, mayWrite, strayed }) => ({
      is,
      folder,
      outcome,
      path,
      did,
      passed,
      mayWrite,
      strayed,
    }));
  return sameFacts(ends(before), ends(after));
}

/**
 * What is hidden in a name, with the quotes that a shell needs around it. The name of a check is
 * without what looks like a redirection, which can be the first word of it.
 */
const HIDDEN = new RegExp(
  `["']?(?:(?:\\[contents )?${SUPPRESSED.slice('[contents '.length, -1)}\\]|\\[[A-Z_]+(?:#\\d+)?\\])["']?`,
  'g',
);

/** Whether the facts are the same, apart from what is hidden in a name. */
export function sameFacts(before: Facts, after: Facts): boolean {
  return same(before, after);
}

function same(before: unknown, after: unknown): boolean {
  spend(1);
  if (Object.is(before, after)) return true;
  if (typeof before === 'string' && typeof after === 'string')
    return samePart(before.replace(/\s+/g, ' '), after.replace(/\s+/g, ' '));
  if (typeof before !== 'object' || typeof after !== 'object' || !before || !after) return false;
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].every((name) =>
    same((before as Record<string, unknown>)[name], (after as Record<string, unknown>)[name]),
  );
}

/** Whether a name is the same apart from what is hidden in it. The name of a check has other gaps. */
function samePart(before: string, after: string): boolean {
  const parts = after.replace(HIDDEN, '\0').split('\0');
  if (parts.length === 1) return false;
  let from = 0;
  for (const [i, part] of parts.entries()) {
    const at = i === parts.length - 1 ? before.length - part.length : before.indexOf(part, from);
    if (at < from || !before.startsWith(part, at) || (i === 0 && at > 0)) return false;
    from = at + part.length;
  }
  return true;
}

/** Whether a word is a part of the name of a file that the facts tell, which a page shows anyway. */
export function isInAName(word: string, facts: Facts): boolean {
  spend(facts.length);
  return facts.some(({ path }) => typeof path === 'string' && path.includes(word));
}

/**
 * The most of `items` that can be hidden with the same facts, found by halves: what changes one
 * alone stays. `tries` bounds the work on a long text, and what is not asked then is hidden.
 */
export function mostThatKeeps<T>(
  items: readonly T[],
  keepsFacts: (some: T[]) => boolean,
  tries: number,
): T[] {
  let taken: T[] = [];
  let left = tries;
  const take = (part: readonly T[]) => {
    if (part.length === 0) return;
    left -= 1;
    spend(taken.length + part.length);
    const some = [...taken, ...part];
    if (left < 0 || keepsFacts(some)) taken = some;
    else if (part.length > 1) {
      take(part.slice(0, part.length >> 1));
      take(part.slice(part.length >> 1));
    }
  };
  take(items);
  return taken;
}
