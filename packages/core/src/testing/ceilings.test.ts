import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdToCeilings } from './ceilings.ts';

describe('the ceilings of known faults', () => {
  let folder: string;
  let file: URL;
  const written = () => JSON.parse(readFileSync(file, 'utf8'));
  beforeEach(() => {
    vi.stubEnv('LOWER', '');
    folder = mkdtempSync(join(tmpdir(), 'ceilings-'));
    file = pathToFileURL(join(folder, 'ceilings.json'));
    writeFileSync(file, JSON.stringify({ gone: 1, fewer: 3, more: 2, same: 4 }));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(folder, { recursive: true, force: true });
  });
  const counts = new Map([
    ['fewer', 2],
    ['more', 5],
    ['new', 1],
    ['same', 4],
  ]);

  it('names what is new, shows more often or shows less often, and writes nothing', () => {
    expect(holdToCeilings(file, counts)).toEqual({
      above: ['more', 'new'],
      below: ['fewer: 3, now 2', 'gone: 1, now 0'],
    });
    expect(written()).toEqual({ gone: 1, fewer: 3, more: 2, same: 4 });
  });

  it('writes lower numbers down when asked, and never a higher or a new one', () => {
    vi.stubEnv('LOWER', '1');
    expect(holdToCeilings(file, counts)).toEqual({ above: ['more', 'new'], below: [] });
    expect(written()).toEqual({ fewer: 2, more: 2, same: 4 });
  });
});
