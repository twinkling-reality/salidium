import { type ReactNode, useCallback, useEffect, useState } from 'react';
import {
  type DiagnosticItemDto,
  type ExplorerClient,
  findingsToLookAt,
  type RepoDiagnosticsDto,
} from '../../api/explorerClient.ts';
import { many } from '../../lib/checkKind.ts';
import { Flows } from './Flows.tsx';
import { Few, File, Group, Loading, type OpenCode, Row, Trouble } from './parts.tsx';

/** What the engine puts before the name of a finding is what its group says already. */
const nameIn = (title: string) => title.replace(/^[^:]+: /, '').replace(/ \(open=\d+\)$/, '');

const inFile = ({ title, path }: DiagnosticItemDto): ReactNode => (
  <>
    {nameIn(title)} <span className="ex-folder">{path}</span>
  </>
);

interface Kind {
  title: string;
  name: (item: DiagnosticItemDto) => ReactNode;
  end?: (item: DiagnosticItemDto) => ReactNode;
}

/** The kinds of findings: first what a person should look at, then what only describes the code. */
const KINDS: ReadonlyArray<readonly [category: string, kind: Kind]> = [
  ['unmatched-contract', { title: 'Unmatched contracts', name: inFile }],
  ['boundary-test-gap', { title: 'Without a test', name: inFile }],
  [
    'soundness-hotspot',
    {
      title: 'Hard to follow',
      name: inFile,
      end: ({ blastRadius }) => `${blastRadius.openSites} unsure`,
    },
  ],
  [
    'complexity-churn-hub',
    {
      title: 'Much used and changed',
      name: ({ path }) => <File path={path} />,
      end: ({ blastRadius }) => many(blastRadius.fanIn, 'use'),
    },
  ],
  ['extension-point', { title: 'Extension points', name: inFile }],
];

/** Exports that nothing uses. Only the compiler can prove it, so the others say why they are kept. */
function Unused({
  of,
  openCode,
}: {
  of: NonNullable<RepoDiagnosticsDto['unreferencedExports']>;
  openCode: OpenCode;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const proved = of.items.filter(({ status }) => status === 'proved-unused');
  const unproved = of.items.filter(({ status }) => status === 'unproved');
  if (of.provedUnusedCount + of.unprovedCount === 0) return null;
  const lineOf = (item: (typeof of.items)[number]) => (
    <Row
      key={`${item.path} ${item.qualified}`}
      name={
        <>
          {item.qualified} <span className="ex-folder">{item.path}</span>
        </>
      }
      act={() =>
        openCode({
          title: item.qualified,
          locs: [item.loc],
          note: item.reasons.length
            ? `Nothing was found that uses it. It is not proved, because of ${item.reasons.join(', ')}.`
            : 'Nothing uses it.',
        })
      }
    />
  );
  return (
    <Group title="Unused exports" testId="unreferenced-exports-summary">
      <Few list={proved}>{lineOf}</Few>
      <p className="sp-note">
        Proved unused: {of.provedUnusedCount}. Withheld: {of.unprovedCount}, because a use can be
        hidden.
      </p>
      {unproved.length > 0 && (
        <button
          type="button"
          className="sp-press ex-more"
          aria-expanded={isOpen}
          data-testid="toggle-unproved-btn"
          onClick={() => setIsOpen((was) => !was)}
        >
          {isOpen ? 'Hide Withheld' : 'Show Withheld'}
        </button>
      )}
      {isOpen && <Few list={unproved}>{lineOf}</Few>}
    </Group>
  );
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
  const load = useCallback(async () => {
    setError(undefined);
    try {
      setAnswer(
        await client.diagnostics({
          repoId,
          maxPerCategory: 16,
          ...(others ? { workspaceRepoIds: others.split(' ') } : {}),
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The search for findings failed.');
    }
  }, [client, repoId, others]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => void load(), [load, edits]);

  if (error) return <Trouble text={error} again={load} />;
  if (!answer) return <Loading />;
  const { diagnostics, dataflow } = answer;
  const { summary, findings, unreferencedExports } = diagnostics;
  const toLookAt = findingsToLookAt(diagnostics);
  const others_ = summary.totalFindings - toLookAt;
  const counts = [
    `${toLookAt} to look at`,
    `${others_} that describe the code`,
    ...(summary.notShown > 0
      ? [`${findings.length} listed`, `${summary.notShown} not listed`]
      : []),
  ];
  return (
    <div className="ex-list" data-testid="explorer-diagnostics-panel">
      <h2 className="sr-only">Health</h2>
      <p className="sp-note">{counts.join(', ')}.</p>
      {dataflow && (
        <Flows
          title="Boundary dataflow"
          list={dataflow.findings}
          total={dataflow.summary.totalFindings}
          scope={dataflow.summary.scope}
          openCode={openCode}
        />
      )}
      <div data-testid="diagnostics-findings-list">
        {KINDS.map(([category, { title, name, end }]) => {
          const list = findings.filter((one) => one.category === category);
          const more = (summary.byCategory[category] ?? 0) - list.length;
          if (list.length === 0) return null;
          return (
            <Group key={category} title={title}>
              <Few list={list}>
                {(item) => (
                  <Row
                    key={item.id}
                    testId="diagnostic-item-card"
                    name={name(item)}
                    end={end?.(item)}
                    title={item.title}
                    act={() =>
                      openCode({
                        title: nameIn(item.title),
                        locs: item.locs.slice(0, 3),
                        note: item.detail,
                      })
                    }
                  />
                )}
              </Few>
              {more > 0 && <p className="sp-note">{more} more are not listed.</p>}
            </Group>
          );
        })}
      </div>
      {unreferencedExports && <Unused of={unreferencedExports} openCode={openCode} />}
    </div>
  );
}
