import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimHistory } from '@salidium/daemon';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type * as Service from '../macosService.ts';
import {
  MACOS_DAEMON_LABEL,
  MACOS_MENU_LABEL,
  type ServiceCommandRunner,
} from '../macosService.ts';

/*
 * What a person reads when nvm removed the Node.js of always-on mode. launchd is played here on every
 * system, also on a Mac: the answers of the real one belong to whoever runs these tests.
 */
let root = '';
let node = '';
let asked: string[][] = [];
let disabled = false;
const launchd: ServiceCommandRunner = (_, args) => {
  asked.push(args);
  const off = disabled ? `"${MACOS_DAEMON_LABEL}" => disabled` : '';
  return { status: 0, stdout: args[0] === 'print-disabled' ? off : '', stderr: '' };
};

function writeInstallation(more: object): void {
  mkdirSync(join(root, 'state', 'service'), { recursive: true });
  writeFileSync(
    join(root, 'state', 'service', 'installation.json'),
    JSON.stringify({
      version: 1,
      salidiumVersion: '1.0.0',
      installedAt: '2026-01-01T00:00:00.000Z',
      labels: [MACOS_DAEMON_LABEL, MACOS_MENU_LABEL],
      ...more,
    }),
  );
}

/** Runs one command and returns what it printed. */
async function run(command: () => Promise<number>) {
  let text = '';
  const write = (chunk: unknown) => {
    text += String(chunk);
    return true;
  };
  const spies = [process.stdout, process.stderr].map((stream) =>
    vi.spyOn(stream, 'write').mockImplementation(write),
  );
  try {
    return { code: await command(), text };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-missing-node-'));
  node = join(root, 'v24.0.1', 'bin', 'node');
  asked = [];
  disabled = false;
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('SALIDIUM_HOME', join(root, 'state'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(root, 'claude'));
  vi.stubEnv('CODEX_HOME', join(root, 'codex'));
  // No agent and a built interface: doctor then has nothing else to complain about.
  vi.stubEnv('PATH', join(root, 'bin'));
  vi.resetModules();
  vi.doMock('@salidium/daemon', async (original) => ({
    ...(await original<typeof import('@salidium/daemon')>()),
    defaultUiDist: () => root,
  }));
  vi.doMock('../macosService.ts', async (original) => {
    const real = await original<typeof Service>();
    const played = { platform: 'darwin' as const, uid: 501, run: launchd };
    const on =
      <Result>(ask: (options: Service.MacOSServiceOptions) => Result) =>
      (options: Service.MacOSServiceOptions = {}) =>
        ask({ ...options, ...played });
    return {
      ...real,
      inspectMacOSService: on(real.inspectMacOSService),
      whyServiceCannotStart: on(real.whyServiceCannotStart),
      kickstartManagedDaemon: on(real.kickstartManagedDaemon),
      activateMacOSService: on(real.activateMacOSService),
    };
  });
});
afterEach(() => {
  vi.doUnmock('../macosService.ts');
  vi.doUnmock('@salidium/daemon');
  vi.doUnmock('node:os');
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(root, { recursive: true, force: true });
});

const advice = () =>
  `Always-on mode cannot start Salidium any more, because its Node.js is gone (${node}). \`npx salidium service install\` repairs it.`;
const status = async (json = false) => {
  const { statusCommand } = await import('./status.ts');
  return run(() => statusCommand({ json, quiet: false, watch: false, intervalSeconds: 2 }));
};
const doctor = async (json = false) => {
  const { doctorCommand } = await import('./doctor.ts');
  return run(() => doctorCommand({ json, quiet: false, bundle: false, dryRun: false }));
};
const service = async (action: string, json = false) => {
  const { serviceCommand } = await import('./service.ts');
  return run(() => serviceCommand(action, { json, quiet: false }));
};

it('status, service status and doctor say why Salidium does not start and what repairs it', async () => {
  writeInstallation({ nodeExecutable: node });

  const { text } = await status();
  expect(text.split('\n')[0]).toBe(`Salidium is stopped. ${advice()}`);
  // Plain `npx salidium` starts through the same service, so it is no help here.
  expect(text).not.toContain('Start it with');
  expect(JSON.parse((await status(true)).text).service).toMatchObject({
    nodeExecutable: node,
    nodeMissing: true,
  });

  const service1 = await service('status');
  expect(service1.text).toContain(advice());
  expect(service1.code).toBe(1);

  const doctor1 = await doctor();
  expect(doctor1.text.split('\n')).toContain(advice());
  expect(doctor1.code).toBe(1);
  expect(JSON.parse((await doctor(true)).text)).toMatchObject({
    ok: false,
    serviceProblem: advice(),
  });
}, 60_000);

it('says it also while Salidium still runs, before the next login ends it', async () => {
  writeInstallation({ nodeExecutable: node });
  // A process that lives, holds the history and does not answer, which is what a busy Salidium looks like.
  const release = claimHistory(join(root, 'state'));
  writeFileSync(
    join(root, 'state', 'daemon.json'),
    JSON.stringify({
      pid: process.pid,
      port: 1,
      token: 'none',
      startedAt: '2026-01-01T00:00:00.000Z',
      version: '1.0.0',
    }),
  );
  const lines = (await status()).text.split('\n');
  release?.();
  expect(lines[0]).toMatch(/^Salidium \(process \d+\) is running but did not answer/);
  const alwaysOn = lines.findIndex((line) => line.startsWith('Always-on:'));
  expect(lines[alwaysOn + 1]).toBe(advice());
}, 60_000);

it('says nothing of it for an installation that did not write the path down', async () => {
  const { VERSION } = await import('./shared.ts');
  writeInstallation({ salidiumVersion: VERSION });
  const [first = ''] = (await status()).text.split('\n');
  expect(first).toContain('Start it with `npx salidium`');
  const told = await service('status');
  expect(told.text).toContain('Node.js: not known');
  expect(told.code).toBe(0);
  const checked = await doctor();
  expect(checked.code).toBe(0);
  expect([first, told.text, checked.text].join('\n')).not.toMatch(/gone/);
  expect(JSON.parse((await doctor(true)).text).serviceProblem).toBeNull();
}, 60_000);

it('checks version mismatch before resuming pause or activating in service enable, and reports it everywhere', async () => {
  writeInstallation({ salidiumVersion: '0.8.0' });
  const pausePath = join(root, 'state', 'hooks-paused');
  writeFileSync(
    pausePath,
    JSON.stringify({
      version: 1,
      reason: 'stop',
      pausedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
    }),
  );
  vi.resetModules();
  vi.doMock('node:os', async (original) => ({
    ...(await original<typeof import('node:os')>()),
    platform: () => 'darwin',
  }));
  const { existsSync } = await import('node:fs');
  const enabled = await service('enable');
  expect(enabled.code).toBe(1);
  expect(enabled.text).toContain('0.8.0');
  expect(existsSync(pausePath)).toBe(true);
  expect(asked.map(([action]) => action)).not.toContain('enable');
  expect(asked.map(([action]) => action)).not.toContain('bootstrap');

  expect((await status()).text).toContain('0.8.0');
  expect((await doctor()).text).toContain('0.8.0');
  expect(JSON.parse((await doctor(true)).text).serviceProblem).toContain('0.8.0');

  // Corrupt manifest must not silently exit 0 on disable/uninstall.
  writeFileSync(join(root, 'state', 'service', 'installation.json'), '{broken');
  expect((await service('disable')).code).toBe(1);
  expect((await service('uninstall')).code).toBe(1);
  expect((await doctor()).text).toContain('invalid');
  expect((await status()).text).toContain('invalid');
}, 60_000);

it('is no problem while always-on mode is off, until it is switched on', async () => {
  writeInstallation({ nodeExecutable: node });
  disabled = true;
  expect((await status()).text).toContain('Start it with `npx salidium`');
  expect((await doctor()).text).not.toMatch(/gone/);

  asked = [];
  // The command itself asks for the system, because only macOS has always-on mode.
  vi.resetModules();
  vi.doMock('node:os', async (original) => ({
    ...(await original<typeof import('node:os')>()),
    platform: () => 'darwin',
  }));
  const enabled = await service('enable');
  expect(enabled).toEqual({ code: 1, text: `${advice()}\n` });
  expect(asked.map(([action]) => action)).not.toContain('bootstrap');
}, 60_000);

it('refuses a start before a running Salidium is stopped for it', async () => {
  writeInstallation({ nodeExecutable: node });
  const { checkDaemonCanStart, ensureDaemon } = await import('./shared.ts');
  expect(checkDaemonCanStart).toThrow(advice());
  await expect(ensureDaemon()).rejects.toThrow(advice());
  expect(asked.map(([action]) => action)).not.toContain('kickstart');
}, 60_000);
