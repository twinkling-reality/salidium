import type { VerificationCounts, VerificationOutcome } from '../state/runState.ts';
import { mayBeOfNext, missedCoverage, troubleOf } from './wordsOfRunners.ts';

export interface RunnerSummary {
  runner: string;
  outcome: VerificationOutcome;
  counts?: VerificationCounts;
  /** It failed by words that a test may have printed, while its tests passed. */
  byWords?: true;
  /** The words of its failure stand above all of its tests, so an earlier run printed them. */
  isBefore?: true;
  /** They stand below its result, where a run behind it may have printed them. */
  isBehind?: true;
  /** Beside its own failure stands one of another program, so more than its tests has to be repaired. */
  notAlone?: true;
  /** It names how many tests there were, and none of them is left over: all passed or were skipped. */
  allTold?: true;
  /** Why it ended with an error although nothing failed, as it says itself. */
  stopped?: 'no-tests-ran' | 'port-in-use' | 'interrupted';
  /**
   * With `node-test`: `✖ failing tests:` lists more entries than `counts.failed` (e.g. a suite hook
   * failed beside a failing test).
   */
  outsideHook?: true;
  /** Which summary rule matched, for provenance. */
  rule: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escapes are control characters by definition.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** No tool pads a line that far. The patterns below try every length of a run of blanks. */
const LONG_BLANK = /\s{65,}/g;

/** The words of an output, without its colours and without endless blanks. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(LONG_BLANK, (blank) =>
    // A progress line is wiped with blanks and a carriage return, which begins a line as well.
    /[\n\r]/.test(blank) ? `\n${/[^\n\r]*$/.exec(blank.slice(-64))?.[0] ?? ''}` : ' '.repeat(64),
  );
}

function num(s: string | undefined): number | undefined {
  if (s === undefined) return undefined;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : undefined;
}

function lastMatch(re: RegExp, text: string): RegExpExecArray | undefined {
  let m: RegExpExecArray | null;
  let last: RegExpExecArray | undefined;
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  // biome-ignore lint/suspicious/noAssignInExpressions: idiomatic global-regex iteration
  while ((m = g.exec(text)) !== null) last = m;
  return last;
}

/** Parses "N failed | M passed (T)"-style token lists (vitest) into counts. */
function tokenCounts(parts: string): VerificationCounts {
  const c: VerificationCounts = {};
  for (const m of parts.matchAll(
    /(\d+)\s+(failed|passed|skipped|todo|pending|expected fail|flaky)/g,
  )) {
    const n = Number(m[1]);
    switch (m[2]) {
      case 'failed':
        c.failed = (c.failed ?? 0) + n;
        break;
      case 'passed':
        c.passed = (c.passed ?? 0) + n;
        break;
      default:
        c.skipped = (c.skipped ?? 0) + n;
    }
  }
  return c;
}

/** Totals every `<label> <n>` summary line in the text; undefined when none appear. */
function sumLabelled(re: RegExp, text: string): { pass: number; fail: number } | undefined {
  let seen = false;
  const out = { pass: 0, fail: 0 };
  for (const m of text.matchAll(re)) {
    seen = true;
    if (m[1] === 'pass') out.pass += num(m[2]) ?? 0;
    else out.fail += num(m[2]) ?? 0;
  }
  return seen ? out : undefined;
}

function outcomeFromCounts(c: VerificationCounts | undefined): VerificationOutcome {
  if (!c) return 'unknown';
  if ((c.failed ?? 0) > 0) return 'fail';
  if ((c.passed ?? 0) > 0) return 'pass';
  // Nothing failed but nothing passed either (everything skipped/todo): not evidence of a pass.
  return 'unknown';
}

type Parser = (text: string) => RunnerSummary | undefined;

/** The result of a run that had nothing to check. `isError`: its runner ends with an error then. */
const nothing = (runner: string, isError = false): RunnerSummary => ({
  runner,
  outcome: 'unknown',
  rule: `${runner}.none`,
  ...(isError ? { stopped: 'no-tests-ran' as const } : {}),
});
/** Whether a result says that nothing was checked, and not only that its end is not known. */
export const ranNothing = (one: RunnerSummary): boolean =>
  one.outcome === 'unknown' && !one.counts?.passed && !isRestOfList(one);
/** The last lines of the list of node alone. They say that nothing failed, and no more. */
export const isRestOfList = ({ rule }: RunnerSummary): boolean => rule === 'node-test.part';

/** `ok | 12 passed (3 steps) | 0 failed | 2 ignored (31ms)` */
const DENO_END =
  /^(ok|FAILED) \| (\d+) passed(?: \([^)]*\))? \| (\d+) failed(?: \([^)]*\))?(?: \| (\d+) ignored)?/m;
/** How jest and vitest say with which number they end when there is no test. */
const EXITS = /exiting with code [1-9]/;
/** `==== 1 failed, 2 passed in 0.31s ====`, and with -q the same without the signs around it. */
const PYTEST_END =
  /^(?:=+\s+(.+?)\s+in\s+[\d.]+s(?:\s+\([^)]*\))?\s+=+|(\d+ [a-z]+(?: passed)?(?:, \d+ [a-z]+(?: passed)?)*) in [\d.]+s(?: \([^)]*\))?)\s*$/m;
/** `Found 2 errors in 1 file.`, and of one that watches `Found 0 errors. Watching for file changes.` */
const TSC_END = /\bFound (\d+) errors?(?= in (?!\d+ files? \(checked )|\. Watching )/m;
/** The same words end the line of Biome, as they do that of Ruff. */
const BIOME_END = /\bFound (\d+) errors?\.\s*$/m;
const UNITTEST_END = /^Ran (\d+) tests? in [\d.]+s\s*^(OK|FAILED|NO TESTS RAN)(?: \(([^)\n]*)\))?/m;

/** A compiler run of cargo alone. Its errors are read as those of `cargo test`. */
const compiled =
  (runner: string): Parser =>
  (t) =>
    /^\s*Finished .* target\(s\) in /m.test(t) && !/^error(?:\[E\d+\])?: /m.test(t)
      ? { runner, outcome: 'pass', rule: 'cargo.finished' }
      : undefined;

