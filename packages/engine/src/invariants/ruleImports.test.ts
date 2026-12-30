/**
 * Rules about imports see every way people write one, in every file, and say so when they could not
 * follow one. "None" is only said when all of them were looked at.
 */
import { describe, expect, it } from 'vitest';
import {
  computeArchMap,
  computeArchMapIncremental,
  computeWholeArchMap,
} from '../analytics/analytics.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { extractBaselineInvariants, type InvariantRule, verifyInvariants } from './registry.ts';

type Files = Record<string, string>;
let stamp = 0;
function snapOf(files: Files, dropped: { path: string; reason: string }[] = []): OpenSnapshot {
  const hash = (text: string): string => {
    let h = 7;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) >>> 0;
    return h.toString(16).padStart(64, 'a');
  };
  const lines = (text: string): number => text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return {
    commit: String(++stamp).padStart(40, '0'),
    dir: '/nowhere',
    filesDir: '/nowhere/files',
    manifest: {
      files: Object.entries(files).map(([path, text]) => ({
        path,
        size: text.length,
        sha256: hash(text),
        lines: lines(text),
        redactions: [],
      })),
      dropped,
    },
    read: (path: string) =>
      Object.hasOwn(files, path)
        ? {
            text: files[path],
            lines: lines(files[path] as string),
            sha256: hash(files[path] as string),
            redactions: [],
          }
        : null,
  } as unknown as OpenSnapshot;
}

const layer = (from: string, to: string): InvariantRule => ({
  id: 'LAYER',
  kind: 'layer-boundary',
  severity: 'must',
  description: 'one way',
  fromPrefix: from,
  forbiddenTargetPrefixes: [to],
});
const NO_CYCLES: InvariantRule = {
  id: 'NO-CYCLES',
  kind: 'zero-cycles',
  severity: 'must',
  description: 'no cycles',
  archDepth: 2,
};
const check = (
  rule: InvariantRule,
  files: Files,
  dropped?: { path: string; reason: string }[],
  prefixes?: string[],
) => {
  const report = verifyInvariants({
    sourceId: 's',
    snapshot: snapOf(files, dropped),
    rules: [rule],
    ...(prefixes ? { prefixes } : {}),
  });
  return { ...(report.results[0] as (typeof report.results)[number]), report };
};
const FILLER = '// a long header\n'.repeat(80);

