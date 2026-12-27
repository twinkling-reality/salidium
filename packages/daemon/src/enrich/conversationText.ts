import { setImmediate as othersFirst } from 'node:timers/promises';
import { contentText, promptIn } from '@salidium/adapter-claude-code';
import {
  AT_ONCE,
  accountOf,
  askedWords,
  canBeHidden,
  createRedactor,
  cutWord,
  holdsHidden,
  isOneMoment,
  joinedWords,
  KnownValues,
  type Message,
  messageAfter,
  unnumbered,
  type Way,
  wayOf,
  withoutValues,
} from '@salidium/core';
import type {
  FileChange,
  StoredEvent,
  StoredEventOf,
  ToolInput,
  ToolResult,
} from '@salidium/protocol';

/** The stored events behind an entry, in their order, at most so many. As `eventsAfter` of the store. */
export type EventsAfter = (
  afterSeq: number,
  untilSeq: number | undefined,
  limit: number,
) => readonly StoredEvent[];

/** So many events are read at once, and then the rest of the daemon has a turn. */
export const EVENTS_AT_ONCE = 100;
/** Nothing else runs in a piece of work, not even the hooks of other sessions. */
const PIECE_MS = 5;
/** The text goes to its file in parts of about this length. */
const PART_CHARS = 64 * 1024;

/** To be awaited between small steps: when a piece has taken its time, others have a turn. */
export function inPieces(signal?: AbortSignal): () => Promise<void> | undefined {
  let from = performance.now();
  return () => {
    signal?.throwIfAborted();
    if (performance.now() - from < PIECE_MS) return undefined;
    return othersFirst().then(() => {
      from = performance.now();
      signal?.throwIfAborted();
    });
  };
}

/**
 * The provider's own record behind an event, cleaned of secrets like the event itself. Undefined
 * when it is gone, changed since, or withheld.
 */
export type RecordOf = (event: StoredEvent) => Promise<unknown>;

interface Item {
  ts: string;
  kind: string;
  text: string;
  result?: string;
  /** The turn at whose end these words stood, when they do not stand there as a message already. */
  endOf?: string;
  /** A message that belongs to an answer which was cut at its limit. The whole stands for itself. */
  isPiece?: true;
  /** What a hook can know of these words: how they were stored, or only the last piece of them. */
  known?: string;
  /** What this helper told the agent. */
  reportOf?: string;
}

/** What comes of this work, unless it is given up first. A drive that is away never answers. */
export async function orGivenUp<T>(work: T | Promise<T>, signal?: AbortSignal): Promise<T> {
  const { promise: givenUp, reject } = Promise.withResolvers<never>();
  const giveUp = () => reject(signal?.reason);
  signal?.addEventListener('abort', giveUp, { once: true });
  if (signal?.aborted) giveUp();
  try {
    return await Promise.race([work, givenUp]);
  } finally {
    signal?.removeEventListener('abort', giveUp);
  }
}

/** What stands in a cut text where its middle was, see `excerpt` of the adapters. */
const GAP = /\n… \[(\d+) chars omitted by Salidium\] …\n/;
/** So much of the last words of a turn tells whether they stand there already. No cut leaves less. */
const END_CHARS = 1_000;
/** So much of a report tells whether it is the same one. It is never cut before that. */
const REPORT_BEGIN = 1_000;
/**
 * How each item begins. A command can print the like, and it would pass for words of the person, also
 * behind a colour code or a sign that nobody sees. No sign that begins a line may stand among those,
 * or a run of them is read again from each of its signs.
 */
const ITEM_LINE =
  /(?<=^|[\v\f\u0085])(?=(?:[^\P{Cc}\s\u0085]\[[\d;:?]*[A-Za-z]|[^\P{Cc}\s\u0085]|\p{DI})*\[\d+\])/gmu;

/** Every text inside a record, however deep it lies, and the parts of one message together. */
function* textsIn(value: unknown): Generator<string> {
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (typeof next === 'string') yield next;
    else if (next && typeof next === 'object') {
      if (Array.isArray(next)) yield contentText(next);
      for (const part of Object.values(next)) open.push(part);
    }
  }
}

