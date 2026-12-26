import {
  type Activity,
  type Claim,
  createRedactor,
  type FileState,
  inFolder,
  isSensitivePath,
  ownEntry,
  plainText,
  type RedactionContext,
  type RunState,
  redactEvent,
  SUPPRESSED,
  stripAnsi,
  UNTOLD,
  type Verification,
} from '@salidium/core';
import { blocks, pieces, type Piece as ShownPiece } from '@salidium/core/facts';
import type { CanonicalEvent, FileChange, Found, ToolInput, ToolResult } from '@salidium/protocol';
import type { StoredWords } from '../storage/pageTables.ts';
import { WithheldSteps } from './withheldSteps.ts';

/** So much is kept of one session, in UTF-8. */
const MOST_BYTES = 60 * 1024;
/**
 * The version of the words. Raise it when the same session would give other words, or give them in
 * another form or order: then all that are kept are dropped at the next start and made again.
 */
export const WORDS_VERSION = 1;
/** So many letters of one changed line. A packed file is one line of hundreds of thousands. */
const LONGEST_LINE = 1_000;
/** Twice the room is read of changed lines at most, however large the files are. */
const MOST_READ = 2 * MOST_BYTES;

/** The part of a session in which a kept word stands. Its name and its id are not among them. */
export type WordPart = Exclude<Found['hits'][number]['in'], 'name' | 'id'>;

/** One text of a session, on one line. */
export interface Piece {
  in: WordPart;
  text: string;
}

/**
 * What is kept, and the part to which each belongs. When there is too much, what a person remembers
 * goes first. The search reads in the same order: of three places that hold a word it names the one
 * that a person would look for. The plan and what the agent said on the way come behind the files and
 * commands, because a long session has hundreds of such sentences.
 */
const SECTIONS = {
  branch: 'project',
  request: 'request',
  answer: 'answer',
  file: 'file',
  command: 'command',
  said: 'answer',
  line: 'line',
  printed: 'printed',
} as const satisfies Record<string, WordPart>;
type Section = keyof typeof SECTIONS;
const ORDER = Object.keys(SECTIONS) as Section[];

/*
 * The form in which they are kept: a form feed between two sections, a line end between two pieces,
 * and in front a vertical tab when something is missing that a person would look for. No piece holds
 * one of these signs and no typed word can, so the search never takes the form for the text.
 */
const [NEXT_SECTION, NEXT_PIECE, ONLY_A_PART] = ['\f', '\n', '\v'];

/**
 * Only what is missing of these counts. Of long results, of earlier changes and of what the agent said
 * on the way something is missing in nearly every session, so that would tell nobody anything.
 */
const COUNTED: ReadonlySet<Section> = new Set(['request', 'answer', 'file', 'command']);

export const isOnlyAPart = (words: string): boolean => words.startsWith(ONLY_A_PART);

/** What is kept of a session, in the order in which a person would look for a word. */
export function piecesOf(words: string): Piece[] {
  const sections = words.slice(isOnlyAPart(words) ? 1 : 0).split(NEXT_SECTION);
  return ORDER.flatMap((section, i) =>
    (sections[i] ?? '')
      .split(NEXT_PIECE)
      .filter(Boolean)
      .map((text) => ({ in: SECTIONS[section], text })),
  );
}

/**
 * No letter has more marks than the 30 that Unicode allows for a text that is read piece by piece.
 * To bring thousands into their order, as each comparison does, takes time that grows by the square.
 */
const TOO_MANY =
  /([\p{M}\p{Default_Ignorable_Code_Point}]{30})[\p{M}\p{Default_Ignorable_Code_Point}]+/gu;

/** Kept and typed texts stand on one line, so that a phrase is found over the end of a line. */
export const onOneLine = (text: string): string =>
  text
    .replace(TOO_MANY, '$1')
    .replace(/[\s\p{Cc}\p{Cs}]+/gu, ' ')
    .trim();

/** The home folder with which a path begins, on a Mac, on Linux and on Windows. */
const HOME = /^(?:\/(?:Users|home)\/|[A-Za-z]:[\\/]Users[\\/])[^\\/]+/;

/** The home folder that holds one of these folders. */
export const homeOf = (...folders: Array<string | null | undefined>): string | undefined =>
  folders.flatMap((folder) => HOME.exec(folder ?? '')?.[0] ?? [])[0];

/**
 * A text with this home folder in short, as the page shows it. It stands in front of nearly every path,
 * so in full "user" and the name of the person would find each session.
 */