describe('a rule that one folder must not import another', () => {
  const ui = { 'src/ui/b.ts': 'export const b = 1;\n' };
  const cases: Record<string, [Files, from?: string, to?: string]> = {
    'an alias of tsconfig': [
      {
        ...ui,
        'tsconfig.json': '{ "compilerOptions": { "paths": { "@ui/*": ["./src/ui/*"] } } }',
        'src/core/a.ts': "import { b } from '@ui/b';\n",
      },
    ],
    'a path from baseUrl': [
      {
        ...ui,
        'tsconfig.json': '{ "compilerOptions": { "baseUrl": "." } }',
        'src/core/a.ts': "import { b } from 'src/ui/b';\n",
      },
    ],
    'import()': [{ ...ui, 'src/core/a.ts': "export const late = () => import('../ui/b');\n" }],
    'require()': [{ ...ui, 'src/core/a.js': "const { b } = require('../ui/b');\n" }],
    'import() with a note for the bundler': [
      {
        ...ui,
        'src/core/a.ts':
          'const c = 1;\nexport const late = () => import(/* webpackChunkName: "b" */ \'../ui/b\');\n',
      },
    ],
    'import() with a note on a line of its own': [
      {
        ...ui,
        'src/core/a.ts':
          "const c = 1;\nexport const late = () => import(\n  // @vite-ignore\n  '../ui/b'\n);\n",
      },
    ],
    'import() of a template without a hole': [
      { ...ui, 'src/core/a.ts': 'const c = 1;\nexport const late = () => import(`../ui/b`);\n' },
    ],
    'an import for its effect': [{ ...ui, 'src/core/a.ts': "import '../ui/b';\n" }],
    'an import below a long header': [
      { ...ui, 'src/core/a.ts': `${FILLER}import { b } from '../ui/b';\n` },
    ],
    'a package of the workspace': [
      {
        'package.json': '{ "name": "root", "workspaces": ["packages/*"] }',
        'packages/core/package.json': '{ "name": "@acme/core" }',
        'packages/core/src/a.ts': "import { b } from '@acme/ui';\n",
        'packages/ui/package.json': '{ "name": "@acme/ui", "main": "./dist/index.js" }',
        'packages/ui/src/index.ts': 'export const b = 1;\n',
      },
      'packages/core',
      'packages/ui',
    ],
    'what a build writes in a package': [
      {
        'packages/core/a.ts': "import { b } from '../ui/dist/index.js';\n",
        'packages/ui/package.json': '{ "name": "@acme/ui" }',
      },
      'packages/core',
      'packages/ui',
    ],
    'an absolute Python import': [
      {
        'shop/__init__.py': '',
        'shop/core/__init__.py': '',
        'shop/core/a.py': 'import shop.ui.b\n',
        'shop/ui/__init__.py': '',
        'shop/ui/b.py': '',
      },
      'shop/core',
      'shop/ui',
    ],
    ...Object.fromEntries(
      Object.entries({
        'behind another statement': 'import os; import shop.ui.b\n',
        'on the line of a condition': 'if True: from shop.ui.b import x\n',
        'on the line of a try': 'try: import shop.ui.b\nexcept ImportError: pass\n',
        'over a line that goes on': 'from shop.ui.b \\\n    import x\n',
        'of names over lines that go on': 'from shop import core, \\\n    ui\n',
        'in brackets with a note': 'from shop import (\n    core,  # (old)\n    ui,\n)\n',
      }).map(([name, text]) => [
        `a Python import ${name}`,
        [
          {
            'shop/__init__.py': '',
            'shop/core/__init__.py': '',
            'shop/core/a.py': text,
            'shop/ui/__init__.py': '',
            'shop/ui/b.py': '',
          },
          'shop/core',
          'shop/ui',
        ],
      ]),
    ),
    ...Object.fromEntries(
      Object.entries({
        'below a note with a bracket':
          'package core\n\nimport (\n\t"fmt" // print (debug)\n\t"example.com/m/ui"\n)\n',
        'below the text for cgo':
          'package core\n\n/*\nconst int a = 1;\n*/\nimport "C"\nimport "example.com/m/ui"\n',
        'on one line': 'package core\n\nimport ("fmt"; "example.com/m/ui")\n',
        'in back quotes': 'package core\n\nimport u `example.com/m/ui`\n',
      }).map(([name, text]) => [
        `a Go import ${name}`,
        [
          {
            'go.mod': 'module example.com/m\n',
            'core/a.go': text,
            'ui/v.go': 'package ui\n\nfunc V() int { return 1 }\n',
          },
          'core',
          'ui',
        ],
      ]),
    ),
    'a Rust import behind an attribute': [
      {
        'Cargo.toml': '[package]\nname = "m"\n',
        'src/main.rs': 'mod core;\nmod ui;\nfn main() {}\n',
        'src/core/mod.rs': '#[cfg(unix)] use crate::ui::view;\n',
        'src/ui/mod.rs': 'pub fn view() {}\n',
      },
    ],
    'a Rust import in a function on one line': [
      {
        'Cargo.toml': '[package]\nname = "m"\n',
        'src/main.rs': 'mod core;\nmod ui;\nfn main() {}\n',
        'src/core/mod.rs': 'pub fn a() { use crate::ui::view; view(); }\n',
        'src/ui/mod.rs': 'pub fn view() {}\n',
      },
    ],
    Java: [
      {
        'src/main/java/com/acme/core/A.java':
          'package com.acme.core;\n\nimport com.acme.ui.B;\n\nclass A {}\n',
        'src/main/java/com/acme/ui/B.java': 'package com.acme.ui;\n\npublic class B {}\n',
      },
      'src/main/java/com/acme/core',
      'src/main/java/com/acme/ui',
    ],
    'a Vue file': [
      {
        ...ui,
        'src/core/A.vue':
          '<template><p /></template>\n<script setup lang="ts">\nimport { b } from \'../ui/b\';\n</script>\n',
      },
    ],
    'a Vue file with a type that has a bracket in it': [
      {
        ...ui,
        'src/core/A.vue':
          '<script setup lang="ts" generic="T extends Record<string, unknown>">\nimport { b } from \'../ui/b\';\n</script>\n',
      },
    ],
    'a Svelte file': [
      { ...ui, 'src/core/A.svelte': "<script>\n  import { b } from '../ui/b';\n</script>\n" },
    ],
  };
  for (const [name, [files, from = 'src/core', to = 'src/ui']] of Object.entries(cases))
    it(`sees ${name}`, () => {
      const result = check(layer(from, to), files);
      expect(result.summary).toBe('1 forbidden layer import violation(s) detected.');
      expect(result.status).toBe('fail');
    });

  it('takes no text for an import', () => {
    const python = {
      'shop/__init__.py': '',
      'shop/core/__init__.py': '',
      'shop/ui/__init__.py': '',
      'shop/ui/b.py': '',
    };
    for (const text of [
      '# old; import shop.ui.b\n',
      'x = "a; import shop.ui.b"\n',
      'import os  # was: import shop.ui.b\n',
      'def f():\n    """\n    import shop.ui.b\n    """\n',
    ])
      expect(
        check(layer('shop/core', 'shop/ui'), { ...python, 'shop/core/a.py': text }).status,
        text,
      ).toBe('pass');
    const go = { 'go.mod': 'module example.com/m\n', 'ui/v.go': 'package ui\n' };
    for (const text of [
      'package core\n\n// import "example.com/m/ui"\n',
      'package core\n\n/*\nimport "example.com/m/ui"\n*/\n',
      'package core\n\nimport "fmt"\n\nvar a = "import"\nvar b = "example.com/m/ui"\n',
    ])
      expect(check(layer('core', 'ui'), { ...go, 'core/a.go': text }).status, text).toBe('pass');
    const late = 'const c = 1;\n// import(/* x */ "../ui/b")\nconst t = \'import("../ui/b")\';\n';
    expect(check(layer('src/core', 'src/ui'), { ...ui, 'src/core/a.ts': late }).status).toBe(
      'pass',
    );
  });

  it('passes when every import was followed, whatever tests and other folders do', () => {
    const result = check(layer('src/core', 'src/ui'), {
      ...ui,
      'src/core/a.ts':
        "import fs from 'node:fs';\nimport { c } from './c';\nimport z from 'zod';\n",
      'src/core/c.ts': "import { gone } from './written-by-a-build';\n",
      'src/core/a.test.ts': "import { b } from '../ui/b';\nimport x from '@x/unknown';\n",
      'src/ui/card.ts': "import { gone } from '@/nowhere';\n",
      'src/ui/page.php': '<?php\n',
    });
    expect(result.summary).toBe('No forbidden imports from src/core into src/ui.');
    expect(result.status).toBe('pass');
  });

  it('is not checked when an import does not say where it leads', () => {
    const result = check(layer('src/core', 'src/ui'), {
      ...ui,
      'package.json': '{ "name": "web" }',
      'src/core/a.ts': "import { Card } from '@/nowhere/card';\n",
    });
    expect(result.status).toBe('unverified');
    expect(result.summary).toBe(
      'Not all imports of src/core could be followed: src/core/a.ts:1 imports @/nowhere/card, and it is not clear which file that is.',
    );
    expect(result.report.notRead).toEqual([
      { path: null, reason: `rule LAYER was not checked: ${result.summary.slice(0, -1)}` },
    ]);
  });

  it('is not checked when an import goes through a link, which can lead anywhere', () => {
    const rule = layer('src/core', 'src/ui');
    const at = (spec: string, link: string) =>
      check(rule, { ...ui, 'src/core/a.ts': `import { b } from '${spec}';\n` }, [
        { path: link, reason: 'symlink' },
      ]);
    expect(at('./u/b', 'src/core/u')).toMatchObject({
      status: 'unverified',
      summary: expect.stringContaining('src/core/a.ts:1 imports ./u/b'),
    });
    expect(at('./u', 'src/core/u.ts').status).toBe('unverified');
    expect(at('./u', 'src/core/u').status).toBe('unverified');
    // A link that no import goes through stops nothing.
    expect(at('./other', 'src/core/u').status).toBe('pass');
    expect(at('react', 'src/core/README.md').status).toBe('pass');
  });

  it('is not checked when a file of the folder was not read, or has a language that is not followed', () => {
    const files = { ...ui, 'src/core/a.ts': 'export const a = 1;\n' };
    const large = check(layer('src/core', 'src/ui'), files, [
      { path: 'src/core/big.ts', reason: 'too-large' },
      { path: 'src/ui/big.ts', reason: 'too-large' },
      { path: 'src/core/logo.png', reason: 'binary' },
    ]);
    expect(large.status).toBe('unverified');
    expect(large.summary).toBe(
      'Not all imports of src/core could be followed: src/core/big.ts was not read: it is too large to be read.',
    );
    const ruby = { ...files, 'src/core/a.rb': '', 'src/ui/b.rb': '' };
    expect(check(layer('src/core', 'src/ui'), ruby).summary).toContain(
      'imports in Ruby files are not followed',
    );
  });

  it('is checked when what is not clear can only lead to files of another language', () => {
    const files = {
      'src/core/a.py': '',
      'src/core/static/x.js': "require('./gone/x' + y); require('@/gone');\n",
      'src/ui/b.py': '',
    };
    const dropped = [{ path: 'src/core/static/bundle.js', reason: 'too-large' }];
    expect(check(layer('src/core', 'src/ui'), files, dropped).status).toBe('pass');
    expect(check(NO_CYCLES, { ...files, 'src/ui/c.py': 'import core.a\n' }, dropped).status).toBe(
      'pass',
    );
  });

  it('sees an import that leads out of the folders that were asked for', () => {
    const files = { ...ui, 'src/core/a.ts': "import { b } from '../ui/b';\n" };
    expect(check(layer('src/core', 'src/ui'), files, [], ['src/core']).status).toBe('fail');
  });
});