/**
 * The one text of a record that begins and ends like the kept one. Two different ones prove nothing.
 * A request was kept without what the program put around it, and is compared like that.
 */
export function wholeText(
  record: unknown,
  kept: string,
  wordsOf: (text: string) => string = String,
): string | undefined {
  const gap = GAP.exec(kept);
  if (!gap) return undefined;
  const head = kept.slice(0, gap.index).trimStart();
  const tail = kept.slice(gap.index + gap[0].length).trimEnd();
  const found = new Set<string>();
  for (const candidate of textsIn(record)) {
    const text = wordsOf(candidate).trim();
    if (text.length > head.length + tail.length && text.startsWith(head) && text.endsWith(tail))
      found.add(text);
  }
  const exact = [...found].filter(
    (text) => text.length === head.length + tail.length + Number(gap[1]),
  );
  const fitting = exact.length > 0 ? exact : [...found];
  return fitting.length === 1 ? fitting[0] : undefined;
}

const isBetween = (ts: string, a: string, b: string) => (ts > a && ts < b) || (ts > b && ts < a);

/** The end of a text without its blanks, which differ between a message and its two parts. */
const endOf = (text: string) => text.slice(-END_CHARS).replace(/\s+/g, '');

/** Stands in a joined answer for a word that can be a secret. */
const LEFT_OUT = '…';

/** A message of the agent, and the entry that holds it. */
interface Piece {
  item: Item;
  event: StoredEventOf<'agent.message'>;
}

/**
 * The words of an answer that went on in the middle of a word. A new block begins a new line.
 * `isForgotten`: nobody knows any more what was hidden, so a word that can be is left out.
 */
function joinedPieces(pieces: readonly Piece[], isForgotten: boolean): string {
  // An item has no blanks at its ends, and one of them can stand between two words.
  const words = pieces.map(({ item, event: { text } }) => {
    const [begin, end] = [text.length - text.trimStart().length, text.trimEnd().length];
    return text.slice(0, begin) + item.text + text.slice(end);
  });
  let [whole, end] = ['', ''];
  for (const [i, { event }] of pieces.entries()) {
    const next = words[i] ?? '';
    const before = pieces[i - 1]?.event.messageId;
    if (before !== undefined && before === event.messageId) end += `\n\n${next}`;
    else {
      const [half, other] = cutWord(end, next);
      // Where all of a piece was left out, its word goes on in the next one.
      const isLeftOut = isForgotten && (half === LEFT_OUT || canBeHidden(half + other));
      end = isLeftOut
        ? end.slice(0, end.length - half.length) + LEFT_OUT + next.slice(other.length)
        : end + next;
    }
    // Only the end is read again. A long answer is not copied for each of its pieces.
    whole += end.slice(0, -END_CHARS);
    end = end.slice(-END_CHARS);
  }
  return whole + end;
}

const knownOf = ({ known, text }: Item): string => known ?? text;

function changeText({ path, change, movedFrom, hunks, applied }: FileChange): string {
  const what = [path, movedFrom && `(moved from ${movedFrom})`, !applied && '(not applied)'];
  const lines = hunks?.flatMap((hunk) => [
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    ...hunk.lines,
  ]);
  return [
    `--- ${change}: ${what.filter(Boolean).join(' ')}`,
    lines?.length ? lines.join('\n') : '(its lines are not recorded)',
  ].join('\n');
}

function inputText(input: ToolInput, title: string): string {
  switch (input.kind) {
    case 'command':
      return `$ ${input.command}`;
    case 'fileEdit':
    case 'fileWrite':
    case 'fileRead':
      return input.path;
    case 'search':
      return [input.query, input.path && `in ${input.path}`].filter(Boolean).join(' ');
    case 'webFetch':
    case 'webSearch':
      return input.target;
    case 'subagent':
      return input.description ?? title;
    case 'question':
      return input.questions.join('\n');
    case 'mcp':
      return [`${input.server} ${input.tool}`, input.argsExcerpt].filter(Boolean).join('\n');
    default:
      return title;
  }
}

