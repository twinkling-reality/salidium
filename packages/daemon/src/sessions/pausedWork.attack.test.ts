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
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import {
  type PauseReason,
  pauseCollection,
  readPausedIntervals,
  resumeCollection,
} from '../ingest/collectionState.ts';

let root: string;
let home: string;
let project: string;
const daemons: DaemonHandle[] = [];
const MINUTE = 60_000;
const start = Date.now() - 80 * 60 * MINUTE;
const at = (minute: number) => new Date(start + minute * MINUTE);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-paused-attack-'));
  home = join(root, 'salidium');
  project = join(root, 'user', '.claude', 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(async () => {
  await stop();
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
const answers = (session: string, minute: number, text: string) =>
  line(session, minute, {
    type: 'assistant',
    message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] },
  });
const calls = (session: string, minute: number, id: string, name: string, input: unknown) =>
  line(session, minute, {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
const returns = (session: string, minute: number, id: string, content: string, more = {}) =>
  line(session, minute, {
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
    ...more,
  });
const file = (session: string) => join(project, `${session}.jsonl`);
const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;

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
function kept(...words: string[]): string[] {
  const bytes = readdirSync(home)
    .filter((name) => name.startsWith('salidium.db'))
    .map((name) => readFileSync(join(home, name)));
  return words.filter((word) => bytes.some((data) => data.includes(word)));
}
function pauseThen(reason: PauseReason, from = 10, to = 20): void {
  pauseCollection(home, reason, at(from));
  resumeCollection(home, at(to));
}

describe('something from inside a pause is recorded after all', () => {
  it('leaves out a plan that was written in the pause and approved after it', async () => {
    pauseThen('manual');
    const plan = '# Plan\n\n1. secret-plan-step one\n2. secret-plan-step two\n';
    writeFileSync(
      file(id(1)),
      says(id(1), 5, 'before') +
        calls(id(1), 15, 'toolu_plan', 'ExitPlanMode', { plan }) +
        returns(id(1), 25, 'toolu_plan', 'User has approved your plan', {
          toolUseResult: { plan, isAgent: false },
        }) +
        says(id(1), 30, 'after-the-pause'),
    );
    await run();
    await expect.poll(() => kept('after-the-pause')).toHaveLength(1);
    expect(kept('secret-plan-step')).toEqual([]);
  });

  it('leaves out the hook result of a call that began in the pause, as it does the file', async () => {
    writeFileSync(file(id(2)), says(id(2), 5, 'before-the-pause'));
    const daemon = await run();
    await expect.poll(() => kept('before-the-pause')).toHaveLength(1);
    daemon.pauseCollection('manual');
    const now = () => (Date.now() - start) / MINUTE;
    appendFileSync(
      file(id(2)),
      calls(id(2), now(), 'toolu_h', 'Bash', { command: 'echo command-in-the-pause' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    daemon.resumeCollection();
    await new Promise((resolve) => setTimeout(resolve, 20));
    daemon.hooks.handle('claude-code', {
      hook_event_name: 'PostToolUse',
      session_id: id(2),
      transcript_path: file(id(2)),
      cwd: '/repo',
      tool_name: 'Bash',
      tool_use_id: 'toolu_h',
      tool_input: { command: 'echo command-in-the-pause' },
      tool_response: { stdout: 'output-of-it', stderr: '', interrupted: false },
    });
    appendFileSync(file(id(2)), says(id(2), now(), 'after-the-pause'));
    await expect.poll(() => kept('after-the-pause'), { timeout: 5000 }).toHaveLength(1);
    expect(kept('command-in-the-pause', 'output-of-it')).toEqual([]);
  });

  it('does not forget earlier pauses when the file that keeps them is damaged', async () => {
    pauseThen('manual');
    writeFileSync(file(id(3)), says(id(3), 5, 'before') + says(id(3), 15, 'while-paused'));
    await run();
    await expect.poll(() => kept('before')).toHaveLength(1);
    expect(kept('while-paused')).toEqual([]);
    await stop();
    const path = join(home, 'paused-intervals.json');
    writeFileSync(path, readFileSync(path, 'utf8').slice(0, 40));
    appendFileSync(file(id(3)), says(id(3), 30, 'after-the-pause'));
    await run();
    await expect.poll(() => kept('after-the-pause')).toHaveLength(1);
    expect(kept('while-paused')).toEqual([]);
  });

  it('does not overwrite a damaged file with only the newest pause', () => {
    pauseThen('manual', 10, 20);
    const path = join(home, 'paused-intervals.json');
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.slice(0, -4));
    pauseThen('manual', 40, 50);
    // The gap ledger also names the time, but nothing reads the ledger to leave work out.
    const files = readdirSync(home).filter((name) => name.startsWith('paused-intervals'));
    expect(files.map((name) => readFileSync(join(home, name), 'utf8')).join('')).toContain(
      at(10).toISOString(),
    );
  });

  // Known: the work of such a pause is recorded. Nothing tells which times it has, and the time
  // between the two ends is still to come and was not paused. To leave the work out, the places in
  // the files of the agents would have to be kept too.
  it.fails('keeps a pause whose end lies before its start because the clock was set back', () => {
    pauseCollection(home, 'manual', at(20));
    resumeCollection(home, at(15));
    expect(readPausedIntervals(home)).not.toEqual([]);
  });

  it('holds for subagent files, records at the edges, and other time zones', async () => {
    pauseThen('manual', 10, 20);
    pauseThen('manual', 20, 22);
    const sub = join(project, id(4), 'subagents', 'agent-a1.jsonl');
    mkdirSync(dirname(sub), { recursive: true });
    writeFileSync(
      file(id(4)),
      says(id(4), 5, 'main-before') +
        says(id(4), 10, 'main-first-edge') +
        says(id(4), 20, 'main-touching') +
        says(id(4), 22, 'main-last-edge') +
        line(id(4), 0, {
          type: 'user',
          promptId: 'zone',
          timestamp: new Date(at(15).getTime() + 5 * 60 * MINUTE)
            .toISOString()
            .replace('Z', '+05:00'),
          message: { role: 'user', content: 'other-zone' },
        }) +
        says(id(4), 23, 'main-after'),
    );
    writeFileSync(
      sub,
      line(id(4), 15, {
        type: 'assistant',
        agentId: 'a1',
        isSidechain: true,
        message: { role: 'assistant', content: [{ type: 'text', text: 'agent-inside' }] },
      }) +
        line(id(4), 25, {
          type: 'assistant',
          agentId: 'a1',
          isSidechain: true,
          message: { role: 'assistant', content: [{ type: 'text', text: 'agent-after' }] },
        }),
    );
    await run();
    await expect.poll(() => kept('main-after', 'agent-after')).toHaveLength(2);
    expect(
      kept('main-first-edge', 'main-touching', 'main-last-edge', 'other-zone', 'agent-inside'),
    ).toEqual([]);
    await stop();
    for (const name of readdirSync(home).filter((entry) => entry.startsWith('salidium.db')))
      rmSync(join(home, name));
    await run();
    await expect.poll(() => kept('main-after', 'agent-after')).toHaveLength(2);
    expect(kept('main-first-edge', 'main-last-edge', 'other-zone', 'agent-inside')).toEqual([]);
  });

  it('holds when the daemon was killed in the pause and the marker is all that is left', async () => {
    pauseCollection(home, 'manual', at(10));
    pauseCollection(home, 'stop', at(12));
    writeFileSync(file(id(5)), says(id(5), 5, 'was-before') + says(id(5), 15, 'was-inside'));
    const daemon = await run();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(kept('was-before', 'was-inside')).toEqual([]);
    daemon.resumeCollection();
    await expect.poll(() => kept('was-before')).toHaveLength(1);
    expect(kept('was-inside')).toEqual([]);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
  });
});

describe('work outside a pause is lost because of it', () => {
  const HOUR = 60;

  it('ends a pause at the time the person was told, also when they pause again days later', async () => {
    // Paused for a day, then the Mac was off. Nothing ran that could notice the end.
    pauseCollection(home, 'manual', at(0));
    pauseCollection(home, 'manual', at(50 * HOUR));
    resumeCollection(home, at(51 * HOUR));
    writeFileSync(
      file(id(11)),
      says(id(11), 5 * HOUR, 'in-the-first-pause') +
        says(id(11), 40 * HOUR, 'long-after-the-first-pause') +
        says(id(11), 50.5 * HOUR, 'in-the-second-pause') +
        says(id(11), 52 * HOUR, 'after-both'),
    );
    await run();
    await expect.poll(() => kept('after-both')).toHaveLength(1);
    expect(kept('in-the-first-pause', 'long-after-the-first-pause', 'in-the-second-pause')).toEqual(
      ['long-after-the-first-pause'],
    );
  });

  it('ends a pause at the time the person was told, also when Salidium is stopped meanwhile', async () => {
    pauseCollection(home, 'manual', at(0));
    pauseCollection(home, 'stop', at(23 * HOUR));
    resumeCollection(home, at(46 * HOUR));
    writeFileSync(
      file(id(12)),
      says(id(12), 30 * HOUR, 'the-day-after-the-pause') + says(id(12), 47 * HOUR, 'at-the-end'),
    );
    await run();
    await expect.poll(() => kept('at-the-end')).toHaveLength(1);
    expect(kept('the-day-after-the-pause')).toHaveLength(1);
  });

  it('does not show a session at work for ever when its turn ended in the pause', async () => {
    pauseThen('manual');
    writeFileSync(
      file(id(13)),
      says(id(13), 5, 'the-ask') +
        calls(id(13), 9, 'toolu_long', 'Bash', { command: 'sleep 60' }) +
        returns(id(13), 11, 'toolu_long', 'done') +
        answers(id(13), 15, 'finished'),
    );
    const daemon = await run();
    await expect.poll(() => kept('the-ask')).toHaveLength(1);
    const session = daemon.registry.listSessions()[0];
    expect(session?.id).toBe(`claude-code:${id(13)}`);
    expect(session?.status).not.toBe('working');
  });

  it('keeps a turn on both sides of a pause and a call that only touched it', async () => {
    pauseThen('manual');
    writeFileSync(
      file(id(14)),
      says(id(14), 5, 'turn-begins') +
        calls(id(14), 8, 'toolu_a', 'Bash', { command: 'echo call-before' }) +
        returns(id(14), 9, 'toolu_a', 'result-before') +
        calls(id(14), 21, 'toolu_b', 'Bash', { command: 'echo call-after' }) +
        returns(id(14), 22, 'toolu_b', 'result-after') +
        answers(id(14), 23, 'turn-ends'),
    );
    await run();
    const all = [
      'turn-begins',
      'call-before',
      'result-before',
      'call-after',
      'result-after',
      'turn-ends',
    ];
    await expect.poll(() => kept('turn-ends')).toHaveLength(1);
    expect(kept(...all)).toEqual(all);
  });
});
