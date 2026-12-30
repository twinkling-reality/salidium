/**
 * What a test runner says it did with the one file it was given. A runner that ends with 0 may have
 * run nothing: a filter that fits no test, a file it does not take in, tests that are all skipped.
 */
import type { AllowlistedTestRunner } from './verify.ts';

export interface TestOutcome {
  /** Tests that ran, whether they passed or not. Null when the runner does not say. */
  readonly ran: number | null;
  /** Names of the tests that failed. */
  readonly failed: readonly string[];
  /** The part of the output that says why, where it is known. */
  readonly why?: string;
  /** The run ended with an error that is not about this file. */
  readonly elsewhere?: true;
}

interface JsonReport {
  testResults?: {
    name?: string;
    status?: string;
    message?: string;
    assertionResults?: { fullName?: string; status?: string; failureMessages?: string[] }[];
  }[];
}

/**
 * Vitest takes a path as a part of one, so `test/a.test.ts` also starts `web/test/a.test.ts`. Its
 * report as JSON says which file a test is in, and only the file that was asked for counts.
 */
function vitestOutcome(report: string, file: string): TestOutcome {
  let all: NonNullable<JsonReport['testResults']>;
  try {
    all = (JSON.parse(report) as JsonReport).testResults ?? [];
  } catch {
    return { ran: null, failed: [] };
  }
  const own = all.filter((r) => r.name === file);
  const tests = own.flatMap((r) => r.assertionResults ?? []);
  const failed = tests.filter((t) => t.status === 'failed');
  // A file that cannot be loaded failed, and holds no test that says so.
  const broken = own.find((r) => r.status === 'failed' && !r.assertionResults?.length);
  const why = failed[0]?.failureMessages?.[0] ?? broken?.message;
  return {
    ran: tests.filter((t) => t.status === 'passed' || t.status === 'failed').length,
    failed: broken ? ['the file could not be loaded'] : failed.map((t) => t.fullName ?? ''),
    ...(why ? { why } : {}),
    ...(all.some((r) => r.name !== file && r.status === 'failed') ? { elsewhere: true } : {}),
  };
}

const sum = (text: string, re: RegExp): number | null => {
  const found = [...text.matchAll(re)];
  return found.length === 0 ? null : found.reduce((n, m) => n + Number(m[1]), 0);
};
const names = (text: string, re: RegExp): string[] => [
  ...new Set([...text.matchAll(re)].map((m) => (m[1] as string).trim())),
];
const from = (text: string, re: RegExp): { why?: string } => {
  const at = text.search(re);
  return at < 0 ? {} : { why: text.slice(at) };
};

/**
 * Node counts a file in which no test began as one test that passed, with the name of the file. For a
 * script without a framework that is right, as long as there is something in it.
 */
