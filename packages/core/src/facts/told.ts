import type { Run, Said, StoredEvent, StoredEventOf, ToolResult, Words } from '@salidium/protocol';
import { SUPPRESSED, UNTOLD } from '../redaction/sensitivePaths.ts';
import {
  type Account,
  accountOf,
  addAccount,
  answersIn,
  HOLE,
  hideInAccounts,
  isEndOf,
  likeness,
  type Message,
  messageAfter,
} from '../state/accounts.ts';
import { unnumbered } from '../state/changeLog.ts';
import { maxTs } from '../state/fidelity.ts';
import { joinedWords, type Values, withoutValues } from '../state/hiddenWords.ts';
import { isOneMoment, wayOf } from '../state/ways.ts';
import { stripAnsi } from '../verification/parseRunnerOutput.ts';

// What the events of a session hold and its state does not keep, and the marks that a recorder
// leaves in a text. None of these marks may stand on the page as if somebody had written it.

/** A branch that the record names, since then. `left`: until it names the next one. */
export interface Named {
  name: string;
  from: string;
  left?: true;
}

/** The kinds of entries that `toldIn` reads. The daemon takes no others out of its store for it. */
export const TOLD_KINDS = [
  ...(['session.started', 'session.updated', 'session.ended'] as const),
  ...(['turn.started', 'turn.ended', 'agent.message'] as const),
  ...(['tool.called', 'permission.requested'] as const),
] satisfies Array<StoredEvent['kind']>;
type ToldKind = (typeof TOLD_KINDS)[number];
const isTold = (event: StoredEvent): event is StoredEventOf<ToldKind> =>
  (TOLD_KINDS as readonly string[]).includes(event.kind);

/** That a program asked the person for a yes. Without `mark` nobody knows for which call it did. */
interface Asked {
  at: number;
  agentId?: string;
  mark?: string;
}

/** An answer with which the agent ended a turn, when it began to say it, and which ways told it. */
export type End = Said & Partial<Pick<Account, 'begun' | 'by'>>;

/** What the events tell beyond the state. The daemon reads them once and then only the new ones. */
export interface Told {
  /**
   * Each answer with which the agent ended a turn, in their order. The state has only the last, and
   * that can be a word about a command in the background. So a caller without them has to say so.
   */
  ends: Map<string, End[]> | undefined;
  /** When the agent ended a turn last. What it said again stands among `ends` under its first time. */
  endedAt?: Map<string, string>;
  /**
   * The messages of the accounts that were cut at their limit and went on, and whether the account
   * shows all of them.
   */
  pieces?: Map<string, boolean>;
  /** What the agent said last, and in which turn. */
  newest?: Message & { turn: string };
  /** What the end of a turn hides that another account of it showed, by the turn. */
  hidden?: Map<string, Values>;
  /** All accounts of the answers in a turn. `ends` are made of them. */
  accounts?: Map<string, Account[]>;
  /** The messages in the record of Codex by the turn, with their words where they hide a value. */
  messages?: Map<string, Said[]>;
  /** When the agent began each of its calls. */
  called?: string[];
  /** The last words of the agent in a turn, whether it had ended or not. */
  spoke?: Map<string, Said & { id: string }>;
  /** How the first words of the agent in a turn begin. */
  opens?: Map<string, Said & { id: string }>;
  /** Commands that are too long for the state, whole, by the id of their call. */
  commands?: Map<string, string>;
  /** The entry that holds a request, or what was added to it, see `cutAsked`. Only for cut ones. */
  requests?: Map<string, string>;
  /** Requests without words, as one that is only a picture. A turn that a notice opened is none. */
  wordless?: Set<string>;
  /** The branches that the record names, in their order. */
  branches?: Named[];
  /** The models that answered, in the order of their first use, and the one that did so last. */
  models?: Set<string>;
  model?: string;
  /** The one that was set at the start. */
  modelSet?: string;
  /**
   * What failed runs printed up to their results, by the id of the run, where the output is longer
   * than what the state keeps of it. `readOutputs` fills it.
   */
  outputs?: ReadonlyMap<string, Omit<NonNullable<Run['printed']>, 'more' | 'withheld'>>;
  /** When the program of the agent began last. What it ran before had ended with it. */
  begunAt?: string;
  /** When the program of the agent was closed last. */
  closedAt?: string;
  /** All that a program asked the person for. No entry has the answer. */
  asked?: Asked[];
  /** The marks of the calls. A hook of the person can change a call before the program asks. */
  marks?: Set<string>;
  /** The newest turn, to which an entry without a turn belongs. */
  turn?: string;
}

/**
 * The reasons that Claude Code gives when it ends. With `clear` and `resume` it goes on with another
 * session. Codex always gives the same reason, also when a session was only not looked at for half an
 * hour, so its record does not say that the program was closed.
 */