function resultText(result: ToolResult): string {
  switch (result.kind) {
    case 'command':
      return [
        result.outputExcerpt,
        // One that went on in the background, above all: only what came before that is known.
        result.truncated &&
          !GAP.test(result.outputExcerpt) &&
          '(not all that it printed is recorded)',
        ...(result.changed?.files.map(changeText) ?? []),
        result.changed?.more && `(and ${result.changed.more} more files that are not named)`,
        result.changed?.shared &&
          '(another command ran at the same time, some of these changes may be its work)',
        result.timedOut && '(ended by its time limit)',
        result.interrupted && '(interrupted)',
        result.background && '(it still ran in the background)',
      ]
        .filter(Boolean)
        .join('\n');
    case 'fileChanges':
      return result.changes.map(changeText).join('\n');
    case 'fileRead':
      return result.suppressed
        ? '(read, its content is withheld)'
        : '(read, its content is not recorded)';
    case 'subagent':
      return result.summaryExcerpt ?? '(not recorded)';
    default:
      return result.excerpt ?? '(not recorded)';
  }
}

const isError = (event: StoredEventOf<'tool.completed'>) =>
  event.isError || (event.result.kind === 'command' && !!event.result.exit.code);

/**
 * Writes the stored events of a session as the text with which the question was measured. Only the
 * main conversation: what a helper of the agent did stands there as the number of its steps. What
 * the person asked for, approved or answered, and what the agent said, comes whole out of its record
 * when it was cut. Where that is gone, the line that says how much was left out stays. Returns up to
 * which entry the record went.
 */
