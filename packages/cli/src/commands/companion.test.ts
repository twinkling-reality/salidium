import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CompanionStatus,
  companionBindHost,
  companionConfigPath,
  type DaemonHandle,
  disableCompanionMode,
  enableCompanionMode,
  listCompanionCredentials,
  loadCompanionConfig,
  startDaemon,
} from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CompanionDaemon,
  type CompanionPairing,
  type CompanionRefusal,
  runCompanionCommand,
} from './companion.ts';

/*
 * What `salidium companion` stores, asks and prints. No test here opens a listener on a network
 * address: where one is needed the daemon is a stand-in, and the real daemon listens on loopback.
 */

const homes: string[] = [];
const daemons: DaemonHandle[] = [];

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-cli-companion-'));
  homes.push(home);
  return home;
}

/** Opens whatever is stored, as the daemon does, unless told to fail. */
function standIn(home: string, reason?: string): CompanionDaemon {
  const status = (): CompanionStatus => {
    const config = loadCompanionConfig(home);
    if (!config.enabled) return { state: 'off' };
    const at = {
      host: config.bindHost ?? '127.0.0.1',
      port: config.port ?? 47823,
      scheme: config.tls ? ('https' as const) : ('http' as const),
    };
    return reason ? { state: 'failed', reason, ...at } : { state: 'listening', ...at };
  };
  return { status: async () => status(), apply: async () => status() };
}

async function run(
  home: string,
  args: string[],
  options: {
    /** What the person at the terminal says. Nobody is there without this or `yes`. */
    answer?: boolean;
    yes?: boolean;
    terminal?: boolean;
    json?: boolean;
    daemon?: CompanionDaemon;
  } = {},
) {
  const seen = { out: '', err: '', questions: 0 };
  const [sub, ...rest] = args;
  const code = await runCompanionCommand(
    home,
    sub,
    rest,
    ['companion', ...args],
    {
      json: options.json ?? false,
      yes: options.yes ?? false,
      daemon: options.daemon ?? standIn(home),
    },
    {
      out: (text) => {
        seen.out += text;
      },
      err: (text) => {
        seen.err += text;
      },
      ...(!(options.terminal ?? (options.yes || options.answer !== undefined))
        ? {}
        : {
            ask: async () => {
              seen.questions += 1;
              return options.answer ?? false;
            },
          }),
    },
  );
  return { code, ...seen };
}

function expectNothingChanged(home: string): void {
  expect(existsSync(companionConfigPath(home))).toBe(false);
  expect(listCompanionCredentials(home)).toEqual([]);
}

const LAN = '--host=192.168.1.50';

