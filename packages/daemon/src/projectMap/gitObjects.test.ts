import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { type ScratchRepository, scratchRepository } from './__fixtures__/scratchRepository.ts';
import { locateObjectStore } from './gitObjects.ts';

/** What happens in a directory right after its names were read. */
const race = vi.hoisted(() => ({ listed: (_directory: string) => {} }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    readdir: async (directory: string) => {
      const names = await real.readdir(directory);
      race.listed(directory);
      return names;
    },
  };
});

let repo: ScratchRepository;
afterEach(() => {
  race.listed = () => {};
  repo.remove();
});

it.each(['maintenance.lock', 'info/commit-graph.lock', 'pack/tmp_pack_abc'])(
  'reads a repository whose %s goes away while Git tidies up',
  async (name) => {
    repo = scratchRepository();
    const objects = join(repo.dir, '.git', 'objects');
    const path = join(objects, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    let gone = false;
    race.listed = (directory) => {
      if (directory !== dirname(path)) return;
      rmSync(path);
      gone = true;
    };
    await expect(locateObjectStore(repo.dir)).resolves.toMatchObject({ format: 'sha1' });
    expect(gone).toBe(true);
  },
);

it('refuses a link beside one that went away', async () => {
  repo = scratchRepository();
  const objects = join(repo.dir, '.git', 'objects');
  writeFileSync(join(objects, 'maintenance.lock'), '');
  symlinkSync('/nonexistent', join(objects, 'zz'));
  race.listed = () => rmSync(join(objects, 'maintenance.lock'), { force: true });
  await expect(locateObjectStore(repo.dir)).rejects.toThrow(/symbolic link/);
});
