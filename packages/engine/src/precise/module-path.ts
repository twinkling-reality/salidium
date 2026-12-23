/**
 * Resolves sibling `precise/` worker and child module paths reliably across:
 * - TypeScript source execution (`src/*.ts`, Vitest, `node --conditions=development`),
 * - Compiled JavaScript output (`dist/*.js`, `tsc --build`, Playwright E2E),
 * - Single-file CLI bundles (returns `null` cleanly instead of throwing on missing paths).
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolveSiblingModulePath(metaUrl: string, baseName: string): string | null {
  try {
    const dir = dirname(fileURLToPath(metaUrl));
    const candidates = [
      join(dir, `${baseName}.ts`),
      join(dir, `${baseName}.js`),
      join(dir, '..', '..', 'engine', 'dist', 'precise', `${baseName}.js`),
      join(dir, '..', '..', 'engine', 'src', 'precise', `${baseName}.ts`),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

export function nodeExecArgsForScript(scriptPath: string, extraArgs: readonly string[]): string[] {
  if (scriptPath.endsWith('.ts')) {
    return ['--conditions=development', ...extraArgs];
  }
  return [...extraArgs];
}
