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

export const STATIC_CHECK_TITLE =
  'Static check passed (typecheck/build) · no test suite ran after edit';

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
