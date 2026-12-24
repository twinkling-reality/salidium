import { explainRun, openFailures, type SessionView, type VerificationRow } from '@salidium/core';

/**
 * The mark a check's outcome is drawn as, in one place.
 *
 * There were three copies, and two of them were wrong in the same way: `partial` had no mark and
 * fell through to `?`, which is also `unknown` — so the outcome that means "the output and the exit
 * code disagree" was drawn identically to the one that means "nothing came back". The report's own
 * copy was fixed when that was noticed; the Checks panel and the flow diagram were not, because
 * nothing could see them. No fixture in this repository produced a `partial` outcome, so the two
 * remaining copies had never once been asked to draw one.
 *
 * A shared map is not a tidiness argument here. It is the thing that makes "fixed when noticed"
 * mean fixed everywhere, rather than fixed wherever the person who noticed happened to be reading.
 *
 * The word is not shared, deliberately: the report names a run that has finished ("passed") and the
 * Checks panel names what a kind of check says now ("passing"), and those are different tenses
 * about different things.
 */
const OUTCOME_GLYPH: Record<string, string> = {
  pass: '✓',
  fail: '✕',
  partial: '◐',
  unknown: '?',
};

/** The mark for an outcome, falling back to the one that means nothing was established. */
export function outcomeGlyph(outcome: string): string {
  return OUTCOME_GLYPH[outcome] ?? '?';
}

/** What the runs together leave open, or undefined when one of them ran everything. */
export function limitOfScope(
  runs: ReadonlyArray<Pick<VerificationRow, 'scope' | 'caveats'>>,
): 'part only' | 'coverage not known' | undefined {
  if (runs.some((run) => run.scope !== 'partial')) return undefined;
  return runs.some((run) => run.caveats.includes('scope-unknown'))
    ? 'coverage not known'
    : 'part only';
}

/**
 * What stands beside the name of a check: how many passed, and whether it ran a part only. A part
 * that passed says nothing about the rest, so no row may show it like a full run.
 */
export function checkResult(
  run: Pick<VerificationRow, 'counts' | 'scope' | 'caveats'>,
  uncounted?: string,
): string | undefined {
  const counts = run.counts;
  const result = counts?.total !== undefined ? `${counts.passed ?? 0}/${counts.total}` : uncounted;
  return [result, limitOfScope([run])].filter(Boolean).join(' · ') || undefined;
}

/** The sentence under a `checkResult`, without what that result already says. */
export function noteUnderResult(
  run: Pick<VerificationRow, 'caveats' | 'note' | 'outcome' | 'runner'>,
): string | undefined {
  const caveats = run.caveats.filter((one) => one !== 'scope-partial' && one !== 'scope-unknown');
  return caveats.length === run.caveats.length ? run.note : explainRun({ ...run, caveats });
}

/** Each kind of check, as a person says it. */
const CHECK_NAMES: Record<string, string> = {
  test: 'tests',
  typecheck: 'typecheck',
  build: 'build',
  lint: 'lint',
};

/** The checks whose last run failed, in words, for every place that prints a coverage. */
export function stillFailing(view: Pick<SessionView, 'verified'>): string | undefined {
  const open = openFailures(view.verified.runs);
  const fails = new Set(open.filter((run) => !run.stale).map((run) => run.method));
  // Files changed since these ran, so nobody knows whether they fail still.
  const failed = new Set(open.map((run) => run.method).filter((method) => !fails.has(method)));
  const said = (methods: Set<string>, one: string, many: string) => {
    const names = [...methods].map((method) => CHECK_NAMES[method] ?? `${method} check`);
    const last = names.pop();
    if (last === undefined) return undefined;
    const all = names.length > 0 ? `${names.join(', ')} and ${last}` : last;
    return `The ${all} ${names.length > 0 || last === CHECK_NAMES.test ? many : one}.`;
  };
  return (
    [
      said(fails, 'is still failing', 'are still failing'),
      said(failed, 'failed the last time it ran', 'failed the last time they ran'),
    ]
      .filter(Boolean)
      .join(' ') || undefined
  );
}

export const STATIC_CHECK_TITLE =
  'Static check passed (typecheck/build) · no test run is recorded after the edit';

export function fileVerificationBadge(file: {
  verifiedAfter: boolean;
  verificationLevel?: 'test' | 'static-check' | 'none';
  aside?: true;
}): {
  glyph: '✓' | '◇' | '?' | '';
  kind: 'test' | 'static-check' | 'none';
  statusClass: 'is-ok' | 'is-static' | 'is-warn' | 'is-aside';
  title?: string;
} {
  if (file.verificationLevel === 'static-check') {
    return {
      glyph: '◇',
      kind: 'static-check',
      statusClass: 'is-static',
      title: STATIC_CHECK_TITLE,
    };
  }
  if (file.verificationLevel === 'test' || (file.verifiedAfter && !file.verificationLevel)) {
    return {
      glyph: '✓',
      kind: 'test',
      statusClass: 'is-ok',
    };
  }
  // Only a command names it, beside files with a record: no check has to cover it.
  if (file.aside) return { glyph: '', kind: 'none', statusClass: 'is-aside' };
  return {
    glyph: '?',
    kind: 'none',
    statusClass: 'is-warn',
  };
}