describe('a rule that there are no cycles', () => {
  it('sees a cycle below a long header, over package names, and in a large repository', () => {
    const header: Files = {
      'src/a/x.ts': `${FILLER}import { y } from '../b/y';\n`,
      'src/b/y.ts': `${FILLER}import { x } from '../a/x';\n`,
    };
    const packages: Files = {
      'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
      'packages/a/package.json': '{ "name": "@acme/a" }',
      'packages/a/index.ts': "import { b } from '@acme/b';\n",
      'packages/b/package.json': '{ "name": "@acme/b" }',
      'packages/b/index.ts': "import { a } from '@acme/a';\n",
    };
    const large: Files = {
      'src/a/x.ts': "import { y } from '../b/y';\n",
      'src/b/y.ts': "import { x } from '../a/x';\n",
    };
    for (let i = 0; i < 320; i++) large[`src/gen/n${i}.ts`] = FILLER;
    // More pairs of folders than a map shows, each with more imports than the cycle.
    for (let i = 0; i < 40; i++)
      large[`src/m${i}/use.ts`] = "import '../gen/n1';\nimport '../gen/n2';\n";
    for (const [files, cycle] of [
      [header, 'src/a -> src/b -> src/a'],
      [packages, 'packages/a -> packages/b -> packages/a'],
      [large, 'src/a -> src/b -> src/a'],
    ] as const) {
      const result = check(NO_CYCLES, files);
      expect(result.status).toBe('fail');
      expect(result.violations.map((v) => v.message)).toEqual([
        `Dependency cycle detected: ${cycle}.`,
      ]);
    }
  });

  it('says that there is none only when a cycle would have been seen', () => {
    const files: Files = {
      'src/a/x.ts': "import { y } from '../b/y';\n",
      'src/b/y.ts': 'export const y = 1;\n',
      'src/b/z.ts': "import { gone } from './written-by-a-build';\n",
    };
    expect(check(NO_CYCLES, files)).toMatchObject({
      status: 'pass',
      summary: 'Verified 0 dependency cycles across 2 subsystems.',
    });
    const open = {
      ...files,
      'package.json': '{ "name": "web" }',
      'src/b/z.ts': "import { x } from '@/gone/x';\n",
    };
    expect(check(NO_CYCLES, open)).toMatchObject({
      status: 'unverified',
      summary:
        'No dependency cycle was found, but not all imports could be followed: src/b/z.ts:1 imports @/gone/x, and it is not clear which file that is.',
    });
    // Nothing imports `src/a`, so whatever this import leads to, it closes no cycle.
    const harmless = {
      ...files,
      'package.json': '{ "name": "web" }',
      'src/a/z.ts': "import { x } from '@/gone/x';\n",
    };
    expect(check(NO_CYCLES, harmless).status).toBe('pass');
  });

  it('is not checked over files that were not read and languages that are not followed', () => {
    const files: Files = {
      'src/a/x.ts': "import { y } from '../b/big';\n",
      'src/b/y.ts': 'export const y = 1;\n',
    };
    expect(check(NO_CYCLES, files, [{ path: 'src/b/big.ts', reason: 'too-large' }]).summary).toBe(
      'No dependency cycle was found, but not all imports could be followed: src/b/big.ts was not read: it is too large to be read.',
    );
    // Nothing imports it.
    expect(check(NO_CYCLES, files, [{ path: 'vendor/x.js', reason: 'too-large' }]).status).toBe(
      'pass',
    );
    const php = { ...files, 'web/a/index.php': '<?php\n' };
    expect(check(NO_CYCLES, php).status).toBe('pass');
    expect(check(NO_CYCLES, { ...php, 'web/b/page.php': '<?php\n' }).status).toBe('unverified');
  });

  it('is not checked when its folder is not there', () => {
    const files: Files = { 'src/a/x.ts': 'export const x = 1;\n' };
    expect(check({ ...NO_CYCLES, scopePrefix: 'lib' }, files)).toMatchObject({
      status: 'unverified',
      summary:
        'No file matches lib, so this rule checks nothing. Correct its scopePrefix, or take the rule out.',
    });
  });

  it('is not written as a rule that must hold for a repository where it cannot be checked', () => {
    const php = snapOf({ 'web/a/index.php': '<?php\n', 'web/b/page.php': '<?php\n' });
    expect(extractBaselineInvariants({ snapshot: php }).map((r) => r.id)).not.toContain(
      'INV-ZERO-CYCLES',
    );
  });
});

