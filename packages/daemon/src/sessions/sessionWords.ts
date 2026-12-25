import {
  type Activity,
  createRedactor,
  type FileState,
  isSensitivePath,
  ownEntry,
  type RedactionContext,
  type RunState,
  redactEvent,
  SUPPRESSED,
  stripAnsi,
} from '@salidium/core';
import type { CanonicalEvent, FileChange, Found, ToolInput, ToolResult } from '@salidium/protocol';
import type { StoredWords } from '../storage/pageTables.ts';
import { WithheldSteps } from './withheldSteps.ts';

/** So much is kept of one session, in UTF-8. */
const MOST_BYTES = 60 * 1024;
/** So many letters of one changed line. A packed file is one line of hundreds of thousands. */
const LONGEST_LINE = 1_000;
/** Twice the room is read of changed lines at most, however large the files are. */
const MOST_READ = 2 * MOST_BYTES;

/** The part of a session in which a word stands, when it stands in none of its names. */
export type WordPart = Exclude<Found['hits'][number]['in'], 'name' | 'project' | 'id'>;

/** One text of a session, on one line. */
export interface Piece {
  in: WordPart;
  text: string;
}

/**
 * When there is too much, what a person remembers goes first. The search reads in the same order: of
 * three places that hold a word it names the one that a person would look for.
 */
const PARTS = [
  'request',
  'answer',
  'file',
  'command',
  'line',
  'printed',
] as const satisfies readonly WordPart[];

/*
 * The form in which they are kept: a form feed between two parts, a line end between two pieces, and
 * in front a vertical tab when only a part of the session is here. No piece holds one of these signs
 * and no typed word can, so the search never takes the form for the text.
 */
const [NEXT_PART, NEXT_PIECE, ONLY_A_PART] = ['\f', '\n', '\v'];

export const isOnlyAPart = (words: string): boolean => words.startsWith(ONLY_A_PART);

/** What is kept of a session, in the order in which a person would look for a word. */
export function piecesOf(words: string): Piece[] {
  const parts = words.slice(isOnlyAPart(words) ? 1 : 0).split(NEXT_PART);
  return PARTS.flatMap((part, i) =>
    (parts[i] ?? '')
      .split(NEXT_PIECE)
      .filter(Boolean)
      .map((text) => ({ in: part, text })),
  );
}

/** Kept and typed texts stand on one line, so that a phrase is found over the end of a line. */
export const onOneLine = (text: string): string => text.replace(/[\s\p{Cc}\p{Cs}]+/gu, ' ').trim();

const LETTERS = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
/** A longer one can be cut. A packed file has no space for hundreds of thousands of letters. */
const LONGEST_WORD = 50;

/** The whole letter that holds a place of a text, so that no emoji and no accent is cut off. */
export function letterAt(text: string, at: number): { index: number; end: number } {
  const letter = LETTERS.segment(text).containing(at);
  return letter
    ? { index: letter.index, end: letter.index + letter.segment.length }
    : { index: text.length, end: text.length };
}

/**
 * Where a text is cut that is too long: in front of the word that holds this place, also in Chinese,
 * which puts no space between two words. Of a very long word it is in front of a letter.
 */
export function cutAt(text: string, at: number): number {
  const from = letterAt(text, Math.max(0, at - LONGEST_WORD)).index;
  const word = WORDS.segment(text.slice(from, at + LONGEST_WORD)).containing(at - from);
  return word && (from === 0 || word.index > 0) ? from + word.index : letterAt(text, at).index;
}

/** Salidium wrote this where it left something out. It parts two pieces and is no word of either. */
const HOLE = /… \[\d+ chars omitted by Salidium\] …/;

const inPieces = (text: string): string[] =>
  text.split(SUPPRESSED).flatMap((part) => part.split(HOLE).map(onOneLine));

/** As much of the beginning of a piece as has room. */
function beginning(piece: string, bytes: number): string {
  const room = Buffer.from(piece).subarray(0, Math.max(0, bytes));
  // Asked to go on, the decoder keeps back the bytes of half a letter.
  const { length } = new TextDecoder().decode(room, { stream: true });
  return piece.slice(0, cutAt(piece, length)).trimEnd();
}

/**
 * The words of a session that the search looks through. They are made of its state alone, so what was
 * withheld when it was recorded is not among them.
 */
