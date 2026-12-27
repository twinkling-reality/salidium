import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';
import {
  connectBuiltInHooks,
  disconnectBuiltInHooks,
  inspectBuiltInHooks,
} from './hookConfiguration.ts';
import {
  readSettingsText,
  updateProviderSettings,
  writeSettingsText,
} from './providerSettingsFile.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    for (const folder of ['dotfiles', 'user/.claude', 'user/.codex'])
      if (existsSync(join(root, folder))) chmodSync(join(root, folder), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

const PROVIDERS = [
  ['claude-code', '.claude/settings.json'],
  ['codex', '.codex/hooks.json'],
] as const;

/** A home whose settings file is a link into a folder of dotfiles, as people keep them. */
function linkedHome(settings: string) {
  const root = mkdtempSync(join(tmpdir(), 'salidium-linked-settings-'));
  roots.push(root);
  const userHome = join(root, 'user');
  const link = join(userHome, settings);
  const target = join(root, 'dotfiles', 'agent.json');
  mkdirSync(dirname(link), { recursive: true });
  mkdirSync(dirname(target));
  writeFileSync(target, '{\n  "model": "mine"\n}\n', { mode: 0o640 });
  symlinkSync('../../dotfiles/agent.json', link);
  return { root, userHome, home: join(root, 'salidium'), link, target };
}

const env = {};

it.each(PROVIDERS)(
  'looks for %s in the home folder when its variable is empty',
  (provider, settings) => {
    const empty = { CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' };
    expect(inspectBuiltInHooks(provider, '/u', '/s', empty).settingsPath).toBe(
      join('/u', settings),
    );
  },
);

describe('provider settings kept behind a link', () => {
  it.each(PROVIDERS)('connects and disconnects %s in the real file', (provider, settings) => {
    const { userHome, home, link, target } = linkedHome(settings);
    const original = readFileSync(target, 'utf8');

    expect(connectBuiltInHooks(provider, userHome, home, env).changed).toBe(true);
    expect(readlinkSync(link)).toBe('../../dotfiles/agent.json');
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({
      model: 'mine',
      hooks: expect.any(Object),
    });
    expect(statSync(target).mode & 0o777).toBe(0o640);
    expect(inspectBuiltInHooks(provider, userHome, home, env).status).toBe('configured');

    // The copy of what was there goes beside the link, not into someone's dotfiles.
    expect(readFileSync(`${link}.salidium-backup`, 'utf8')).toBe(original);
    expect(readdirSync(dirname(target))).toEqual(['agent.json']);

    expect(disconnectBuiltInHooks(provider, userHome, env).changed).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ model: 'mine', hooks: {} });
  });

  it('writes through a link to the whole folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-linked-settings-'));
    roots.push(root);
    const userHome = join(root, 'user');
    mkdirSync(join(root, 'dotfiles'));
    mkdirSync(userHome);
    symlinkSync(join(root, 'dotfiles'), join(userHome, '.claude'));
    connectBuiltInHooks('claude-code', userHome, join(root, 'salidium'), env);
    expect(lstatSync(join(userHome, '.claude')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(root, 'dotfiles', 'settings.json'))).toBe(true);
  });

  it.each(PROVIDERS)('refuses a broken %s link and leaves it as it is', (provider, settings) => {
    const { userHome, home, link, target } = linkedHome(settings);
    rmSync(target);
    expect(() => connectBuiltInHooks(provider, userHome, home, env)).toThrow(
      `${link} is a link to ../../dotfiles/agent.json, and there is no file there`,
    );
    expect(readlinkSync(link)).toBe('../../dotfiles/agent.json');
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(dirname(link))).toEqual([settings.split('/')[1]]);
    expect(inspectBuiltInHooks(provider, userHome, home, env)).toMatchObject({
      status: 'invalid',
      issue: expect.stringContaining('there is no file there'),
    });
  });

  it('refuses a link to a folder that is not there, and a link to itself', () => {
    const { root, userHome, home, link } = linkedHome('.claude/settings.json');
    rmSync(link);
    symlinkSync('settings.json', link);
    expect(() => connectBuiltInHooks('claude-code', userHome, home, env)).toThrow(/is a link to/);
    rmSync(join(userHome, '.claude'), { recursive: true });
    symlinkSync(join(root, 'gone'), join(userHome, '.claude'));
    expect(() => connectBuiltInHooks('claude-code', userHome, home, env)).toThrow(/is a link to/);
    expect(existsSync(join(root, 'gone'))).toBe(false);
  });

  // Permission bits do not stop the superuser.
  it.runIf(process.getuid?.() !== 0).each([
    ['file', (target: string) => target, 0o440],
    ['folder', (target: string) => dirname(target), 0o500],
  ] as const)('refuses a read-only %s and changes nothing', (_, readOnly, mode) => {
    const { userHome, home, link, target } = linkedHome('.claude/settings.json');
    const original = readFileSync(target, 'utf8');
    chmodSync(readOnly(target), mode);
    expect(() => connectBuiltInHooks('claude-code', userHome, home, env)).toThrow(
      /agent\.json is read-only|dotfiles is read-only/,
    );
    expect(readFileSync(target, 'utf8')).toBe(original);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(dirname(link))).toEqual(['settings.json']);
  });

  it('tells the settings page why it refused, connecting and disconnecting', async () => {
    const { root, userHome, home, target } = linkedHome('.claude/settings.json');
    const daemon = await startDaemon({
      home,
      port: 0,
      userHome,
      historyDays: 0,
      gitEnrichment: false,
      providers: ['claude-code'],
      logLevel: 'silent',
    });
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(userHome, '.claude');
    try {
      rmSync(target);
      for (const method of ['POST', 'DELETE']) {
        const response = await fetch(
          `http://127.0.0.1:${daemon.port}/api/collection/hooks/claude-code`,
          { method, headers: { Authorization: `Bearer ${daemon.token}` } },
        );
        expect(response.status, method).toBe(400);
        expect(((await response.json()) as { error: string }).error).toContain(
          'there is no file there',
        );
      }
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      await daemon.stop();
    }
    expect(existsSync(join(root, 'dotfiles', 'agent.json'))).toBe(false);
  });
});

