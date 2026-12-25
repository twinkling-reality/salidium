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
import type { CanonicalEvent, Found, ToolInput, ToolResult } from '@salidium/protocol';
import type { StoredWords } from '../storage/pageTables.ts';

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

function printedIn(result: ToolResult | undefined): string | undefined {
  if (result?.kind === 'command') return result.outputExcerpt;
  if (result?.kind === 'generic') return result.excerpt;
  return result?.kind === 'subagent' ? result.summaryExcerpt : undefined;
}

/**
 * The texts of each part, the newest first. They come one by one, so that the cleaning stops where
 * the room ends.
 *
 * All of them go once more through the rules for secrets. A state can be read from what an older
 * Salidium stored, which knew fewer rules, before the cleaning of the history has come to it. The
 * rules that look at one step are here. A file that one step read and another one printed, only that
 * cleaning finds.
 */
function textsOf(
  state: RunState,
  /** Something is recorded that is not among the texts. */
  isMissing: () => void,
): Record<WordPart, () => Iterable<string>> {
  const redactor = createRedactor();
  const clean = (text: string | undefined): string => (text ? redactor.redact(text).text : '');
  const envelope = {
    id: '',
    sessionId: state.sessionId,
    ts: '',
    tsSource: 'provider',
    source: { provider: state.provider, channel: 'transcript' },
  } as const;
  const cleaned = (event: CanonicalEvent, context?: RedactionContext): CanonicalEvent =>
    redactEvent(event, redactor, context).event;

  const turns = state.turns.toReversed();
  const files = Object.values(state.files).sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const stepOf = (callId: string) => ownEntry(state.activities, callId);
  const steps = state.activityOrder.toReversed().flatMap((callId) => stepOf(callId) ?? []);

  const givenToStep = ({ callId, toolName, title, input }: Activity): string[] => {
    const event = cleaned({ ...envelope, kind: 'tool.called', callId, toolName, title, input });
    return event.kind === 'tool.called' ? givenTo(event.input).flatMap((text) => text ?? []) : [];
  };

  const printedBy = (step: Activity | undefined, text: string | undefined): string => {
    if (!text) return '';
    // Only the whole command says whether it printed a sensitive file. Of a long one the state holds
    // the beginning, and a result can come without its call.
    if (!step || step.reading || step.callFidelity === 0) {
      isMissing();
      return '';
    }
    const { callId, toolName, input } = step;
    // The colours of a terminal are signs in the middle of words.
    const errorExcerpt = stripAnsi(text);
    const event = cleaned(
      { ...envelope, kind: 'tool.failed', callId, toolName, errorExcerpt, cause: 'error' },
      {
        commandForCall: () => (input.kind === 'command' ? input.command : undefined),
        inputForCall: () => input,
      },
    );
    return event.kind === 'tool.failed' ? event.errorExcerpt : '';
  };

  let read = 0;
  function* changedLines({ path, lastHunks = [] }: FileState): Generator<string> {
    if (isSensitivePath(path)) return;
    for (const hunk of lastHunks) {
      const lines: string[] = [];
      for (const line of hunk.lines) {
        if (read > MOST_READ) break;
        // Cut far behind what is kept of it, so that no secret in there is cut before it is known.
        const most = line.slice(0, 5 * LONGEST_LINE);
        lines.push(most);
        read += most.length;
      }
      const plain = redactor.redactLines(lines.map((line) => line.slice(1))).lines;
      for (const [i, line] of plain.entries())
        if (/^[+-]/.test(lines[i] ?? ''))
          yield line.length > LONGEST_LINE ? `${line.slice(0, LONGEST_LINE)}…` : line;
    }
  }

  return {
    *request() {
      for (const { prompt, added = [] } of turns) {
        for (const { text } of added.toReversed()) yield clean(text);
        yield clean(prompt);
      }
    },
    *answer() {
      for (const { lastMessage, latest, activityIds } of turns) {
        // Of a message that did not end its request the state holds the first line.
        if (!lastMessage && latest) isMissing();
        yield clean(lastMessage || latest);
        for (const callId of activityIds.toReversed()) {
          const input = stepOf(callId)?.input;
          if (input?.kind === 'question') yield* input.questions.map(clean);
        }
      }
    },
    *file() {
      for (const { path } of files) yield clean(path);
      for (const { input, result } of steps) {
        yield clean(fileOf(input));
        // The list of files knows one that was moved by its new name alone.
        if (result?.kind === 'fileChanges')
          for (const { movedFrom } of result.changes) yield clean(movedFrom);
      }
    },
    *command() {
      for (const step of steps) yield* givenToStep(step);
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
      for (const { error } of turns) yield clean(error);
      for (const { callId, failureExcerpt } of state.verifications.toReversed())
        yield printedBy(stepOf(callId), failureExcerpt);
      for (const { lastMessage } of Object.values(state.subagents).reverse())
        yield clean(lastMessage);
      for (const step of steps) yield printedBy(step, step.errorExcerpt ?? printedIn(step.result));
    },
  };
}