export function sessionWords(state: RunState): StoredWords {
  let isPart = false;
  const texts = textsOf(state, () => {
    isPart = true;
  });
  // Without the signs between the parts and the one in front.
  let left = MOST_BYTES - PARTS.length;
  // What stands in an earlier part is found there, so it is not kept a second time.
  const kept = new Set<string>();
  const parts = PARTS.map((part) => {
    const out: string[] = [];
    for (const text of texts[part]()) {
      const pieces = inPieces(text);
      // The state ends what it shortens with this sign.
      if (pieces.length > 1 || text.endsWith('…')) isPart = true;
      for (const piece of pieces) {
        if (!piece || kept.has(piece)) continue;
        kept.add(piece);
        const bytes = Buffer.byteLength(piece) + 1;
        if (bytes > left) {
          out.push(beginning(piece, left - 1));
          left = 0;
          isPart = true;
          return out.join(NEXT_PIECE);
        }
        out.push(piece);
        left -= bytes;
      }
    }
    return out.join(NEXT_PIECE);
  });
  return { seq: state.latestSeq, words: (isPart ? ONLY_A_PART : '') + parts.join(NEXT_PART) };
}

/** What a step was given. Its title is worded by Salidium, so its words are not the session's. */
function givenTo(input: ToolInput): Array<string | undefined> {
  switch (input.kind) {
    case 'command':
      return [input.command, input.description];
    case 'search':
      return [input.query, input.path];
    case 'webFetch':
    case 'webSearch':
      return [input.target];
    case 'subagent':
      return [input.description];
    case 'mcp':
      return [`${input.server} ${input.tool} ${input.argsExcerpt ?? ''}`];
    default:
      return [];
  }
}

const fileOf = (input: ToolInput): string | undefined =>
  input.kind === 'fileRead' || input.kind === 'fileEdit' || input.kind === 'fileWrite'
    ? input.path
    : undefined;

function changesIn(result: ToolResult | undefined): FileChange[] {
  if (result?.kind === 'fileChanges') return result.changes;
  return (result?.kind === 'command' && result.changed?.files) || [];
}

function printedIn(result: ToolResult | undefined): string | undefined {
  if (result?.kind === 'command') return result.outputExcerpt;
  if (result?.kind === 'generic') return result.excerpt;
  return result?.kind === 'subagent' ? result.summaryExcerpt : undefined;
}

const stepsOf = (state: RunState): Activity[] =>
  state.activityOrder.flatMap((callId) => ownEntry(state.activities, callId) ?? []);

/**
 * Takes the texts of a state once more through the rules for secrets. The state can be read from what
 * an older Salidium stored, which knew fewer rules, before the cleaning of the history has come to
 * it. Only that cleaning sees the whole of a text that the state holds shortened.
 */
function cleanerOf(state: RunState) {
  const redactor = createRedactor();
  const envelope = {
    id: '',
    sessionId: state.sessionId,
    ts: '',
    tsSource: 'provider',
    source: { provider: state.provider, channel: 'transcript' },
  } as const;
  /** As such an event is cleaned when it is recorded, which never changes its kind. */
  const cleaned = <E extends CanonicalEvent>(event: E, context?: RedactionContext): E =>
    redactEvent(event, redactor, context).event as E;

  const steps = stepsOf(state);
  /** Knows the steps that show what another one read of a sensitive file, by the order of all. */
  const withheld = new WithheldSteps();
  const events = steps.flatMap(({ callId, toolName, title, input, result, ...step }) => {
    const own = { ...envelope, callId, toolName };
    const call: CanonicalEvent = { ...own, kind: 'tool.called', title, input };
    const end: CanonicalEvent = {
      ...own,
      kind: 'tool.completed',
      result: result ?? { kind: 'generic' },
      isError: step.isError,
    };
    return [
      { seq: step.seqCalled, event: call },
      { seq: step.seqCompleted ?? Number.MAX_VALUE, event: end },
    ];
  });
  for (const { event } of events.sort((a, b) => a.seq - b.seq)) withheld.read(event);

  /** Files that were moved out of a sensitive one. Their changed lines can be lines of that one. */
  const movedOut = new Set<string>();
  const isSensitive = (path: string): boolean => isSensitivePath(path) || movedOut.has(path);
  for (const { result } of steps)
    for (const { path, movedFrom } of changesIn(result))
      if (movedFrom && isSensitive(movedFrom)) movedOut.add(path);

  return {
    isSensitive,
    text: (text: string | undefined): string => (text ? redactor.redact(text).text : ''),
    lines: (lines: string[]): string[] => redactor.redactLines(lines).lines,
    request: (prompt: string): string =>
      cleaned({ ...envelope, kind: 'turn.started', prompt }).prompt,
    input: ({ callId, toolName, title, input }: Activity): ToolInput =>
      cleaned({ ...envelope, kind: 'tool.called', callId, toolName, title, input }).input,
    /** Undefined: nobody can say that it holds nothing of a sensitive file. */
    output: (step: Activity | undefined, text: string): string | undefined => {
      // Only the whole command tells that. Of a long one the state holds the beginning, and a result
      // can come without its call.
      if (!step || step.reading || step.callFidelity === 0) return undefined;
      const { callId, toolName, input } = step;
      if (withheld.has(callId, toolName, input)) return undefined;
      // The colours of a terminal are signs in the middle of words.
      const errorExcerpt = stripAnsi(text);
      return cleaned(
        { ...envelope, kind: 'tool.failed', callId, toolName, errorExcerpt, cause: 'error' },
        {
          commandForCall: () => (input.kind === 'command' ? input.command : undefined),
          inputForCall: () => input,
        },
      ).errorExcerpt;
    },
  };
}

