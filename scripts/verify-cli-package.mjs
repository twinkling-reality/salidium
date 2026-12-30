import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '');
if (!process.argv[2])
  throw new Error('usage: node scripts/verify-cli-package.mjs PACKAGE_DIRECTORY');

const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'salidium');
assert.equal(manifest.license, 'MIT');
assert.equal(manifest.engines?.node, '>=24.0.0');
assert.deepEqual(manifest.bin, { salidium: 'bundle/salidium.mjs' });
assert.deepEqual(manifest.files, ['bundle', 'THIRD_PARTY_NOTICES']);
assert.equal(manifest.exports, undefined, 'CLI package must not advertise an import surface');
assert.equal(manifest.main, undefined, 'CLI package must not advertise an import surface');
assert.equal(manifest.dependencies, undefined, 'published CLI must remain self-contained');
assert.equal(manifest.optionalDependencies, undefined, 'published CLI must remain self-contained');

assert.deepEqual(readdirSync(root).sort(), [
  'LICENSE',
  'README.md',
  'THIRD_PARTY_NOTICES',
  'bundle',
  'package.json',
]);
assert.deepEqual(readdirSync(resolve(root, 'bundle')).sort(), ['native', 'salidium.mjs', 'ui']);
assert.deepEqual(readdirSync(resolve(root, 'bundle/native')).sort(), ['SalidiumMenuBar.swift']);

const runtime = readFileSync(resolve(root, 'bundle/salidium.mjs'), 'utf8');
assert.ok(
  runtime.startsWith('#!/usr/bin/env node\n'),
  'CLI bundle needs a valid first-line shebang',
);
// An older Node stops at an import it does not know, before the bundle can say what is wrong.
assert.doesNotMatch(runtime, /^import\b(?!\()/m, 'the CLI bundle must import nothing at its start');
const older = spawnSync(
  process.execPath,
  [
    '--import',
    `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'20.11.0'})`,
    resolve(root, 'bundle/salidium.mjs'),
    'help',
  ],
  { encoding: 'utf8' },
);
assert.equal(older.status, 1);
assert.equal(older.stdout, '');
assert.equal(older.stderr, 'Salidium needs Node 24 or newer. This is Node 20.11.0.\n');
// Node 24.0 to 24.14 warns about node:sqlite with every command. Another warning still has to show.
const warned = spawnSync(
  process.execPath,
  [
    '--import',
    `data:text/javascript,setTimeout(()=>{for(const [text,name] of [['SQLite is an experimental feature and might change at any time','ExperimentalWarning'],['Something else','ExperimentalWarning']])process.emitWarning(text,name)})`,
    resolve(root, 'bundle/salidium.mjs'),
    'help',
  ],
  { encoding: 'utf8' },
);
assert.equal(warned.status, 0);
assert.match(warned.stderr, /Something else/);
assert.doesNotMatch(warned.stderr, /SQLite is an experimental feature/);
assert.ok(readFileSync(resolve(root, 'bundle/ui/index.html'), 'utf8').includes('<!doctype html>'));

// npm reads a relative link from packages/cli, where neither the documentation nor the licence is.
const readme = readFileSync(resolve(root, 'README.md'), 'utf8');
const relative = [
  ...readme.matchAll(/\]\((?!https:|#)([^)]+)\)|(?:src|srcset|href)="(?!https:|#)([^"]+)"/g),
];
assert.deepEqual(
  relative.map((link) => link[1] ?? link[2]),
  [],
  'the README of the package holds a link that leads nowhere on npm',
);

const notices = readFileSync(resolve(root, 'THIRD_PARTY_NOTICES'), 'utf8');
/*
 * The versions come from the lockfile rather than from a list kept here. Written down twice, the
 * notice and this check agreed with each other and with nothing that ships: both still named
 * Zod 4.4.3 and Rolldown 1.2.4 long after the bundle had moved on.
 */
const lockfile = readFileSync(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8');
const locked = lockfile.slice(
  lockfile.indexOf('\npackages:\n'),
  lockfile.indexOf('\nsnapshots:\n'),
);
const versionOf = (name) => {
  const found = [...locked.matchAll(/^ {2}'?((?:@[^/@\s]+\/)?[^@\s']+)@([^'\s(:]+)'?:$/gm)].filter(
    (entry) => entry[1] === name,
  );
  assert.equal(found.length, 1, `expected one locked version of ${name}, found ${found.length}`);
  return found[0][2];
};
for (const [label, name] of [
  ['Zod', 'zod'],
  ['React', 'react'],
  ['React DOM', 'react-dom'],
  ['Scheduler', 'scheduler'],
  ['Zustand', 'zustand'],
  ['Vite', 'vite'],
  ['Rolldown', 'rolldown'],
  ['esbuild', 'esbuild'],
]) {
  const dependency = `${label} ${versionOf(name)}`;
  assert.ok(notices.includes(dependency), `third-party notice is missing ${dependency}`);
}
assert.ok(notices.includes('Rollup-derived portions'), 'third-party notice is missing Rollup');
assert.ok(notices.includes('Permission is hereby granted'));
for (const file of readdirSync(resolve(root, 'bundle/ui/fonts'))) {
  // ibm-plex-mono-400-latin.woff2 is the font IBM Plex Mono.
  const font = file.replace(/-(\d+|latin).*$/, '').replaceAll('-', ' ');
  assert.ok(notices.toLowerCase().includes(`- ${font}: copyright`), `no notice for font ${file}`);
}
assert.ok(notices.includes('SIL OPEN FONT LICENSE Version 1.1'), 'the font licence is missing');

process.stdout.write(
  `verified ${manifest.name}@${manifest.version} package contents and notices\n`,
);
