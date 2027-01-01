import { expect, it } from 'vitest';
import type { ExplorerClient, RepoDiagnosticsDto } from '../../api/explorerClient.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { NAMES } from '../names.ts';
import { CodeMap } from './CodeMap.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';

const loc = { sourceId: 'a', commit: 'b', path: 'src/z.js', startLine: 3, endLine: 3 };

it('the Explorer counts what it does not list', async () => {
  const diagnostics: RepoDiagnosticsDto = {
    sourceId: 'a',
    commit: 'b',
    elapsedMs: 5,
    summary: {
      totalFindings: 57,
      notShown: 56,
      byCategory: { 'boundary-dataflow': 41, 'extension-point': 12, 'complexity-churn-hub': 4 },
      bySeverity: { high: 1, medium: 44, info: 12 },
    },
    findings: [
      {
        id: 'DF-001',
        category: 'boundary-dataflow',
        severity: 'high',
        title: 'HTTP input flows to sql sink in show',
        detail: '',
        subsystem: 'src',
        path: 'src/z.js',
        locs: [loc],
        blastRadius: { fanIn: 0, callerFiles: 0, complete: false, openSites: 0 },
      },
    ],
  };
  const dataflow = {
    sourceId: 'a',
    commit: 'b',
    elapsedMs: 5,
    summary: {
      filesAnalyzed: 41,
      filesNotRead: 0,
      totalFindings: 41,
      sanitizedFlowsRecognized: 0,
      bySink: {},
      bySource: {},
      compilerBacked: false,
    },
    findings: [
      {
        id: 'DF-001',
        sourceKind: 'http',
        sinkKind: 'sql',
        severity: 'high',
        backend: 'syntax',
        confidence: 'high',
        title: 'HTTP input flows to sql sink in show',
        detail: '',
        path: 'src/z.js',
        subsystem: 'src',
        sourceLoc: loc,
        sinkLoc: loc,
        hopCount: 0,
        trace: [],
      },
    ],
  };
  const client = { diagnostics: async () => ({ diagnostics, dataflow }) };
  const shown = await mountWithMiniDom(
    <DiagnosticsPanel
      client={client as unknown as ExplorerClient}
      repoId="a"
      onOpenPack={() => undefined}
    />,
  );
  const text = shown
    .html()
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ');
  expect(text).toContain('Data Flows');
  expect(text).toContain('40 more are not listed.');
  // Of these kinds none came, and they are not left out for that.
  expect(text).toMatch(/Extension Points 12 are not listed\./);
  expect(text).toMatch(/Hotspots 4 are not listed\./);
  await shown.unmount();
});

it('the Explorer says what the search for data flows knows when it found none', async () => {
  const scope = 'Salidium looks for the usual ways to read a request. It can miss a flow.';
  const client = {
    diagnostics: async () => ({
      diagnostics: {
        sourceId: 'a',
        commit: 'b',
        elapsedMs: 5,
        summary: { totalFindings: 0, notShown: 0, byCategory: {}, bySeverity: {} },
        findings: [],
      },
      dataflow: {
        sourceId: 'a',
        commit: 'b',
        elapsedMs: 5,
        summary: {
          filesAnalyzed: 1,
          filesNotRead: 0,
          totalFindings: 0,
          sanitizedFlowsRecognized: 0,
          bySink: {},
          bySource: {},
          compilerBacked: false,
          scope,
        },
        findings: [],
      },
    }),
  };
  const shown = await mountWithMiniDom(
    <DiagnosticsPanel
      client={client as unknown as ExplorerClient}
      repoId="a"
      onOpenPack={() => undefined}
    />,
  );
  expect(shown.html()).toContain(NAMES.nothingFound);
  expect(shown.html()).toContain(scope);
  await shown.unmount();
});

it('the map says how many files were not read, and which, and how many parts it leaves out', async () => {
  const which = '1 file that may hold code (src/a.ts).';
  const text = `Not read, and in none of these numbers: ${which}`;
  const shown = await mountWithMiniDom(
    <CodeMap
      overview={{
        sourceId: 'a',
        commit: 'b',
        depth: 1,
        concepts: [],
        subsystems: [],
        edges: [],
        moreSubsystems: 6,
        leftOut: { codeFiles: 1, otherFiles: 0, text },
        elapsedMs: 1,
      }}
      names={new Map()}
      changed={new Map()}
      touched={false}
      way={new Set()}
      flashing={new Set()}
      choose={() => undefined}
    />,
  );
  expect(shown.html()).toContain('1 file that may hold code was not read.');
  expect(shown.html()).toContain(`Not read: ${which}`);
  expect(shown.html()).toContain('6 smaller parts are not on this map.');
  await shown.unmount();
});
