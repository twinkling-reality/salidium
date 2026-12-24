import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSetupCommand, type SetupCommandOptions } from './setup.ts';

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
async function setup(userHome: string, options: SetupCommandOptions = {}, answer?: boolean) {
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
    ['setup'],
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
    expect(out).toContain('Hooks configured: codex\n');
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

describe('salidium setup when something fails', () => {
  it('names the settings it could not change, and exits 1', async () => {
    const home = makeHome({ [HOOKS]: '{ not json' });
    const { code, out } = await setup(home, { yes: true });
    expect(code).toBe(1);
    expect(out).toContain('codex was not configured');
    expect(out).toContain('not valid JSON');
    expect(out).not.toContain('setup complete');
    expect(readFileSync(join(home, HOOKS), 'utf8')).toBe('{ not json');
  });

  it('says when Salidium did not start, and exits 1', async () => {
    const ensureDaemon = async () => {
      throw new Error('the port is taken');
    };
    const { code, out } = await setup(makeHome(), { ensureDaemon });
    expect(code).toBe(1);
    expect(out).toContain('Salidium is not running: the port is taken');
    expect(out).not.toContain('setup complete');
    const json = await setup(makeHome(), { ensureDaemon, json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).daemon.error).toBe('the port is taken');
  });
});
