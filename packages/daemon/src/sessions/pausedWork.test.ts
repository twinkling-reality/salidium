import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import {
  endStop,
  expireCollectionPause,
  type PauseReason,
  pauseCollection,
  readCollectionPause,
  readPausedIntervals,
  resumeCollection,
} from '../ingest/collectionState.ts';

let root: string;
let home: string;
let project: string;
const daemons: DaemonHandle[] = [];
const MINUTE = 60_000;
const start = Date.now() - 60 * MINUTE;
const at = (minute: number) => new Date(start + minute * MINUTE);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-paused-'));
  home = join(root, 'salidium');
  project = join(root, 'user', '.claude', 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  rmSync(root, { recursive: true, force: true });
});

let records = 0;
function line(session: string, minute: number, record: Record<string, unknown>): string {
  records++;
  return `${JSON.stringify({
    uuid: `u${records}`,
    sessionId: session,
    cwd: '/repo',
    timestamp: at(minute).toISOString(),
    ...record,
  })}\n`;
}
const says = (session: string, minute: number, text: string) =>
  line(session, minute, {
    type: 'user',
    promptId: `p${records}`,
    message: { role: 'user', content: text },
  });
const file = (session: string) => join(project, `${session}.jsonl`);

async function run(): Promise<DaemonHandle> {
  const daemon = await startDaemon({
    home,
    userHome: join(root, 'user'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
  });
  daemons.push(daemon);
  return daemon;
}

const stop = async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
};

/** Which of the words are anywhere in the files of Salidium. */
function kept(...words: string[]): string[] {
  const bytes = readdirSync(home)
    .filter((name) => name.startsWith('salidium.db'))
    .map((name) => readFileSync(join(home, name)));
  return words.filter((word) => bytes.some((data) => data.includes(word)));
}

/** A pause between the tenth and the twentieth minute of the hour before the test. */
function pauseThen(reason: PauseReason): void {
  pauseCollection(home, reason, at(10));
  resumeCollection(home, at(20));
}

describe('work done during a pause', () => {
  it('is not recorded by the daemon that was paused, nor when the file is read again', async () => {
    const session = 'aaaaaaaa-0000-4000-8000-000000000001';
    writeFileSync(file(session), says(session, 1, 'before-the-pause'));
    let daemon = await run();
    await expect.poll(() => kept('before-the-pause')).toHaveLength(1);

    daemon.pauseCollection('manual');
    const now = () => (Date.now() - start) / MINUTE;
    appendFileSync(file(session), says(session, now(), 'while-paused'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    daemon.resumeCollection();
    await new Promise((resolve) => setTimeout(resolve, 20));
    appendFileSync(file(session), says(session, now(), 'after-the-pause'));
    await expect.poll(() => kept('after-the-pause'), { timeout: 5000 }).toHaveLength(1);
    expect(kept('before-the-pause', 'while-paused')).toEqual(['before-the-pause']);
    expect(daemon.collectionStatus().gaps.recovered).toMatchObject([
      { reason: 'collection-paused' },
    ]);

    await stop();
    appendFileSync(file(session), says(session, now(), 'after-a-restart'));
    daemon = await run();
    await expect.poll(() => kept('after-a-restart'), { timeout: 5000 }).toHaveLength(1);
    expect(kept('while-paused')).toEqual([]);
  });

  it('is caught up after a stop or maintenance', async () => {
    for (const [index, reason] of (['stop', 'maintenance'] as const).entries()) {
      pauseThen(reason);
      const session = `aaaaaaaa-0000-4000-8000-00000000001${index}`;
      writeFileSync(file(session), says(session, 15, `during-${reason}`));
    }
    expect(readPausedIntervals(home)).toEqual([]);
    await run();
    await expect.poll(() => kept('during-stop', 'during-maintenance')).toHaveLength(2);
  });

  it('leaves out a session that only ran then, with its title and the results of its calls', async () => {
    pauseThen('manual');
    const only = 'aaaaaaaa-0000-4000-8000-000000000021';
    const title = (session: string, aiTitle: string) =>
      `${JSON.stringify({ type: 'ai-title', sessionId: session, aiTitle })}\n`;
    writeFileSync(
      file(only),
      title(only, 'title-before') +
        says(only, 12, 'only-in-the-pause') +
        title(only, 'title-after'),
    );
    const across = 'aaaaaaaa-0000-4000-8000-000000000022';
    const call = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'cat .env' } };
    writeFileSync(
      file(across),
      says(across, 12, 'the-first-ask') +
        line(across, 19, { type: 'assistant', message: { role: 'assistant', content: [call] } }) +
        line(across, 21, {
          type: 'user',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_1', content: 'result-of-that-call' },
            ],
          },
        }) +
        says(across, 25, 'the-later-ask'),
    );
    const daemon = await run();
    await expect.poll(() => kept('the-later-ask')).toHaveLength(1);
    expect(
      kept(
        'title-before',
        'only-in-the-pause',
        'title-after',
        'the-first-ask',
        'result-of-that-call',
      ),
    ).toEqual([]);
    const sessions = daemon.registry.listSessions();
    expect(sessions.map((session) => session.id)).toEqual([`claude-code:${across}`]);
    expect(sessions[0]?.cwd).toBe('/repo');
  });
});

