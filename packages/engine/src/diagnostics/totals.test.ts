import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { analyzeChangeReview } from '../review/change-review.ts';
import { formatChangeReviewMarkdown } from '../review/formatters.ts';
import { analyzeBoundaryDataflow } from './dataflow.ts';
import { analyzeRepoDiagnostics } from './repo-diagnostics.ts';

/*
 * A list is cut to what a person can read. It is sorted first, so that what matters is in it, and
 * the totals count everything. 40 file reads used to push an SQL injection out of the list, and the
 * total then said 12.
 */
const readsFile =
  "import { readFileSync } from 'node:fs';\nexport function load(req) {\n  const p = req.query.p;\n  return readFileSync(p);\n}\n";
const injectsSql =
  "export function show(req, res, db) {\n  const id = req.query.id;\n  db.query('SELECT * FROM u WHERE id=' + id);\n}\n";
const manyReads: Record<string, string> = {};
for (let i = 10; i < 50; i++) manyReads[`src/a${i}.js`] = readsFile;

describe('more data flows than a list shows', () => {
  let repo: TestRepo;
  let snapshot: OpenSnapshot;
  beforeAll(async () => {
    repo = new TestRepo({ ...manyReads, 'src/z.js': injectsSql });
    snapshot = await repo.snapshot();
  });
  afterAll(() => repo.remove());

  it('names the serious one first and counts them all', () => {
    const report = analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot, maxFindings: 12 });
    expect(report.findings).toHaveLength(12);
    expect(report.findings[0]).toMatchObject({ sinkKind: 'sql', severity: 'high' });
    expect(report.summary).toMatchObject({
      totalFindings: 41,
      notShown: 29,
      bySeverity: { high: 1, medium: 40 },
      bySink: { sql: 1, 'fs-path': 40 },
      bySource: { http: 41 },
    });
  });

  it('gives a finding the same id however long the list is', () => {
    const ids = (maxFindings: number) =>
      analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot, maxFindings }).findings.map(
        (f) => `${f.id} ${f.path}`,
      );
    expect(ids(50).slice(0, 12)).toEqual(ids(12));
  });

  it('does so in the diagnostics too, in every category', () => {
    const all = analyzeRepoDiagnostics({ sourceId: REPO_ID, snapshot, maxPerCategory: 50 });
    const few = analyzeRepoDiagnostics({ sourceId: REPO_ID, snapshot, maxPerCategory: 12 });
    expect(few.findings.find((f) => f.severity === 'high')?.category).toBe('boundary-dataflow');
    expect(few.summary.byCategory).toMatchObject({
      'boundary-dataflow': 41,
      'unreferenced-export': 41,
    });
    expect(few.summary).toMatchObject({
      totalFindings: all.summary.totalFindings,
      bySeverity: all.summary.bySeverity,
      dataflowFindingsCount: 41,
      unprovedUnusedCount: 41,
      notShown: all.summary.totalFindings - few.findings.length,
    });
    expect(all.summary.notShown).toBe(0);
    expect(few.unreferencedExports?.items).toHaveLength(12);
  });
});

describe('a change with more data flows than the review shows', () => {
  let repo: TestRepo;
  let base: OpenSnapshot;
  beforeAll(async () => {
    repo = new TestRepo({ 'src/keep.js': 'export const a = 1;\n' });
    base = await repo.snapshot();
    repo.write({ ...manyReads, 'src/z.js': injectsSql });
  });
  afterAll(() => repo.remove());

  it('is high risk, names the serious one and says how many it leaves out', () => {
    const review = analyzeChangeReview({
      sourceId: REPO_ID,
      baseSnapshot: base,
      workingTree: repo.edits(base),
    });
    expect(review.summary).toMatchObject({
      riskLevel: 'high',
      dataflowFindingsCount: 41,
      highDataflowFindingsCount: 1,
    });
    expect(review.dataflowFindings).toHaveLength(25);
    expect(review.dataflowFindings?.[0]?.sinkKind).toBe('sql');
    const text = formatChangeReviewMarkdown(review);
    expect(text).toContain('`41` boundary dataflow findings');
    expect(text).toContain('16 more data flows are not listed.');
  });
});

describe('a repository with more code files than one analysis reads', () => {
  let repo: TestRepo;
  let snapshot: OpenSnapshot;
  beforeAll(async () => {
    const files: Record<string, string> = {};
    for (let i = 10; i < 30; i++) files[`src/a${i}.js`] = `export const a${i} = 1;\n`;
    repo = new TestRepo({ ...files, 'src/z.js': injectsSql });
    snapshot = await repo.snapshot();
  });
  afterAll(() => repo.remove());

  it('says how many it did not read', () => {
    const report = analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot, maxFiles: 10 });
    expect(report.summary).toMatchObject({ totalFindings: 0, filesNotRead: 11 });
    const all = analyzeBoundaryDataflow({ sourceId: REPO_ID, snapshot });
    expect(all.summary).toMatchObject({ totalFindings: 1, filesNotRead: 0 });
  });

  it('reads the files that were asked for, wherever they stand', () => {
    const report = analyzeBoundaryDataflow({
      sourceId: REPO_ID,
      snapshot,
      maxFiles: 10,
      targetPaths: ['src/z.js'],
    });
    expect(report.summary).toMatchObject({ totalFindings: 1 });
  });
});
