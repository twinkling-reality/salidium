import { describe, expect, it } from 'vitest';
import { scanJs } from './scan-js.ts';

/** `name:first-last` for every declaration that is not a parameter. */
function spans(text: string): string[] {
  return scanJs(text, 'src/a.ts')
    .decls.filter((d) => d.kind !== 'param')
    .map((d) => `${d.qualified}:${d.line}-${d.endLine}`);
}

/** A function whose return type is `type`, on lines 1 to 4, with one call in its body. */
function withReturn(type: string): { spans: string[]; caller: string | null } {
  const text = `export function charge(days: number): ${type} {\n  rateFor(days);\n  return build(1);\n}\n\nexport const AFTER = 1;\n`;
  const scan = scanJs(text, 'src/a.ts');
  const call = scan.calls.find((c) => c.name === 'rateFor');
  return {
    spans: spans(text),
    caller:
      call === undefined || call.container === null
        ? null
        : (scan.decls[call.container]?.name ?? null),
  };
}

describe('a function is indexed whole, whatever its return type', () => {
  const TYPES = [
    '{ fee: number; waived: boolean }',
    '{ fee: number } | null',
    'null | { fee: number }',
    'Base & { fee: number }',
    'Readonly<{ fee: number }>',
    'Promise<{ fee: number }>',
    'Promise<Map<string, Array<Row>>>',
    'readonly { fee: number }[]',
    '{ fee: number }[]',
    'days is { fee: number } & number',
    'asserts days is { fee: number } & number',
    'T extends string ? { a: 1 } : { b: 2 }',
    '() => { fee: number }',
    '(a: { b: 1 }) => (c: number) => { fee: number }',
    'new () => { fee: number }',
    'typeof import("./row").row',
    "Row['fee']",
    'is',
    'keyof { a: 1 }',
    'z.infer<T>',
    'Promise<{ fee: number } | null>',
    'Promise<{ fee: number }> | { fee: number }',
    '[{ fee: number }, string]',
    '{ inner: { fee: number } }[] | undefined',
    '{ [key: string]: { fee: number } }',
    '{ readonly [K in keyof T]?: { fee: T[K] } }',
    'AsyncGenerator<{ fee: number }, void, unknown>',
    '`${string}-fee`',
    '\n  | { kind: "a" }\n  | { kind: "b" }',
  ];
  for (const type of TYPES) {
    it(`returns ${JSON.stringify(type)}`, () => {
      const extra = type.split('\n').length - 1;
      const got = withReturn(type);
      expect(got.spans).toEqual([`charge:1-${4 + extra}`, `AFTER:${6 + extra}-${6 + extra}`]);
      expect(got.caller).toBe('charge');
    });
  }

  it('a return type of several hundred members is still followed by the body', () => {
    const members = Array.from({ length: 400 }, (_, i) => `field${i}: number;`).join(' ');
    expect(withReturn(`{ ${members} }`).spans).toEqual(['charge:1-4', 'AFTER:6-6']);
    expect(withReturn(`Promise<{ ${members} }>`).spans).toEqual(['charge:1-4', 'AFTER:6-6']);
  });

  it('methods, object members, arrows and braces on their own line', () => {
    expect(
      spans(
        [
          'class Desk {', // 1
          '  quote(a: number): { fee: number } {', // 2
          '    return { fee: a };',
          '  }', // 4
          '  get last(): { fee: number } | null {', // 5
          '    return null;',
          '  }', // 7
          '}', // 8
          'export const desk = {', // 9
          '  open(): { ok: boolean } {', // 10
          '    return { ok: true };',
          '  },', // 12
          '};', // 13
          'export const arrow = (a: number): { fee: number } => {', // 14
          '  return { fee: a };',
          '};', // 16
          'export const maker = (a: number): (() => void) => {', // 17
          '  return () => use(a);',
          '};', // 19
          'export const bare = (a: number): () => void => {', // 20
          '  return () => use(a);',
          '};', // 22
          'function tall(a: number): { fee: number }', // 23
          '{', // 24
          '  return { fee: a };',
          '}', // 26
          '',
        ].join('\n'),
      ),
    ).toEqual([
      'Desk:1-8',
      'Desk.quote:2-4',
      'Desk.last:5-7',
      'desk:9-13',
      'desk.open:10-12',
      'arrow:14-16',
      'maker:17-19',
      'bare:20-22',
      'tall:23-26',
    ]);
  });

  it('async functions, methods, generators and arrows, with generics', () => {
    const type = 'Promise<{ total: number; ok: boolean }>';
    expect(
      spans(
        [
          `export async function price<T extends { id: string }>(a: T): ${type} {`, // 1
          '  return build(a);',
          '}', // 3
          `export const quote = async <T,>(a: T): ${type} => {`, // 4
          '  return build(a);',
          '};', // 6
          `export const short = async (a: number): ${type} => build(a);`, // 7
          'export default class Desk<T extends { id: string }> {', // 8
          `  private async load(a: T): ${type} {`, // 9
          '    return build(a);',
          '  }', // 11
          `  readonly save = async (a: T): ${type} => {`, // 12
          '    return build(a);',
          '  };', // 14
          '  async *each(): AsyncGenerator<{ id: string }> {', // 15
          '    yield build(1);',
          '  }', // 17
          '}', // 18
          `const old = function named(a: number): { total: number } {`, // 19
          '  return build(a);',
          '};', // 21
          '',
        ].join('\n'),
      ),
    ).toEqual([
      'price:1-3',
      'quote:4-6',
      'short:7-7',
      'Desk:8-18',
      'Desk.load:9-11',
      'Desk.save:12-14',
      'Desk.each:15-17',
      'old:19-21',
      'named:19-21',
    ]);
  });

  it('a signature without a body never takes the next body, with or without a semicolon', () => {
    for (const end of ['', ';']) {
      expect(
        spans(
          [
            `declare function outside(): { a: number }${end}`, // 1
            'export function next() {', // 2
            '  return 1;',
            '}', // 4
            `function many(a: string): { a: string }${end}`, // 5
            `function many(a: number): { a: number } | null${end}`, // 6
            'function many(a: unknown): { a: unknown } {', // 7
            '  return { a };',
            '}', // 9
            'abstract class Base {', // 10
            `  abstract plan(): { a: number }${end}`, // 11
            `  abstract other(): Row${end}`, // 12
            '  run(): number {', // 13
            '    return 1;',
            '  }', // 15
            '}', // 16
            '',
          ].join('\n'),
        ),
        `signatures ending in ${JSON.stringify(end)}`,
      ).toEqual(['outside:1-1', 'next:2-4', 'many:7-9', 'Base:10-16', 'Base.run:13-15']);
    }
  });
});

