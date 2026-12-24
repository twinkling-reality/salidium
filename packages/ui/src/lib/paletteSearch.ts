import type { SessionSummary } from '@salidium/protocol';
import type { IconName } from '../components/Icon.tsx';
import { basename, cleanSessionTitle } from './format.ts';

/** A control outside the report, offered in the command palette once a search names it. */
export interface PaletteCommand {
  id: string;
  label: string;
  icon: IconName;
  keywords: string;
  run: () => void;
}

/** Every typed word has to occur, in any order: "stripe retry" finds "Retry failed Stripe webhooks". */
export function matchWords(query: string, text: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = text.toLowerCase();
  return words.length > 0 && words.every((word) => haystack.includes(word));
}

export function matchCommands(
  query: string,
  commands: ReadonlyArray<PaletteCommand>,
): PaletteCommand[] {
  return commands.filter((command) => matchWords(query, `${command.label} ${command.keywords}`));
}

export interface SessionMatch {
  id: string;
  title: string;
  project: string;
}

/** Other sessions whose title or project carries the search, the most recently active first. */
export function matchSessions(
  query: string,
  sessions: ReadonlyArray<SessionSummary>,
  currentId: string,
  limit = 5,
): SessionMatch[] {
  if (query.trim().length < 2) return [];
  return sessions
    .filter((session) => session.id !== currentId)
    .map((session) => ({
      id: session.id,
      title: cleanSessionTitle(session.title, session.cwd, session.id),
      project: basename(session.cwd),
      at: session.lastEventAt ?? '',
    }))
    .filter((session) => matchWords(query, `${session.title} ${session.project}`))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
    .map(({ id, title, project }) => ({ id, title, project }));
}