describe('what counts as a pause a person set', () => {
  const ends = () =>
    readPausedIntervals(home).map(({ from, to }) =>
      [from, to].map((time) => (Date.parse(time) - start) / MINUTE),
    );

  it('goes on through a stop, and starts late when it came after one', () => {
    pauseCollection(home, 'manual', at(1));
    pauseCollection(home, 'stop', at(5));
    resumeCollection(home, at(9));
    pauseCollection(home, 'stop', at(20));
    pauseCollection(home, 'manual', at(25));
    resumeCollection(home, at(30));
    expect(ends()).toEqual([
      [1, 9],
      [25, 30],
    ]);
  });

  it('ends with its lease, whenever that is noticed', () => {
    pauseCollection(home, 'manual', at(0));
    expect(expireCollectionPause(home, at(26 * 60))).toBe(true);
    expect(ends()).toEqual([[0, 24 * 60]]);
  });

  it('ends when the person was told, whatever comes after it', () => {
    const HOUR = 60;
    // The computer was off, so nothing noticed the end of the first one.
    pauseCollection(home, 'manual', at(0));
    pauseCollection(home, 'manual', at(50 * HOUR));
    pauseCollection(home, 'stop', at(73 * HOUR));
    resumeCollection(home, at(90 * HOUR));
    expect(ends()).toEqual([
      [0, 24 * HOUR],
      [50 * HOUR, 74 * HOUR],
    ]);
  });

  it('stays when a daemon starts by itself, until the time the person was told', () => {
    pauseCollection(home, 'manual', at(0));
    endStop(home, at(10));
    pauseCollection(home, 'stop', at(20));
    endStop(home, at(30));
    expect(readCollectionPause(home)).toMatchObject({
      reason: 'manual',
      manualFrom: at(0).toISOString(),
      expiresAt: at(24 * 60).toISOString(),
    });
    endStop(home, at(25 * 60));
    expect(readCollectionPause(home)).toBeUndefined();
    pauseCollection(home, 'stop', at(26 * 60));
    endStop(home, at(27 * 60));
    expect(readCollectionPause(home)).toBeUndefined();
    expect(ends()).toEqual([[0, 24 * 60]]);
  });

  it('is a pause from version 0.9.0, and a marker nobody can read', () => {
    const marker = { version: 1, pausedAt: at(1), expiresAt: at(90), reason: 'manual' };
    writeFileSync(join(home, 'hooks-paused'), JSON.stringify(marker));
    resumeCollection(home, at(4));
    writeFileSync(join(home, 'hooks-paused'), JSON.stringify({ ...marker, reason: 'stop' }));
    resumeCollection(home, at(8));
    expect(ends()).toEqual([[1, 4]]);
    writeFileSync(join(home, 'hooks-paused'), '');
    resumeCollection(home, new Date(Date.now() + MINUTE));
    expect(readPausedIntervals(home)).toHaveLength(2);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
  });
});
