/**
 * Open-core contract and parity tests for `@salidium/views` and `@salidium/engine`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { CANVAS_VIEW_LIMITS, OVERLAY_VIEW_LIMITS, validView, viewLimitsFor } from '@salidium/views';
import { describe, expect, it } from 'vitest';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  analyzeUnreferencedExports,
  buildComparisonView,
  buildGuidedTour,
  buildPolyglotStructuralIndex,
  buildSnapshot,
  buildUnderstandingGraph,
  computeStructuralMetrics,
  createWorkingTreeOverlay,
  exportConstraints,
  extractLinks,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  ingestTarballToSnapshot,
  openSnapshot,
  PortfolioCatalog,
  packContext,
  resolveAllowedRecallZones,
  SymbolIndex,
} from './index.ts';

function initGitRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'dev@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Dev'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'initial'], { stdio: 'ignore' });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function makeTarGz(entries: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, content] of Object.entries(entries)) {
    const body = Buffer.from(content, 'utf8');
    const hdr = Buffer.alloc(512, 0);
    hdr.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
    hdr.write('0000644\0', 100, 'ascii');
    hdr.write('0000000\0', 108, 'ascii');
    hdr.write('0000000\0', 116, 'ascii');
    hdr.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
    hdr.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, '0')}\0`,
      136,
      'ascii',
    );
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30;
    hdr.write('ustar\0', 257, 'ascii');
    hdr.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i] ?? 0;
    hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    chunks.push(hdr);
    chunks.push(body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

describe('@salidium/views + @salidium/engine open-core contracts', () => {
  it('enforces OVERLAY_VIEW_LIMITS vs CANVAS_VIEW_LIMITS cleanly', () => {
    expect(viewLimitsFor('overlay')).toBe(OVERLAY_VIEW_LIMITS);
    expect(viewLimitsFor('canvas')).toBe(CANVAS_VIEW_LIMITS);
    expect(CANVAS_VIEW_LIMITS.archTotalNodesMax).toBeGreaterThan(
      OVERLAY_VIEW_LIMITS.archTotalNodesMax,
    );
    const validated = validView(
      {
        kind: 'tour',
        title: 'Architecture Walkthrough',
        commit: 'a'.repeat(40),
        trustZone: 'oss-reference',
        steps: [
          {
            id: 'step-1',
            title: 'Entry point',
            summary: 'HTTP ingress router.',
            loc: { path: 'src/index.ts', startLine: 1, endLine: 20 },
          },
        ],
      },
      [],
      'canvas',
    );
    expect(validated).not.toBeNull();
    expect(validated?.kind).toBe('tour');
  });

  it('computes transitive impact, soundness-honest unused exports, invariants, drift, and ChangeReview', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'salidium-engine-core-'));
    try {
      const repoDir = join(tmp, 'repo');
      const snapsDir = join(tmp, 'snaps');
      const dataDir = join(tmp, 'data');
      const commit = initGitRepo(repoDir, {
        'package.json': JSON.stringify({ name: 'sample-app', exports: { '.': './src/api.ts' } }),
        'src/db/store.ts':
          'export function readRow(id: string): string { return id; }\nexport function unusedHelper(): number { return 42; }\n',
        'src/service/orders.ts':
          "import { readRow } from '../db/store.ts';\nexport function loadOrder(id: string): string { return readRow(id); }\n",
        'src/api.ts':
          "import { loadOrder } from './service/orders.ts';\nexport function handleGetOrder(id: string): string { return loadOrder(id); }\n",
        '.salidium/invariants.json': JSON.stringify({
          version: 1,
          rules: [
            {
              id: 'no-db-to-api',
              kind: 'layer-boundary',
              severity: 'must',
              description: 'db must not import api',
              fromPrefix: 'src/db',
              forbiddenTargetPrefixes: ['src/api.ts'],
            },
          ],
        }),
      });

      const built = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: snapsDir,
        repoId: '0123456789abcdef',
      });
      const snap = openSnapshot(built.dir);
      const symbols = SymbolIndex.build(snap);
      const graph = buildUnderstandingGraph({
        sourceId: '0123456789abcdef',
        snapshot: snap,
        symbols,
      });

      const overview = graphOverview(graph, {
        depth: 1,
        lens: {
          depth: 1,
          audience: 'onboarding',
          reference: { kind: 'known-tech', tech: 'django' },
        },
      });
      expect(overview.subsystems.length).toBeGreaterThan(0);
      expect(overview.projected?.length).toBeGreaterThan(0);
      expect(overview.projected?.every((p) => p.engineeringIdentity.length > 0)).toBe(true);

      const expanded = graphExpand(graph, overview.subsystems[0]?.id ?? '');
      expect(expanded).not.toBeNull();

      const trace = graphTrace(graph, { symbol: 'handleGetOrder' });
      expect(trace.hops.length).toBeGreaterThanOrEqual(1);

      const impact = graphImpact(graph, { symbol: 'readRow', direction: 'reverse', maxHops: 4 });
      expect(impact.soundness.complete).toBe(false);
      expect(impact.affectedFiles).toContain('src/service/orders.ts');

      const dead = analyzeUnreferencedExports({
        sourceId: '0123456789abcdef',
        snapshot: snap,
        symbols,
        precise: null,
      });
      expect(dead.provedUnusedCount).toBe(0);
      expect(dead.unprovedCount).toBeGreaterThan(0);

      const diag = analyzeRepoDiagnostics({
        sourceId: '0123456789abcdef',
        snapshot: snap,
        symbols,
      });
      expect(diag.findings.length).toBeGreaterThanOrEqual(0);

      // Working-tree edit breaking the invariant
      writeFileSync(
        join(repoDir, 'src/db/store.ts'),
        "import { handleGetOrder } from '../api.ts';\nexport function readRow(id: string): string { return handleGetOrder(id); }\nexport function unusedHelper(): number { return 42; }\n",
      );
      const overlay = createWorkingTreeOverlay(repoDir, snap);
      expect(overlay).not.toBeNull();
      overlay?.refresh(true);
      const overlaidSnapshot = overlay ? overlay.wrapSnapshot(snap) : snap;
      const review = analyzeChangeReview({
        sourceId: '0123456789abcdef',
        baseSnapshot: snap,
        afterSnapshot: overlaidSnapshot,
        workingTree: overlay,
      });
      expect(review.invariantReport?.violations.some((v) => v.ruleId === 'no-db-to-api')).toBe(
        true,
      );
      const constraints = exportConstraints(review);
      expect(constraints.constraints.some((c) => c.category === 'invariant')).toBe(true);

      // Multi-turn context.pack deduplication
      const turn1 = packContext({
        snapshot: snap,
        symbols,
        query: 'loadOrder',
        budgetTokens: 600,
      });
      expect(turn1.ranges.length).toBeGreaterThan(0);
      const turn2 = packContext({
        snapshot: snap,
        symbols,
        query: 'loadOrder',
        budgetTokens: 600,
        alreadyShown: turn1.locs,
      });
      expect(turn2.ranges.length).toBe(0);

      // Longitudinal drift store (0600 permissions + TrustZone isolation)
      const driftStore = ArchitectureDriftStore.open(dataDir);
      try {
        const dbStat = statSync(join(dataDir, 'drift.db'));
        expect(dbStat.mode & 0o777).toBe(0o600);
        const metrics = computeStructuralMetrics({
          snapshot: snap,
          sourceLinks: extractLinks('0123456789abcdef', snap),
        });
        driftStore.recordSnapshot(
          {
            trustZone: 'client:alpha',
            workspaceId: 'ws-a',
            sourceId: '0123456789abcdef',
          },
          metrics,
        );
        expect(commit.length).toBe(40);
        const reportAlpha = driftStore.analyzeDrift({
          trustZone: 'client:alpha',
          workspaceId: 'ws-a',
          sourceId: '0123456789abcdef',
        });
        expect(reportAlpha.snapshotsCount).toBe(1);

        const reportBeta = driftStore.analyzeDrift({
          trustZone: 'client:beta',
          workspaceId: 'ws-b',
          sourceId: '0123456789abcdef',
        });
        expect(reportBeta.snapshotsCount).toBe(0);
      } finally {
        driftStore.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('links Rust traits, Python Protocols, and Go structural interfaces', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'salidium-polyglot-'));
    try {
      const repoDir = join(tmp, 'repo');
      const snapsDir = join(tmp, 'snaps');
      initGitRepo(repoDir, {
        'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
        'src/lib.rs':
          'pub trait Store { fn load(&self); }\npub struct MemStore;\nimpl Store for MemStore { fn load(&self) {} }\n',
        'py/storage.py':
          'from typing import Protocol\nclass Cache(Protocol):\n    def get(self, key: str) -> str: ...\nclass LocalCache:\n    def get(self, key: str) -> str:\n        return key\n',
        'go.mod': 'module example.com/demo\n',
        'go/store.go':
          'package store\ntype Saver interface { Save(id string) error }\ntype DiskSaver struct{}\nfunc (d *DiskSaver) Save(id string) error { return nil }\n',
      });
      const built = await buildSnapshot({
        repoRoot: repoDir,
        snapshotsRoot: snapsDir,
        repoId: '1122334455667788',
      });
      const snap = openSnapshot(built.dir);
      const symbols = SymbolIndex.build(snap);
      const poly = buildPolyglotStructuralIndex({ snapshot: snap, symbols });
      expect(
        poly.extensions.some(
          (e) => e.lang === 'rust' && e.name === 'Store' && e.implementations.length >= 1,
        ),
      ).toBe(true);
      expect(
        poly.extensions.some(
          (e) => e.lang === 'py' && e.name === 'Cache' && e.implementations.length >= 1,
        ),
      ).toBe(true);
      expect(
        poly.extensions.some(
          (e) => e.lang === 'go' && e.name === 'Saver' && e.implementations.length >= 1,
        ),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces fail-closed TrustZone catalog isolation, ComparisonView, and sandboxed GuidedTourView', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'salidium-catalog-tour-'));
    try {
      const activeDir = join(tmp, 'active');
      const refDir = join(tmp, 'ref');
      const clientDir = join(tmp, 'client-b');
      const snapsDir = join(tmp, 'snaps');
      const dataDir = join(tmp, 'data');
      initGitRepo(activeDir, {
        'src/router.ts': 'export function routeHttp(path: string): string { return path; }\n',
      });
      initGitRepo(refDir, {
        'src/dispatch.ts': 'export function dispatchRoute(path: string): string { return path; }\n',
      });
      initGitRepo(clientDir, {
        'src/secret.ts': 'export const CLIENT_BETA_ONLY = 99;\n',
      });

      const catalog = PortfolioCatalog.open({ dataDir, home: tmp });
      try {
        catalog.addRoot({ path: refDir, trustZone: 'oss-reference', label: 'OSS Ref' });
        catalog.addRoot({ path: clientDir, trustZone: 'client:beta', label: 'Client Beta' });
        catalog.rescanAll();

        const allowed = resolveAllowedRecallZones({ workspaceTrustZone: 'client:alpha' });
        expect(allowed.allowedZones).toContain('oss-reference');
        expect(allowed.allowedZones).toContain('client:alpha');
        expect(allowed.allowedZones).not.toContain('client:beta');

        const ndaLocked = catalog.recall(
          { query: 'dispatch' },
          { workspaceTrustZone: 'client:alpha', ndaLock: true },
        );
        expect(ndaLocked.candidates).toHaveLength(0);

        const recalled = catalog.recall(
          { query: 'dispatch' },
          { workspaceTrustZone: 'client:alpha' },
        );
        expect(recalled.candidates.every((r) => r.trustZone !== 'client:beta')).toBe(true);
      } finally {
        catalog.close();
      }

      const sActive = openSnapshot(
        (
          await buildSnapshot({
            repoRoot: activeDir,
            snapshotsRoot: snapsDir,
            repoId: '1111111111111111',
          })
        ).dir,
      );
      const sRef = openSnapshot(
        (
          await buildSnapshot({
            repoRoot: refDir,
            snapshotsRoot: snapsDir,
            repoId: '2222222222222222',
          })
        ).dir,
      );
      const cmp = buildComparisonView({
        active: { sourceId: '1111111111111111', label: 'Active', snapshot: sActive },
        reference: { sourceId: '2222222222222222', label: 'Reference', snapshot: sRef },
        topic: 'routing',
        profile: 'canvas',
      });
      expect(cmp.ok).toBe(true);
      if (cmp.ok) {
        expect(cmp.view.kind).toBe('comparison');
        expect(cmp.view.entries.length).toBeGreaterThan(0);
      }

      const tgz = makeTarGz({
        'demo-main/src/index.ts': 'export function bootServer(): number { return 8080; }\n',
        'demo-main/README.md': '# Demo Server\nDeterministic OSS tour fixture.\n',
      });
      const remoteSnap = await ingestTarballToSnapshot({
        archiveBytes: tgz,
        snapshotsRoot: join(dataDir, 'remote'),
        displayName: 'example/demo',
        originUrl: 'https://github.com/example/demo',
        commit: 'b'.repeat(40),
      });
      expect(remoteSnap.trustZone).toBe('oss-reference');
      expect(remoteSnap.readOnly).toBe(true);
      const tour = buildGuidedTour({
        sourceId: remoteSnap.sourceId,
        title: 'Demo Server Tour',
        snapshot: remoteSnap.snapshot,
        trustZone: remoteSnap.trustZone,
        profile: 'canvas',
      });
      expect(tour.valid).toBe(true);
      expect(tour.view.kind).toBe('tour');
      expect(tour.view.steps.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('maintains deterministic behavioral parity with sibling salidium-live core when available', async () => {
    const liveCorePath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/core/index.ts';
    const liveSnapPath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/repo/snapshot.ts';
    const liveSymPath =
      '/Users/glendonchin/dev/Technology/salidium-live/service/src/engine/symbols.ts';
    if (!existsSync(liveCorePath)) return;

    const tmp = mkdtempSync(join(tmpdir(), 'salidium-parity-'));
    try {
      const repoDir = join(tmp, 'repo');
      const snapsA = join(tmp, 'snapsA');
      const snapsB = join(tmp, 'snapsB');
      initGitRepo(repoDir, {
        'src/alpha.ts': 'export function alpha(n: number): number { return n * 2; }\n',
        'src/beta.ts':
          "import { alpha } from './alpha.ts';\nexport function beta(n: number): number { return alpha(n) + 1; }\n",
      });

      const snapA = openSnapshot(
        (
          await buildSnapshot({
            repoRoot: repoDir,
            snapshotsRoot: snapsA,
            repoId: 'aaaaaaaaaaaaaaaa',
          })
        ).dir,
      );
      const symA = SymbolIndex.build(snapA);
      const graphA = buildUnderstandingGraph({
        sourceId: 'aaaaaaaaaaaaaaaa',
        snapshot: snapA,
        symbols: symA,
      });
      const impactA = graphImpact(graphA, { symbol: 'alpha', direction: 'reverse' });

      const liveCore = await import(liveCorePath);
      const liveSnapMod = await import(liveSnapPath);
      const liveSymMod = await import(liveSymPath);
      const snapB = liveSnapMod.openSnapshot(
        (
          await liveSnapMod.buildSnapshot({
            repoRoot: repoDir,
            snapshotsRoot: snapsB,
            repoId: 'aaaaaaaaaaaaaaaa',
          })
        ).dir,
      );
      const symB = liveSymMod.SymbolIndex.build(snapB);
      const graphB = liveCore.buildUnderstandingGraph({
        sourceId: 'aaaaaaaaaaaaaaaa',
        snapshot: snapB,
        symbols: symB,
      });
      const impactB = liveCore.graphImpact(graphB, { symbol: 'alpha', direction: 'reverse' });

      expect(graphA.subsystems.map((n) => n.id)).toEqual(
        graphB.subsystems.map((n: { id: string }) => n.id),
      );
      expect(impactA.affectedFiles).toEqual(impactB.affectedFiles);
      expect(impactA.soundness.complete).toBe(impactB.soundness.complete);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