describe('classes, generics and typed constants keep their whole range', () => {
  it('a class with an object type argument keeps its methods', () => {
    for (const head of [
      'extends Component<{ a: 1 }>',
      'implements Port<{ d: 1 }>',
      'extends Base<{ a: 1 }> implements A<{ b: 1 }>, B',
    ]) {
      expect(
        spans(`export class Screen ${head} {\n  render(): number {\n    return 1;\n  }\n}\n`),
        head,
      ).toEqual(['Screen:1-5', 'Screen.render:2-4']);
    }
    const scan = scanJs(
      'class S extends Base<{ a: 1 }> implements A<{ b: 1 }>, B {\n}\n',
      'src/a.ts',
    );
    expect(scan.decls[0]?.base).toBe('Base');
    expect(scan.decls[0]?.impls).toEqual(['A', 'B']);
    expect(
      spans(
        'class Box<T extends { a: 1 } = { a: 1 }> {\n  get(): T {\n    return this.v;\n  }\n}\n',
      ),
    ).toEqual(['Box:1-5', 'Box.get:2-4']);
  });

  it('a function, method, arrow, interface or type with a default type parameter is indexed', () => {
    expect(
      spans('export function gen<T extends { a: 1 } = { a: 1 }>(a: T): T {\n  return a;\n}\n'),
    ).toEqual(['gen:1-3']);
    expect(spans('class Q {\n  ask<T = {}>(a: T): T {\n    return a;\n  }\n}\n')).toEqual([
      'Q:1-5',
      'Q.ask:2-4',
    ]);
    expect(spans('const pick = <T = {}>(a: T): T => {\n  return a;\n};\n')).toEqual(['pick:1-3']);
    expect(
      spans('interface Page<T = { a: 1 }> extends Base<{ b: 1 }> {\n  items: T[];\n}\n'),
    ).toEqual(['Page:1-3', 'Page.items:2-2']);
    expect(spans('type Reply<T = {}> = {\n  body: T;\n};\n')).toEqual([
      'Reply:1-3',
      'Reply.body:2-2',
    ]);
  });

  it('a constant with a comma or an object in its type is one constant with its whole value', () => {
    expect(
      spans('export const RATES: Map<string, number> = new Map([\n  ["a", 1],\n]);\n'),
    ).toEqual(['RATES:1-3']);
    expect(
      spans(
        'export const LIMITS: Record<string, { max: number }> = {\n  a: { max: 1 },\n};\n',
      ).slice(0, 1),
    ).toEqual(['LIMITS:1-3']);
    expect(spans('let a: Foo<{ x: 1 }, B>, b = 2;\n')).toEqual(['a:1-1', 'b:1-1']);
  });

  it('a constant that is a text of several lines keeps all of them', () => {
    expect(
      spans('export const SQL = `\n  select *\n  from paid\n`;\nexport const NEXT = 1;\n'),
    ).toEqual(['SQL:1-4', 'NEXT:5-5']);
    expect(
      spans('export const PAGE = `one\n  ${name}\n  ${other} two\n`;\nexport const NEXT = 1;\n'),
    ).toEqual(['PAGE:1-4', 'NEXT:5-5']);
    expect(spans('const all = {\n  text: `a\nb`,\n  last: 1,\n};\n')).toEqual([
      'all:1-5',
      'all.text:2-3',
      'all.last:4-4',
    ]);
  });

  it('a type whose arguments end a line does not take what follows', () => {
    expect(
      spans(
        "type A = Omit<\n  B,\n  'c'\n>\ninterface C {\n  1: 1;\n}\ntype D = E<F>\nfunction g() {}\n",
      ),
    ).toEqual(['A:1-4', 'C:5-7', 'D:8-8', 'g:9-9']);
  });

  it('comparisons are not read as type arguments', () => {
    const scan = scanJs(
      'function run(a: number, b: number) {\n  if (a < b && c > d) go(a);\n  for (let i = 0; i < n; i++) step(i);\n  x = a < b; y = c > (d);\n}\n',
      'src/a.ts',
    );
    expect(scan.calls.map((c) => c.name)).toEqual(['go', 'step']);
  });

  it('hostile headers cost linear time', () => {
    const cost = (n: number): number => {
      const text = `class A {\n${'m(): a<b<c<d | \n'.repeat(n)}}\n`;
      const from = process.cpuUsage();
      scanJs(text, 'src/a.ts');
      const used = process.cpuUsage(from);
      return (used.user + used.system) / 1000;
    };
    cost(500);
    const small = Math.max(5, cost(2_000));
    expect(
      cost(16_000) < small * 24,
      'eight times the text may take at most about eight times the time',
    ).toBe(true);
  });
});