describe('writing provider settings', () => {
  it.each([
    ['a comment', '{\n  // mine\n  "model": "m"\n}\n'],
    ['a comma after the last entry', '{ "model": "m", }'],
  ])('says which file has %s and what to do, and leaves it', (_, text) => {
    const { userHome, home, link, target } = linkedHome('.claude/settings.json');
    writeFileSync(target, text);
    const connect = () => connectBuiltInHooks('claude-code', userHome, home, env);
    expect(connect).toThrow(`${link} is not valid JSON, so it was not changed`);
    expect(connect).toThrow(/comments or a comma after the last entry, take them out/);
    expect(readFileSync(target, 'utf8')).toBe(text);
  });

  it('refuses a file that is not UTF-8, whose letters it could not write back', () => {
    const { userHome, home, link, target } = linkedHome('.claude/settings.json');
    const latin1 = Buffer.from('{ "name": "Jos\u00e9" }', 'latin1');
    writeFileSync(target, latin1);
    expect(() => connectBuiltInHooks('claude-code', userHome, home, env)).toThrow(
      `${link} is not saved as UTF-8, so it was not changed`,
    );
    expect(readFileSync(target)).toEqual(latin1);
    writeFileSync(target, '{ "name": "Jos\u00e9 \ufffd" }');
    connectBuiltInHooks('claude-code', userHome, home, env);
    expect(readFileSync(target, 'utf8')).toContain('"Jos\u00e9 \ufffd"');
  });

  it('replaces a link where its copy goes, and leaves the file the link leads to', () => {
    const { root, link, target } = linkedHome('.claude/settings.json');
    const before = readFileSync(target, 'utf8');
    const other = join(root, 'other.txt');
    writeFileSync(other, 'not a copy');
    symlinkSync(other, `${link}.salidium-backup`);
    writeSettingsText(link, '{}\n');
    expect(readFileSync(other, 'utf8')).toBe('not a copy');
    expect(lstatSync(`${link}.salidium-backup`).isSymbolicLink()).toBe(false);
    expect(readFileSync(`${link}.salidium-backup`, 'utf8')).toBe(before);
    expect(statSync(`${link}.salidium-backup`).mode & 0o777).toBe(0o640);
    expect(readdirSync(dirname(link)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('keeps the original when the replacement fails', () => {
    const { link, target } = linkedHome('.claude/settings.json');
    const original = readFileSync(target, 'utf8');
    expect(() =>
      writeSettingsText(link, '{}', {
        replaceFile: () => {
          throw new Error('injected replace failure');
        },
      }),
    ).toThrow(/injected replace failure/);
    expect(readFileSync(target, 'utf8')).toBe(original);
    expect(readFileSync(`${link}.salidium-backup`, 'utf8')).toBe(original);
    expect(readdirSync(dirname(target))).toEqual(['agent.json']);
  });

  it('keeps what the agent saved while the new text was being made', () => {
    const { link, target } = linkedHome('.claude/settings.json');
    const previous = readSettingsText(link) ?? '';
    writeFileSync(target, '{"model": "chosen just now"}');
    expect(() => writeSettingsText(link, '{}', { previous })).toThrow(/changed by another program/);
    expect(readFileSync(target, 'utf8')).toBe('{"model": "chosen just now"}');
    expect(readdirSync(dirname(target))).toEqual(['agent.json']);
    writeSettingsText(link, '{}', { previous: '{"model": "chosen just now"}' });
    expect(readFileSync(target, 'utf8')).toBe('{}');
  });

  it('starts over from what another program saved, also when there was no file before', () => {
    const { link, target, userHome } = linkedHome('.claude/settings.json');
    for (const [path, file] of [
      [link, target],
      [join(userHome, '.claude', 'new.json'), join(userHome, '.claude', 'new.json')],
    ] as const) {
      let asked = 0;
      const changed = updateProviderSettings(path, (settings) => {
        asked += 1;
        if (asked === 1) writeFileSync(file, '{"saved": "just now"}');
        return { ...settings, ours: true };
      });
      expect(changed).toBe(true);
      expect(asked).toBe(2);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ saved: 'just now', ours: true });
    }
  });

  it('gives up without a change when another program does not stop saving', () => {
    const { link, target } = linkedHome('.claude/settings.json');
    let saves = 0;
    expect(() =>
      updateProviderSettings(link, (settings) => {
        saves += 1;
        writeFileSync(target, `{"saves": ${saves}}`);
        return { ...settings, ours: true };
      }),
    ).toThrow(/changed by another program/);
    expect(readFileSync(target, 'utf8')).toBe(`{"saves": ${saves}}`);
    expect(readdirSync(dirname(target))).toEqual(['agent.json']);
  });

  it('creates a new file only its owner can read', () => {
    const { userHome } = linkedHome('.claude/settings.json');
    const path = join(userHome, '.codex', 'hooks.json');
    updateProviderSettings(path, () => ({ hooks: {} }));
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ hooks: {} });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('preserves an existing regular-file backup when updating or disconnecting', () => {
    const { userHome, home, link, target } = linkedHome('.claude/settings.json');
    const original = readFileSync(target, 'utf8');
    connectBuiltInHooks('claude-code', userHome, home, env);
    expect(readFileSync(`${link}.salidium-backup`, 'utf8')).toBe(original);
    disconnectBuiltInHooks('claude-code', userHome, env);
    expect(readFileSync(`${link}.salidium-backup`, 'utf8')).toBe(original);
  });
});
