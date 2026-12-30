import { expect, it } from 'vitest';
import { scanFile } from './scan.ts';

const imports = (text: string): string[] | undefined =>
  scanFile('a.py', text)?.imports.map((m) => `${m.local}=${m.from}:${m.line}`);

it('Python imports that stand one below the other are read one by one', () => {
  expect(
    imports('import os\nimport shop.pay\nimport shop.cart as cart, json\nlimit = 1\n'),
  ).toEqual(['os=os:1', 'shop=shop.pay:2', 'cart=shop.cart:3', 'json=json:3']);
  expect(imports('import shop.pay\nlimit = 1\n')).toEqual(['shop=shop.pay:1']);
});

it('a Python function that begins with async has its whole body', () => {
  const text = `class Shop:
    async def pay(self):
        check()
        await send()

async def show(uid):
    count()
    return find(uid)

run()
`;
  const file = scanFile('a.py', text);
  expect(file?.decls.map((d) => `${d.name} ${d.line}-${d.endLine}`)).toEqual([
    'Shop 1-5',
    'pay 2-5',
    'show 6-9',
  ]);
  const holder = (container: number | null): string =>
    container === null ? 'the file' : (file?.decls[container]?.name ?? '');
  expect(file?.calls.map((c) => `${c.name} in ${holder(c.container)}`)).toEqual([
    'check in pay',
    'send in pay',
    'count in show',
    'find in show',
    'run in the file',
  ]);
});

it('names and calls in the holes of an f-string count, and no other text of it', () => {
  const file = scanFile(
    'a.py',
    [
      'def show(order):',
      '    x = f"{total(order)!r:>{WIDTH}} of {LIMIT} {{no}} {pay.fee(1):.2f}"',
      '    y = rf"""a',
      '    {one',
      '     + TWO}"""',
      '    return "{not_this}" + b"{nor_this}"',
      '',
    ].join('\n'),
  );
  expect(file?.calls.map((c) => `${c.receiver ?? ''}.${c.name}:${c.line}`)).toEqual([
    '.total:2',
    'pay.fee:2',
  ]);
  expect(
    file?.refs
      .filter((r) => !['order', 'x', 'y'].includes(r.name))
      .map((r) => `${r.name}:${r.line}`),
  ).toEqual(['WIDTH:2', 'LIMIT:2', 'pay:2', 'one:4', 'TWO:5']);
  expect(file?.calls.every((c) => c.container === 0)).toBe(true);
});
