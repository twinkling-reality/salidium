import { isSensitivePath } from '@salidium/core';

/*
 * What a call read of a sensitive file or wrote into it, for the `withheld` of its event. The
 * redaction learns the values from it, and it is stored nowhere. Of any other file there is nothing
 * to withhold, and it stays undefined.
 */

/** The number that a tool puts before each line of a file that it shows. */
const NUMBER = /^ *\d+(?:\t|→|: ?)/gm;

export function ofSensitiveFile(path: string, ...texts: unknown[]): string | undefined {
  if (!isSensitivePath(path)) return undefined;
  const said = new Set<string>();
  for (const text of texts) if (typeof text === 'string' && text !== '') said.add(text);
  return said.size > 0 ? [...said].join('\n') : undefined;
}

/** The same for the text in which a tool shows a file to the agent. */
export const shownOfSensitiveFile = (path: string, text: string | undefined) =>
  ofSensitiveFile(path, text)?.replace(NUMBER, '');

/** The lines that a patch has for sensitive files. One patch can change several files. */
export function ofSensitivePatch(patch: string): string | undefined {
  const said: string[] = [];
  let isSensitive = false;
  for (const line of patch.split('\n')) {
    const [, does, name = ''] =
      /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)/.exec(line) ?? [];
    if (does) isSensitive = isSensitivePath(name.trim()) || (isSensitive && does === 'Move to');
    else if (isSensitive) said.push(line.slice(1));
  }
  return said.length > 0 ? said.join('\n') : undefined;
}
