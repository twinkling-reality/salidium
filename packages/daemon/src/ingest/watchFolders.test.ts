import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FolderWatch } from './watchFolders.ts';

let root: string;
let told: Set<string>;
let failures: string[];
let open: FolderWatch | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-folders-'));
  told = new Set();
  failures = [];
});
afterEach(() => {
  open?.close();
  rmSync(root, { recursive: true, force: true });
});

const start = (watchOne: typeof watch = watch) => {
  open = new FolderWatch(root, {
    onFile: (path) => void told.add(path.slice(root.length + 1)),
    onFailure: (error) => void failures.push(String((error as NodeJS.ErrnoException).code)),
    watchOne,
  });
  return open;
};
const has = (path: string) => vi.waitFor(() => expect([...told]).toContain(path), 3000);
/** Fails for the folders whose path ends so, as Linux does at its limit. */
const failsFor = (state: { ends: string }) =>
  ((path: string, ...rest: unknown[]) => {
    if (state.ends && String(path).endsWith(state.ends))
      throw Object.assign(new Error('made up'), { code: 'ENOSPC', syscall: 'watch' });
    return (watch as (...all: unknown[]) => FSWatcher)(path, ...rest);
  }) as typeof watch;

describe.skipIf(process.platform !== 'linux')('the folders below a folder', () => {
  it('tells of a new file, a new line, and a file in a new folder of a new folder', async () => {
    mkdirSync(join(root, 'a/b'), { recursive: true });
    writeFileSync(join(root, 'a/b/old'), '1');
    start();
    writeFileSync(join(root, 'new'), '1');
    await has('new');
    appendFileSync(join(root, 'a/b/old'), '2');
    await has('a/b/old');
    mkdirSync(join(root, 'c/d'), { recursive: true });
    // Written at once, before anything can watch the new folder.
    writeFileSync(join(root, 'c/d/first'), '1');
    await has('c/d/first');
    told.clear();
    appendFileSync(join(root, 'c/d/first'), '2');
    await has('c/d/first');
    expect(failures).toEqual([]);
  });

  it('follows a folder that is renamed, and one that is deleted and made again', async () => {
    mkdirSync(join(root, 'a/b'), { recursive: true });
    const folders = start();
    renameSync(join(root, 'a'), join(root, 'z'));
    await vi.waitFor(() => expect(folders.size).toBe(3));
    await sleep(50);
    writeFileSync(join(root, 'z/b/one'), '1');
    await has('z/b/one');
    rmSync(join(root, 'z'), { recursive: true });
    mkdirSync(join(root, 'z/b'), { recursive: true });
    await sleep(50);
    writeFileSync(join(root, 'z/b/two'), '1');
    await has('z/b/two');
    rmSync(join(root, 'z'), { recursive: true });
    await vi.waitFor(() => expect(folders.size).toBe(1));
  });

  it('goes on in the other folders when one cannot be watched, and tries that one again', async () => {
    const state = { ends: 'full' };
    const folders = start(failsFor(state));
    for (const name of ['full', 'free']) mkdirSync(join(root, name));
    await vi.waitFor(() => expect(failures).toEqual(['ENOSPC']), 3000);
    expect(folders.isWhole).toBe(false);
    writeFileSync(join(root, 'free/one'), '1');
    await has('free/one');
    folders.tryAgain();
    expect(folders.isWhole).toBe(false);
    state.ends = '';
    folders.tryAgain();
    expect(folders.isWhole).toBe(true);
    writeFileSync(join(root, 'full/two'), '1');
    await has('full/two');
  });

  it('keeps an error that comes later in its folder', async () => {
    mkdirSync(join(root, 'a'));
    const made: { path: string; watcher: EventEmitter }[] = [];
    const folders = start(((path: string) => {
      const watcher = Object.assign(new EventEmitter(), { close() {} });
      made.push({ path, watcher });
      return watcher;
    }) as unknown as typeof watch);
    made.find(({ path }) => path.endsWith('/a'))?.watcher.emit('error', new Error('later'));
    expect(folders.size).toBe(1);
    expect(folders.isWhole).toBe(false);
  });

  it('goes into no link, so a link to itself or to a folder above does not matter', async () => {
    const folders = start();
    symlinkSync('loop', join(root, 'loop'));
    symlinkSync('.', join(root, 'above'));
    writeFileSync(join(root, 'after'), '1');
    await has('after');
    expect(folders.size).toBe(1);
    expect(failures).toEqual([]);
  });

  it('watches a folder that is itself a link, also when it is made again', async () => {
    mkdirSync(join(root, 'real'));
    symlinkSync('real', join(root, 'link'));
    const real = root;
    root = join(real, 'link');
    try {
      start();
      writeFileSync(join(root, 'one'), '1');
      await has('one');
      rmSync(join(real, 'real'), { recursive: true });
      mkdirSync(join(real, 'real'));
      await sleep(50);
      writeFileSync(join(root, 'two'), '1');
      await has('two');
    } finally {
      root = real;
    }
  });

  it('says it when the folder itself cannot be watched', () => {
    expect(() => start(failsFor({ ends: root.slice(-6) }))).toThrow('made up');
  });
});
