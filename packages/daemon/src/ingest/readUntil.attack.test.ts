import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { READ_UNTIL_FILE } from './collectionState.ts';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'salidium-read-until-'));
  made.push(dir);
  return join(dir, 'home');
}

const start = (home: string, historyDays: number) =>
  startDaemon({
    home,
    userHome: join(home, '..'),
    port: 0,
    providers: [],
    gitEnrichment: false,
    historyDays,
    logLevel: 'silent',
  });

describe('the time of the last read', () => {
  it('does not bring back a home that was deleted while Salidium ran', async () => {
    const home = folder();
    const daemon = await start(home, 7);
    await vi.waitFor(() => expect(existsSync(join(home, READ_UNTIL_FILE))).toBe(true));
    rmSync(home, { recursive: true, force: true });
    await daemon.stop();
    expect(existsSync(home)).toBe(false);
  });
});
