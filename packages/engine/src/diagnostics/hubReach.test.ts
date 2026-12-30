import { afterAll, beforeAll, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeRepoDiagnostics } from './repo-diagnostics.ts';

/** What a hub reaches was counted from every declaration of the name of its most used function. */
const users = (of: string, n: number): Files =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [
      `src/${of}/user${i}.ts`,
      `import { run } from './main${of}';\nexport function ${of}User${i}() {\n  return run();\n}\n`,
    ]),
  );
let repo: TestRepo;
beforeAll(() => {
  const main = 'export function run() {\n  return 1;\n}\n';
  repo = new TestRepo({
    'src/a/maina.ts': main,
    'src/b/mainb.ts': main,
    ...users('a', 9),
    ...users('b', 12),
  });
});
afterAll(() => repo.remove());

it('counts for a hub the files that use its own function', async () => {
  const report = analyzeRepoDiagnostics({
    sourceId: REPO_ID,
    snapshot: await repo.snapshot(),
    categories: ['complexity-churn-hub'],
  });
  const reach = Object.fromEntries(
    report.findings.map((i) => [i.path, i.blastRadius.transitiveCallers]),
  );
  expect(reach).toMatchObject({ 'src/a/maina.ts': 9, 'src/b/mainb.ts': 12 });
});
