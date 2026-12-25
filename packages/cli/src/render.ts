import {
  type CanvasViewAlgebraResult,
  type CompiledSteeringBrief,
  clip,
  deltaCountsText,
  failingCheckText,
  lastExchange,
  lineDelta,
  openFailures,
  pathBelow,
  type ReportView,
  type SessionDeltaSummary,
  type SessionView,
} from '@salidium/core';
import type { CanvasBriefSpec } from '@salidium/protocol';

/**
 * The terminal rendering of the same report the UI draws. Both read one `SessionView`, so the
 * two surfaces cannot drift: if a fact is missing here it is missing there too.
 *
 * Box-drawing characters are used deliberately — this is the one place where the layout is fixed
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

/** Letters and signs that a terminal draws two columns wide. */
const WIDE =
  /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303e\uff01-\uff60\uffe0-\uffe6\p{Emoji_Presentation}]/u;
const NONE = /[\p{Mn}\p{Me}\p{Cf}]/u;
const ASCII = /^[ -~]*$/;

function columns(text: string): number {
  if (ASCII.test(text)) return text.length;
  let n = 0;
  for (const c of text) n += NONE.test(c) ? 0 : WIDE.test(c) ? 2 : 1;
  return n;
}

/** Splits a text into parts of at most so many columns, and no letter in two. */
function chunks(text: string, width: number): string[] {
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

/**
 * The generated explanation. The web makes this the page, so the terminal leads with it too —
 * otherwise the two renderings disagree about what the session is *about*, which is exactly the
 * drift one shared `SessionView` exists to prevent.
 *
 * It says who wrote it before it says anything else, and it contributes nothing to VERIFIED, LEFT
 * or REVIEW below.
 */
function explained(view: SessionView, ex: Explanation, width: number): string[] {
  const body: string[] = [`Written by ${ex.model} from the evidence below, not observed.`];
  const older = writtenBefore(view, ex);
  if (older) body.push(older);
  body.push('', ex.what.summary);
  if (ex.what.currently)
    body.push('', `${older ? 'When it was written' : 'Now'}: ${ex.what.currently}`);

  if (ex.why.lanes.length > 0 || ex.why.chain.length > 0) {
    body.push('', 'WHY');
    for (const lane of ex.why.lanes) {
      body.push(`  ${lane.title}`);
      for (const s of lane.steps) body.push(`    · ${s}`);
    }
    // The lanes converge on the trunk; in a fixed-width box that junction is a rule, not a bus.
    if (ex.why.lanes.length > 1 && ex.why.chain.length > 0) body.push(`  ${H.repeat(width - 8)}`);
    body.push(...chain(ex.why.chain, width));
  }

  if (ex.how.steps.length > 0) {
    body.push('', 'HOW');
    if (ex.how.root) body.push(`  ${ex.how.root}`);
    ex.how.steps.forEach((s, i) => {
      body.push(`  ${i === ex.how.steps.length - 1 ? '└' : '├'} ${s}`);
    });
  }

  const ac = ex.approachChange;
  if (ac) {
    body.push('', 'APPROACH CHANGED');
    body.push(`  Was: ${ac.from}`);
    for (const s of ac.fromSteps) body.push(`    · ${s}`);
    body.push('    ✕');
    if (ac.why) body.push(`  ${ac.why}`);
    body.push(`  Now: ${ac.to}`);
    for (const s of ac.toSteps) body.push(`    · ${s}`);
    body.push('    ✓');
  }
  return box('EXPLAINED', body, width);
}

/** The folder a check ran in, when it is not the whole project: it says nothing about the rest. */
function place(folder: string | null | undefined, cwd: string | undefined): string {
  const below = folder && cwd ? pathBelow(cwd, folder) : '';
  return below ? ` in ${below}` : '';
}

/** What happened after an explanation was written, when that can make it untrue. */
function writtenBefore(view: SessionView, ex: Explanation): string | undefined {
  const edited = view.changes.files.filter((f) => (f.lastChangeSeq ?? 0) > ex.basedOnSeq).length;
  if (edited > 0)
    return `Out of date: ${edited} ${edited === 1 ? 'file' : 'files'} changed after it was written.`;
  return view.verified.runs.some((run) => (run.seq ?? 0) > ex.basedOnSeq)
    ? 'Out of date: a check ran after it was written.'
    : undefined;
}

function duration(ms: number | undefined): string {
  if (ms === undefined) return 'unknown';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

type Explanation = NonNullable<SessionView['explained']>;

function mark(outcome: string): string {
  return outcome === 'pass' ? '✓' : outcome === 'fail' ? '✕' : outcome === 'partial' ? '◐' : '?';
}

export interface RenderOptions {
  width?: number;
  /** 0 = summary, 1 = detail, 2 = source. Matches the UI's one control. */
  detail?: 0 | 1 | 2;
  project: string;
  agent: string;
  status: string;
  /** Project root, so paths can be shown relative to it. */
  cwd?: string;
}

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

export function renderReport(view: SessionView, opts: RenderOptions): string {
  const width = Math.min(Math.max(opts.width ?? process.stdout.columns ?? 80, 48), 100);
  const detail = opts.detail ?? 1;
  const r: ReportView = view.report;
  const out: string[] = [];

  out.push('SALIDIUM');
  out.push(`Project:  ${opts.project}`);
  out.push(`Agent:    ${opts.agent}`);
  // From the first to the last event. Breaks are in it, so it is no time spent working.
  out.push(`Span:     ${duration(r.runtimeMs)}`);
  out.push(`Status:   ${opts.status}`);
  out.push('');

  out.push(...verdictLines(view, width), '');

  if (view.explained) out.push(...explained(view, view.explained, width), '');

  /*
   * The agent's own account used to be three boxes here — What, Why, How — relaying its narration
   * as prose. Every part of it was already carried better: the findings by the explanation's Why,
   * the steps by the run history, the files by churn, the plan by Left. What the boxes added was
   * the raw chat message laid out as a report, which is the one thing this tool exists to spare a
   * reader. The exact words remain reachable through the records. Only the ask survives, because
   * nothing else on the page states it.
   */
  if (r.ask) {
    // The beginning. `--brief` shows it whole.
    out.push(...requestLines('ASKED', r.ask.text, width), '');
  }

  out.push('VERIFIED');
  if (view.verified.summary.length === 0) out.push('  No checks observed.');
  // One line per kind of check, and one for each other folder in which it still fails.
  const listed = new Set(view.verified.summary.map((run) => run.id));
  const failing = openFailures(view.verified.runs)
    .filter((run) => !listed.has(run.id))
    .map((run) => ({ ...run, laterUnreadable: 0 }));
  for (const v of [...failing, ...view.verified.summary]) {
    const counts =
      v.counts?.total !== undefined ? ` ${v.counts.passed ?? 0} / ${v.counts.total}` : '';
    const derived = detail > 1 && v.epistemic === 'inferred' ? '  (derived)' : '';
    // Same rule as the web: an outcome that is not the newest one says so beside itself.
    const notLatest = v.laterUnreadable > 0 ? '  (not the latest run)' : '';
    // A pass that does not cover the code of now gets no tick.
    const old = v.outcome === 'pass' && v.stale;
    const limited = v.outcome === 'pass' && v.scope === 'partial';
    const unknown = limited && v.caveats.includes('scope-unknown');
    const part = limited ? `  (${unknown ? 'coverage not known' : 'a part only'})` : '';
    const before = v.stale ? `  (${old ? 'passed ' : ''}before the latest changes)` : '';
    const unseen = v.outcome === 'unknown' ? '  (result not seen)' : '';
    out.push(
      `${old ? '?' : mark(v.outcome)} ${v.method}${place(v.folder, opts.cwd)}${counts}${part}${before}${unseen}${notLatest}${derived}`,
    );
  }
  out.push('');

  out.push('LEFT');
  if (view.left.items.length === 0) out.push('  Nothing recorded.');
  for (const i of detail === 0 ? view.left.items.slice(0, 3) : view.left.items)
    out.push(`${i.status === 'failing' ? '✕' : i.status === 'in_progress' ? '▸' : '○'} ${i.text}`);
  out.push('');

  /*
   * One line per rule, not per occurrence, exactly as the web draws it: a run that clears a cache
   * before each of twenty test runs is one thing to know, and twenty identical lines is a wall
   * that costs the reader the rest of the section. The occurrences print underneath at Records
   * depth, folded so an identical command is stated once with a count.
   */
  const attention = view.review.groups.filter((g) => g.severity !== 'info');
  out.push('REVIEW');
  if (attention.length === 0)
    out.push(
      view.verdict.tone === 'fail' || view.verdict.tone === 'attention'
        ? '  No other warnings.'
        : '  Nothing needs you.',
    );
  for (const g of attention) {
    const distinct = g.items.length < g.occurrences ? `, ${g.items.length} distinct` : '';
    const count = g.occurrences > 1 ? `  (${g.occurrences}${distinct})` : '';
    const head = g.occurrences === 1 ? (g.items[0]?.summary ?? g.label) : g.label;
    for (const l of wrap(`⚠ ${head}${count}`, width)) out.push(l);
    // Indented after wrapping, not before: `wrap` splits on whitespace and rejoins with single
    // spaces, so a leading indent written into the text is the first thing it discards.
    if (detail > 1 && g.occurrences > 1)
      for (const i of g.items)
        for (const l of wrap(
          `${i.instance ?? i.label}${i.repeats > 1 ? `  ×${i.repeats}` : ''}`,
          width - 4,
        ))
          out.push(`    ${l}`);
  }

  // Every line, whether it went through `wrap` or was pushed whole.
  return `${out.map(plainLine).join('\n')}\n`;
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
  const width = Math.min(Math.max(opts.width ?? process.stdout.columns ?? 80, 48), 100);
  const out: string[] = [];

  out.push('SALIDIUM BRIEF');
  out.push(`Project:   ${opts.project}`);
  out.push(`Agent:     ${opts.agent}`);
  out.push(`Status:    ${opts.status}`);
  out.push('');

  out.push(...verdictLines(view, width), '');
  if (view.explained) out.push(...explained(view, view.explained, width), '');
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
