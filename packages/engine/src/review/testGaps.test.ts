/** What a review says about the tests of a changed file: the same as `salidium tests`. */
import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { selectAffectedTests } from '../graph/affected-tests.ts';
import { analyzeChangeReview } from './change-review.ts';
import { formatChangeReviewMarkdown } from './formatters.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

async function review(files: Files, edit: Files, given = false) {
  repo = new TestRepo(files);
  const baseSnapshot = await repo.snapshot();
  repo.write(edit);
  const input = { sourceId: REPO_ID, baseSnapshot, workingTree: repo.edits(baseSnapshot) };
  return analyzeChangeReview({
    ...input,
    ...(given ? { affectedTests: selectAffectedTests(input) } : {}),
  });
}

const fn = (name: string, body = '1'): string =>
  `export function ${name}() {\n  return ${body};\n}\n`;
const FILES: Files = {
  'src/pay.ts': fn('pay'),
  'src/lonely.ts': fn('lonely'),
  'src/cart.ts': `import { pay } from './pay';\n${fn('cart', 'pay()')}`,
  'test/checkout.test.ts': "import { cart } from '../src/cart';\ntest('t', () => cart());\n",
};

describe('the tests of a changed file', () => {
  it.each([false, true])('are found behind another file (tests given: %s)', async (given) => {
    const report = await review(FILES, { 'src/pay.ts': fn('pay', '2') }, given);
    expect(report.boundaryTestGaps).toEqual([]);
    expect(report.uncertainTests).toEqual([]);
    expect(report.summary).toMatchObject({ testGapsCount: 0, riskLevel: 'low' });
  });

  it('are missed only for the file that has none', async () => {
    const report = await review(FILES, {
      'src/pay.ts': fn('pay', '2'),
      'src/lonely.ts': fn('lonely', '2'),
    });
    expect(report.boundaryTestGaps).toMatchObject([
      {
        path: 'src/lonely.ts',
        reason: 'Other files use this changed file, and no test was found that covers it',
      },
    ]);
    expect(report.summary.riskLevel).toBe('medium');
  });

  it('may be missing from what was found, when an import leads to no file', async () => {
    const report = await review(
      {
        ...FILES,
        'test/other.test.ts': "import { all } from '../dist/all.js';\ntest('t', () => all());\n",
      },
      { 'src/lonely.ts': fn('lonely', '2') },
    );
    expect(report.boundaryTestGaps[0]?.reason).toContain('not everything could be followed');
  });

  it.each([
    [
      'a call that only a name points to',
      {
        'src/job.ts': 'export class Job {\n  restart() {\n    return 1;\n  }\n}\n',
        'src/again.ts': 'export function again(x: any) {\n  return x.restart();\n}\n',
        'test/again.test.ts':
          "import { again } from '../src/again';\ntest('t', () => again({ restart: () => 1 }));\n",
      },
      'src/job.ts',
      'test/again.test.ts',
    ],
    [
      'the name of the test',
      { 'test/refund_test.ts': "test('t', () => 1);\n" },
      'src/refund.ts',
      'test/refund_test.ts',
    ],
    [
      'the name of the test with more in it',
      { 'test/RefundSpecial.test.ts': "test('t', () => 1);\n" },
      'src/refund.ts',
      'test/RefundSpecial.test.ts',
    ],
  ])(
    'are said to be uncertain behind %s, and do not raise the risk',
    async (_n, more, path, test) => {
      const files: Files = { 'src/refund.ts': fn('refund'), ...more };
      const report = await review(files, {
        [path]: (files[path] as string).replace('return 1', 'return 2'),
      });
      expect(report.boundaryTestGaps).toEqual([]);
      expect(report.uncertainTests).toEqual([{ path, tests: [test], testCount: 1 }]);
      expect(formatChangeReviewMarkdown(report)).toContain(test);
    },
  );

  it('stand in the file itself in Rust', async () => {
    const pay =
      'pub fn pay() -> i32 { 1 }\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n';
    const report = await review(
      {
        'Cargo.toml': '[package]\nname = "s"\nversion = "0.1.0"\n',
        'src/lib.rs': 'pub mod pay;\n',
        'src/pay.rs': pay,
      },
      { 'src/pay.rs': pay.replace('{ 1 }', '{ 2 }') },
    );
    expect(report.boundaryTestGaps).toEqual([]);
  });
});
