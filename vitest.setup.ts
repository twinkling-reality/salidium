import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { clearProviderStateOverrides } from './packages/adapter-kit/src/testing/providerIsolation.ts';

/*
 * Runs in every worker before each test file. A developer who exports `CLAUDE_CONFIG_DIR`,
 * `CODEX_HOME` or `XDG_DATA_HOME` would otherwise redirect every test that plants provider state
 * under its own `userHome`, and point OpenCode discovery at their real store. Processes a test
 * spawns get scratch values back from `isolateProviders`.
 */
clearProviderStateOverrides();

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
