/** After a removal the files under the Salidium folder hold nothing of the repository, or the command says what stays. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { allowRepository, startDaemon } from '@salidium/daemon';
import { folderId } from '@salidium/engine';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-forget-copies-${process.pid}/.salidium`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runStorageCommand } = await import('./ingest.ts');
const { runCatalogCommand, runCompareCommand, runPackCommand } = await import('./engineCli.ts');
const { runUninstallCommand } = await import('./uninstall.ts');

const PASSWORD = ['hunter', '2-made-up'].join('');
let base: string;
let output = '';
const write = (text: string) => {
  output += text;
};
const io = { out: write, err: write };

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-forget-repos-')));
  vi.stubEnv('HOME', base);
  output = '';
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
  }
  for (const name of ['clients/quokka', 'own/mine']) repo(name);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
  rmSync(dirname(home), { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
});

const at = (path: string): string => join(base, path);

function repo(path: string): void {
  const name = path.split('/').pop() as string;
  const files = {
    'README.md': `# ${name}\n## ${name} merger billing plan ${PASSWORD}\n`,
    [`src/${name}Router.ts`]: `export function route${name}(path: string): string {\n  return path;\n}\n`,
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at(path), file)), { recursive: true });
    writeFileSync(join(at(path), file), text);
  }
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', at(path), '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
      { stdio: 'ignore' },
    );
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
}

/** Every file below the Salidium folder that holds one of these words. */
function filesWith(...words: string[]): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (words.some((word) => path.includes(word) || readFileSync(path).includes(word)))
        found.push(relative(home, path));
    }
  };
  if (existsSync(home)) walk(home);
  return found;
}

const catalog = (...argv: string[]) => runCatalogCommand(['catalog', ...argv], { home, io });
const pack = (path: string) =>
  runPackCommand(['pack', at(path), `--loc=src/${path.split('/').pop()}Router.ts:1-3`], {
    home,
    io,
  });
const forget = (args: string[], assumeYes = true, json = false) =>
  runStorageCommand('forget', args, { assumeYes, json, quiet: false });
/** Uses the engine only, so that there is no database of sessions. */
async function useEngine(): Promise<void> {
  await catalog('add', at('clients'), '--trust-zone=client:quokka');
  await catalog('add', at('own'));
  await pack('clients/quokka');
  await pack('own/mine');
  expect(filesWith('quokkaRouter', PASSWORD, 'quokka merger').length).toBeGreaterThan(1);
  expect(existsSync(join(home, 'salidium.db'))).toBe(false);
  output = '';
}

describe('catalog remove', () => {
  it('leaves nothing of the repository in the files, the copy of a comparison included', async () => {
    await useEngine();
    await runCompareCommand(
      ['compare', (await idOf('quokka')) ?? '', at('own/mine'), '--trust-zone=client:quokka'],
      { home, io },
    );
    output = '';
    const root = await rootOf('clients');
    expect(await catalog('remove', root)).toBe(0);
    expect(output).toMatch(/client:quokka went with the folder/);
    expect(filesWith('quokka merger', 'quokkaRouter', 'client:quokka', at('clients'))).toEqual([]);
  });
});

async function rootOf(label: string): Promise<string> {
  output = '';
  await catalog('roots', '--json');
  const { roots } = JSON.parse(output) as { roots: { rootId: string; label: string }[] };
  return roots.find((r) => r.label === label)?.rootId ?? '';
}
async function idOf(name: string): Promise<string | undefined> {
  output = '';
  await catalog('repos', '--trust-zone=client:quokka', '--json');
  const { repos } = JSON.parse(output) as { repos: { catalogId: string; displayName: string }[] };
  return repos.find((r) => r.displayName === name)?.catalogId;
}