export const shortHome = (text: string, home: string | undefined): string =>
  home ? text.replaceAll(`${home}/`, '~/').replaceAll(`${home}\\`, '~\\') : text;

const LETTERS = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const WORDS = new Intl.Segmenter(undefined, { granularity: 'word' });
/** More signs than that are no letter of any language, though a chain of emoji can go on forever. */
const LONGEST_LETTER = 64;
/** A longer one can be cut. A packed file has no space for hundreds of thousands of letters. */
const LONGEST_WORD = 50;

/** The whole letter that holds a place of a text, so that no emoji and no accent is cut off. */
export function letterAt(text: string, at: number): { index: number; end: number } {
  const { index, segment } = LETTERS.segment(text).containing(at) ?? {
    index: text.length,
    segment: '',
  };
  if (segment.length <= LONGEST_LETTER) return { index, end: index + segment.length };
  const isInPair = /^[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(at - 1, at + 1));
  const from = isInPair ? at - 1 : at;
  return { index: from, end: from + ((text.codePointAt(from) ?? 0) > 0xffff ? 2 : 1) };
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
  text
    .replaceAll(UNTOLD, SUPPRESSED)
    .split(SUPPRESSED)
    .flatMap((part) => part.split(HOLE).map(onOneLine));

/** What was shortened when it was recorded ends with this sign. */
const CUT = '…';
/** No text is shortened to less than that, the length of a title. A shorter one ends with it itself. */
const SHORTEST_CUT = 80;
const isCut = (text: string): boolean => text.length >= SHORTEST_CUT && text.endsWith(CUT);
/** A secret has none of these signs, nor a letter of a language that puts no space between words. */
const IN_A_WORD = '[^\\s"\'`,;|<>(){}[\\]\\u0080-\\uffff]';
const HALF_WORD = new RegExp(`(?:(?<!${IN_A_WORD})${IN_A_WORD}+)?${CUT}$`);
const FIRST_WORD = new RegExp(`^${IN_A_WORD}+`);

/**
 * Cleans a text that can be cut at its end, and then leaves out the word in which it was cut: it can
 * be the beginning of a secret, which the rules do not know as one. They read the text without the
 * sign of the cut, or they would take it for a part of what stands before it.
 */
export function cleanCut(text: string, clean: (text: string) => string): string {
  if (!isCut(text)) return clean(text);
  const whole = clean(text.replace(HALF_WORD, '').trimEnd());
  return whole && `${whole}${CUT}`;
}

/** What a sentence puts in front of a word, and behind it. A bracket behind is one of these too. */
const IN_FRONT = /["'¿¡\p{Ps}\p{Pi}]/u;
const BEHIND = /[.,;:!?…。、！？，．：；"'\p{Pi}\p{Pf}]/u;
const [OPENS, CLOSES] = [/\p{Ps}/gu, /\p{Pe}/gu];

/**
 * A word without the signs of the sentence in which it stands: `rounded` in "(rounded)." and
 * `total()` in "total(),". Signs without any letter are a word of their own.
 */
export function bare(word: string): string {
  let [from, to] = [0, word.length];
  while (IN_FRONT.test(word.charAt(from))) from += 1;
  const inside = word.slice(from);
  // A bracket that is opened in the word belongs to it.
  let left = (inside.match(CLOSES)?.length ?? 0) - (inside.match(OPENS)?.length ?? 0);
  for (; to > from; to -= 1) {
    const sign = word.charAt(to - 1);
    if (BEHIND.test(sign)) continue;
    if (left <= 0 || !/\p{Pe}/u.test(sign)) break;
    left -= 1;
  }
  const out = word.slice(from, to);
  return /[\p{L}\p{N}]/u.test(out) ? out : word;
}

type Link = Extract<ShownPiece, { kind: 'link' }>;
const flat = (list: readonly ShownPiece[], linked: (link: Link) => string): string =>
  list
    .map((one) => {
      if ('inside' in one) return flat(one.inside, linked);
      return one.kind === 'link' && one.to !== one.text ? linked(one) : one.text;
    })
    .join('');

/**
 * A passage as the page shows it: without the marks that only set its words. The page shows a link by
 * its text, by the file that it leads to, or by both. Where another form has words that the one with
 * both does not hold, it is here too. So it is in Japanese, with no space behind a link.
 */
function inForms(passage: string): string[] {
  const list = pieces(passage);
  const both = flat(list, ({ text, to }) => `${text} (${to})`);
  const others = [
    flat(list, ({ text }) => text),
    flat(list, ({ text, to, href }) => (href ? text : to.replace(/(?::\d+)+$|#L\d.*$/, ''))),
  ];
  const isOther = (form: string) => form.split(/\s+/).some((word) => !both.includes(bare(word)));
  return [both, ...(both === others[0] ? [] : others.filter(isOther))];
}

/** A sign that nobody sees, as the page writes it. */
const HIDDEN = /\[U\+([0-9A-F]{4,5}|10[0-9A-F]{4})\]/g;

/** A text of the page with these signs as they were recorded, because the search passes over them. */
export const withHidden = (text: string): string =>
  text.replace(HIDDEN, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)));

/** Where a recorded text writes such a sign by its name, nobody can tell which of them the page did. */
const asRecorded = (shown: string[], text: string): string[] =>
  text.search(HIDDEN) < 0 ? shown.map(withHidden) : shown;

/** What a person wrote, as the page shows it. */
export const shownRequest = (text: string): string[] => asRecorded(inForms(text), text);

/** What an agent wrote, as the page shows it: block by block, and its code as it is. */
export function shownAnswer(text: string): string[] {
  const texts = blocks({ text }).flatMap((block): string[] => {
    if (block.kind === 'code') return [block.name ?? '', block.text];
    if (block.kind === 'table')
      return [block.head ?? [], ...block.rows].flatMap((row) => inForms(row.join(' | ')));
    if (block.kind !== 'item') return 'text' in block ? inForms(block.text) : [];
    const { done, mark } = block;
    const sign = done === undefined ? (/\d/.test(mark) ? mark : '') : done ? '☑' : '☐';
    return inForms(`${sign} ${block.text}`);
  });
  return asRecorded(texts, text);
}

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
  let now: Section = 'branch';
  const isMissing = (): void => {
    isPart ||= COUNTED.has(now);
  };
  // The texts of a section are made while it is read.
  const texts = textsOf(state, isMissing);
  const home = homeOf(state.cwd, state.repoRoot, state.worktree?.mainRoot);
  // Without the signs between the sections and the one in front.
  let left = MOST_BYTES - ORDER.length;
  // What stands in an earlier section is found there, so it is not kept a second time.
  const kept = new Set<string>();
  const sections = ORDER.map((section) => {
    now = section;
    const out: string[] = [];
    for (const text of texts[section]()) {
      const pieces = inPieces(shortHome(text, home));
      if (pieces.length > 1) isMissing();
      for (const piece of pieces) {
        if (!piece || kept.has(piece)) continue;
        kept.add(piece);
        const bytes = Buffer.byteLength(piece) + 1;
        if (bytes > left) {
          out.push(beginning(piece, left - 1));
          left = 0;
          isMissing();
          return out.join(NEXT_PIECE);
        }
        out.push(piece);
        left -= bytes;
      }
    }
    return out.join(NEXT_PIECE);
  });
  return { seq: state.latestSeq, words: (isPart ? ONLY_A_PART : '') + sections.join(NEXT_SECTION) };
}

/**
 * What a step was given that is no command. Its title is worded by Salidium, so its words are not the
 * session's. Of a step of an unknown kind the title is all that there is.
 */
function givenTo(input: ToolInput): Array<string | undefined> {
  switch (input.kind) {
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

const changesIn = (result: ToolResult | undefined): FileChange[] =>
  result?.kind === 'fileChanges' ? result.changes : [];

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
  const inSession = <T>(read: () => T): T => inFolder(state.cwd || undefined, read);
  const envelope = {
    id: '',
    sessionId: state.sessionId,
    ts: '',
    tsSource: 'provider',
    source: { provider: state.provider, channel: 'transcript' },
  } as const;
  /** As such an event is cleaned when it is recorded, which never changes its kind. */
  const cleaned = <E extends CanonicalEvent>(event: E, context?: RedactionContext): E =>
    inSession(() => redactEvent(event, redactor, context).event as E);

  const steps = stepsOf(state);
  /** Knows the steps that show what another one read of a sensitive file, by the order of all. */
  const withheld = new WithheldSteps(undefined, state.cwd);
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
  const isSensitive = (path: string): boolean =>
    inSession(() => isSensitivePath(path)) || movedOut.has(path);
  for (const { result } of steps)
    for (const { path, movedFrom } of changesIn(result))
      if (movedFrom && isSensitive(movedFrom)) movedOut.add(path);

  return {
    isSensitive,
    text: (text: string | undefined): string => (text ? redactor.redact(text).text : ''),
    lines: (lines: string[]): string[] => redactor.redactLines(lines).lines,
    request: (prompt: string): string =>
      cleaned({ ...envelope, kind: 'turn.started', prompt }).prompt,
    call: ({ callId, toolName, input }: Activity, title: string) =>
      cleaned({ ...envelope, kind: 'tool.called', callId, toolName, title, input }),
    command: (command: string): string => {
      const input = { kind: 'command', command } as const;
      const own = { callId: '', toolName: '', title: '' };
      const clean = cleaned({ ...envelope, ...own, kind: 'tool.called', input }).input;
      return clean.kind === 'command' ? clean.command : '';
    },
    /**
     * Whether what a step printed can be kept. Else nobody can say that it holds nothing of a
     * sensitive file. Only the whole command tells that. Of a long one the state holds the beginning,
     * and a result can come without its call.
     */
    canPrint: (step: Activity | undefined): step is Activity =>
      step !== undefined &&
      !step.reading &&
      step.callFidelity !== 0 &&
      !withheld.has(step.callId, step.toolName, step.input),
    output: ({ callId, toolName, input }: Activity, text: string): string => {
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
 * A text however it is set: an account has marks and line ends where its sentences have none. One
 * without any letter is as it is, or it would stand in each account.
 */
const lettersOf = (text: string): string => text.replace(/[^\p{L}\p{N}\p{So}]+/gu, '') || text;

/**
 * The texts of each section, the newest first. They come one by one, so that the cleaning stops where
 * the room ends.
 */
function textsOf(
  state: RunState,
  /** Of what is read now, something is recorded that is not among the texts. */
  isMissing: () => void,
): Record<Section, () => Iterable<string>> {
  const clean = cleanerOf(state);
  const turns = state.turns.toReversed();
  const files = Object.values(state.files).sort((a, b) => b.lastChangeSeq - a.lastChangeSeq);
  const steps = stepsOf(state).toReversed();
  const helpers = Object.values(state.subagents).reverse();
  const stepOf = (callId: string) => ownEntry(state.activities, callId);
  // A state of an older Salidium knows only the newest one. What a step waits for is what it was given.
  const waits = (state.waits ?? (state.waiting ? [state.waiting] : [])).filter(
    ({ callId = '' }) => !stepOf(callId),
  );
  const turnById = new Map(turns.map((turn) => [turn.id, turn] as const));

  // Once more behind the marks: one in the middle of a secret keeps the rules from knowing it.
  const request = (text: string): string[] => shownRequest(clean.request(text)).map(clean.text);
  const answer = (text: string): string[] => shownAnswer(clean.text(text)).map(clean.text);
  /** For the texts that are shortened. A request or an answer that ends with that sign is whole. */
  const cut = (text = '', by: (text: string) => string = clean.text): string => {
    if (isCut(text)) isMissing();
    return cleanCut(text, by);
  };
  /** Codex gives the first 600 letters of a report without a sign. Some of them were its marks. */
  const report = (text = ''): string =>
    cut(state.provider === 'codex' && text.length > 480 && !isCut(text) ? `${text}${CUT}` : text);
  const printedBy = (step: Activity | undefined, text = ''): string => {
    if (!text) return '';
    return clean.canPrint(step) ? cleanCut(text, (whole) => clean.output(step, whole)) : '';
  };
  /** The end of what a failed check printed. The end of a long output begins inside of a word too. */
  const lastPrinted = ({ callId, failureExcerpt = '' }: Verification): string => {
    const step = stepOf(callId);
    const { result } = step ?? {};
    const isWhole = result?.kind === 'command' && result.outputChars <= failureExcerpt.length;
    return printedBy(step, isWhole ? failureExcerpt : failureExcerpt.replace(FIRST_WORD, ''));
  };

  const accounts = new Map<string, string>();
  /** Whether a sentence stands in the account that its agent gave at the end, which is kept whole. */
  const isInAccount = (said: string, turnId?: string, agentId?: string): boolean => {
    const key = agentId ?? turnId ?? '';
    let account = accounts.get(key);
    if (account === undefined) {
      const { lastMessage = '' } =
        (agentId ? ownEntry(state.subagents, agentId) : turnById.get(key)) ?? {};
      account = lettersOf(plainText(lastMessage));
      accounts.set(key, account);
    }
    return account.includes(lettersOf(said));
  };
  /** What an agent said beside that account. The state has sentences of it and not the whole. */
  function* saidBeside(claims: readonly Claim[]): Generator<string> {
    for (const { text, turnId, agentId } of claims) {
      if (isInAccount(text, turnId, agentId)) continue;
      isMissing();
      yield cut(text);
    }
  }

  let read = 0;
  /** The lines of the last change of a file, and the unchanged ones that stand between them. */
  function* linesOf({ path, lastHunks = [] }: FileState): Generator<[sign: string, line: string]> {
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
      for (const [i, line] of clean.lines(lines.map((line) => line.slice(1))).entries()) {
        const sign = lines[i]?.charAt(0) ?? '';
        // A line can also be a note that the file has no line end.
        if (!/[-+ ]/.test(sign)) continue;
        yield [sign, line.length > LONGEST_LINE ? `${line.slice(0, LONGEST_LINE)}${CUT}` : line];
      }
    }
  }

  return {
    *branch() {
      yield clean.text(state.worktree?.branch ?? state.gitBranch ?? state.git.branch);
    },
    *request() {
      for (const { prompt, added = [] } of turns) {
        for (const { text } of added.toReversed()) yield* request(text);
        yield* request(prompt);
      }
    },
    *answer() {
      const ends = Map.groupBy(
        state.claims.filter(({ phase, agentId }) => phase === 'final' && !agentId),
        ({ turnId }) => turnId,
      );
      for (const { id, lastMessage, latest, activityIds, endedAt, endInferred } of turns) {
        // Without a recorded end the newest message stands for the answer, and the state holds its
        // first line. Of a request that was stopped or that failed it was said on the way.
        if (!lastMessage && latest && (!endedAt || endInferred)) isMissing();
        yield* lastMessage ? answer(lastMessage) : [cut(latest)];
        // The program can end a request twice. The state keeps the later account, and of the one
        // before it the sentences.
        yield* saidBeside(ends.get(id) ?? []);
        for (const callId of activityIds.toReversed()) {
          const input = stepOf(callId)?.input;
          if (input?.kind === 'question') yield* input.questions.flatMap(answer);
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
      for (const { kind, summary } of waits)
        if (kind === 'permission') yield cut(summary.replace(/^Run: /, ''), clean.command);
      for (const step of steps) {
        const { input, reading, title } = step;
        if (input.kind === 'command') {
          yield reading ? cut(input.command, clean.command) : clean.command(input.command);
          yield cleanCut(input.description ?? '', clean.text);
        } else if (input.kind === 'other')
          yield cleanCut(title, (whole) => clean.call(step, whole).title);
        else for (const text of givenTo(clean.call(step, title).input)) yield text ?? '';
      }
      for (const { description, agentType } of helpers)
        yield cleanCut(description ?? agentType ?? '', clean.text);
    },
    *said() {
      for (const { text } of state.plan.items) yield* answer(text);
      yield* answer(state.plan.explanation ?? '');
      for (const { kind, summary, agentId } of waits)
        if (kind !== 'permission' && !isInAccount(summary, turns[0]?.id, agentId))
          yield cut(summary);
      const messages = Map.groupBy(state.claims, ({ eventId, id }) => eventId ?? id);
      for (const claims of [...messages.values()].reverse()) yield* saidBeside(claims);
      // No sentence is held of a message that is only a title, a table or code. Of the first and the
      // newest one of a request the state holds the first line.
      const sentences = Map.groupBy(state.claims, ({ turnId }) => turnId);
      for (const { id, headline, latest } of turns) {
        const kept = lettersOf((sentences.get(id) ?? []).map(({ text }) => text).join(' '));
        for (const line of [latest, headline]) {
          if (line && !isInAccount(line, id) && !kept.includes(lettersOf(line))) yield cut(line);
        }
      }
    },
    *line() {
      // The page shows them too, but a person rather remembers what was changed.
      const unchanged: string[] = [];
      for (const file of files) {
        for (const [sign, line] of linesOf(file)) {
          if (sign === ' ') unchanged.push(line);
          else yield line;
        }
      }
      yield* unchanged;
    },
    *printed() {
      // What went wrong first, then what other agents reported, then all the rest.
      for (const { error } of turns) yield clean.text(error);
      for (const check of state.verifications.toReversed()) yield lastPrinted(check);
      for (const { lastMessage } of helpers) yield report(lastMessage);
      for (const { sha } of state.git.commits.toReversed()) yield sha;
      for (const step of steps) yield printedBy(step, step.errorExcerpt ?? printedIn(step.result));
    },
  };
}
