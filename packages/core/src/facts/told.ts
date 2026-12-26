import type { Run, Said, StoredEvent, StoredEventOf, ToolResult, Words } from '@salidium/protocol';
import { SUPPRESSED, UNTOLD } from '../redaction/sensitivePaths.ts';
import {
  type Account,
  hiddenInOne,
  isEndOf,
  isSameAccount,
  type Message,
  messageAfter,
  partsHiding,
  partsOf,
  tellsMore,
} from '../state/accounts.ts';
import { unnumbered } from '../state/changeLog.ts';
import { maxTs } from '../state/fidelity.ts';
import { joinedWords, type Values, withoutValues } from '../state/hiddenWords.ts';
import { AT_ONCE, LATE_MS, type Way, wayOf, waysOf } from '../state/ways.ts';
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

/** An account at the end of a turn, and which ways told it. */
export type End = Said & Account & { by?: Way[] };

/** What the events tell beyond the state. The daemon reads them once and then only the new ones. */
export interface Told {
  /**
   * Each account with which the agent ended a turn, in their order. The state has only the last, and
   * that can be a word about a command in the background. So a caller without them has to say so.
   */
  ends: Map<string, End[]> | undefined;
  /**
   * The messages of the accounts that were cut at their limit and went on, and whether the account
   * shows all of them.
   */
  pieces?: Map<string, boolean>;
  /** What the agent said last, and in which turn. */
  newest?: Message & { turn: string };
  /** What the end of a turn hides that another account of it showed, by the turn. */
  hidden?: Map<string, Values>;
  /** The messages in the record of Codex by the turn, with their words where they hide a value. */
  messages?: Map<string, End[]>;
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
  /** The one end that Codex writes for a turn, by the turn. */
  over?: Map<string, Said>;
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

/** The recorder cuts the middle out of a long text and writes how much it was. */
const HOLE = /\n?… \[(\d+) chars omitted by Salidium\] …\n?/;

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

/**
 * Those of some ends that another way can have told once more, the nearest first: at one moment, and
 * the agent began nothing in between.
 */
function nearTo(end: End, ends: readonly End[], called: readonly string[] = []): End[] {
  const at = Date.parse(end.at ?? '');
  return ends
    .filter(({ by }) => !by?.some((way) => end.by?.includes(way)))
    .map((other) => ({ other, away: Math.abs(Date.parse(other.at ?? '') - at) }))
    .filter(({ away }) => away < LATE_MS)
    .sort((a, b) => a.away - b.away)
    .slice(0, AT_ONCE)
    .flatMap(({ other }) => {
      const [from = '', to = ''] = [end.at, other.at].sort();
      return called.some((call) => call > from && call < to) ? [] : [other];
    });
}

/** Whether a message is what a hook told at an end, and only one of the two hides a value. */
export function isHiddenEnd(words: Said, turn: string, { ends, called }: Told): boolean {
  const said: End = { ...words, by: ['record'] };
  return nearTo(said, ends?.get(turn) ?? [], called).some((end) => hiddenInOne(end, said));
}

/** What only one hides of a message and the end that a hook told of it. */
function hiddenInMessage(message: End, end: End, { ends, called }: Told, turn: string) {
  const all = ends?.get(turn)?.map(({ at }) => at);
  const isOne = isEndOf(message.at, end.at, all) && nearTo(end, [message], called).length > 0;
  return isOne ? joinedWords(message.text, end.text)?.values : undefined;
}

/** Hides values in all that was told of a turn, and in the end that comes in. */
function hideIn(told: Told, turn: string, values: Values = [], now?: End): void {
  if (values.length === 0) return;
  told.hidden?.set(turn, [...(told.hidden.get(turn) ?? []), ...values]);
  for (const end of [...(now ? [now] : []), ...(told.ends?.get(turn) ?? [])])
    Object.assign(end, hiding(end, values), { parts: partsHiding(end.parts, values) });
  for (const one of [told.opens?.get(turn), told.spoke?.get(turn)])
    if (one) Object.assign(one, hiding(one, values));
}

/**
 * Reads events into what is told already. Only the entries of `TOLD_KINDS` count, and of a call and a
 * request only what the state does not keep. The words of an agent that was stopped are no answer.
 */
export function toldIn(events: Iterable<StoredEvent>, told: Told = { ends: undefined }): Told {
  told.ends ??= new Map();
  told.pieces ??= new Map();
  told.wordless ??= new Set();
  told.spoke ??= new Map();
  told.opens ??= new Map();
  told.commands ??= new Map();
  told.requests ??= new Map();
  told.over ??= new Map();
  told.hidden ??= new Map();
  told.messages ??= new Map();
  told.called ??= [];
  told.branches ??= [];
  told.models ??= new Set();
  told.asked ??= [];
  told.marks ??= new Set();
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
      told.newest = { ...messageAfter(told.newest, event), turn };
      const words = hiding(
        { ...said, id: event.id, ...wordsOf(event.text.trim(), event.id) },
        told.hidden.get(turn),
      );
      const [first, last] = [told.opens.get(turn), told.spoke.get(turn)];
      if (!first || first.at > event.ts)
        told.opens.set(turn, { ...said, id: event.id, text: words.text.slice(0, OPENS) });
      if (!last || last.at <= event.ts) told.spoke.set(turn, words);
      if (event.source.channel === 'rollout') {
        const message: End = { ...said, text: SECRET.test(words.text) ? words.text : '' };
        told.messages.set(turn, told.messages.get(turn) ?? []);
        told.messages.get(turn)?.push(message);
        const end = told.ends.get(turn)?.find(({ at }) => at >= message.at);
        hideIn(told, turn, end && hiddenInMessage(message, end, told, turn));
      }
    }
    if (event.kind !== 'turn.ended' || event.outcome !== 'completed') continue;
    const text = event.lastMessage?.trim();
    if (!text) continue;
    const by = waysOf(event, 'turn', turn, 'end');
    const parts = partsOf(event.parts, told.newest);
    // Of several messages the first one was as long as its limit, so most of a hole lies in it.
    const kept = wordsOf(text, parts?.first ?? event.id);
    const words: End = { ...said, ...kept, ...(parts ? { parts } : {}), by };
    const ends = told.ends.get(turn) ?? [];
    // The record tells the last words of the agent twice: as a message, block by block, and here.
    if (!parts && wayOf(event) === 'record' && told.newest?.turn === turn)
      hideIn(told, turn, joinedWords(told.newest.text, text)?.values, words);
    const message = told.messages.get(turn)?.findLast(({ at }) => at <= words.at);
    hideIn(told, turn, message && hiddenInMessage(message, words, told, turn), words);
    const near = nearTo(words, ends, told.called);
    // Two of one way that hide a value under other numbers are two, unless they are one entry.
    const isOne = (one: End) =>
      isSameAccount(one, words, one.at !== words.at && !near.includes(one));
    if (!ends.some((one) => isSameText(one, words) && isOne(one)))
      hideIn(told, turn, near.map((one) => hiddenInOne(one, words)).find(Boolean), words);
    const [before, ...others] = ends.filter(isOne);
    if (!before) ends.push(words);
    else {
      const ways = [...(before.by ?? []), ...by];
      const isMore = tellsMore(words, before);
      const isAsMuch = !isMore && !tellsMore(before, words);
      // The numbers of the record are the same after each start.
      const isNumbered = (one: End) => one.by?.includes('record') && SECRET.test(one.text);
      // One in pieces is over with the last of them. A hook tells the same a little later.
      const at = isMore || (isAsMuch && said.at < before.at) ? said.at : before.at;
      const isSame = unnumbered(before.text) === unnumbered(words.text);
      if (
        isMore ||
        (isSame && isNumbered(words)) ||
        (isAsMuch && at < before.at && !isNumbered(before))
      )
        Object.assign(before, words);
      Object.assign(before, { at, by: ways });
    }
    // Of an answer that was cut and went on, a piece from the middle is neither the beginning nor the
    // end of what a hook told. Only the whole of it shows that both are one.
    const parted = new Set(others.filter((one) => tellsMore(words, one)));
    // What was said on the way begins behind its pieces, where the whole of it stands on the page.
    for (const id of event.parts ?? []) {
      told.pieces.set(id, !words.gap);
      if (!words.gap && told.opens.get(turn)?.id === id) told.opens.delete(turn);
    }
    const { provider, channel } = event.source;
    if (provider === 'codex' && channel !== 'hook') told.over.set(turn, before ?? words);
    // What a hook tells before the end that Codex writes was sent back by a hook of the person. The
    // agent went on, so that was no answer.
    const over = told.over.get(turn);
    const isEnd = (one: Said) => !parted.has(one) && (!over || one === over || one.at >= over.at);
    told.ends.set(
      turn,
      ends.filter(isEnd).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)),
    );
  }
  return told;
}