describe('storage forget, for somebody who only used the engine', () => {
  it('--project deletes the copies, and names the folder of the catalog that still has it', async () => {
    await useEngine();
    expect(await forget([`--project=${at('clients/quokka')}`], false)).toBe(0);
    expect(output).toMatch(/copies of its code/);
    expect(filesWith('quokkaRouter')).not.toEqual([]);
    output = '';
    expect(await forget([`--project=${at('clients/quokka')}`])).toBe(0);
    expect(filesWith('quokkaRouter', 'quokka merger')).toEqual(['engine/catalog/catalog.db']);
    const [command] = /npx salidium catalog remove [0-9a-f]{16}/.exec(output) ?? [];
    expect(command).toBe(`npx salidium catalog remove ${await rootOf('clients')}`);
    await catalog('remove', (command as string).split(' ').pop() as string);
    expect(filesWith('quokka')).toEqual([]);
    expect(filesWith('mineRouter')).not.toEqual([]);
  });

  it('--project with a folder inside a repository deletes nothing of it, and names its folder', async () => {
    await useEngine();
    const before = filesWith('mineRouter');
    for (const assumeYes of [false, true]) {
      output = '';
      expect(await forget([`--project=${at('own/mine/src')}`], assumeYes)).toBe(0);
      expect(output).toContain(
        `${at('own/mine/src')} is a folder inside the repository ${at('own/mine')}, and nothing of that repository is deleted. To delete its copies: npx salidium storage forget --project=${at('own/mine')}`,
      );
      expect(output).not.toMatch(/copies of its (source )?code are deleted/);
    }
    expect(filesWith('mineRouter')).toEqual(before);
  });

  it('--project names each worktree of the repository whose copies stay', async () => {
    await useEngine();
    const worktree = (name: string) =>
      execFileSync('git', ['-C', at('clients/quokka'), 'worktree', 'add', '-q', at(name)], {
        stdio: 'ignore',
      });
    worktree('agents/quokka');
    worktree('agents/unused');
    await pack('agents/quokka');
    output = '';
    expect(await forget([`--project=${at('clients/quokka')}`])).toBe(0);
    expect(output).toContain(
      `Copies of the same code stay for its other folder ${at('agents/quokka')}. To delete them: npx salidium storage forget --project=${at('agents/quokka')}`,
    );
    expect(output).not.toContain('agents/unused');
    output = '';
    expect(await forget([`--project=${at('agents/quokka')}`])).toBe(0);
    expect(output).not.toMatch(/its other folder/);
    expect(filesWith('quokkaRouter')).toEqual([]);
  });

  it.each([false, true])('--all deletes everything that was read, json %s', async (json) => {
    await useEngine();
    expect(await forget(['--all'], true, json)).toBe(0);
    expect(output).toMatch(/2 folders of the catalog/);
    expect(output).toContain(join(home, 'engine'));
    if (json) expect(JSON.parse(output)).toMatchObject({ removedSessions: 0 });
    expect(filesWith('quokkaRouter', 'mineRouter', 'merger billing', PASSWORD)).toEqual([]);
    // The folders and their zones stay, and a rescan fills them again.
    await catalog('rescan');
    expect(await idOf('quokka')).toBeDefined();
  });

  it('names the project map that stays, because another tool was allowed to read it', async () => {
    await useEngine();
    allowRepository(home, at('own/mine'), join(at('own/mine'), '.git'));
    await forget([`--project=${at('clients/quokka')}`]);
    expect(output).not.toMatch(/map revoke/);
    await forget([`--project=${at('own/mine')}`]);
    expect(output).toContain(`npx salidium map revoke ${at('own/mine')}`);
  });

  it('says so when there is nothing at all, and creates nothing', async () => {
    expect(await forget(['--all'])).toBe(1);
    expect(output).toMatch(/no store/);
    expect(existsSync(home)).toBe(false);
  });
});

describe('catalog remove', () => {
  it('speaks of copies only when it deleted some', async () => {
    await useEngine();
    await catalog('add', at('clients/quokka'), '--trust-zone=client:quokka');
    const [inner, wider] = [await rootOf('quokka'), await rootOf('clients')];
    output = '';
    // The wider folder still holds it, so its copy stays.
    expect(await catalog('remove', inner)).toBe(0);
    expect(output).toMatch(/^Removed catalog root [0-9a-f]{16} \(quokka\)\. /);
    expect(output).not.toMatch(/copies/);
    expect(existsSync(join(home, 'engine/snapshots', folderId(at('clients/quokka'))))).toBe(true);
    output = '';
    await catalog('remove', wider);
    expect(output).toMatch(/with one repository, and the copies of its code/);
    await catalog('add', at('clients'));
    output = '';
    await catalog('remove', wider);
    expect(output).toMatch(/with one repository\.\n/);
  });

  it('takes the path too, also of a folder that is gone, and names the ids otherwise', async () => {
    await useEngine();
    const [clients, own] = [await rootOf('clients'), await rootOf('own')];
    expect(await catalog('remove', at('elsewhere'))).toBe(1);
    expect(output).toContain(`${clients} (clients), ${own} (own)`);
    expect(await catalog('remove', `${at('clients')}/`)).toBe(0);
    rmSync(at('own'), { recursive: true });
    expect(await catalog('remove', at('own'))).toBe(0);
    output = '';
    expect(await catalog('remove', at('own'))).toBe(1);
    expect(output).toMatch(/no folder/);
  });
});

describe('storage forget with recorded sessions', () => {
  it.each(['running', 'stopped'])('deletes the copies too, %s', async (state) => {
    const start = () =>
      startDaemon({
        home,
        userHome: base,
        port: 0,
        providers: [],
        gitEnrichment: false,
        historyDays: 0,
        logLevel: 'silent',
      });
    const daemon = await start();
    if (state === 'stopped') await daemon.stop();
    try {
      await catalog('add', at('clients'), '--trust-zone=client:quokka');
      await pack('clients/quokka');
      output = '';
      expect(await forget([`--project=${at('clients/quokka')}`])).toBe(0);
      expect(output).toMatch(/Forgot 0 sessions/);
      expect(output.match(/npx salidium catalog remove/g)).toHaveLength(1);
      expect(filesWith('quokkaRouter', 'quokka merger')).toEqual(['engine/catalog/catalog.db']);
      expect(await forget(['--all'])).toBe(0);
      expect(filesWith('quokkaRouter', 'quokka merger', PASSWORD)).toEqual([]);
    } finally {
      if (state === 'running') await daemon.stop();
    }
  });
});

describe('uninstall', () => {
  it('says that copies of the code stay, and how to delete them', async () => {
    await useEngine();
    const background = {
      serviceInstalled: () => false,
      daemon: async () => 'absent' as const,
      remove: async () => {},
    };
    await runUninstallCommand(
      undefined,
      { yes: true, userHome: base, salidiumHome: home, background },
      io,
    );
    expect(output).toMatch(/copies of source code/i);
    expect(output).toContain(join(home, 'engine'));
    expect(output).toMatch(/npx salidium storage forget/);
  });
});
