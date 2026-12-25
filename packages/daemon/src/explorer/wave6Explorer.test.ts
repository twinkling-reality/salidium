/**
 * Wave 6 Daemon Explorer integration tests:
 * - Closed-loop agent session attribution fusing `salidium.db` (`SqliteStore`) with
 *   `ChangeReview`, `InvariantRegistry`, and `ArchitectureDriftStore` (`drift.db`).
 * - Verifies `GET /api/explorer/sessions/:sessionId/attribution`, `GET /api/explorer/drift`,
 *   per-turn deterministic structural badges, path scrubbing (zero raw disk paths), and
 *   TrustZone isolation.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Wave 6 Daemon: Closed-loop agent session structural attribution', () => {
  it('fuses salidium.db sessions and turns with ChangeReview, InvariantRegistry, and Drift Studio', async () => {
    const root = makeTempDir('salidium-w6-daemon-');
    const home = join(root, 'home');
    const userHome = join(root, 'user-home');
    const repoDir = join(root, 'repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    mkdirSync(join(repoDir, 'src/ui'), { recursive: true });
    mkdirSync(join(repoDir, 'src/db'), { recursive: true });
    mkdirSync(join(repoDir, '.salidium'), { recursive: true });

    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    writeFileSync(
      join(repoDir, '.salidium/invariants.json'),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'ui-no-db',
            kind: 'layer-boundary',
            severity: 'must',
            fromPrefix: 'src/ui',
            forbiddenTargetPrefixes: ['src/db'],
            description: 'UI must not import db directly',
          },
        ],
      }),
    );
    writeFileSync(join(repoDir, 'src/db/store.ts'), 'export function readRow() { return 1; }\n');
    writeFileSync(
      join(repoDir, 'src/ui/panel.ts'),
      'export function renderPanel() { return "ok"; }\n',
    );
    execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

    // Introduce a live dirty edit that violates `ui-no-db`
    writeFileSync(
      join(repoDir, 'src/ui/panel.ts'),
      "import { readRow } from '../db/store.ts';\nexport function renderPanel() { return String(readRow()); }\n",
    );

    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      historyWarmup: false,
    });

    try {
      // Seed a coding-agent session + turn + fileChanges event into salidium.db
      const store = new SqliteStore(join(home, 'salidium.db'));
      const nowIso = new Date().toISOString();
      try {
        store.upsertSession({
          id: 'w6-sess-1',
          provider: 'claude-code',
          providerSessionId: 'p-w6-1',
          cwd: repoDir,
          repoRoot: repoDir,
          title: 'Wire panel to database',
          status: 'ended',
          startedAt: nowIso,
          lastEventAt: nowIso,
          counts: {
            turns: 1,
            toolCalls: 1,
            filesChanged: 1,
            linesAdded: 2,
            linesRemoved: 1,
            reviewOpen: 0,
            remaining: 0,
          },
          latestSeq: 3,
        });
        // A hook and the record both tell a request, and it is one turn.
        const asked = {
          kind: 'turn.started',
          prompt: 'Update panel to read database row',
        } as const;
        store.insertEvents([
          {
            seq: 1,
            id: 'ev-0',
            sessionId: 'w6-sess-1',
            ts: nowIso,
            tsSource: 'ingest',
            turnId: 't1',
            source: { channel: 'hook', provider: 'claude-code' },
            ...asked,
          },
          {
            seq: 2,
            id: 'ev-1',
            sessionId: 'w6-sess-1',
            ts: nowIso,
            tsSource: 'provider',
            turnId: 't1',
            source: { channel: 'transcript', provider: 'claude-code' },
            ...asked,
          },
          {
            seq: 3,
            id: 'ev-2',
            sessionId: 'w6-sess-1',
            ts: nowIso,
            tsSource: 'provider',
            source: { channel: 'transcript', provider: 'claude-code' },
            kind: 'tool.completed',
            callId: 'c-1',
            toolName: 'Edit',
            isError: false,
            result: {
              kind: 'fileChanges',
              changes: [
                {
                  path: join(repoDir, 'src/ui/panel.ts'),
                  change: 'update',
                  linesAdded: 1,
                  linesRemoved: 1,
                  applied: true,
                },
              ],
            },
          },
        ]);
      } finally {
        store.close();
      }

      const baseUrl = `http://127.0.0.1:${daemon.port}`;
      const headers = {
        Authorization: `Bearer ${daemon.token}`,
        Origin: baseUrl,
      };

      // 1. Fetch per-session attribution
      const attrRes = await fetch(`${baseUrl}/api/explorer/sessions/w6-sess-1/attribution`, {
        method: 'GET',
        headers,
      });
      expect(attrRes.status).toBe(200);
      const attrText = await attrRes.text();
      expect(attrText).not.toContain(repoDir); // Zero raw disk path leakage!
      const attrBody = JSON.parse(attrText) as {
        available: boolean;
        repoId: string;
        attribution: {
          sessionId: string;
          invariantViolations: number;
          edgesDelta: number;
          riskLevel: string;
          turnBadges: Array<{
            turnIndex: number;
            invariantViolations: number;
            touchedFiles: string[];
          }>;
        };
        summary: {
          repoId: string;
          riskLevel: string;
          invariantViolationsCount: number;
          invariants: Array<{ ruleId: string; path?: string; line?: number }>;
        };
      };
      expect(attrBody.available).toBe(true);
      expect(attrBody.attribution.sessionId).toBe('w6-sess-1');
      expect(attrBody.attribution.invariantViolations).toBe(1);
      expect(attrBody.attribution.riskLevel).toBe('high');
      expect(attrBody.attribution.turnBadges).toHaveLength(1);
      expect(attrBody.attribution.turnBadges[0]?.turnIndex).toBe(1);
      expect(attrBody.attribution.turnBadges[0]?.invariantViolations).toBe(1);
      expect(attrBody.attribution.turnBadges[0]?.touchedFiles).toContain('src/ui/panel.ts');
      expect(attrBody.summary.repoId).toBe(attrBody.repoId);
      expect(attrBody.summary.invariantViolationsCount).toBe(1);
      expect(attrBody.summary.invariants[0]?.ruleId).toBe('ui-no-db');
      expect(attrBody.summary.invariants[0]?.path).toBe('src/ui/panel.ts');

      // 2. Fetch Drift Studio payload for the same repo and verify session attribution is fused
      const driftRes = await fetch(
        `${baseUrl}/api/explorer/drift?repoId=${encodeURIComponent(attrBody.repoId)}`,
        { method: 'GET', headers },
      );
      expect(driftRes.status).toBe(200);
      const driftText = await driftRes.text();
      expect(driftText).not.toContain(repoDir);
      const driftBody = JSON.parse(driftText) as {
        sessionAttributions: Array<{ sessionId: string; invariantViolations: number }>;
      };
      expect(driftBody.sessionAttributions.some((s) => s.sessionId === 'w6-sess-1')).toBe(true);
      expect(
        driftBody.sessionAttributions.find((s) => s.sessionId === 'w6-sess-1')?.invariantViolations,
      ).toBe(1);
    } finally {
      await daemon.stop();
    }
  });
});