const CLOSED = new Set(['prompt_input_exit', 'logout', 'bypass_permissions_disabled', 'other']);

/** So Claude Code marks its own messages, for example after an error. No model wrote them. */
export const NO_MODEL = '<synthetic>';

/** The state keeps so many characters of a command. */
const KEPT = 1_200;

/** Recorded words, with their hole as a number instead of a mark in the text. */
export function wordsOf(text: string, raw?: string): Words {
  const hole = HOLE.exec(text);
  if (!hole) return { text };
  const [mark, n] = hole;
  return {
    text: text.slice(0, hole.index) + text.slice(hole.index + mark.length),
    gap: { at: hole.index, n: Number(n), ...(raw ? { raw } : {}) },
  };
}

/** Whether only a part of a command is here. */
export const isCut = (command: string): boolean => command.endsWith('…') || HOLE.test(command);

/** What stands in a stored text in the place of a password or a key. */
const SECRET = /\[[A-Z_]+#\d+\]/;

/** Whether a command is here as it was typed. Else it cannot run again. */
export const isWhole = (command: string): boolean =>
  !isCut(command) && !command.includes(SUPPRESSED) && !SECRET.test(command);

/** A command to read: three dots stand where the recorder left something out. */
export const readable = (command: string): string =>
  command.replace(HOLE, ' … ').replaceAll(SUPPRESSED, '…');

/**
 * What Claude Code writes when a command goes on in the background: in the place of its output, or
 * behind what was printed until then.
 */
const INSTEAD = /^Command running in background/i;
const GOES_ON =
  /^Command (?:running in background|[^\n]{0,80}\bbackground(?:ed)?\b[^\n]{0,40}\bID: \w+\)?\. Output is being written to: )[^\n]*/im;

type CommandResult = Extract<ToolResult, { kind: 'command' }>;

/** Whether a command still ran when its call came back. An older record has only the text to tell it by. */
export const wentOn = ({ background, outputExcerpt }: CommandResult): boolean =>
  background === true || INSTEAD.test(outputExcerpt);

/** What a command printed, as far as it is recorded, without the words of the program that called it. */
export function outputOf(result: ToolResult | undefined): string | undefined {
  if (result?.kind !== 'command') return undefined;
  if (!wentOn(result)) return result.outputExcerpt;
  return result.outputExcerpt.replace(GOES_ON, '').trimEnd() || undefined;
}

/**
 * What was kept of an output. Where the command read a file that can hold credentials, the recorder
 * writes a line of its own and keeps at most the lines that say how a check ended.
 */
export function keptOf(output: string): { text: string; withheld?: true } {
  const text = output.trimStart();
  if (!text.startsWith(SUPPRESSED)) return { text: output };
  const kept = text.replace(UNTOLD, '').replace(SUPPRESSED, '');
  return { text: kept.replace(/^\s*\n/, ''), withheld: true };
}

/** Whether nothing of an output was kept. */
export function isWithheld(output: string | undefined): boolean {
  const { text, withheld } = keptOf(output ?? '');
  return withheld === true && !text.trim();
}

/** What a program printed, without colours and without the line that its caller put over it. */
const printed = (output: string) => stripAnsi(output).replace(/^Exit code \d+\s*/, '');

/**
 * The entry that holds a request of which only a part is here. Another one can look the same without
 * its middle, so its turn counts first. The state can have put it into another turn than its entry.
 */
export const cutAsked = ({ requests }: Told, asked: string, turn: string): string | undefined =>
  requests?.get(`${turn}\n${asked}`) ?? requests?.get(asked);

/** All of it that is recorded. */
export const allPrinted = (output: string): Words => wordsOf(printed(output));

/**
 * The end of what was printed, from the last hole on. `cut`: it begins in the middle of a line.
 * `tail`: something was printed before it.
 */
export function lastPrinted(output: string, cut: boolean): { text: string; tail?: true } {
  const text = printed(output);
  const hole = HOLE.exec(text);
  const after = hole ? text.slice(hole.index + hole[0].length) : text;
  if (hole && !after.trim())
    return { text: text.slice(0, hole.index), ...(cut ? { tail: true } : {}) };
  const line = after.indexOf('\n') + 1;
  return {
    text: cut && !hole && line < 200 ? after.slice(line) : after,
    ...(cut || hole ? { tail: true } : {}),
  };
}

/** So much of a message tells whether it is the account at an end, or a piece of it. */
export const OPENS = 200;

/** What was recorded before the first turn has none. Its entries stand under this name. */
export const NO_TURN = '';

