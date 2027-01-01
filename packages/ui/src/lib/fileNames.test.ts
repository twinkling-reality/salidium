import { describe, expect, it } from 'vitest';
import { fileNames } from './fileNames.ts';

/** What these files are called when they stand in one list. */
const called = (...paths: string[]) => paths.map(fileNames(paths));

describe('what a file is called in a line', () => {
  it('is its own name where that says which one it is', () => {
    expect(called('src/cart.ts', 'docs/payments.md', 'README.md')).toEqual([
      'cart.ts',
      'payments.md',
      'README.md',
    ]);
  });

  it('has as much of its path before it as tells it from others of the same name', () => {
    expect(called('src/api/client.ts', 'src/db/client.ts', 'src/cart.ts')).toEqual([
      'api/client.ts',
      'db/client.ts',
      'cart.ts',
    ]);
    expect(called('packages/core/src/run.ts', 'packages/engine/src/run.ts', 'src/run.ts')).toEqual([
      'core/src/run.ts',
      'engine/src/run.ts',
      'src/run.ts',
    ]);
  });

  it.each([
    ['src/payments/__mocks__/stripe.ts', '__mocks__/stripe.ts'],
    ['test/fixtures/order.json', 'fixtures/order.json'],
    ['src/checkout/index.ts', 'checkout/index.ts'],
    ['app/orders/page.tsx', 'orders/page.tsx'],
    ['lib/shop/__init__.py', 'shop/__init__.py'],
    ['packages/ui/package.json', 'ui/package.json'],
    ['package.json', 'package.json'],
  ])('has its folder before it where its name alone says too little: %s', (path, name) => {
    expect(called(path)).toEqual([name]);
  });

  it('is its own name too when it is not among those of the list', () => {
    expect(fileNames([])('src/cart.ts')).toBe('cart.ts');
  });
});
