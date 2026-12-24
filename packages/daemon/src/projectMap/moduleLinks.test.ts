import { ProjectMapSchema } from '@salidium/project-map';
import { describe, expect, it } from 'vitest';
import { makeFiles } from './__fixtures__/files.ts';
import { buildProjectMap } from './build.ts';

async function mapOf(files: Record<string, string>) {
  const { blobs, read } = makeFiles(files);
  const map = ProjectMapSchema.parse(
    await buildProjectMap({
      root: '/work/links',
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      commitTime: '2026-10-02T00:00:00.000Z',
      git: 'git version 2.45.0',
      blobs,
      submodules: [],
      read,
    }),
  );
  const from = (path: string) =>
    map.edges.filter((e) => e.from === `file:${path}` && e.kind === 'imports').map((e) => e.to);
  const open = map.coverage.unresolved.items.map((u) => `${u.from.slice(5)} ${u.reference}`);
  return { map, from, open };
}

describe('Python links', () => {
  it('links a module imported by name from its package, and its tests', async () => {
    const { from, open } = await mapOf({
      'shop/__init__.py': 'VERSION = 1\n',
      'shop/prices.py': 'def total(): ...\n',
      'shop/cart.py': 'from . import prices\nfrom .prices import total\n',
      'shop/web/__init__.py': '',
      'shop/web/page.py': 'from shop import prices, VERSION\nfrom .. import cart\n',
      'tests/test_prices.py': 'from shop import (\n  prices as p,\n)\n',
    });
    expect(from('shop/cart.py')).toEqual(['file:shop/prices.py']);
    expect(from('tests/test_prices.py')).toEqual(['file:shop/prices.py']);
    expect(from('shop/web/page.py').sort()).toEqual([
      'file:shop/__init__.py',
      'file:shop/cart.py',
      'file:shop/prices.py',
    ]);
    expect(open).toEqual([]);
  });

  it('reports a missing module as open and never links it to the package', async () => {
    const { from, open } = await mapOf({
      'shop/__init__.py': '',
      'shop/cart.py': 'import shop.gone\nfrom shop.lost import x\nfrom .away import y\n',
    });
    expect(from('shop/cart.py')).toEqual([]);
    expect(open.sort()).toEqual([
      'shop/cart.py .away',
      'shop/cart.py shop.gone',
      'shop/cart.py shop.lost',
    ]);
  });

  it('links through a folder without __init__.py and reports the names it does not hold', async () => {
    const { from, open } = await mapOf({
      'jobs/daily.py': '',
      'run.py': 'from jobs import daily, weekly\n',
    });
    expect(from('run.py')).toEqual(['file:jobs/daily.py']);
    expect(open).toEqual(['run.py jobs.weekly']);
  });

  it('keeps the standard library and other packages out of the repository', async () => {
    const { from, open } = await mapOf({
      'app/__init__.py': '',
      'app/main.py': 'import json\nfrom requests import get\nfrom os import path\n',
      'tools/json/notes.py': '',
    });
    expect(from('app/main.py').sort()).toEqual(['builtin:json', 'builtin:os', 'package:requests']);
    expect(open).toEqual([]);
  });
});

describe('Go links', () => {
  it('never links a standard package or another module to a folder with the same ending', async () => {
    const { from } = await mapOf({
      'go.mod': 'module example.test/app\n',
      'extend/fs/fs.go': 'package fs\n',
      'extend/errgroup/group.go': 'package errgroup\n',
      'main.go':
        'package main\nimport (\n  "io/fs"\n  "golang.org/x/sync/errgroup"\n  own "example.test/app/extend/fs"\n)\n',
    });
    expect(from('main.go').sort()).toEqual([
      'builtin:io/fs',
      'file:extend/fs/fs.go',
      'package:golang.org/x/sync/errgroup',
    ]);
  });

  it('says that a folder without go.mod cannot be named', async () => {
    const { from, open } = await mapOf({
      'auth/token.go': 'package auth\n',
      'main.go': 'package main\nimport "example.test/app/auth"\n',
    });
    expect(from('main.go')).toEqual([]);
    expect(open).toEqual(['main.go example.test/app/auth']);
  });
});