/** The events of some turns. One without a turn belongs to the turn that began last. */
export function eventsOf(events: readonly StoredEvent[], turns: ReadonlySet<string>) {
  let turn = NO_TURN;
  return events.filter((event) => {
    if (event.kind === 'turn.started') turn = event.turnId ?? turn;
    return turns.has(event.turnId ?? turn);
  });
}

/**
 * The same words in two entries that different versions stored, or that were read before and after a
 * start: the numbers of what was cut out differ then, and the place at which a long text was cut.
 */
export function isSameText(a: Words, b: Words): boolean {
  const [x, y] = [unnumbered(a.text), unnumbered(b.text)];
  if (x === y) return true;
  if (!a.gap || !b.gap || x.slice(0, OPENS) !== y.slice(0, OPENS)) return false;
  return x.length + a.gap.n === y.length + b.gap.n;
}

/** The words with what is hidden in another account of them. */
export function hiding<Some extends Words>(words: Some, values: Values = []): Some {
  const { text, gap } = words;
  const [begin, end] = [text.slice(0, gap?.at), gap ? text.slice(gap.at) : ''].map((part) =>
    withoutValues(part, values),
  ) as [string, string];
  return { ...words, text: begin + end, ...(gap ? { gap: { ...gap, at: begin.length } } : {}) };
}

/** Whether both times can be of one thing: at one moment, and the agent began nothing in between. */
function isOneOf(a: string, b: string, called: readonly string[] = []): boolean {
  const [from, to] = a < b ? [a, b] : [b, a];
  return isOneMoment(a, b) && !called.some((call) => call > from && call < to);
}

/** Whether a message is what a hook told at an end, and only one of the two hides a value. */
export const isHiddenEnd = (words: Said, turn: string, { ends, called }: Told): boolean =>
  (ends?.get(turn) ?? []).some(
    (end) =>
      !end.by?.includes('record') &&
      isOneOf(end.at, words.at, called) &&
      likeness(end, words, true).values !== undefined,
  );

/** Hides values in all that was told of a turn. */
function hideIn(told: Told, turn: string, values: Values = []): void {
  if (values.length === 0) return;
  told.hidden?.set(turn, [...(told.hidden.get(turn) ?? []), ...values]);
  hideInAccounts(told.accounts?.get(turn) ?? [], values);
  for (const one of [told.opens?.get(turn), told.spoke?.get(turn)])
    if (one) Object.assign(one, hiding(one, values));
  if (told.newest?.turn === turn) told.newest.text = withoutValues(told.newest.text, values);
}

/** Hides in what the hooks of Codex told what only the messages in its record hide. */
function hideAsMessages(told: Told, turn: string, accounts: readonly Account[]): void {
  const messages = told.messages?.get(turn);
  if (!messages?.some(({ text }) => text)) return;
  const ends = accounts.map(({ at }) => at);
  for (const { at, text } of accounts) {
    const said = messages.findLast((message) => message.at <= at);
    if (said?.text && isEndOf(said.at, at, ends) && isOneOf(said.at, at, told.called))
      hideIn(told, turn, joinedWords(said.text, text)?.values);
  }
}

/** The answers of a turn as the page shows them. What the agent says once more stands there already. */
function endsOf(told: Told, turn: string, accounts: readonly Account[]): End[] {
  hideAsMessages(told, turn, accounts);
  const { answers, hidden } = answersIn(accounts, (a, b) => isOneOf(a, b, told.called));
  hideIn(told, turn, hidden);
  told.endedAt?.set(turn, answers.at(-1)?.at ?? '');
  const said = new Set<string>();
  return answers.flatMap(({ id, at, text, by, begun, parts }) => {
    const words = text.replace(/\s+/g, ' ');
    if (said.has(words)) return [];
    said.add(words);
    // Of several messages the first one was as long as its limit, so most of a hole lies in it.
    return [{ at, ...wordsOf(text, parts?.ids[0] ?? id), by, begun }];
  });
}

/**
 * Reads events into what is told already. Only the entries of `TOLD_KINDS` count, and of a call and a
 * request only what the state does not keep. The words of an agent that was stopped are no answer.
 */
