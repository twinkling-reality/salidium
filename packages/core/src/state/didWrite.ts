import type { StoredEvent } from '@salidium/protocol';
import {
  type CommandStep,
  type CommandWrite,
  type CommandWrites,
  commandSteps,
} from '../shell/commandWrites.ts';

/** Whether a command did what its words say: the record shows it, denies it, or leaves it open. */
export type DidWrite = 'yes' | 'no' | 'open';

/**
 * Judges the moves and removals of one command by how it ended and what it printed. The exit code
 * is that of the last step, so it says nothing about the others: `rm a; grep b c` ends with an error
 * when `a` is gone as well. A move or removal that failed says so and names the file.
 */
export function judgeWrites(
  command: string,
  writes: CommandWrites,
  e: StoredEvent,
): (write: CommandWrite) => DidWrite {
  const { result, failed, lines } = endOf(e);
  const stopped =
    result?.interrupted ||
    result?.timedOut ||
    failed?.cause === 'interrupted' ||
    failed?.cause === 'timeout';
  // Without an exit code a call that failed may never have run. A hook of Codex does not know it.
  const open = failed
    ? failed.exit?.observation !== 'explicit'
    : e.source?.channel === 'hook' && result?.exit.observation === 'unknown';
  const wrong = failed !== undefined || (e.kind === 'tool.completed' && e.isError);
  const refusals = countRefusals(command, writes.files, lines, wrong);
  const start = ONLY_FOLDERS.exec(command)?.[0].length ?? 0;
  const { last = Number.POSITIVE_INFINITY } = writes;
  const alone = new Map<number, boolean>();
  for (const { place } of [...writes.files, ...writes.unread]) alone.set(place, !alone.has(place));
  return (write) => {
    const refused = refusals.get(write.path) ?? 0;
    const tries = write.tries ?? 1;
    // What was gone after the first try is still gone when the second one fails.
    if (refused >= tries) return 'no';
    if (stopped) return write.place <= start ? 'yes' : 'open';
    if (open) return 'open';
    // The code is of this step when it is the last one, and of this file when it is the only one.
    return tries === 1 && wrong && write.place >= last && alone.get(write.place) ? 'no' : 'yes';
  };
}

function endOf(e: StoredEvent) {
  const result = e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result : undefined;
  const failed = e.kind === 'tool.failed' ? e : undefined;
  const printed = result?.outputExcerpt ?? failed?.errorExcerpt ?? '';
  return { result, failed, lines: printed.split('\n') };
}

/** The folders that a `cd` of this command did not find, each as often as the shell says so. */
export function missingFolders(e: StoredEvent): string[] {
  const complaints = endOf(e).lines.flatMap((line) => readComplaint(line, () => []) ?? []);
  return complaints.flatMap(({ about, names }) => (about === 'cd' ? names : []));
}

/** What may stand before the first step that does something. */
const ONLY_FOLDERS = /^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|"']+)\s*(?:&&|;|\n)\s*)?/;

/** Gives for each file, by its path, how many of the tries to move or remove it did not happen. */
function countRefusals(
  command: string,
  files: readonly CommandWrite[],
  lines: readonly string[],
  wrong: boolean,
): Map<string, number> {
  const refusals = new Map<string, number>();
  const complaints = new Map<string, Complaint & { times: number }>();
  for (const [index, line] of lines.entries()) {
    const complaint = readComplaint(line, () => lines.slice(index + 1));
    if (!complaint) continue;
    const key = `${complaint.about} ${complaint.names.join('\n')}`;
    const { times = 0 } = complaints.get(key) ?? {};
    complaints.set(key, { ...complaint, times: times + 1 });
  }
  if (complaints.size === 0) return refusals;

  // The text of a long command was cut, so what stands in it only once may stand there again.
  const isCut = command.endsWith('…');
  const steps = commandSteps(command);
  const refuse = (which: (write: CommandWrite) => boolean, times = 1) => {
    for (const write of files)
      if (which(write)) refusals.set(write.path, (refusals.get(write.path) ?? 0) + times);
  };
  /** What waits for a step with `&&` does not run when that step fails. */
  const stopAfter = (place: number) => {
    if (steps.find((step) => step.place === place)?.next !== '&&') return;
    refuse(({ needs, ...write }) => needs !== undefined && needs <= place && write.place > place);
  };
  const fail = ({ place }: Pick<CommandStep, 'place'>) => {
    refuse((write) => write.place === place);
    stopAfter(place);
  };
  const refuseNamed = (named: readonly CommandWrite[], times: number) => {
    const places = new Set(named.map(({ place }) => place));
    // It is about one of several steps, and nothing says which.
    if (times < places.size) return;
    refuse((write) => named.includes(write), times);
    for (const place of places) stopAfter(place);
  };

  for (const { about, names, times } of complaints.values()) {
    const [name = ''] = names;
    const holders = isCut ? [] : steps.filter(({ words }) => words.includes(name));
    // Several steps can hold the name, and nothing says which one the complaint is about.
    const allFailed = holders.length <= times;
    if (about === 'syntax') {
      if (wrong) refuse(() => true, Number.POSITIVE_INFINITY);
    } else if (about === 'pattern')
      for (const step of allFailed ? holders : []) {
        // In the shell itself it ends the whole command, else only the step that it is for.
        if (wrong && SHELL_WORD.test(step.program) && !step.inside && step.next !== '|')
          refuse(({ place }) => place > step.place);
        else fail(step);
      }
    else if (about === 'cd')
      // After `cd a; cd a` it is the second that found nothing.
      for (const step of holders.filter(({ program }) => program === 'cd').slice(-times))
        stopAfter(step.place);
    else if (about === 'pathspec') {
      const git = holders.filter(({ program }) => program === 'git');
      if (git.length <= times) git.forEach(fail);
    } else if (about === 'git') {
      const ofGit = files.filter(
        (write) => write.git && (!name || names.some((one) => isNamed(write, one))),
      );
      for (const place of new Set(ofGit.map((write) => write.place))) fail({ place });
    } else if (about === 'rm' || about === 'mv') {
      const goes = files.filter(
        (write) => goesFrom(write) !== undefined && (about === 'mv') === Boolean(write.movedFrom),
      );
      const named = goes.filter((write) => write.named === name || goesFrom(write) === name);
      const into = goes.filter((write) => goesInto(write, name));
      refuseNamed(named.length > 0 ? named : into, times);
    } else {
      const [step, another] = steps.filter(({ program }) => program === name);
      if (step && !another && !isCut) stopAfter(step.place);
    }
  }
  return refusals;
}

