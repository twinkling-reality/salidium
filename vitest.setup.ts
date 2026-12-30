import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll } from 'vitest';
import { clearProviderStateOverrides } from './packages/adapter-kit/src/testing/providerIsolation.ts';

/*
 * Runs in every worker before each test file. A developer who exports `CLAUDE_CONFIG_DIR`,
 * `CODEX_HOME` or `XDG_DATA_HOME` would otherwise redirect every test that plants provider state
 * under its own `userHome`, and point OpenCode discovery at their real store. Processes a test
 * spawns get scratch values back from `isolateProviders`.
 */
clearProviderStateOverrides();

/*
 * A daemon that a test starts without naming a `userHome` looks for sessions in the home of
 * whoever ran the suite, and finds them. An empty home for each test file makes that omission
 * find nothing. It has a parent of its own because the product treats whatever sits beside a home
 * as another person's, which would cover every repository a test plants in the temporary directory.
 */
const accounts = fs.mkdtempSync(join(tmpdir(), 'salidium-test-home-'));
const home = join(accounts, 'home');
fs.mkdirSync(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
// These name the settings of git outside the home folder, as the machines of GitHub do.
delete process.env.XDG_CONFIG_HOME;
delete process.env.GIT_CONFIG_GLOBAL;
afterAll(() => fs.rmSync(accounts, { recursive: true, force: true, maxRetries: 3 }));

/*
 * Processes a test spawns run this repository from TypeScript source, and most of what such a run
 * costs is stripping types from every module and compiling it again. Node keeps both on disk when
 * it is told where, keyed by the content of each file and the version of Node, so a spawned CLI
 * runs the same source and starts sooner. An environment that already names a cache keeps its own.
 */
process.env.NODE_COMPILE_CACHE ??= fileURLToPath(
  new URL('./node_modules/.cache/salidium-tests', import.meta.url),
);

/*
 * A flush to disk only matters to a machine that loses power, which no test here can stage, and it
 * makes every other process writing to the same volume wait. With the suite's workers flushing at
 * once, a test that plants thousands of small files could run out its time limit without anything
 * being wrong. The descriptor is still checked, so flushing a closed file throws as it would in
 * the product. Spawned processes keep the real call.
 */
fs.fsyncSync = (descriptor) => {
  fs.fstatSync(descriptor);
};
syncBuiltinESMExports();
