import type { StoredEvent } from '@salidium/protocol';
import type { CommandWrite, CommandWrites } from '../shell/commandWrites.ts';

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
  const complaints = lines.filter((line) => COMPLAINT.test(line));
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
  // The code is of this step when it is the last one, and of this file when it is the only one.
  const isItsCode = ({ place }: CommandWrite) =>
    place < command.length &&
    /^[^;&|\n…]*[\s;)}]*$/.test(command.slice(place)) &&
    [...writes.files, ...writes.unread].filter((one) => one.place === place).length === 1;
  return (write) => {
    if (complaints.some((line) => denies(line, command, write))) return 'no';
    if (stopped) return ONLY_FOLDERS.test(command.slice(0, write.place)) ? 'yes' : 'open';
    if (open) return 'open';
    return wrong && isItsCode(write) ? 'no' : 'yes';
  };
}

/** What may stand before the first step that does something. */
const ONLY_FOLDERS = /^\s*(?:cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|"']+)\s*(?:&&|;|\n)\s*)?$/;

const COMPLAINT =
  /(?:^|[\s/:])(?:rm|mv|unlink|cd)(?::\d+)?: |^(?:fatal|error): |no matches found: |(?:parse|syntax) error/;

function denies(line: string, command: string, write: CommandWrite): boolean {
  // The shell could not read the command, or found no file for a pattern and left it there.
  if (/^\S*:.*\b(?:parse|syntax) error (?:near|on|:)/.test(line)) return true;
  const pattern = /no matches found: (.+)$/.exec(line)?.[1];
  if (pattern !== undefined) {
    const at = command.indexOf(pattern);
    const rest = command.slice(write.place).search(/[;&|\n]/);
    return at >= 0 && (rest < 0 || write.place + rest > at);
  }
  if (/(?:^|[\s:])cd(?::\d+)?: /.test(line))
    return write.needs !== undefined && /\bcd\s/.test(command.slice(0, write.place));
  const folder = write.path.slice(0, write.path.lastIndexOf('/') + 1).slice(0, -1);
  const names = [write.path, ...(write.movedFrom ? [write.movedFrom, folder] : [])];
  const named = names.some((path) => namesPath(line, path));
  if (/^(?:fatal|error): /.test(line))
    return (
      /^\s*git\b/.test(command.slice(write.place, write.place + 20)) &&
      (named || /not a git repository|index\.lock|pathspec|^error: the following file/.test(line))
    );
  return named && (write.movedFrom ? /\bmv\b/ : /\b(?:rm|unlink)\b/).test(line);
}

/** Whether a message names a file, by its whole path or as seen from a folder above it. */
function namesPath(line: string, path: string): boolean {
  for (let name = path; name !== ''; name = name.slice(name.indexOf('/') + 1)) {
    for (let at = line.indexOf(name); at >= 0; at = line.indexOf(name, at + 1)) {
      const before = line.slice(0, at).replace(/(?:\.{1,2}\/|~\/)+$/, '');
      if (!/[\w/.-]$/.test(before) && !/^(?:[\w/-]|\.\w)/.test(line.slice(at + name.length)))
        return true;
    }
    if (!name.includes('/')) return false;
  }
  return false;
}
