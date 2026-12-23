import { createHash } from 'node:crypto';
import { runInThisContext } from 'node:vm';
import { linkExecution, ProjectMapSchema } from '@salidium/project-map';
import { describe, expect, it } from 'vitest';
import { type BlobEntry, buildProjectMap } from './build.ts';
import { createResolver, resolveSpecifier } from './resolve.ts';
import {
  scanExports,
  scanGoImports,
  scanImports,
  scanPythonImports,
  scanRustImports,
  scanSwiftImports,
} from './scan.ts';

function makeFiles(entries: Record<string, string>): {
  blobs: BlobEntry[];
  read: (objects: readonly { oid: string; bytes: number }[]) => Promise<Map<string, Buffer>>;
} {
  const byOid = new Map<string, Buffer>();
  const blobs: BlobEntry[] = Object.entries(entries).map(([path, content]) => {
    const buf = Buffer.from(content, 'utf8');
    const oid = createHash('sha1').update(path).update('\0').update(buf).digest('hex');
    byOid.set(oid, buf);
    return { path, mode: '100644', oid, bytes: buf.byteLength };
  });
  return {
    blobs,
    read: async () => byOid,
  };
}

/** Runs `work` with a deadline that stops it, so a loop that never ends fails its test. */
function within<T>(ms: number, work: () => T): T {
  const scope = globalThis as { boundedWork?: () => T };
  scope.boundedWork = work;
  try {
    return runInThisContext('boundedWork()', { timeout: ms }) as T;
  } finally {
    delete scope.boundedWork;
  }
}