function onlyTheFile(output: string, file: string, text: string): boolean {
  const named = names(output, /^(?:✔|ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm);
  if (named.length !== 1 || !file.endsWith(`/${named[0]?.replace(/^\//, '')}`)) return false;
  const code = text
    .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
    .replace(/^\s*import\b[^;'"]*['"][^'"\n]*['"];?/gm, '');
  return /['"]node:test['"]/.test(text) || code.trim() === '';
}

export function readTestOutcome(
  runner: AllowlistedTestRunner,
  output: string,
  exitCode: number,
  given?: { readonly report?: string; readonly file: string; readonly text?: string },
): TestOutcome {
  switch (runner) {
    case 'vitest':
      return vitestOutcome(given?.report ?? '', given?.file ?? '');
    case 'node': {
      if (exitCode === 0 && given && onlyTheFile(output, given.file, given.text ?? ''))
        return { ran: 0, failed: [] };
      const pass = sum(output, /^(?:#|ℹ) pass (\d+)$/gm);
      const fail = sum(output, /^(?:#|ℹ) (?:fail|cancelled) (\d+)$/gm);
      return {
        ran: pass === null ? null : pass + (fail ?? 0),
        failed: names(
          output,
          /^\s*(?:✖|not ok \d+ -) (?!failing tests:)(.+?)(?: \([\d.]+ms\))?$/gm,
        ),
        ...from(output, /^✖ failing tests:|^\s*not ok /m),
      };
    }
    case 'cargo': {
      if (/no test target named/.test(output)) return { ran: 0, failed: [] };
      const passed = sum(output, /^test result: .*? (\d+) passed/gm);
      const failed = sum(output, /^test result: .*? (\d+) failed/gm);
      return {
        ran: passed === null ? null : passed + (failed ?? 0),
        failed: names(output, /^test (.+?) \.\.\. FAILED$/gm),
        ...from(output, /^---- .+ ----$|^error(?:\[|:)/m),
      };
    }
    case 'go': {
      const ended = output.match(/^--- (?:PASS|FAIL): /gm);
      return {
        ran: ended?.length ?? (exitCode === 0 ? 0 : null),
        failed: names(output, /^\s*--- FAIL: (\S+)/gm),
        ...from(output, /^\s+\S+_test\.go:\d+: |^\S+\.go:\d+:\d+: /m),
      };
    }
    case 'pytest': {
      // Pytest ends with 5 when it found no test.
      if (exitCode === 5) return { ran: 0, failed: [] };
      const line = output.match(
        /^.*\b\d+ (?:passed|failed|skipped|errors?|xfailed|xpassed)\b.*$/gm,
      );
      const last = line?.at(-1) ?? '';
      const ran = sum(last, /\b(\d+) (?:passed|failed|xfailed|xpassed|errors?)\b/g);
      return {
        ran: line ? (ran ?? 0) : null,
        failed: names(output, /^(?:FAILED|ERROR) (.+?)(?: - .*)?$/gm),
        ...from(output, /^E {3}/m),
      };
    }
  }
}

const JS_TEST = /\b(?:it|test|describe|suite)\b[\w.]*\s*[(`]/;
/** Whether a file holds tests at all. What only helps other tests is not started. */
export function holdsTests(path: string, text: string): boolean {
  if (path.endsWith('.py'))
    return /^\s*(?:async\s+)?def test|^\s*class \w*Test|\bunittest\b/m.test(text);
  if (path.endsWith('.go')) return goTests(text).length > 0;
  if (path.endsWith('.rs'))
    return /#\[[^\]\n]*test|#\[rstest|\b(?:proptest|quickcheck)!/.test(text);
  // A script without a word of a framework is still a test when its name says so.
  return (
    /(?:[._-](?:test|spec)|(?:^|\/)test[\w-]*)\.[cm]?[jt]sx?$/.test(path) || JS_TEST.test(text)
  );
}

/** The tests of one Go file. `go test` takes a folder, so the names say which file is meant. */
export function goTests(text: string): string[] {
  return [...text.matchAll(/^func ((?:Test|Example|Fuzz)\w*)\(/gm)]
    .map((m) => m[1] as string)
    .filter((name) => name !== 'TestMain');
}

/**
 * What `cargo test` needs to run the tests of one file: a target below `tests/`, or the path of the
 * module below `src/`. Null for a file that belongs to no target.
 */
export function cargoTestArgs(
  inCrate: string,
  manifest: string,
  isFile: (inCrate: string) => boolean,
): string[] | null {
  for (const table of manifest.split(/^\s*\[\[?/m)) {
    if (!/^test\]\]/.test(table)) continue;
    const path = /^\s*path\s*=\s*["']([^"']+)["']/m.exec(table)?.[1];
    const name = /^\s*name\s*=\s*["']([\w-]+)["']/m.exec(table)?.[1];
    if (name && path === inCrate) return ['test', '--test', name];
  }
  const parts = inCrate.replace(/\.rs$/, '').split('/');
  if (parts.some((p) => !/^\w[\w-]{0,79}$/.test(p))) return null;
  const modules = (below: string[]): string[] =>
    below.at(-1) === 'mod' || below.at(-1) === 'main' || below.at(-1) === 'lib'
      ? below.slice(0, -1)
      : below;
  if (parts[0] === 'tests') {
    if (parts.length === 2) return ['test', '--test', parts[1] as string];
    const [, target, ...rest] = parts as [string, string, ...string[]];
    if (!isFile(`tests/${target}/main.rs`)) return null;
    const inside = modules(rest);
    return ['test', '--test', target, ...(inside.length > 0 ? [`${inside.join('::')}::`] : [])];
  }
  if (parts[0] !== 'src') return null;
  const inside = modules(parts.slice(1));
  return inside.length > 0 ? ['test', `${inside.join('::')}::`] : ['test', '--lib'];
}
