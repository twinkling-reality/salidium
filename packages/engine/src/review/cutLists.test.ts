/** A review that holds more than it lists says how much more, and counts all of it. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeChangeReview, type ChangeReviewReport } from './change-review.ts';
import { formatChangeReviewMarkdown } from './formatters.ts';

const N = 45;
const each = (text: (i: number) => string): string[] =>
  Array.from({ length: N }, (_, i) => text(i));
const files = (path: (i: number) => string, text: (i: number) => string): Files =>
  Object.fromEntries(each(path).map((p, i) => [p, text(i)]));

let repo: TestRepo;
let report: ChangeReviewReport;
beforeAll(async () => {
  repo = new TestRepo({
    '.salidium/invariants.json': JSON.stringify({
      version: 1,
      rules: [
        {
          id: 'NO-DB',
          title: 'no db',
          kind: 'layer-boundary',
          severity: 'should',
          fromPrefix: 'src/ui',
          forbiddenTargetPrefixes: ['src/db'],
        },
      ],
    }),
    'src/db/load.ts': 'export const load = 1;\n',
    ...files(
      (i) => `src/ui/page${i}.ts`,
      (i) => `export function page${i}() {\n  return 1;\n}\n`,
    ),
    'src/gone.ts': each((i) => `export const gone${i} = 1;\n`).join(''),
    'src/uses.ts': `import { ${each((i) => `gone${i}`).join(', ')} } from './gone';\nexport const all = [${each((i) => `gone${i}`).join(', ')}];\n`,
    'src/server.ts': "app.get('/zz-old', (q, r) => r.end());\n",
  });
  const baseSnapshot = await repo.snapshot();
  repo.write({
    ...files(
      (i) => `src/ui/page${i}.ts`,
      (i) =>
        `import { load } from '../db/load';\nexport function page${i}() {\n  return load;\n}\n`,
    ),
    'src/gone.ts': 'export const other = 1;\n',
    'src/server.ts': Array.from(
      { length: 110 },
      (_, i) => `app.get('/a${i}', (q, r) => r.end());\n`,
    ).join(''),
  });
  report = analyzeChangeReview({
    sourceId: REPO_ID,
    baseSnapshot,
    workingTree: repo.edits(baseSnapshot),
  });
});
afterAll(() => repo.remove());

describe('a list that is cut', () => {
  it('is counted whole', () => {
    // The pages, the server and `gone.ts`.
    expect(report.boundaryTestGaps).toHaveLength(40);
    expect(report.summary.testGapsCount).toBe(N + 2);
    expect(report.contractDiffs).toHaveLength(100);
    expect(report.summary.contractDiffsCount).toBe(111);
  });

  it('keeps what was removed, and the risk counts it', () => {
    expect(report.contractDiffs.filter((c) => c.change === 'removed')).toHaveLength(1);
    expect(report.summary.riskReasons).toContain('1 contract was removed');
  });

  it.each([
    ['### Gone But Still Used', () => N - 25],
    ['### Contract Boundary Diffs', () => 111 - 25],
    ['### Boundary Test Gaps', () => N + 2 - 12],
  ])('says in Markdown how much more there is: %s', (title, more) => {
    const text = formatChangeReviewMarkdown(report);
    const section = (text.split(`${title}\n`)[1] ?? '').split('\n###')[0];
    expect(section).toContain(`${more()} more are not named here.`);
  });

  it('says so of a rule that is broken more often than was looked for', () => {
    expect(formatChangeReviewMarkdown(report)).toContain('There can be more of NO-DB.');
  });
});