describe('code without semicolons', () => {
  const NAMES = [
    ...[
      "import pay = require('./pay')",
      'export class Shop {',
      '  a: Map<string, number>',
      '  b = 1',
    ],
    ...['  private c: Set<string>', '  run() {', '    go(this.b)', '  }', '  last?: Array<string>'],
    ...['  static make() {', '    return 1', '  }', '}'],
    ...[
      'export const client = create() as Client<Db>',
      'export const total = (n: number) => n + 1',
    ],
    ...[
      "const mark = url.includes('?') ? '&' : '?'",
      'const prefix = `${dir}/`',
      'function near() {}',
    ],
    ...['const of = shown?.of', 'const page = () => <p>{mark}</p>', 'let list: Array<string>'],
    ...['const more = a >', '  b', 'export const last = pay.total'],
  ];
  const read = (lines: string[]) => {
    const scan = scanJs(`${lines.join('\n')}\n`, 'src/a.tsx');
    return {
      names: scan.decls
        .filter((d) => d.kind !== 'param')
        .map(
          (d) => `${d.qualified}:${d.line}-${d.endLine}${d.container === null ? '' : ' inside'}`,
        ),
      calls: scan.calls.map((c) => `${c.name}:${c.line}`),
      imports: scan.imports.map((m) => m.local),
    };
  };

  it('has each name on its own, whatever the line before ends with', () => {
    const got = read(NAMES);
    expect(got.names).toEqual([
      ...['Shop:2-13', 'Shop.a:3-3 inside', 'Shop.b:4-4 inside', 'Shop.c:5-5 inside'],
      ...['Shop.run:6-8 inside', 'Shop.last:9-9 inside', 'Shop.make:10-12 inside'],
      ...['client:14-14', 'total:15-15', 'mark:16-16', 'prefix:17-17', 'near:18-18', 'of:19-19'],
      ...['page:20-20', 'list:21-21', 'more:22-23', 'last:24-24'],
    ]);
    expect(got.calls).toEqual(['go:7', 'create:14', 'includes:16']);
    expect(got.imports).toEqual(['pay']);
  });
});

describe('a name in a type is no parameter', () => {
  it.each([
    'const run = (a: string): Order => a',
    'const run = (a: string): Shop | Order => a',
    'function run(a: Api<any, Order, any>) {}',
    'function run(a = { Order }, b = [Order, 1]) {}',
    'function run({ a }: { a: string, Order: number }) {}',
  ])('%s', (text) => {
    const names = scanJs(text, 'src/a.ts')
      .decls.filter((d) => d.kind === 'param')
      .map((d) => d.name);
    expect(names).toContain('a');
    expect(names).not.toContain('Order');
  });
});

it('a class with a header of a thousand words is indexed', () => {
  const type = Array.from({ length: 300 }, (_, i) => `  n${i}: string;`).join('\n');
  const decls = scanJs(
    `export class Shop extends Service<Shop, {\n${type}\n}>() {\n  run() {}\n}\nexport class Cart {}\n`,
    'src/a.ts',
  ).decls;
  expect(decls.map((d) => d.qualified)).toEqual(['Shop', 'Shop.run', 'Cart']);
});

