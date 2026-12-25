import type { SqliteStore } from '@salidium/daemon';
import {
  type DaemonInfo,
  ProviderIdSchema,
  parseSessionId,
  type SessionSummary,
} from '@salidium/protocol';
import { plainLine } from './render.ts';

/**
 * Search the provider's own session id, while retaining arbitrary text that only happens to use a
 * colon. ProviderIdSchema is the authority here: hard-coding built-ins makes extension session ids
 * unfindable, while blindly dropping every prefix changes ordinary search text.
 */
export function sessionSearchQuery(wanted: string | undefined): string {
  if (!wanted) return '';
  const parsed = parseSessionId(wanted);
  return parsed && ProviderIdSchema.safeParse(parsed.provider).success
    ? parsed.providerSessionId
    : wanted;
}

/** A descriptor label wins; built-ins remain friendly with old daemons; unknown ids name themselves. */
export function providerDisplayName(
  provider: string,
  providers: DaemonInfo['providers'] = [],
): string {
  const descriptor = providers.find((candidate) => candidate.id === provider);
  if (descriptor?.displayName) return descriptor.displayName;
  if (provider === 'claude-code') return 'Claude Code';
  if (provider === 'codex') return 'Codex';
  return provider;
}

/** The shortest text that is read as a part of an id. Git reads a commit the same way. */
const SHORTEST_ID_PART = 4;
/** An id of Claude Code or Codex. It can stand in the name or the folder of another session too. */
const ID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const WHOLE_ID = new RegExp(`^${ID.source}$`, 'i');
const LISTED = 5;

export type SessionRow = Pick<SessionSummary, 'id'> &
  Partial<Pick<SessionSummary, 'title' | 'cwd' | 'repoRoot'>>;

/** What of a session the text was: its whole id, the start or end of that, or words. */
type PickedBy = 'id' | 'part' | 'words';

export type SessionPick<T extends SessionRow> =
  | { kind: 'one'; session: T; by: PickedBy }
  /** Newest first. */
  | { kind: 'several'; sessions: T[]; by: PickedBy }
  | { kind: 'none' };

/** The options of the commands below that take a value, which they read only behind a "=". */
const WITH_VALUE = ['--delta', '--detail', '--query', '--since', '--steer', '--width'];

/**
 * The session a person named in a command that takes one, or what to type instead. A second word
 * would otherwise go unnoticed, and the command would take a session that fits the first.
 */
export function namedSession(
  argv: readonly string[],
): { wanted: string | undefined } | { problem: string } {
  const typed = (...words: string[]) => `npx salidium ${words.map(shellWord).join(' ')}`;
  const isOption = (word: string | undefined) => word?.startsWith('-') === true;
  const [command = '', ...words] = argv.filter((word) => !isOption(word));
  const at = argv.findIndex(
    (word, i) => WITH_VALUE.includes(word) && argv[i + 1] !== undefined && !isOption(argv[i + 1]),
  );
  if (at !== -1)
    return {
      problem: `${argv[at]} takes its value behind a "=": ${typed(...argv.slice(0, at), `${argv[at]}=${argv[at + 1]}`, ...argv.slice(at + 2))}`,
    };
  if (words.length < 2) return { wanted: words[0] };
  const options = argv.filter(isOption);
  return {
    problem: words.every((word) => WHOLE_ID.test(sessionSearchQuery(word)))
      ? `${command} takes one session at a time:${words.map((word) => `\n  ${typed(command, word, ...options)}`).join('')}`
      : `${command} takes one session. Put the words of its name in quotes: ${typed(command, words.join(' '), ...options)}`,
  };
}

/** For a command that a person copies into a shell. */
function shellWord(word: string): string {
  const plain = plainLine(word);
  if (/^[\w./:=@%+,-]+$/.test(plain)) return plain;
  return /["$`\\!]/.test(plain) ? `'${plain.replaceAll("'", "'\\''")}'` : `"${plain}"`;
}

/**
 * Which session a person named, out of the rows a search for that text returned, newest first. An id
 * wins, whole or its start or end, because that is what a page or another command shows. Only then do
 * the words count that the search found in the name, the repository or the path. An id in there is not
 * of that session but of another, which may be forgotten or not read yet, so it is no word.
 */
export function pickSession<T extends SessionRow>(
  found: readonly T[],
  wanted: string,
): SessionPick<T> {
  const part = sessionSearchQuery(wanted).toLowerCase();
  const provider = wanted.slice(0, wanted.length - part.length).toLowerCase();
  const rows = found.filter((row) => row.id.toLowerCase().startsWith(provider));
  const own = (row: T) => sessionSearchQuery(row.id).toLowerCase();
  const whole = rows.filter((row) => own(row) === part);
  const partly =
    part.length < SHORTEST_ID_PART
      ? []
      : rows.filter((row) => own(row).startsWith(part) || own(row).endsWith(part));
  const words = provider ? [] : rows.filter((row) => hasWords(row, part));
  const [sessions, by]: [T[], PickedBy] =
    whole.length > 0 ? [whole, 'id'] : partly.length > 0 ? [partly, 'part'] : [words, 'words'];
  const [session] = sessions;
  if (!session) return { kind: 'none' };
  return sessions.length === 1 ? { kind: 'one', session, by } : { kind: 'several', sessions, by };
}

function hasWords({ title, repoRoot, cwd }: SessionRow, wanted: string): boolean {
  const text = [title, repoRoot, cwd].join(' ').replace(ID, ' ').toLowerCase();
  return wanted.split(/\s+/).every((word) => text.includes(word));
}

/** The same search as `salidium show`, for a command that reads the store itself. */
export function findStoredSession(
  store: Pick<SqliteStore, 'getSession' | 'searchSessions'>,
  wanted: string,
): SessionPick<SessionRow> {
  // The search leaves out what Salidium did for itself. A whole id finds that too.
  const exact = store.getSession(wanted);
  if (exact) return { kind: 'one', session: exact, by: 'id' };
  const terms = sessionSearchQuery(wanted).toLowerCase().split(/\s+/).filter(Boolean);
  return terms.length === 0
    ? { kind: 'none' }
    : pickSession(store.searchSessions(terms).sessions, wanted);
}

/** Names a session so that a person recognises it and can use its id in the next command. */
export function sessionLine({ id, title, cwd }: SessionRow): string {
  const facts = [title && `"${title}"`, cwd].filter(Boolean).join(', in ');
  return plainLine(facts ? `${id}  ${facts}` : id);
}

/** What a command says when the text fits no session, or more than one. */
export function sessionNotPicked(
  wanted: string,
  pick: { kind: 'none' } | { kind: 'several'; sessions: readonly SessionRow[] },
): string {
  if (pick.kind === 'none')
    return `no session matching ${plainLine(wanted)}, by id, name, repository or path\n`;
  const { sessions } = pick;
  const listed = sessions.slice(0, LISTED).map((session) => `  ${sessionLine(session)}\n`);
  return `more than one session matches ${plainLine(wanted)}. Name one by its id:\n${listed.join('')}${
    sessions.length > LISTED ? '  and older ones\n' : ''
  }`;
}
