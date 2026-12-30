/** A deletion that leaves something ends with 1, names it, and a second try finishes. */
import { execFileSync } from 'node:child_process';
import type * as Fs from 'node:fs';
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
import { dirname, join } from 'node:path';
import { type DaemonHandle, SqliteStore, startDaemon } from '@salidium/daemon';
import { folderId } from '@salidium/engine';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home, stuck } = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-not-removed-${process.pid}/.salidium`;
  process.env.SALIDIUM_HOME = path;
  // The end of a path that the system does not let go. Root may delete what others may not.
  return { home: path, stuck: { file: '' } };
});
vi.mock('node:fs', async (original) => {
  const real = await original<typeof Fs>();
  const holds = (path: string): boolean =>
    path.endsWith(stuck.file) ||
    (real.existsSync(path) &&
      real.statSync(path).isDirectory() &&
      real
        .readdirSync(path, { recursive: true })
        .some((name) => String(name).endsWith(stuck.file)));
  return {
    ...real,
    rmSync: (path: Fs.PathLike, options?: Fs.RmOptions) => {
      if (stuck.file && holds(String(path)))
        throw Object.assign(new Error(`EPERM, Operation not permitted: '${path}'`), {
          code: 'EPERM',
        });
      real.rmSync(path, options);
    },
  };
});
const { runForgetCommand, runStorageCommand } = await import('./ingest.ts');
const { runCatalogCommand, runPackCommand } = await import('./engineCli.ts');

const db = join(home, 'salidium.db');
let base: string;
let quokka: string;
let output = '';
let errors = '';
const io = {
  out: (text: string) => {
    output += text;
  },
  err: (text: string) => {
    errors += text;
  },
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-not-removed-repos-')));
  quokka = join(base, 'clients/quokka');
  vi.stubEnv('HOME', base);
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    io.out(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    io.err(String(chunk));
    return true;
  });
  mkdirSync(join(quokka, 'src'), { recursive: true });
  writeFileSync(join(quokka, 'README.md'), '# quokka merger\n');
  writeFileSync(join(quokka, 'src/quokkaRouter.ts'), 'export const quokkaRouter = 1;\n');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', quokka, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', ...args],
      { stdio: 'ignore' },
    );
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
});
afterEach(() => {
  stuck.file = '';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
  rmSync(dirname(home), { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
});

const catalog = (...argv: string[]) => runCatalogCommand(['catalog', ...argv], { home, io });
const forget = (...args: string[]) =>
  runStorageCommand('forget', args, { assumeYes: true, json: false, quiet: false });
const copies = () => join(home, 'engine/snapshots', folderId(quokka));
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

/** Every file below the Salidium folder that holds one of these words. */
function filesWith(...words: string[]): string[] {
  return readdirSync(home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => words.some((w) => path.includes(w) || readFileSync(path).includes(w)));
}

async function read(): Promise<void> {
  await catalog('add', join(base, 'clients'), '--trust-zone=client:quokka');
  expect(
    await runPackCommand(['pack', quokka, '--loc=src/quokkaRouter.ts:1-1'], { home, io }),
  ).toBe(0);
  output = '';
  errors = '';
}

function session(): void {
  const store = new SqliteStore(db);
  store.upsertSession({
    id: 'claude-code:one',
    provider: 'claude-code',
    providerSessionId: 'one',
    cwd: quokka,
    title: 'Rotate the keys',
    status: 'ended',
    lastEventAt: '2026-08-18T00:00:00.000Z',
    latestSeq: 0,
    counts: {},
  } as never);
  store.close();
}

const STAYS = /^Not removed: .*\/manifest\.json \(the system does not allow it, EPERM\)\.\n/m;

describe('when a copy of the code cannot be removed', () => {
  it.each(['running', 'stopped'])('storage forget says so and ends with 1, %s', async (state) => {
    await (await start()).stop();
    session();
    await read();
    const daemon: DaemonHandle | undefined = state === 'running' ? await start() : undefined;
    try {
      for (const scope of [`--project=${quokka}`, '--all']) {
        stuck.file = 'manifest.json';
        expect(await forget(scope)).toBe(1);
        expect(errors).toMatch(STAYS);
        expect(errors).not.toContain('Operation not permitted');
        // Said once, and not said to be done.
        expect(errors.match(/manifest\.json/g)).toHaveLength(1);
        expect(output).not.toMatch(/copies of (its )?source code are deleted/);
        // One file that stays does not keep the others.
        expect(filesWith('quokkaRouter = 1')).toEqual([]);
        stuck.file = '';
        errors = '';
        output = '';
        expect(await forget(scope)).toBe(0);
        expect(errors).toBe('');
        expect(existsSync(copies())).toBe(false);
        await read();
      }
    } finally {
      await daemon?.stop();
    }
  });

  it('catalog remove says so, ends with 1, and names the command for the rest', async () => {
    await read();
    stuck.file = 'manifest.json';
    expect(await catalog('remove', join(base, 'clients'))).toBe(1);
    expect(errors).toMatch(STAYS);
    expect(output).toContain(`npx salidium storage forget --project=${quokka}`);
    expect(output).toMatch(/^Removed catalog root .* with one repository\.\n/);
    expect(filesWith('quokka merger')).toEqual([]);
    stuck.file = '';
    expect(await forget(`--project=${quokka}`)).toBe(0);
    expect(existsSync(copies())).toBe(false);
  });

  it('catalog remove says it in JSON too', async () => {
    await read();
    stuck.file = 'manifest.json';
    expect(await catalog('remove', join(base, 'clients'), '--json')).toBe(1);
    expect(JSON.parse(output)).toMatchObject({
      removed: true,
      leftBehind: [expect.stringContaining('manifest.json')],
    });
  });

  it('the one session that is forgotten ends with 1 when something of it stays', async () => {
    await (await start()).stop();
    session();
    const payload = join(home, 'spool/pending/_1.ready.json.unattributed');
    mkdirSync(dirname(payload), { recursive: true });
    writeFileSync(payload, '{"session_id":"one"}');
    stuck.file = 'unattributed';
    expect(await runForgetCommand('claude-code:one', true)).toBe(1);
    expect(errors).toContain(`${payload} (the system does not allow it, EPERM)`);
    expect(output).toContain('Forgot claude-code:one');
  });
});

describe('on a full disk', () => {
  const full = () => {
    throw Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR' });
  };

  it.each(['running', 'stopped'])('the copies of the code go first, %s', async (state) => {
    await (await start()).stop();
    session();
    await read();
    const daemon = state === 'running' ? await start() : undefined;
    try {
      const spy = vi.spyOn(SqliteStore.prototype, 'applyStorageDeletion').mockImplementation(full);
      expect(await forget(`--project=${quokka}`).catch((error) => error.message)).not.toBe(0);
      const said = errors;
      expect(existsSync(copies())).toBe(false);
      expect(said).toMatch(/database or disk is full/);
      // The copies of a small repository are not always enough room.
      expect(said).toMatch(/Free some space on the disk, then run the same command again\./);
      expect(said).toMatch(/copies of its source code are deleted/);
      expect(said).toMatch(/run the same command again/i);
      // The zone goes only when the deletion is done.
      expect(filesWith('quokka merger')).not.toEqual([]);
      spy.mockRestore();
      errors = '';
      output = '';
      expect(await forget(`--project=${quokka}`)).toBe(0);
      expect(output).toContain('Forgot 1 session');
      expect(errors).toBe('');
    } finally {
      await daemon?.stop();
    }
  });

  it('nothing is deleted when the number of sessions is not the one that was confirmed', async () => {
    await (await start()).stop();
    session();
    await read();
    const daemon = await start();
    try {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/storage/delete`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: { kind: 'project', project: quokka },
            expectedSessions: 7,
          }),
        },
      );
      expect(response.status).toBe(409);
      expect(existsSync(copies())).toBe(true);
    } finally {
      await daemon.stop();
    }
  });
});
