/**
 * Attacks on the text scanners: one very long word, deep nesting, and seeds that make a careless
 * pattern slow. A repository chooses all of this text, and the daemon scans it on its only thread.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact } from '@salidium/views';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeBoundaryDataflow } from '../diagnostics/dataflow.ts';
import { extractLinks } from '../links/extract.ts';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { tokens } from './bm25.ts';
import { LexicalIndex } from './lexical.ts';

const REPO_ID = 'd'.repeat(16);
let base = '';

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-attack-scan-')));
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

async function snapshotOf(name: string, files: Readonly<Record<string, string>>) {
  const repo = join(base, name);
  mkdirSync(repo);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  for (const args of [
    ['init', '--quiet'],
    ['add', '-A'],
    ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'x'],
  ])
    execFileSync('/usr/bin/git', ['-C', repo, ...args], {
      stdio: 'pipe',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: base,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
    });
  const built = await buildSnapshot({
    repoRoot: repo,
    snapshotsRoot: join(base, `${name}-snapshots`),
    repoId: REPO_ID,
  });
  return openSnapshot(built.dir);
}

/** The fastest of three runs, so a busy machine does not decide the result. */
function best(run: () => void): number {
  let fastest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    run();
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}

function scanAll(snapshot: OpenSnapshot): number {
  SymbolIndex.build(snapshot);
  extractLinks(REPO_ID, snapshot);
  analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot });
  return LexicalIndex.build(snapshot).windows;
}

describe('text scanners on hostile files', () => {
  it('ATK-SCAN-01: the search tokenizer takes time in proportion to one long capital word', () => {
    // A DNA fixture or a run of one letter is enough. A file may be 1,000,000 bytes.
    const small = best(() => void tokens('ACGT'.repeat(2_000)));
    const large = best(() => void tokens('ACGT'.repeat(8_000)));
    expect(
      large / Math.max(small, 1),
      `${small.toFixed(0)} ms, then ${large.toFixed(0)} ms`,
    ).toBeLessThan(8);
  });

  it('ATK-SCAN-02: deeply nested source of nearly the maximum size is scanned without a crash', async () => {
    const deep = (open: string) => open.repeat(Math.floor(900_000 / open.length));
    const snapshot = await snapshotOf('deep', {
      'brace.ts': `export function a() ${deep('{')}`,
      'bracket.ts': `export const a = ${deep('[')}`,
      'paren.ts': `export const a = ${deep('(')}`,
      'template.ts': `export const a = ${deep('`${')}`,
      'element.tsx': `export const a = ${deep('<a>')}`,
      'array.json': deep('['),
      'map.yaml': deep('a: {'),
      'params.js': deep('function f('),
      'generic.tsx': deep('A<'),
    });
    expect(snapshot.manifest.files).toHaveLength(9);
    expect(scanAll(snapshot)).toBeGreaterThan(0);
  }, 60_000);

  it('ATK-SCAN-03: the redactor stays quick on inputs built to backtrack', () => {
    const slow: string[] = [];
    for (const seed of [
      'password=',
      '"password": ',
      'Bearer ',
      'eyJa.',
      'sk-',
      'ghp_',
      'a:b@',
      'http://a:b',
      'QUJD',
      '-----BEGIN ',
      '-----BEGIN PRIVATE KEY-----\n',
      'secret_',
      'a=',
      '\\"',
      '\r\n',
      ' ',
      'A_',
      '${',
    ]) {
      for (const data of [false, true]) {
        const ms = best(() => void redact(seed.repeat(Math.ceil(200_000 / seed.length)), { data }));
        if (ms > 2_000) slow.push(`${JSON.stringify(seed)} data=${data}: ${ms.toFixed(0)} ms`);
      }
    }
    expect(slow).toEqual([]);
  }, 60_000);
});