const parsers: Record<string, Parser> = {
  'cargo-build': compiled('cargo-build'),
  clippy: compiled('clippy'),
  // `go test` prints these errors as well, with FAIL below them.
  'go-build': (t) =>
    /^(?:vet: )?[\w./-]+\.go:\d+(?::\d+)?: /m.test(t) && !/^FAIL\b/m.test(t)
      ? { runner: 'go-build', outcome: 'fail', rule: 'go-build.errors' }
      : undefined,
  vitest: (t) => {
    const tests = lastMatch(/^\s*Tests\s+(.+?)\s*\((\d+)\)\s*$/m, t);
    const files = lastMatch(/^\s*Test Files\s+(.+?)\s*\((\d+)\)\s*$/m, t);
    if (!tests && !files) {
      const [none] = /No test files found.*/i.exec(t) ?? [];
      return none === undefined ? undefined : nothing('vitest', EXITS.test(none));
    }
    if (!tests) {
      // How many tests there were was cut away, and the number of the files is another one.
      const outcome = outcomeFromCounts(tokenCounts(files?.[1] ?? ''));
      return { runner: 'vitest', outcome, rule: 'vitest.files' };
    }
    const counts = tokenCounts(tests[1] ?? '');
    counts.total = num(tests[2]);
    // A file that did not load has no test to be counted as.
    const outcome = /\d+ failed/.test(files?.[1] ?? '') ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'vitest', outcome, counts, rule: 'vitest.summary' };
  },
  jest: (t) => {
    const m = lastMatch(/^Tests:\s+(.+?),\s*(\d+)\s+total\s*$/m, t);
    if (!m) {
      const [none] = /^No tests found\b.*/m.exec(t) ?? [];
      return none === undefined ? undefined : nothing('jest', EXITS.test(none));
    }
    const counts = tokenCounts(m[1] ?? '');
    counts.total = num(m[2]);
    const outcome = /^Test Suites:.*?\d+ failed/m.test(t) ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'jest', outcome, counts, rule: 'jest.summary' };
  },
  pytest: (t) => {
    const m = lastMatch(PYTEST_END, t);
    if (!m) return /no tests ran/i.test(t) ? nothing('pytest', true) : undefined;
    const counts: VerificationCounts = {};
    for (const p of (m[1] ?? m[2] ?? '').matchAll(
      /(\d+)\s+(failed|passed|skipped|deselected|xfailed|xpassed|errors?|warnings?)/g,
    )) {
      const n = Number(p[1]);
      const k = p[2] ?? '';
      if (k === 'failed' || k.startsWith('error')) counts.failed = (counts.failed ?? 0) + n;
      else if (k === 'passed' || k === 'xpassed') counts.passed = (counts.passed ?? 0) + n;
      else if (k === 'skipped' || k === 'xfailed' || k === 'deselected')
        counts.skipped = (counts.skipped ?? 0) + n;
    }
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    // `no tests ran in 0.00s`, or a warning alone. It ends with an error then.
    if (counts.total === 0) return nothing('pytest', true);
    return { runner: 'pytest', outcome: outcomeFromCounts(counts), counts, rule: 'pytest.summary' };
  },
  unittest: (t) => {
    const m = lastMatch(UNITTEST_END, t);
    if (!m) return undefined;
    const total = Number(m[1]);
    const count = (name: string) =>
      Number(new RegExp(`\\b${name}=(\\d+)`).exec(m[3] ?? '')?.[1] ?? 0);
    const failed = count('failures') + count('errors') + count('unexpected successes');
    const skipped = count('skipped');
    if (total === 0 || m[2] === 'NO TESTS RAN') return nothing('unittest', m[2] === 'NO TESTS RAN');
    const counts: VerificationCounts = {
      passed: Math.max(0, total - failed - skipped),
      ...(failed > 0 ? { failed } : {}),
      ...(skipped > 0 ? { skipped } : {}),
      total,
    };
    return {
      runner: 'unittest',
      // It ends well too when it left all of them out.
      outcome: m[2] !== 'OK' ? 'fail' : counts.passed === 0 ? 'unknown' : 'pass',
      counts,
      rule: 'unittest.summary',
    };
  },
  cargo: (t) => {
    const all = [
      ...t.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored/gm),
    ];
    if (all.length === 0) {
      if (/^error(\[E\d+\])?:/m.test(t))
        return {
          ...{ runner: 'cargo', outcome: 'fail', rule: 'cargo.compile-error' },
          ...(troubleOf('cargo', t) === 'said' ? {} : { byWords: true }),
        };
      return undefined;
    }
    const counts: VerificationCounts = { passed: 0, failed: 0, skipped: 0 };
    let failed = false;
    for (const m of all) {
      if (m[1] === 'FAILED') failed = true;
      counts.passed = (counts.passed ?? 0) + Number(m[2]);
      counts.failed = (counts.failed ?? 0) + Number(m[3]);
      counts.skipped = (counts.skipped ?? 0) + Number(m[4]);
    }
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    return {
      runner: 'cargo',
      outcome: failed ? 'fail' : outcomeFromCounts(counts),
      counts,
      rule: 'cargo.summary',
    };
  },
  go: (t) => {
    // A package has its time behind it, or why it has none. Others print `ok` before their tests too.
    const pkgs = [...t.matchAll(/^(ok|FAIL|\?)[ \t]+\S+[ \t]+(?:[\d.]+s\b|\(cached\)|\[).*$/gm)];
    // It stands alone below all packages when one of them failed.
    const hasFailed = /^FAIL\s*$/m.test(t);
    if (pkgs.length === 0 && !hasFailed) return undefined;
    const tests = [...t.matchAll(/^\s*--- (PASS|FAIL|SKIP): /gm)];
    const counts: VerificationCounts = {};
    if (tests.length > 0) {
      counts.passed = tests.filter((m) => m[1] === 'PASS').length;
      counts.failed = tests.filter((m) => m[1] === 'FAIL').length;
      counts.skipped = tests.filter((m) => m[1] === 'SKIP').length;
      counts.total = tests.length;
    }
    // `ok` with no tests to run and `?` with no test files checked nothing.
    const anyRan = pkgs.some(
      ([line, word]) => word === 'ok' && !line.includes('[no tests to run]'),
    );
    const anyFail = hasFailed || pkgs.some((m) => m[1] === 'FAIL') || /\[build failed\]/.test(t);
    return {
      runner: 'go',
      outcome: anyFail ? 'fail' : anyRan ? 'pass' : 'unknown',
      counts: tests.length ? counts : undefined,
      rule: 'go.package-lines',
    };
  },
  xcodebuild: (t) => {
    const marker = lastMatch(/\*\* (TEST|BUILD) (SUCCEEDED|FAILED|EXECUTE FAILED) \*\*/, t);
    const executed = lastMatch(
      /Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures?/,
      t,
    );
    if (!marker && !executed) return undefined;
    const counts: VerificationCounts | undefined = executed
      ? {
          total: num(executed[1]),
          skipped: num(executed[2]) ?? 0,
          failed: num(executed[3]),
          passed: (num(executed[1]) ?? 0) - (num(executed[3]) ?? 0) - (num(executed[2]) ?? 0),
        }
      : undefined;
    // It succeeds as well where a filter left no test.
    const isGood = marker?.[2] === 'SUCCEEDED' && counts?.total !== 0;
    const outcome: VerificationOutcome =
      marker && marker[2] !== 'SUCCEEDED' ? 'fail' : isGood ? 'pass' : outcomeFromCounts(counts);
    return { runner: 'xcodebuild', outcome, counts, rule: 'xcodebuild.marker' };
  },
  swift: (t) => {
    const st = lastMatch(
      /Test run with (\d+) tests?(?: in \d+ suites?)? (passed|failed) after [\d.]+ seconds(?: with (\d+) issues?)?/,
      t,
    );
    const xct = lastMatch(
      /Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures?/,
      t,
    );
    if (!st && !xct) {
      if (/^error:/m.test(t) || /Compiling.*\n.*error:/.test(t))
        return { runner: 'swift', outcome: 'fail', byWords: true, rule: 'swift.compile-error' };
      return undefined;
    }
    const counts: VerificationCounts = {};
    let outcome: VerificationOutcome = 'unknown';
    if (st) {
      counts.total = (counts.total ?? 0) + (num(st[1]) ?? 0);
      const issues = num(st[3]) ?? 0;
      const ran = (num(st[1]) ?? 0) > 0;
      counts.failed = (counts.failed ?? 0) + (st[2] === 'failed' ? Math.max(1, issues) : 0);
      outcome = st[2] === 'failed' ? 'fail' : ran ? 'pass' : 'unknown';
    }
    if (xct) {
      counts.total = (counts.total ?? 0) + (num(xct[1]) ?? 0);
      counts.failed = (counts.failed ?? 0) + (num(xct[3]) ?? 0);
      counts.skipped = (counts.skipped ?? 0) + (num(xct[2]) ?? 0);
      if ((num(xct[3]) ?? 0) > 0) outcome = 'fail';
      else if (outcome === 'unknown' && (num(xct[1]) ?? 0) > 0) outcome = 'pass';
    }
    // Swift prints two summaries and a grep-filtered log can keep parts of both, which can count
    // one failure twice and produce a negative pass count.
    // A negative pass count is arithmetic rather than evidence, so it is left unsaid.
    const passed = (counts.total ?? 0) - (counts.failed ?? 0) - (counts.skipped ?? 0);
    if (passed >= 0) counts.passed = passed;
    return { runner: 'swift', outcome, counts, rule: 'swift.summary' };
  },
  playwright: (t) => {
    const passed = lastMatch(/^\s*(\d+) passed(?: \([^)]*\))?\s*$/m, t);
    const failed = lastMatch(/^\s*(\d+) failed\s*$/m, t);
    const skipped = lastMatch(/^\s*(\d+) skipped\s*$/m, t);
    const flaky = lastMatch(/^\s*(\d+) flaky\s*$/m, t);
    if (!passed && !failed && !skipped && !flaky) {
      if (/^Error: No tests found\b/m.test(t)) return nothing('playwright', true);
      // The server that it wants to test stands already, or another program at its address.
      return /^Error: \S+ is already used, make sure that nothing is running\b/m.test(t)
        ? {
            runner: 'playwright',
            outcome: 'unknown',
            stopped: 'port-in-use',
            rule: 'playwright.port',
          }
        : undefined;
    }
    const counts: VerificationCounts = {
      passed: num(passed?.[1]) ?? 0,
      failed: num(failed?.[1]) ?? 0,
      skipped: (num(skipped?.[1]) ?? 0) + (num(flaky?.[1]) ?? 0),
    };
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    // Tests that it did not come to, because it was stopped or gave up, stand beside those that passed.
    const isWhole = !/^\s+[1-9]\d* (?:interrupted|did not run)\s*$/m.test(t);
    // It interrupts them as well where too many failed, or where all of them took too long.
    const isStopped =
      !counts.failed && /^\s+[1-9]\d* interrupted\s*$/m.test(t) && !/\bTimed out waiting\b/.test(t);
    return {
      runner: 'playwright',
      outcome: isWhole ? outcomeFromCounts(counts) : 'fail',
      ...(isStopped ? { stopped: 'interrupted' as const } : {}),
      counts,
      // Other programs print `12 passed` as well, and only this one says the time behind it.
      rule: /\(/.test(passed?.[0] ?? '') ? 'playwright.summary' : 'playwright.part',
    };
  },
  mocha: (t) => {
    const passing = lastMatch(/^\s*(\d+) passing(?: \(\d)?/m, t);
    const failing = lastMatch(/^\s*(\d+) failing/m, t);
    const pending = lastMatch(/^\s*(\d+) pending/m, t);
    if (!passing && !failing)
      return /^\W*Error: No test files found\b/m.test(t) ? nothing('mocha', true) : undefined;
    const counts: VerificationCounts = {
      passed: num(passing?.[1]) ?? 0,
      failed: num(failing?.[1]) ?? 0,
      skipped: num(pending?.[1]) ?? 0,
    };
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    const rule = passing?.[0].includes('(') ? 'mocha.summary' : 'mocha.part';
    return { runner: 'mocha', outcome: outcomeFromCounts(counts), counts, rule };
  },
  deno: (t) => {
    const m = lastMatch(DENO_END, t);
    if (!m) return /^error: No test modules found\b/m.test(t) ? nothing('deno', true) : undefined;
    const [passed, failed, skipped] = [num(m[2]) ?? 0, num(m[3]) ?? 0, num(m[4]) ?? 0];
    const counts = { passed, failed, skipped, total: passed + failed + skipped };
    const outcome = m[1] === 'FAILED' ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'deno', outcome, counts, rule: 'deno.summary' };
  },
  // `node --test` prints TAP when piped on older Node and the `spec` reporter by default since
  // Node 22, so a store recorded today is almost all `ℹ pass N`. Both are summed rather than
  // read from the last block: one call often runs several suites (`a && b`), and each process
  // prints its own summary, and taking the last would report on the final suite as if it were the
  // whole run.
  'node-test': (t) => {
    const tap = sumLabelled(/^# (pass|fail) (\d+)$/gm, t);
    const spec = sumLabelled(/^ℹ (pass|fail) (\d+)$/gm, t);
    const hit = spec ?? tap;
    // It found none of the files that it was given.
    if (!hit) return /^Could not find '/m.test(t) ? nothing('node-test', true) : undefined;
    // A test that was cancelled did not pass, and node ends with an error for it.
    let failed = hit.fail;
    for (const [, n] of t.matchAll(spec ? /^ℹ cancelled (\d+)$/gm : /^# cancelled (\d+)$/gm))
      failed += Number(n);
    const sign = spec ? 'ℹ' : '#';
    // The end of the list alone: nothing failed, and whether there was a test at all was cut away.
    if (!new RegExp(`^${sign} pass \\d`, 'm').test(t) && failed === 0)
      return { runner: 'node-test', outcome: 'unknown', rule: 'node-test.part' };
    let skipped = 0;
    for (const [, n] of t.matchAll(new RegExp(`^${sign} (?:skipped|todo) (\\d+)$`, 'gm')))
      skipped += Number(n);
    const counts: VerificationCounts = {
      passed: hit.pass,
      failed,
      ...(skipped > 0 ? { skipped } : {}),
    };
    counts.total = hit.pass + failed + skipped;
    // One that was cancelled or failed is in the number of all, also where its own line is not here.
    let tests = 0;
    for (const [, n] of t.matchAll(new RegExp(`^${sign} tests (\\d+)$`, 'gm'))) tests += Number(n);
    return {
      runner: 'node-test',
      outcome: outcomeFromCounts(counts),
      counts,
      ...(tests === counts.total && failed === 0 ? { allTold: true } : {}),
      rule: spec ? 'node-test.spec' : 'node-test.tap',
    };
  },
  // `astro check && astro build` is the shape of an Astro project's build script. The check
  // prints its totals as a list under a header, so the count is not on the line that names it.
  astro: (t) => {
    const check = lastMatch(/^Result \(\d+ files?\):[ \t]*\n-[ \t]*(\d+) errors?/m, t);
    if (check) {
      const failed = num(check[1]) ?? 0;
      return {
        runner: 'astro',
        outcome: failed > 0 ? 'fail' : 'pass',
        counts: { failed },
        rule: 'astro.check',
      };
    }
    // The build only runs if the check passed, and only says this once it has finished.
    if (/\[build\] Complete!/.test(t))
      return { runner: 'astro', outcome: 'pass', rule: 'astro.build' };
    return undefined;
  },
  dotnet: (t) => {
    const m = lastMatch(
      /(Passed|Failed)!\s+-\s+Failed:\s+(\d+),\s+Passed:\s+(\d+),\s+Skipped:\s+(\d+),\s+Total:\s+(\d+)/,
      t,
    );
    if (!m && /^\s*No test (?:is available in|matches the given testcase filter)/m.test(t))
      return nothing('dotnet');
    if (!m) return undefined;
    const counts: VerificationCounts = {
      failed: num(m[2]),
      passed: num(m[3]),
      skipped: num(m[4]),
      total: num(m[5]),
    };
    return { runner: 'dotnet', outcome: outcomeFromCounts(counts), counts, rule: 'dotnet.summary' };
  },
  rspec: (t) => {
    const m = lastMatch(
      /^(\d+) examples?, (\d+) failures?(?:, (\d+) pending)?(, [1-9]\d* errors?)?/m,
      t,
    );
    if (!m) return undefined;
    const counts: VerificationCounts = {
      total: num(m[1]),
      failed: num(m[2]),
      skipped: num(m[3]) ?? 0,
    };
    counts.passed = (counts.total ?? 0) - (counts.failed ?? 0) - (counts.skipped ?? 0);
    // An error outside of the examples fails the run, and none of the counts shows it.
    const outcome = m[4] ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'rspec', outcome, counts, rule: 'rspec.summary' };
  },
  mix: (t) => {
    const m = lastMatch(
      /^(\d+) tests?, (\d+) failures?((?:, \d+ (?:excluded|skipped|invalid))*)/m,
      t,
    );
    if (!m) return undefined;
    let skipped = 0;
    for (const [n] of (m[3] ?? '').matchAll(/\d+/g)) skipped += Number(n);
    const counts: VerificationCounts = { total: num(m[1]), failed: num(m[2]) };
    if (skipped > 0) counts.skipped = skipped;
    counts.passed = (counts.total ?? 0) - (counts.failed ?? 0) - skipped;
    return { runner: 'mix', outcome: outcomeFromCounts(counts), counts, rule: 'mix.summary' };
  },
  phpunit: (t) => {
    const ok = lastMatch(/^OK \((\d+) tests?, \d+ assertions?\)/m, t);
    if (ok)
      return {
        runner: 'phpunit',
        outcome: 'pass',
        counts: { total: num(ok[1]), passed: num(ok[1]), failed: 0 },
        rule: 'phpunit.ok',
      };
    const m = lastMatch(/^Tests: (\d+), Assertions: \d+((?:, [A-Z][A-Za-z ]*: \d+)*)/m, t);
    if (!m) return undefined;
    const sum = (names: RegExp) =>
      [...(m[2] ?? '').matchAll(/([A-Z][A-Za-z ]*): (\d+)/g)].reduce(
        (n, [, name = '', many]) => n + (names.test(name) ? Number(many) : 0),
        0,
      );
    const [total, failed, skipped] = [
      Number(m[1]),
      sum(/^(?:Errors|Failures)$/),
      sum(/^(?:Skipped|Incomplete)$/),
    ];
    // Its settings say whether a warning, or a test that checks nothing, fails the run.
    const hasIssues = sum(/^(?!Errors|Failures|Skipped|Incomplete)/) > 0;
    const counts: VerificationCounts = {
      total,
      failed,
      ...(skipped > 0 ? { skipped } : {}),
      passed: Math.max(0, total - failed - skipped),
    };
    return {
      runner: 'phpunit',
      outcome: failed === 0 && hasIssues ? 'unknown' : outcomeFromCounts(counts),
      counts,
      rule: 'phpunit.summary',
    };
  },
  // Without the lines of single classes, which end with the time they took.
  maven: (t) => {
    const all = [
      ...t.matchAll(
        /^(?:\[\w+\]\s+)?Tests run: (\d+), Failures: (\d+), Errors: (\d+)(?:, Skipped: (\d+))?\s*$/gm,
      ),
    ];
    if (all.length === 0)
      return /^(?:\[\w+\]\s+)?(?:Tests are skipped\.|No tests to run\.)\s*$/m.test(t)
        ? nothing('maven')
        : undefined;
    const sum = (part: number) => all.reduce((n, m) => n + (num(m[part]) ?? 0), 0);
    const [total, failed, skipped] = [sum(1), sum(2) + sum(3), sum(4)];
    return {
      runner: 'maven',
      outcome: failed > 0 ? 'fail' : total > 0 ? 'pass' : 'unknown',
      counts: { total, failed, skipped, passed: total - failed - skipped },
      rule: 'maven.summary',
    };
  },
  // Gradle gives no counts, and says of each task when it had nothing to do. Redaction can hide its name.
  gradle: (t) => {
    const tasks = [
      ...t.matchAll(/^> Task (?:\S*:test\w*|\[contents suppressed\])(?: ([A-Z-]+))?[ \t]*$/gm),
    ];
    const none =
      tasks.length > 0 && tasks.every(([, state]) => /^(?:NO-SOURCE|SKIPPED)$/.test(state ?? ''));
    if (/^BUILD FAILED\b/m.test(t))
      return { runner: 'gradle', outcome: 'fail', rule: 'gradle.end' };
    if (none) return nothing('gradle');
    if (!/^BUILD SUCCESSFUL\b/m.test(t)) return undefined;
    const rule = tasks.length > 0 ? 'gradle.end' : 'gradle.built';
    return { runner: 'gradle', outcome: 'pass', rule };
  },
  'vite-build': (t) => {
    const isBad = /^(?:✗ Build failed in |error during build:)/m.test(t);
    return isBad || /^✓ built in /m.test(t)
      ? { runner: 'vite-build', outcome: isBad ? 'fail' : 'pass', rule: 'vite.end' }
      : undefined;
  },
  'golangci-lint': (t) => {
    const issues = lastMatch(/^(\d+) issues[.:]\s*$/m, t);
    if (!issues) return undefined;
    const failed = Number(issues[1]);
    const outcome = failed > 0 ? 'fail' : 'pass';
    return { runner: 'golangci-lint', outcome, counts: { failed }, rule: 'golangci.issues' };
  },
  // It runs the scripts of several packages, and says at its end how many went well.
  turbo: (t) => {
    const tasks = lastMatch(/^\s*Tasks:\s+(\d+) successful, (\d+) total\s*$/m, t);
    if (!tasks && !/^\s*Failed:\s+\S+#\S/m.test(t)) return undefined;
    const isGood = tasks !== undefined && tasks[1] === tasks[2];
    if (isGood && tasks[2] === '0') return nothing('turbo');
    return { runner: 'turbo', outcome: isGood ? 'pass' : 'fail', rule: 'turbo.tasks' };
  },
  mypy: (t) => {
    const found = lastMatch(/^Found (\d+) errors? in \d+ files?\b/m, t);
    if (found)
      return {
        runner: 'mypy',
        outcome: 'fail',
        counts: { failed: num(found[1]) },
        rule: 'mypy.found',
      };
    return /^Success: no issues found in \d+ source files?/m.test(t)
      ? { runner: 'mypy', outcome: 'pass', counts: { failed: 0 }, rule: 'mypy.success' }
      : undefined;
  },
  pyright: (t) => {
    const m = lastMatch(/^(\d+) errors?, \d+ warnings?, \d+ (?:informations?|notes?)\b/m, t);
    if (!m) return undefined;
    const failed = Number(m[1]);
    const outcome = failed > 0 ? 'fail' : 'pass';
    return { runner: 'pyright', outcome, counts: { failed }, rule: 'pyright.summary' };
  },
  ruff: (t) => {
    // `Found 3 errors (2 fixed, 1 remaining).`
    const found = lastMatch(/^Found (\d+) errors?(?: \(\d+ fixed, (\d+) remaining\))?\.\s*$/m, t);
    if (found) {
      const failed = Number(found[2] ?? found[1]);
      const outcome = failed > 0 ? 'fail' : 'pass';
      return { runner: 'ruff', outcome, counts: { failed }, rule: 'ruff.found' };
    }
    if (/^warning: No Python files found\b/m.test(t)) return nothing('ruff');
    if (/^\d+ files? would be reformatted\b/m.test(t))
      return { runner: 'ruff', outcome: 'fail', rule: 'ruff.format' };
    return /^All checks passed!|^\d+ files? already formatted\s*$/m.test(t)
      ? { runner: 'ruff', outcome: 'pass', rule: 'ruff.passed' }
      : undefined;
  },
  tsc: (t) => {
    const found = lastMatch(TSC_END, t);
    if (found)
      return {
        runner: 'tsc',
        outcome: Number(found[1]) > 0 ? 'fail' : 'pass',
        counts: { failed: num(found[1]) },
        rule: 'tsc.found',
      };
    // Not the lines that a search prints, with the name of a file and a number in front.
    const errors = t.match(/^(?!\S+?:\d+:\D).*\berror TS\d+:/gm);
    if (errors)
      return {
        runner: 'tsc',
        outcome: 'fail',
        counts: { failed: errors.length },
        rule: 'tsc.errors',
      };
    return undefined;
  },
  eslint: (t) => {
    const m = lastMatch(/✖ (\d+) problems? \((\d+) errors?, (\d+) warnings?\)/, t);
    if (m)
      return {
        runner: 'eslint',
        outcome: Number(m[2]) > 0 ? 'fail' : 'pass',
        counts: { failed: num(m[2]) },
        rule: 'eslint.summary',
      };
    return /^(?:No files matching the pattern .* were found\.|You are linting .* all of the files .* are ignored\.)/m.test(
      t,
    )
      ? nothing('eslint', true)
      : undefined;
  },
  biome: (t) => {
    const m = lastMatch(BIOME_END, t);
    if (m)
      return {
        runner: 'biome',
        outcome: Number(m[1]) > 0 ? 'fail' : 'pass',
        counts: { failed: num(m[1]) },
        rule: 'biome.errors',
      };
    if (/Checked [1-9]\d* files? in/.test(t))
      return { runner: 'biome', outcome: 'pass', rule: 'biome.checked' };
    return /Checked 0 files in/.test(t)
      ? nothing('biome', /^\s*× No files were processed\b/m.test(t))
      : undefined;
  },
};

/** Alias parsers for runners whose output matches an existing parser. */
const ALIASES: Record<string, string[]> = {
  'npm-script': [
    'vitest',
    'jest',
    'playwright',
    'mocha',
    'node-test',
    'tsc',
    'eslint',
    'biome',
    'ruff',
    'pytest',
    'unittest',
    'astro',
    'vite-build',
  ],
  clippy: ['cargo'],
  'cargo-build': ['cargo'],
  'go-build': ['go'],
  'swift-build': ['swift'],
  make: 'vitest jest pytest cargo go unittest mocha node-test playwright tsc mypy pyright eslint ruff biome'.split(
    ' ',
  ),
  // Go last: its lines begin with a word that others print too.
  script:
    'vitest jest pytest unittest cargo node-test mocha playwright rspec mix phpunit dotnet go'.split(
      ' ',
    ),
};

/**
 * Which method each parser reports on. Several runners print the same summary line, as `tsc` and
 * `biome` both end with "Found N errors", so when a package-manager script hides the real
 * binary, the alias order alone decides who claims the output. Trying same-method parsers first
 * keeps `pnpm lint` from being reported as a typecheck.
 */
export const RUNNER_METHOD: Record<string, string> = {
  vitest: 'test',
  maven: 'test',
  gradle: 'test',
  jest: 'test',
  playwright: 'test',
  mocha: 'test',
  'node-test': 'test',
  pytest: 'test',
  unittest: 'test',
  cargo: 'test',
  go: 'test',
  swift: 'test',
  dotnet: 'test',
  rspec: 'test',
  mix: 'test',
  phpunit: 'test',
  deno: 'test',
  astro: 'build',
  'vite-build': 'build',
  'go-build': 'build',
  'cargo-build': 'build',
  clippy: 'lint',
  mypy: 'typecheck',
  pyright: 'typecheck',
  tsc: 'typecheck',
  eslint: 'lint',
  biome: 'lint',
  ruff: 'lint',
  'golangci-lint': 'lint',
};

/** A run whose numbers are good, and which says in another line that it failed. */
function withTrouble(summary: RunnerSummary, text: string): RunnerSummary {
  const { runner, outcome } = summary;
  if (
    runner === 'node-test' &&
    summary.rule === 'node-test.spec' &&
    (summary.counts?.failed ?? 0) > 0
  ) {
    const failingSection = text.split(/^✖ failing tests:$/m)[1];
    if (
      failingSection !== undefined &&
      (failingSection.match(/^✖ /gm)?.length ?? 0) > (summary.counts?.failed ?? 0)
    )
      return { ...summary, outsideHook: true };
  }
  const trouble = outcome === 'fail' ? undefined : troubleOf(runner, text);
  if (!trouble) return summary;
  // Cargo runs no test before it has compiled all of them.
  const first = runner === 'cargo' ? text.search(/^test result: /m) : -1;
  const isBefore =
    first > 0 &&
    /^error: could not compile /m.test(text.slice(0, first)) &&
    !troubleOf(runner, text.slice(first));
  const end = lastMatch(RESULT_LINE[runner] ?? /(?!)/, text);
  const below = end ? end.index + end[0].length : text.length;
  const isBehind =
    !troubleOf(runner, text.slice(0, below)) && mayBeOfNext(runner, text.slice(below));
  return {
    ...summary,
    outcome: 'fail',
    ...(trouble === 'words' ? { byWords: true } : {}),
    ...(isBefore ? { isBefore } : {}),
    ...(isBehind ? { isBehind } : {}),
  };
}

/** Where the last line of a result stands, for runners that say below it that they broke. */
const RESULT_LINE: Readonly<Record<string, RegExp>> = {
  cargo: /^test result: .*$/m,
  swift: /^.*(?:Test run with \d+ tests?|\bExecuted \d+ tests?, with ).*$/m,
  dotnet: /^.*(?:Passed|Failed)!\s+-\s+Failed:.*$/m,
  maven: /^(?:\[\w+\]\s+)?Tests run: .*$/m,
};

/** What its numbers say, when another run failed above it, or below it. */
export const withoutOthers = (
  { isBefore, isBehind, ...summary }: RunnerSummary,
  others: { before: boolean; behind: boolean },
): RunnerSummary => {
  const isOfOther = (isBefore && others.before) || (isBehind && others.behind);
  if (!isOfOther) return summary;
  const { byWords, ...bare } = summary;
  return { ...bare, outcome: outcomeFromCounts(summary.counts) };
};

/** What its numbers say, when its good end proves that a test printed the words of its failure. */
export const withoutWords = ({ byWords, ...summary }: RunnerSummary): RunnerSummary =>
  byWords ? { ...summary, outcome: outcomeFromCounts(summary.counts) } : summary;

/**
 * Parses runner output into a summary. Tries the classified runner first, then any aliases,
 * ordered so that parsers for the method we believe we are running are consulted before the
 * rest. Returns undefined when nothing recognizable was printed; the caller then falls back to
 * the exit status and must say so.
 */
export function parseRunnerOutput(
  runner: string,
  rawOutput: string,
  method?: string,
): RunnerSummary | undefined {
  return summaryOf(runner, stripAnsi(rawOutput), method);
}

function summaryOf(runner: string, text: string, method?: string): RunnerSummary | undefined {
  const found = firstOf(runner, text, method);
  return found && withTrouble(found, text);
}

function firstOf(runner: string, text: string, method?: string): RunnerSummary | undefined {
  const direct = parsers[runner]?.(text);
  // `gradle build` builds also where there is no test, and that it did says nothing of the tests.
  const isOther =
    method === 'test' ? direct?.rule === 'gradle.built' : direct?.rule === 'gradle.none';
  if (direct && !isOther) return direct;
  const aliases = ALIASES[runner] ?? [];
  const ordered =
    method === undefined
      ? aliases
      : [
          ...aliases.filter((a) => RUNNER_METHOD[a] === method),
          ...aliases.filter((a) => RUNNER_METHOD[a] !== method),
        ];
  for (const alias of ordered) {
    const r = parsers[alias]?.(text);
    if (r && !isOfTheOther(r, text)) return r;
  }
  return undefined;
}

/**
 * `Found 1 error.` is the end of Biome and of Ruff. That one names its rules and what it can repair,
 * and this one says above it how many files it checked.
 */
const isOfTheOther = ({ rule }: RunnerSummary, text: string): boolean =>
  rule === 'biome.errors'
    ? /^\S+\.pyi?:\d+:\d+: [A-Z]+\d+ |^ *--> \S+\.pyi?:\d+|^\[\*\] \d+ fixable /m.test(text)
    : rule === 'ruff.found' && /^Checked \d+ files? in /m.test(text);

/** Whether a script printed the failure of another program beside this one. */
export const hasFailureBeside = ({ runner: read }: RunnerSummary, text: string): boolean =>
  (ALIASES.make ?? []).some((name) => {
    if (name === read) return false;
    const one = parsers[name]?.(text);
    // What Jest could not compile it shows itself, with blanks before the line.
    if (one?.rule === 'tsc.errors' && !/^\S.*\berror TS\d+:/m.test(text)) return false;
    return one?.outcome === 'fail' && !isOfTheOther(one, text);
  });

/**
 * The failures of other runners that a script started beside this one. `npm run check` may lint and
 * test, and only one of the two results is read as its own.
 */
export const failuresBeside = (
  { runner: read }: RunnerSummary,
  runner: string,
  text: string,
): RunnerSummary[] =>
  (ALIASES[runner] ?? [])
    .filter((name) => name !== read && SUMMARY_END[name])
    .flatMap((name) => summariesOf(name, text, RUNNER_METHOD[name]))
    .filter((one) => one.outcome === 'fail' && isClosing(one) && !isOfTheOther(one, text));

/**
 * Where the summary of one run ends, for runners that print one per run. A command that starts two
 * suites, or one suite per package, prints several, and the last one says nothing about the others.
 */
const SUMMARY_END: Readonly<Record<string, RegExp>> = {
  vitest: /^\s*Tests\s+.+?\(\d+\)[ \t]*$(?:\n\s*(?:Type )?Errors\s.*$)*/gm,
  jest: /^Tests:\s+.+?\d+\s+total\s*$/gm,
  pytest: new RegExp(PYTEST_END.source, 'gm'),
  unittest: new RegExp(UNITTEST_END.source, 'gm'),
  playwright: /^\s*\d+ passed(?: \([^)]*\))?\s*$/gm,
  xcodebuild: /\*\* (?:TEST|BUILD) (?:SUCCEEDED|FAILED|EXECUTE FAILED) \*\*/g,
  dotnet:
    /(?:Passed|Failed)!\s+-\s+Failed:\s+\d+,\s+Passed:\s+\d+,\s+Skipped:\s+\d+,\s+Total:\s+\d+/g,
  rspec: /^\d+ examples?, \d+ failures?/gm,
  mix: /^\d+ tests?, \d+ failures?/gm,
  deno: new RegExp(DENO_END.source, 'gm'),
  phpunit: /^(?:OK \(\d+ tests?|Tests: \d+, Assertions:)/gm,
  'node-test':
    /^(?:ℹ|#) fail \d+[ \t]*$(?:\r?\n(?:ℹ|#) (?:cancelled|skipped|todo|duration_ms) .*$)*/gm,
  mocha: /^\s*\d+ passing(?: \(.*\))?[ \t]*$(?:\n\s*\d+ (?:pending|failing)[ \t]*$)*/gm,
  mypy: /^(?:Found \d+ errors? in \d+ files?\b|Success: no issues found in \d+ source files?).*$/gm,
  ruff: /^(?:Found \d+ errors?(?: \(.*\))?\.|All checks passed!)[ \t]*$/gm,
  tsc: new RegExp(TSC_END.source, 'gm'),
  biome: new RegExp(BIOME_END.source, 'gm'),
  eslint: /✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)/g,
  'golangci-lint': /^\d+ issues[.:][ \t]*$/gm,
  gradle: /^BUILD (?:SUCCESSFUL|FAILED)\b/gm,
  'vite-build': /^(?:✓ built in|✗ Build failed in) /gm,
};

/**
 * Whether this is a result as only its runner prints it. A line of a compiler, or a number of tests
 * alone, may be that of any program that ran the same or counts something else.
 */
export const isClosing = ({ rule }: RunnerSummary) =>
  !/^(?:tsc|go-build)\.errors$|\.(?:part|compile-error)$/.test(rule);

/** Whether these numbers are those of one run. Other runners are counted over all that is there. */
export const isOfOneRun = ({ runner, rule }: RunnerSummary) =>
  SUMMARY_END[runner] !== undefined && rule !== 'tsc.errors';

/** `packages/api test: ` in front of every line is the package manager's, not the runner's. */
export function withoutPackagePrefix(text: string): string {
  const times = new Map<string, number>();
  for (const [prefix] of text.matchAll(/^[\w@./-]+ [\w:-]+: /gm))
    times.set(prefix, (times.get(prefix) ?? 0) + 1);
  return text.replace(
    /^(?!Test Suites: )[\w@./-]+ [\w:-]+: (?=\s|Tests|Test Suites|=|\d|#|ℹ|Found|test result)/gm,
    // `Smoke checks: 1 failed` is a line of a program. A folder, or a second line, shows a package.
    (prefix) => (/^\S*[@./]/.test(prefix) || (times.get(prefix) ?? 0) > 1 ? '' : prefix),
  );
}

/** Every summary in the output, in order. One for a runner that adds its suites up itself. */
export const parseRunnerSummaries = (
  runner: string,
  rawOutput: string,
  method?: string,
): RunnerSummary[] => summariesOf(runner, withoutPackagePrefix(stripAnsi(rawOutput)), method);

/** The same, of a text that has no colours and no names of packages before its lines. */
export function summariesOf(runner: string, text: string, method?: string): RunnerSummary[] {
  const first = summaryOf(runner, text, method);
  if (!first) return [];
  const end = SUMMARY_END[first.runner];
  const parser = parsers[first.runner];
  if (!end || !parser) return [first];
  const out: RunnerSummary[] = [];
  let start = 0;
  const ends = [...text.matchAll(end)];
  for (const [i, match] of ends.entries()) {
    // The whole line belongs to this summary.
    const newline = text.indexOf('\n', match.index + match[0].length);
    const stop = newline < 0 ? text.length : newline;
    const summary = parser(text.slice(start, stop));
    // A line about its end stands in its last lines or below them, before the next one.
    const about = text.slice(i > 0 ? match.index : 0, ends[i + 1]?.index);
    if (summary) out.push(withTrouble(summary, about));
    start = stop;
  }
  // A run that found no test prints no numbers, and ends with an error.
  const none = out.length > 0 ? parser(text.slice(start)) : undefined;
  if (none?.stopped === 'no-tests-ran') out.push(none);
  return out.length > 0 ? out : [first];
}

/**
 * The lines in which results of this kind end, with the runner of each, in their order. `runners`:
 * those of the checks that may have printed them. A script may start any that it is known for.
 */
export function endsOfResults(
  runners: readonly string[],
  lines: readonly string[],
  method: string,
): Array<{ line: number; runner: string }> {
  const text = lines.join('\n');
  const names = new Set(runners.flatMap((runner) => [runner, ...(ALIASES[runner] ?? [])]));
  const found = [...names]
    .filter((name) => RUNNER_METHOD[name] === method && SUMMARY_END[name])
    .flatMap((runner) =>
      [...text.matchAll(SUMMARY_END[runner] as RegExp)].map((match) => ({
        end: match.index + match[0].trimEnd().length,
        runner,
      })),
    )
    .sort((a, b) => a.end - b.end);
  let [line, begins] = [0, 0];
  return found.map(({ end, runner }) => {
    while (begins + (lines[line]?.length ?? end) < end) {
      begins += (lines[line]?.length ?? 0) + 1;
      line += 1;
    }
    return { line, runner };
  });
}

/** Several runs of one kind as one: a single failure is a failure, and the counts add up. */
export function addSummaries(summaries: readonly RunnerSummary[]): RunnerSummary | undefined {
  const [first, ...others] = summaries;
  if (!first || others.length === 0) return first;
  const counts: VerificationCounts = {};
  let outcome: VerificationOutcome = 'unknown';
  for (const summary of summaries) {
    for (const key of ['passed', 'failed', 'skipped', 'total'] as const) {
      const n = summary.counts?.[key];
      if (n !== undefined) counts[key] = (counts[key] ?? 0) + n;
    }
    if (summary.outcome === 'fail') outcome = 'fail';
    else if (summary.outcome === 'pass' && outcome !== 'fail') outcome = 'pass';
  }
  const isOpen = summaries.some((one) => one.outcome === 'unknown' && !ranNothing(one));
  if (outcome === 'pass' && isOpen) outcome = 'unknown';
  return {
    runner: first.runner,
    rule: first.rule,
    outcome,
    ...(Object.keys(counts).length > 0 ? { counts } : {}),
    ...(summaries.every(({ allTold }) => allTold) ? { allTold: true } : {}),
    ...(summaries.some(({ outsideHook }) => outsideHook) ? { outsideHook: true } : {}),
  };
}

/** What package managers print under a script that failed. */
const SCRIPT_FAILED =
  /^\s*(?:\[?ELIFECYCLE\]?\s|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL|npm (?:ERR!|error) (?:Lifecycle script|Test failed|code (?:ELIFECYCLE|[1-9]\d*\b))|error Command failed with exit code|error: (?:test|\d+ targets?) failed\b|error: script ".*" exited with code)/m;

const either = (...forms: RegExp[]) =>
  new RegExp(forms.map(({ source }) => source).join('|'), 'im');
/** How package managers and tools say that they have no script, target or command of that name. */
const NO_SCRIPT = either(
  /^npm (?:ERR!|error) missing script: "?([\w:./-]+)/,
  /^\s*\[?ERR_PNPM_NO_SCRIPT\w*\]?\s+missing script: "?([\w:./-]+)/,
  /^\s*(?:\[?ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\]?|error)\s+Command "([\w:./-]+)" not found/,
  /^Usage Error: Couldn't find a script named "([\w:./-]+)"/,
  /^error: Script not found "([\w:./-]+)"/,
  /^g?make: \*\*\* No rule to make target [`']([\w:./-]+)'\./,
  /^g?make: \*\*\* No targets specified and no makefile found/,
  /^Task (?:'([\w:./-]+)' not found in |not found: ([\w:./-]+))/,
  /^error: no such command: `([\w-]+)`/,
  /^error: Failed to spawn: `([^`]+)`/,
  /^\S*python[\d.]*: No module named '?([\w.]+)/,
  /^\S*python[\d.]*: Error while finding module specification for '([\w.]+)'/,
  /^npm (?:ERR!|error) (?:could not determine executable to run|code (?:E404|ENOTCACHED|ENOTFOUND))/,
  /^npm (?:ERR!|error) npx canceled due to missing packages/,
  // What `npx tsc` finds where TypeScript is not installed.
  /^\s*This is not the tsc command you are looking for/,
);
/** How a shell, or make, says that it found no such program. */
const NO_PROGRAM = either(
  /^\S+?:(?:\d+:)? (?:command not found|no such file or directory|permission denied): (\S+)$/,
  /^\S+?: (?:line \d+: |\d+: )?([^\s:]+): (?:command not found|not found|no such file or directory|permission denied)$/,
);
const BY_A_SHELL = /^(?:\S*\/)?(?:zsh|bash|sh|dash|\(eval\)|g?make)(?::|\[)/;
/** What stands below the words of a script that failed. */
const BY_A_MANAGER =
  /^\s*(?:npm (?:ERR!|error)|g?make(?:\[\d+\])?: \*\*\*|\[?ELIFECYCLE|\[?WARN|error Command failed|info Visit|$)/;
/** Lines at the end of an output that are looked at, because tests may print such words too. */
const LAST_LINES = 15;

/** npm reads this file before it begins a script. So it began none, unless one is announced. */
const NO_PACKAGE = /^npm (?:ERR!|error) (?:enoent |Error: )?Could not read package\.json/i;
const BY_NPM = /^(?:npm (?:ERR!|error)|$)/i;
const SCRIPT_BEGAN = /^> \S/m;
/**
 * How others say that they did not begin: there is no project, a package that it needs is not there,
 * there is no configuration of the name that they were given, or TypeScript was given files beside its
 * configuration.
 */
const NOT_BEGUN: Readonly<Record<string, RegExp>> = {
  cargo: /^error: (?:could not find `Cargo\.toml` in |no matching package (?:named|found))/m,
  go: /^go: (?:go\.mod file not found|cannot find main module)|^pattern \S+: directory prefix \S+ does not contain main module/m,
  tsc: /^error TS(?:5057|5058|5112):/m,
};
/** The program that says that it did not begin. */
export const notBegun = (output: string): string | undefined =>
  Object.entries(NOT_BEGUN).find(([, says]) => says.test(output))?.[0];

/**
 * The script or program that is not there, when that is why a command failed. Shells say so with
 * 127, or 126 for a file that cannot be run; package managers only with words.
 */
export function absentProgram(
  rawOutput: string,
  code: number | undefined,
): { name?: string } | undefined {
  const lines = stripAnsi(rawOutput).trimEnd().split(/\r?\n/).slice(-LAST_LINES);
  const nameIn = (found: RegExpExecArray | null) => {
    const name = found?.slice(1).find((part) => part !== undefined);
    return name === undefined ? {} : { name };
  };
  const script = NO_SCRIPT.exec(lines.join('\n'));
  if (script) return nameIn(script);
  const noPackage = lines.findIndex((line) => NO_PACKAGE.test(line));
  // A test can print such words of another npm. What stopped the command stands at its end.
  if (noPackage >= 0 && lines.slice(noPackage).every((line) => BY_NPM.test(line)))
    return SCRIPT_BEGAN.test(rawOutput) ? {} : { name: 'npm' };
  if (code === 127 || code === 126) return nameIn(NO_PROGRAM.exec(lines.join('\n')));
  const last = lines.findLast((line) => !BY_A_MANAGER.test(line)) ?? '';
  return BY_A_SHELL.test(last) && NO_PROGRAM.test(last) ? nameIn(NO_PROGRAM.exec(last)) : undefined;
}

/**
 * Where the output says that a step failed. Only facts/outputs.ts asks it, until the judge itself
 * keeps what a run printed up to its result.
 */
export function printedFailure(rawOutput: string): { at: number; coverage: boolean } | undefined {
  const text = stripAnsi(rawOutput);
  const [coverage] = missedCoverage(text);
  if (coverage !== undefined) return { at: coverage, coverage: true };
  const script = SCRIPT_FAILED.exec(text);
  return script ? { at: script.index, coverage: false } : undefined;
}

/** Whether a package manager says that a script of it failed. */
export const scriptFailed = (output: string): boolean => SCRIPT_FAILED.test(output);

export const KNOWN_RUNNER_PARSERS = Object.keys(parsers);