export async function conversationText(
  eventsAfter: EventsAfter,
  write: (part: string) => Promise<unknown>,
  {
    recordOf,
    signal,
    untilSeq,
    known,
  }: {
    recordOf?: RecordOf | undefined;
    signal?: AbortSignal | undefined;
    /** The last entry that belongs to it. The session can go on while it is read. */
    untilSeq?: number | undefined;
    /** The values that were hidden in the session. */
    known?: KnownValues | undefined;
  } = {},
): Promise<number> {
  const pause = inPieces(signal);
  const items: Item[] = [];
  const calls = new Map<string, Item>();
  /** What the person said, with who told it. A hook and the record both tell each of it once. */
  type Asked = { words: string; ways: Way[]; item: Item | undefined };
  const asked = new Map<string | undefined, Asked[]>();
  let lastAsked: Asked | undefined;
  /** Calls that asked the person: what they approved or answered belongs to the request. */
  const askedPerson = new Set<string>();
  /** The call whose list of steps comes next. */
  let plan: Item | undefined;
  const helpers = new Map<string, { item: Item; steps: Set<string> }>();
  /** Reports that stand there already, most of them as the result of the call. */
  const reports: Array<{
    helper: string | undefined;
    text: string;
    words: string;
    ts: string;
    item: Item;
  }> = [];
  // The first entry of a session has the number 0.
  let seq = -1;
  /**
   * How the words of each turn ended after each message. A turn's end repeats its last message,
   * which can come in several parts, and only the messages lead to their record.
   */
  const spoken = new Map<string, Array<{ ends: string; item: Item }>>();
  const speak = (turn: string, item: Item) => {
    const said = spoken.get(turn) ?? [];
    const ends = ((said.at(-1)?.ends ?? '') + endOf(knownOf(item))).slice(-END_CHARS);
    said.push({ ends, item });
    spoken.set(turn, said);
  };
  /** Whether one thing can have been told at these two times: nothing else came in between. */
  const isOneOf = (kind: string, a: string, b: string) =>
    isOneMoment(a, b) && !items.some((item) => item.kind !== kind && isBetween(item.ts, a, b));
  /** Whether the end of a turn repeats what was said. What of it stands there hides the same then. */
  const isSpoken = (turn: string, end: Item) => {
    const { ts } = end;
    const all = spoken.get(turn) ?? [];
    const said = all
      .map(({ item }) => item)
      .filter((item) => isOneMoment(item.ts, ts))
      .slice(-AT_ONCE);
    const away = (item: Item) => Math.abs(Date.parse(item.ts) - Date.parse(ts));
    const alone = said.toSorted((a, b) => away(a) - away(b));
    if (alone.some((item) => knownOf(item) === knownOf(end))) return true;
    // A stop hook can have sent the agent back, so that it said something else a moment later.
    for (const some of [...alone.map((item) => [item]), said]) {
      const words = joinedWords(some.map(knownOf).join('\n\n'), knownOf(end));
      if (!words || !some.every((item) => isOneOf(item.kind, item.ts, ts))) continue;
      for (const item of some) {
        item.text = withoutValues(item.text, words.values);
        if (item.known) item.known = withoutValues(item.known, words.values);
      }
      return true;
    }
    return all.some(({ ends }) => ends.endsWith(endOf(knownOf(end))));
  };
  /** The messages of the agent by their entries, and the last of them with all of its blocks. */
  const messages = new Map<string, Piece>();
  let newest: Message | undefined;
  /** The answers that were cut at their limit, by the entry of their first piece. */
  const answers = new Map<string, Item>();
  let compacted: Item | undefined;
  let isForgotten: boolean | undefined;
  /** Whether something was hidden of which nobody knows any more what it is. */
  const hasForgotten = async () => {
    for (let after = -1; !known?.isWhole; ) {
      const events = eventsAfter(after, untilSeq, EVENTS_AT_ONCE);
      if (events.some((event) => holdsHidden(JSON.stringify(event)))) return true;
      if (events.length < EVENTS_AT_ONCE) break;
      after = events.at(-1)?.seq ?? after;
      await othersFirst();
      signal?.throwIfAborted();
    }
    return false;
  };
  const whole = async (event: StoredEvent, kept: string) => {
    if (!recordOf || !GAP.test(kept)) return kept;
    // The record can show what was hidden elsewhere.
    isForgotten ??= await hasForgotten();
    if (isForgotten) return kept;
    return (
      wholeText(
        await orGivenUp(recordOf(event), signal),
        kept,
        event.kind === 'turn.started' ? promptIn : undefined,
      ) ?? kept
    );
  };
  const say = async (event: StoredEvent, kind: string, kept: string, isLast?: true) => {
    if (!kept.trim()) return undefined;
    const [turn, text] = [event.turnId ?? '', (await whole(event, kept)).trim()];
    const item: Item = { ts: event.ts, kind, text, endOf: isLast && turn };
    if (GAP.test(kept)) item.known = kept.trim();
    items.push(item);
    if (event.kind === 'agent.message') {
      speak(turn, item);
      newest = messageAfter(newest, event);
      messages.set(event.id, { item, event });
    }
    return item;
  };
  /**
   * An answer that was cut at its limit, in the place of its pieces. It is cut in the middle of a
   * word, and its last message is written down block by block, each time with all before it.
   */
  const sayWhole = async (event: StoredEventOf<'turn.ended'>, ids: readonly string[]) => {
    const kept = event.lastMessage ?? '';
    const pieces = ids.flatMap((id) => messages.get(id) ?? []);
    let text = kept.trim();
    if (GAP.test(kept) && pieces.length === ids.length) {
      isForgotten ??= await hasForgotten();
      text = joinedPieces(pieces, isForgotten);
    }
    for (const { item } of pieces) item.isPiece = true;
    const [first = event.id] = ids;
    const { parts } = accountOf(event, newest);
    const item = answers.get(first) ?? { ts: event.ts, kind: 'agent says', text };
    if (!answers.has(first)) items.push(item);
    answers.set(first, item);
    Object.assign(item, { ts: event.ts, text, known: parts?.last?.trim() ?? kept.trim() });
    const turn = event.turnId ?? '';
    const said = spoken.get(turn) ?? [];
    while (said.at(-1)?.item.isPiece || said.at(-1)?.item === item) said.pop();
    speak(turn, item);
  };
  const take = async (event: StoredEvent) => {
    if (event.agentId) {
      const helper = helpers.get(event.agentId);
      if (event.kind === 'tool.called') helper?.steps.add(event.callId);
      return;
    }
    switch (event.kind) {
      case 'turn.started': {
        if (!event.prompt.trim()) break;
        const { turnId: turn = '', prompt, ts } = event;
        const [words, way] = [askedWords(prompt), wayOf(event)];
        // The hook of one that waited for stop hooks has the prompt id of the request before.
        const inTurn = asked.get(turn) ?? [];
        const toldIn = (some: Asked[]) => {
          const untold = some.filter(({ ways }) => !ways.includes(way));
          const isSame = (one: Asked) => one.words === words;
          const isNear = ({ item }: Asked) => item && isOneOf(item.kind, item.ts, ts);
          const near = untold
            .filter(({ item }) => item && isOneMoment(item.ts, ts))
            .slice(0, AT_ONCE);
          const hidden = near.find(
            (one) => !isSame(one) && joinedWords(one.item?.text ?? '', prompt) && isNear(one),
          );
          return (
            (hidden && near.find((one) => isSame(one) && isNear(one))) ??
            hidden ??
            untold.find(isSame)
          );
        };
        const told = toldIn(inTurn) ?? toldIn(lastAsked ? [lastAsked] : []);
        if (told) {
          told.ways.push(way);
          if (told.item)
            told.item.text = joinedWords(told.item.text, prompt)?.text.trim() ?? told.item.text;
          break;
        }
        const item = await say(event, 'person says', prompt);
        lastAsked = { words, ways: [way], item };
        asked.set(turn, [...inTurn, lastAsked]);
        break;
      }
      case 'agent.message':
        await say(event, 'agent says', event.text);
        break;
      case 'turn.ended':
        if (event.parts && event.lastMessage?.trim()) await sayWhole(event, event.parts);
        else if (event.lastMessage) await say(event, 'agent says', event.lastMessage, true);
        if (event.outcome !== 'completed')
          items.push({ ts: event.ts, kind: `turn ${event.outcome}`, text: event.error ?? '' });
        break;
      // A hook and the provider's own record tell of the same call. The record says more.
      case 'tool.called': {
        const text = inputText(event.input, event.title);
        const before = calls.get(event.callId);
        if (before) {
          before.text = joinedWords(before.text, text)?.text ?? before.text;
          break;
        }
        const item = { ts: event.ts, kind: event.toolName, text };
        calls.set(event.callId, item);
        if (event.input.kind === 'plan' || event.input.kind === 'question')
          askedPerson.add(event.callId);
        if (event.input.kind === 'plan') plan = item;
        items.push(item);
        break;
      }
      case 'tool.completed': {
        const item = calls.get(event.callId);
        if (!item || (item.result && event.source.channel === 'hook')) break;
        const kept = resultText(event.result);
        if (event.result.kind === 'subagent')
          reports.push({
            helper: event.result.agentId,
            text: unnumbered(kept),
            words: kept,
            ts: event.ts,
            item,
          });
        const text = askedPerson.has(event.callId) ? await whole(event, kept) : kept;
        item.result = `--- result${isError(event) ? ' (error)' : ''}\n${text || '(nothing)'}`;
        break;
      }
      case 'tool.failed': {
        const item = calls.get(event.callId);
        if (!item || (item.result && event.source.channel === 'hook')) break;
        item.result = `--- result (${event.cause})\n${event.errorExcerpt || '(nothing)'}`;
        if (item.kind === 'ExitPlanMode') item.text = '(the plan itself is not recorded)';
        break;
      }
      case 'subagent.started': {
        if (helpers.has(event.subagentId)) break;
        const item = { ts: event.ts, kind: 'helper started', text: event.description ?? '' };
        helpers.set(event.subagentId, { item, steps: new Set() });
        items.push(item);
        break;
      }
      case 'plan.updated':
        // A plan that the person approved stands whole in the result of its call, with their answer.
        if (event.mode === 'replace' && plan && plan.kind !== 'ExitPlanMode')
          plan.text = event.items.map(({ status, text }) => `[${status}] ${text}`).join('\n');
        break;
      case 'subagent.ended':
        if (event.lastMessage)
          items.push({
            ts: event.ts,
            kind: 'helper reports',
            text: event.lastMessage.trim(),
            reportOf: event.subagentId,
          });
        break;
      case 'compaction': {
        const text = event.summaryExcerpt ?? '';
        // The hook and the transcript both tell it, up to a minute apart.
        const away = compacted && Math.abs(Date.parse(event.ts) - Date.parse(compacted.ts));
        if (compacted && away !== undefined && away < 60_000) {
          compacted.text ||= text;
          break;
        }
        compacted = { ts: event.ts, kind: 'conversation compacted', text };
        items.push(compacted);
        break;
      }
    }
  };
  for (;;) {
    const events = eventsAfter(seq, untilSeq, EVENTS_AT_ONCE);
    for (const event of events) {
      await take(event);
      await pause();
      seq = event.seq;
    }
    if (events.length < EVENTS_AT_ONCE) break;
    await othersFirst();
  }
  for (const {
    item,
    steps: { size },
  } of helpers.values())
    item.result = `(${size} ${size === 1 ? 'step' : 'steps'} of this helper, not part of this text)`;
  const isNew = (item: Item) => {
    const { endOf: turn, reportOf: helper, text, ts } = item;
    if (turn !== undefined) {
      if (isSpoken(turn, item)) return false;
      speak(turn, item);
    }
    if (helper === undefined) return true;
    const begin = unnumbered(text).slice(0, REPORT_BEGIN);
    // Two helpers can say the same. Not every call says which one it started.
    const ofThis = reports.filter((told) => (told.helper ?? helper) === helper);
    if (ofThis.some((told) => told.text.includes(begin))) return false;
    for (const told of ofThis) {
      const words = isOneMoment(told.ts, ts) && joinedWords(told.words, text);
      if (!words) continue;
      told.item.text = withoutValues(told.item.text, words.values);
      if (told.item.result) told.item.result = withoutValues(told.item.result, words.values);
      return false;
    }
    reports.push({ helper, text: begin, words: text, ts, item });
    return true;
  };
  // What a hook tells comes in earlier than what stands in the provider's record. OpenCode gives the
  // words before a call the time of the whole step, a later one: mend that before it is offered.
  items.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const told: Item[] = [];
  for (const item of items) {
    if (item.isPiece) continue;
    const before = told.at(-1);
    // Both also tell how a turn ended.
    if (before?.kind === item.kind && item.kind.startsWith('turn ')) before.text ||= item.text;
    else if (isNew(item)) told.push(item);
    await pause();
  }
  // It was cleaned when it was recorded, which can have been with older rules for secrets, and before
  // a later entry said that a value in it is one.
  const redactor = createRedactor(0, known?.copy() ?? new KnownValues());
  let part = '';
  for (const [index, { ts, kind, text, result }] of told.entries()) {
    const clean: string[] = [];
    for (const one of [text, result]) {
      if (one) clean.push(redactor.redact(one).text);
      await pause();
    }
    const body = clean.join('\n').replace(ITEM_LINE, ' ');
    part += `${index > 0 ? '\n' : ''}[${index + 1}] ${ts.slice(11, 19)} ${kind}\n${body}\n`;
    if (part.length >= PART_CHARS) {
      await write(part);
      part = '';
    }
    await pause();
  }
  if (part) await write(part);
  return seq;
}
