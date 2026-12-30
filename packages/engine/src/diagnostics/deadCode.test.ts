import { afterAll, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { sourceGaps } from '../precise/coverage.ts';
import { extractPrecise } from '../precise/extract.ts';
import { PreciseIndex } from '../precise/index.ts';
import { analyzeUnreferencedExports } from './dead-code.ts';

/*
 * "Proved unused" makes a person or an agent delete code. It was also said of what a framework calls
 * by the name of its file, and of what a package gives to the people who install it. Nothing in the
 * repository can show that those are not used.
 */
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    jsx: 'preserve',
    allowJs: true,
    strict: false,
  },
  include: ['**/*'],
});
const PRIVATE = '{"name":"x","private":true}';
const f = (name: string): string => `export function ${name}() {\n  return 1;\n}\n`;

/** Name, files, and the exports of which nobody can say that they are unused. */
const CALLED_FROM_OUTSIDE: readonly (readonly [string, Files, readonly string[]])[] = [
  [
    'Next.js',
    {
      'package.json': PRIVATE,
      'app/page.tsx': 'export default function Page() {\n  return null;\n}\n',
      'app/(shop)/cart/layout.tsx': 'export default function Cart() {\n  return null;\n}\n',
      'app/api/orders/route.ts': f('GET'),
      'middleware.ts': f('middleware'),
      'src/instrumentation.ts': f('register'),
      'pages/old.tsx': `${f('getServerSideProps')}export default function Old() {\n  return null;\n}\n`,
    },
    ['Page', 'Cart', 'GET', 'middleware', 'register', 'getServerSideProps', 'Old'],
  ],
  [
    'Remix and SvelteKit',
    {
      'package.json': PRIVATE,
      'app/root.tsx': 'export default function App() {\n  return null;\n}\n',
      'app/routes/users.$id.tsx': `${f('loader')}${f('meta')}export default function Users() {\n  return null;\n}\n`,
      'src/routes/shop/+page.server.ts': f('load'),
      'src/hooks.server.ts': f('handle'),
    },
    ['App', 'loader', 'meta', 'Users', 'load', 'handle'],
  ],
  [
    'settings, stories and migrations',
    {
      'package.json': PRIVATE,
      'src/Button.stories.tsx': f('Primary'),
      'vite.config.ts': f('settings'),
      'drizzle/0001_users.ts': `${f('up')}${f('down')}`,
    },
    ['Primary', 'settings', 'up', 'down'],
  ],
  [
    'a package that gives out a whole file',
    {
      'package.json': '{"name":"shop","version":"1.0.0","exports":"./src/index.ts"}',
      'src/index.ts': "export * from './cart';\n",
      'src/cart.ts':
        "export * from './pay';\nexport { refund as giveBack } from './refund';\nexport { default as Card } from './card';\nexport * as rates from './rates';\n",
      'src/pay.ts': f('total'),
      'src/card.ts': f('Card').replace('export', 'export default'),
      'src/rates.ts': f('rate'),
      'src/refund.ts': f('refund'),
    },
    ['total', 'refund', 'Card', 'rate'],
  ],
  [
    'a package that gives out a folder',
    {
      'package.json':
        '{"name":"shop","version":"1.0.0","exports":{".":"./src/index.ts","./*":{"import":"./dist/features/*.js"}}}',
      'src/index.ts': 'export const version = 1;\n',
      'src/features/pay.ts': f('total'),
    },
    ['total'],
  ],
  [
    'a package without a list of what it gives out',
    {
      'package.json': '{"name":"shop","version":"1.0.0","main":"src/index.ts"}',
      'src/index.ts': 'export const version = 1;\n',
      'src/features/pay.ts': f('total'),
    },
    ['total'],
  ],
  [
    'a file that package.json names',
    {
      'package.json':
        '{"name":"x","private":true,"scripts":{"seed":"tsx scripts/seed.ts --all","start":"node dist/server.js"},"jest":{"globalSetup":"./test-env/start"}}',
      'scripts/seed.ts': f('seedAll'),
      'src/server.ts': f('serve'),
      'test-env/start.ts': f('start'),
    },
    ['seedAll', 'start', 'serve'],
  ],
];

