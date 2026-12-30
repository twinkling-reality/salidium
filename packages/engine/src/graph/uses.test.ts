import { afterAll, expect, it } from 'vitest';
import { TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';
import { useFinder } from './uses.ts';

const NAMES = ['one', 'two', 'three', 'four'];
const FILES = 230;
const repo = new TestRepo({
  'src/all.ts': NAMES.map((n) => `export const ${n} = '${n}';\n`).join(''),
  'py/all.py': NAMES.map((n) => `${n.toUpperCase()} = 1\n`).join(''),
  ...Object.fromEntries(
    Array.from({ length: FILES }, (_, i) => [
      `src/user${i}.ts`,
      `import { ${NAMES.join(', ')} } from './all.ts';\nexport const u${i} = [${NAMES.join(', ')}];\n`,
    ]),
  ),
  ...Object.fromEntries(
    Array.from({ length: FILES }, (_, i) => [
      `py/user${i}.py`,
      `from all import ${NAMES.map((n) => `${n.toUpperCase()} as ${n}_`).join(', ')}\nU${i} = [${NAMES.map((n) => `${n}_`).join(', ')}]\n`,
    ]),
  ),
});
afterAll(() => repo.remove());

it.each([
  ['src/all.ts', 'src/user', NAMES],
  ['py/all.py', 'py/user', NAMES.map((n) => n.toUpperCase())],
])(
  'reads a file once for all the names of %s, also in a larger repository',
  async (home, users, names) => {
    const snapshot = await repo.snapshot();
    const symbols = SymbolIndex.build(snapshot);
    const reads = new Map<string, number>();
    const counted: OpenSnapshot = Object.create(snapshot, {
      read: {
        value: (path: string) => {
          reads.set(path, (reads.get(path) ?? 0) + 1);
          return snapshot.read(path);
        },
      },
    });
    const finder = useFinder(counted, symbols);
    finder.usesOf(symbols.defs(names[0] as string)[0]!);
    const before = reads.get(`${users}7.${home.split('.').pop()}`) ?? 0;
    for (const name of names) {
      const decl = symbols.defs(name).find((d) => symbols.pathOf(d) === home);
      const paths = new Set(decl ? finder.usesOf(decl).map((u) => u.path) : []);
      expect(paths.size).toBe(FILES);
    }
    // What the first name read is there for the others.
    expect(before).toBeGreaterThan(0);
    expect(reads.get(`${users}7.${home.split('.').pop()}`)).toBe(before);
  },
);

it('knows what a file takes by a star, and only what it names', async () => {
  const stars = new TestRepo({
    'Cargo.toml': '[package]\nname = "s"\nversion = "0.1.0"\n',
    'src/lib.rs': 'pub mod num;\npub mod big;\n',
    'src/num.rs': 'pub(crate) const ZERO: i32 = 0;\npub(crate) const TWO: i32 = 2;\n',
    'src/big.rs': 'use crate::num::*;\n\npub fn big() -> i32 { ZERO + other::ZERO + other::TWO }\n',
  });
  try {
    const snapshot = await stars.snapshot();
    const finder = useFinder(snapshot, SymbolIndex.build(snapshot));
    expect(finder.taken('src/num.rs', new Set(['ZERO', 'TWO']))).toEqual(new Set(['ZERO']));
  } finally {
    stars.remove();
  }
});
