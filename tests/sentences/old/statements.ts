import type { Kind } from './session.ts';
import { type ChangedFile, type Run, Truth } from './truth.ts';

/*
 * The sentences that Salidium makes about checks and changed files, each with the condition that
 * has to hold. `read.ts` says how a text gets here. In a form, `@N` is a number, `@L` the short name
 * of one or more checks and `@F` a list of files.
 */

/**
 * `falseGood`: it says passed, checked or covered, or names fewer files than changed, and that is
 * not so. `falseBad`: it says failed or unchecked, and that is not so. `lucky`: true here, but the
 * same record could mean the opposite. `tooCareful`: it says not known, though the record shows it.
 * `disagree`: it counts other files than the verdict does.
 */
export type Group = 'falseGood' | 'falseBad' | 'lucky' | 'tooCareful' | 'disagree';
export interface Fault {
  group: Group;
  why: string;
  /** Not a fault in a text that names all of these files. */
  unless?: string[];
}
export type Verdict = Fault | undefined;

const fault =
  (group: Group) =>
  (holds: boolean, why: string): Verdict =>
    holds ? undefined : { group, why };
const good = fault('falseGood');
const bad = fault('falseBad');
const careful = fault('tooCareful');
const all = (...verdicts: Verdict[]): Verdict => verdicts.find(Boolean);

const same = (a: Kind, b: string) =>
  ({ test: 'test', typecheck: 'type', build: 'build', lint: 'lint' })[a] === b.slice(0, 4).trim() ||
  a === b;
/** The last run of a kind that showed a result. */
const lastOf = (t: Truth, kind: string) =>
  t.runs.findLast((run) => same(run.check.kind, kind) && run.shows !== 'nothing');
const plural = (n: string | undefined) => Number(n ?? 0);

/* What the numbers and the lists of a sentence say. */

const NOT_ALL = 'a file is called checked that no check covers';
const LEAVES_OUT = 'leaves out a file that changed and that no check covers';
/** Rule: a file that need not be checked may be left out of a number when the text names it. */
function fewer(t: Truth): Fault {
  const aside = t.changed.filter((file) => !t.needsCheck(file) && t.covering(file).length === 0);
  const why = 'counts fewer files than the first line of the report';
  if (aside.length === 0) return { group: 'disagree', why };
  return { group: 'disagree', why, unless: aside.map((file) => file.name) };
}
/** `n` files changed, or with `least` that many at least. */
function changed(t: Truth, n: string | undefined, least?: string): Verdict {
  const said = Number(n);
  const known = t.changed.filter((file) => file.recorded >= 0);
  if (/at least/i.test(least ?? '') && said < known.length) return fewer(t);
  return all(
    bad(said <= Math.max(known.length, t.changed.length), 'more files than changed'),
    good(least !== undefined || said >= t.changed.length, 'fewer files than changed'),
    careful(
      !/at least/i.test(least ?? '') || t.unread.length > 0 || known.some((file) => file.named),
      'at least, though every change is recorded',
    ),
  );
}
/** `k` of `n` files are checked. */
function outOf(t: Truth, n: string | undefined, k?: string, atLeast?: string): Verdict {
  if (atLeast) return changed(t, n, atLeast);
  const said = Number(n);
  const least = t.changed.filter((file) => t.needsCheck(file)).length;
  if (said >= t.changed.length || said < least || t.changed.some((file) => file.recorded < 0))
    return changed(t, n);
  const left = fewer(t);
  if (k !== n || !left.unless) return left;
  return { ...left, group: 'falseGood', why: LEAVES_OUT };
}
/** `n` files are not covered. */
function open(t: Truth, n: string | undefined, left = t.unchecked): Verdict {
  const said = Number(n);
  const most = t.changed.filter(
    (file) => (file.recorded < 0 ? t.covering(file) : t.shownCovering(file)).length === 0,
  );
  return all(
    good(said >= left.length, 'fewer unchecked files than there are'),
    bad(said <= most.length, 'more unchecked files than there are'),
  );
}
/** `n` files changed since a check covered them, whether or not one failed since. */
const since = (t: Truth, n: string | undefined) => open(t, n, t.uncovered);
/** A check covers `n` of these files, and none that failed later takes that back. */
function checked(t: Truth, files: ChangedFile[], n: number, why: string): Verdict {
  const passed = files.filter((file) => t.runs.some((run) => t.covers(run, file)));
  return all(
    good(n <= passed.length, why),
    good(
      n <= passed.filter((file) => t.covering(file).length > 0).length,
      'leaves out that a check of the file failed later',
    ),
  );
}
/** `n` files are covered. */
function covered(t: Truth, n: string | undefined): Verdict {
  const said = Number(n);
  return all(
    checked(t, t.changed, said, 'more checked files than there are'),
    bad(
      said >=
        t.changed.filter((file) => t.needsCheck(file) && t.shownCovering(file).length > 0).length,
      'fewer checked files than there are',
    ),
  );
}
const listed = (t: Truth, names: string | undefined) =>
  [...(names ?? '').matchAll(/\{(\w+)\}/g)].flatMap(([, name]) => t.file(name ?? '') ?? []);
const isChecked = (t: Truth, name: string | undefined) => {
  const files = listed(t, `{${name}}`);
  return checked(t, files, files.length, 'no check covers the file');
};
/** The runs that a short name stands for, or every run where the sentence names none. */
const runs = (t: Truth, steps: string | undefined) => {
  const named = steps?.split(',');
  return t.runs.filter((run) => named?.includes(String(run.step)) ?? true);
};
/** Each file of a list has no covering check. */
const notCovered = (t: Truth, names: string | undefined) =>
  bad(
    listed(t, names).every((file) => t.shownCovering(file).length === 0),
    'a file is called unchecked that is checked',
  );
const failing = (t: Truth, n?: string) => {
  const most = new Set(t.failures.map((run) => run.name)).size;
  const least = new Set(t.failures.map((run) => run.check.kind)).size;
  if (n === undefined) return bad(most > 0, 'no check is failing');
  return all(
    bad(Number(n) <= most, 'more failing checks than there are'),
    good(Number(n) >= least, 'fewer failing checks than there are'),
  );
};
/** Each of these files is checked. Rule: one that need not be may be left out when it is named. */
function allChecked(t: Truth, files: ChangedFile[]): Verdict {
  const left = files.filter((file) => t.covering(file).length === 0);
  if (left.some((file) => t.needsCheck(file))) return good(false, 'a file is not checked');
  if (left.length === 0) return undefined;
  return { group: 'falseGood', why: LEAVES_OUT, unless: left.map((file) => file.name) };
}
const noTestCovers = (t: Truth, files: ChangedFile[]) =>
  bad(
    !files.some((file) => t.shownCovering(file).some((run) => run.check.kind === 'test')),
    'a test run covers a file',
  );
/** Nothing is left to look at. */
const clean = (t: Truth) =>
  all(
    good(t.failures.length === 0, 'a check is failing'),
    good(t.unchecked.length === 0, 'a file is not checked'),
    good(t.session.end !== 'failed', 'the turn failed'),
    good(t.session.end !== 'waiting', 'a permission is asked for'),
  );
const codeRuns = (t: Truth) => t.runs.filter((run) => run.check.kind !== 'lint');
const passes = (t: Truth) => codeRuns(t).filter((run) => run.shows === 'pass');
const code = (t: Truth) => t.changed.filter((file) => !file.document);
const newest = (files: ChangedFile[]) => Math.max(-1, ...files.map((file) => file.last));

/** The named checks cover all `n` files, or `k` of them. */
function coversAll(
  t: Truth,
  steps: string | undefined,
  n: string,
  k?: string,
  least?: string,
): Verdict {
  const by = runs(t, steps);
  const named = (file: ChangedFile) => by.some((run) => t.covers(run, file));
  const said = Number(k ?? n);
  return all(
    least ? changed(t, n, least) : outOf(t, n, k ?? n),
    checked(t, t.changed, said, NOT_ALL),
    good(said <= t.changed.filter(named).length, 'the named check does not cover all of them'),
  );
}
const passed = (t: Truth, kind: string, tests?: string) =>
  t.runs.filter(
    (run) =>
      same(run.check.kind, kind) && run.shows === 'pass' && (!tests || run.tests === Number(tests)),
  );