describe('a rule about how much one folder is imported', () => {
  const most = (maxSubsystemFanIn: number): InvariantRule => ({
    id: 'FAN',
    kind: 'coupling-threshold',
    severity: 'must',
    description: 'few',
    archDepth: 2,
    maxSubsystemFanIn,
  });
  const files: Files = {
    'package.json': '{ "name": "web" }',
    'src/a/x.ts': "import { y } from '../b/y';\nimport { q } from '@/gone/q';\n",
    'src/b/y.ts': 'export const y = 1;\n',
  };
  it('counts what could not be followed before it says that all is within', () => {
    expect(check(most(0), files).status).toBe('fail');
    expect(check(most(1), files).status).toBe('unverified');
    expect(check(most(2), files).status).toBe('pass');
  });
});

describe('the map of the imports between folders', () => {
  it('counts every import of a large repository, small files and tests too', () => {
    const files: Files = { 'src/core/index.ts': 'export const core = 1;\n' };
    for (let i = 0; i < 320; i++)
      files[`src/gen/big${i}.ts`] = `export const n${i} = 1;\n${FILLER}`;
    for (let i = 0; i < 60; i++)
      files[`src/ui/small${i}.ts`] = "import { core } from '../core/index';\n";
    for (let i = 0; i < 90; i++)
      files[`test/core${i}.test.ts`] = `${FILLER}import { core } from '../src/core/index';\n`;
    const map = computeArchMap(snapOf(files), '', 2);
    expect(map.edges.map((e) => [e.from, e.to, e.count])).toEqual([
      ['test', 'src/core', 90],
      ['src/ui', 'src/core', 60],
    ]);
    expect(map).toMatchObject({ scannedFiles: 471, codeFiles: 471, unresolved: 0, partial: false });
  });

  it('is partial when something was not looked at', () => {
    const own: Files = { 'src/a/x.ts': "import { y } from '../b/y';\n", 'src/b/y.ts': '' };
    const partial = (files: Files, dropped?: { path: string; reason: string }[]): boolean =>
      computeArchMap(snapOf(files, dropped), '', 2).partial;
    expect(partial(own)).toBe(false);
    expect(partial(own, [{ path: 'src/b/big.ts', reason: 'too-large' }])).toBe(true);
    expect(partial({ ...own, 'web/index.php': '<?php\n' })).toBe(true);
    expect(partial({ ...own, 'src/b/z.ts': "import { q } from './gone/q';\n" })).toBe(false);
    expect(partial({ ...own, 'src/b/z.ts': "import { q } from '../../gone/q';\n" })).toBe(true);
  });

  it('shows the largest part, and holds all of it for a rule', () => {
    const files: Files = { 'src/core/x.ts': '' };
    for (let i = 0; i < 40; i++) files[`src/m${i}/a.ts`] = "import '../core/x';\n";
    const [shown, whole] = [computeArchMap, computeWholeArchMap].map((f) =>
      f(snapOf(files), '', 2),
    );
    expect([shown?.edges.length, shown?.modules.length, shown?.totalEdges]).toEqual([24, 24, 40]);
    expect([whole?.edges.length, whole?.modules.length]).toEqual([40, 41]);
  });

  it('made from an earlier one is the same as a new one, also when only a setting changed', () => {
    const before: Files = {
      'tsconfig.json': '{}',
      'src/a/x.ts': "import { y } from '@app/b/y';\nimport { z } from '../c/z';\n",
      'src/b/y.ts': '',
      'src/c/z.ts': "import { x } from '../a/x';\n",
    };
    const snapshot = snapOf(before);
    computeArchMap(snapshot, '', 2);
    const { 'src/c/z.ts': _, ...less } = before;
    for (const after of [
      {
        ...before,
        'tsconfig.json': '{ "compilerOptions": { "paths": { "@app/*": ["./src/*"] } } }',
      },
      { ...before, 'src/c/z.ts': "import { y } from '../b/y';\n" },
      { ...before, 'src/c/z.js': '' },
      less,
    ] as Files[])
      expect(computeArchMapIncremental(snapOf(after), '', 2, { snapshot })).toEqual(
        computeArchMap(snapOf(after), '', 2),
      );
  });
});

