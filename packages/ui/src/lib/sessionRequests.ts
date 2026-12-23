import type { SessionView } from '@salidium/core';
import { cleanSessionTitle } from './format.ts';

const LONGEST = 300;

/** The words of a prompt, or nothing when it has none worth quoting ("ok", a bare command). */
function readable(prompt: string): string | undefined {
  const words = cleanSessionTitle(prompt);
  if (!prompt.trim() || words === 'Untitled session' || words.length <= 12) return undefined;
  return words.length > LONGEST ? `${words.slice(0, LONGEST - 1).trimEnd()}…` : words;
}

/** What the person asked for first, and what they asked for last when that is something else. */
export function sessionRequests(
  view: Pick<SessionView, 'turns' | 'report'>,
): { original: string; latest?: string } | undefined {
  const asked = view.turns.map((turn) => readable(turn.prompt)).filter((p) => p !== undefined);
  const latest = readable(view.report.ask?.text ?? '');
  const original = asked[0] ?? latest;
  if (!original) return undefined;
  const last = latest ?? asked.at(-1);
  return last && last !== original ? { original, latest: last } : { original };
}
