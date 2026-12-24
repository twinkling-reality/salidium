/** What limits the result of a check, in the words of core. Nothing when nothing does. */
export function CheckNote({ note }: { note?: string }) {
  return note ? <span className="check-note">{note}</span> : null;
}
