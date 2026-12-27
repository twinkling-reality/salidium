import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  type CompanionStatus,
  companionBindHost,
  loadCompanionConfig,
  TriadBridge,
} from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { runSetupCommand, SETUP_HELP, type SetupCommandOptions } from './setup.ts';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function makeHome(files: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-setup-'));
  homes.push(home);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text, { mode: 0o600 });
  }
  return home;
}

/** `answer` is what the person says when asked. Without one there is no terminal to ask in. */
async function setup(
  userHome: string,
  options: SetupCommandOptions = {},
  answer?: boolean,
  args: string[] = [],
) {
  let out = '';
  const asked: string[] = [];
  const write = (text: string) => {
    out += text;
  };
  const ask = async (question: string) => {
    asked.push(question);
    return answer === true;
  };
  const code = await runSetupCommand(
    ['setup', ...args],
    {
      home: join(userHome, '.salidium'),
      userHome,
      // An agent installed on the machine that runs these tests is not found through its command.
      env: { PATH: '' },
      ensureDaemon: async () => ({ port: 48999, pid: 12345 }),
      ...options,
    },
    { out: write, err: write, ...(answer === undefined ? {} : { ask }) },
  );
  return { code, out, asked };
}

const HOOKS = '.codex/hooks.json';

describe('salidium setup and the agents on this machine', () => {
  it('connects only the agents that are there', async () => {
    const home = makeHome({ '.codex/config.toml': '' });
    const { code, out } = await setup(home, { yes: true });
    expect(code).toBe(0);
    expect(out).toContain('Connected agents: codex\n');
    expect(readFileSync(join(home, HOOKS), 'utf8')).toContain('relay.sh');
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });

  it('follows CODEX_HOME', async () => {
    const home = makeHome({ 'work/codex/config.toml': '' });
    const env = { PATH: '', CODEX_HOME: join(home, 'work/codex') };
    expect((await setup(home, { yes: true, env })).code).toBe(0);
    expect(existsSync(join(home, 'work/codex/hooks.json'))).toBe(true);
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('asks first, names the file, and changes nothing on a no', async () => {
    const home = makeHome({ '.codex/config.toml': '' });
    const no = await setup(home, {}, false);
    expect(no.asked).toEqual(['Connect Codex?']);
    expect(no.out).toContain(join(home, HOOKS));
    expect(no.code).toBe(0);
    expect(existsSync(join(home, HOOKS))).toBe(false);

    expect((await setup(home, {}, true)).code).toBe(0);
    expect(existsSync(join(home, HOOKS))).toBe(true);
    expect((await setup(home, {}, true)).asked).toEqual([]);
  });

  it('changes nothing without a terminal to ask in, and says how to agree', async () => {
    const home = makeHome({ '.codex/config.toml': '' });
    const { code, out } = await setup(home);
    expect(code).toBe(1);
    expect(out).toContain('salidium setup --yes');
    expect(existsSync(join(home, HOOKS))).toBe(false);
  });
});

describe('salidium setup and the other tools on this computer', () => {
  const tools = (userHome: string) => ({
    triadBridge: new TriadBridge({
      userHome,
      seorakHome: join(userHome, '.seorak'),
      palateHome: join(userHome, '.palate'),
      noruHome: join(userHome, '.noru'),
      noruAppPaths: [join(userHome, 'Noru.app')],
      fetchImpl: async () => {
        throw new Error('nothing answers');
      },
    }),
  });

  it('names none when none is there, also not in its help', async () => {
    const home = makeHome();
    const { code, out } = await setup(home, tools(home));
    expect(code).toBe(0);
    expect(out).toContain('Salidium is set up and runs on port 48999 (pid 12345).\n');
    expect(`${out}${SETUP_HELP}`).not.toMatch(
      /seorak|palate|noru|not detected|stack (?:setup|discovery|integrations)|sibling/i,
    );
  });

  it('names one that is there in a sentence a person can read', async () => {
    const home = makeHome({ '.seorak/config.json': '{}', '.noru/captures/capture_1/a': '' });
    const { out } = await setup(home, tools(home));
    expect(out).toContain(
      `Other tools found on this computer:\n  Seorak: installed in ${join(home, '.seorak')}, not running\n  Noru: installed in ${join(home, '.noru')}, 1 capture\n`,
    );
    expect(out).not.toContain('Palate');
  });
});

describe('salidium setup when something fails', () => {
  it('names the settings it could not change, and exits 1', async () => {
    const home = makeHome({ [HOOKS]: '{ not json' });
    const { code, out } = await setup(home, { yes: true });
    expect(code).toBe(1);
    expect(out).toContain('codex was not connected');
    expect(out).toContain('not valid JSON');
    expect(out).not.toContain('is set up');
    expect(readFileSync(join(home, HOOKS), 'utf8')).toBe('{ not json');
  });

  it('says when Salidium did not start, and exits 1', async () => {
    const ensureDaemon = async () => {
      throw new Error('the port is taken');
    };
    const { code, out } = await setup(makeHome(), { ensureDaemon });
    expect(code).toBe(1);
    expect(out).toContain('Salidium is not running: the port is taken');
    expect(out).not.toContain('is set up');
    const json = await setup(makeHome(), { ensureDaemon, json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).daemon.error).toBe('the port is taken');
  });
});

describe('salidium setup --companion', () => {
  /** No listener is opened: this answers for the daemon from what is stored. */
  const pairWith = (home: string, ...args: string[]) => {
    const status = async (): Promise<CompanionStatus> => {
      const config = loadCompanionConfig(join(home, '.salidium'));
      return config.enabled
        ? { state: 'listening', host: companionBindHost(config), port: 49000, scheme: 'http' }
        : { state: 'off' };
    };
    const companionDaemon = { status, apply: status };
    return setup(home, { yes: true, companionDaemon }, true, ['--companion', ...args]);
  };

  it.each([
    [['--tls-cert=/tmp/cert.pem'], 'Unknown option: --tls-cert'],
    [['--host=127.0.0.1'], 'Unknown option: --host'],
    [['--port', '5000'], 'Unknown option: --port'],
    [['--url'], '--url needs a value'],
    [['Kitchen'], 'Unknown word: Kitchen'],
  ])('changes nothing when it is given %s', async (args, said) => {
    const home = makeHome({ '.codex/config.toml': '' });
    const { code, out } = await pairWith(home, ...args);
    expect(code).toBe(2);
    expect(out).toContain(said);
    expect(existsSync(join(home, HOOKS))).toBe(false);
    expect(existsSync(join(home, '.salidium'))).toBe(false);
  });

  it.each([
    [['--url=https://mac.example.com', '--name=Kitchen tablet']],
    [['--url', 'https://mac.example.com', '--name', 'Kitchen tablet']],
  ])('listens on this computer only behind the https address in %j', async (args) => {
    const home = makeHome();
    const { code, out } = await pairWith(home, ...args);
    expect(code).toBe(0);
    expect(out).toContain('Paired "Kitchen tablet"');
    expect(out).toContain('https://mac.example.com/#companion=');
    expect(companionBindHost(loadCompanionConfig(join(home, '.salidium')))).toBe('127.0.0.1');
  });

  it('prints Codex /hooks approval guidance in setup --yes and skips invalid settings before prompting', async () => {
    const codexHome = makeHome({ '.codex/config.toml': '' });
    const codexRes = await setup(codexHome, { yes: true }, undefined, ['--no-daemon']);
    expect(codexRes.code).toBe(0);
    expect(codexRes.out).toContain('/hooks');

    const badHome = makeHome({ '.claude/settings.json': '{broken' });
    const badRes = await setup(badHome, {}, true, ['--no-daemon']);
    expect(badRes.code).toBe(1);
    expect(badRes.asked).toEqual([]);
    expect(badRes.out).not.toContain('Other settings stay as they are.');
    expect(badRes.out).toContain('claude-code was not connected');

    const namedHome = makeHome();
    const namedRes = await setup(namedHome, { yes: true }, undefined, [
      '--name',
      'help',
      '--no-daemon',
    ]);
    expect(namedRes.code).toBe(0);
    expect(namedRes.out).not.toContain('Usage:');
  });
});