export function toldIn(events: Iterable<StoredEvent>, told: Told = { ends: undefined }): Told {
  told.ends ??= new Map();
  told.endedAt ??= new Map();
  told.pieces ??= new Map();
  told.wordless ??= new Set();
  told.spoke ??= new Map();
  told.opens ??= new Map();
  told.commands ??= new Map();
  told.requests ??= new Map();
  told.hidden ??= new Map();
  told.messages ??= new Map();
  told.called ??= [];
  told.branches ??= [];
  told.models ??= new Set();
  told.asked ??= [];
  told.marks ??= new Set();
  told.accounts ??= new Map();
  /** The turns of which something was told that can change their ends. */
  const ended = new Set<string>();
  for (const event of events) {
    // A kind that is missing in the list does not compile below.
    if (!isTold(event)) continue;
    if (event.kind === 'tool.called') {
      const { input, callId, inputMark: mark } = event;
      if (input.kind === 'command' && input.command.length > KEPT)
        told.commands.set(callId, input.command);
      if (mark) told.marks.add(mark);
    }
    if (event.kind === 'permission.requested') {
      const { ts, agentId, inputMark: mark } = event;
      const of = mark && told.marks.has(mark) ? { mark } : {};
      told.asked.push({ at: Date.parse(ts), ...(agentId ? { agentId } : {}), ...of });
    }
    if (event.agentId) continue;
    if (event.kind === 'tool.called') told.called.push(event.ts);
    if (event.kind === 'session.started' || event.kind === 'session.updated') {
      const [before, name] = [told.branches.at(-1), event.gitBranch];
      if (name && name !== before?.name) {
        // Only a program that names its branch with every entry reports a change. One that names it
        // at each start may have left it long before.
        if (before && event.kind === 'session.updated') before.left = true;
        told.branches.push({ name, from: event.ts });
      }
    }
    // At its start a session names the model that is set, and that one may never answer. A program
    // that names only a change has answered with it when there are words before the first change.
    if (event.kind === 'session.started') told.modelSet ??= event.model;
    // The same program goes on after the first two, and nothing ran before the last. A record that is
    // read without hooks has no reason.
    if (event.kind === 'session.started' && /^(?!compact|clear|startup)./.test(event.reason ?? ''))
      told.begunAt = maxTs(told.begunAt, event.ts);
    if (event.kind === 'session.ended' && event.source.provider === 'claude-code')
      if (CLOSED.has(event.reason ?? '')) told.closedAt = event.ts;
    if (event.kind === 'session.updated' && event.model) {
      if (!told.models.size && told.modelSet && told.spoke.size) told.models.add(told.modelSet);
      delete told.modelSet;
      if (event.model !== NO_MODEL) {
        told.models.add(event.model);
        told.model = event.model;
      }
    }
    if (event.kind === 'turn.started') {
      told.turn = event.turnId ?? told.turn;
      const asked = event.prompt.trim();
      if (HOLE.test(asked))
        for (const key of [asked, `${told.turn}\n${asked}`]) told.requests.set(key, event.id);
      if (!asked && event.turnId) told.wordless.add(event.turnId);
    }
    const turn = event.turnId ?? told.turn ?? NO_TURN;
    const said = { at: event.ts };
    if (event.kind === 'agent.message' && event.text.trim()) {
      const text = withoutValues(event.text, told.hidden.get(turn) ?? []);
      told.newest = { ...messageAfter(told.newest, { ...event, text }), turn };
      const words = hiding(
        { ...said, id: event.id, ...wordsOf(event.text.trim(), event.id) },
        told.hidden.get(turn),
      );
      const [first, last] = [told.opens.get(turn), told.spoke.get(turn)];
      if (!first || first.at > event.ts)
        told.opens.set(turn, { ...said, id: event.id, text: words.text.slice(0, OPENS) });
      if (!last || last.at <= event.ts) told.spoke.set(turn, words);
      if (event.source.channel === 'rollout') {
        const message = { ...said, text: SECRET.test(words.text) ? words.text : '' };
        told.messages.set(turn, told.messages.get(turn) ?? []);
        told.messages.get(turn)?.push(message);
        ended.add(turn);
      }
    }
    if (event.kind !== 'turn.ended' || event.outcome !== 'completed') continue;
    if (!event.lastMessage?.trim()) continue;
    ended.add(turn);
    const newest = told.newest?.turn === turn ? told.newest : undefined;
    // The record tells the last words of the agent twice: as a message, block by block, and here.
    if (!event.parts && newest && wayOf(event) === 'record')
      hideIn(told, turn, joinedWords(newest.text, event.lastMessage)?.values);
    const text = withoutValues(event.lastMessage.trim(), told.hidden.get(turn) ?? []);
    const accounts = told.accounts.get(turn) ?? [];
    told.accounts.set(turn, accounts);
    addAccount(accounts, accountOf({ ...event, turnId: turn, lastMessage: text }, newest));
    // What was said on the way begins behind its pieces, where the whole of it stands on the page.
    if (!HOLE.test(text) && event.parts?.includes(told.opens.get(turn)?.id ?? ''))
      told.opens.delete(turn);
  }
  for (const turn of ended) {
    const accounts = told.accounts.get(turn);
    if (!accounts) continue;
    told.ends.set(turn, endsOf(told, turn, accounts));
    for (const { parts, text } of accounts)
      for (const id of parts?.ids ?? []) told.pieces.set(id, !HOLE.test(text));
  }
  return told;
}