describe('salidium companion pair', () => {
  it('says what it opens and that it is not encrypted, and changes nothing on a no', async () => {
    const home = makeHome();
    const { code, out, questions } = await run(home, ['pair', LAN], { answer: false });
    expect(code).toBe(1);
    expect(questions).toBe(1);
    expect(out).toContain('opens Salidium to other devices on your network');
    expect(out).toContain('192.168.1.50, port 47823');
    expect(out).toContain('Not encrypted');
    expect(out).not.toContain('#companion=');
    expectNothingChanged(home);
  });

  it('refuses when nobody is there to ask, and tells a program what it would open', async () => {
    const home = makeHome();
    const { code, out } = await run(home, ['pair', LAN], { json: true, answer: true });
    expect(code).toBe(2);
    expect(JSON.parse(out) as CompanionRefusal).toMatchObject({
      error: 'confirmation-required',
      host: '192.168.1.50',
      port: 47823,
      encrypted: false,
    });
    expect((await run(home, ['pair', LAN])).code).toBe(2);
    expectNothingChanged(home);
  });

  it('makes no key where an agent or a script would record it, even with --yes', async () => {
    const home = makeHome();
    const paired = await run(home, ['pair', LAN], { yes: true, terminal: false });
    expect(paired.code).toBe(2);
    expect(paired.err).toContain('in a terminal');
    expect(`${paired.out}${paired.err}`).not.toMatch(/salv_|█|▀|▄/);
    expectNothingChanged(home);
    // The menu bar shows the key in a window of its own, and asks there.
    const window = await run(home, ['pair', LAN], { yes: true, terminal: false, json: true });
    expect((JSON.parse(window.out) as CompanionPairing).url).toContain('#companion=salv_');
  });

  it.each([
    ['the address is open already', ['pair']],
    ['something forwards https to it', ['pair', '--url=https://mac.example.com']],
  ])('does not print a key as JSON without --yes, also when %s', async (_, args) => {
    const home = makeHome();
    if (args.length === 1) await run(home, ['enable', LAN], { yes: true });
    const before = loadCompanionConfig(home);
    for (const answer of [undefined, true]) {
      const { code, out } = await run(home, args, { json: true, answer });
      expect(code).toBe(2);
      // Another name than the question about the network, because this opens nothing.
      expect(JSON.parse(out) as CompanionRefusal).toMatchObject({
        error: 'key-confirmation-required',
        message: expect.stringMatching(/--yes.*No device was paired/),
      });
      expect(out).not.toContain('salv_');
    }
    expect(listCompanionCredentials(home)).toEqual([]);
    expect(loadCompanionConfig(home)).toEqual(before);
    expect((await run(home, args, { json: true, yes: true })).out).toContain('#companion=salv_');
  });

  it('gives a link to the address it listens on, and only that one, after a yes', async () => {
    const home = makeHome();
    const { code, out } = await run(home, ['pair', 'Kitchen', 'tablet', LAN], { answer: true });
    expect(code).toBe(0);
    expect(out).toMatch(
      /http:\/\/192\.168\.1\.50:47823\/#companion=salv_[0-9a-f]{12}_[0-9a-f]{64}/,
    );
    expect(out).toContain('This link is not encrypted');
    expect(out).toContain('salidium companion disable');
    expect(listCompanionCredentials(home).map((c) => c.name)).toEqual(['Kitchen tablet']);

    const second = await run(home, ['pair'], { json: true, yes: true });
    const pairing = JSON.parse(second.out) as CompanionPairing;
    expect(pairing.candidateUrls).toEqual([pairing.url]);
    expect(pairing.encrypted).toBe(false);
  });

  it('asks again for another address, and not for the one that is open', async () => {
    const home = makeHome();
    expect((await run(home, ['pair', LAN], { answer: true })).questions).toBe(1);
    expect((await run(home, ['pair'], { answer: false })).code).toBe(0);
    const other = await run(home, ['pair', '--host=0.0.0.0'], { answer: false });
    expect(other).toMatchObject({ code: 1, questions: 1 });
    expect(other.out).toContain('every network this computer joins');
    expect(loadCompanionConfig(home).bindHost).toBe('192.168.1.50');
  });

  it.each(['0.0.0.0', '::', '::0', '0:0:0:0:0:0:0:0'])(
    'calls %s every network this computer joins',
    async (host) => {
      const { out } = await run(makeHome(), ['pair', `--host=${host}`], { answer: false });
      expect(out).toContain('Address: every network this computer joins, port');
    },
  );

  it('does not take an IPv4 address written as IPv6, which hides what it opens', async () => {
    const { code, err } = await run(makeHome(), ['pair', '--host=::ffff:0.0.0.0'], { yes: true });
    expect(code).toBe(2);
    expect(err).toContain('--host must be an IP address of this computer');
  });

  it('closes the network address when something that forwards https takes over', async () => {
    const home = makeHome();
    await run(home, ['pair', LAN], { yes: true });
    const args = ['pair', '--url=https://mac.example.com'];
    expect((await run(home, args, { answer: false })).code).toBe(0);
    expect(companionBindHost(loadCompanionConfig(home))).toBe('127.0.0.1');
  });

  it.each(['while it asks', 'while it tries the address'])(
    'leaves the mode off when it was disabled %s and the address cannot be opened',
    async (moment) => {
      const home = makeHome();
      await run(home, ['pair', LAN], { yes: true });
      const failing = standIn(home, 'listen EADDRNOTAVAIL');
      let waiting = true;
      const disable = () => {
        if (waiting) disableCompanionMode(home);
        waiting = false;
      };
      const code = await runCompanionCommand(
        home,
        'pair',
        [],
        ['companion', 'pair', '--host=192.168.1.60'],
        {
          json: false,
          daemon: {
            status: failing.status,
            apply: async () => {
              const status = await failing.apply();
              if (moment === 'while it tries the address') disable();
              return status;
            },
          },
        },
        {
          out: () => {},
          err: () => {},
          ask: async () => {
            if (moment === 'while it asks') disable();
            return true;
          },
        },
      );
      expect(code).toBe(1);
      expect(loadCompanionConfig(home).enabled).toBe(false);
    },
  );

  it('asks again after the mode was disabled', async () => {
    const home = makeHome();
    await run(home, ['pair', LAN], { yes: true });
    await run(home, ['disable']);
    expect(await run(home, ['pair'], { answer: false })).toMatchObject({ code: 1, questions: 1 });
    expect(loadCompanionConfig(home)).toMatchObject({ enabled: false, bindHost: '192.168.1.50' });
  });

  it('never moves a stored loopback address, and says why no device could use it', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '127.0.0.1' });
    const { code, err } = await run(home, ['pair', '--allow-host=mac.example.com'], { yes: true });
    expect(code).toBe(1);
    expect(err).toContain('only this computer can reach');
    expect(loadCompanionConfig(home).bindHost).toBe('127.0.0.1');
    expect(listCompanionCredentials(home)).toEqual([]);

    await run(home, ['enable', '--allow-host=mac.example.com'], { yes: true });
    expect(loadCompanionConfig(home).bindHost).toBe('127.0.0.1');
  });

  it('listens on loopback behind something that forwards https, with nothing to ask', async () => {
    const home = makeHome();
    const { code, out } = await run(home, ['pair', '--url=https://mac.tailnet.ts.net/'], {
      answer: false,
    });
    expect(code).toBe(0);
    expect(out).toContain('https://mac.tailnet.ts.net/#companion=salv_');
    expect(out).toContain('must forward that address to 127.0.0.1, port 47823');
    expect(loadCompanionConfig(home).bindHost).toBe('127.0.0.1');
  });

  it.each([
    ['a certificate without its key', ['--tls-cert=/cert.pem'], 'both --tls-cert and --tls-key'],
    [
      'a certificate that is not one',
      ['--tls-cert=/no.pem', '--tls-key=/no.pem'],
      'cannot be used',
    ],
    // What a script gives when its variables are not set.
    [
      'an empty certificate and key',
      ['--tls-cert=', '--tls-key='],
      'both --tls-cert and --tls-key',
    ],
    ['an empty certificate', ['--tls-cert', ''], 'both --tls-cert and --tls-key'],
    ['an option it does not know', ['--tls-certificate=/cert.pem'], 'Unknown option'],
    ['a host that is a name', ['--host=mac.local'], 'must be an IP address'],
    ['a link to a port nothing listens on', ['--url=http://192.168.1.50:47822'], 'port 47823'],
    ['a link that is not one', ['--url=192.168.1.50'], 'http or https address'],
  ])('refuses %s, and opens nothing', async (_, args, message) => {
    const home = makeHome();
    const { code, err, out } = await run(home, ['pair', LAN, ...args], { yes: true });
    expect(code).toBe(2);
    expect(err).toContain(message);
    expect(out).not.toContain('#companion=');
    expect(loadCompanionConfig(home).enabled).toBe(false);
    expect(listCompanionCredentials(home)).toEqual([]);
  });

  it('puts the stored settings back when the address cannot be opened', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '127.0.0.1', port: 50_000 });
    const before = loadCompanionConfig(home);
    const daemon = standIn(home, 'listen EADDRNOTAVAIL: address not available 192.168.1.50');
    const { code, err } = await run(home, ['pair', LAN], { yes: true, daemon });
    expect(code).toBe(1);
    expect(err).toContain('does not have the address 192.168.1.50');
    expect(loadCompanionConfig(home)).toEqual(before);
    expect(listCompanionCredentials(home)).toEqual([]);
  });

  it('gives no link while Salidium is not running', async () => {
    const home = makeHome();
    const daemon = { status: async () => undefined, apply: async () => undefined };
    const { code, err } = await run(home, ['pair', LAN], { yes: true, daemon });
    expect(code).toBe(1);
    expect(err).toContain('Salidium is not running');
    expectNothingChanged(home);
  });
});

