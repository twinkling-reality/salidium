import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * Builds the one thing that gets published.
 *
 * `salidium` is the only public package; `@salidium/core`, `protocol`, `daemon`, `adapter-kit` and
 * the adapters stay private and are bundled into it here. That is a deliberate choice about what
 * is promised: publishing them separately would make every export a public API to keep stable,
 * and none of them is designed to be depended on from outside yet. A single self-contained file
 * with no runtime dependencies is also the whole install for the user, which for a local-first
 * tool that watches your own machine is the right amount of supply chain.
 *
 * The built UI ships beside the bundle rather than inside it: it is static files the daemon
 * serves, and `defaultUiDist()` looks for `ui/` next to the running script.
 */
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const out = join(here, 'bundle');
const uiDist = join(here, '..', 'ui', 'dist');
const nativeSource = join(here, 'native');

if (!existsSync(join(uiDist, 'index.html')))
  throw new Error(`UI is not built (${uiDist}); run \`pnpm build\` first`);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/*
 * Node links the imports of a file before it runs a line of it, and an older Node has no
 * `node:sqlite`. So the bundle asks for Node's own modules by a call, and its first line can say
 * which Node it needs.
 */
const { engines } = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'));
const major = Number(/^>=(\d+)\./.exec(engines.node)?.[1]);
if (!major) throw new Error(`no lowest version of Node in ${engines.node}`);
const versionCheck = `if (Number(process.versions.node.split('.')[0]) < ${major}) {
  process.stderr.write(\`Salidium needs Node ${major} or newer. This is Node \${process.versions.node}.\\n\`);
  process.exit(1);
}
`;
/*
 * Node 24 before 24.15 writes two lines about `node:sqlite` with every command, which a git hook then
 * shows at every commit. Nobody who uses Salidium can do anything about it. Every other warning stays.
 */
const quietSqlite = `const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  if (typeof warning === 'string' && warning.startsWith('SQLite is an experimental')) return;
  return emitWarning.call(this, warning, ...rest);
};
`;
const builtinsByCall = {
  name: 'builtins-by-call',
  setup({ onResolve, onLoad }) {
    onResolve({ filter: /^node:/ }, ({ path }) => ({ path, namespace: 'builtin' }));
    onLoad({ filter: /.*/, namespace: 'builtin' }, ({ path }) => ({
      contents: `module.exports = process.getBuiltinModule(${JSON.stringify(path)});`,
    }));
  },
};

const result = await build({
  entryPoints: [join(here, 'src', 'main.ts')],
  outfile: join(out, 'salidium.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  plugins: [builtinsByCall],
  // The optional lazy TypeScript compiler runtime stays external.
  external: ['typescript', 'typescript/*'],
  legalComments: 'inline',
  metafile: true,
  // Type stripping is a development convenience; the published artifact is plain JS.
  loader: { '.ts': 'ts' },
});

/*
 * The entry keeps its own shebang, so esbuild emits it wherever that module lands in the bundle —
 * which is not line 1, and a `#!` anywhere else is a syntax error. Strip every one, then put a
 * single one back at the top. Done here rather than by deleting the shebang from `main.ts`,
 * because `dist/main.js` is still directly runnable in the workspace and should stay that way.
 */
const bundlePath = join(out, 'salidium.mjs');
const js = readFileSync(bundlePath, 'utf8').replace(/^#!.*\n/gm, '');
writeFileSync(
  bundlePath,
  `#!/usr/bin/env node\n${versionCheck}{
${quietSqlite}}
${js}`,
  { mode: 0o755 },
);

cpSync(uiDist, join(out, 'ui'), { recursive: true });
cpSync(nativeSource, join(out, 'native'), { recursive: true });

/*
 * npm picks up README and LICENSE from the package directory only, and both live at the repo root
 * where they belong. Copied in at pack time and gitignored, so there is one copy under version
 * control and the published tarball still carries the licence it claims in its metadata.
 */
cpSync(join(repoRoot, 'LICENSE'), join(here, 'LICENSE'));
cpSync(join(repoRoot, 'THIRD_PARTY_NOTICES'), join(here, 'THIRD_PARTY_NOTICES'));

/*
 * The README's screenshots, made absolute on the way into the tarball.
 *
 * They are written as repository-relative paths because that is the form that works everywhere the
 * file is actually read as a file: on the repository page, in an editor's preview, on a branch, and
 * in a fork. npm resolves a relative path against `repository.directory`, which is `packages/cli`,
 * so the same paths there point at a directory that does not exist and every image is broken.
 */
const RAW = 'https://raw.githubusercontent.com/twinkling-reality/salidium/main/';
const BLOB = 'https://github.com/twinkling-reality/salidium/blob/main/';
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
const withImages = readme.replaceAll(/(src|srcset)="(apps\/site\/public\/)/g, `$1="${RAW}$2`);
if (withImages === readme) throw new Error('README.md has no relative image paths left to rewrite');
const absolute = withImages.replaceAll(
  /\]\(((?:docs\/[A-Za-z0-9._/-]+\.md)(?:#[A-Za-z0-9_-]+)?|CONTRIBUTING\.md|SECURITY\.md|LICENSE)\)/g,
  `](${BLOB}$1)`,
);
if (absolute === withImages) throw new Error('README.md has no relative doc links left to rewrite');
writeFileSync(join(here, 'README.md'), absolute);

const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
process.stdout.write(`salidium bundle: ${(bytes / 1024).toFixed(0)} KB + ui\n`);