/**
 * The texts of each part, the newest first. They come one by one, so that the cleaning stops where
 * the room ends.
 */
function textsOf(
  state: RunState,
  /** Something is recorded that is not among the texts. */
  isMissing: () => void,
): Record<WordPart, () => Iterable<string>> {
  const clean = cleanerOf(state);
  const turns = state.turns.toReversed();
  const files = Object.values(state.files).sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const steps = stepsOf(state).toReversed();
  const stepOf = (callId: string) => ownEntry(state.activities, callId);

  const printedBy = (step: Activity | undefined, text: string | undefined): string => {
    const output = text ? clean.output(step, text) : '';
    if (output === undefined) isMissing();
    return output ?? '';
  };

  let read = 0;
  function* changedLines({ path, lastHunks = [] }: FileState): Generator<string> {
    if (clean.isSensitive(path)) return;
    for (const hunk of lastHunks) {
      const lines: string[] = [];
      for (const line of hunk.lines) {
        if (read > MOST_READ) break;
        // Cut far behind what is kept of it, so that no secret in there is cut before it is known.
        const most = line.slice(0, 5 * LONGEST_LINE);
        lines.push(most);
        read += most.length;
      }
      for (const [i, line] of clean.lines(lines.map((line) => line.slice(1))).entries())
        if (/^[+-]/.test(lines[i] ?? ''))
          yield line.length > LONGEST_LINE ? `${line.slice(0, LONGEST_LINE)}…` : line;
    }
  }

  return {
    *request() {
      for (const { prompt, added = [] } of turns) {
        for (const { text } of added.toReversed()) yield clean.request(text);
        yield clean.request(prompt);
      }
    },
    *answer() {
      for (const { lastMessage, latest, activityIds } of turns) {
        // Of a message that did not end its request the state holds the first line.
        if (!lastMessage && latest) isMissing();
        yield clean.text(lastMessage || latest);
        for (const callId of activityIds.toReversed()) {
          const input = stepOf(callId)?.input;
          if (input?.kind === 'question') yield* input.questions.map(clean.text);
        }
      }
    },
    *file() {
      for (const { path } of files) yield clean.text(path);
      for (const { input, result } of steps) {
        yield clean.text(fileOf(input));
        // The list of files knows one that was moved by its new name alone.
        for (const { movedFrom } of changesIn(result)) yield clean.text(movedFrom);
      }
    },
    *command() {
      for (const step of steps) for (const text of givenTo(clean.input(step))) yield text ?? '';
    },
    *line() {
      for (const file of files) {
        let count = 0;
        for (const line of changedLines(file)) {
          count += 1;
          yield line;
        }
        // The state holds the lines of the last change of a file, and often none of one that a command
        // changed or that was written whole.
        if (file.linesUnknown || count < file.linesAdded + file.linesRemoved) isMissing();
      }
    },
    *printed() {
      // What went wrong first, then what other agents reported, then all the rest.
      for (const { error } of turns) yield clean.text(error);
      for (const { callId, failureExcerpt } of state.verifications.toReversed())
        yield printedBy(stepOf(callId), failureExcerpt);
      for (const { lastMessage } of Object.values(state.subagents).reverse())
        yield clean.text(lastMessage);
      for (const step of steps) yield printedBy(step, step.errorExcerpt ?? printedIn(step.result));
    },
  };
}