const UNUSED: readonly (readonly [string, Files, readonly string[]])[] = [
  ['an application', { 'package.json': PRIVATE, 'src/pay.ts': f('total') }, ['total']],
  [
    'a package, in a file that it does not give out',
    {
      'package.json': '{"name":"shop","version":"1.0.0","exports":"./src/index.ts"}',
      'src/index.ts': 'export const version = 1;\n',
      'src/pay.ts': f('total'),
      'src/cart.ts': "export { refund } from './refund';\n",
      'src/refund.ts': f('credit'),
    },
    ['total', 'credit'],
  ],
  [
    'a folder with a name like that of a framework',
    { 'package.json': PRIVATE, 'src/app/total.ts': f('total'), 'src/routes.ts': f('other') },
    ['total', 'other'],
  ],
];

const roots: TestRepo[] = [];
afterAll(() => {
  for (const repo of roots) repo.remove();
});

async function proved(files: Files): Promise<Record<string, boolean>> {
  const repo = new TestRepo({ 'tsconfig.json': TSCONFIG, ...files });
  roots.push(repo);
  const snapshot = await repo.snapshot();
  const precise = PreciseIndex.fromFacts(
    extractPrecise(snapshot, { commit: snapshot.commit, libDir: null }),
    { gaps: sourceGaps(snapshot) },
  );
  const { items } = analyzeUnreferencedExports({ sourceId: REPO_ID, snapshot, precise });
  return Object.fromEntries(items.map((i) => [i.name, i.status === 'proved-unused']));
}

describe('"proved unused"', () => {
  it.each(CALLED_FROM_OUTSIDE)('is not said of: %s', async (_name, files, names) => {
    expect(await proved(files)).toMatchObject(Object.fromEntries(names.map((n) => [n, false])));
  });
  it.each(UNUSED)('is said of: %s', async (_name, files, names) => {
    expect(await proved(files)).toMatchObject(Object.fromEntries(names.map((n) => [n, true])));
  });
});

it('a type that another file names and a function with several shapes are not listed at all', async () => {
  const repo = new TestRepo({
    'package.json': PRIVATE,
    'src/types.ts':
      'export interface Order {\n  id: string;\n}\nexport type Kind = "a" | "b";\nexport interface Lost {\n  id: string;\n}\n',
    'src/cart.ts':
      "import type { Kind, Order } from './types';\nexport interface Cart {\n  order: Order;\n}\nconst kind: Kind = 'a';\nexport const cart: Cart = { order: { id: kind } };\n",
    'src/page.ts': "import { cart } from './cart';\nconsole.log(cart);\n",
    'shop/load.py':
      'from typing import overload\n\n\n@overload\ndef load(a: int) -> int: ...\n\n\n@overload\ndef load(a: str) -> str: ...\n\n\ndef load(a):\n    return a\n',
    'shop/run.py': 'from shop.load import load\n\nload(1)\n',
  });
  roots.push(repo);
  const snapshot = await repo.snapshot();
  const { items } = analyzeUnreferencedExports({ sourceId: REPO_ID, snapshot });
  expect(items.map((i) => i.name)).toEqual(['Lost']);
});

it('a function that is used in a Vue or Svelte file, or under another name, is not listed', async () => {
  const pay = 'export function total() {\n  return 1;\n}\nexport const LIMIT = 5;\n';
  const repo = new TestRepo({
    'package.json': PRIVATE,
    'src/a.ts': pay,
    'src/A.vue':
      "<script setup>\nimport { total, LIMIT as MAX } from './a';\n</script>\n<template>{{ total() }} {{ MAX }}</template>\n",
    'src/b.ts': pay,
    'src/B.svelte': "<script>\nimport { total, LIMIT } from './b';\n</script>\n{total()} {LIMIT}\n",
    'src/c.ts': pay,
    'src/use.ts': "import { total as sum, LIMIT as MAX } from './c';\nconsole.log(sum, MAX);\n",
    'shop/pay.py': 'LIMIT = 5\n\n\ndef total():\n    return 1\n',
    'shop/use.py': 'from shop.pay import total as t, LIMIT as m\n\nprint(t, m)\n',
    'src/lost.ts': 'export function lost() {\n  return 1;\n}\n',
  });
  roots.push(repo);
  const snapshot = await repo.snapshot();
  const { items } = analyzeUnreferencedExports({ sourceId: REPO_ID, snapshot });
  expect(items.map((i) => i.name)).toEqual(['lost']);
});
