import { type ReactNode, useCallback, useEffect, useState } from 'react';
import type {
  DiagnosticItemDto,
  ExplorerClient,
  RepoDiagnosticsDto,
} from '../../api/explorerClient.ts';
import { many } from '../../lib/checkKind.ts';
import { NAMES } from '../names.ts';
import { Flows } from './Flows.tsx';
import { Few, File, Group, Loading, type OpenCode, Row, readAlike, Trouble } from './parts.tsx';
import { useLast } from './useLast.ts';

/** What the engine puts before the name of a finding is what its group says already. */
const nameIn = (title: string) => title.replace(/^[^:]+: /, '');

/** And what kind of thing has the name does not help to find it. */
const bareIn = (title: string) => nameIn(title).replace(/^\S+ (?=\S)/, '');

/** Why it is not proved that nothing uses an export, in words for the codes of the engine. */
const REASONS: Readonly<Record<string, string>> = {
  'build-partial': 'not all files could be read',
  'unresolved-same-name': 'something with the same name is used',
  'used-as-value': 'it is handed on as a value',
  'external-base': 'it comes from a package',
  accessor: 'it is read like a field',
  'unresolved-import': 'an import leads nowhere',
  structural: 'its form fits another type',
  'runtime-protocol': 'the language itself can call it',
  'module-object': 'its whole file is handed on',
  'computed-key': 'a name is put together while it runs',
  'passed-outside': 'it is handed to other code',
  decorated: 'a decorator may register it',
  'named-outside': 'a file that is not compiled names it',
  'not-only-called': 'it can be used without a call',
  cut: 'the search stopped at its limit',
};

const inFile = (name: string, path: string): ReactNode => (
  <>
    {name} <span className="ex-folder">{path}</span>
  </>
);

interface Kind {
  title: string;
  name: (item: DiagnosticItemDto) => ReactNode;
  end?: (item: DiagnosticItemDto) => ReactNode;
  /** What stands over its code, where the words of the engine are for those who know it. */
  note?: (item: DiagnosticItemDto) => string;
}

/** The kinds of findings: first what a person should look at, then what only describes the code. */
const KINDS: ReadonlyArray<readonly [category: string, kind: Kind]> = [
  [
    'unmatched-contract',
    { title: 'Unmatched Contracts', name: ({ title, path }) => inFile(nameIn(title), path) },
  ],
  ['boundary-test-gap', { title: 'Without A Test', name: ({ path }) => <File path={path} /> }],
  [
    'soundness-hotspot',
    {
      title: 'Untraced Uses',
      name: ({ title, path }) => inFile(bareIn(title), path),
      end: ({ blastRadius }) => many(blastRadius.openSites, 'use'),
      note: ({ blastRadius: { fanIn, openSites } }) =>
        `${many(fanIn, 'use')} found. ${many(openSites, 'more place')} may use it, but could not be traced.`,
    },
  ],
  [
    'complexity-churn-hub',
    {
      title: 'Hotspots',
      name: ({ path }) => <File path={path} />,
      end: ({ blastRadius }) => many(blastRadius.fanIn, 'use'),
    },
  ],
  [
    'extension-point',
    { title: 'Extension Points', name: ({ title, path }) => inFile(nameIn(title), path) },
  ],
];

/** Exports that nothing was found to use: first those of which the compiler proved it. */
function Unused({
  of,
  openCode,
}: {
  of: NonNullable<RepoDiagnosticsDto['unreferencedExports']>;
  openCode: OpenCode;
}) {
  const kinds = [
    ['Unused Exports', 'proved-unused', of.provedUnusedCount],
    ['Perhaps Unused', 'unproved', of.unprovedCount],
  ] as const;
  return kinds.map(([title, kind, count]) => {
    const list = of.items.filter(({ status }) => status === kind);
    if (count === 0) return null;
    return (
      <Group key={kind} title={title} testId={`exports-${kind}`}>
        <Few list={list} all={count}>
          {({ path, qualified, loc, reasons }) => (
            <Row
              key={`${path} ${qualified}`}
              name={inFile(qualified, path)}
              act={() =>
                openCode({
                  title: qualified,
                  locs: [loc],
                  note: reasons.length
                    ? `Nothing was found that uses it, but that is not proved: ${reasons.map((one) => REASONS[one] ?? one).join(', ')}.`
                    : 'Nothing uses it.',
                })
              }
            />
          )}
        </Few>
      </Group>
    );
  });
}

type Answer = Awaited<ReturnType<ExplorerClient['diagnostics']>>;

/** What a search through the whole code found. */
export function DiagnosticsPanel({
  client,
  repoId,
  edits = 0,
  linked,
  onOpenPack: openCode,
}: {
  client: ExplorerClient;
  repoId: string;
  /** Counts the edits. With each of them it searches again. */
  edits?: number;
  linked?: readonly string[];
  onOpenPack: OpenCode;
}) {
  const [answer, setAnswer] = useState<Answer>();
  const [error, setError] = useState<string>();
  const others = linked?.join(' ') ?? '';
  const ask = useLast();
  const load = useCallback(async () => {
    const isLast = ask();
    setError(undefined);
    try {
      const now = await client.diagnostics({
        repoId,
        maxPerCategory: 16,
        ...(others ? { workspaceRepoIds: others.split(' ') } : {}),
      });
      if (isLast()) setAnswer(now);
    } catch (cause) {
      if (isLast())
        setError(cause instanceof Error ? cause.message : 'The search for findings failed.');
    }
  }, [client, repoId, others, ask]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => void load(), [load, edits]);

  if (error) return <Trouble text={error} again={load} />;
  if (!answer) return <Loading />;
  const { diagnostics, dataflow } = answer;
  const { summary, findings, unreferencedExports: unused } = diagnostics;
  const count =
    summary.totalFindings +
    (dataflow?.summary.totalFindings ?? 0) +
    (unused ? unused.provedUnusedCount + unused.unprovedCount : 0);
  return (
    <div className="ex-list" data-testid="explorer-diagnostics-panel">
      <h2 className="sr-only">Health</h2>
      {count === 0 && (
        <div className="ex-none">
          <p>{NAMES.nothingFound}</p>
          {dataflow?.summary.scope && <p className="sp-note">{dataflow.summary.scope}</p>}
        </div>
      )}
      {dataflow && (
        <Flows
          list={dataflow.findings}
          total={dataflow.summary.totalFindings}
          openCode={openCode}
        />
      )}
      <div data-testid="diagnostics-findings-list">
        {KINDS.map(([category, { title, name, end, note }]) => {
          const list = findings.filter((one) => one.category === category);
          const all = summary.byCategory[category] ?? 0;
          if (list.length === 0 && all === 0) return null;
          const isAlike = readAlike(list, ({ title, path }) => `${title} ${path}`);
          const withLine = (one: DiagnosticItemDto) =>
            isAlike(one) && one.locs[0]
              ? { ...one, path: `${one.path}:${one.locs[0].startLine}` }
              : one;
          return (
            <Group key={category} title={title}>
              <Few list={list} all={all}>
                {(item) => (
                  <Row
                    key={item.id}
                    testId="diagnostic-item-card"
                    name={name(withLine(item))}
                    end={end?.(item)}
                    title={item.title}
                    act={() =>
                      openCode({
                        title: nameIn(item.title),
                        locs: item.locs.slice(0, 3),
                        note: note?.(item) ?? item.detail,
                      })
                    }
                  />
                )}
              </Few>
            </Group>
          );
        })}
      </div>
      {unused && <Unused of={unused} openCode={openCode} />}
    </div>
  );
}
