/**
 * Which file an import leads to: aliases, workspace packages, Go modules, absolute Python imports, Rust
 * crates, headers and Java packages. An import of the repository's own that leads nowhere is told as
 * `unknown` (null here), and one of a library is `outside` ('-' here).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { importResolver, scanImports } from './import-map.ts';

type Files = Record<string, string>;
/** Where the imports of one file lead. */
function follow(files: Files, from: string): (string | null)[] {
  const r = importResolver(new Set(Object.keys(files)), (p) => files[p] ?? null);
  return scanImports(from, files[from] as string).map((s) => {
    const t = r.resolve(from, s);
    return typeof t === 'string' ? (t === 'unknown' ? null : '-') : t.to;
  });
}

describe('imports are followed the way each language follows them', () => {
  it('path aliases of tsconfig, also through extends, comments and a second config', () => {
    const files: Files = {
      'tsconfig.json':
        '{\n  // paths for the app\n  "references": [{ "path": "./tsconfig.app.json" }],\n}\n',
      'tsconfig.app.json':
        '{ "extends": "./tsconfig.base.json", "compilerOptions": { "strict": true, }, }\n',
      'tsconfig.base.json':
        '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"], "@mail": ["src/mail/index.ts"], "react": ["./node_modules/react"] } } }\n',
      'src/orders/place.ts':
        "import { charge } from '@/billing/charge';\nimport { send } from '@mail';\nimport React from 'react';\nimport { tax } from 'src/core/tax';\nimport { gone } from '@/nowhere';\n",
      'src/billing/charge.ts': 'export const charge = 1;\n',
      'src/mail/index.ts': 'export const send = 1;\n',
      'src/core/tax.ts': 'export const tax = 1;\n',
    };
    assert.deepEqual(follow(files, 'src/orders/place.ts'), [
      'src/billing/charge.ts',
      'src/mail/index.ts',
      '-',
      'src/core/tax.ts',
      null,
    ]);
  });

  it('the custom aliases of bundlers, when the file is there', () => {
    const files: Files = {
      'package.json': '{"name":"web"}',
      'src/a/x.js': "import b from '@/b/y';\nimport c from '~/c.js';\nimport gone from '@/gone';\n",
      'src/b/y.jsx': '',
      'src/c.js': '',
    };
    assert.deepEqual(follow(files, 'src/a/x.js'), ['src/b/y.jsx', 'src/c.js', null]);
  });

  it('an alias that a bundler sets in code leads to the folder of that name, or is counted as not followed', () => {
    const files: Files = {
      'package.json': '{"name":"web","dependencies":{"react":"18"}}',
      'src/pages/home.jsx':
        "import React from 'react';\nimport { Button } from '@components/Button';\nimport { money } from '$lib/money';\nimport { Card } from '@ui/Card';\n",
      'src/components/Button.jsx': '',
      'src/lib/money.js': '',
      'front/ui/Card.jsx': '',
    };
    assert.deepEqual(follow(files, 'src/pages/home.jsx'), [
      '-',
      'src/components/Button.jsx',
      'src/lib/money.js',
      null,
    ]);
  });

  it('packages of a workspace, by exports, main, a folder inside, and self made imports', () => {
    const files: Files = {
      'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}',
      'packages/core/package.json':
        '{"name":"@acme/core","exports":{".":{"types":"./dist/index.d.ts","default":"./dist/index.js"},"./money":"./dist/money.js"}}',
      'packages/core/src/index.ts': '',
      'packages/core/src/money.ts': '',
      'packages/ui/package.json': '{"name":"@acme/ui","main":"lib/ui.js"}',
      'packages/ui/lib/ui.js': '',
      'packages/ui/theme/dark.js': '',
      'packages/odd/package.json': '{"name":"odd"}',
      'packages/web/package.json': '{"name":"@acme/web","imports":{"#env":"./src/env.ts"}}',
      'packages/web/src/env.ts': '',
      'packages/web/src/app.tsx':
        "import { a } from '@acme/core';\nimport { m } from '@acme/core/money';\nimport ui from '@acme/ui';\nimport dark from '@acme/ui/theme/dark';\nimport odd from 'odd';\nimport env from '#env';\nimport { z } from 'zod';\nimport fs from 'node:fs';\n",
    };
    assert.deepEqual(follow(files, 'packages/web/src/app.tsx'), [
      'packages/core/src/index.ts',
      'packages/core/src/money.ts',
      'packages/ui/lib/ui.js',
      'packages/ui/theme/dark.js',
      'packages/odd/package.json',
      'packages/web/src/env.ts',
      '-',
      '-',
    ]);
  });

  it('packages of a Go module', () => {
    const files: Files = {
      'go.mod': 'module github.com/acme/shop\n\ngo 1.22\n',
      'cmd/shop/main.go':
        'package main\n\nimport (\n\t"fmt"\n\n\t"github.com/acme/shop/internal/orders"\n\tp "github.com/acme/shop/internal/pay" // money\n\t"github.com/acme/shop/internal/gen"\n\t"github.com/other/lib"\n)\n\nfunc main() {}\n',
      'internal/orders/orders.go':
        'package orders\n\nimport "github.com/acme/shop/internal/pay"\n\nvar q = `\nimport "github.com/acme/shop/cmd/shop"\n`\n',
      'internal/orders/orders_test.go': 'package orders\n',
      'internal/pay/pay.go': 'package pay\n',
    };
    assert.deepEqual(follow(files, 'cmd/shop/main.go'), [
      '-',
      'internal/orders/orders.go',
      'internal/pay/pay.go',
      null,
      '-',
    ]);
  });

  it('absolute and relative Python imports, also below a source folder, and none from a docstring', () => {
    const files: Files = {
      'backend/shop/__init__.py': '',
      'backend/shop/web/__init__.py': '',
      'backend/shop/web/app.py':
        '"""Example:\n\nfrom shop.payments import charge\n"""\nimport os, json\nimport shop.orders as o\nfrom shop import payments, orders\nfrom shop.payments.stripe import (\n    charge,  # the call\n    refund,\n)\nfrom ..orders import place\nfrom . import views\nfrom shop.nowhere import x\n',
      'backend/shop/web/views.py': '',
      'backend/shop/orders.py': '',
      'backend/shop/payments/__init__.py': '',
      'backend/shop/payments/stripe.py': '',
      'backend/shop/logging/__init__.py': '',
      'backend/shop/web/log.py': 'import logging\nfrom shop import logging as own\n',
      'tools/types.py': '',
      'tools/deep/run.py': 'import types\nimport helper\n',
      'tools/helper.py': '',
      'docs/conf.py': 'import sphinx\nimport docs\n',
    };
    assert.deepEqual(follow(files, 'backend/shop/web/app.py'), [
      '-',
      '-',
      'backend/shop/orders.py',
      'backend/shop/payments/__init__.py',
      'backend/shop/orders.py',
      'backend/shop/payments/stripe.py',
      'backend/shop/payments/stripe.py',
      'backend/shop/orders.py',
      'backend/shop/web/views.py',
      null,
    ]);
    assert.deepEqual(follow(files, 'docs/conf.py'), ['-', '-']);
    assert.deepEqual(follow(files, 'backend/shop/web/log.py'), [
      '-',
      'backend/shop/logging/__init__.py',
    ]);
    assert.deepEqual(follow(files, 'tools/deep/run.py'), ['-', 'tools/helper.py']);
  });

  it('Rust modules, use trees and the crates of a workspace', () => {
    const files: Files = {
      'crates/api/Cargo.toml':
        '[package]\nname = "shop-api"\n\n[dependencies]\nshop-core = { path = "../core" }\n',
      'crates/api/src/main.rs':
        'mod routes;\nuse shop_core::{money::Cents, orders::{self, Order}};\nuse crate::routes::pay as p;\nuse std::io;\nuse serde::Serialize;\nmod gone;\n',
      'crates/api/src/routes/mod.rs': 'pub mod pay;\nuse super::routes;\n',
      'crates/api/src/routes/pay.rs':
        'use super::pay;\nuse shop_core::Config;\nmod tests {\n    use super::*;\n}\n',
      'crates/core/Cargo.toml': '[package]\nname = "shop-core"\n',
      'crates/core/src/lib.rs': '',
      'crates/core/src/money.rs': '',
      'crates/core/src/orders.rs': '',
    };
    assert.deepEqual(follow(files, 'crates/api/src/main.rs'), [
      'crates/api/src/routes/mod.rs',
      'crates/core/src/money.rs',
      'crates/core/src/orders.rs',
      'crates/core/src/orders.rs',
      'crates/api/src/routes/pay.rs',
      '-',
      '-',
      null,
    ]);
    assert.deepEqual(follow(files, 'crates/api/src/routes/pay.rs'), [
      'crates/api/src/routes/pay.rs',
      'crates/core/src/lib.rs',
      'crates/api/src/routes/pay.rs',
    ]);
  });

  it('`super` in a function and in a module written inside the file', () => {
    const files: Files = {
      'Cargo.toml': '[package]\nname = "shop"\n',
      'src/lib.rs': '',
      'src/ui.rs': '',
      'src/core/mod.rs': '',
      'src/core/a.rs': [
        'pub fn a() {',
        '    use super::super::ui;',
        '    use super::b;',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    use super::*;',
        '    use super::super::b;',
        '    pub mod deep {',
        '        use super::super::*;',
        '        use super::super::super::super::ui;',
        '    }',
        '    use super::super::super::ui;',
        '}',
        'fn last() {',
        '    use super::super::ui;',
        '}',
        '',
      ].join('\n'),
      'src/core/b.rs': '',
    };
    assert.deepEqual(follow(files, 'src/core/a.rs'), [
      'src/ui.rs',
      'src/core/b.rs',
      'src/core/a.rs',
      'src/core/b.rs',
      'src/core/a.rs',
      'src/ui.rs',
      'src/ui.rs',
      'src/ui.rs',
    ]);
  });

  it('headers below an include folder, and Java and Kotlin packages', () => {
    const files: Files = {
      'lib/net/socket.c':
        '#include <stdio.h>\n#include "socket.h"\n#include "shop/util.h"\n#include <shop/util.h>\n#include "gone.h"\n',
      'lib/net/socket.h': '',
      'include/shop/util.h': '',
      'app/src/main/java/com/acme/web/Page.java':
        'package com.acme.web;\nimport com.acme.orders.Order;\nimport static com.acme.orders.Order.place;\nimport com.acme.pay.*;\nimport java.util.List;\n',
      'app/src/main/java/com/acme/orders/Order.java': '',
      'app/src/main/kotlin/com/acme/pay/Cards.kt':
        'package com.acme.pay\nimport com.acme.orders.Order\n',
    };
    assert.deepEqual(follow(files, 'lib/net/socket.c'), [
      '-',
      'lib/net/socket.h',
      'include/shop/util.h',
      'include/shop/util.h',
      '-',
    ]);
    assert.deepEqual(follow(files, 'app/src/main/java/com/acme/web/Page.java'), [
      'app/src/main/java/com/acme/orders/Order.java',
      'app/src/main/java/com/acme/orders/Order.java',
      'app/src/main/kotlin/com/acme/pay/Cards.kt',
      '-',
    ]);
    assert.deepEqual(follow(files, 'app/src/main/kotlin/com/acme/pay/Cards.kt'), [
      'app/src/main/java/com/acme/orders/Order.java',
    ]);
  });

  it('a library that is installed is not a file or a package of this repository that has the same name', () => {
    const python: Files = {
      'requirements.txt': 'redis==5\nPyYAML>=6\n-e ./libs/common\n',
      'services/api/cache.py':
        'import redis\nimport yaml\nimport stripe\nimport helpers\nimport common_lib\n',
      'services/api/helpers.py': '',
      'services/worker/redis.py': '',
      'services/worker/yaml.py': '',
      'services/worker/stripe.py': '',
      'libs/common/setup.py': 'setup(name="common-lib")',
      'libs/common/common_lib/__init__.py': '',
    };
    // `stripe` is in no list of libraries and only in another service, so where it leads is not known.
    assert.deepEqual(follow(python, 'services/api/cache.py'), [
      '-',
      '-',
      null,
      'services/api/helpers.py',
      'libs/common/common_lib/__init__.py',
    ]);
    const uv: Files = {
      'pyproject.toml':
        '[project]\nname="x"\ndependencies = [\n  "common",\n  "requests[socks]>=2",\n]\n[tool.uv.sources]\ncommon = { workspace = true }\n',
      'services/api/main.py': 'import common\nimport requests\n',
      'libs/common/pyproject.toml': '[project]\nname="common"\n',
      'libs/common/src/common/__init__.py': '',
      'x/requests.py': '',
    };
    assert.deepEqual(follow(uv, 'services/api/main.py'), [
      'libs/common/src/common/__init__.py',
      '-',
    ]);
    const npm: Files = {
      'package.json': '{"name":"root","workspaces":["packages/*"]}',
      'packages/web/package.json': '{"name":"@acme/web","dependencies":{"react":"18"}}',
      'packages/web/src/page.ts':
        "import React from 'react';\nimport x from '@acme/db';\nimport v from 'vue';\n",
      'packages/db/package.json': '{"name":"@acme/db"}',
      'packages/db/index.ts': '',
      'test/fixtures/react/package.json': '{"name":"react"}',
      'test/fixtures/react/index.js': '',
      'test/fixtures/vue/package.json': '{"name":"vue"}',
    };
    assert.deepEqual(follow(npm, 'packages/web/src/page.ts'), ['-', 'packages/db/index.ts', null]);
    const cargo: Files = {
      'Cargo.toml':
        '[workspace]\nmembers=["a","b"]\n[workspace.dependencies]\nb = { path = "b" }\nserde = "1"\n',
      'a/Cargo.toml':
        '[package]\nname="a"\n[dependencies]\nb.workspace = true\nserde = { workspace = true }\n',
      'a/src/main.rs': 'use b::X;\nuse serde::Y;\n',
      'b/Cargo.toml': '[package]\nname="b"\n',
      'b/src/lib.rs': '',
      'fixtures/serde/Cargo.toml': '[package]\nname="serde"\n',
      'fixtures/serde/src/lib.rs': '',
    };
    assert.deepEqual(follow(cargo, 'a/src/main.rs'), ['b/src/lib.rs', '-']);
  });

  it('a project that lists itself with its extras is not a library installed from elsewhere', () => {
    const own = (files: Files): Files => ({
      'mypkg/__init__.py': '',
      'mypkg/app.py': '',
      'tests/test_app.py': 'from mypkg.app import run\nimport other\n',
      ...files,
    });
    for (const files of [
      own({
        'setup.py': 'setup(\n  name="mypkg",\n  tests_require=["mypkg[test]", "other"],\n)\n',
      }),
      own({
        'pyproject.toml':
          '[project]\nname = "mypkg"\ndependencies = ["other"]\n[project.optional-dependencies]\nall = ["mypkg[test]"]\n',
      }),
      own({
        'setup.cfg':
          '[metadata]\nname = mypkg\n[options.extras_require]\nall =\n  mypkg[test]\n  other\n',
      }),
    ])
      assert.deepEqual(follow(files, 'tests/test_app.py'), ['mypkg/app.py', '-']);
  });

  it('a Python file with the name of its package, and one that imports itself, mislead no other file', () => {
    const files: Files = {
      'shop/__init__.py': 'import shop\n',
      'shop/pay.py': 'import shop.pay\n',
      'shop/bin/__init__.py': '',
      'shop/bin/shop.py': 'from shop import VERSION\nfrom shop.pay import total\n',
      'shop/bin/run.py': 'from shop import VERSION\nimport shop.pay\n',
      'shop/cart.py': 'import shop\nimport shop.pay\n',
      'tools/redis.py': 'import redis\n',
    };
    const { resolve } = importResolver(new Set(Object.keys(files)), (p) => files[p] ?? null);
    const got = Object.keys(files).map((from) =>
      scanImports(from, files[from] as string).map((s) => {
        const to = resolve(from, s);
        return typeof to === 'string' ? to : to.to;
      }),
    );
    // `shop/__init__.py` and `shop/pay.py` were asked first.
    assert.deepEqual(got.slice(2), [
      [],
      ['shop/__init__.py', 'shop/pay.py'],
      ['shop/__init__.py', 'shop/pay.py'],
      ['shop/__init__.py', 'shop/pay.py'],
      ['outside'],
    ]);
  });

  it('`crate` is the folder of the program or the test a Rust file belongs to', () => {
    const files: Files = {
      'Cargo.toml':
        '[package]\nname = "tool"\n[[bin]]\nname = "tool"\npath = "crates/core/main.rs"\n[[test]]\nname = "all"\npath = "tests/tests.rs"\n',
      'crates/core/main.rs': 'mod flags;\nmod run;\n',
      'crates/core/flags/mod.rs': '',
      'crates/core/flags/low.rs': '',
      'crates/core/run.rs': 'use crate::flags::low::Low;\nuse crate::flags::Flag;\n',
      'tests/tests.rs': 'mod util;\nmod feature;\n',
      'tests/util.rs': '',
      'tests/feature.rs': 'use crate::util::cmd;\n',
      'tests/one.rs': 'use crate::Own;\n',
    };
    assert.deepEqual(follow(files, 'crates/core/run.rs'), [
      'crates/core/flags/low.rs',
      'crates/core/flags/mod.rs',
    ]);
    assert.deepEqual(follow(files, 'tests/feature.rs'), ['tests/util.rs']);
    assert.deepEqual(follow(files, 'tests/one.rs'), ['tests/one.rs']);
  });

  it('a group of dependencies that takes in another group names no library', () => {
    const files: Files = {
      'pyproject.toml':
        '[dependency-groups]\ndev = [\n    { include-group = "tests" },\n    "other>=1",\n]\ntests = ["pytest"]\n',
      'tests/__init__.py': '',
      'tests/utils.py': '',
      'tests/test_app.py': 'from tests.utils import run\nimport other\n',
    };
    assert.deepEqual(follow(files, 'tests/test_app.py'), ['tests/utils.py', '-']);
  });

  it('finds an import anywhere in the code and none in a string, a template or a comment', () => {
    const files: Files = {
      'src/a.ts': [
        "'use client';",
        '/* import x from "./comment"; it\'s one */',
        'import {',
        "  one, // it's",
        "} from './one';",
        'import type { T } from "./two"; import "./three";',
        "export * from './four';",
        "export { five } from './five';",
        'export { local };',
        "import data from './data.json' with { type: 'json' };",
        'const fixture = `',
        "import { no } from './no';",
        '${one("`")}`;',
        'const text = "import { no } from \'./no\'";',
        `${'// filler\n'.repeat(100)}const lazy = () => import('./six');`,
        "const old = require('./seven');",
        "// import('./no')",
        "loader.require('./no');",
        "import late from './eight';",
      ].join('\n'),
    };
    for (const f of [
      'one',
      'two',
      'three',
      'four',
      'five',
      'six',
      'seven',
      'eight',
      'no',
      'comment',
    ])
      files[`src/${f}.ts`] = '';
    files['src/data.json'] = '{}';
    assert.deepEqual(
      follow(files, 'src/a.ts'),
      ['one', 'two', 'three', 'four', 'five', 'data.json', 'six', 'seven', 'eight'].map((f) =>
        f.includes('.') ? `src/${f}` : `src/${f}.ts`,
      ),
    );
    assert.deepEqual(
      scanImports('src/a.ts', files['src/a.ts'] as string)
        .map((s) => s.line)
        .slice(0, 4),
      [5, 6, 6, 7],
    );
    assert.deepEqual(
      scanImports(
        'App.vue',
        '<template/>\n<script setup lang="ts">\nimport a from "./a";\n</script>\n',
      ).map((s) => [s.line, s.spec]),
      [[3, './a']],
    );
  });

  it('text made to be slow takes no longer than its length', () => {
    const n = 60_000;
    const hard: [string, string][] = [
      ['a.ts', `const a = 1;\nimport${' '.repeat(n)}`],
      ['a.ts', 'import {'.repeat(n / 8)],
      ['a.ts', '/*'.repeat(n / 2)],
      ['a.ts', "x;import '".repeat(n / 10)],
      ['a.ts', 'const a = 1;' + '`import("'.repeat(n / 9)],
      ['a.vue', '<script>'.repeat(n / 8)],
      ['a.vue', '<script a="'.repeat(n / 11)],
      ['a.vue', `<script ${"a='>'".repeat(n / 6)}`],
      ['a.ts', `const a = 1;\n${'import(/*'.repeat(n / 9)}`],
      ['a.ts', `const a = 1;\n${'import(//\n'.repeat(n / 10)}`],
      ['a.py', `from ${'.'.repeat(n)}`],
      ['a.py', 'a: b; '.repeat(n / 6)],
      ['a.py', 'import a;'.repeat(n / 9)],
      ['a.py', 'from a \\\n'.repeat(n / 9)],
      ['a.py', `from a import (${'#('.repeat(n / 2)}`],
      ['a.go', '/*'.repeat(n / 2)],
      ['a.go', 'import "'.repeat(n / 8)],
      ['a.rs', '{ ;'.repeat(n / 3)],
      ['a.py', 'from a import (\n'.repeat(n / 16)],
      ['a.py', '"""\n'.repeat(n / 4)],
      ['a.go', 'import (\n'.repeat(n / 9)],
      ['a.rs', 'use a::{'.repeat(n / 8)],
      ['a.rs', `use ${'{'.repeat(1_900)};\n`.repeat(30)],
      ['a.c', '#include "'.repeat(n / 10)],
    ];
    // The time of the processor, which does not grow while other programs have it.
    const took = (work: () => unknown): number => {
      const before = process.cpuUsage();
      work();
      const { user, system } = process.cpuUsage(before);
      return (user + system) / 1_000;
    };
    for (const [path, text] of hard) {
      const ms = took(() => scanImports(path, text));
      assert.ok(ms < 400, `${path} ${text.slice(0, 30)} took ${ms.toFixed(0)} ms`);
    }
    const ms = took(() =>
      follow(
        {
          'tsconfig.json': '/*'.repeat(100_000),
          'package.json': `{"name":${'['.repeat(100_000)}`,
          'src/a.ts': "import '@/b';\n",
        },
        'src/a.ts',
      ),
    );
    assert.ok(ms < 400);
  });
});
