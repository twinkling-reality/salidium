import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import type { FileState, RunState } from './runState.ts';

/**
 * What a changed file is to the checks of a session.
 * - `judged`: a check has to come after its last change.
 * - `document`: named and counted, and no check has to cover it. A note that is written after the
 *   tests says nothing against them.
 * - `scratch`: not counted. The work leaves it behind: a temporary file, a cache, the log of a test
 *   run, a file that was made here and removed again.
 */
export type FileGroup = 'judged' | 'document' | 'scratch';

/**
 * What installs, runners and caches leave behind. Not `dist` or `build`: some projects keep these,
 * and not what an edit tool changed there.
 * A folder called `coverage` can hold code, so there only a report counts.
 */
const LEFT_BEHIND =
  /(?:^|\/)(?:node_modules|\.git|\.next|\.nuxt|\.svelte-kit|\.cache|\.parcel-cache|\.turbo|\.nx|\.gradle|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.venv|\.nyc_output|htmlcov|lcov-report|test-results|playwright-report)\/|(?:^|\/)coverage\/[^/]*\.(?:json|info|xml|html|css|lcov)$|\.(?:pyc|tsbuildinfo)$|(?:^|\/)(?:\.DS_Store|\.coverage|\.eslintcache)$/;
const TEMPORARY = /^(?:\/private)?\/(?:tmp|var\/folders|var\/tmp)\//;
/** What an agent writes down for itself. Its settings and skills are another matter. */
const MEMORY = /\/\.(?:claude\/(?:projects|plans|todos)|codex\/(?:memories|sessions))\//;
/** `.mdx` can be imported by code, and nobody looked whether it is. */
const DOCUMENT = /\.(?:md|markdown|rst|adoc|log)$|(?:^|\/)docs?\/(?:.*\/)?[^/]*\.txt$/i;

/** A file in a language that tests are written in. A list of settings can be called test.yml. */
const SOURCE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|go|rs|java|kts?|scala|groovy|swift|cs|fs|php|exs?|dart|cc?|cpp|hh?|hpp|mm?|sh|bats|lua|jl|r|pl|t|hs|cljs?|zig)$/i;
/** One that its folder or its own name calls a test. Python tests follow pytest's naming. */
const OF_TESTS =
  /(?:^|[/.])(?:tests?|specs?|__tests__)\/|(?:^|[/._-])(?:tests?|specs?)[._-][^/]*$|[a-z\d](?:Tests?|Specs?)\.\w+$/;
const PY_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/i;
/** `path`: seen from the project, because the folders over it say nothing about a file. */
export const isTestFile = (path: string) =>
  SOURCE.test(path) && (/\.py$/i.test(path) ? PY_TEST.test(path) : OF_TESTS.test(path));

const TEST_DIR = /(?:^|\/)(?:tests?|specs?|__tests__)$/i;
const WITHIN_TEST_DIR = /(?:^|\/)(?:tests?|specs?|__tests__)(?:\/|$)/i;

function relInside(cwd: string, path: string): string | undefined {
  const whole = resolveFolder(cwd || undefined, path) ?? path;
  if (cwd !== '' && !isWithinFolder(cwd, whole)) return undefined;
  return (cwd !== '' ? pathBelow(cwd, whole) : whole).replace(/\/+$/, '');
}

/** Whether `path` is a test file inside the project folder `cwd`. */
export function isTestInside(cwd: string, path: string): boolean {
  const rel = relInside(cwd, path);
  return rel !== undefined && isTestFile(rel);
}

/** Whether `path` is a test folder inside the project folder `cwd`. */
export function isTestDir(cwd: string, path: string): boolean {
  const rel = relInside(cwd, path);
  return rel !== undefined && TEST_DIR.test(rel);
}

/** Whether `path` is a test folder or subfolder inside one in `cwd`. */
export function isWithinTestDir(cwd: string, path: string): boolean {
  const rel = relInside(cwd, path);
  return rel !== undefined && WITHIN_TEST_DIR.test(rel);
}

const known = new WeakMap<RunState, { cwd: string; groups: Map<string, FileGroup> }>();

function groupOfPath(state: RunState, file: FileState): FileGroup {
  let memory = known.get(state);
  if (memory?.cwd !== state.cwd) {
    memory = { cwd: state.cwd, groups: new Map() };
    known.set(state, memory);
  }
  const { path } = file;
  const key = file.meant ? `${path}\0${file.wasThere === true}` : path;
  let group = memory.groups.get(key);
  if (group === undefined) {
    group = readPath(file, state.cwd);
    memory.groups.set(key, group);
  }
  return group;
}

function readPath({ path, meant, wasThere }: FileState, cwd: string): FileGroup {
  const whole = resolveFolder(cwd || undefined, path) ?? path;
  const inside = cwd !== '' && isWithinFolder(cwd, whole);
  if (!meant && LEFT_BEHIND.test(inside ? pathBelow(cwd, whole) : whole)) return 'scratch';
  if (!inside && MEMORY.test(whole)) return 'scratch';
  if (!inside && !wasThere && cwd !== '' && TEMPORARY.test(whole)) return 'scratch';
  return DOCUMENT.test(whole) ? 'document' : 'judged';
}

/** Made in this session and removed again, or written by a check: nobody's change to the project. */
const leavesNothing = (file: FileState) =>
  file.printed === true || (file.made && file.gone) === true;

export function groupOf(state: RunState, file: FileState): FileGroup {
  if (file.testLost) return 'judged';
  return leavesNothing(file) ? 'scratch' : groupOfPath(state, file);
}

/**
 * The files of a session that are not counted. Work that was all done in a temporary folder is the
 * work, so there every file counts.
 */
export function scratchFiles(state: RunState): ReadonlySet<string> {
  const files = Object.values(state.files);
  const scratch = files.filter((file) => groupOf(state, file) === 'scratch');
  const none = scratch.length === files.length;
  return new Set(scratch.filter((file) => !none || leavesNothing(file)).map(({ path }) => path));
}
