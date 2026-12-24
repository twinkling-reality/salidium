import type { StoredEvent } from '@salidium/protocol';
import type { CommandWrite, CommandWrites } from '../shell/commandWrites.ts';
import { basename } from './changeLog.ts';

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
  const result = e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result : undefined;
  const failed = e.kind === 'tool.failed' ? e : undefined;
  const lines = (result?.outputExcerpt ?? failed?.errorExcerpt ?? '').split('\n');
  const denials = lines.flatMap((line) => readComplaint(line, command) ?? []);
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
  const start = ONLY_FOLDERS.exec(command)?.[0].length ?? 0;
  const lastStep = lastStepOf(command);
  const alone = new Map<number, boolean>();
  for (const { place } of [...writes.files, ...writes.unread]) alone.set(place, !alone.has(place));
  return (write) => {
    if (denials.some((denies) => denies(write))) return 'no';
    if (stopped) return write.place <= start ? 'yes' : 'open';
    if (open) return 'open';
    // The code is of this step when it is the last one, and of this file when it is the only one.
    return wrong && write.place > lastStep && alone.get(write.place) ? 'no' : 'yes';
  };
}

/** What may stand before the first step that does something. */
const ONLY_FOLDERS = /^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|"']+)\s*(?:&&|;|\n)\s*)?/;

/** Where the last step of a command begins, or its end when its text was cut. */
function lastStepOf(command: string): number {
  let end = command.length;
  while (end > 0 && /[\s;)}]/.test(command.charAt(end - 1))) end -= 1;
  return command.endsWith('…') ? command.length : separatorBefore(command, end);
}

function separatorBefore(command: string, end: number): number {
  let at = end - 1;
  while (at >= 0 && !/[;&|\n]/.test(command.charAt(at))) at -= 1;
  return at;
}

/** What a line of the output says did not happen, when it is a complaint. */
function readComplaint(
  line: string,
  command: string,
): ((write: CommandWrite) => boolean) | undefined {
  // The shell could not read the command.
  if (/\b(?:parse|syntax) error (?:near|on|:)/.test(line) && /^[^\s:]+:/.test(line))
    return () => true;
  // It found no file for a pattern, and left the command there.
  const pattern = /no matches found: (.+)$/.exec(line)?.[1];
  if (pattern !== undefined) {
    const at = command.indexOf(pattern);
    const step = separatorBefore(command, at);
    return at < 0 ? undefined : ({ place }) => place > step;
  }
  if (/(?:^|[\s:])cd(?::\d+)?: /.test(line)) {
    const cd = command.search(/\bcd\s/);
    return ({ needs, place }) => needs !== undefined && cd >= 0 && place > cd;
  }
  if (/^(?:fatal|error): /.test(line)) {
    const nothing = /not a git repository|index\.lock|pathspec|^error: the following file/.test(
      line,
    );
    return (write) =>
      /^\s*git\b/.test(command.slice(write.place, write.place + 20)) &&
      (nothing || namesWrite(line, write));
  }
  const program = /(?:^|[\s/:])(rm|mv|unlink)(?::\d+)?: /.exec(line)?.[1];
  if (!program) return undefined;
  return (write) => (program === 'mv') === Boolean(write.movedFrom) && namesWrite(line, write);
}

function namesWrite(line: string, { path, movedFrom }: CommandWrite): boolean {
  if (namesPath(line, path)) return true;
  // `mv` can also name the folder into which the file does not go.
  const folder = path.slice(0, Math.max(0, path.lastIndexOf('/')));
  return movedFrom !== undefined && (namesPath(line, movedFrom) || namesPath(line, folder));
}

/** Whether a message names a file, by its whole path or as seen from a folder above it. */
function namesPath(line: string, path: string): boolean {
  const last = basename(path);
  if (!last) return false;
  for (let at = line.indexOf(last); at >= 0; at = line.indexOf(last, at + 1)) {
    const end = at + last.length;
    if (/^(?:[\w/-]|\.\w)/.test(line.slice(end, end + 2))) continue;
    // Back from the end as long as both are the same, to where the name begins in both.
    let begins = at;
    let inPath = path.length - last.length;
    for (let i = at; i > 0 && inPath > 0 && line[i - 1] === path[inPath - 1]; ) {
      i -= 1;
      inPath -= 1;
      if (inPath === 0 || path[inPath - 1] === '/') begins = i;
    }
    while (/^(?:\.\.\/|[^.]?[.~]\/)$/.test(line.slice(Math.max(0, begins - 3), begins)))
      begins -= line[begins - 3] === '.' ? 3 : 2;
    if (!/[\w/.-]/.test(line.charAt(begins - 1))) return true;
  }
  return false;
}