describe('what a file exports', () => {
  /** The names marked as exported, in the order of the file. */
  const exportsOf = (text: string): string[] =>
    scanJs(text, 'src/a.ts')
      .decls.filter((d) => d.exported)
      .map((d) => d.name);

  it('async functions and abstract classes', () => {
    expect(
      exportsOf(
        'export async function load() {}\nexport default async function main() {}\nexport abstract class Base {}\nasync function own() {}\nabstract class Inner {}\n',
      ),
    ).toEqual(['load', 'main', 'Base']);
  });

  it('names in a list, and a default that is named later', () => {
    expect(
      exportsOf(
        'function button() {}\nconst sizes = 1, own = 2;\ntype Size = 1;\nclass Page {}\nexport interface Props { a: 1 }\nexport { button, sizes as widths, type Size };\nexport default Page;\n',
      ),
    ).toEqual(['button', 'sizes', 'Size', 'Page', 'Props']);
  });

  it('a list that takes its names from another file marks none here', () => {
    expect(exportsOf("function button() {}\nexport { button } from './b.ts';\n")).toEqual([]);
  });

  it.each([
    ['a name', 'function total() {}\nmodule.exports = total;\n', ['total']],
    [
      'a list of names, some under another name',
      'function total() {}\nconst fee = 1;\nfunction own() {}\nmodule.exports = { total, cost: fee, other: 3 };\n',
      ['total', 'fee'],
    ],
    [
      'one name after the other',
      'exports.total = total;\nmodule.exports.sum = sum\nfunction total() {}\nfunction sum() {}\nfunction own() {}\n',
      ['total', 'sum'],
    ],
    [
      'functions without another name',
      'exports.total = function (a) {\n  return a;\n};\nexports.fee = (a) => a;\nmodule.exports.load = async (a) => {\n  return a;\n};\n',
      ['total', 'fee', 'load'],
    ],
    ['a named function', 'module.exports = function total(a) {\n  return a;\n};\n', ['total']],
    ['a class', 'module.exports = class Total {\n  run() {}\n};\n', ['Total']],
    [
      'functions of an object',
      'module.exports = {\n  total(a) {\n    return a;\n  },\n  fee: (a) => a,\n  async load() {},\n  limit: 3,\n  deep: { own() {} },\n};\n',
      ['total', 'fee', 'load'],
    ],
    ['both forms at once', 'exports = module.exports = total;\nfunction total() {}\n', ['total']],
  ])('CommonJS: %s', (_what, text, names) => {
    expect(exportsOf(text)).toEqual(names);
  });

  it.each([
    'const a = module.exports.total;\nfunction total() {}\n',
    'function total() {}\nif (module.exports == total) run();\n',
    'function total() {}\nmy.exports.total = total;\nmy.module.exports = total;\n',
    'function total() {}\nmodule.exports = total(1);\n',
    'function wrap(exports) {\n  function total() {}\n  exports.total = total;\n}\n',
  ])('CommonJS: nothing in %j', (text) => {
    expect(exportsOf(text)).toEqual([]);
  });

  it('CommonJS: a call belongs to the function it stands in', () => {
    const scan = scanJs(
      'exports.show = (req) => {\n  load(req);\n};\nmodule.exports.list = {\n  all() {\n    find();\n  },\n};\n',
      'src/a.js',
    );
    expect(
      scan.calls.map((c) => [c.name, c.container === null ? null : scan.decls[c.container]?.name]),
    ).toEqual([
      ['load', 'show'],
      ['find', null],
    ]);
  });
});

describe('what a file takes from another with require or import()', () => {
  const importsOf = (text: string): string[] =>
    scanJs(text, 'src/a.js').imports.map((m) => `${m.local}=${m.imported}@${m.from}:${m.line}`);

  it('the whole of it, some names, and one name', () => {
    expect(
      importsOf(
        "const pay = require('./pay');\nconst { total, fee: cost } = require('./pay');\nvar one = require('./pay').total;\nasync function run() {\n  const { late } = await import('./late');\n  const all = await import('./late');\n}\n",
      ),
    ).toEqual([
      'pay=*@./pay:1',
      'total=total@./pay:2',
      'cost=fee@./pay:2',
      'one=total@./pay:3',
      'late=late@./late:5',
      'all=*@./late:6',
    ]);
  });

  it('and nothing where the name is not known or the value is made from it', () => {
    expect(
      importsOf(
        "const a = require(name);\nconst b = require('./pay')(1);\nconst c = my.require('./pay');\nconst { d } = run(require('./pay'));\nconst e = import('./late');\n",
      ),
    ).toEqual([]);
  });
});
