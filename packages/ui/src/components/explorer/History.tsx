import { inOneLine } from '@salidium/core/facts';
import { useCallback, useEffect, useState } from 'react';
import type {
  DriftResponseDto,
  DriftSnapshotDto,
  ExplorerClient,
} from '../../api/explorerClient.ts';
import { ageOf } from '../../lib/age.ts';
import { useAppStore } from '../../store/appStore.ts';
import { say } from '../session/parts.tsx';
import { Few, Group, Loading, type OpenCode, Row, Trouble } from './parts.tsx';
import { placesIn } from './projectParts.ts';
import { useLast } from './useLast.ts';
import type { ShownSession } from './useProject.ts';

const NUMBERS: ReadonlyArray<
  readonly [name: string, read: (one: DriftSnapshotDto) => string, what?: string]
> = [
  ['Files', (one) => `${one.filesCount}`],
  ['Links Per Part', (one) => one.avgCoupling.toFixed(2), 'How many other parts a part uses'],
  ['Dependency Cycles', (one) => `${one.cyclesCount}`, 'Parts that use each other in a circle'],
  ['Contracts', (one) => `${one.contractCount}`, 'What the program offers to others or uses'],
  ['Broken Rules', (one) => `${one.invariantFailures}`],
];

/**
 * The snapshots, the newest first. What never changed has no column, and a number that is not the one
 * of the snapshot before is in ink.
 */
function Snapshots({ list, now }: { list: readonly DriftSnapshotDto[]; now: number }) {
  const numbers = NUMBERS.filter(([, read], at) => at === 0 || new Set(list.map(read)).size > 1);
  return (
    <div className="ex-table">
      <table data-testid="drift-history-table">
        <thead>
          <tr>
            <th scope="col">Commit</th>
            {numbers.map(([name, , what]) => (
              <th scope="col" key={name} title={what}>
                {name}
              </th>
            ))}
            <th scope="col">Age</th>
          </tr>
        </thead>
        <tbody>
          {list.map((one, at) => {
            const before = list[at + 1];
            const time = new Date(one.recordedAt).toISOString();
            return (
              <tr key={one.id}>
                <th scope="row">
                  <code>{one.commit.slice(0, 7)}</code>
                </th>
                {numbers.map(([name, read]) => (
                  <td
                    key={name}
                    className={before && read(before) !== read(one) ? 'is-other' : undefined}
                  >
                    {read(one)}
                  </td>
                ))}
                <td title={say.moment(time)}>{ageOf(time, now)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** What is another thing in the newest snapshot than in the one before. */
function Difference({ of, openCode }: { of: DriftResponseDto['drift']; openCode: OpenCode }) {
  const { latestDelta: delta, highlights } = of;
  if (!delta) return null;
  const { contractsAdded, contractsRemoved, hotspotShifts } = delta;
  const lines = [
    ...contractsAdded.map((name) => ({ name, end: 'new contract' })),
    ...contractsRemoved.map((name) => ({ name, end: 'contract gone' })),
  ];
  if (lines.length + hotspotShifts.length + highlights.length === 0) return null;
  return (
    <Group title="Since Last Snapshot">
      {highlights.map((one) => (
        <Row key={one} className="is-text" name={one} />
      ))}
      <Few list={lines}>{({ name, end }) => <Row key={name} name={name} end={end} />}</Few>
      <Few list={hotspotShifts}>
        {({ path, beforeScore, afterScore }) => (
          <Row
            key={path}
            name={path}
            end={`${beforeScore} to ${afterScore}`}
            title="How much it is used and changed"
            act={() => openCode({ title: path, locs: placesIn(path) })}
          />
        )}
      </Few>
    </Group>
  );
}

/** Which sessions changed the project, and how its structure changed from one snapshot to the next. */
export function History({
  client,
  repoId,
  edits,
  now,
  show,
  openCode,
}: {
  client: ExplorerClient;
  repoId: string;
  /** Counts the edits. With each of them it reads again. */
  edits: number;
  now: number;
  /** Shows on the map what a session changed. */
  show: (session: ShownSession) => void;
  openCode: OpenCode;
}) {
  const [data, setData] = useState<DriftResponseDto>();
  const [error, setError] = useState<string>();
  const [isRecording, setIsRecording] = useState(false);
  const known = useAppStore((s) => s.sessions);
  const ask = useLast();
  const load = useCallback(async () => {
    const isLast = ask();
    setError(undefined);
    try {
      const now = await client.getDrift({ repoId, limit: 30 });
      if (isLast()) setData(now);
    } catch (cause) {
      if (isLast())
        setError(cause instanceof Error ? cause.message : 'The history could not be loaded.');
    }
  }, [client, repoId, ask]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => void load(), [load, edits]);

  if (error && !data) return <Trouble text={error} again={load} />;
  if (!data) return <Loading />;
  const { drift, snapshots } = data;
  const timeOf = (id: string) => known[id]?.lastEventAt ?? known[id]?.startedAt ?? '';
  const sessions = (data.sessionAttributions ?? []).toSorted((a, b) =>
    timeOf(b.sessionId).localeCompare(timeOf(a.sessionId)),
  );
  const record = async () => {
    if (isRecording) return;
    setIsRecording(true);
    setError(undefined);
    try {
      const now = await client.recordDrift({ repoId, record: true });
      // It has the snapshot, which one that was asked for before may not have.
      ask();
      setData(now);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The snapshot could not be recorded.');
    } finally {
      setIsRecording(false);
    }
  };
  return (
    <div className="ex-list" data-testid="explorer-drift-panel">
      <h2 className="sr-only">History</h2>
      {error && <Trouble text={error} again={load} />}
      <Group title="Changed By" testId="drift-session-attributions">
        {sessions.length === 0 && (
          <p className="sp-note">No recorded session changed this project yet.</p>
        )}
        <Few list={sessions} most={12}>
          {({ sessionId, title, changedFiles, turnBadges }) => {
            const time = timeOf(sessionId);
            const { row } = known[sessionId] ?? {};
            const name = inOneLine(row?.name ?? row?.first ?? (title || sessionId));
            return (
              <Row
                key={sessionId}
                testId={`drift-session-card-${sessionId}`}
                name={name}
                title="Shows what it changed on the map"
                end={time && ageOf(time, now)}
                act={() =>
                  show({
                    id: sessionId,
                    title: name,
                    files: changedFiles,
                    requests: turnBadges.map((one) => ({
                      at: one.turnIndex,
                      title: inOneLine(one.label),
                      files: one.touchedFiles,
                    })),
                  })
                }
              />
            );
          }}
        </Few>
      </Group>
      <Group title="Snapshots">
        {snapshots.length > 0 && <Snapshots list={snapshots} now={now} />}
        <button
          type="button"
          className="sp-press ex-more"
          title="Keeps how the parts hang together now"
          aria-disabled={isRecording || undefined}
          data-testid="drift-record-btn"
          onClick={() => void record()}
        >
          Record Snapshot
        </button>
      </Group>
      {drift && <Difference of={drift} openCode={openCode} />}
    </div>
  );
}
