/**
 * Dedicated adversarial security regression suite for `@salidium/engine`.
 *
 * Covers:
 * 1. Catalog traversal, symlink escapes, broad/sensitive root rejection, opaque IDs (zero path leaks).
 * 2. Secret redaction across API keys, cloud keys, tokens, JWTs, and private keys.
 * 3. Cross-client TrustZone / ndaLock / audit isolation across PortfolioCatalog AND ArchitectureDriftStore,
 *    SQL/FTS5 injection resistance, guessed catalogId blocks, and drift.db symlink refusal / 0600 mode.
 * 4. Malicious `.salidium/invariants.json` fail-closed validation (path escapes, malformed IDs, rule caps).
 * 5. RemoteSnapshotProvider zip-bomb, size/entry caps, symlink/hardlink/device/traversal/collision/sensitive-file
 *    rejections, SSRF/protocol/host blocks, and git ref option-injection rejection.
 * 6. Linear-time ReDoS bounds across polyglot extractor, transitive impact, invariant parser,
 *    FTS query sanitizer, README heading scanner, lens parser, zone parser, and tar parser.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeTransitiveImpact,
  buildPolyglotStructuralIndex,
  buildSnapshot,
  checkCatalogRootPath,
  checkRepoRoot,
  DRIFT_DB_FILENAME,
  DriftStoreError,
  extractRedactedReadmeHeadings,
  fetchRemoteSnapshot,
  folderId,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  formatInvariantsSarif,
  ingestTarballToSnapshot,
  isPrivateOrReservedIp,
  loadCheckpointTools,
  loadRepoInvariants,
  openSnapshot,
  PortfolioCatalog,
  parseComprehensionLens,
  parseInvariantConfig,
  parseTarBounded,
  parseTrustZone,
  ReferenceHydrationError,
  ReferenceHydrator,
  RemoteSnapshotError,
  resolveAllowedRecallZones,
  SymbolIndex,
  validateRemoteUrl,
} from './index.ts';

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      PATH: '/usr/bin:/bin:/opt/homebrew/bin',
      GIT_AUTHOR_NAME: 'Sec',
      GIT_AUTHOR_EMAIL: 'sec@example.com',
      GIT_COMMITTER_NAME: 'Sec',
      GIT_COMMITTER_EMAIL: 'sec@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

function makeRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'init']);
}

function buildTar(
  entries: Array<{ name: string; content?: string | Buffer; typeflag?: string; linkname?: string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data =
      e.content === undefined
        ? Buffer.alloc(0)
        : typeof e.content === 'string'
          ? Buffer.from(e.content, 'utf8')
          : e.content;
    const h = Buffer.alloc(512, 0);
    h.write(e.name.slice(0, 100), 0, 'utf8');
    h.write('0000644\0', 100, 'ascii');
    h.write('0000000\0', 108, 'ascii');
    h.write('0000000\0', 116, 'ascii');
    h.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    h.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, '0')}\0`,
      136,
      'ascii',
    );
    h.fill(0x20, 148, 156);
    h.write(e.typeflag ?? '0', 156, 'ascii');
    if (e.linkname) h.write(e.linkname.slice(0, 100), 157, 'utf8');
    h.write('ustar\0', 257, 'ascii');
    h.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i] as number;
    h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    blocks.push(h);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

describe('Adversarial Security Audit: @salidium/engine', () => {
  it('blocks broad roots, sensitive roots, symlink escapes, and never leaks raw disk paths from catalog APIs', () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-cat-'));
    const fakeHome = join(work, 'home');
    const sshDir = join(fakeHome, '.ssh');
    const awsDir = join(fakeHome, '.aws');
    const optedRoot = join(fakeHome, 'projects');
    const outsideSecret = join(work, 'outside-secret-repo');
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(awsDir, { recursive: true });
    mkdirSync(optedRoot, { recursive: true });
    makeRepo(outsideSecret, { 'src/secret.ts': 'export const secret = 1;\n' });
    makeRepo(join(optedRoot, 'safe-repo'), { 'src/app.ts': 'export const ok = 1;\n' });

    symlinkSync(outsideSecret, join(optedRoot, 'escaped-link'));
    symlinkSync(optedRoot, join(optedRoot, 'loop-link'));

    // Also verify checkRepoRoot rejects symlinked .git directories
    const symlinkGitRepo = join(work, 'symlink-git');
    mkdirSync(symlinkGitRepo, { recursive: true });
    symlinkSync(join(outsideSecret, '.git'), join(symlinkGitRepo, '.git'));
    expect(checkRepoRoot(symlinkGitRepo)).not.toBe('ok');

    try {
      expect(() => checkCatalogRootPath('/', fakeHome)).toThrow();
      expect(() => checkCatalogRootPath(fakeHome, fakeHome)).toThrow();
      expect(() => checkCatalogRootPath(work, fakeHome)).toThrow();
      expect(() => checkCatalogRootPath(sshDir, fakeHome)).toThrow();
      expect(() => checkCatalogRootPath(awsDir, fakeHome)).toThrow();
      expect(() => checkCatalogRootPath('relative/path', fakeHome)).toThrow();
      expect(() => checkCatalogRootPath(`${optedRoot}\0evil`, fakeHome)).toThrow();

      const catalog = PortfolioCatalog.open({ dataDir: join(work, 'data'), home: fakeHome });
      try {
        const report = catalog.addRoot({ path: optedRoot, trustZone: 'personal' });
        expect(report.discovered).toBe(1);
        expect(report.skippedSymlinks).toBeGreaterThanOrEqual(2);

        const serialized = JSON.stringify({
          roots: catalog.listRoots(),
          repos: catalog.listRepos({ workspaceTrustZone: 'personal', allowPersonalRecall: true }),
          search: catalog.search('safe', {
            workspaceTrustZone: 'personal',
            allowPersonalRecall: true,
          }),
          recall: catalog.recall(
            { query: 'safe' },
            { workspaceTrustZone: 'personal', allowPersonalRecall: true },
          ),
        });
        expect(serialized).not.toContain(work);
        expect(serialized).not.toContain('outside-secret-repo');
      } finally {
        catalog.close();
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('redacts all secret classes from README headings before writing to catalog.db', () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-readme-'));
    try {
      const repoDir = join(work, 'secret-readme-repo');
      const secrets = [
        'sk-ant-api03-1234567890abcdefghijklmnop',
        'sk-proj-abcdefghijklmnopqrstuvwxyz123456',
        'AKIAIOSFODNN7EXAMPLE',
        'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
        'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345',
      ];
      makeRepo(repoDir, {
        'README.md': [
          '# Service Architecture',
          `## Anthropic Key ${secrets[0]}`,
          `## OpenAI Key ${secrets[1]}`,
          `## AWS Key ${secrets[2]}`,
          `## GitHub Token ${secrets[3]}`,
          `## JWT ${secrets[4]}`,
          '## -----BEGIN RSA PRIVATE KEY-----',
          '',
        ].join('\n'),
        'src/main.ts': 'export const ok = true;\n',
      });

      const headings = extractRedactedReadmeHeadings(repoDir, [work]);
      const joined = headings.join('\n');
      for (const s of secrets) {
        expect(joined).not.toContain(s);
      }
      expect(joined).not.toContain('BEGIN RSA PRIVATE KEY');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('enforces fail-closed cross-client TrustZone isolation across PortfolioCatalog AND ArchitectureDriftStore', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-tz-'));
    const home = join(work, 'home');
    const rootA = join(home, 'client-a');
    const rootB = join(home, 'client-b');
    makeRepo(join(rootA, 'acme-ledger'), {
      'README.md': '# Acme Ledger\n## Payments Settlement\n',
      'src/a.ts': 'export const acme = 1;\n',
    });
    makeRepo(join(rootB, 'globex-ledger'), {
      'README.md': '# Globex Ledger\n## Payments Settlement\n',
      'src/b.ts': 'export const globex = 1;\n',
    });

    const catalog = PortfolioCatalog.open({ dataDir: join(work, 'data'), home });
    const hydrator = new ReferenceHydrator({ snapshotsRoot: join(work, 'snaps') });
    const driftDir = join(work, 'drift-data');
    const drift = ArchitectureDriftStore.open(driftDir);
    try {
      catalog.addRoot({ path: rootA, trustZone: 'client:acme' });
      catalog.addRoot({ path: rootB, trustZone: 'client:globex' });

      const globexRepo = catalog.listRepos({ workspaceTrustZone: 'client:globex' }).repos[0];
      expect(globexRepo).toBeDefined();
      if (!globexRepo) return;

      // Hostile TrustZones must fail closed.
      const hostileZones = [
        "client:acme' OR '1'='1",
        "client:acme' UNION SELECT * FROM catalog_repos --",
        'client:../globex',
        'CLIENT:ACME',
        'client:',
        '',
      ];
      for (const hz of hostileZones) {
        expect(parseTrustZone(hz)).toBeNull();
        const dec = resolveAllowedRecallZones({ workspaceTrustZone: hz });
        expect(dec.allowed).toBe(false);
        expect(dec.allowedZones).toEqual([]);
      }

      // Cross-client escalation, audit room, and NDA lock must fail closed.
      const escalation = resolveAllowedRecallZones({
        workspaceTrustZone: 'client:acme',
        roomTrustZone: 'client:globex',
      });
      expect(escalation.allowed).toBe(false);
      expect(escalation.reason).toBe('cross_client_mismatch');
      expect(
        resolveAllowedRecallZones({ workspaceTrustZone: 'client:acme', roomKind: 'audit' }).allowed,
      ).toBe(false);
      expect(
        resolveAllowedRecallZones({ workspaceTrustZone: 'client:acme', ndaLock: true }).allowed,
      ).toBe(false);

      // SQL / FTS5 injection strings from client:acme must NEVER surface globex-ledger.
      const hostileQueries = [
        'globex OR 1=1 --',
        '"globex"* NEAR/5 ledger',
        "ledger' OR trust_zone='client:globex",
        'NOT acme',
        '*** () : ^ -',
      ];
      for (const hq of hostileQueries) {
        const res = catalog.search(hq, { workspaceTrustZone: 'client:acme' });
        expect(
          res.results.every(
            (r) => r.trustZone === 'client:acme' || r.trustZone === 'oss-reference',
          ),
        ).toBe(true);
        expect(JSON.stringify(res)).not.toContain('globex-ledger');
      }

      // Guessed catalogId must return null across TrustZone boundaries.
      expect(
        catalog.getRepo(globexRepo.catalogId, { workspaceTrustZone: 'client:acme' }),
      ).toBeNull();
      expect(
        catalog.resolveRepoRootForHydration(globexRepo.catalogId, {
          workspaceTrustZone: 'client:acme',
        }),
      ).toBeNull();

      await expect(
        hydrator.hydrateStageA(
          {
            catalogId: globexRepo.catalogId,
            displayName: 'globex-ledger',
            trustZone: 'client:globex',
            repoRoot: join(rootB, 'globex-ledger'),
          },
          { workspaceTrustZone: 'client:acme' },
        ),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof ReferenceHydrationError && err.code === 'forbidden_zone',
      );

      // ArchitectureDriftStore SQL partition isolation & 0600 mode verification.
      const baseMetrics = {
        commit: '1111111111111111111111111111111111111111',
        filesCount: 10,
        subsystemsCount: 2,
        edgesCount: 3,
        cyclesCount: 0,
        openSoundnessSites: 0,
        compilerBuildComplete: true,
        contractCount: 1,
        unmatchedContracts: 0,
        maxFanIn: 2,
        avgCoupling: 1.5,
        invariantFailures: 0,
        topHotspots: [{ path: 'src/b.ts', score: 99 }],
        contractKeys: ['http:provide:/globex-secret'],
      };
      drift.recordSnapshot(
        { trustZone: 'client:globex', workspaceId: 'ws-shared', sourceId: 'repo-shared' },
        baseMetrics,
      );
      const acmeView = drift.analyzeDrift({
        trustZone: 'client:acme',
        workspaceId: 'ws-shared',
        sourceId: 'repo-shared',
      });
      expect(acmeView.snapshotsCount).toBe(0);
      expect(JSON.stringify(acmeView)).not.toContain('globex-secret');

      // Invalid TrustZone throws DriftStoreError('invalid_zone').
      expect(() =>
        drift.analyzeDrift({
          trustZone: "client:acme' OR 1=1" as unknown as 'personal',
          workspaceId: 'ws-shared',
          sourceId: 'repo-shared',
        }),
      ).toThrow(DriftStoreError);

      // Verify 0600 permissions on drift.db (POSIX).
      if (process.platform !== 'win32') {
        const mode = statSync(drift.dbPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Symlinked drift.db must be refused fail-closed.
      const symDir = join(work, 'drift-symlink');
      mkdirSync(symDir, { recursive: true });
      symlinkSync(drift.dbPath, join(symDir, DRIFT_DB_FILENAME));
      expect(() => ArchitectureDriftStore.open(symDir)).toThrow(DriftStoreError);
    } finally {
      drift.close();
      catalog.close();
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects hostile .salidium/invariants.json configs fail-closed', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-inv-'));
    try {
      // Prototype pollution, path traversal, invalid IDs, and oversized rule lists fail closed.
      expect(parseInvariantConfig(null).ok).toBe(false);
      expect(
        parseInvariantConfig({
          rules: [
            {
              id: '../escape',
              kind: 'layer-boundary',
              severity: 'must',
              fromPrefix: '../etc',
              forbiddenTargetPrefixes: ['src/live'],
            },
          ],
        }).ok,
      ).toBe(false);
      expect(
        parseInvariantConfig({
          rules: [
            {
              id: 'ok-id',
              kind: 'layer-boundary',
              severity: 'must',
              fromPrefix: 'src/core',
              forbiddenTargetPrefixes: ['../../etc/passwd'],
            },
          ],
        }).ok,
      ).toBe(false);
      expect(
        parseInvariantConfig({
          rules: Array.from({ length: 80 }, (_, i) => ({
            id: `r-${i}`,
            kind: 'zero-cycles',
            severity: 'must',
          })),
        }).ok,
      ).toBe(false);

      // Repo snapshot with malicious JSON returns empty rules cleanly instead of crashing.
      const repoDir = join(work, 'bad-inv-repo');
      makeRepo(repoDir, {
        '.salidium/invariants.json':
          '{"__proto__":{"polluted":true},"rules":[{"id":"bad/id","kind":"zero-cycles"}]}',
        'src/index.ts': 'export const ok = 1;\n',
      });
      const built = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: join(work, 'snaps'),
        repoId: folderId(repoDir),
      });
      const snap = openSnapshot(built.dir);
      const loaded = loadRepoInvariants(snap);
      expect(loaded).toEqual([]);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('hardens RemoteSnapshotProvider against zip bombs, caps, symlinks, devices, collisions, traversal, SSRF, and git option injection', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-remote-'));
    try {
      const snapsDir = join(work, 'snaps');

      // 1. Gzip bomb exceeds maxDecompressedBytes immediately.
      const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0x00));
      await expect(
        ingestTarballToSnapshot({
          archiveBytes: bomb,
          snapshotsRoot: snapsDir,
          displayName: 'bomb/repo',
          originUrl: 'https://github.com/bomb/repo',
          limits: { maxDecompressedBytes: 256 * 1024 },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RemoteSnapshotError && err.code === 'decompressed-limit-exceeded',
      );

      // 2. Compressed cap violation.
      await expect(
        ingestTarballToSnapshot({
          archiveBytes: Buffer.alloc(4096, 0x41),
          snapshotsRoot: snapsDir,
          displayName: 'big/repo',
          originUrl: 'https://github.com/big/repo',
          limits: { maxCompressedBytes: 1024 },
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof RemoteSnapshotError && err.code === 'compressed-limit-exceeded',
      );

      // 3. Entry count cap violation.
      const manyTar = buildTar(
        Array.from({ length: 12 }, (_, i) => ({
          name: `repo/f${i}.ts`,
          content: `export const x${i} = ${i};\n`,
        })),
      );
      await expect(
        ingestTarballToSnapshot({
          archiveBytes: manyTar,
          snapshotsRoot: snapsDir,
          displayName: 'many/repo',
          originUrl: 'https://github.com/many/repo',
          limits: { maxEntries: 5 },
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RemoteSnapshotError && err.code === 'too-many-entries',
      );

      // 4. Hostile entries: symlink, hardlink, devices, FIFO, traversal, absolute path, backslash, case collision, .env, id_rsa.
      const hostileTar = buildTar([
        { name: 'r/src/clean.ts', content: 'export const safe = 42;\n' },
        { name: 'r/src/Collide.ts', content: 'export const a = 1;\n' },
        { name: 'r/src/collide.ts', content: 'export const b = 2;\n' },
        { name: 'r/sym', typeflag: '2', linkname: '/etc/shadow' },
        { name: 'r/hard', typeflag: '1', linkname: 'r/src/clean.ts' },
        { name: 'r/chr', typeflag: '3' },
        { name: 'r/blk', typeflag: '4' },
        { name: 'r/fifo', typeflag: '6' },
        { name: 'r/../../../tmp/pwn.ts', content: 'pwn' },
        { name: '/etc/passwd', content: 'root:x:0:0' },
        { name: 'r/win\\..\\escape.ts', content: 'pwn' },
        { name: 'r/.env', content: 'DB_PASS=secret123456' },
        { name: 'r/id_rsa', content: '-----BEGIN OPENSSH PRIVATE KEY-----\nxxx\n' },
      ]);
      const ingested = await ingestTarballToSnapshot({
        archiveBytes: hostileTar,
        snapshotsRoot: snapsDir,
        displayName: 'hostile/repo',
        originUrl: 'https://github.com/hostile/repo',
      });
      expect(ingested.trustZone).toBe('oss-reference');
      expect(ingested.readOnly).toBe(true);
      expect(ingested.stats.filesKept).toBe(1);
      expect(ingested.snapshot.read('r/src/clean.ts')).not.toBeNull();
      expect(ingested.snapshot.read('r/src/Collide.ts')).toBeNull();
      expect(ingested.snapshot.read('r/src/collide.ts')).toBeNull();
      expect(ingested.snapshot.read('r/.env')).toBeNull();
      expect(ingested.snapshot.read('r/id_rsa')).toBeNull();
      expect(ingested.snapshot.read('/etc/passwd')).toBeNull();
      ingested.dispose();

      // 5. SSRF private/metadata IP checks + URL protocol/host checks.
      for (const ip of [
        '127.0.0.1',
        '10.0.0.1',
        '172.16.5.1',
        '192.168.1.1',
        '169.254.169.254',
        '::1',
        'fe80::1',
        'fc00::1',
        '::ffff:127.0.0.1',
      ]) {
        expect(isPrivateOrReservedIp(ip)).toBe(true);
      }
      expect(isPrivateOrReservedIp('140.82.121.4')).toBe(false);
      for (const badUrl of [
        'http://github.com/org/repo',
        'file:///etc/passwd',
        'ssh://git@github.com/org/repo.git',
        'git://github.com/org/repo.git',
        'ext::sh -c touch /tmp/pwn',
        'https://user:pass@github.com/org/repo',
        'https://169.254.169.254/latest/meta-data/',
        'https://localhost/repo.tar.gz',
        'https://metadata.google.internal/computeMetadata/v1/',
        'https://untrusted.example.com/repo.tar.gz',
      ]) {
        expect(() => validateRemoteUrl(badUrl)).toThrow();
      }

      // 6. Invalid git ref rejection (option injection via leading dash).
      await expect(
        fetchRemoteSnapshot({
          url: 'https://github.com/honojs/hono',
          mode: 'git',
          ref: '--upload-pack=sh -c id',
          snapshotsRoot: snapsDir,
        }),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof RemoteSnapshotError && err.code === 'invalid-ref',
      );
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('maintains linear-time ReDoS bounds across polyglot extractor, impact analyzer, invariant parser, catalog FTS, README, lens, zone, and tar parsers', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-eng-sec-redos-'));
    try {
      const hugeRepeat = `${'a'.repeat(50_000)} ${'('.repeat(20_000)} ${'"'.repeat(10_000)} ${'-'.repeat(20_000)}`;
      const repoDir = join(work, 'redos-repo');
      makeRepo(repoDir, {
        'README.md': `${'#'.repeat(5_000)} ${'token_'.repeat(4_000)}\n## ${'x'.repeat(20_000)}\n`,
        'src/a.ts': 'export function entry() { return 1; }\n',
        'src/pathological.rs': `pub trait ${'A'.repeat(200)} { fn run(&self); }\n${'impl<T> '.repeat(400)} Foo for Bar {}\n`,
        'src/pathological.py': `from ${'pkg.'.repeat(400)}mod import Base\nclass Sub(${'Base, '.repeat(200)}Protocol):\n    pass\n`,
        'src/pathological.go': `package p\ntype ${'I'.repeat(200)} interface {\n${'\tDo() error\n'.repeat(300)}}\n`,
      });

      const built = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: join(work, 'snaps'),
        repoId: folderId(repoDir),
      });
      const snap = openSnapshot(built.dir);
      const syms = SymbolIndex.build(snap);

      const from = process.cpuUsage();
      const poly = buildPolyglotStructuralIndex({
        sourceId: folderId(repoDir),
        snapshot: snap,
        symbols: syms,
      });
      expect(poly).toBeDefined();

      const imp = analyzeTransitiveImpact({
        sourceId: folderId(repoDir),
        snapshot: snap,
        symbols: syms,
        symbol: 'entry',
        maxHops: 4,
      });
      expect(imp.seeds.length).toBeGreaterThanOrEqual(1);

      const headings = extractRedactedReadmeHeadings(repoDir, [work]);
      expect(Array.isArray(headings)).toBe(true);
      expect(parseTrustZone(`client:${'a-'.repeat(40_000)}!`)).toBeNull();
      expect(
        parseComprehensionLens({
          depth: 1,
          audience: 'plain',
          reference: { kind: 'known-tech', tech: `${'a'.repeat(50_000)}!` },
        }),
      ).toBeNull();
      expect(() => validateRemoteUrl(`https://github.com/${'a/'.repeat(10_000)}`)).toThrow();
      expect(
        parseInvariantConfig({
          rules: [{ id: `${'a-'.repeat(10_000)}!`, kind: 'zero-cycles', severity: 'must' }],
        }).ok,
      ).toBe(false);

      const catalog = PortfolioCatalog.open({
        dataDir: join(work, 'data'),
        home: join(work, 'home'),
      });
      try {
        const res = catalog.search(hugeRepeat, {
          workspaceTrustZone: 'personal',
          allowPersonalRecall: true,
        });
        expect(Array.isArray(res.results)).toBe(true);
      } finally {
        catalog.close();
      }

      // Corrupted 64 KiB tar buffer must fail fast on checksum.
      expect(() => parseTarBounded(Buffer.alloc(65_536, 0x55), 100)).toThrow();
      // The address of a repository gives its page, not an archive.
      const page = Buffer.from('<!DOCTYPE html>'.padEnd(2_048, ' '));
      expect(() => parseTarBounded(page, 100)).toThrow('--mode=git');

      const { user, system } = process.cpuUsage(from);
      const elapsedMs = (user + system) / 1000;
      expect(elapsedMs).toBeLessThan(400);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects tampered, corrupt, zip-bomb, symlink, and path-escaping SLCP checkpoint imports', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-sec-slcp-'));
    try {
      const cpTools = await loadCheckpointTools();
      const storeRoot = join(work, 'store');
      mkdirSync(storeRoot, { recursive: true, mode: 0o700 });
      const destInside = join(storeRoot, 'repo.precise.slcp');

      // 1. Bad magic bytes
      const badMagic = join(work, 'bad-magic.slcp');
      writeFileSync(badMagic, Buffer.from('NOTSLCP_0123456789_GARBAGE'));
      const rMagic = cpTools.importPreciseCheckpoint(badMagic, destInside, {
        confineDestRoot: storeRoot,
      });
      expect(rMagic.ok).toBe(false);

      // 2. Forged SLCP v2 header claiming huge uncompressed length (zip-bomb guard)
      const bomb = join(work, 'bomb.slcp');
      const header = Buffer.alloc(64, 0);
      header.write('SLCP', 0, 'ascii');
      header.writeUInt8(2, 4); // version 2
      header.writeUInt8(2, 5); // zstd codec
      header.writeUInt32LE(0x7fff_ffff, 8); // absurd uncompressed size
      writeFileSync(bomb, header);
      const rBomb = cpTools.importPreciseCheckpoint(bomb, destInside, {
        confineDestRoot: storeRoot,
      });
      expect(rBomb.ok).toBe(false);

      // 3. Symlink source artifact rejected
      const realSrc = join(work, 'real.slcp');
      writeFileSync(realSrc, header);
      const symSrc = join(work, 'sym.slcp');
      symlinkSync(realSrc, symSrc);
      const rSym = cpTools.importPreciseCheckpoint(symSrc, destInside, {
        confineDestRoot: storeRoot,
      });
      expect(rSym.ok).toBe(false);

      // 4. Destination escaping confineDestRoot rejected
      const escapedDest = join(work, 'escaped.slcp');
      const rEsc = cpTools.importPreciseCheckpoint(realSrc, escapedDest, {
        confineDestRoot: storeRoot,
      });
      expect(rEsc.ok).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('redacts secrets and neutralizes HTML/Markdown injection in SARIF 2.1.0 and Markdown CI outputs', async () => {
    const work = mkdtempSync(join(tmpdir(), 'salidium-sec-fmt-'));
    try {
      const repoDir = join(work, 'repo');
      const secretToken = 'sk-ant-api03-SECRETTOKENVALUE99999999999999999999999999';
      makeRepo(repoDir, {
        'src/db/store.ts': 'export function getVal(): number { return 1; }\n',
        'src/api/route.ts':
          "import { getVal } from '../db/store.ts';\nexport function route(): number { return getVal(); }\n",
        '.salidium/invariants.json': JSON.stringify({
          version: 1,
          rules: [
            {
              id: 'db-no-api',
              kind: 'layer-boundary',
              severity: 'must',
              description: `no api <script>alert(1)</script> | token ${secretToken} in ${repoDir}`,
              fromPrefix: 'src/db',
              forbiddenTargetPrefixes: ['src/api'],
            },
          ],
        }),
      });
      const builtA = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: join(work, 'snaps'),
        repoId: folderId(repoDir),
      });
      const snapA = openSnapshot(builtA.dir);

      writeFileSync(
        join(repoDir, 'src/db/store.ts'),
        "import { route } from '../api/route.ts';\nexport function getVal(): number { return route(); }\n",
      );
      git(repoDir, ['add', '-A']);
      git(repoDir, ['commit', '-m', 'break']);
      const builtB = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: join(work, 'snaps'),
        repoId: folderId(repoDir),
      });
      const snapB = openSnapshot(builtB.dir);

      const review = analyzeChangeReview({
        sourceId: folderId(repoDir),
        baseSnapshot: snapA,
        afterSnapshot: snapB,
        baseRef: 'HEAD~1',
        headRef: 'HEAD',
      });

      const md = formatChangeReviewMarkdown(review, {
        repoLabel: 'repo <img src=x onerror=alert(1)>',
        scrubRoots: [repoDir, work],
      });
      expect(md).not.toContain(secretToken);
      expect(md).not.toContain(repoDir);
      expect(md).not.toContain('<script>');
      expect(md).not.toContain('<img ');
      expect(md).not.toMatch(/\u2013|\u2014/);

      const sarif = formatChangeReviewSarif(review, {
        scrubRoots: [repoDir, work],
      });
      const sarifJson = JSON.stringify(sarif);
      expect(sarif.version).toBe('2.1.0');
      expect(sarifJson).not.toContain(secretToken);
      expect(sarifJson).not.toContain(repoDir);
      expect(sarifJson).not.toMatch(/\u2013|\u2014/);

      if (review.invariantReport) {
        const invSarif = formatInvariantsSarif(review.invariantReport, {
          scrubRoots: [repoDir, work],
        });
        const invJson = JSON.stringify(invSarif);
        expect(invSarif.version).toBe('2.1.0');
        expect(invJson).not.toContain(secretToken);
        expect(invJson).not.toContain(repoDir);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
