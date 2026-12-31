import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/* A stand-in process of this test answers as Salidium. Nothing else is ever signalled. */

const STAND_IN = `
const server = require('http').createServer((request, response) => {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ pid: process.pid }));
}).listen(0, '127.0.0.1', () => console.log(server.address().port));
process.on('SIGTERM', () => {
  server.close();
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 8000);
});`;

describe('what uninstall says about a daemon that needs more than five seconds to end', () => {
  const home = mkdtempSync(join(tmpdir(), 'salidium-slow-stop-'));
  let standIn: ChildProcess | undefined;
  afterEach(() => {
    vi.unstubAllEnvs();
    standIn?.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  });

  it('does not call it another program, after the service removal has asked it to stop', async () => {
    const child = spawn(process.execPath, ['-e', STAND_IN], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    standIn = child;
    const port = await new Promise<number>((done) =>
      child.stdout.once('data', (data) => done(Number(data))),
    );
    writeFileSync(
      join(home, 'daemon.json'),
      JSON.stringify({
        port,
        pid: child.pid,
        token: 'x'.repeat(64),
        version: '0.9.0',
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    vi.stubEnv('SALIDIUM_HOME', home);
    vi.resetModules();
    const { stopDaemon } = await import('./shared.ts');
    const { daemonLeft } = await import('./uninstall.ts');
    // `service uninstall` asks first, and `remove` in uninstall.ts asks once more.
    expect(daemonLeft(await stopDaemon(), home)).toContain('was asked to stop');
    expect(daemonLeft(await stopDaemon(), home)).toContain('was asked to stop');
  }, 60_000);
});
