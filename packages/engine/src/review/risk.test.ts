/** What a change reaches, and when that makes its risk high. */
import { afterEach, describe, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeChangeReview } from './change-review.ts';

let repo: TestRepo | null = null;
afterEach(() => {
  repo?.remove();
  repo = null;
});

async function review(files: Files, edit: Files) {
  repo = new TestRepo(files);
  const baseSnapshot = await repo.snapshot();
  repo.write(edit);
  return analyzeChangeReview({
    sourceId: REPO_ID,
    baseSnapshot,
    workingTree: repo.edits(baseSnapshot),
  });
}

const JOB = 'export class Job {\n  restart() {\n    return 1;\n  }\n}\n';
const JOB_2 = JOB.replace('return 1', 'return 2');
/** As many folders as asked for, each with files that call `restart` on something. */
const many = (folders: number, files: number, text: (n: number) => string): Files =>
  Object.fromEntries(
    Array.from({ length: folders * files }, (_, n) => [`src/f${n % folders}/a${n}.ts`, text(n)]),
  );
const byName = (n: number): string => `export function a${n}(x: any) {\n  return x.restart();\n}\n`;
const byImport = (n: number): string =>
  `import { Job } from '../job/job';\nexport function a${n}() {\n  return new Job().restart();\n}\n`;

describe('the risk of a change', () => {
  it('is low when only a comment changed, however many files use what is there', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(6, 6, byImport) };
    const { summary, blastRadius, changedFiles, boundaryTestGaps } = await review(files, {
      'src/job/job.ts': JOB.replace('    return', '    // once\n    return'),
    });
    expect(summary).toMatchObject({ riskLevel: 'low', blastRadiusScore: 0, riskReasons: [] });
    expect(blastRadius.impactedFiles).toEqual([]);
    expect(boundaryTestGaps).toEqual([]);
    expect(changedFiles).toMatchObject([{ sameCode: true, modifiedSymbols: [] }]);
  });

  it('counts a comment that steers a tool as code', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(1, 2, byImport) };
    const { blastRadius, changedFiles } = await review(files, {
      'src/job/job.ts': JOB.replace('    return', '    // @ts-ignore\n    return'),
    });
    expect(blastRadius.impactedFiles).toEqual(['src/f0/a0.ts', 'src/f0/a1.ts']);
    expect(changedFiles[0]?.sameCode).toBeUndefined();
  });

  it('is not high because of places that only a name points to, and lists them', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(6, 6, byName) };
    const { summary, blastRadius } = await review(files, { 'src/job/job.ts': JOB_2 });
    expect(blastRadius.impactedFiles).toHaveLength(36);
    expect(summary).toMatchObject({ impactedFilesCount: 36, surelyImpactedFilesCount: 0 });
    expect(summary.blastRadiusScore).toBe(6);
    expect(summary.riskLevel).toBe('medium');
  });

  it('is not high for a few files that surely use it', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(6, 1, byImport) };
    const { summary } = await review(files, { 'src/job/job.ts': JOB_2 });
    expect(summary).toMatchObject({ surelyImpactedFilesCount: 6, riskLevel: 'medium' });
    expect(summary.blastRadiusScore).toBe(44);
  });

  it('is high for many files in several folders that surely use it, and says so', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(6, 6, byImport) };
    const { summary } = await review(files, { 'src/job/job.ts': JOB_2 });
    expect(summary).toMatchObject({
      riskLevel: 'high',
      riskReasons: ['36 files in 6 other folders use what changed'],
    });
  });

  it('is high for a name that is gone and still used, and says so', async () => {
    const files = { 'src/job/job.ts': JOB, ...many(1, 1, byImport) };
    const { summary } = await review(files, {
      'src/job/job.ts': JOB.replace('class Job', 'class Work'),
    });
    expect(summary).toMatchObject({
      riskLevel: 'high',
      riskReasons: ['1 name or file is gone and still used'],
    });
  });
});
