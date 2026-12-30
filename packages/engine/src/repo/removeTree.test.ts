/** A deletion goes as far as it can, and names what stays and why. */
import * as fs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NotRemovedError, notRemoved, removeTree } from './removeTree.ts';

/** Files and folders that the system does not let go, by their end, and with what. */
const stuck = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs', async (original) => {
  const real = await original<typeof fs>();
  const refuse = (path: fs.PathLike, below: boolean) => {
    for (const [end, code] of stuck) {
      const hit = String(path).endsWith(end) || (below && holds(String(path), end));
      if (hit) throw Object.assign(new Error(`${code}: made up`), { code, path });
    }
  };
  const holds = (dir: string, end: string): boolean =>
    real.existsSync(dir) &&
    real.statSync(dir).isDirectory() &&
    real
      .readdirSync(dir, { recursive: true })
      .some((name) => join(dir, String(name)).endsWith(end));
  return {
    ...real,
    rmSync: (path: fs.PathLike, options?: fs.RmOptions) => {
      refuse(path, true);
      real.rmSync(path, options);
    },
    rmdirSync: (path: fs.PathLike) => {
      refuse(path, false);
      real.rmdirSync(path);
    },
  };
});

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'salidium-remove-tree-'));
  for (const file of ['a/one.ts', 'a/deep/two.ts', 'a/deep/three.ts', 'b/four.ts']) {
    mkdirSync(dirname(join(base, file)), { recursive: true });
    writeFileSync(join(base, file), 'x');
  }
});
afterEach(() => {
  stuck.clear();
  fs.rmSync(base, { recursive: true, force: true });
});

const thrown = (work: () => void): unknown => {
  try {
    work();
  } catch (error) {
    return error;
  }
  return undefined;
};

it('removes a folder, and is content when there is none', () => {
  removeTree(base);
  expect(existsSync(base)).toBe(false);
  removeTree(base);
});

it('removes the rest when one file stays, and names that file with the reason', () => {
  stuck.set('two.ts', 'EPERM');
  const error = thrown(() => removeTree(base));
  expect(error).toBeInstanceOf(NotRemovedError);
  expect((error as Error).message).toBe(
    `${join(base, 'a/deep/two.ts')} (the system does not allow it, EPERM)`,
  );
  for (const gone of ['a/one.ts', 'a/deep/three.ts', 'b']) {
    expect(existsSync(join(base, gone))).toBe(false);
  }
  stuck.clear();
  removeTree(base);
  expect(existsSync(base)).toBe(false);
});

it('names a few files and counts the others', () => {
  for (let i = 0; i < 6; i += 1) {
    writeFileSync(join(base, `b/stuck${i}`), 'x');
    stuck.set(`stuck${i}`, 'EBUSY');
  }
  const { message } = thrown(() => removeTree(base)) as Error;
  expect(message).toMatch(/stuck0 \(another program uses it, EBUSY\), .*, and 3 more$/);
});

it('says in words why something else stays', () => {
  const error = (code: string, more = {}) => Object.assign(new Error('text'), { code, ...more });
  expect(notRemoved('the list', error('EROFS', { path: '/x/list.json' }))).toBe(
    'the list: /x/list.json (the disk can only be read, EROFS)',
  );
  expect(notRemoved('the list', error('ENOSPC'))).toBe('the list (the disk is full, ENOSPC)');
  // SQLite has one code for everything, and says it in its message.
  const full = Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR' });
  expect(notRemoved('records', full)).toBe('records (database or disk is full)');
  expect(notRemoved('records', error('EWEIRD'))).toBe('records (text)');
});
