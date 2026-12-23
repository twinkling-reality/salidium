/**
 * Worker thread: reads a facts file, parses it, checks it against the snapshot's manifest, and
 * packs it (`pack.ts`), so the service thread never parses or walks the facts. Posts
 * `{ ok: true, packed }` with the columns' buffers transferred, or `{ ok: false, why }`.
 * Started by `cache.ts` with a heap limit and a deadline.
 */
import { readFileSync, statSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { packFacts, transferList, validFacts } from './pack.ts';

interface Input {
  file: string;
  commit: string;
  analyzer: string;
  schema: number;
  maxBytes: number;
  manifest: [string, string][];
}

const input = workerData as Input;
function run(): { ok: true; packed: ReturnType<typeof packFacts> } | { ok: false; why: string } {
  let size: number;
  try {
    size = statSync(input.file).size;
  } catch {
    return { ok: false, why: 'missing' };
  }
  if (size > input.maxBytes) return { ok: false, why: 'too-large' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(input.file, 'utf8'));
  } catch {
    return { ok: false, why: 'unreadable' };
  }
  if (!validFacts(parsed, input.commit, input.analyzer, input.schema, new Map(input.manifest)))
    return { ok: false, why: 'stale' };
  return { ok: true, packed: packFacts(parsed) };
}
const result = run();
parentPort?.postMessage(result, result.ok ? transferList(result.packed) : []);
