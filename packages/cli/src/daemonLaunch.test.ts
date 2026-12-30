import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isolateProviders, type ProviderIsolation } from '@salidium/adapter-kit/testing';
import { localTime } from '@salidium/core';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const folder = mkdtempSync(join(tmpdir(), 'salidium-daemon-launch-'));
const temporaryDirectories: string[] = [];
/*
 * Provider state per Salidium home, so the daemon a test starts and the commands that inspect it
 * see the same empty Claude Code and Codex state, and none of them see the developer's. These
 * daemons turn explanations on, and must neither observe a live session nor find a `claude` to
 * explain it with.
 */
const isolatedProviders = new Map<string, ProviderIsolation>();

function providers(home: string): ProviderIsolation {
  let isolation = isolatedProviders.get(home);
  if (!isolation) {
    isolation = isolateProviders();
    isolatedProviders.set(home, isolation);
  }
  return isolation;
}
/*
 * Every process of this file has the name of its folder among its arguments, and so has the daemon
 * that it starts, because a daemon gets the arguments of Node from whoever starts it. The folder is
 * a condition no package has, so it changes nothing else.
 */
const cli = [
  '--conditions=development',
  `--conditions=${basename(folder)}`,
  join(import.meta.dirname, 'main.ts'),
];

/*
 * The CLI's own version, read rather than written down.
 *
 * Four assertions here used to name it. Three said `0.1.0` and one planted a `0.2.0` daemon to
 * stand for one that is newer than the CLI, which meant the first release after they were written
 * broke its own suite twice over: the bump made every literal wrong, and it made the daemon the
 * fourth test plants exactly as new as the CLI rather than ahead of it, so the refusal it asserts
 * stopped happening. A version is a fact about the package, and this reads it from the package.
 */
const VERSION = (
  JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
    version: string;
  }
).version;

/** Unambiguously ahead of the CLI, whatever the CLI is at. */
const NEWER = `${Number(VERSION.split('.')[0]) + 1}.0.0`;

function temporaryHome(): string {
  const path = mkdtempSync(join(folder, 'home-'));
  temporaryDirectories.push(path);
  return path;
}

/*
 * A guard against a hang, not a budget. Every run here is a whole Node process loading this CLI from
 * TypeScript source, several of them spawn a second one, and a computer that is busy with something
 * else can take many times as long for that. A launch that waits in vain is not hidden by it: the
 * ready loop gives up by itself, and then the command says so and ends with 1.
 */
const HANG_MS = 40_000;
vi.setConfig({ testTimeout: 3 * HANG_MS });

function run(home: string, args: string[], port: string, historyDays = '0') {
  const began = Date.now();
  const result = spawnSync(process.execPath, [...cli, ...args], {
    encoding: 'utf8',
    timeout: HANG_MS,
    env: providers(home).environment({
      SALIDIUM_HOME: home,
      SALIDIUM_PORT: port,
      SALIDIUM_HISTORY_DAYS: historyDays,
      SALIDIUM_NO_GIT: '1',
    }),
  });
  // Else a run that was cut short looks like one that printed nothing.
  if (result.error) throw result.error;
  return { ...result, elapsed: Date.now() - began };
}

function start(home: string, port: string) {
  return run(home, ['start'], port);
}

/*
 * What a run spent on top of merely starting: the part the launch path is answerable for.
 *
 * The assertions using this are about a path that must not wait. It rejects its configuration
 * before a daemon is ever spawned, and the ready loop it therefore never enters is a hundred
 * ticks of 100ms, so what is being ruled out is a ten-second hang.
 *
 * They were absolute budgets and measured the wrong thing. Every run here is a whole Node process
 * loading this CLI from TypeScript source, which is most of the elapsed time and none of the
 * behaviour; on a busy machine that startup alone exceeded the budget, so they failed under a
 * full suite and passed alone, which is a statement about the machine.
 *
 * `--version` is the same binary doing the least it can do, and it is measured next to the run it
 * is compared against rather than once for the file: the load on a shared machine moves during a
 * suite, and a baseline taken at a quiet moment is not the baseline the later run experienced.
 */
function overStartup(home: string, result: { elapsed: number }): number {
  return result.elapsed - run(home, ['--version'], '0').elapsed;
}

/**
 * A `daemon.json` naming a live process and a port nothing is listening on.
 *
 * "Present and silent" made deterministic. A refused connection and a timed-out one are the same
 * `false` to the CLI's probe, so this reproduces a busy daemon without having to make one busy.
 */
