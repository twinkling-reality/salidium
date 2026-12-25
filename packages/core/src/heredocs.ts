import { spend } from './shell/readingSteps.ts';

const HEREDOC = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])\1/g;

/**
 * Masks each heredoc from its opener to the end of its terminator line. An opener with no
 * terminator is left as it is, or with `openEnded` runs to the end, as in a command that was cut.
 * The lines are indexed once, because searching the rest of the command from every opener takes
 * minutes on a script that holds thousands of them.
 */
export function maskHeredocs(
  command: string,
  mask: (text: string, at: number) => string,
  openEnded = false,
): string {
  if (!command.includes('<<')) return command;
  spend(command.length);
  const linesByText = new Map<string, Array<{ start: number; end: number }>>();
  for (const m of command.matchAll(/[^\n\r\u2028\u2029]+/g)) {
    const text = m[0].replace(/^[ \t]+/, '').replace(/(?<![ \t])[ \t]+$/, '');
    const line = { start: m.index, end: m.index + m[0].length };
    const same = linesByText.get(text);
    if (same) same.push(line);
    else linesByText.set(text, [line]);
  }
  const nextLine = new Map<string, number>();
  let out = '';
  let cursor = 0;
  HEREDOC.lastIndex = 0;
  for (let m = HEREDOC.exec(command); m; m = HEREDOC.exec(command)) {
    const word = m[2] ?? '';
    const lines = linesByText.get(word) ?? [];
    let i = nextLine.get(word) ?? 0;
    while (i < lines.length && (lines[i]?.start ?? 0) < HEREDOC.lastIndex) i++;
    nextLine.set(word, i);
    const terminator = lines[i];
    if (!terminator && !openEnded) continue;
    const end = terminator?.end ?? command.length;
    out += command.slice(cursor, m.index) + mask(command.slice(m.index, end), m.index);
    cursor = end;
    HEREDOC.lastIndex = cursor;
  }
  return out + command.slice(cursor);
}
