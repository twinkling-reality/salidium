import {
  type CanvasViewAlgebraResult,
  type CompiledSteeringBrief,
  clip,
  deltaCountsText,
  failingCheckText,
  lastExchange,
  lineDelta,
  type SessionDeltaSummary,
  type SessionView,
} from '@salidium/core';
import type { CanvasBriefSpec, SessionPage } from '@salidium/protocol';

/**
 * How a text is laid out on a terminal, and the short report of `--brief`. What `salidium show`
 * prints without it stands in `pageText.ts`.
 *
 * Box-drawing characters are used deliberately: this is the one place where the layout is fixed
 * width, so a drawn box is exact rather than approximate. Everything wraps to `width`, defaulting
 * to the terminal's own columns.
 */

const H = '─';

/**
 * Control characters, stripped at the one boundary that interprets them.
 *
 * Everything this renderer prints was written by an agent, or read somewhere by an agent and
 * repeated. A terminal acts on an escape sequence where a browser shows it inertly, so one in a
 * plan item repaints the lines above it, and the lines above it are the ones saying whether the
 * checks passed. It also breaks the boxes outright: `wrap` and `padEnd` count an escape sequence
 * as the several characters it occupies and none of the columns it draws in.
 *
 * The newline goes with the rest, and that is the point rather than an oversight: several of these
 * lines are pushed whole instead of through `wrap` — a plan item is one — so a newline inside one
 * becomes a line of its own in the output, free of any prefix or box, and able to read as anything
 * at all, including a passing check. `wrap` splits its paragraphs before cleaning them, so real
 * multi-line text still wraps. They become spaces rather than nothing, so a word is not joined to
 * its neighbour. Nothing is stripped at ingest: the stored event stays exactly what the provider
 * wrote, so `record` still shows a reader the real bytes.
 *
 * Characters that turn the direction of text go too: they can make a line read backwards.
 */
const CONTROL = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu;

/** One line of text from a session, safe to print on a terminal. */
export function plainLine(text: string): string {
  return text.replace(CONTROL, ' ');
}

/**
 * Text with several lines, such as code of a repository, safe to print on a terminal. What a
 * terminal would act on is spelled out, so a reader sees that it is there. JSON means the same
 * with that spelling, so an answer in JSON can go through here too.
 */