describe('a rule about endpoints', () => {
  it('is not checked when the search for them was cut off', () => {
    const snapshot = snapOf({ 'src/a.ts': 'export const a = 1;\n' });
    const report = verifyInvariants({
      sourceId: 's',
      snapshot,
      sourceLinks: {
        sourceId: 's',
        commit: snapshot.commit,
        packages: [],
        endpoints: [],
        stats: { files: 0, lexed: 0, endpoints: 0, ms: 0, partial: true, dropped: 0 },
      },
      rules: [
        { id: 'A', kind: 'contract-parity', severity: 'must', description: 'both sides' },
        { id: 'B', kind: 'boundary-test-required', severity: 'must', description: 'tested' },
      ] as InvariantRule[],
    });
    expect(report.results.map((r) => r.status)).toEqual(['unverified', 'unverified']);
    expect(report.mustUnverified).toBe(2);
  });
});

describe('a file with very many imports', () => {
  const ui = { 'src/ui/b.py': 'b = 1\n', 'src/ui/b.ts': 'export const b = 1;\n' };
  const check = (files: Files) => {
    const snapshot = snapOf({ ...ui, ...files });
    return verifyInvariants({ sourceId: 's', snapshot, rules: [layer('src/core', 'src/ui')] });
  };

  it('is read past the sixtieth name of one Python import', () => {
    const names = Array.from({ length: 80 }, (_, i) => `n${i}`).join(', ');
    expect(check({ 'src/core/a.py': `from src.ui import ${names}, b\n` }).mustFailed).toBe(1);
  });

  it('is named when it has more than are read', () => {
    const many = Array.from({ length: 2_100 }, (_, i) => `import 'pkg-${i}';\n`).join('');
    const report = check({ 'src/core/a.ts': `${many}import { b } from '../ui/b';\n` });
    expect(report.results[0]?.status).not.toBe('pass');
    expect(report.mustFailed + report.mustUnverified).toBe(1);
  });
});
