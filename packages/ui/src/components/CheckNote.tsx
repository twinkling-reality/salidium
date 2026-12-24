import type { SessionView } from '@salidium/core';
import { stillFailing } from '../lib/outcome.ts';

/** What limits the result of a check, in the words of core. Nothing when nothing does. */
export function CheckNote({ note }: { note?: string }) {
  return note ? <span className="check-note">{note}</span> : null;
}

/**
 * Stands under a coverage. Files count as covered when a check passed after their last edit, so
 * the bar can be full while another check fails, and alone it would read as all being well.
 */
export function StillFailing({ view }: { view: Pick<SessionView, 'verified'> }) {
  const sentence = stillFailing(view);
  return sentence ? <p className="coverage-alert">{sentence}</p> : null;
}