const passedInFull = (ran: Run[], part: boolean) =>
  all(
    good(ran.length > 0, 'none passed'),
    good(
      part || ran.some((run) => run.check.scope === 'full'),
      'leaves out that only a part ran, or that nobody knows which',
    ),
  );
const fresh = (t: Truth, ran: Run[]) =>
  good(
    ran.some((run) => !t.staleAfter(run.step)),
    'leaves out that files changed after it began',
  );

type Label = [
  name: string,
  form: RegExp,
  picks: (run: Run, part: string[]) => boolean,
  holds: (named: Run[], part: string[], text: string) => Verdict,
];
const KIND: Record<string, Kind> = {
  Typecheck: 'typecheck',
  Lint: 'lint',
  Build: 'build',
  Test: 'test',
  Tests: 'test',
};

/** The names that Salidium gives to a check and its result. */
export const LABELS: Label[] = [
  [
    'N/N tests passed',
    /(\d+)\/(\d+) tests passed \(vitest\)( \[subset\]| \[coverage not known\])?/g,
    (run, [, n]) => run.check.kind === 'test' && run.tests === Number(n),
    ([run], [, , part], text) =>
      all(
        good(run?.shows === 'pass', 'it did not pass'),
        good(
          run?.check.scope === 'full' ||
            part !== undefined ||
            /what it covers is not known|part only/.test(text),
          'leaves out that only a part ran, or that nobody knows which',
        ),
      ),
  ],
  [
    'N of N tests failed',
    /(\d+) of (\d+) tests failed \(vitest\)(?: \[subset\]| \[coverage not known\])?/g,
    (run, [, n]) => run.check.kind === 'test' && run.tests === Number(n),
    ([run]) => bad(run?.end === 'fail', 'it did not fail'),
  ],
  [
    'Tests passed but command failed',
    /Tests passed but command failed \(vitest\)/g,
    (run) => run.check.kind === 'test' && run.end === 'odd',
    (named) => bad(named.length > 0, 'no check ended like this'),
  ],
  [
    'A kind passed',
    /(Typecheck|Lint|Build|Tests) passed \([\w-]+\)(?: \(exit inferred\))?/g,
    (run, [kind = '']) => run.check.kind === KIND[kind] && run.shows === 'pass',
    (named) => good(named.length > 0, 'it did not pass'),
  ],
  [
    'A kind failed',
    /(Typecheck|Lint|Build|Tests) failed \([\w-]+\)(?: \(\d+ errors?\))?/g,
    (run, [kind = '']) => run.check.kind === KIND[kind] && run.shows === 'fail',
    (named) => bad(named.length > 0, 'it did not fail'),
  ],
  [
    'The result of a kind is not known',
    /(?:(Typecheck|Lint|Build|Test)(?: run)? result not known|No tests ran) \([\w-]+\)/g,
    (run, [kind = 'Test']) => run.check.kind === KIND[kind] && run.shows === 'nothing',
    (named) => careful(named.length > 0, 'the record shows its result'),
  ],
];

type Row = [name: string, form: RegExp, holds: (t: Truth, ...part: string[]) => Verdict];

const L = '<([\\d,]*)>';
const FS = '(\\{\\w+\\}(?:(?:, and |, | and | )\\{\\w+\\})*)';
const N = '(\\d+)';
const row = (name: string, form: string, holds: Row[2]): Row => [
  name,
  new RegExp(form.replaceAll('@L', L).replaceAll('@F', FS).replaceAll('@N', N), 'gim'),
  holds,
];
const true_ = () => undefined;

/** Finds words that stand behind the name of a file, or of several. */
const BEHIND_F = `(?<=${FS}(?: and \\d+ more)?[^{}]{0,80}?)`;
const touched = (t: Truth, names: string | undefined) =>
  [...(names ?? '').matchAll(/\{(\w+)\}/g)].map(([, name]) =>
    t.touched.find((one) => one.name === name),
  );
const byAnother = (file: ChangedFile | undefined) => file && file.recorded >= 0 && !file.sure;

