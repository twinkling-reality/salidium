import { failingCheckText, type SessionView } from '@salidium/core';
import { cut, inOneLine, near, type Say, wordsIn } from '@salidium/core/facts';
import type { ConcurrentCollisionRef, SessionPage } from '@salidium/protocol';
import { factLines } from '../pageText.ts';
import { plainLine } from '../render.ts';
import type { CheckSessionResult } from './checkSession.ts';

/*
 * What `check-session` and the tool for agents say of a session: the recorded lines of its page,
 * then why the exit code is what it is, then who else is at work on the same files.
 */

/** So many names stand in one line. The rest is counted. */
const NAMES = 6;
const SESSIONS = 4;

/** Shortens a path or a command as the page does. */
type Shorten = (text: string) => string;

/** So many letters name a command, as in the list of commands on the page. */
const COMMAND = 80;
/** Fewer of them come from its beginning, because a file or the check of a chain stands at the end. */
const BEGINNING = 30;

/** A command can be a whole script. Of a long one the beginning and the end are named. */
function shortCommand(command: string): string {
  if (command.length <= COMMAND) return command;
  // The end begins with a word, unless much of a long one stands in it, as of the path of a test.
  const end = command.slice(BEGINNING - COMMAND).replace(/^(?:\p{Cs}|\S{0,15}(?=\s))/u, '');
  return cut(command, BEGINNING) + end;
}

type FailedRun = SessionView['verified']['runs'][number];

/**
 * A failed check with its result, by the words that ran it and not by all of its command. In front
 * of a pipe or of other steps it would be cut away. The folder is named when it is not `cwd`.
 */
export function failedCheck(run: FailedRun, cwd: string | undefined): string {
  const { check, command, place = 0, folder, label } = run;
  if (check === undefined) return `${command}: ${label}`;
  const typed = command.slice(place);
  const starter = typed.slice(0, Math.max(0, typed.indexOf(check)));
  const where = folder && folder !== cwd ? `, in ${folder}` : '';
  return `${/[;&|\n]/.test(starter) ? '' : starter}${check}: ${label}${where}`;
}

function failureLine(failure: string, shorten: Shorten): string {
  const result = failure.lastIndexOf(': ');
  if (result < 0) return shorten(failure);
  return shortCommand(shorten(failure.slice(0, result))) + shorten(failure.slice(result));
}

const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;

/** The first names, and how many of `n` are not named. */
function named(
  say: Say,
  names: readonly string[],
  n: number,
  shorten: Shorten,
  what: 'file' | 'session' = 'file',
): string {
  const shown = names.slice(0, NAMES).map(shorten);
  const more = say.andMore(n - shown.length, what);
  return shown.length ? `: ${[...shown, ...(more ? [more] : [])].join(', ')}` : '';
}

/**
 * Every reason for exit code 2, each out of one field of the answer. `hasDrift` and with it the code
 * are set by this list, so the code and the text cannot disagree.
 */
export function driftReasons(
  result: CheckSessionResult,
  say: Say = wordsIn(undefined),
  shorten: Shorten = String,
  failed: readonly string[] = result.openFailures,
): string[] {
  const { counts, delta, unverifiedFiles, unverifiedDependents } = result;
  const since = delta.label.charAt(0).toUpperCase() + delta.label.slice(1);
  const open = unverifiedFiles.length;
  const them = (n: number) => (n === 1 ? 'it' : 'them');
  const reasons: Array<[found: number, says: string]> = [
    [
      open,
      `${files(open)} not covered by a full test run, type check or build that passed after the last change, or a check failed later${named(say, unverifiedFiles, open, shorten)}`,
    ],
    [
      counts.invalidated,
      `${since}: ${files(counts.invalidated)} changed after a full check passed`,
    ],
    [counts.regressed, `${since}: ${files(counts.regressed)} ${failingCheckText(delta)}`],
    [
      counts.blastExpanded,
      `${since}: ${files(counts.blastExpanded)} changed, not checked, and unchanged files import ${them(counts.blastExpanded)}`,
    ],
    [
      unverifiedDependents,
      `${files(unverifiedDependents)} that did not change ${unverifiedDependents === 1 ? 'imports' : 'import'} a changed file${named(say, delta.newlyExposedCallers, unverifiedDependents, shorten)}`,
    ],
  ];
  return [
    ...failed.map(
      (failure) => `This check failed and has not passed since: ${failureLine(failure, shorten)}`,
    ),
    ...reasons.flatMap(([found, says]) => (found > 0 ? says : [])),
  ];
}

/** One sentence for each other session at work on the same files. `mark` sets the names off. */
export const collisionLines = (list: readonly ConcurrentCollisionRef[], mark: Shorten): string[] =>
  list.slice(0, SESSIONS).map(({ sessionId, sameWorktree, sharedFiles, sharedDependents }) => {
    const names = (paths: readonly string[]) => paths.map(mark).join(', ');
    return `Session ${mark(sessionId)}, ${sameWorktree ? 'in the same folder' : 'in another working tree'}, ${
      sharedFiles.length > 0
        ? `also changed ${names(sharedFiles)}`
        : `made changes that meet the ones here in ${names(sharedDependents)}`
    }.`;
  });

export interface CheckTextOptions {
  /** Where the answer stands: the code of the command, or the field of the tool. */
  outcome: { drift: string; none: string };
  now?: number;
  zone?: string;
  /** Why there is no page, when no entry is damaged. */
  noPage?: string | undefined;
  /** The failures of the answer again, each made by `failedCheck`. */
  failed?: readonly string[];
}

const DAMAGED = 'an entry of this session is damaged. What follows comes from its last saved state';

export function checkText(
  page: SessionPage | undefined,
  result: CheckSessionResult,
  { outcome, now = Date.now(), zone, noPage = DAMAGED, failed }: CheckTextOptions,
): string {
  const say = wordsIn(zone, now);
  const shorten = (text: string) => inOneLine(page ? near(text, page) : text);
  const reasons = driftReasons(result, say, shorten, failed);
  const lookedFor = [
    'a check that failed and has not passed since',
    'changed code without a full test run, type check or build that passed afterwards',
  ];
  const others = result.concurrentCollisions ?? [];
  const { sessionIds = [], note = '' } = result.unreadSessions ?? {};
  const sections = [
    [
      `Session ${result.sessionId}`,
      ...(page ? factLines(say, page) : [`The recorded lines are missing here: ${noPage}.`]),
    ],
    reasons.length
      ? [
          `${outcome.drift}, for ${reasons.length === 1 ? 'this reason' : 'these reasons'}:`,
          ...reasons.map((reason) => `- ${reason}`),
        ]
      : [
          `${outcome.none}: Salidium searched the record for ${lookedFor.join(', and for ')}, and found none of these.`,
        ],
    others.length
      ? [
          'Other sessions at work on the same files:',
          ...collisionLines(others, shorten).map((line) => `- ${line}`),
          ...[say.andMore(others.length - SESSIONS, 'session')].flatMap((line) => line ?? []),
        ]
      : [],
    note
      ? [note.replace(/\.$/, `${named(say, sessionIds, sessionIds.length, shorten, 'session')}.`)]
      : [],
  ];
  const missing = result.missing ?? [];
  if (missing.length > 0)
    sections.push([
      'More files may import the changed ones than are named here:',
      ...missing.map((why) => `- ${why}`),
    ]);
  return sections
    .filter((lines) => lines.length > 0)
    .map((lines) => lines.map(plainLine).join('\n'))
    .join('\n\n');
}
