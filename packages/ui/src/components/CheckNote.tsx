import {
  CHANGED_BESIDE_ANOTHER,
  countOfFiles,
  type FileRow,
  type SessionView,
} from '@salidium/core';
import { stillFailing } from '../lib/outcome.ts';

/** What limits the result of a check, in the words of core. Nothing when nothing does. */
export function CheckNote({ note }: { note?: string }) {
  return note ? <span className="check-note">{note}</span> : null;
}

/**
 * Stands under a coverage. Files count as covered when a check passed after their last edit, so
 * every file can be covered while another check fails, and the count alone would read as all well.
 */
export function StillFailing({ view }: { view: Pick<SessionView, 'verified'> }) {
  const sentence = stillFailing(view);
  return sentence ? <p className="coverage-alert">{sentence}</p> : null;
}

/**
 * Stands under a coverage too. No session has to check a file that another one may have changed, so
 * the bar leaves it out, and alone it would read as if everything here was covered.
 */
export function OfAnotherSession({ files }: { files: ReadonlyArray<FileRow> }) {
  const open = files.filter((file) => file.shared && !file.verifiedAfter).length;
  if (open === 0) return null;
  const them = open === 1 ? 'it' : 'them';
  return (
    <CheckNote
      note={`${countOfFiles(open, false)} ${CHANGED_BESIDE_ANOTHER}, and no recorded check covers ${them}.`}
    />
  );
}