function silentDaemon(home: string) {
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    stdio: 'ignore',
  });
  if (!sleeper.pid) throw new Error('disposable child has no pid');
  writeFileSync(
    join(home, 'daemon.json'),
    JSON.stringify({
      pid: sleeper.pid,
      port: 1,
      token: 'a'.repeat(64),
      startedAt: new Date().toISOString(),
      version: VERSION,
    }),
  );
  return sleeper;
}

async function dispose(sleeper: ReturnType<typeof spawn>): Promise<void> {
  if (!sleeper.pid || !processExists(sleeper.pid)) return;
  const exited = new Promise<void>((resolve) => sleeper.once('exit', () => resolve()));
  sleeper.kill('SIGTERM');
  await exited;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The processes of this file that still run, found by name. One cut short left no other trace. */
function started(...words: string[]): number[] {
  const found = spawnSync('pgrep', ['-f', [basename(folder), ...words].join('.*')], {
    encoding: 'utf8',
  });
  return (found.stdout ?? '').split('\n').filter(Boolean).map(Number);
}

async function endStarted(): Promise<void> {
  for (let waited = 0; started().length > 0; waited += 50) {
    for (const pid of started())
      try {
        process.kill(pid, waited < 5_000 ? 'SIGTERM' : 'SIGKILL');
      } catch {
        /* It ended by itself. */
      }
    await sleep(50);
  }
}

// A test that ran out of time goes on until its next wait ends, and can start something then.
afterAll(async () => {
  await endStarted();
  rmSync(folder, { recursive: true, force: true });
});

afterEach(async () => {
  await endStarted();
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
  for (const isolation of isolatedProviders.values()) isolation.dispose();
  isolatedProviders.clear();
});

describe('what this file starts', () => {
  it('ends with it, also a daemon whose start was cut short', async () => {
    const home = temporaryHome();
    const launcher = spawn(process.execPath, [...cli, 'start'], {
      stdio: 'ignore',
      env: providers(home).environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    });
    const ended = once(launcher, 'exit');
    while (started('daemon$').length === 0) await sleep(5);
    launcher.kill('SIGKILL');
    await ended;
    expect(started('daemon$')).toHaveLength(1);
    await endStarted();
    expect(started()).toEqual([]);
  });
});

describe('detached daemon launch failures', () => {
  it('keeps a pause until its time, and lets a later command clear one that is over', () => {
    const home = temporaryHome();
    const paused = run(home, ['pause', '--json'], '0');
    expect(paused.status).toBe(0);
    expect(JSON.parse(paused.stdout)).toMatchObject({
      state: 'paused',
      pause: { reason: 'manual' },
      queue: { files: 0, bytes: 0 },
    });
    expect(existsSync(join(home, 'hooks-paused'))).toBe(true);

    const service = run(home, ['service', 'status', '--json'], '0');
    expect(service.status).toBe(1);
    expect(JSON.parse(service.stdout)).toMatchObject({
      supported: process.platform === 'darwin',
      installed: false,
      enabled: false,
    });
    // Inspection is the exception to implicit resume: asking whether supervision is installed
    // must not restart collection the user deliberately paused.
    expect(existsSync(join(home, 'hooks-paused'))).toBe(true);

    // Printing help or the version reads nothing of Salidium's state, so it is not recovering it.
    expect(run(home, ['--version'], '0').status).toBe(0);
    expect(run(home, ['help'], '0').status).toBe(0);
    expect(run(home, ['stauts'], '0').status).toBe(2);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(true);

    // Looking whether the pause holds does not end it, and says until when it holds.
    const marker = join(home, 'hooks-paused');
    const { expiresAt } = JSON.parse(readFileSync(marker, 'utf8')) as { expiresAt: string };
    expect(run(home, ['status'], '0').stdout).toContain(
      `Collection: Paused until ${localTime(expiresAt)}, or until \`npx salidium resume\`\n`,
    );
    expect(run(home, ['doctor'], '0').stdout).toContain(
      `collection paused until ${localTime(expiresAt)}`,
    );
    run(home, ['storage'], '0');
    run(home, ['config', 'set', 'alerts.queueGrowthFiles', '101'], '0');
    expect(existsSync(marker)).toBe(true);

    // The daemon that would have ended it at its time is gone, so the next command does.
    const over = new Date(Date.now() - 1000).toISOString();
    const pause = JSON.parse(readFileSync(marker, 'utf8')) as object;
    writeFileSync(marker, JSON.stringify({ ...pause, expiresAt: over, manualUntil: over }));
    run(home, ['storage'], '0');
    expect(existsSync(marker)).toBe(false);
    expect(JSON.parse(readFileSync(join(home, 'collection-gaps.json'), 'utf8'))).toMatchObject({
      episodes: [{ reason: 'collection-paused', exactCount: null }],
    });
  });

  it('reports machine cost as JSON and supports an exit-code-only status', () => {
    const home = temporaryHome();
    const json = run(home, ['status', '--json'], '0');
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      daemon: { presence: 'absent' },
      collection: {
        state: 'active',
        queue: { files: 0, bytes: 0, oldestAt: null },
        store: { bytes: null, retention: null, lastIngestAt: null },
      },
    });
    const quiet = run(home, ['status', '--quiet'], '0');
    expect(quiet.status).toBe(1);
    expect(quiet.stdout).toBe('');
    expect(quiet.stderr).toBe('');
  });

  it('shows, changes, and resets versioned local configuration with source labels', () => {
    const home = temporaryHome();
    const initial = run(home, ['config', 'show', '--json'], '0');
    expect(initial.status).toBe(0);
    expect(JSON.parse(initial.stdout)).toMatchObject({
      contractVersion: 1,
      schemaVersion: 1,
      values: {
        history: {
          days: { value: 0, source: 'environment', environment: 'SALIDIUM_HISTORY_DAYS' },
        },
        alerts: { queueAgeMinutes: { value: 10, source: 'default' } },
      },
    });

    const changed = run(home, ['config', 'set', 'alerts.queueAgeMinutes', '30', '--json'], '0');
    expect(changed.status).toBe(0);
    expect(JSON.parse(changed.stdout)).toMatchObject({
      revision: 1,
      values: { alerts: { queueAgeMinutes: { value: 30, source: 'stored' } } },
    });
    expect(JSON.parse(readFileSync(join(home, 'operations-config.json'), 'utf8'))).toMatchObject({
      version: 1,
      settings: { alerts: { queueAgeMinutes: 30 } },
    });

    const reset = run(home, ['config', 'reset', 'alerts.queueAgeMinutes', '--json'], '0');
    expect(reset.status).toBe(0);
    expect(JSON.parse(reset.stdout)).toMatchObject({
      revision: 2,
      values: { alerts: { queueAgeMinutes: { value: 10, source: 'default' } } },
    });

    const notifications = run(
      home,
      ['config', 'set', 'alerts.nativeNotifications', 'true', '--json'],
      '0',
    );
    expect(notifications.status).toBe(0);
    expect(JSON.parse(notifications.stdout)).toMatchObject({
      revision: 3,
      values: { alerts: { nativeNotifications: { value: true, source: 'stored' } } },
    });
  });

  it('previews diagnostic contents and inspects an empty durable queue as structured JSON', () => {
    const home = temporaryHome();
    const preview = run(home, ['doctor', '--bundle', '--dry-run', '--json'], '0');
    const diagnostic = JSON.parse(preview.stdout).diagnosticBundle;
    expect(diagnostic).toMatchObject({
      dryRun: true,
      manifest: { contractVersion: 1 },
    });
    expect(diagnostic.manifest.excludes).toEqual(
      expect.arrayContaining([
        'transcript contents',
        'raw canonical events',
        'prompts and command output',
        'authentication tokens and secrets',
      ]),
    );

    const queue = run(home, ['maintenance', 'queue', '--limit=0', '--json'], '0');
    expect(queue.status).toBe(0);
    expect(JSON.parse(queue.stdout)).toMatchObject({
      contractVersion: 1,
      exactTotals: true,
      totalFiles: 0,
      totalBytes: 0,
      entries: [],
    });
  });

  it('keeps explanations local by default and changes the persisted setting while stopped', () => {
    const home = temporaryHome();
    const initial = run(home, ['explanations'], '0');
    expect(initial.status).toBe(0);
    expect(initial.stdout).toMatch(/Explanations: Local only · No model calls/);

    const changed = run(home, ['explanations', 'when-done'], '0');
    expect(changed.status).toBe(0);
    expect(changed.stdout).toMatch(/Saved: When done · One model call after a session ends/);
    expect(JSON.parse(readFileSync(join(home, 'operations-config.json'), 'utf8'))).toMatchObject({
      version: 1,
      settings: { explainer: { cadence: 'session' } },
    });
  });

  it('changes explanations immediately while running and reports the active state', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    try {
      const changed = run(home, ['explanations', 'each-reply'], '0');
      expect(changed.status).toBe(0);
      expect(changed.stdout).toMatch(/Saved: Each reply/);

      const status = run(home, ['status'], '0');
      expect(status.stdout).toMatch(
        /Explanations: Each reply · One model call after each agent reply/,
      );
      expect(status.stdout).toMatch(/Local endpoint: http:\/\/127\.0\.0\.1:\d+ · state /);
      expect(status.stdout).toMatch(/Desktop notifications: Off/);
      expect(status.stdout).toMatch(/Control: npx salidium open/);
      // No login service in this home, so there is no control in the menu bar either.
      expect(status.stdout).not.toMatch(/menu bar/);
    } finally {
      run(home, ['explanations', 'off'], '0');
      run(home, ['stop'], '0');
    }
  });

  it('stops watch mode promptly on Ctrl-C instead of waiting for the refresh interval', async () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const watcher = spawn(process.execPath, [...cli, 'status', '--watch', '--interval=60'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: providers(home).environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    });
    let stdout = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('watch mode produced no snapshot')),
          HANG_MS,
        );
        watcher.once('error', reject);
        watcher.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
          if (!stdout.includes('Health:')) return;
          clearTimeout(timer);
          resolve();
        });
      });
      const interruptedAt = Date.now();
      watcher.kill('SIGINT');
      const code = await new Promise<number | null>((resolve) =>
        watcher.once('exit', (exitCode) => resolve(exitCode)),
      );
      expect(Date.now() - interruptedAt).toBeLessThan(5_000);
      expect(code).toBe(0);
    } finally {
      if (watcher.pid && processExists(watcher.pid)) watcher.kill('SIGTERM');
      run(home, ['stop'], '0');
    }
  });

  it('stops in order when the terminal it runs in is closed', async () => {
    const home = temporaryHome();
    const daemon = spawn(process.execPath, [...cli, 'daemon'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: providers(home).environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    });
    try {
      await once(daemon.stdout, 'data');
      daemon.kill('SIGHUP');
      // Killed by the signal, it could not end the model call that it had started.
      expect(await once(daemon, 'exit')).toEqual([0, null]);
    } finally {
      await dispose(daemon);
    }
  });

  it('stops collection as well as the daemon and accounts for the saved queue', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const stopped = run(home, ['stop'], '0', '7');
    expect(stopped.status).toBe(0);
    expect(stopped.stdout).toMatch(
      /What your agents do until Salidium starts again is read from their own files/,
    );
    expect(stopped.stdout).toContain('Received and not read yet: 0 files, 0 B.');
    // Nobody paused.
    expect(stopped.stdout).not.toMatch(/at pause|queue/);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(true);
  });

  it('stops also when it cannot write that it was stopped, as on a full disk', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const { pid } = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8'));
    // Nothing can be put in the place of a folder that holds something.
    mkdirSync(join(home, 'hooks-paused', 'taken'), { recursive: true });
    const stopped = run(home, ['stop'], '0', '7');
    expect(stopped.stdout).toContain(`stopped daemon (pid ${pid})`);
    expect(stopped.stderr).toMatch(/could not note that it was stopped: /);
    expect(stopped.status).toBe(0);
    expect(processExists(pid)).toBe(false);
  });

  it('does not promise at a stop what a pause or a history of 0 days leaves out', () => {
    const home = temporaryHome();
    run(home, ['pause'], '0');
    const paused = run(home, ['stop'], '0', '7').stdout;
    expect(paused).toMatch(
      /Your pause goes on: work done until .* is not recorded, also not later/,
    );
    expect(paused).not.toMatch(/until Salidium starts again is read/);
    run(home, ['resume'], '0');
    expect(run(home, ['stop'], '0').stdout).toMatch(
      /until Salidium starts again is not recorded, because reading earlier work is off/,
    );
  });

  /*
   * The regression this guards. A release check ran `salidium help` against a home whose owner
   * had stopped Salidium, the command cleared the stop pause, and with no daemon to drain them the
   * hooks spooled until the pressure markers tripped. A stop pause is not a dead daemon's lease;
   * it stands in for the daemon until something starts it again.
   */
  it('keeps a stop pause through ordinary commands until the daemon starts again', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    expect(run(home, ['stop'], '0').status).toBe(0);
    for (const args of [['help'], ['--version'], ['status'], ['storage']]) {
      run(home, args, '0');
      expect(existsSync(join(home, 'hooks-paused'))).toBe(true);
    }
    // The import reads the work of an ordinary stop, so it is no gap.
    expect(run(home, ['start'], '0', '30').status).toBe(0);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
    expect(existsSync(join(home, 'collection-gaps.json'))).toBe(false);
    run(home, ['stop'], '0');
  });

  it('reports the new lossless layout and preserves an existing pause during optimization', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    expect(run(home, ['stop'], '0').status).toBe(0);
    const pause = readFileSync(join(home, 'hooks-paused'), 'utf8');

    const status = run(home, ['storage'], '0');
    expect(status.status).toBe(0);
    expect(status.stdout).toMatch(/Layout: Optimized/);

    const optimized = run(home, ['storage', 'optimize'], '0');
    expect(optimized.status).toBe(0);
    expect(optimized.stdout).toMatch(/already optimized/);
    expect(readFileSync(join(home, 'hooks-paused'), 'utf8')).toBe(pause);
  });

  it.each([
    ['Ctrl-C', 'SIGINT', true],
    ['SIGHUP', 'SIGHUP', true],
    ['the terminal window was closed', 'SIGHUP', false],
  ] as const)('runs again and records after %s during storage work', async (_, signal, heard) => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const before = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')).pid;
    const work = spawn(process.execPath, [...cli, 'storage', 'compact'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: providers(home).environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    });
    let said = '';
    work.stderr.on('data', (chunk) => {
      said += String(chunk);
    });
    try {
      const ended = once(work, 'exit');
      await once(work.stdout, 'data');
      // Once it has paused collection, so that a daemon which goes on by itself is no proof.
      while (work.exitCode === null && !existsSync(join(home, 'hooks-paused'))) await sleep(5);
      if (!heard) for (const output of [work.stdout, work.stderr]) output.destroy();
      work.kill(signal);
      expect(await ended).toEqual([130, null]);
      expect(said).toBe(heard ? 'Interrupted. Salidium goes on as before.\n' : '');
      expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
      const after = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')).pid;
      expect(after).not.toBe(before);
      expect(JSON.parse(run(home, ['status', '--json'], '0').stdout).collection.state).toBe(
        'active',
      );
    } finally {
      await dispose(work);
      run(home, ['stop'], '0');
    }
  });

  it('compacts beside a running daemon, and starts it again', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    // Four processes one after another: the command, its work, and two daemons.
    const result = run(home, ['storage', 'compact', '--json'], '0');
    expect(JSON.parse(result.stdout)).toMatchObject({ contractVersion: 1 });
    expect(result.status).toBe(0);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
    expect(run(home, ['stop'], '0').status).toBe(0);
  });

  it('prints the installed version without starting the daemon', () => {
    const home = temporaryHome();
    const result = run(home, ['--version'], '0');
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(VERSION);
    expect(existsSync(join(home, 'daemon.json'))).toBe(false);
  });

  it('rejects an invalid port before spawning a daemon', () => {
    const home = temporaryHome();
    const result = start(home, 'not-a-port');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SALIDIUM_PORT must be an integer from 0 to 65535/);
    // Rejected before the spawn, so it owes nothing beyond starting up.
    expect(overStartup(home, result)).toBeLessThan(1_500);
    expect(existsSync(join(home, 'daemon.log'))).toBe(false);
  });

  it('rejects an invalid history window before spawning and reports it in doctor', () => {
    const home = temporaryHome();
    const started = run(home, ['start'], '0', 'banana');
    expect(started.status).toBe(1);
    expect(started.stderr).toMatch(/SALIDIUM_HISTORY_DAYS must be a nonnegative whole number/);
    // Rejected before the spawn, so it owes nothing beyond starting up.
    expect(overStartup(home, started)).toBeLessThan(1_500);
    expect(existsSync(join(home, 'daemon.log'))).toBe(false);

    const diagnosed = run(home, ['doctor'], '0', '-1');
    expect(diagnosed.status).toBe(1);
    expect(diagnosed.stdout).toMatch(/SALIDIUM_HISTORY_DAYS must be a nonnegative whole number/);
  });

  it.each([
    ['restart', ['restart', '--no-open']],
    ['storage work', ['maintenance', 'compact']],
  ])('leaves a running daemon alone when %s could not start it again', (_, command) => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const record = readFileSync(join(home, 'daemon.json'), 'utf8');

    const refused = run(home, command, '0', 'banana');
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/SALIDIUM_HISTORY_DAYS must be a nonnegative whole number/);
    expect(processExists(JSON.parse(record).pid)).toBe(true);
    expect(readFileSync(join(home, 'daemon.json'), 'utf8')).toBe(record);
    expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
  });

  it('reports an occupied port promptly and preserves the child error in the bounded startup log', async () => {
    const home = temporaryHome();
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server has no TCP port');
    try {
      const result = start(home, String(address.port));
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/daemon exited with code 1 before it became ready/);
      expect(result.stderr).toMatch(/daemon-startup\.log/);
      /*
       * The reason, not only the path to it. This used to end at the log file name, so the whole
       * message was an instruction to go and read something; in the menu bar that arrives as a
       * modal naming an absolute path inside a state directory and nothing a reader can act on.
       */
      expect(result.stderr).toMatch(/EADDRINUSE|address already in use/);
      /*
       * Promptness is asserted by the two lines above rather than by a clock. This path spawns a
       * second Node process, and that child's own startup is most of the elapsed time and none of
       * the behaviour, so there is no budget here that a loaded machine cannot break. What is
       * left is stronger anyway: the message quoted above is reachable only by leaving the ready
       * loop on the child's exit, never by exhausting it, which says that the daemon was started
       * and has not answered yet.
       */
      expect(readFileSync(join(home, 'daemon-startup.log'), 'utf8')).toMatch(/EADDRINUSE/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('starts no second daemon on the same history under another port', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const record = readFileSync(join(home, 'daemon.json'), 'utf8');

    const second = run(home, ['daemon'], '0');
    expect(second.status).toBe(1);
    expect(second.stderr).toMatch(/another Salidium process( \(\d+\))? is using the history/);
    expect(readFileSync(join(home, 'daemon.json'), 'utf8')).toBe(record);
    expect(run(home, ['stop'], '0').status).toBe(0);
  });

  it('does not say that a daemon did not start while its process is still starting', () => {
    const home = temporaryHome();
    const endless = join(home, 'endless.cjs');
    writeFileSync(
      endless,
      "if (process.argv.includes('daemon')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);",
    );
    // A daemon gets the arguments of Node from the command that starts it.
    const started = spawnSync(process.execPath, [`--require=${endless}`, ...cli, 'start'], {
      encoding: 'utf8',
      timeout: 2 * HANG_MS,
      env: providers(home).environment({ SALIDIUM_HOME: home, SALIDIUM_PORT: '0' }),
    });
    const pid = Number(/process (\d+)/.exec(started.stderr)?.[1]);
    try {
      expect(started.stderr).toBe(
        `Salidium was started (process ${pid}) but has not answered yet. Look again in a minute: npx salidium status\n`,
      );
      expect(processExists(pid)).toBe(true);
      expect(started.status).toBe(1);
    } finally {
      if (pid && processExists(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  it('does not signal or replace an unrelated live PID from stale daemon.json', async () => {
    const home = temporaryHome();
    const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
      stdio: 'ignore',
    });
    if (!sleeper.pid) throw new Error('disposable child has no pid');
    writeFileSync(
      join(home, 'daemon.json'),
      JSON.stringify({
        pid: sleeper.pid,
        port: 1,
        token: 'a'.repeat(64),
        startedAt: new Date().toISOString(),
        version: VERSION,
      }),
    );

    try {
      const stopped = run(home, ['stop'], '0');
      expect(stopped.status).toBe(1);
      const left = `Process ${sleeper.pid} did not answer as Salidium, so it was left alone. See what it is with: ps -p ${sleeper.pid}.`;
      expect(stopped.stderr).toBe(
        `${left} If it is another program, Salidium is not running. If it is Salidium, end that process.\n`,
      );
      expect(processExists(sleeper.pid)).toBe(true);

      const restarted = run(home, ['restart', '--no-open'], '0');
      expect(restarted.status).toBe(1);
      expect(restarted.stderr).toBe(
        `${left} If it is another program, \`npx salidium start\` starts Salidium. If it is Salidium, end that process and run this command again.\n`,
      );
      expect(processExists(sleeper.pid)).toBe(true);
      expect(JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')).pid).toBe(sleeper.pid);
    } finally {
      if (processExists(sleeper.pid)) {
        const exited = new Promise<void>((resolve) => sleeper.once('exit', () => resolve()));
        sleeper.kill('SIGTERM');
        await exited;
      }
    }
  });

  /*
   * A daemon that is there and has not answered yet.
   *
   * The probe allows one second, and every caller used to read its `false` as an absence, so a
   * daemon busy with a first import was reported as not running while it held the port it had
   * just been told about. The PID is what tells the two apart.
   *
   */
  it('reports a live but silent daemon as silent rather than absent', async () => {
    const home = temporaryHome();
    const sleeper = silentDaemon(home);
    try {
      const doctor = run(home, ['doctor'], '0');
      expect(doctor.stdout).toContain('Salidium did not answer. ');
      expect(doctor.stdout).not.toMatch(/daemon not running/);

      const status = run(home, ['status'], '0');
      expect(status.stdout).toMatch(new RegExp(`Daemon: Not answering · pid ${sleeper.pid}`));
      // Zero still means the daemon answered, which this one did not.
      expect(status.status).toBe(1);
    } finally {
      await dispose(sleeper);
    }
  });

  it.each([
    ['start', []],
    ['stop', []],
    ['restart', ['--no-open']],
  ])('waits for a daemon that is busy with its history: %s', async (name, options) => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const recorded = () => JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')).pid;
    const pid = recorded();
    process.kill(pid, 'SIGSTOP');
    const command = spawn(process.execPath, [...cli, name, ...options], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: providers(home).environment({
        SALIDIUM_HOME: home,
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_NO_GIT: '1',
      }),
    });
    const ended = new Promise((resolve) => command.once('exit', resolve));
    let printed = '';
    let said = '';
    command.stdout?.on('data', (chunk: Buffer) => {
      printed += chunk.toString();
    });
    try {
      await new Promise<void>((resolve) => {
        command.once('exit', () => resolve());
        command.stderr?.on('data', (chunk: Buffer) => {
          said += chunk.toString();
          if (said.includes('Waiting')) resolve();
        });
      });
      expect(said).toBe('Salidium is running and busy at the moment. Waiting for its answer.\n');
      expect(printed).toBe('');
      process.kill(pid, 'SIGCONT');
      expect(await ended).toBe(0);
      if (name === 'start') expect(recorded()).toBe(pid);
      else expect(printed).toContain(`stopped daemon (pid ${pid})\n`);
      expect(processExists(pid)).toBe(name === 'start');
      if (name === 'restart') expect(processExists(recorded())).toBe(true);
    } finally {
      if (processExists(pid)) process.kill(pid, 'SIGCONT');
      await dispose(command);
      run(home, ['stop'], '0');
    }
  });

  /*
   * The half that was never cosmetic. An unanswered probe used to read as a store with nobody on
   * it, and these two would have rewritten one under a live writer.
   */
  it('keeps offline store maintenance closed against a live but silent daemon', async () => {
    const home = temporaryHome();
    const sleeper = silentDaemon(home);
    // Both guards run before the store is opened, so its existence is all they need.
    writeFileSync(join(home, 'salidium.db'), '');
    try {
      const reingest = run(home, ['reingest', '--all'], '0');
      expect(reingest.status).toBe(2);
      expect(reingest.stderr).toMatch(/^Salidium did not answer\. .*\nNothing was changed\.\n$/);

      const retention = run(home, ['retention', '30'], '0');
      expect(retention.status).toBe(2);
      expect(retention.stderr).toMatch(/^Salidium did not answer\. .*\nNothing was changed\.\n$/);

      const storage = run(home, ['storage', 'optimize'], '0');
      expect(storage.status).toBe(2);
      expect(storage.stderr).toMatch(/^Salidium did not answer\. .*\nNothing was changed\.\n$/);
    } finally {
      await dispose(sleeper);
    }
  });

  /*
   * The other half, without which the fix above is just "always say it is running". A PID that has
   * exited is an absence, and it has to keep reading as one.
   */
  it('still reports a daemon.json whose process has exited as not running', () => {
    const home = temporaryHome();
    const dead = spawnSync(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    if (!dead.pid) throw new Error('probe child has no pid');
    expect(processExists(dead.pid)).toBe(false);
    writeFileSync(
      join(home, 'daemon.json'),
      JSON.stringify({
        pid: dead.pid,
        port: 1,
        token: 'a'.repeat(64),
        startedAt: new Date().toISOString(),
        version: VERSION,
      }),
    );

    expect(run(home, ['doctor'], '0').stdout).toMatch(/daemon not running/);
    expect(run(home, ['status'], '0').stdout).toMatch(/^Daemon: Stopped$/m);
  });

  it('authenticates and replaces a running daemon whose version differs from the CLI', () => {
    const home = temporaryHome();
    const first = start(home, '0');
    expect(first.status).toBe(0);
    const path = join(home, 'daemon.json');
    const original = JSON.parse(readFileSync(path, 'utf8')) as {
      pid: number;
      port: number;
      token: string;
      startedAt: string;
      version: string;
    };
    writeFileSync(path, JSON.stringify({ ...original, version: '0.0.0' }));

    try {
      const updated = start(home, '0');
      expect(updated.status).toBe(0);
      expect(updated.stdout).toContain(`updating daemon 0.0.0 to ${VERSION}`);
      const replacement = JSON.parse(readFileSync(path, 'utf8')) as typeof original;
      expect(replacement.version).toBe(VERSION);
      expect(replacement.pid).not.toBe(original.pid);
      expect(processExists(original.pid)).toBe(false);
    } finally {
      run(home, ['stop'], '0');
    }
  });

  it('replaces a same-version daemon whose runtime contracts predate the current build', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const path = join(home, 'daemon.json');
    const original = JSON.parse(readFileSync(path, 'utf8')) as {
      pid: number;
      port: number;
      token: string;
      startedAt: string;
      version: string;
      protocolVersion?: string;
      storeSchemaVersion?: number;
    };
    const { protocolVersion: _protocol, storeSchemaVersion: _store, ...legacy } = original;
    writeFileSync(path, JSON.stringify(legacy));

    try {
      const updated = start(home, '0');
      expect(updated.status).toBe(0);
      expect(updated.stdout).toMatch(/runtime protocol unknown \/ store unknown/);
      const replacement = JSON.parse(readFileSync(path, 'utf8')) as typeof original;
      expect(replacement.protocolVersion).toBeDefined();
      expect(replacement.storeSchemaVersion).toBeDefined();
      expect(replacement.pid).not.toBe(original.pid);
      expect(processExists(original.pid)).toBe(false);
    } finally {
      run(home, ['stop'], '0');
    }
  });

  it('refuses offline store maintenance while the authenticated daemon is live', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    try {
      const reingest = run(home, ['reingest', '--all'], '0');
      expect(reingest.status).toBe(2);
      expect(reingest.stderr).toMatch(/stop Salidium.*offline maintenance/);

      const retention = run(home, ['retention', 'apply'], '0');
      expect(retention.status).toBe(2);
      expect(retention.stderr).toMatch(/stop Salidium.*offline maintenance/);
    } finally {
      run(home, ['stop'], '0');
    }
  });

  it('never replaces a newer or unversioned authenticated daemon with an older CLI', () => {
    const home = temporaryHome();
    expect(start(home, '0').status).toBe(0);
    const path = join(home, 'daemon.json');
    const original = JSON.parse(readFileSync(path, 'utf8')) as {
      pid: number;
      port: number;
      token: string;
      startedAt: string;
      version: string;
    };

    try {
      writeFileSync(path, JSON.stringify({ ...original, version: NEWER }));
      const newer = start(home, '0');
      expect(newer.status).toBe(1);
      expect(newer.stderr).toMatch(
        new RegExp(`daemon ${NEWER.replaceAll('.', '\\.')} is newer.*npx salidium@latest`),
      );
      expect(processExists(original.pid)).toBe(true);

      const { version: _version, ...legacy } = original;
      writeFileSync(path, JSON.stringify(legacy));
      const unversioned = start(home, '0');
      expect(unversioned.status).toBe(1);
      expect(unversioned.stderr).toMatch(/version unknown cannot be compared/);
      expect(processExists(original.pid)).toBe(true);
    } finally {
      writeFileSync(path, JSON.stringify(original));
      run(home, ['stop'], '0');
    }
  });
});
