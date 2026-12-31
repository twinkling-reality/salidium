import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRedactor } from '@salidium/core';
import {
  type CompanionStatus,
  companionBindHost,
  enableCompanionMode,
  listCompanionCredentials,
  loadCompanionConfig,
} from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { type CompanionDaemon, runCompanionCommand } from './companion.ts';

/* The daemon is a stand-in here: no test opens a listener on a network address. */

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-pairing-key-attack-'));
  homes.push(home);
  return home;
}

function standIn(home: string): CompanionDaemon {
  const status = async (): Promise<CompanionStatus> => {
    const config = loadCompanionConfig(home);
    if (!config.enabled) return { state: 'off' };
    return {
      state: 'listening',
      host: companionBindHost(config),
      port: config.port ?? 47824,
      scheme: config.tls ? 'https' : 'http',
    };
  };
  return { status, apply: status };
}

async function byAnAgent(home: string, args: string[]) {
  let printed = '';
  const add = (text: string) => {
    printed += text;
  };
  const code = await runCompanionCommand(
    home,
    args[0],
    args.slice(1),
    ['companion', ...args],
    { json: true, yes: args.includes('--yes'), daemon: standIn(home) },
    { out: add, err: add },
  );
  return { code, printed };
}

describe('a device key without a person', () => {
  it('is not made for a script when the network is already open and nobody was asked', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '192.168.1.50' });
    const { printed } = await byAnAgent(home, ['pair', '--json']);
    expect(printed).not.toContain('salv_');
    expect(listCompanionCredentials(home)).toEqual([]);
  });
});

describe('a certificate that was named but is empty', () => {
  it.each([[['--tls-cert=', '--tls-key=']], [['--tls-cert', '', '--tls-key', '']]])(
    'is an error, not a plain connection: %j',
    async (options) => {
      const home = makeHome();
      const args = ['pair', '--host=192.168.1.50', ...options, '--yes', '--json'];
      const { code } = await byAnAgent(home, args);
      expect(code).toBe(2);
      expect(loadCompanionConfig(home).enabled).toBe(false);
    },
  );
});

describe('a device key in the record of a session', () => {
  const secret = '89abcdef01234567'.repeat(4);
  const link = `http://192.168.1.50:47824/#companion=salv_0a1b2c3d4e5f_${secret}`;

  it('is masked in a link inside another link, as for a page that draws a QR code', () => {
    const text = `open "https://qr.example.test/?data=${encodeURIComponent(link)}"`;
    expect(createRedactor().redact(text).text).not.toContain(secret);
  });

  it('is masked when a terminal broke the line', () => {
    const text = `  ${link}`.replace(/(.{80})/g, '$1\n');
    const kept = createRedactor().redact(text).text.replaceAll('\n', '');
    expect(kept).not.toContain(secret);
  });
});