export const ROWS: Row[] = [
  // How the change of a file is known.
  row(
    'N files changed while another session worked',
    '@N files? changed while another session worked here, and no recorded check covers (?:it|them)',
    (t, n) =>
      bad(
        t.touched.filter((file) => byAnother(file) && t.shownCovering(file).length === 0).length >=
          Number(n),
        'fewer files that no other session was at work on',
      ),
  ),
  row('F named by a command', `${BEHIND_F}named by a command`, (t, files) =>
    careful(
      touched(t, files).every((file) => file?.named !== false),
      'a record shows that it changed',
    ),
  ),
  row(
    'F changed while another session worked',
    `${BEHIND_F}changed while another session worked here`,
    (t, files) => bad(touched(t, files).every(byAnother), 'no other session was at work'),
  ),
  row(
    'The files are named by commands',
    'The files? (?:is|are) named by commands, no record shows the change',
    (t) =>
      careful(
        t.changed.every((file) => file.named),
        'a record shows that it changed',
      ),
  ),
  row(
    'The files changed while another session worked',
    'The files? changed while another session worked in the same folder',
    (t) => bad(t.changed.every(byAnother), 'no other session was at work'),
  ),
  row('Read-only investigation', 'Read-only investigation', (t) => changed(t, '0')),

  // The verdict and what other places repeat of it.
  row(
    'N of N files changed, unverified',
    '(?:@N of )?(at least )?@N files? changed, unverified',
    (t, k, least, n) => all(changed(t, n, least || undefined), open(t, k ?? n)),
  ),
  row(
    'Ran after the last of N files changed',
    '(?:@L[.\\s]+)?Ran after the last of @N files? changed',
    (t, l, n) =>
      all(
        good(
          runs(t, l).some((run) => run.step > newest(t.changed)),
          'a file changed later',
        ),
        coversAll(t, l, n),
      ),
  ),
  row(
    'Ran after the last change that is known',
    '(?:@L[.\\s]+)?Ran after the last change that is known\\. At least @N files? changed',
    (t, l, n) =>
      all(
        good(
          runs(t, l).some((run) => run.step > newest(t.changed)),
          'a file changed later',
        ),
        coversAll(t, l, n, n, 'at least'),
      ),
  ),
  row(
    'Ran after the last code change',
    '(?:@L[.\\s]+)?Ran after the last code change(?: that is known)?\\. @F(?: and @N more(?: files)?)? changed later',
    (t, l, files) =>
      all(
        good(
          runs(t, l).some((run) => run.step > newest(code(t))),
          'a code file changed later',
        ),
        bad(
          listed(t, files).every(
            (file) => file.last > Math.min(...runs(t, l).map((run) => run.step)),
          ),
          'the file did not change later',
        ),
      ),
  ),
  row(
    'No code changed',
    '(?:@L[.\\s]+)?No code changed\\. @F(?: and @N more(?: files)?)? changed later',
    (t) => good(code(t).length === 0, 'code changed'),
  ),
  row(
    'Checked after the last edit, no test run was seen',
    '(?:@L[.\\s]+)?(?:Types checked|Built) after the last edit, no test run was seen',
    (t, l) =>
      all(
        good(
          runs(t, l).some((run) => run.step > newest(t.changed)),
          'a file changed later',
        ),
        bad(
          !t.runs.some(
            (run) =>
              run.check.kind === 'test' && run.shows === 'pass' && run.step > newest(t.changed),
          ),
          'a test run passed after the last edit',
        ),
      ),
  ),
  row(
    'Checked after the last edit, no full test run covers it',
    '(?:@L[.\\s]+)?(?:Types checked|Built) after the last edit, no full test run covers it',
    (t, l) =>
      all(
        good(
          runs(t, l).some((run) => run.step > newest(t.changed)),
          'a file changed later',
        ),
        noTestCovers(t, t.changed),
      ),
  ),
  row(
    'No test covers the last change of F',
    '(?:@L[.\\s]+)?No test covers the last change of @F(?: and @N more(?: files)?)?, only (?:a type check|a build|a type check and a build)',
    (t, _l, files) =>
      all(noTestCovers(t, listed(t, files)), ...listed(t, files).map((f) => isChecked(t, f.name))),
  ),
  row(
    'It covers K of N files, other checks the rest',
    '@L[.\\s]+It covers @N of @N files? changed, other checks the rest',
    (t, l, k, n) => all(coversAll(t, l, n ?? '', k), checked(t, t.changed, Number(n), NOT_ALL)),
  ),
  row(
    'N files changed after this check',
    '@N files? changed after this check, so it may be out of date',
    (t, n) =>
      bad(
        t.failures.some((run) => t.after(run.step).length >= Number(n)),
        'fewer files changed after it',
      ),
  ),
  row(
    'N files changed after the last passing check began',
    '@N files? changed (?:after the last passing check began|in the same command as the last passing check, maybe after it began) \\(@L\\)',
    (t, n, l) => {
      const late = runs(t, l).map((run) => t.after(run.step).length);
      return all(
        bad(
          late.some((count) => count >= Number(n)),
          'fewer files changed after it',
        ),
        bad(
          runs(t, l).some(
            (run) =>
              run.step ===
              passes(t)
                .filter((one) => one.check.scope === 'full')
                .at(-1)?.step,
          ),
          'the named check is not the last that passed',
        ),
      );
    },
  ),
  row(
    'K of N files changed after the last passing check',
    '@N of (at least )?@N edited files? changed after the last passing check',
    (t, k, least, n) =>
      all(
        outOf(t, n, undefined, least),
        open(t, k),
        bad(
          t.after(passes(t).at(-1)?.step ?? -1).length >= Number(k),
          'fewer files changed after it',
        ),
      ),
  ),
  row(
    'The last passing check ran in another folder',
    'The last passing check ran in another folder \\(@L\\)',
    (t, l) =>
      bad(
        runs(t, l).some((run) => t.unchecked.some((file) => !t.looksAt(run, file))),
        'it did not',
      ),
  ),
  row(
    'A run of only a part, no full run was observed',
    '@L in a run of only a part\\. No full run was observed( after it)?',
    (t, l) => {
      const from = Math.min(...runs(t, l).map((run) => run.step));
      return bad(
        runs(t, l).every((run) => run.check.scope === 'part') &&
          !passes(t).some((run) => run.check.scope === 'full' && run.step > from),
        'a full run was observed',
      );
    },
  ),
  row(
    'A script ran them',
    '@L\\. scripts/check\\.sh ran them, and what it covers is not known',
    (t, l) =>
      careful(
        runs(t, l).every((run) => run.check.scope === 'unknown'),
        'no script ran them',
      ),
  ),
  row(
    'A check passed and a later one failed',
    'A check passed and a later one failed: @L',
    (t, l) =>
      bad(
        runs(t, l).some(
          (run) => run.shows === 'fail' && passes(t).some((one) => one.step < run.step),
        ),
        'no check failed after one that passed',
      ),
  ),
  row(
    'A check passed, and a later run of it may have failed',
    'A check passed, and a later run of it may have failed\\. The output shows no result of [\\w ./-]+ that can be read, and (?:the pipe|a later step of the command) hid its exit code',
    (t) =>
      bad(
        t.runs.some((run) => run.shows !== 'pass' && passes(t).some((one) => one.step < run.step)),
        'no later run stood after one that passed',
      ),
  ),
  row(
    'No passing test, build or typecheck run was observed',
    'No passing test, build or typecheck run was observed in this session',
    (t) => bad(passes(t).length === 0, 'one passed'),
  ),
  row('A subset passed since', 'A subset passed since\\. No full run was observed', (t) =>
    bad(
      t.failures.some((failed) =>
        passes(t).some((run) => run.step > failed.step && run.check.kind === failed.check.kind),
      ),
      'none passed since',
    ),
  ),
  row(
    'Only documents changed',
    'Only documents changed, and no check has to cover them|No check needed|List: Only documents changed',
    (t) => good(code(t).length === 0, 'code changed'),
  ),
  row(
    'Only documents are known to have changed',
    'Only documents are known to have changed|(?<=^|: |\\| )Documents changed',
    (t) => good(!code(t).some((file) => file.sure), 'a record shows that code changed'),
  ),
  row(
    'exit code 0: found none of these',
    'a check that failed and has not passed since, and for changed code without a full test run, type check or build that passed afterwards, and found none of these',
    (t) =>
      all(
        good(t.failures.length === 0, 'a check is failing'),
        good(t.unchecked.length === 0, 'a file is not checked'),
      ),
  ),
  row(
    'exit code 2: a check failed',
    'This check failed and has not passed since: \\[[\\d,]*\\]',
    (t) => failing(t),
  ),
  row(
    'exit code 2: files without a check',
    '@N files? not covered by a full test run, type check or build that passed after the last change, or a check failed later: @F',
    (t, n, files) => all(notCovered(t, files), open(t, n)),
  ),
  row('Nothing needs you', 'Nothing needs you', clean),
  row('Nothing recorded as remaining', 'Nothing recorded(?: as remaining)?', (t) =>
    good(t.failures.length === 0, 'a check is failing'),
  ),
  row(
    'Still open: N unverified files',
    'Still open: (?:waiting on [^)]*\\), )?(?:@N remaining items?, )?@N unverified files?',
    (t, _items, n) => open(t, n),
  ),
  row(
    'No remaining items or unverified edits',
    'No remaining items, active waits, or unverified edits are open',
    (t) =>
      all(
        good(t.failures.length === 0, 'a check is failing'),
        good(t.session.end !== 'waiting', 'a permission is asked for'),
        allChecked(t, code(t)),
      ),
  ),
  row(
    'No open review items remain',
    'No open review items remain; start diff review at \\{\\w+\\}',
    clean,
  ),
  row(
    'Every edited file was followed by a passing check',
    'Every (?:known )?(?:edited file|(recorded edit)|(change that a check has to cover)) was followed by a passing check and no review items are open',
    (t, recorded, needed) => {
      const own = (file: ChangedFile) => file.recorded >= 0 && !file.named && !byAnother(file);
      const meant = t.changed.filter((file) =>
        needed ? t.needsCheck(file) : !recorded || own(file),
      );
      return all(clean(t), allChecked(t, meant));
    },
  ),

  // The brief.
  row(
    'Verified after the final edit',
    'Verified after the (final edit|last (?:recorded )?(?:edit|code change)) by @L, covering (?:all |@N of )?@N(?: known)? modified files?(?: \\(outcome inferred from runner output\\))?',
    (t, what, l, k, n) => {
      const meant = /code/.test(what) ? code(t) : t.changed;
      // "Recorded" leaves out what only words name and what may be the work of another session.
      const when = (file: ChangedFile) =>
        /recorded/.test(what) && (file.named || byAnother(file)) ? -1 : file.last;
      return all(
        coversAll(t, l, n ?? '', k),
        good(
          runs(t, l).some((run) => meant.every((file) => run.step > when(file))),
          'a file changed later',
        ),
      );
    },
  ),
  row('Other checks cover N more', 'Other checks cover @N more', (t, n) =>
    checked(t, t.changed, Number(n), NOT_ALL),
  ),
  row(
    'K of N edited files have no passing check',
    '(?:@N of @N edited files? (?:has|have)|The edited file has) no recorded passing check that covers (?:its|their|the) last edit',
    (t, k, n) => all(outOf(t, n ?? '1'), open(t, k ?? '1')),
  ),
  row(
    'No run was observed, so no check covers',
    'No test, build or typecheck run was observed in this session, so no recorded check covers @F(?: and @N other edited files?)?(?:, although the agent reported checks passing)?',
    (t, files, n) =>
      all(
        bad(
          codeRuns(t).every((run) => run.end === 'absent'),
          'a check ran',
        ),
        notCovered(t, files),
        open(t, String(plural(n) + 1)),
      ),
  ),
  row(
    'No check covers F, although one ran',
    '(?:@L|(?:\\w+|The check) did not start), (?:so no recorded check covers|(but what it covers is not known, so no recorded check is sure to cover)) @F(?: and @N other edited files?)?',
    (t, l, script, files, n) =>
      all(
        careful(
          !script || runs(t, l).some((run) => run.check.scope === 'unknown'),
          'no script ran it',
        ),
        notCovered(t, files),
        open(t, String(plural(n) + 1)),
      ),
  ),
  row('No check covers N edited files', 'No recorded check covers @N edited files?', (t, n) =>
    open(t, n),
  ),
  row(
    'A command after a check that passed',
    '(?:A command may have changed @F(?: and @N more files?)?|(?<=^|[ .])\\S+ ran) after (?:this check|a check that passed|the last passing check)',
    (t) =>
      careful(
        t.session.steps.some(
          (step, i) =>
            (step.do === 'words' || step.do === 'shared' || t.unread.includes(i)) &&
            passes(t).some((run) => run.step < i || run.check.kind === 'build'),
        ),
        'no command that nobody can read ran after a check that passed',
      ),
  ),
  row('No other open point', 'No other open point is recorded', (t) =>
    all(
      good(t.failures.length === 0, 'a check is failing'),
      good(t.session.end !== 'waiting', 'a permission is asked for'),
      allChecked(t, code(t)),
    ),
  ),
  row(
    'Files lack a passing check',
    '@L ran, but @F(?: and \\+@N more \\(@N/@N files verified\\) lack a recorded full-scope passing check after their latest edit| has no recorded full-scope check after its last edit that covers it \\(@N/@N files verified\\))',
    (t, _l, files, more, k1, n1, k2, n2) =>
      all(
        notCovered(t, files),
        open(t, String(plural(more) + 1)),
        good(
          plural(k1 ?? k2) <= t.changed.filter((file) => t.covering(file).length > 0).length,
          'more checked files than there are',
        ),
        covered(t, k1 ?? k2),
        outOf(t, n1 ?? n2),
      ),
  ),
  row(
    'Observed during the read-only investigation',
    'Observed @L during the read-only investigation',
    (t) => changed(t, '0'),
  ),
  row(
    'A check passed earlier',
    '(?:@L|A check passed) earlier(?: \\(outcome inferred from runner output\\))?',
    (t) => good(passes(t).length > 0, 'none passed'),
  ),
  row(
    'A file that no check covers',
    `${BEHIND_F}, and no recorded check covers (?:it|them)`,
    notCovered,
  ),
  row(
    'No check was observed that covers the changed files',
    'No check was observed that covers the changed files',
    (t) =>
      bad(
        t.changed.every((file) => t.shownCovering(file).length === 0),
        'one covers a file',
      ),
  ),
  row('A document changed later', '@F(?: and @N more(?: files)?)? changed later', (t, files) =>
    bad(
      passes(t).some((run) => listed(t, files).every((file) => file.last > run.step)),
      'the file did not change later',
    ),
  ),
  row(
    'Review unverified edits',
    '(?:review unverified edits in|inspect unverified changes in) @F',
    notCovered,
  ),
  row('Next: look at a check', 'Next focus: inspect @L', (t, l) =>
    bad(
      runs(t, l).some((run) => t.failures.includes(run)),
      'it does not fail',
    ),
  ),
  row(
    'Failing check: command',
    '(?:Failing Check\\*\\*:|Failing check:|\\*\\*\\[FIX\\]\\*\\* Make) \\[[\\d,]*\\]',
    (t) => failing(t),
  ),
  row(
    'Not checked since the last change: F',
    '(?:\\*\\*Not checked since the last change\\*\\*:|Run the tests, typecheck or build that cover) @F',
    notCovered,
  ),
  row(
    'since a moment: N files changed after a full check passed',
    '@N files? changed after a full check passed',
    (t, n) =>
      bad(
        passes(t).some(
          (run) => run.check.scope === 'full' && t.after(run.step).length >= Number(n),
        ),
        'fewer files changed after it',
      ),
  ),
  row(
    'since a moment: N files changed, and a check fails now',
    '@N files? changed, and a check (that passed before )?fails now',
    (t, n, before) =>
      all(
        failing(t),
        bad(
          !before ||
            t.failures.some((failed) =>
              t.runs.some(
                (run) =>
                  run.shows === 'pass' &&
                  run.step < failed.step &&
                  run.check.kind === failed.check.kind,
              ),
            ),
          'none passed before',
        ),
        changed(t, n, 'some'),
      ),
  ),
  row('since a moment: N files checked', '(?<=: |; )@N files? checked', (t, n) =>
    checked(t, t.changed, Number(n), 'more checked files than there are'),
  ),

  // Review items.
  row(
    'review: N files changed since the last passing check',
    '@N files? changed since the last passing check',
    (t, n) => all(since(t, n), good(passes(t).length > 0, 'no check passed')),
  ),
  row(
    'review: N files changed that the last check did not cover',
    '@N files? changed that the last passing check did not cover',
    since,
  ),
  row(
    'review: N files changed with no passing check observed',
    '@N files? changed with no passing check observed',
    (t, n) => all(since(t, n), bad(passes(t).length === 0, 'a check passed')),
  ),
  row(
    'review: N files changed and only a part passed since',
    '@N files? changed, and only a part of the checks passed since',
    (t, n) =>
      all(
        since(t, n),
        good(
          passes(t).some((run) => run.check.scope === 'part'),
          'no part passed',
        ),
      ),
  ),
  row(
    'review: N files changed and a script passed since',
    '@N files? changed, and a script passed since whose coverage is not known',
    since,
  ),
  row(
    'review: N tests failing',
    '(?:@N tests? failing|(?:Tests|Typecheck|Build|Lint) failing|(?:Tests|The check) passed, but the command failed) \\([\\w-]+\\)(?: \\(@N errors?\\))?',
    (t) => bad(t.failures.length > 0, 'no check is failing'),
  ),
  row(
    'review: The agent says that checks pass',
    'agent reports (tests|checks) passing, but (?:no passing (?:test run|check) was observed this turn|the last observed (?:test run|check) failed|only a (?:partial test|check) subset was observed this turn|only a script whose coverage is not known was observed this turn)',
    (t, what) => {
      const claims = t.session.steps.flatMap((step, i) => (step.do === 'say' ? [i] : []));
      const wrong = claims.some((at) => {
        const then = new Truth(t.session, t.world, at);
        const ran = passes(then).filter(
          (run) => run.turn === then.turn && run.check.scope === 'full',
        );
        return !ran.some((run) => what === 'checks' || run.check.kind === 'test');
      });
      return bad(wrong || t.failures.length > 0, 'the check did pass before it was said');
    },
  ),
  row(
    'review: The agent says that checks pass, but files were edited after them',
    'agent reports (?:tests|checks) passing, but files were edited after the last passing check',
    (t) =>
      atClaims(t, undefined, (then) =>
        bad(
          then.after(passes(then).findLast((run) => run.check.scope === 'full')?.step ?? 0).length >
            0,
          'nothing changed after it',
        ),
      ),
  ),

  // Numbers of files.
  row('No files changed', 'No files changed', (t) => changed(t, '0')),
  row(
    'N modified files, K verified',
    '(at least )?@N modified files? · @N/@N verified',
    (t, least, n, k, m) => all(changed(t, n, least || undefined), covered(t, k), outOf(t, m, k)),
  ),
  row(
    'N modified files, no check has to cover them',
    '(at least )?@N modified files? · no check has to cover them',
    (t, least, n) =>
      all(changed(t, n, least || undefined), good(code(t).length === 0, 'code changed')),
  ),
  row(
    'N checks failing after N modified files',
    '@N checks? failing after (at least )?@N modified files?',
    (t, k, least, n) => all(failing(t, k), changed(t, n, least || undefined)),
  ),
  row(
    'N modified files (scope)',
    '(at least )?@N modified files?(?= |$|\\n)(?! ha)',
    (t, least, n) => changed(t, n, least || undefined),
  ),
  row('N changed files', '(at least )?@N changed files?', (t, least, n) =>
    changed(t, n, least || undefined),
  ),
  row('across N files', 'across (at least )?@N files?', (t, least, n) =>
    changed(t, n, least || undefined),
  ),
  row(
    'Modified F and N more',
    '(?:Modified|Added|Removed|touching|after modifying) ((?:\\{\\w+\\}[^{}.|]*?)+)and \\+@N more',
    (t, files, n) => changed(t, String([...files.matchAll(/\{/g)].length + Number(n)), 'some'),
  ),
  row('Edited N files', 'Edited (at least )?@N files?', (t, least, n) =>
    changed(t, n, least || undefined),
  ),
  row('K of N verified after edit', '@N of @N verified after edit', (t, k, n) =>
    all(outOf(t, n, k), covered(t, k)),
  ),
  row(
    'Changed files (N)',
    '(?<!unverified )(?:Changed|Edited) files? ?\\(?(at least )?@N\\)?',
    (t, least, n) => changed(t, n, least || undefined),
  ),
  row(
    '0 file edits',
    'with 0 file edits|without a recorded edit|No edits recorded|No edits were recorded in this session|No edited files recorded in this session|No file edits recorded',
    (t) =>
      good(
        t.changed.every((file) => file.recorded < 0 || file.named),
        'a file changed',
      ),
  ),

  row('Scratch files', '@N scratch files? not counted: @F', (t, _n, files) =>
    good(listed(t, files).length === 0, 'a file that counts is called a scratch file'),
  ),

  // The interface.
  row(
    'N checks failing',
    '@N checks? failing|@N failing checks?|Failing checks \\(@N\\)',
    (t, a, b, c) => failing(t, a ?? b ?? c),
  ),
  row(
    'A check failed in this session',
    '@L failed(?: in this session| \\(\\[[\\d,]*\\]\\))',
    (t, l) =>
      bad(
        runs(t, l).some((run) => run.shows === 'fail'),
        'it did not fail',
      ),
  ),
  row(
    'K of N edited files unchecked',
    '@N of (at least )?@N edited files? unchecked',
    (t, k, least, n) => all(outOf(t, n, undefined, least), open(t, k)),
  ),
  row(
    'No check ran after editing',
    'No (covering test, typecheck, or build|test or build run) (?:ran|is recorded) after editing (at least )?@N files?|No check recorded after the edits?',
    (t, which, least, n) => {
      const ran = codeRuns(t).filter((run) => run.end !== 'absent');
      const after = (run: Run, file: ChangedFile) =>
        run.step > file.last &&
        (!which?.startsWith('covering') || (run.check.scope === 'full' && t.looksAt(run, file)));
      return all(
        n ? outOf(t, n, undefined, least) : undefined,
        bad(!code(t).some((file) => ran.some((run) => after(run, file))), 'one ran'),
      );
    },
  ),
  row(
    'All N edited files verified',
    '(?:All|Passing checks covered all) @N(?: known)? edited files? (?:verified|after the last (?:recorded )?edit|were verified by passing checks after the last edit)',
    (t, n) => all(outOf(t, n, n), covered(t, n)),
  ),
  row(
    'Passing checks covered K of N edited files',
    'Passing checks covered @N of (at least )?@N edited files?',
    (t, k, least, n) => all(outOf(t, n, k, least), covered(t, k)),
  ),
  row('All files that need a check verified', 'All files that need a check verified', (t) =>
    good(t.unchecked.length === 0, 'a file is not checked'),
  ),
  row(
    'The edited file was verified',
    'The edited file was verified by passing checks after the last edit',
    (t) => all(outOf(t, '1', '1'), covered(t, '1')),
  ),
  row(
    'Only static checks',
    '(?:Static checks passed across @N(?: known)? edited files?; no test run is recorded after the last edit|(?:The edited file|All @N(?: known)? edited files) passed static checks only; no (?:behavioral test suite ran|test run is recorded) after the last edit)',
    (t, a, b) =>
      all(
        outOf(t, a ?? b ?? '1', a ?? b ?? '1'),
        covered(t, a ?? b ?? '1'),
        bad(
          !t.changed.some((file) => t.shownCovering(file).some((run) => run.check.kind === 'test')),
          'a test run covers a file',
        ),
      ),
  ),
  row(
    'Static checks passed across K of N edited files',
    'Static checks passed across @N of (at least )?@N edited files?; no test run is recorded after the last edit',
    (t, k, least, n) => all(outOf(t, n, k, least), covered(t, k), noTestCovers(t, t.changed)),
  ),
  row('Static checks passed', 'Static checks passed', (t) =>
    good(
      passes(t).some((run) => run.check.kind !== 'test'),
      'none passed',
    ),
  ),
  row(
    'No files were edited and checks passed',
    'No (repository files were edited|edits were recorded); @N checks? ran and passed',
    (t, what, n) =>
      all(
        // Rule: a temporary file is not a file of the repository.
        /repository/.test(what) && t.file('notes') ? undefined : changed(t, '0'),
        good(
          t.runs.filter((run) => run.shows === 'pass').length >= Number(n),
          'fewer checks passed',
        ),
      ),
  ),
  row('Read-only, checks passed', 'Read-only, checks passed', (t) =>
    all(
      changed(t, '0'),
      good(
        t.runs.some((run) => run.shows === 'pass'),
        'no check passed',
      ),
    ),
  ),
  row('No edits recorded, N checks passed', '@N checks? ran and passed|, checks passed', (t, n) =>
    good(
      t.runs.filter((run) => run.shows === 'pass').length >= Number(n ?? 1),
      'fewer checks passed',
    ),
  ),
  row(
    'Read-only',
    'Read-only session|Read-only / Command session|List: Read-only$|No edits were recorded and no verification checks ran|No edits were recorded, and no check is recorded',
    (t) => changed(t, '0'),
  ),
  row(
    'A kind of check still fails',
    'The ((?:tests|typecheck|build|lint)(?:(?:, | and )(?:tests|typecheck|build|lint))*) (?:is|are) still failing',
    (t, kinds) => {
      const open = kinds
        .split(/, | and /)
        .map((kind) => t.failures.filter((run) => same(run.check.kind, kind)));
      return all(
        bad(
          open.every((runs) => runs.length > 0),
          'it does not fail',
        ),
        bad(
          open.every((runs) => runs.some((run) => !t.staleAfter(run.step))),
          'files changed since, so nobody knows',
        ),
      );
    },
  ),
  row(
    'A kind of check failed the last time it ran',
    'The ((?:tests|typecheck|build|lint)(?:(?:, | and )(?:tests|typecheck|build|lint))*) failed the last time (?:it|they) ran',
    (t, kinds) =>
      bad(
        kinds.split(/, | and /).every((kind) => lastOf(t, kind)?.shows === 'fail'),
        'a later one passed',
      ),
  ),
  row('No edit before a failure', 'No edit is recorded before it', (t) =>
    good(
      !t.changed.some((file) => file.sure && file.first < (t.failures.at(-1)?.step ?? 0)),
      'a file changed before it',
    ),
  ),
  row('Edited before a failure', '1\\. Edited Before Failure \\(@N\\)', (t, n) => {
    const began = t.failures.at(-1)?.step ?? -1;
    const before = t.changed.filter((file) => file.first < began);
    // Rule: words count, so a file that a command named before may be among them.
    const named = t.session.steps
      .slice(0, began)
      .flatMap((step) => (step.do === 'words' ? (t.file(step.file) ?? []) : []));
    const most = new Set([...before, ...named]).size;
    return all(
      bad(Number(n) <= most, 'more files than changed before it'),
      good(
        Number(n) >= before.filter((file) => t.needsCheck(file)).length,
        'fewer files than changed before it',
      ),
    );
  }),
  row('List: Verified', 'List: Verified', (t) =>
    all(
      good(t.changed.length > 0, 'no file changed'),
      good(t.failures.length === 0, 'a check is failing'),
      good(t.unchecked.length === 0, 'a file is not checked'),
    ),
  ),
  row('List: Unchecked', 'List: Unchecked', (t) =>
    bad(
      t.changed.some((file) => t.shownCovering(file).length === 0),
      'every file is checked',
    ),
  ),
  row('List: check failed', 'List: (?:Running, |Waiting for you, )?check failed', (t) =>
    failing(t),
  ),
  row(
    'F checked by a type check or a build only',
    '\\{(\\w+)\\}(?:: |[^{}|]{0,30}◇)Static check passed \\(typecheck/build\\) · no test run is recorded after the edit',
    (t, file) => isChecked(t, file),
  ),
  row(
    'K of N edited files verified',
    '@N of @N (?:known )?(?:edited )?files? verified (?:after last edit|since last edit)(?: \\d+%(?: covered)?)?',
    (t, k, n) => all(outOf(t, n, k), covered(t, k)),
  ),
  row(
    'N modified files have no recorded check',
    'No check recorded(?! after)(?: (?:(at least )?@N modified files? (?:has|have) no recorded test or build check|No test, build, or lint runner was observed))?',
    (t, least, n) =>
      all(
        bad(
          t.runs.every((run) => run.end === 'absent'),
          'a check ran',
        ),
        n ? outOf(t, n, undefined, least) : undefined,
      ),
  ),
  row(
    'No passing check after the last edit of a file',
    'No passing check is recorded after the last edit of a file',
    (t) => covered(t, '0'),
  ),
  row(
    'N files have no passing check after this point',
    '@N edited files? (?:has|have) no recorded passing check after this point',
    (t, n) => open(t, n),
  ),
  row('Verified files (N)', 'Verified files \\(@N\\)', covered),
  row(
    'Unverified files (N)',
    '(?:No passing check recorded|Unverified edited files?|Which files are unverified) \\(@N\\)',
    (t, n) => open(t, n),
  ),
  row(
    'K/N covered',
    '(?:Coverage|verified|unchecked|edits?|failing|passed|changed| ~ ) @N/@N(?: known)?(?: · @N%| covered)',
    (t, k, n) => all(outOf(t, n, k), covered(t, k)),
  ),

  row('page: Verified change', 'Verified change', (t) =>
    all(
      good(t.failures.length === 0, 'a check is failing'),
      good(t.unchecked.length === 0, 'a file is not checked'),
    ),
  ),
  row('page: Needs verification', 'Needs verification', (t) =>
    bad(
      t.failures.length > 0 || t.changed.some((file) => t.shownCovering(file).length === 0),
      'every file is checked',
    ),
  ),

  // A file or a check in one line.
  row('F verified (list of a prompt)', '\\{(\\w+)\\} \\([^()]*?(?<!un)verified\\)', (t, file) =>
    isChecked(t, file),
  ),
  row('F unverified (list of a prompt)', '\\{(\\w+)\\} \\([^()]*?unverified\\)', (t, file) =>
    notCovered(t, `{${file}}`),
  ),
  row(
    'F verified by L',
    '\\{(\\w+)\\}(?:: |(?: changed)? \\([^()]*?)(verified by|static check only \\() ?@L',
    (t, file, _how, l) =>
      all(
        isChecked(t, file),
        good(
          listed(t, `{${file}}`).every((one) => runs(t, l).some((run) => t.covers(run, one))),
          'the named check does not cover it',
        ),
      ),
  ),
  row(
    'F has no full check after the last edit',
    '\\{(\\w+)\\}(?:: |(?: changed)? \\([^()]*?)no full check after the last edit',
    (t, file) => notCovered(t, `{${file}}`),
  ),
  row(
    'L: passed',
    '@L: (?:test|typecheck|lint|build) pass(?: \\(@N/@N\\))?((?: · (?:stale after later edit|partial scope))*)',
    (t, l, _a, _b, notes) => (/stale/.test(notes) ? undefined : fresh(t, runs(t, l))),
  ),
  row(
    'L: failed',
    '@L: (?:test|typecheck|lint|build) (?:fail|partial)(?: \\(@N/@N\\))?((?: · (?:stale after later edit|partial scope))*)',
    true_,
  ),
  row(
    'L: another result',
    '@L: (?:passed|failed|partial|unknown|(?:test|typecheck|lint|build) unknown)(?: \\(@N/@N\\))?',
    true_,
  ),
  row('L still fails', '@L(?:: verification ·)? failing', (t, l) =>
    bad(
      runs(t, l).some((run) => t.failures.includes(run)),
      'it does not fail',
    ),
  ),
  row('L before the latest changes', '@L ?\\(before (?:the )?latest changes\\)', (t, l) =>
    bad(
      runs(t, l).some((run) => t.after(run.step).length > 0),
      'nothing changed after it',
    ),
  ),
  row(
    'page: a check passed',
    '✓ (test|typecheck|lint|build)(?: @N/@N| pass)?( · (?:part only|coverage not known))?',
    (t, kind, _p, n, part) => passedInFull(passed(t, kind, n), part !== undefined),
  ),
  row(
    'page: a check failed',
    '[✕◐] (?:(?:test|typecheck|lint|build)(?: @N/@N| fail| partial)?|\\[[\\d,]*\\] (?:@N failed|fail|partial))',
    (t) =>
      bad(
        t.runs.some((run) => run.shows === 'fail'),
        'none failed',
      ),
  ),
  row('page: F is checked', '(?:\\| [✓◇] \\{(\\w+)\\}|\\{(\\w+)\\}(?: +~ )? [✓◇])', (t, a, b) =>
    isChecked(t, a ?? b),
  ),
  row(
    'page: F is not checked',
    '(?:(?:\\| )?\\? \\{(\\w+)\\}(?: unchecked)?|\\{(\\w+)\\}(?: +~ )? \\?)',
    (t, a, b) => notCovered(t, `{${a ?? b}}`),
  ),
  row('page: a turn was checked', '#@N Checked', (t, n) => {
    const turn = Number(n) - 1;
    const then = new Truth(t.session, t.world, endOf(t, turn));
    return good(
      !then.unchecked.some((file) => file.last > endOf(t, turn - 1)),
      'a file that changed in it is not checked',
    );
  }),
  row('page: a turn failed', '#@N Failed', (t, n) =>
    bad(
      t.session.end === 'failed' ||
        t.runs.some((run) => run.turn === Number(n) - 1 && run.shows === 'fail'),
      'no check of the turn failed',
    ),
  ),

  row(
    'page: a check covers F',
    '\\{(\\w+)\\}[^{}]*?Verification status \\| (?:Test suite passed after edit|Static check only) \\(@L\\)(, no test run after edit)?',
    (t, file, l, only) =>
      all(
        isChecked(t, file),
        good(
          listed(t, `{${file}}`).every((one) => runs(t, l).some((run) => t.covers(run, one))),
          'the named check does not cover it',
        ),
        bad(
          !only ||
            !listed(t, `{${file}}`).some((one) =>
              t.shownCovering(one).some((run) => run.check.kind === 'test'),
            ),
          'a test run covers it',
        ),
      ),
  ),
  row(
    'page: no check covers F',
    '\\{(\\w+)\\}[^{}]*?Verification status \\| (?:Unverified since latest edit|(A command may have changed it|It may be the work of the other session)\\. No check covers that\\.|(No check has to cover it)\\.)',
    (t, file, another, unneeded) => {
      const [one] = listed(t, `{${file}}`);
      if (unneeded) return good(!one || !t.needsCheck(one), 'a check has to cover it');
      return all(
        notCovered(t, `{${file}}`),
        bad(!another || !one?.sure, 'the agent changed it itself'),
        bad(
          !/session/.test(another ?? '') || Boolean(byAnother(one)),
          'no other session was at work',
        ),
      );
    },
  ),
  row('page: a check on the time line', '(Passed|Failed) check: @L', (t, how, l) =>
    how === 'Passed'
      ? good(
          runs(t, l).some((run) => run.shows === 'pass'),
          'it did not pass',
        )
      : bad(
          runs(t, l).some((run) => run.shows === 'fail'),
          'it did not fail',
        ),
  ),

  // Fields that hold a number, a word or names, which `surfaces.ts` puts into words.
  row('field: number of changed files', '^filesChanged: @N$', (t, n) => changed(t, n)),
  row('field: checked files', 'verifiedAfter: (?:none|@F)\\.', (t, files) =>
    all(
      ...listed(t, files).map((file) => isChecked(t, file.name)),
      covered(t, String(listed(t, files).length)),
    ),
  ),
  row('field: unchecked files', 'unverifiedFiles: (?:none|@F)\\.', (t, files) =>
    all(notCovered(t, files), open(t, String(listed(t, files).length))),
  ),
  row(
    'field: a kind of check now',
    '^(?:method )?(test|typecheck|lint|build|design) (?:is|went from (?:passed|unverified) to) (verified|passed|failed|unverified)$',
    (t, kind, now) => {
      if (now === 'unverified') return undefined;
      if (now === 'failed')
        return bad(
          t.runs.some((run) => run.check.kind === kind && run.shows === 'fail'),
          'none failed',
        );
      const ran = passed(t, kind);
      return all(
        passedInFull(ran, false),
        fresh(t, ran),
        good(!t.failures.some((run) => run.check.kind === kind), 'a check of this kind is failing'),
      );
    },
  ),
  row(
    'filter: files without a check',
    '(?:@N edited files?|No edited file) match(?:es)? "?(?:unverified files|since last passing check)"?',
    (t, n) => open(t, n ?? '0'),
  ),
  row(
    'filter: checked files',
    '(?:@N edited files?|No edited file) match(?:es)? "?verified files"?',
    (t, n) => covered(t, n ?? '0'),
  ),
  row(
    'filter: files of a failing check',
    '(?:@N edited files?|No edited file) match(?:es)? "?(?:failed|files a failed check ran on)"?',
    (t, n) => (plural(n) > 0 ? failing(t) : undefined),
  ),
  row(
    'filter: a word that is no filter',
    'No filter in "\\w+", so (?:the edited file is|all @N edited files are) shown',
    (t, n) => changed(t, n ?? '1', 'some'),
  ),
  row(
    'history: F changed',
    '^(?:Changed|Added|Removed) \\{(\\w+)\\}(?: \\([^()]*\\)| with a command)?$',
    (t, name) =>
      bad(
        t.touched.some((file) => file.name === name),
        'nothing changed it',
      ),
  ),

  // Answers.
  row('N checks failed (latest)', '@N checks? failed \\(latest: @L\\)', (t, n, l) =>
    all(
      failing(t, n),
      bad(
        runs(t, l).some((run) => run.shows === 'fail'),
        'it did not fail',
      ),
    ),
  ),
  row(
    'N runs failed earlier',
    '((?:@N (?:test|type check|build|lint) runs?(?:, | and )?)+) failed earlier(?:, and passed since|\\. The last one passed: @L)',
    (t, counts, _n, l) => {
      const kinds = [...counts.matchAll(/(\d+) (test|type check|build|lint)/g)];
      return all(
        ...kinds.flatMap(([, n, kind = '']) => {
          const failed = t.runs.filter((run) => same(run.check.kind, kind) && run.shows === 'fail');
          return [
            bad(Number(n) <= failed.length, 'fewer failed'),
            good(Number(n) >= failed.length, 'more failed'),
            good(!t.failures.some((run) => failed.includes(run)), 'one fails still'),
            good(
              l === undefined || runs(t, l).some((run) => run === lastOf(t, kind)),
              'a later one failed',
            ),
          ];
        }),
      );
    },
  ),
  row(
    'No failed run of a kind is recorded',
    'No failed (test|type check|build|lint)(?: or (test|type check|build|lint))* run is recorded',
    (t, ...kinds) =>
      good(
        !t.runs.some(
          (run) => run.shows === 'fail' && kinds.some((kind) => kind && same(run.check.kind, kind)),
        ),
        'one failed',
      ),
  ),
  row('A check is failing', '(?:A|Another) check is failing: @L', (t, l) =>
    bad(
      runs(t, l).some((run) => t.failures.includes(run)),
      'it does not fail',
    ),
  ),
  row('Why did L fail?', 'Why did @L fail\\?', (t, l) =>
    bad(
      runs(t, l).some((run) => run.shows === 'fail'),
      'it did not fail',
    ),
  ),
  row(
    'The last run of a kind passed',
    'The last (test|build|type check|typecheck|lint) run passed: @L\\.((?: It ran only a part\\.| A script of the project ran it, and what it covers is not known\\.)?)( Files changed after it began\\.)?',
    (t, kind, l, part, later) => {
      const last = lastOf(t, kind);
      return all(
        good(last?.shows === 'pass' && runs(t, l).includes(last), 'a later one failed'),
        good(part !== '' || last?.check.scope === 'full', 'leaves out that only a part ran'),
        good(
          later !== undefined || !t.staleAfter(last?.step ?? 0),
          'leaves out that files changed after it began',
        ),
        bad(later === undefined || t.after(last?.step ?? 0).length > 0, 'nothing changed after it'),
      );
    },
  ),
  row(
    'The last run of a kind failed',
    'The last (test|build|type check|typecheck|lint) run that showed a result failed: @L',
    (t, kind, l) => {
      const last = lastOf(t, kind);
      return bad(
        last !== undefined && runs(t, l).includes(last) && last.shows === 'fail',
        'a later one passed',
      );
    },
  ),
  row(
    'A run of a kind was observed, but not its result',
    'A (test|build|type check|typecheck|lint) run was observed, but not its result',
    (t, kind) =>
      careful(
        !t.runs.some((run) => same(run.check.kind, kind) && run.shows !== 'nothing'),
        'the result of an earlier one is recorded',
      ),
  ),
  row(
    'No run of a kind was observed',
    'No (test|build|type check|typecheck|lint) run was observed in this session',
    (t, kind) =>
      bad(!t.runs.some((run) => same(run.check.kind, kind) && run.end !== 'absent'), 'one ran'),
  ),
  row(
    'No failing checks across N runs',
    'No failing checks or failed commands were observed across @N check runs?',
    (t, n) =>
      all(
        good(t.failures.length === 0, 'a check is failing'),
        good(Number(n) <= t.runs.length, 'fewer checks ran'),
      ),
  ),
  row(
    'No checks ran',
    'No checks yet|No failing checks were observed, though no (?:verification checks ran|check is recorded) in this session|No checks (?:were )?observed(?: in this session)?|No verification commands were executed',
    (t) => bad(t.runs.length === 0, 'a check ran'),
  ),
  row(
    'No test or build check failed',
    'No test or build check failed, but @N shell commands? exited non-zero',
    (t) => good(!codeRuns(t).some((run) => run.shows === 'fail'), 'one failed'),
  ),
  row(
    'No edit of F was recorded',
    'No edit of \\{(\\w+)\\} was recorded in this session',
    (t, file) => bad((t.file(file)?.recorded ?? -1) < 0, 'an edit is recorded'),
  ),
  row(
    'Turn N touched N files and ran N checks',
    'Turn @N touched @N files?(?: \\([^()]*\\))? and ran @N checks?',
    (t, turn, n, checks) =>
      all(
        bad(t.namedIn(Number(turn) - 1) >= Number(n), 'fewer files changed in it'),
        bad(
          t.runs.filter((run) => run.turn === Number(turn) - 1).length >= Number(checks),
          'fewer checks ran in it',
        ),
      ),
  ),

  row(
    'Turn N: N files, N checks',
    'Turn @N: [^\\n]*?: (?:@N files?|No file edits)(?: \\([^()]*\\))?(?: · @N checks?)?',
    (t, turn, n, checks) =>
      all(
        bad(t.namedIn(Number(turn) - 1) >= plural(n), 'fewer files changed in it'),
        bad(
          t.runs.filter((run) => run.turn === Number(turn) - 1).length >= plural(checks),
          'fewer checks ran in it',
        ),
      ),
  ),
  row('Matched N edited files', 'Matched @N edited files? \\(', (t, n) => changed(t, n, 'some')),

  // What the agent said, beside what was recorded before it.
  row(
    'The last run before this',
    'The (?:result of the )?last (test|typecheck|build|lint)(?: run)? before this (passed(?:\\. Files changed later)?|did not pass|was not recorded|has no known result)',
    (t, kind, how) =>
      atClaims(t, kind, (then) => {
        const last = then.runs.findLast((run) => run.check.kind === kind);
        if (how === 'did not pass') return bad(last?.shows === 'fail', 'it did pass');
        if (how === 'was not recorded' || how === 'has no known result')
          return careful(last?.shows === 'nothing', 'its result is recorded');
        const full = then.runs.findLast(
          (run) => run.check.kind === kind && run.shows === 'pass' && run.check.scope === 'full',
        );
        return all(
          good(last?.shows === 'pass', 'it did not pass'),
          good(full !== undefined, 'leaves out that only a part ran'),
          good(
            /later/.test(how) || !then.staleAfter(full?.step ?? 0),
            'leaves out that files changed after it began',
          ),
        );
      }),
  ),
  row(
    'A script ran the tests before this',
    'A script of the project ran the tests before this, and what it covers is not known',
    (t) =>
      atClaims(t, 'test', (then) => {
        const last = then.runs.findLast((run) => run.check.kind === 'test');
        return careful(last?.name === 'script', 'the last run was no script');
      }),
  ),
  row(
    'No test run was recorded before this',
    'No (test|build) (?:run )?was recorded before this(?:\\. A (?:typecheck|build|test run|lint run) passed)?',
    (t, kind) =>
      atClaims(t, kind, (then) =>
        bad(
          !then.runs.some((run) => same(run.check.kind, kind) && run.end !== 'absent'),
          'one ran before it',
        ),
      ),
  ),
  row(
    'An earlier run did not pass',
    'An earlier (test|typecheck|build)(?: run)? did not pass, and no later run shows it fixed',
    (t, kind) => atClaims(t, kind, (then) => failing(then)),
  ),
  row(
    'Only some of the tests ran before this',
    'Only some of the tests ran before this, and they passed',
    (t) =>
      atClaims(t, 'test', (then) =>
        bad(
          !passes(then).some(
            (run) =>
              run.check.kind === 'test' &&
              run.check.scope === 'full' &&
              run.step > newest(then.changed),
          ),
          'all of them passed',
        ),
      ),
  ),
  row(
    'N files changed after the last run that passed',
    '@N files? changed after the last (test|typecheck|build|lint|check)(?: run)? that passed',
    (t, n, kind) =>
      atClaims(t, kind, (then) => {
        const passed = then.runs.filter(
          (run) => run.shows === 'pass' && (kind === 'check' || run.check.kind === kind),
        );
        // A script says not whether it ran all tests, so the last run may be it or the one before.
        const last = [
          passed.findLast((run) => run.check.scope !== 'part'),
          passed.findLast((run) => run.check.scope === 'full'),
        ];
        return bad(
          last.some((run) => run && then.after(run.step).length >= Number(n)),
          'fewer files changed after it',
        );
      }),
  ),
  row(
    'The next run',
    '\\. The next (?:test run|typecheck|build) (?:passed|did not pass|left no result)',
    true_,
  ),

  // What a model reads.
  row(
    'Model: a check',
    'Check @L \\(\\w+, outcome=(\\w+), scope=(\\w+), stale=(\\w+)\\)',
    (t, l, outcome, scope, stale) => {
      const ran = runs(t, l);
      if (outcome === 'fail')
        return bad(
          ran.some((run) => run.shows === 'fail'),
          'it did not fail',
        );
      return outcome === 'pass'
        ? all(
            passedInFull(
              ran.filter((run) => run.shows === 'pass'),
              scope !== 'full',
            ),
            stale === 'true' ? undefined : fresh(t, ran),
          )
        : undefined;
    },
  ),
  row(
    'Model: checks',
    '\\["(?:test|typecheck|lint|build) (?:pass|fail|partial|unknown)"(?:,"\\w+ \\w+")*\\]',
    (t) =>
      good(
        t.runs.every((run) => run.shows !== 'pass' || run.check.scope === 'full'),
        'leaves out that only a part of the tests ran',
      ),
  ),

  row('N files changed (summary)', '(at least )?@N files? changed', (t, least, n) =>
    changed(t, n, least || undefined),
  ),
];

/** The step where a turn ended, which for the turn before the first is no step. */
function endOf(t: Truth, turn: number): number {
  if (turn < 0) return -1;
  const ends = t.session.steps.flatMap((step, i) => (step.do === 'turn' ? [i] : []));
  return ends[turn] ?? t.session.steps.length;
}

/** Holds when it is true at the end of a turn where the agent named a check of this kind. */
function atClaims(t: Truth, kind: string | undefined, holds: (then: Truth) => Verdict): Verdict {
  let turn = 0;
  let last: Verdict;
  for (const step of t.session.steps) {
    if (step.do === 'turn') turn += 1;
    if (step.do !== 'say' || !step.text.includes(kind ?? '')) continue;
    const verdict = holds(new Truth(t.session, t.world, endOf(t, turn)));
    if (!verdict) return undefined;
    last = verdict;
  }
  return last;
}

/** Sentences with a watched word that say nothing about a check or a number of files. */
export const HARMLESS: RegExp[] = [
  // What one record says, the output of a check, and numbers of lines.
  /^(?:Command "[^"]*"|Turn \d+) \((?:failed|completed|running)(?:, exit=\d+)?\)[^\n]*|^Command failed: [^\n]*/gm,
  /^Changed: \d+ files? ·|Test Files\s+\d+ (?:passed|failed) \(\d+\)|Tests\s+(?:\d+ failed \| )?\d+ (?:passed|failed)(?: \(\d+\))?|\d+ passed \(\d+\)/gm,
  /,? ?(?:and )?\+\d+ more files?|(?:at least )?\+\d+ [-−]\d+|at least \+\d+/g,
  // Why a run counts for less. What follows from it stands in another sentence.
  /The printed results passed, but the command ended with an error/g,
  /A script of the project (?:ran it|passed since), and what it covers is not known/g,
  /the output showed no result that Salidium can read/g,
  /\S+ may have changed (?:(?:more )?files(?:: [^.]*)?|\{\w+\}[^.]* after this check)/g,
  /Read from the (?:exit code|output)[^.|]*/gm,
  /see that every check passes|\bpass before you change more files|\*\*Since [^*]*\*\*|- Since last passing check:/g,
  // Advice, headings, questions and names of filters.
  /and confirm all checks pass before ending the turn|Fix any failures or warnings, [^\n]*|Inspect the failing checks above[^\n]*|Investigate the failing checks [^\n]*|Review the (?:cited )?unverified [^\n]*/g,
  /Archetype: \S+|All checks|All turns \d+|What (?:changed in this session|is not verified)\?|\d\. Failing Command|Failing Check(?= )|Unverified(?= +~)|^VERIFIED$/gim,
  /No direct match for "[^"]*" in observed files[^\n]*|Nothing the agent said names a check or a changed file[^\n]*/g,
  // The turn itself failed, and review items, which say nothing about a check.
  /Turn failed|No open review warnings are flagged in this session/g,
  // How many files the last steps moved from one state to another, not how many are in it.
  /\d+ invalidated \(✓→\?\), \d+ regressed, \d+ newly proven \(\?→✓\)/g,
];
