import { afterEach, expect, it } from 'vitest';
import { type Files, REPO_ID, TestRepo } from '../__fixtures__/testRepo.ts';
import { analyzeRepoDiagnostics } from './repo-diagnostics.ts';

let repo: TestRepo | undefined;
afterEach(() => repo?.remove());

async function unmatched(files: Files): Promise<string[]> {
  repo = new TestRepo(files);
  const snapshot = await repo.snapshot();
  const report = analyzeRepoDiagnostics({
    sourceId: REPO_ID,
    snapshot,
    categories: ['unmatched-contract'],
  });
  return report.findings.map((f) => f.title);
}
const cases = (names: string[]) =>
  `export function on(e: { type: string }): number {\n  switch (e.type) {\n${names.map((n, i) => `    case '${n}':\n      return ${i};\n`).join('')}  }\n  return -1;\n}\n`;

it('a case of an ordinary switch is no event that nobody sends', async () => {
  expect(
    await unmatched({ 'src/kinds.ts': cases(['string', 'number', 'bigint', 'invalid_key']) }),
  ).toEqual([]);
});

it('a case beside events that are sent is named when nobody sends it', async () => {
  const sent = ['order_paid', 'order_sent', 'order_lost'];
  const send = `export function all(bus: { emit(name: string, data: unknown): void }): void {\n${sent.map((n) => `  bus.emit('${n}', {});\n`).join('')}}\n`;
  expect(
    await unmatched({ 'src/bus.ts': send, 'src/orders.ts': cases([...sent, 'order_payed']) }),
  ).toEqual(['Called but not found (bridge): event:order_payed']);
});

it('a class of code with a `prototype` is no gRPC client', async () => {
  expect(
    await unmatched({
      'src/doc.cjs':
        "const own = Object.prototype.hasOwnProperty;\nconst none = { __proto__: null };\nconst doc_js_1 = require('./other.cjs');\nexports.make = () => new doc_js_1.DocClient(own);\nexports.more = () => new doc_js_1.Doc();\n",
      'src/other.cjs': 'exports.Doc = class Doc {};\nexports.DocClient = class DocClient {};\n',
    }),
  ).toEqual([]);
});
