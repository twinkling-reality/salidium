/**
 * What a person reads when the compiler index was asked for and is not there, or not whole.
 * Every command, the MCP tools and the Explorer say these sentences, so that they say the same.
 */
import { shownPath } from '../repo/working-tree.ts';
import type { UnreadSource } from './coverage.ts';
import type { PreciseFailure } from './run.ts';

const WHY: Readonly<Record<PreciseFailure, string>> = {
  'not-in-this-version': 'The compiler index is not part of this version of Salidium.',
  timeout: 'The compiler index was not ready in time.',
  memory: 'The compiler index needed more memory than it may use.',
  'too-large': 'The compiler index of this repository is larger than Salidium reads.',
  failed: 'The compiler index could not be made.',
  unreadable: 'The compiler index could not be read back.',
};

/** Why there is no compiler index, and what the answer uses instead. */
export function noCompilerIndexText(failure: PreciseFailure, instead: 'names' | 'scip'): string {
  return `${WHY[failure]} ${
    instead === 'scip'
      ? 'The SCIP index is used instead, and the name-based index where it says nothing.'
      : 'The name-based index is used instead.'
  }`;
}

/** The same for a command that makes nothing but the compiler index. */
export function nothingToBuildText(failure: PreciseFailure): string {
  return failure === 'not-in-this-version'
    ? `${WHY[failure]} There is nothing to build. Every command uses the name-based index.`
    : `${WHY[failure]} Nothing was saved.`;
}

const RENEW = 'To renew the index, run `salidium scip build`.';
const NAMED = 3;

const inEnglish = (n: number): string => n.toLocaleString('en-US');

/** `src/a.ts, src/b.ts, src/c.ts and 4 more` */
export function firstNames(names: readonly string[]): string {
  const more = names.length - NAMED;
  return more > 0
    ? `${names.slice(0, NAMED).join(', ')} and ${inEnglish(more)} more`
    : names.join(', ');
}

/** `2 private files, src/a.ts (too large) and 4 more`: the name of a private file stays hidden. */
export function unreadNames(unread: readonly UnreadSource[]): string {
  const isPrivate = unread.filter((u) => u.path === null && u.why === 'private').length;
  const rest = unread
    .filter((u) => u.path !== null || u.why !== 'private')
    .map((u) => (u.path === null ? u.why : `${shownPath(Buffer.from(u.path))} (${u.why})`));
  return firstNames([
    ...(isPrivate > 0
      ? [`${inEnglish(isPrivate)} private ${isPrivate === 1 ? 'file' : 'files'}`]
      : []),
    ...rest,
  ]);
}

/** Which files a compiler index or a SCIP index could not look at, or nothing when there are none. */
export function unreadNotes(unread: readonly UnreadSource[]): string[] {
  if (unread.length === 0) return [];
  return [
    `Salidium could not read everything that may hold code: ${unreadNames(unread)}. A call there is not found, so no list is complete.`,
  ];
}

/** For an index stored by 0.10.0 or 0.10.1, or one that came into the folder by another way. */
export const SCIP_OF_UNKNOWN_STATE = `The SCIP index is not used: Salidium did not record which text of the files it was made from, so it may be old. ${RENEW}`;

export const scipRefusedText = (detail: string): string =>
  `The SCIP index is not used: ${detail} ${RENEW}`;

/** Which files a SCIP index does not speak for any more, and which it never spoke for. */
export function scipNotes(summary: {
  readonly oldFiles: readonly string[];
  readonly missingFiles: readonly string[];
}): string[] {
  const { oldFiles, missingFiles } = summary;
  const notes: string[] = [];
  if (oldFiles.length > 0)
    notes.push(
      `The SCIP index is old for ${inEnglish(oldFiles.length)} ${oldFiles.length === 1 ? 'file' : 'files'} (${firstNames(oldFiles)}). Salidium uses names there. ${RENEW}`,
    );
  if (missingFiles.length > 0)
    notes.push(
      `The SCIP index has nothing about ${inEnglish(missingFiles.length)} ${missingFiles.length === 1 ? 'file' : 'files'} (${firstNames(missingFiles)}). Salidium uses names there.${oldFiles.length > 0 ? '' : ` ${RENEW}`}`,
    );
  return notes;
}