/** Where the file was that a move or a removal takes away. */
const goesFrom = ({ path, movedFrom, change }: CommandWrite) =>
  movedFrom ?? (change === 'delete' ? path : undefined);

const goesInto = ({ path, movedFrom }: CommandWrite, folder: string) =>
  movedFrom !== undefined && endsWith(path.replace(/\/[^/]*$/, ''), folder);

const endsWith = (path: string, name: string) =>
  path === name || path.endsWith(`/${name.replace(/^\.\/|\/+$/g, '')}`);

/** Whether Git means this write, which it names from the top of the project, or by its folder. */
const isNamed = (write: CommandWrite, name: string) =>
  name === write.named || endsWith(goesFrom(write) ?? '', name) || goesInto(write, name);

/** What the shell does itself, without a program of its own. */
const SHELL_WORD =
  /^(?:echo|print|printf|for|select|test|\[|cd|pushd|export|local|set|unset|source|\.|eval|:|true)$/;

interface Complaint {
  about: 'syntax' | 'pattern' | 'cd' | 'pathspec' | 'git' | 'rm' | 'mv' | 'program';
  names: string[];
}

/** What a line of the output says did not happen, when it is a complaint. */
function readComplaint(line: string, after: () => string[]): Complaint | undefined {
  if (
    /^(?:\(eval\)|(?:\S*\/)?(?:ba|z|da)?sh):/.test(line) &&
    /\b(?:parse|syntax) error(?: near| on|:)|: unmatched .$/.test(line)
  )
    return { about: 'syntax', names: [] };
  const pattern = /no matches found: (.+)$/.exec(line)?.[1];
  if (pattern) return { about: 'pattern', names: [pattern] };
  const cd = /(?:^|[\s:])cd(?::\d+)?: (.+)$/.exec(line)?.[1];
  if (cd) {
    const name =
      /^(?:no such file or directory|not a directory|permission denied): (.+)$/.exec(cd)?.[1] ??
      cd.replace(/: [^:]*$/, '');
    return { about: 'cd', names: [name] };
  }
  if (/^(?:fatal|error): /.test(line)) return readGitComplaint(line, after);
  const [, program, words = ''] = /(?:^|[\s/:])(rm|mv|unlink)(?::\d+)?: (.+)$/.exec(line) ?? [];
  if (program) {
    const name =
      /^rename (.+?) to /.exec(words) ??
      /^(?:[a-z ]+ )?['‘](.+?)['’]/.exec(words) ??
      /^(.+?)(?:: | is not a directory| and .+ are |$)/.exec(words);
    return { about: program === 'mv' ? 'mv' : 'rm', names: [name?.[1] ?? ''] };
  }
  // These print nothing unless they fail.
  const other =
    /^(?:\S*\/)?(mkdir|rmdir|touch|cp|ln|ls|cat|chmod): /.exec(line) ??
    /^(make)(?:\[\d+\])?: \*\*\* /.exec(line);
  return other ? { about: 'program', names: [other[1] ?? ''] } : undefined;
}

function readGitComplaint(line: string, after: () => string[]): Complaint | undefined {
  if (/not a git repository|index\.lock/.test(line)) return { about: 'git', names: [] };
  const pathspec = /pathspec '(.+)' did not match/.exec(line)?.[1];
  if (pathspec) return { about: 'pathspec', names: [pathspec] };
  if (/^error: the following file/.test(line)) {
    const listed = after();
    const end = listed.findIndex((name) => !/^\s+\S/.test(name));
    const names = (end < 0 ? listed : listed.slice(0, end)).map((name) => name.trim());
    return names.length > 0 ? { about: 'git', names } : undefined;
  }
  const name =
    /, source=(.+), destination=/.exec(line)?.[1] ??
    /^fatal: (?:git rm: |renaming |destination )'(.+?)'/.exec(line)?.[1];
  return name ? { about: 'git', names: [name] } : undefined;
}