describe('salidium companion status', () => {
  it('names an address only while something listens on it', async () => {
    const home = makeHome();
    const off = await run(home, ['status']);
    expect(off.out).toContain('Companion mode: disabled. No other device can reach Salidium.');
    expect(off.out).not.toContain('http');

    enableCompanionMode(home, { bindHost: '192.168.1.50' });
    expect((await run(home, ['status'])).out).toContain('Addresses: http://192.168.1.50:47823');

    // Without an answer nobody can tell a stopped Salidium from a silent one.
    const none = { status: async () => undefined, apply: async () => undefined };
    expect((await run(home, ['status'], { daemon: none })).out).toContain(
      'Companion mode: enabled, but Salidium is not running or does not answer\n',
    );

    const daemon = standIn(home, 'listen EADDRINUSE: address already in use');
    const failed = await run(home, ['status'], { daemon });
    expect(failed.out).toContain('enabled, but not listening');
    expect(failed.out).not.toContain('http');
  });
});

describe('a pairing with the daemon running', () => {
  it('opens at once, reads with its link, and stops at revoke and at disable', async () => {
    const home = makeHome();
    const daemon = await startDaemon({
      home,
      port: 0,
      userHome: join(home, 'user'),
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
    });
    daemons.push(daemon);
    const port = await freePort();
    let out = '';
    const command = (...args: string[]) =>
      runCompanionCommand(
        home,
        args[0],
        args.slice(1),
        ['companion', ...args],
        { json: true, yes: true },
        {
          out: (text) => {
            out = text;
          },
          err: () => {},
        },
      );
    const pair = async () => {
      const link = `http://127.0.0.1:${port}`;
      expect(await command('pair', '--host=127.0.0.1', `--port=${port}`, `--url=${link}`)).toBe(0);
      return JSON.parse(out) as CompanionPairing;
    };
    const read = (pairing: CompanionPairing) =>
      fetch(`${pairing.baseUrl}/api/sessions`, {
        headers: { Authorization: `Bearer ${pairing.token}` },
      }).then((response) => response.status);

    const lost = await pair();
    const kept = await pair();
    expect(await read(lost)).toBe(200);
    expect(await command('revoke', lost.id)).toBe(0);
    expect(await read(lost)).toBe(401);
    expect(await read(kept)).toBe(200);

    expect(await command('disable')).toBe(0);
    await expect(read(kept)).rejects.toThrow();
    expect(daemon.companionStatus()).toEqual({ state: 'off' });
  });

  it('says that a port is taken, and leaves the mode off', async () => {
    const home = makeHome();
    const daemon = await startDaemon({
      home,
      port: 0,
      userHome: join(home, 'user'),
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
    });
    daemons.push(daemon);
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const { port } = taken.address() as { port: number };
    let err = '';
    try {
      const args = ['pair', '--host=127.0.0.1', `--port=${port}`, '--url=https://mac.example.com'];
      const code = await runCompanionCommand(
        home,
        'pair',
        args.slice(1),
        ['companion', ...args],
        { json: false },
        {
          out: () => {},
          err: (text) => {
            err += text;
          },
          ask: async () => true,
        },
      );
      expect(code).toBe(1);
    } finally {
      await new Promise<void>((resolve) => taken.close(() => resolve()));
    }
    expect(err).toContain('Something else already uses');
    expect(loadCompanionConfig(home).enabled).toBe(false);
    expect(daemon.companionStatus()).toEqual({ state: 'off' });
    expect(listCompanionCredentials(home)).toEqual([]);
  });

  it('rejects --dry-run before disabling or revoking', async () => {
    const home = makeHome();
    enableCompanionMode(home);
    const dis = await run(home, ['disable', '--dry-run']);
    expect(dis.code).toBe(2);
    expect(dis.err).toContain('--dry-run is not supported');
    expect(loadCompanionConfig(home).enabled).toBe(true);
    const rev = await run(home, ['revoke', 'abc', '--dry-run']);
    expect(rev.code).toBe(2);
    expect(rev.err).toContain('--dry-run is not supported');
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
