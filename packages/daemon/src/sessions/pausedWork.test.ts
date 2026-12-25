import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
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

/** A daemon can take long to read while the suite runs. */
const WAIT = { timeout: 15_000 };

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

describe('a pause that lasts', () => {
  it('stands over the list and in the place of the state, until it ends', async () => {
    const session = 'aaaaaaaa-0000-4000-8000-000000000009';
    const now = (Date.now() - start) / MINUTE;
    writeFileSync(file(session), says(session, now - 0.5, 'Show the price'));
    let daemon = await run();
    const get = async (path: string) => {
      const headers = { authorization: `Bearer ${daemon.token}` };
      return (
        await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${path}`, { headers })
      ).json();
    };
    const seen = async () => {
      const { paused: list, sessions } = await get('rows');
      const { state, paused } = await get(`claude-code:${session}/page`);
      return { list, row: sessions[0]?.row?.state, state, paused };
    };
    await expect.poll(seen, WAIT).toEqual({ row: 'works', state: 'works' });
    let told = 0;
    daemon.registry.subscribePauses(() => (told += 1));

    daemon.pauseCollection('manual');
    const paused = daemon.registry.pausedSince;
    expect(paused).toBeDefined();
    const isPaused = { list: paused, row: 'ended', state: 'ended', paused };
    await expect.poll(seen, WAIT).toEqual(isPaused);
    // A daemon that starts meanwhile says the same.
    await stop();
    daemon = await run();
    await expect.poll(seen, WAIT).toEqual(isPaused);

    daemon.resumeCollection();
    // What happened in it is not known, so the agent does not work again before its next entry.
    await expect.poll(seen, WAIT).toEqual({ row: 'ended', state: 'ended' });
    expect(told).toBe(1);
  });
});

describe('work done during a pause', () => {
  it('is not recorded by the daemon that was paused, nor when the file is read again', async () => {
    const session = 'aaaaaaaa-0000-4000-8000-000000000001';
    writeFileSync(file(session), says(session, 1, 'before-the-pause'));
    let daemon = await run();
    await expect.poll(() => kept('before-the-pause'), WAIT).toHaveLength(1);

    daemon.pauseCollection('manual');
    const now = () => (Date.now() - start) / MINUTE;
    appendFileSync(file(session), says(session, now(), 'while-paused'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    daemon.resumeCollection();
    await new Promise((resolve) => setTimeout(resolve, 20));
    appendFileSync(file(session), says(session, now(), 'after-the-pause'));
    await expect.poll(() => kept('after-the-pause'), WAIT).toHaveLength(1);
    expect(kept('before-the-pause', 'while-paused')).toEqual(['before-the-pause']);
    expect(daemon.collectionStatus().gaps.recovered).toMatchObject([
      { reason: 'collection-paused' },
    ]);

    await stop();
    appendFileSync(file(session), says(session, now(), 'after-a-restart'));
    daemon = await run();
    await expect.poll(() => kept('after-a-restart'), WAIT).toHaveLength(1);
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
    await expect.poll(() => kept('during-stop', 'during-maintenance'), WAIT).toHaveLength(2);
  });

  it('is kept to the last line and hook when it was done while the page compacted the store', async () => {
    const session = 'aaaaaaaa-0000-4000-8000-000000000020';
    const text = () => randomBytes(6_000).toString('base64');
    writeFileSync(
      file(session),
      Array.from({ length: 400 }, () => says(session, 1, text())).join(''),
    );
    const daemon = await run();
    const compact = async () => {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/storage/compact`,
        { method: 'POST', headers: { Authorization: `Bearer ${daemon.token}` } },
      );
      return response.status;
    };
    await expect.poll(compact, { timeout: 10_000 }).toBe(200);

    // Another process, because the daemon does nothing else while it compacts.
    const agent = join(root, 'agent.mjs');
    writeFileSync(
      agent,
      `import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs';
      const [file, pending, session, stop] = process.argv.slice(2);
      let n = 1000;
      for (; !existsSync(stop) && n < 9999; n++) {
        const timestamp = new Date().toISOString();
        const message = { role: 'user', content: 'line-' + n };
        const said = { type: 'user', uuid: 'w' + n, promptId: 'w' + n, sessionId: session, cwd: '/repo', timestamp, message };
        appendFileSync(file, JSON.stringify(said) + String.fromCharCode(10));
        const hook = pending + '/claude-code_' + n;
        writeFileSync(hook + '.json', JSON.stringify({
          hook_event_name: 'PostToolUse', session_id: session, transcript_path: file, cwd: '/repo',
          tool_name: 'Bash', tool_use_id: 'toolu_' + n, tool_input: { command: "echo" },
          tool_response: { stdout: '', stderr: '', interrupted: false },
        }));
        renameSync(hook + '.json', hook + '.ready.json');
        if (n === 1020) process.stdout.write('working');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      process.exitCode = n < 9999 ? 0 : 1;`,
    );
    const pending = join(home, 'spool', 'pending');
    mkdirSync(pending, { recursive: true });
    const enough = join(root, 'enough');
    const working = spawn(process.execPath, [agent, file(session), pending, session, enough], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const ended = once(working, 'exit');
    await once(working.stdout, 'data');
    expect(await compact()).toBe(200);
    writeFileSync(enough, '');
    expect(await ended).toEqual([0, null]);

    const steps = readFileSync(file(session), 'utf8').trim().split('\n').length - 400;
    expect(steps).toBeGreaterThan(20);
    const words = Array.from({ length: steps }, (_, n) => [
      `line-${n + 1000}`,
      `toolu_${n + 1000}`,
    ]);
    const missing = () => {
      const recorded = JSON.stringify(
        daemon.registry
          .eventsAfter(`claude-code:${session}`, 400)
          .filter((event) => event.kind !== 'session.updated'),
      );
      return words.flat().filter((word) => !recorded.includes(word));
    };
    await expect.poll(missing, { timeout: 10_000, interval: 200 }).toEqual([]);
    expect(readPausedIntervals(home)).toEqual([]);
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
    await expect.poll(() => kept('the-later-ask'), WAIT).toHaveLength(1);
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

  const later = 'aaaaaaaa-0000-4000-8000-000000000023';
  const calls = (minute: number, id: string, name: string, input: object) =>
    line(later, minute, {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    });

  it('leaves out a plan that was written then and approved after it', async () => {
    pauseThen('manual');
    const plan = '# Plan\n\n1. step-of-the-pause one\n2. step-of-the-pause two\n';
    const content = [{ type: 'tool_result', tool_use_id: 'toolu_p', content: 'Approved' }];
    writeFileSync(
      file(later),
      says(later, 5, 'before') +
        calls(15, 'toolu_p', 'ExitPlanMode', { plan }) +
        line(later, 25, {
          type: 'user',
          message: { role: 'user', content },
          toolUseResult: { plan, isAgent: false },
        }) +
        says(later, 30, 'after-the-pause'),
    );
    await run();
    await expect.poll(() => kept('after-the-pause'), WAIT).toHaveLength(1);
    expect(kept('step-of-the-pause')).toEqual([]);
  });

  it('leaves out what a hook says of a call that began then, and keeps it of a later one', async () => {
    writeFileSync(file(later), says(later, 5, 'before'));
    const daemon = await run();
    await expect.poll(() => kept('before'), WAIT).toHaveLength(1);
    const now = () => (Date.now() - start) / MINUTE;
    const moment = () => new Promise((resolve) => setTimeout(resolve, 20));
    const result = (id: string, command: string, stdout: string) =>
      daemon.hooks.handle('claude-code', {
        hook_event_name: 'PostToolUse',
        session_id: later,
        transcript_path: file(later),
        cwd: '/repo',
        tool_name: 'Bash',
        tool_use_id: id,
        tool_input: { command },
        tool_response: { stdout, stderr: '', interrupted: false },
      });
    daemon.pauseCollection('manual');
    appendFileSync(file(later), calls(now(), 'toolu_in', 'Bash', { command: 'echo paused-one' }));
    await moment();
    daemon.resumeCollection();
    await moment();
    // The hook comes before the file is read again, and once more after it.
    expect(result('toolu_in', 'echo paused-one', 'output-of-it')).toBe(0);
    appendFileSync(file(later), calls(now(), 'toolu_out', 'Bash', { command: 'echo later-one' }));
    await expect.poll(() => kept('later-one'), WAIT).toHaveLength(1);
    expect(result('toolu_in', 'echo paused-one', 'output-of-it')).toBe(0);
    expect(result('toolu_out', 'echo later-one', 'its-own-output')).toBe(1);
    expect(kept('paused-one', 'output-of-it', 'its-own-output')).toEqual(['its-own-output']);
  });
});

describe('a session without a file, soon after a pause', () => {
  const session = 'ses-without-a-file';
  const hook = (daemon: DaemonHandle, name: string, id: string, response?: string) =>
    daemon.hooks.handle('claude-code', {
      hook_event_name: name,
      session_id: session,
      cwd: '/repo',
      tool_name: 'Bash',
      tool_use_id: id,
      tool_input: { command: `echo ${id}` },
      ...(response ? { tool_response: { stdout: response, stderr: '', interrupted: false } } : {}),
    });

  it('keeps a result whose hook comes before the hook of its call', async () => {
    pauseCollection(home, 'manual', at(10));
    resumeCollection(home, at(20));
    const daemon = await run();
    expect(hook(daemon, 'PostToolUse', 'quick', 'its-own-output')).toBe(0);
    for (let n = 0; n < 250; n++) hook(daemon, 'PostToolUse', `never-called-${n}`, 'lost-output');
    expect(hook(daemon, 'PostToolUse', 'second', 'the-second-output')).toBe(0);
    expect(hook(daemon, 'PreToolUse', 'second')).toBe(2);
    const { activities } = daemon.registry.readSession(`claude-code:${session}`)?.state ?? {};
    expect(activities?.second).toMatchObject({ status: 'completed' });
    // Only so many are held, the newest ones.
    expect(hook(daemon, 'PreToolUse', 'quick')).toBe(1);
    expect(kept('the-second-output', 'lost-output')).toEqual(['the-second-output']);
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

  it.each(['paused-intervals.json', 'paused-intervals.copy.json'])(
    'is still known when %s is damaged, and the next start repairs the file',
    (name) => {
      pauseThen('manual');
      const path = join(home, name);
      const whole = readFileSync(path, 'utf8');
      for (const damaged of [whole.slice(0, 40), '', '{}']) {
        writeFileSync(path, damaged);
        expect(ends()).toEqual([[10, 20]]);
        endStop(home);
        expect(readFileSync(path, 'utf8')).toBe(whole);
      }
      rmSync(path);
      pauseCollection(home, 'manual', at(40));
      resumeCollection(home, at(50));
      expect(ends()).toEqual([
        [10, 20],
        [40, 50],
      ]);
    },
  );

  it('leaves out nothing that is still to come when the clock was set back in it', () => {
    pauseCollection(home, 'manual', at(20));
    resumeCollection(home, at(15));
    expect(ends()).toEqual([]);
    pauseCollection(home, 'manual', at(30));
    resumeCollection(home, at(40));
    expect(ends()).toEqual([[30, 40]]);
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
