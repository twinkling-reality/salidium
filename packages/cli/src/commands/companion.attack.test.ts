import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CompanionStatus,
  companionBindHost,
  disableCompanionMode,
  enableCompanionMode,
  loadCompanionConfig,
} from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { type CompanionDaemon, runCompanionCommand } from './companion.ts';
import { runSetupCommand } from './setup.ts';

/* The daemon is a stand-in here: no test opens a listener on a network address. */

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-cli-companion-attack-'));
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

async function run(home: string, args: string[], answer?: boolean) {
  const seen = { out: '', err: '', questions: 0 };
  const add = (key: 'out' | 'err') => (text: string) => {
    seen[key] += text;
  };
  const [sub, ...rest] = args;
  const ask = async () => {
    seen.questions += 1;
    return answer ?? false;
  };
  const code = await runCompanionCommand(
    home,
    sub,
    rest,
    ['companion', ...args],
    { json: false, yes: args.includes('--yes'), daemon: standIn(home) },
    { out: add('out'), err: add('err'), ...(answer === undefined ? {} : { ask }) },
  );
  return { code, ...seen };
}

describe('what a person is told before the network is opened', () => {
  it.each(['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0'])(
    'says that %s means every network',
    async (host) => {
      const { out, questions } = await run(makeHome(), ['pair', `--host=${host}`], false);
      expect(questions).toBe(1);
      expect(out).toContain('every network this computer joins');
    },
  );

  it('closes the network address when a forwarder with https takes over, as the guide says', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '192.168.1.50' });
    const { code } = await run(home, ['pair', '--url=https://mac.example.ts.net'], true);
    expect(code).toBe(0);
    expect(companionBindHost(loadCompanionConfig(home))).toBe('127.0.0.1');
  });
});

describe('what stays or gets opened against the wish of a person', () => {
  it('leaves companion mode off when it was disabled while a pairing waited for its answer', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '192.168.1.50' });
    const status = async (): Promise<CompanionStatus> => ({
      state: 'failed',
      host: '192.168.1.60',
      port: 47824,
      scheme: 'http',
      reason: 'listen EADDRNOTAVAIL',
    });
    const code = await runCompanionCommand(
      home,
      'pair',
      [],
      ['companion', 'pair', '--host=192.168.1.60'],
      { json: false, yes: false, daemon: { status, apply: status } },
      {
        out: () => {},
        err: () => {},
        ask: async () => {
          disableCompanionMode(home);
          return true;
        },
      },
    );
    expect(code).toBe(1);
    expect(loadCompanionConfig(home).enabled).toBe(false);
  });

  it.each(['--tls-cert=/tmp/cert.pem', '--host=127.0.0.1', '--port=5000'])(
    'does not open anything when setup is given %s, which it does not know',
    async (option) => {
      const home = makeHome();
      await runSetupCommand(
        ['setup', '--companion', option, '--yes'],
        { home, userHome: join(home, 'user'), skipDaemon: true, companionDaemon: standIn(home) },
        { out: () => {}, err: () => {} },
      );
      expect(loadCompanionConfig(home).enabled).toBe(false);
    },
  );
});
