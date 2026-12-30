import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ANALYZER_FILES } from './extract-types.ts';

/** They start or end processes, pass a file on, or find a path. None of them decides what is extracted. */
const NOT_THE_ANALYSIS = new Set([
  'child.ts',
  'ends-with-us.ts',
  'incremental-child.ts',
  'module-path.ts',
  'run.ts',
]);

const siblings = (name: string): string[] =>
  [
    ...readFileSync(new URL(name, import.meta.url), 'utf8').matchAll(/from '\.\/([a-z-]+\.ts)'/g),
  ].map((m) => m[1] as string);

describe('the fingerprint of the analyzer', () => {
  it('holds every file that decides what a stored index says', () => {
    const seen = new Set<string>();
    const queue = ['child.ts', 'incremental-child.ts', 'parallel-worker.ts', 'slcp-fast.ts'];
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
      if (seen.has(name)) continue;
      seen.add(name);
      queue.push(...siblings(name));
    }
    const missing = [...seen].filter(
      (name) => !NOT_THE_ANALYSIS.has(name) && !ANALYZER_FILES.includes(name),
    );
    expect(missing).toEqual([]);
  });
});
