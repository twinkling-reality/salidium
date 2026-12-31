import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { enableCompanionMode } from './config.ts';
import { issueCompanionCredential, revokeCompanionCredential } from './credentials.ts';
import { renderTerminalQr } from './qr.ts';

/* Every listener here is on 127.0.0.1: a test must not open this machine to a network. */

const roots: string[] = [];
const daemons: DaemonHandle[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'salidium-companion-attack-'));
  roots.push(root);
  return root;
}

async function start(root: string): Promise<{ daemon: DaemonHandle; port: number }> {
  const daemon = await startDaemon({
    home: join(root, 'home'),
    port: 0,
    userHome: join(root, 'user'),
    historyDays: 0,
    gitEnrichment: false,
    providers: ['claude-code'],
    logLevel: 'silent',
  });
  daemons.push(daemon);
  const status = daemon.companionStatus();
  if (status.state !== 'listening') throw new Error(`companion is ${status.state}`);
  return { daemon, port: status.port };
}

/** One finished command of an agent, as its hook reports it. */
async function agentRan(daemon: DaemonHandle, command: string, stdout: string): Promise<void> {
  for (const [hook, extra] of [
    ['PreToolUse', {}],
    ['PostToolUse', { tool_response: { stdout, stderr: '', interrupted: false } }],
  ] as const) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/claude-code`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hook_event_name: hook,
        session_id: 'companion-attack',
        cwd: tmpdir(),
        tool_name: 'Bash',
        tool_use_id: 'toolu_pair',
        tool_input: { command },
        ...extra,
      }),
    });
    expect(response.status).toBe(204);
  }
}

const read = (port: number, path: string, token: string) =>
  fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
const EVENTS = '/api/sessions/claude-code%3Acompanion-attack/events';

describe('what a paired device can take from the history it reads', () => {
  async function pairedByAnAgent() {
    const root = makeRoot();
    const home = join(root, 'home');
    enableCompanionMode(home, { bindHost: '127.0.0.1' });
    const tablet = issueCompanionCredential(home, 'Tablet');
    const phone = issueCompanionCredential(home, 'Phone');
    const { daemon, port } = await start(root);
    const url = `http://192.168.1.50:47824/#companion=${phone.token}`;
    const qr = renderTerminalQr(url);
    await agentRan(
      daemon,
      'salidium companion pair Phone --yes',
      `Paired "Phone".\n${qr}\n${url}\n`,
    );
    const seen = await (await read(port, EVENTS, tablet.token)).text();
    expect(seen).toContain('companion pair Phone');
    return { home, tablet, port, seen, qr };
  }

  it('does not let a revoked device return with the key of another one', async () => {
    const { home, tablet, port, seen } = await pairedByAnAgent();
    revokeCompanionCredential(home, tablet.id);
    expect((await read(port, '/api/sessions', tablet.token)).status).toBe(401);
    for (const found of seen.match(/salv_[0-9a-f]{12}_[0-9a-f]{64}/g) ?? [])
      expect((await read(port, '/api/sessions', found)).status).toBe(401);
  });

  it('does not keep the QR code of a pairing link, which holds the same key', async () => {
    const { seen, qr } = await pairedByAnAgent();
    const rows = qr.split('\n').filter((row) => row.trim().length > 20);
    const kept = rows.filter((row) => seen.includes(JSON.stringify(row).slice(1, -1)));
    expect(rows.length).toBeGreaterThan(20);
    expect(kept.length).toBeLessThan(rows.length / 2);
  });
});

describe('a certificate that is renewed', () => {
  it('is taken up without a restart', async () => {
    const root = makeRoot();
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const tls = { certPath: join(root, 'cert.pem'), keyPath: join(root, 'key.pem') };
    const issue = (name: string) => {
      const files = ['-keyout', tls.keyPath, '-out', tls.certPath];
      const kind = ['-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`];
      execFileSync('openssl', ['req', ...kind, ...files], { stdio: 'ignore' });
    };
    issue('first');
    enableCompanionMode(home, { bindHost: '127.0.0.1', tls });
    writeFileSync(join(root, 'ready'), '');
    const { daemon, port } = await start(root);
    const served = () =>
      new Promise<string | undefined>((resolve, reject) => {
        const options = { host: '127.0.0.1', port, rejectUnauthorized: false };
        const socket = connect(options, () => {
          resolve(String(socket.getPeerCertificate().subject.CN));
          socket.destroy();
        });
        socket.once('error', reject);
      });
    expect(await served()).toBe('first');
    issue('renewed');
    // What `salidium companion pair` and `enable` ask of the daemon.
    await fetch(`http://127.0.0.1:${daemon.port}/api/companion`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    expect(await served()).toBe('renewed');
  });
});
