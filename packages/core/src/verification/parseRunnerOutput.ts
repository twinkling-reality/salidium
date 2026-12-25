import type { VerificationCounts, VerificationOutcome } from '../state/runState.ts';

export interface RunnerSummary {
  runner: string;
  outcome: VerificationOutcome;
  counts?: VerificationCounts;
  /** The number of all tests is that of the others together, so none of another kind is hidden. */
  addsUp?: true;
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

const UNITTEST_END = /^Ran (\d+) tests? in [\d.]+s\s*^(OK|FAILED|NO TESTS RAN)(?: \(([^)\n]*)\))?/m;

const parsers: Record<string, Parser> = {
  'go-build': (t) =>
    /^(?:vet: )?[\w./-]+\.go:\d+(?::\d+)?: /m.test(t)
      ? { runner: 'go-build', outcome: 'fail', rule: 'go-build.errors' }
      : undefined,
  vitest: (t) => {
    const tests = lastMatch(/^\s*Tests\s+(.+?)\s*\((\d+)\)\s*$/m, t);
    const files = lastMatch(/^\s*Test Files\s+(.+?)\s*\((\d+)\)\s*$/m, t);
    const src = tests ?? files;
    if (!src) {
      if (/No test files found/i.test(t))
        return { runner: 'vitest', outcome: 'unknown', rule: 'vitest.none' };
      return undefined;
    }
    const counts = tokenCounts(src[1] ?? '');
    counts.total = num(src[2]);
    // A file that did not load, and an error outside every test, have no test to be counted as.
    const broken =
      /\d+ failed/.test(files?.[1] ?? '') || /^\s*Errors\s+[1-9]\d* errors?\s*$/m.test(t);
    const outcome = broken ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'vitest', outcome, counts, rule: 'vitest.summary' };
  },
  jest: (t) => {
    const m = lastMatch(/^Tests:\s+(.+?),\s*(\d+)\s+total\s*$/m, t);
    if (!m && /^No tests found\b(?!.*exiting with code [1-9])/m.test(t))
      return { runner: 'jest', outcome: 'unknown', rule: 'jest.none' };
    if (!m) return undefined;
    const counts = tokenCounts(m[1] ?? '');
    counts.total = num(m[2]);
    const outcome = /^Test Suites:.*?\d+ failed/m.test(t) ? 'fail' : outcomeFromCounts(counts);
    return { runner: 'jest', outcome, counts, rule: 'jest.summary' };
  },
  pytest: (t) => {
    const m = lastMatch(/^=+\s+(.+?)\s+in\s+[\d.]+s(?:\s+\([^)]*\))?\s+=+\s*$/m, t);
    if (!m) {
      if (/no tests ran/i.test(t))
        return { runner: 'pytest', outcome: 'unknown', rule: 'pytest.none' };
      return undefined;
    }
    const counts: VerificationCounts = {};
    for (const p of (m[1] ?? '').matchAll(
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
    if (total === 0 || m[2] === 'NO TESTS RAN')
      return { runner: 'unittest', outcome: 'unknown', rule: 'unittest.none' };
    const counts: VerificationCounts = {
      passed: Math.max(0, total - failed - skipped),
      ...(failed > 0 ? { failed } : {}),
      ...(skipped > 0 ? { skipped } : {}),
      total,
    };
    return {
      runner: 'unittest',
      outcome: m[2] === 'OK' ? 'pass' : 'fail',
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
        return { runner: 'cargo', outcome: 'fail', rule: 'cargo.compile-error' };
      return undefined;
    }
    const counts: VerificationCounts = { passed: 0, failed: 0, skipped: 0 };
    let failed = /^error: (?:test|\d+ targets?) failed\b/m.test(t);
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
    const pkgs = [...t.matchAll(/^(ok|FAIL|\?)\s+(\S+)/gm)];
    if (pkgs.length === 0) return undefined;
    const tests = [...t.matchAll(/^\s*--- (PASS|FAIL|SKIP): /gm)];
    const counts: VerificationCounts = {};
    if (tests.length > 0) {
      counts.passed = tests.filter((m) => m[1] === 'PASS').length;
      counts.failed = tests.filter((m) => m[1] === 'FAIL').length;
      counts.skipped = tests.filter((m) => m[1] === 'SKIP').length;
      counts.total = tests.length;
    }
    // `ok` with no tests to run and `?` with no test files checked nothing.
    const anyRan = /^ok\s+(?!.*\[no tests to run\])/m.test(t);
    const anyFail = pkgs.some((m) => m[1] === 'FAIL') || /\[build failed\]/.test(t);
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
    const outcome: VerificationOutcome = marker
      ? marker[2] === 'SUCCEEDED'
        ? 'pass'
        : 'fail'
      : outcomeFromCounts(counts);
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
        return { runner: 'swift', outcome: 'fail', rule: 'swift.compile-error' };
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
    if (!passed && !failed && !skipped && !flaky) return undefined;
    const counts: VerificationCounts = {
      passed: num(passed?.[1]) ?? 0,
      failed: num(failed?.[1]) ?? 0,
      skipped: (num(skipped?.[1]) ?? 0) + (num(flaky?.[1]) ?? 0),
    };
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    return {
      runner: 'playwright',
      outcome: /^\s*\d+ errors? (?:was|were) not a part of any test/m.test(t)
        ? 'fail'
        : outcomeFromCounts(counts),
      counts,
      rule: 'playwright.summary',
    };
  },
  mocha: (t) => {
    const passing = lastMatch(/^\s*(\d+) passing/m, t);
    const failing = lastMatch(/^\s*(\d+) failing/m, t);
    const pending = lastMatch(/^\s*(\d+) pending/m, t);
    if (!passing && !failing) return undefined;
    const counts: VerificationCounts = {
      passed: num(passing?.[1]) ?? 0,
      failed: num(failing?.[1]) ?? 0,
      skipped: num(pending?.[1]) ?? 0,
    };
    counts.total = (counts.passed ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0);
    return { runner: 'mocha', outcome: outcomeFromCounts(counts), counts, rule: 'mocha.summary' };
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
    if (!hit) return undefined;
    // A test that was cancelled did not pass, and node ends with an error for it.
    let failed = hit.fail;
    for (const [, n] of t.matchAll(spec ? /^ℹ cancelled (\d+)$/gm : /^# cancelled (\d+)$/gm))
      failed += Number(n);
    const sign = spec ? 'ℹ' : '#';
    // The end of the list alone: nothing failed, and how many passed was cut away.
    if (!new RegExp(`^${sign} pass \\d`, 'm').test(t) && failed === 0)
      return { runner: 'node-test', outcome: 'pass', rule: 'node-test.part' };
    let skipped = 0;
    for (const [, n] of t.matchAll(new RegExp(`^${sign} skipped (\\d+)$`, 'gm')))
      skipped += Number(n);
    const counts: VerificationCounts = {
      passed: hit.pass,
      failed,
      ...(skipped > 0 ? { skipped } : {}),
    };
    counts.total = hit.pass + failed + skipped;
    let all = 0;
    for (const [, n] of t.matchAll(new RegExp(`^${sign} tests (\\d+)$`, 'gm'))) all += Number(n);
    return {
      runner: 'node-test',
      outcome: outcomeFromCounts(counts),
      ...(all > 0 && all === counts.total ? { addsUp: true as const } : {}),
      counts,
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
      return { runner: 'dotnet', outcome: 'unknown', rule: 'dotnet.none' };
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
    const m = lastMatch(/^(\d+) tests?, (\d+) failures?/m, t);
    if (!m) return undefined;
    const counts: VerificationCounts = { total: num(m[1]), failed: num(m[2]) };
    counts.passed = (counts.total ?? 0) - (counts.failed ?? 0);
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
    const m = lastMatch(
      /^Tests: (\d+), Assertions: \d+(?:, Failures: (\d+))?(?:, Errors: (\d+))?/m,
      t,
    );
    if (!m) return undefined;
    const failed = (num(m[2]) ?? 0) + (num(m[3]) ?? 0);
    return {
      runner: 'phpunit',
      outcome: failed > 0 ? 'fail' : 'pass',
      counts: { total: num(m[1]), failed, passed: (num(m[1]) ?? 0) - failed },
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
        ? { runner: 'maven', outcome: 'unknown', rule: 'maven.none' }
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
    return none ? { runner: 'gradle', outcome: 'unknown', rule: 'gradle.none' } : undefined;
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
  tsc: (t) => {
    const found = lastMatch(/Found (\d+) errors?/, t);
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
    return undefined;
  },
  biome: (t) => {
    const m = lastMatch(/Found (\d+) errors?/, t);
    if (m)
      return {
        runner: 'biome',
        outcome: Number(m[1]) > 0 ? 'fail' : 'pass',
        counts: { failed: num(m[1]) },
        rule: 'biome.errors',
      };
    if (/Checked \d+ files? in/.test(t))
      return { runner: 'biome', outcome: 'pass', rule: 'biome.checked' };
    return undefined;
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
    'pytest',
    'unittest',
    'astro',
  ],
  ruff: [],
  mypy: [],
  pyright: [],
  clippy: ['cargo'],
  'cargo-build': ['cargo'],
  'go-build': ['go'],
  'swift-build': ['swift'],
  'vite-build': [],
  make: ['vitest', 'jest', 'pytest', 'cargo', 'go', 'unittest', 'mocha', 'node-test', 'playwright'],
  // Go last: its lines begin with a word that others print too.
  script:
    'vitest jest pytest unittest cargo node-test mocha playwright rspec mix phpunit dotnet go'.split(
      ' ',
    ),
  'golangci-lint': [],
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
  astro: 'build',
  'go-build': 'build',
  mypy: 'typecheck',
  tsc: 'typecheck',
  eslint: 'lint',
  biome: 'lint',
};

/** Lines that tell of a run that failed although no test did. */
const TROUBLE: Readonly<Record<string, RegExp>> = {
  vitest: /^\s*(?:Type )?Errors\s+[1-9]\d* errors?/m,
  cargo: /^error(?:\[E\d+\])?: /m,
  playwright:
    /^\s+[1-9]\d* (?:interrupted|did not run|errors? (?:was|were) not a part of any test)/m,
  'node-test': /^(?:ℹ|#) Error: .* coverage does not meet threshold/m,
  xcodebuild: /^error: /m,
  swift: /^error: /m,
};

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
  const found = summaryOf(runner, rawOutput, method);
  const isBad = found?.outcome === 'pass' && TROUBLE[found.runner]?.test(stripAnsi(rawOutput));
  return found && isBad ? { ...found, outcome: 'fail' } : found;
}

function summaryOf(runner: string, rawOutput: string, method?: string): RunnerSummary | undefined {
  const text = stripAnsi(rawOutput);
  const direct = parsers[runner];
  // `gradle build` builds also where there is no test.
  if (direct && !(runner === 'gradle' && method !== 'test')) {
    const r = direct(text);
    if (r) return r;
  }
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
    if (r) return r;
  }
  return undefined;
}

/**
 * Where the summary of one run ends, for runners that print one per run. A command that starts two
 * suites, or one suite per package, prints several, and the last one says nothing about the others.
 */
const SUMMARY_END: Readonly<Record<string, RegExp>> = {
  vitest: /^\s*Tests\s+.+?\(\d+\)[ \t]*$(?:\n\s*(?:Type )?Errors\s.*$)*/gm,
  jest: /^Tests:\s+.+?\d+\s+total\s*$/gm,
  pytest: /^=+\s+.+?\s+in\s+[\d.]+s(?:\s+\([^)]*\))?\s+=+\s*$/gm,
  unittest: new RegExp(UNITTEST_END.source, 'gm'),
  playwright: /^\s*\d+ passed(?: \([^)]*\))?\s*$/gm,
  xcodebuild: /\*\* (?:TEST|BUILD) (?:SUCCEEDED|FAILED|EXECUTE FAILED) \*\*/g,
  dotnet:
    /(?:Passed|Failed)!\s+-\s+Failed:\s+\d+,\s+Passed:\s+\d+,\s+Skipped:\s+\d+,\s+Total:\s+\d+/g,
  rspec: /^\d+ examples?, \d+ failures?/gm,
  mix: /^\d+ tests?, \d+ failures?/gm,
  phpunit: /^(?:OK \(\d+ tests?|Tests: \d+, Assertions:)/gm,
  'node-test':
    /^(?:ℹ|#) fail \d+[ \t]*$(?:\r?\n(?:ℹ|#) (?:cancelled|skipped|todo|duration_ms) .*$)*/gm,
  tsc: /Found \d+ errors?/g,
  biome: /Found \d+ errors?/g,
  eslint: /✖ \d+ problems? \(\d+ errors?, \d+ warnings?\)/g,
};

/** Whether these numbers are those of one run. Other runners are counted over all that is there. */
export const isOfOneRun = ({ runner, rule }: RunnerSummary) =>
  SUMMARY_END[runner] !== undefined && rule !== 'tsc.errors';

/** `packages/api test: ` in front of every line is the package manager's, not the runner's. */
function withoutPackagePrefix(text: string): string {
  return text.replace(
    /^(?!Test Suites: )[\w@./-]+ [\w:-]+: (?=\s|Tests|Test Suites|=|\d|#|ℹ|Found|test result)/gm,
    '',
  );
}

/** Every summary in the output, in order. One for a runner that adds its suites up itself. */
export function parseRunnerSummaries(
  runner: string,
  rawOutput: string,
  method?: string,
): RunnerSummary[] {
  const text = withoutPackagePrefix(stripAnsi(rawOutput));
  const first = parseRunnerOutput(runner, text, method);
  if (!first) return [];
  const end = SUMMARY_END[first.runner];
  const parser = parsers[first.runner];
  if (!end || !parser) return [first];
  const out: RunnerSummary[] = [];
  let start = 0;
  const ends = [...text.matchAll(end)];
  for (const match of ends) {
    // The whole line belongs to this summary.
    const newline = text.indexOf('\n', match.index + match[0].length);
    const stop = newline < 0 ? text.length : newline;
    const isLast = match === ends.at(-1);
    const summary = parser(text.slice(start, stop));
    const isBad =
      isLast && summary?.outcome === 'pass' && TROUBLE[first.runner]?.test(text.slice(start));
    if (summary) out.push(isBad ? { ...summary, outcome: 'fail' } : summary);
    start = stop;
  }
  return out.length > 0 ? out : [first];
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
  return {
    runner: first.runner,
    rule: first.rule,
    outcome,
    ...(Object.keys(counts).length > 0 ? { counts } : {}),
  };
}

/** What package managers print under a script that failed. */
const SCRIPT_FAILED =
  /^\s*(?:\[?ELIFECYCLE\]?\s|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL|npm (?:ERR!|error) (?:Lifecycle script|Test failed|code ELIFECYCLE)|error Command failed with exit code|error: (?:test|\d+ targets?) failed\b|error: script ".*" exited with code)/m;
/** What vitest and jest print when the tests passed and too little of the code was run. */
const COVERAGE_MISSED =
  /^\s*(?:FAIL Required test coverage of |ERROR: Coverage for \w+ \([\d.]+%\) does not meet|Jest: .*coverage threshold for .* not met)/m;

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

/** npm looked for the project and found none. */
const NO_PACKAGE = /^(npm) (?:ERR!|error) enoent Could not read package\.json/m;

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
  const [, manager] = NO_PACKAGE.exec(lines.join('\n')) ?? [];
  if (manager) return { name: manager };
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
  const coverage = COVERAGE_MISSED.exec(text);
  if (coverage) return { at: coverage.index, coverage: true };
  const script = SCRIPT_FAILED.exec(text);
  return script ? { at: script.index, coverage: false } : undefined;
}

const MAKE_FAILED = /^g?make: \*\*\* \[[^\]]*\] Error \d+/gm;
/** How often the output says that a script failed. Make says it once for each time it was started. */
export const failuresOf = (output: string, runner: string): number =>
  runner === 'make' ? count(output, MAKE_FAILED) : SCRIPT_FAILED.test(output) ? 1 : 0;
const count = (text: string, form: RegExp) => text.match(form)?.length ?? 0;

/** Where the output says that too little of the code was run. */
export const missedCoverage = (output: string) =>
  [...output.matchAll(new RegExp(COVERAGE_MISSED.source, 'gm'))].map(({ index }) => index);

export const KNOWN_RUNNER_PARSERS = Object.keys(parsers);