describe('polyglot lexical import & export scanner', () => {
  it('reads a long run of # in a Swift file once', () => {
    const source = `import Foundation\n${'#'.repeat(500_000)}\npublic func ready() {}\n`;
    expect(within(5000, () => scanSwiftImports(source)).map((i) => i.specifier)).toEqual([
      'Foundation',
    ]);
    expect(within(5000, () => scanExports(source, 'a.swift'))).toEqual(['ready']);
  });

  it('remains backward-compatible when scanImports is called with 1 argument (JS/TS) and extracts symbols', () => {
    const source = `
      // import fake from 'comment';
      const str = "import fake from 'string'";
      import { foo, orig as alias } from './foo.js';
      import type { Bar } from './bar.ts';
      import DefaultExport from './def.js';
      import * as ns from './ns.js';
      const dyn = import('./lazy.js');
    `;
    const scanned = scanImports(source);
    expect(scanned).toEqual([
      { specifier: './foo.js', kind: 'static', line: 4, symbols: ['foo', 'orig'] },
      { specifier: './bar.ts', kind: 'import-type', line: 5, symbols: ['Bar'] },
      { specifier: './def.js', kind: 'static', line: 6, symbols: ['*'] },
      { specifier: './ns.js', kind: 'static', line: 7, symbols: ['*'] },
      { specifier: './lazy.js', kind: 'dynamic', line: 8, symbols: ['*'] },
    ]);
  });

  it('scans Python imports with imported symbols and ignores comments and single/triple-quoted strings', () => {
    const pySource = [
      '# import commented.out',
      'doc = """',
      'import inside.triple.double',
      'from .fake import nope',
      '"""',
      "single_triple = '''",
      'import inside.triple.single',
      "'''",
      'import a.b.c',
      'import os, pkg.sub as ps',
      'from .foo.bar import baz',
      'from pkg.mod import (',
      '    alpha,',
      '    beta as b,',
      ')',
      'from ..shared import helper',
    ].join('\n');

    const scanned = scanImports(pySource, 'app/main.py');
    expect(scanned).toEqual([
      { specifier: 'a.b.c', kind: 'static', line: 9, symbols: ['*'] },
      { specifier: 'os', kind: 'static', line: 10, symbols: ['*'] },
      { specifier: 'pkg.sub', kind: 'static', line: 10, symbols: ['*'] },
      { specifier: '.foo.bar', kind: 'static', line: 11, symbols: ['baz'] },
      { specifier: 'pkg.mod', kind: 'static', line: 12, symbols: ['alpha', 'beta'] },
      { specifier: '..shared', kind: 'static', line: 16, symbols: ['helper'] },
    ]);
    expect(scanPythonImports(pySource)).toEqual(scanned);
  });

  it('scans Go single and grouped imports while attributing selector symbols when used', () => {
    const goSource = [
      'package main',
      '// import "commented/pkg"',
      '/* import "block/comment/pkg" */',
      'import "fmt"',
      'import alias "github.com/org/repo/internal/auth"',
      'import _ "github.com/org/repo/internal/sideeffect"',
      'import (',
      '  "context"',
      '  // "ignored/in/group"',
      '  cfg "github.com/org/repo/pkg/config"',
      '  `github.com/org/repo/pkg/raw`',
      ')',
      'const msg = `import "fake/in/raw/string"`',
      'const msg2 = "import \\"fake/in/string\\""',
      'func run() { alias.Verify(); cfg.Load() }',
    ].join('\n');

    const scanned = scanImports(goSource, 'cmd/server/main.go');
    expect(scanned).toEqual([
      { specifier: 'fmt', kind: 'static', line: 4, symbols: ['*'] },
      {
        specifier: 'github.com/org/repo/internal/auth',
        kind: 'static',
        line: 5,
        symbols: ['Verify'],
      },
      {
        specifier: 'github.com/org/repo/internal/sideeffect',
        kind: 'static',
        line: 6,
        symbols: ['*'],
      },
      { specifier: 'context', kind: 'static', line: 8, symbols: ['*'] },
      { specifier: 'github.com/org/repo/pkg/config', kind: 'static', line: 10, symbols: ['Load'] },
      { specifier: 'github.com/org/repo/pkg/raw', kind: 'static', line: 11, symbols: ['*'] },
    ]);
    expect(scanGoImports(goSource)).toEqual(scanned);
  });

  it('scans Rust use (including workspace crates) and external mod declarations with symbols', () => {
    const rsSource = [
      '// use crate::commented::out;',
      '/* Nested /* use crate::nested::comment; */ block */',
      'const RAW: &str = r#"use crate::in_raw_string::bar; mod fake;"#;',
      'use crate::foo::bar::{Alpha, Beta as B};',
      'use super::parent_mod::*;',
      'use self::child_mod::Item;',
      'use my_core::{Config, Engine};',
      'mod sibling;',
      'mod inline_mod {',
      '    pub fn helper() {}',
      '}',
    ].join('\n');

    const scanned = scanImports(rsSource, 'src/lib.rs');
    expect(scanned).toEqual([
      { specifier: 'crate::foo::bar', kind: 'static', line: 4, symbols: ['Alpha', 'Beta'] },
      { specifier: 'super::parent_mod', kind: 'static', line: 5, symbols: ['*'] },
      { specifier: 'self::child_mod::Item', kind: 'static', line: 6, symbols: ['Item'] },
      { specifier: 'my_core', kind: 'static', line: 7, symbols: ['Config', 'Engine'] },
      { specifier: 'mod::sibling', kind: 'static', line: 8, symbols: ['*'] },
    ]);
    expect(scanRustImports(rsSource)).toEqual(scanned);
  });

  it('scans Swift imports including @testable and kinded symbol imports', () => {
    const swiftSource = [
      '// import CommentedModule',
      '/* import BlockCommentModule */',
      'let text = "import StringModule"',
      'let multi = """',
      'import MultilineStringModule',
      '"""',
      'import Foundation',
      '@testable import AppCore',
      'import struct Networking.HTTPClient',
      'import class UIKit.UIView',
    ].join('\n');

    const scanned = scanImports(swiftSource, 'Sources/App/Main.swift');
    expect(scanned).toEqual([
      { specifier: 'Foundation', kind: 'static', line: 7, symbols: ['*'] },
      { specifier: 'AppCore', kind: 'static', line: 8, symbols: ['*'] },
      { specifier: 'Networking', kind: 'static', line: 9, symbols: ['HTTPClient'] },
      { specifier: 'UIKit', kind: 'static', line: 10, symbols: ['UIView'] },
    ]);
    expect(scanSwiftImports(swiftSource)).toEqual(scanned);
  });

  it('extracts lexical top-level exports across JS/TS, Python, Go, Rust, and Swift', () => {
    expect(
      scanExports(
        `
        // export function fakeComment() {}
        export async function fetchUser() {}
        export class Account {}
        export interface AccountShape {}
        export type AccountId = string;
        export const TABLE: Record<string, number> = {}, LIMIT = 50;
        export const { alpha, beta: renamedBeta, ...restProps } = sourceObj;
        export enum Status { Ready }
        export { localFn, internalVal as publicVal };
        export * as helpers from './helpers.js';
        export default function mainEntry() {}
        function privateHelper() {
          const notExported = 1;
        }
      `,
        'src/account.ts',
      ),
    ).toEqual([
      'fetchUser',
      'Account',
      'AccountShape',
      'AccountId',
      'TABLE',
      'LIMIT',
      'alpha',
      'renamedBeta',
      'restProps',
      'Status',
      'localFn',
      'publicVal',
      'helpers',
      'default',
      'mainEntry',
    ]);

    expect(
      scanExports(
        [
          'MAX_RETRIES = 3',
          '_INTERNAL_SECRET = 1',
          'async def fetch_items():',
          '    def nested_fn():',
          '        pass',
          'def _private_helper():',
          '    pass',
          'class ItemClient:',
          '    def method(self):',
          '        pass',
          '__all__ = ["_explicitly_exported"]',
        ].join('\n'),
        'pkg/client.py',
      ),
    ).toEqual(['MAX_RETRIES', 'fetch_items', 'ItemClient', '_explicitly_exported']);

    expect(
      scanExports(
        [
          'package auth',
          'const (',
          '  DefaultTTL = 60',
          '  internalTTL = 10',
          ')',
          'var GlobalVerifier Verifier',
          'type (',
          '  Token struct{}',
          '  secretKey string',
          ')',
          'func VerifyToken() bool { return true }',
          'func helper() {}',
          'func (t *Token) Valid() bool { return true }',
        ].join('\n'),
        'pkg/auth/token.go',
      ),
    ).toEqual(['DefaultTTL', 'GlobalVerifier', 'Token', 'VerifyToken']);

    expect(
      scanExports(
        [
          'pub fn start() {}',
          'pub(crate) struct WorkerPool {}',
          'pub(self) fn hidden() {}',
          'fn private_fn() {}',
          'pub enum JobState { Idle }',
          'pub trait Runner {}',
          'pub type JobId = u64;',
          'pub const MAX_JOBS: usize = 8;',
          'pub mod queue;',
          'pub use crate::inner::{Task, RawTask as PublicTask};',
        ].join('\n'),
        'src/lib.rs',
      ),
    ).toEqual([
      'start',
      'WorkerPool',
      'JobState',
      'Runner',
      'JobId',
      'MAX_JOBS',
      'queue',
      'Task',
      'PublicTask',
    ]);

    expect(
      scanExports(
        [
          'public struct HTTPClient {',
          '    private func buildRequest() {}',
          '}',
          'open class BaseService {}',
          'internal func parseHeader() {}',
          'public private(set) var requestCount = 0',
          'private struct SecretToken {}',
          'fileprivate func localHelper() {}',
        ].join('\n'),
        'Sources/Networking/Client.swift',
      ),
    ).toEqual(['HTTPClient', 'BaseService', 'parseHeader', 'requestCount']);
  });
});

