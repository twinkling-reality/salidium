import { describe, expect, it } from 'vitest';
import { scanFile } from './scan.ts';

/** `serde_json`, `serde_yaml` and `rmpv` read their own type `Value` this way. */
const deserialize = [
  "impl<'de> Deserialize<'de> for Value {",
  '    fn deserialize<D>(deserializer: D) -> Result<Value, D::Error> {',
  '        struct ValueVisitor;',
  "        impl<'de> Visitor<'de> for ValueVisitor {",
  '            type Value = Value;',
  '            fn visit_bool(self, value: bool) -> Result<Value, E> {',
  '                make(value)',
  '            }',
  '        }',
  '        deserializer.deserialize_any(ValueVisitor)',
  '    }',
  '}',
  'impl Value {',
  '    pub fn is_null(&self) -> bool { true }',
  '}',
  '',
];

/** The names of what a declaration stands in, from the inside out. A name that comes twice ends it. */
function around(text: string, name: string): string[] {
  const decls = scanFile('src/value.rs', text)?.decls ?? [];
  const names: string[] = [];
  const seen = new Set<number>();
  let at = decls.find((d) => d.name === name)?.container ?? null;
  while (at !== null) {
    const decl = decls[at];
    if (!decl) break;
    names.push(`${decl.kind} ${decl.name}`);
    if (seen.has(at)) return [...names, 'and so on without an end'];
    seen.add(at);
    at = decl.container;
  }
  return names;
}

describe('a Rust type with the name of a type inside its own impl', () => {
  it('is not taken for that inner type', () => {
    const text = deserialize.join('\n');
    expect(around(text, 'visit_bool')).toEqual([
      'impl ValueVisitor',
      'method deserialize',
      'impl Value',
    ]);
    expect(around(text, 'is_null')).toEqual(['impl Value']);
  });

  it('is found when it stands below the impl, or in a module', () => {
    expect(around([...deserialize, 'pub enum Value { Null }'].join('\n'), 'is_null')).toEqual([
      'class Value',
    ]);
    const inModule = 'mod inner {\nimpl Value { pub fn is_null(&self) {} }\npub struct Value;\n}\n';
    expect(around(inModule, 'is_null')).toEqual(['class Value', 'module inner']);
  });
});
