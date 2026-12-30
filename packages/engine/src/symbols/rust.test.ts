import { expect, it } from 'vitest';
import { scanFile } from './scan.ts';

it('a type inside a method that has the name of the type around it holds nothing', () => {
  // This is how serde visitors are written. The method went into the type inside it, and no end was found.
  const file = scanFile(
    'src/value.rs',
    `impl<'de> Deserialize<'de> for Value {
    fn deserialize<D>(d: D) -> Result<Value, D::Error> {
        struct Reader;
        impl<'de> Visitor<'de> for Reader {
            type Value = Value;
            fn visit_unit<E>(self) -> Result<Value, E> {
                Ok(Value::Null)
            }
        }
        d.deserialize_any(Reader)
    }
}
`,
  );
  const decls = file?.decls ?? [];
  expect(decls.map((d) => d.qualified)).toContain('Value.deserialize');
  for (const d of decls) {
    const seen = new Set<number>();
    for (let at: number | null = d.id; at !== null; at = decls[at]?.container ?? null) {
      expect(seen.has(at), d.qualified).toBe(false);
      seen.add(at);
    }
  }
});

it('what a type parameter asks for is a use of it', () => {
  const refs = (path: string, text: string): string[] =>
    scanFile(path, text)?.refs.map((r) => `${r.name}:${r.line}`) ?? [];
  const rust = refs(
    'src/a.rs',
    'fn go<T: Paid + Sent<Order>, const N: usize>(t: T) {}\nstruct Cart<T: Kept> { t: T }\nimpl<T: Kept> Cart<T> {}\n',
  );
  expect(rust).toEqual(expect.arrayContaining(['Paid:1', 'Sent:1', 'Order:1', 'Kept:2', 'Kept:3']));
  expect(rust).not.toContain('N:1');
  expect(
    refs(
      'a.go',
      'package a\n\ntype Hook[T Resolver] struct {\n\tt T\n}\n\nfunc Go[T Paid](t T) {}\n',
    ),
  ).toEqual(expect.arrayContaining(['Resolver:3', 'Paid:7']));
});