export function plainText(text: string): string {
  return text
    .replaceAll('\r\n', '\n')
    .replace(CONTROL, (sign) =>
      sign === '\n' || sign === '\t'
        ? sign
        : `\\u${sign.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

/** Letters and signs that a terminal draws two columns wide. */
const WIDE =
  /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303e\uff01-\uff60\uffe0-\uffe6\p{Emoji_Presentation}]/u;
const NONE = /[\p{Mn}\p{Me}\p{Cf}]/u;
const ASCII = /^[ -~]*$/;

/** So many columns a text takes on a terminal. */
export function columns(text: string): number {
  if (ASCII.test(text)) return text.length;
  let n = 0;
  for (const c of text) n += NONE.test(c) ? 0 : WIDE.test(c) ? 2 : 1;
  return n;
}

/** Splits a text into parts of at most so many columns, and no letter in two. */
export function chunks(text: string, width: number): string[] {
  const out: string[] = [];
  let part = '';
  let used = 0;
  for (const c of text) {
    const w = columns(c);
    if (used + w > width) {
      out.push(part);
      part = '';
      used = 0;
    }
    part += c;
    used += w;
  }
  return [...out, part];
}

/**
 * Word wrap that also hard-breaks a token longer than the line. Without that a single long path
 * runs straight through the right-hand border and the box stops being a box.
 */
function wrap(raw: string, width: number): string[] {
  const out: string[] = [];
  const push = (line: string) => out.push(...chunks(line, width));
  for (const paragraph of raw.split('\n')) {
    let line = '';
    for (const word of plainLine(paragraph).split(/\s+/).filter(Boolean)) {
      if (line.length === 0) line = word;
      else if (columns(line) + 1 + columns(word) <= width) line += ` ${word}`;
      else {
        push(line);
        line = word;
      }
    }
    push(line);
  }
  return out.length > 0 ? out : [''];
}

/** Keeps the lines of a text as they were written. Only one that is too long is wrapped, indented. */
function asWritten(text: string, width: number): string[] {
  return text.split('\n').flatMap((raw) => {
    const line = plainLine(raw.replace(/\t/g, '    ')).trimEnd();
    if (columns(line) <= width) return [line];
    const indent = /^ */.exec(line)?.[0].slice(0, width >> 1) ?? '';
    return wrap(line, width - indent.length).map((part) => indent + part);
  });
}

/** A titled box. The title sits in the top rule, so it costs no extra line. */
function box(title: string, body: string[], width: number, lay = wrap): string[] {
  const inner = width - 4;
  const head = `┌─ ${title} ${H.repeat(Math.max(0, width - title.length - 5))}┐`;
  const lines = body.flatMap((l) => lay(l, inner));
  return [
    head,
    ...lines.map((l) => `│ ${l}${' '.repeat(Math.max(0, inner - columns(l)))} │`),
    `└${H.repeat(width - 2)}┘`,
  ];
}

/** A vertical chain, drawn the way a terminal can draw it. */
function chain(items: string[], width: number): string[] {
  const out: string[] = [];
  items.forEach((text, i) => {
    if (i > 0) {
      out.push('       │');
      out.push('       v');
    }
    for (const l of wrap(text, width - 8)) out.push(`  ${l}`);
  });
  return out;
}

/** What a model wrote about a session, in the state of it and in a page alike. */
type Explanation = Pick<SessionPage['written'], 'what' | 'why' | 'how' | 'approachChange'>;

interface ExplainedWords {
  /** Who wrote it. It stands before anything else. */
  top: string[];
  /** The time of which it speaks. */
  now: string;
  /** Over the approach that was given up, and over the one that took its place. */
  approach?: { dropped: string; chosen: string };
}

/** The generated explanation, in a box of its own. */
export function explained(
  ex: Explanation,
  { top, now, approach }: ExplainedWords,
  width: number,
): string[] {
  const { what, why, how } = ex;
  const body: string[] = [...top];
  if (what) body.push('', what.summary);
  if (what?.currently) body.push('', `${now}: ${what.currently}`);

  if (why && (why.lanes.length > 0 || why.chain.length > 0)) {
    body.push('', 'WHY');
    for (const lane of why.lanes) {
      body.push(`  ${lane.title}`);
      for (const s of lane.steps) body.push(`    · ${s}`);
    }
    // The lanes converge on the trunk; in a fixed-width box that junction is a rule, not a bus.
    if (why.lanes.length > 1 && why.chain.length > 0) body.push(`  ${H.repeat(width - 8)}`);
    body.push(...chain(why.chain, width));
  }

  if (how && how.steps.length > 0) {
    body.push('', 'HOW');
    if (how.root) body.push(`  ${how.root}`);
    how.steps.forEach((s, i) => {
      body.push(`  ${i === how.steps.length - 1 ? '└' : '├'} ${s}`);
    });
  }

  const ac = ex.approachChange;
  if (ac) {
    body.push('', 'APPROACH CHANGED');
    body.push(`  ${approach?.dropped ?? 'Was'}: ${ac.from}`);
    for (const s of ac.fromSteps) body.push(`    · ${s}`);
    if (!approach) body.push('    ✕');
    if (ac.why) body.push(`  ${ac.why}`);
    body.push(`  ${approach?.chosen ?? 'Now'}: ${ac.to}`);
    for (const s of ac.toSteps) body.push(`    · ${s}`);
    if (!approach) body.push('    ✓');
  }
  return box('EXPLAINED', body, width);
}

/** What happened after an explanation was written, when that can make it untrue. */
function writtenBefore(
  view: SessionView,
  ex: NonNullable<SessionView['explained']>,
): string | undefined {
  const edited = view.changes.files.filter((f) => (f.lastChangeSeq ?? 0) > ex.basedOnSeq).length;
  if (edited > 0)
    return `Out of date: ${edited} ${edited === 1 ? 'file' : 'files'} changed after it was written.`;
  return view.verified.runs.some((run) => (run.seq ?? 0) > ex.basedOnSeq)
    ? 'Out of date: a check ran after it was written.'
    : undefined;
}

/** The explanation as the short report prints it: beside what was recorded since. */
function explainedInBrief(view: SessionView, width: number): string[] {
  const { explained: ex } = view;
  if (!ex) return [];
  const older = writtenBefore(view, ex);
  const top = [`Written by ${ex.model} from the evidence below, not observed.`];
  if (older) top.push(older);
  return [...explained(ex, { top, now: older ? 'When it was written' : 'Now' }, width), ''];
}

export interface RenderOptions {
  width?: number;
  project: string;
  agent: string;
  status: string;
}

/** Between 48 and 100 columns, as wide as the terminal. A file gets 80. */
export const widthOf = (asked: number | undefined): number =>
  Math.min(Math.max(asked || process.stdout.columns || 80, 48), 100);

/** The same sentence as the web, first, because it is what a reader acts on. */
function verdictLines(view: SessionView, width: number): string[] {
  const { verdict } = view;
  const { glance } = view.changes;
  const sign = verdict.tone === 'pass' ? '✓ ' : verdict.tone === 'fail' ? '✕ ' : '';
  return [
    ...wrap(`${sign}${verdict.headline}`, width),
    ...(verdict.because ? wrap(verdict.because, width) : []),
    ...(verdict.headline.startsWith(glance) ? [] : wrap(glance, width)),
  ];
}

export interface BriefPayload {
  sessionId: string;
  brief: CanvasBriefSpec;
  delta?: SessionDeltaSummary | null;
  viewAlgebra?: CanvasViewAlgebraResult | null;
  steering?: CompiledSteeringBrief | null;
}

const DRIFT_WORDS: Record<
  Exclude<SessionDeltaSummary['activeFiles'][number]['drift'], 'regressed'>,
  string
> = {
  invalidated: 'changed after a full check passed',
  'newly-proven': 'checked',
  'blast-expanded': 'not checked, and unchanged files import it',
  // Also a document, so this does not sound like something left to do.
  'newly-touched': 'changed, and no check covers it',
  unchanged: 'not changed',
};

/** What a person asked. A long request would push all the rest off the screen. */
function requestLines(title: string, text: string, width: number): string[] {
  const most = 300;
  if (text.replace(/\s+/g, ' ').trim().length <= most) return box(title, [text], width, asWritten);
  return [
    ...box(title, [clip(text, most)], width),
    ...wrap(
      `The ${text.includes('chars omitted by Salidium') ? 'page shows more of the request' : 'whole request is on the page'}: npx salidium open`,
      width,
    ),
  ];
}

/** What the person asked for last, and what the agent answered last, whole as on the page. */
function exchangeLines(view: SessionView, width: number): string[] {
  const { request, answer } = lastExchange(view);
  const { whatNow } = view.report;
  const out: string[] = [];
  if (request) out.push(...requestLines('LAST REQUEST', request.text, width), '');
  if (request && (!answer || answer.earlier)) {
    const yet = view.strip.status === 'working' ? ' yet' : '';
    out.push(...wrap(`No answer to this request is recorded${yet}.`, width));
    if (whatNow?.author === 'agent') out.push(...wrap(`Latest update: ${whatNow.text}`, width));
    out.push('');
  }
  const title = answer?.earlier ? 'ANSWER TO AN EARLIER REQUEST' : 'LAST ANSWER';
  if (answer) out.push(...box(title, [answer.text], width, asWritten), '');
  return out;
}

export function renderBriefReport(
  view: SessionView,
  payload: BriefPayload,
  opts: RenderOptions,
): string {
  const width = widthOf(opts.width);
  const out: string[] = [];

  out.push('SALIDIUM BRIEF');
  out.push(`Project:   ${opts.project}`);
  out.push(`Agent:     ${opts.agent}`);
  out.push(`Status:    ${opts.status}`);
  out.push('');

  out.push(...verdictLines(view, width), '');
  out.push(...explainedInBrief(view, width));
  out.push(...exchangeLines(view, width));

  if (payload.delta) {
    const d = payload.delta;
    const counted = deltaCountsText(d);
    const deltaLines: string[] = [counted ? `${d.label}: ${counted}` : d.label];
    for (const entry of d.activeFiles.slice(0, 8)) {
      const lines = lineDelta(entry);
      const words = entry.drift === 'regressed' ? failingCheckText(d) : DRIFT_WORDS[entry.drift];
      deltaLines.push(`· ${entry.path}${lines ? ` (${lines})` : ''}: ${words}`);
    }
    out.push(...box('WHAT CHANGED', deltaLines, width), '');
  }

  if (payload.viewAlgebra) {
    const va = payload.viewAlgebra;
    const vaLines: string[] = [va.summaryText];
    for (const fp of va.matchedFilePaths.slice(0, 6)) {
      vaLines.push(`· edited: ${fp}`);
    }
    for (const cp of va.matchedCallerPaths.slice(0, 6)) {
      vaLines.push(`· caller: ${cp}`);
    }
    out.push(...box('MATCHING FILES', vaLines, width), '');
  }

  if (payload.steering) {
    const st = payload.steering;
    out.push(...box('WHAT TO DO NEXT', st.markdown.split('\n'), width), '');
  }

  return `${out.map(plainLine).join('\n')}\n`;
}