describe('polyglot import resolution, tsconfig paths, #imports, and project map build', () => {
  it('resolves Python, Go, Rust, and Swift imports deterministically against knownFiles', () => {
    const knownFiles = new Set([
      'app/main.py',
      'app/foo/bar.py',
      'pkg/mod/__init__.py',
      'src/deep/util.py',
      'cmd/app/main.go',
      'internal/foo/service.go',
      'internal/foo/service_test.go',
      'src/lib.rs',
      'src/a/b.rs',
      'src/a/mod.rs',
      'src/sibling.rs',
      'Sources/App/Main.swift',
      'Sources/Networking/Client.swift',
      'Shared/Models.swift',
    ]);

    const resolve = createResolver(knownFiles);

    // Python
    expect(resolve('.foo.bar', 'app/main.py')).toMatchObject({
      class: 'file',
      target: 'app/foo/bar.py',
    });
    expect(resolve('pkg.mod', 'app/main.py')).toMatchObject({
      class: 'file',
      target: 'pkg/mod/__init__.py',
    });
    expect(resolve('deep.util', 'app/main.py')).toMatchObject({
      class: 'file',
      target: 'src/deep/util.py',
    });
    expect(resolve('requests.auth', 'app/main.py')).toEqual({
      class: 'external',
      package: 'requests',
    });

    // Go
    expect(resolve('github.com/org/repo/internal/foo', 'cmd/app/main.go')).toMatchObject({
      class: 'file',
      target: 'internal/foo/service.go',
    });
    expect(resolve('golang.org/x/sync/errgroup', 'cmd/app/main.go')).toEqual({
      class: 'external',
      package: 'golang.org/x/sync/errgroup',
    });

    // Rust
    expect(resolve('crate::a::b', 'src/lib.rs')).toMatchObject({
      class: 'file',
      target: 'src/a/b.rs',
    });
    expect(resolve('super::sibling', 'src/a/b.rs')).toMatchObject({
      class: 'file',
      target: 'src/sibling.rs',
    });
    expect(resolve('mod::sibling', 'src/lib.rs')).toMatchObject({
      class: 'file',
      target: 'src/sibling.rs',
    });

    // Swift
    expect(resolveSpecifier('Networking', 'Sources/App/Main.swift', knownFiles)).toMatchObject({
      class: 'file',
      target: 'Sources/Networking/Client.swift',
    });
    expect(resolveSpecifier('Models', 'Sources/App/Main.swift', knownFiles)).toMatchObject({
      class: 'file',
      target: 'Shared/Models.swift',
    });
    expect(resolveSpecifier('Foundation', 'Sources/App/Main.swift', knownFiles)).toEqual({
      class: 'external',
      package: 'Foundation',
    });
  });

  it('resolves tsconfig.json JSONC paths/baseUrl (with relative extends) and package.json #imports', async () => {
    const { blobs, read } = makeFiles({
      'package.json': JSON.stringify({
        name: 'web-app',
        imports: {
          '#internal/*': {
            development: './src/internal/*.ts',
            default: './dist/internal/*.js',
          },
          '#config': './src/config.js',
        },
      }),
      'tsconfig.base.json': `{
        // JSONC line comment and trailing commas
        "compilerOptions": {
          "baseUrl": ".",
          /* block comment */
          "paths": {
            "@/*": ["./src/*"],
            "~shared/*": ["packages/shared/src/*"],
          },
        },
      }`,
      'tsconfig.json': `{
        "extends": "./tsconfig.base.json",
        "compilerOptions": {
          "strict": true,
        },
      }`,
      'src/app.ts': [
        "import { format } from '@/lib/format';",
        "import { sharedUtil } from '~shared/util';",
        "import { secretStore } from '#internal/store';",
        "import { cfg } from '#config';",
      ].join('\n'),
      'src/lib/format.ts': 'export function format(v: string) { return v; }\n',
      'packages/shared/src/util.ts': 'export const sharedUtil = 42;\n',
      'src/internal/store.ts': 'export const secretStore = {};\n',
      'src/config.ts': 'export const cfg = { port: 3000 };\n',
    });

    const map = ProjectMapSchema.parse(
      await buildProjectMap({
        root: '/work/ts-aliases',
        commit: '1'.repeat(40),
        tree: '2'.repeat(40),
        commitTime: '2026-10-02T00:00:00.000Z',
        git: 'git version 2.45.0',
        blobs,
        submodules: [],
        read,
      }),
    );

    const byTarget = new Map(
      map.edges
        .filter((e) => e.from === 'file:src/app.ts')
        .map((e) => [e.to, { rule: e.rule, symbols: e.symbols }]),
    );
    expect(byTarget.get('file:src/lib/format.ts')).toEqual({
      rule: 'tsconfig-paths',
      symbols: ['format'],
    });
    expect(byTarget.get('file:packages/shared/src/util.ts')).toEqual({
      rule: 'tsconfig-paths',
      symbols: ['sharedUtil'],
    });
    expect(byTarget.get('file:src/internal/store.ts')).toEqual({
      rule: 'imports:development',
      symbols: ['secretStore'],
    });
    expect(byTarget.get('file:src/config.ts')).toEqual({
      rule: 'imports:string',
      symbols: ['cfg'],
    });
    // `@/lib` must never appear as an external npm package!
    expect(map.nodes.some((n) => n.kind === 'external-package')).toBe(false);
  });

  it('resolves Rust Cargo workspace sibling crates, Go multi-file packages, Swift targets, and polyglot test roles', async () => {
    const { blobs, read } = makeFiles({
      // Rust workspace
      'Cargo.toml': '[workspace]\nmembers = ["crates/my-core", "crates/my-app"]\n',
      'crates/my-core/Cargo.toml': '[package]\nname = "my-core"\nversion = "0.1.0"\n',
      'crates/my-core/src/lib.rs': 'pub struct Engine;\npub fn boot() {}\n',
      'crates/my-core/tests/integration.rs': 'use my_core::Engine;\n',
      'crates/my-app/Cargo.toml':
        '[package]\nname = "my-app"\n[dependencies]\nmy-core = { path = "../my-core" }\n',
      'crates/my-app/src/main.rs': 'use my_core::boot;\nfn main() { boot(); }\n',

      // Go multi-file package + go.mod
      'go.mod': 'module github.com/acme/platform\n\ngo 1.22\n',
      'pkg/auth/alpha.go': 'package auth\nfunc Alpha() {}\n',
      'pkg/auth/token.go': 'package auth\nfunc VerifyToken() bool { return true }\n',
      'pkg/auth/token_test.go': 'package auth\n',
      'cmd/api/main.go':
        'package main\nimport "github.com/acme/platform/pkg/auth"\nfunc main() { auth.VerifyToken() }\n',

      // Pythonpyproject.toml + test naming
      'pyproject.toml': '[project]\nname = "acme-py"\n',
      'src/service.py': 'def handle():\n    return 1\n',
      'src/test_service.py': 'from service import handle\n',
      'src/service_test.py': 'from service import handle\n',

      // Swift Package.swift + multi-file target + Tests/
      'Package.swift': `
        // swift-tools-version: 5.9
        import PackageDescription
        let package = Package(
          name: "AcmeSwift",
          targets: [
            .target(name: "CoreKit"),
            .target(name: "AppFeature", dependencies: ["CoreKit"]),
            .testTarget(name: "CoreKitTests", dependencies: ["CoreKit"])
          ]
        )
      `,
      'Sources/CoreKit/Alpha.swift': 'public struct Alpha {}\n',
      'Sources/CoreKit/Client.swift': 'public struct HTTPClient {}\n',
      'Sources/AppFeature/Screen.swift': 'import CoreKit\n',
      'Tests/CoreKitTests/ClientTests.swift': '@testable import CoreKit\n',
    });

    const map = ProjectMapSchema.parse(
      await buildProjectMap({
        root: '/work/polyglot-workspace',
        commit: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        commitTime: '2026-10-02T00:00:00.000Z',
        git: 'git version 2.45.0',
        blobs,
        submodules: [],
        read,
      }),
    );

    const edgeSet = new Set(map.edges.map((e) => `${e.from} -[${e.kind}]-> ${e.to}`));

    // 1. Rust sibling workspace crate resolves to `crates/my-core/src/lib.rs` (NOT external!)
    expect(
      edgeSet.has('file:crates/my-app/src/main.rs -[imports]-> file:crates/my-core/src/lib.rs'),
    ).toBe(true);
    expect(
      edgeSet.has(
        'module:Cargo.toml:crates/my-app -[depends-on]-> module:Cargo.toml:crates/my-core',
      ),
    ).toBe(true);
    expect(map.nodes.some((n) => n.kind === 'external-package' && n.name === 'my_core')).toBe(
      false,
    );

    // 2. Go package import resolves to ALL non-test `.go` files in `pkg/auth` (both alpha.go AND token.go!)
    expect(edgeSet.has('file:cmd/api/main.go -[imports]-> file:pkg/auth/alpha.go')).toBe(true);
    expect(edgeSet.has('file:cmd/api/main.go -[imports]-> file:pkg/auth/token.go')).toBe(true);
    expect(edgeSet.has('file:cmd/api/main.go -[imports]-> file:pkg/auth/token_test.go')).toBe(
      false,
    );

    // Verify editing `pkg/auth/token.go` (not `[0]` `alpha.go`!) surfaces `cmd/api/main.go` as a symbol-impacted caller!
    const linkedGo = linkExecution({
      sessionId: 'claude-code:go-token',
      generatedAt: '2026-10-02T12:00:00.000Z',
      anchors: { atStart: null, atLatestTurnEnd: null },
      files: [
        {
          path: '/work/polyglot-workspace/pkg/auth/token.go',
          location: { root: '/work/polyglot-workspace', path: 'pkg/auth/token.go' },
          hunkLines: [
            '@@ -1,2 +1,2 @@ func VerifyToken() bool {',
            '-func VerifyToken() bool { return true }',
            '+func VerifyToken() bool { return false }',
          ],
        },
      ],
      repositories: new Map([
        [
          '/work/polyglot-workspace',
          { status: 'mapped', commit: 'a'.repeat(40), chosen: 'latest-turn-end', map },
        ],
      ]),
    });
    expect(linkedGo.files[0]?.surfaceChanged).toBe('exports-touched');
    expect(linkedGo.files[0]?.neighbours.find((n) => n.path === 'cmd/api/main.go')).toMatchObject({
      direction: 'imported-by',
      impactKind: 'symbol-impacted',
      importedSymbols: ['VerifyToken'],
    });

    // 3. Swift cross-target `import CoreKit` links to both `Alpha.swift` and `Client.swift` (not just `[0]`)
    expect(
      edgeSet.has(
        'file:Sources/AppFeature/Screen.swift -[imports]-> file:Sources/CoreKit/Alpha.swift',
      ),
    ).toBe(true);
    expect(
      edgeSet.has(
        'file:Sources/AppFeature/Screen.swift -[imports]-> file:Sources/CoreKit/Client.swift',
      ),
    ).toBe(true);
    expect(
      edgeSet.has(
        'module:Package.swift:.:AppFeature -[depends-on]-> module:Package.swift:.:CoreKit',
      ),
    ).toBe(true);

    // 4. Polyglot TEST_RULES mark Go, Python, Rust, and Swift test files as `role: 'test'`
    const testPaths = new Set(
      map.nodes
        .filter((n) => n.kind === 'file' && n.role?.value === 'test')
        .map((n) => (n.kind === 'file' ? n.path : '')),
    );
    expect(testPaths).toEqual(
      new Set([
        'crates/my-core/tests/integration.rs',
        'pkg/auth/token_test.go',
        'src/test_service.py',
        'src/service_test.py',
        'Tests/CoreKitTests/ClientTests.swift',
      ]),
    );
  });
});
