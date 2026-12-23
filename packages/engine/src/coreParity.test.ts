import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { verifyCoreParity } from '../../../scripts/verify-core-parity.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const SIBLING_LIVE_ROOT = resolve(REPO_ROOT, '..', 'salidium-live');

describe('Cross-repo Core parity (@salidium/engine <-> salidium-live/service/src/core)', () => {
  it.skipIf(!existsSync(resolve(SIBLING_LIVE_ROOT, 'service/src/core/index.ts')))(
    'enforces zero symlinks and full behavioral, schema, and security parity across both repos',
    async () => {
      const report = await verifyCoreParity({
        salidiumRoot: REPO_ROOT,
        salidiumLiveRoot: SIBLING_LIVE_ROOT,
      });
      expect(report.symlinksFound).toEqual([]);
      expect(report.missingModules).toEqual([]);
      expect(report.checks).toEqual({
        zeroSymlinks: true,
        sharedModulesPresent: true,
        snapshotManifestParity: true,
        indexCacheParity: true,
        dataflowParity: true,
        affectedTestsParity: true,
        patchCheckParity: true,
        invariantsAndDriftParity: true,
        graphAndPackParity: true,
        trustZoneParity: true,
      });
      expect(report.ok).toBe(true);
    },
    30_000,
  );
});
