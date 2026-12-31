import { useCallback, useEffect, useState } from 'react';
import type {
  AffectedTestsDto,
  ChangeReviewDto,
  ExplorerClient,
  ExportedConstraintsDto,
  ImpactHopDto,
  ImpactPathDto,
} from '../../api/explorerClient.ts';
import { copyText } from '../../lib/copy.ts';
import { Flows } from './Flows.tsx';
import {
  Command,
  Few,
  File,
  Group,
  Loading,
  type OpenCode,
  OpenRow,
  Row,
  Size,
  Trouble,
} from './parts.tsx';
import { fileNames, placesOf } from './projectParts.ts';

type Answer = Awaited<ReturnType<ExplorerClient['changeReview']>>;

/** Gives a file to the person as a download. */
function save(name: string, text: string, type: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type }));
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
}

const EXPORTS = [
  ['sarif', 'Save SARIF', 'application/sarif+json'],
  ['markdown', 'Save Markdown', 'text/markdown;charset=utf-8'],
] as const;

/** What can be taken along: rules for an agent, and the edits as a report. */
function Exports({
  client,
  repoId,
  constraints,
  isRead,
  openCode,
  tell,
}: {
  client: ExplorerClient;
  repoId: string;
  constraints: ExportedConstraintsDto | undefined;
  /** Every edit was read, so that no rule can be missing. */
  isRead: boolean;
  openCode: OpenCode;
  tell: (text: string) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [said, setSaid] = useState('');
  const say = (text: string) => {
    setSaid(text);
    tell(text);
  };
  const rules = constraints?.constraints ?? [];
  return (
    <Group title="Take along">
      <div className="ex-acts">
        <button
          type="button"
          className="sp-press"
          aria-expanded={isOpen}
          data-testid="export-constraints-btn"
          title="What an agent should keep to when it goes on with these edits"
          onClick={async () => {
            setIsOpen((was) => !was);
            if (isOpen || !constraints?.promptText) return;
            const done = (await copyText(constraints.promptText)) === 'copied';
            say(done ? 'The constraints are copied.' : 'The browser did not copy the constraints.');
          }}
        >
          Copy Constraints
        </button>
        {EXPORTS.map(([format, name, type]) => (
          <button
            key={format}
            type="button"
            className="sp-press"
            data-testid={`export-${format}-btn`}
            onClick={async () => {
              try {
                const { filename, content } = await client.exportChangeReview({ repoId, format });
                save(filename, content, type);
                say(`Saved as ${filename}.`);
              } catch (cause) {
                say(cause instanceof Error ? cause.message : 'The report could not be made.');
              }
            }}
          >
            {name}
          </button>
        ))}
      </div>
      {said && (
        <p className="sp-note" data-testid="review-export-status">
          {said}
        </p>
      )}
      {isOpen && (
        <div data-testid="constraints-preview">
          {rules.length === 0 && (
            <p className="sp-note">
              {isRead ? 'These edits need none.' : 'The edits that were read need none.'}
            </p>
          )}
          {rules.map(({ id, rule, severity, evidence }) => (
            <Row
              key={id}
              className="is-text"
              name={rule}
              end={severity}
              act={
                evidence.length > 0
                  ? () => openCode({ title: 'Constraint', locs: evidence.slice(0, 3), note: rule })
                  : undefined
              }
            />
          ))}
        </div>
      )}
    </Group>
  );
}

function Tests({ of, openCode }: { of: AffectedTestsDto; openCode: OpenCode }) {
  const { provedTests, heuristicTests, uncoveredEntrypoints, gaps = [], suggestedCommand } = of;
  const tests = [...provedTests, ...heuristicTests];
  const byName = new Set(heuristicTests);
  return (
    <>
      {uncoveredEntrypoints.length > 0 && (
        <Group title="Without a test">
          <Few list={uncoveredEntrypoints}>
            {({ path, reason, loc }) => (
              <Row
                key={path}
                name={<File path={path} />}
                note={reason}
                act={() => openCode({ title: path, locs: [loc], note: reason })}
              />
            )}
          </Few>
        </Group>
      )}
      {(tests.length > 0 || suggestedCommand) && (
        <Group title="Affected tests" testId="review-affected-tests-bar">
          <Few list={tests}>
            {(one) => (
              <Row
                key={one.path}
                name={<File path={one.path} />}
                end={byName.has(one) ? 'by name only' : undefined}
                act={() => openCode({ title: one.path, locs: [{ ...one.loc, endLine: 120 }] })}
              />
            )}
          </Few>
          {suggestedCommand && (
            <Command
              text={suggestedCommand}
              testId="minimal-test-command-preview"
              copyId="copy-minimal-tests-btn"
            />
          )}
          {gaps.length > 0 && (
            <p className="sp-note">A test can be missing here. {gaps.join(' ')}</p>
          )}
        </Group>
      )}
    </>
  );
}

/** How sure a step is. Nothing is said of one that the compiler proved. */
const doubtOf = ({ backend, complete, openSites }: ImpactHopDto) => {
  if (backend === 'links') return 'by contract';
  if (backend === 'syntax') return 'by name only';
  return complete && openSites === 0 ? undefined : `${openSites} unsure`;
};

/** What the edits can reach, with the way there. */
function Reached({ of, openCode }: { of: ChangeReviewDto['blastRadius']; openCode: OpenCode }) {
  const { transitiveImpactPaths: paths = [], affectedEntrypoints, notes = [] } = of;
  const all: ImpactPathDto[] = paths.length
    ? paths
    : affectedEntrypoints.map((one) => ({
        direction: 'reverse',
        targetKind: one.kind,
        targetLabel: one.label,
        targetSubsystem: one.subsystem,
        targetLoc: one.loc,
        hopCount: one.minHops,
        pathComplete: one.pathComplete,
        totalOpenSites: one.openSites,
        hops: one.shortestPath,
      }));
  if (all.length === 0 && notes.length === 0) return null;
  return (
    <Group title="Can be affected" testId="review-impact-paths">
      <Few list={all}>
        {({ targetLabel, targetLoc, hops, direction }) => (
          <OpenRow
            key={`${direction} ${targetLabel} ${targetLoc.path} ${targetLoc.startLine}`}
            // The label names the file in brackets, which stands at the end of the line.
            name={targetLabel.replace(` (${targetLoc.path})`, '')}
            end={targetLoc.path.slice(targetLoc.path.lastIndexOf('/') + 1)}
          >
            {hops.map((hop) => (
              <Row
                key={`${hop.step} ${hop.nodeId}`}
                testId="blast-hop-btn"
                name={
                  <>
                    {hop.symbolName} <span className="ex-folder">{hop.path}</span>
                  </>
                }
                end={doubtOf(hop)}
                title={`${hop.path}:${hop.line}`}
                act={() => openCode({ title: hop.symbolName, locs: [hop.loc] })}
              />
            ))}
          </OpenRow>
        )}
      </Few>
      {notes.map((one) => (
        <p key={one} className="sp-note" data-testid="review-impact-note">
          {one}
        </p>
      ))}
    </Group>
  );
}

/** What changed since the last commit, what it breaks and what it can reach. */
export function ChangeReviewPanel({
  client,
  repoId,
  edits = 0,
  linked,
  onOpenPack: openCode,
  onAnnounce: tell,
}: {
  client: ExplorerClient;
  repoId: string;
  /** Counts the edits. With each of them it reads again. */
  edits?: number;
  linked?: readonly string[];
  onOpenPack: OpenCode;
  onAnnounce: (text: string) => void;
}) {
  const [answer, setAnswer] = useState<Answer>();
  const [error, setError] = useState<string>();
  const others = linked?.join(' ') ?? '';
  const load = useCallback(async () => {
    setError(undefined);
    try {
      setAnswer(
        await client.changeReview({
          repoId,
          ...(others ? { workspaceRepoIds: others.split(' ') } : {}),
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The edits could not be read.');
    }
  }, [client, repoId, others]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => void load(), [load, edits]);

  if (error) return <Trouble text={error} again={load} />;
  if (!answer) return <Loading />;
  const { review, affectedTests, constraints } = answer;
  const { changedFiles, blastRadius, contractDiffs, soundnessDeltas, summary } = review;
  const broken = review.invariantReport?.violations ?? [];
  const gone = blastRadius.stillUsed ?? [];
  const flows = review.dataflowFindings ?? [];
  const notRead = review.notRead ?? [];
  const nameOf = fileNames(changedFiles.map(({ path }) => path));
  const isClean = changedFiles.length === 0;
  return (
    <div className="ex-list" data-testid="explorer-review-panel">
      <h2 className="sr-only">{review.dirty ? 'Edits' : 'Clean working tree'}</h2>
      {broken.length > 0 && (
        <Group title="Broken rules" testId="review-invariant-violations">
          <Few list={broken}>
            {({ ruleId, message, evidence }) => (
              <Row
                key={`${ruleId} ${message} ${evidence[0]?.path} ${evidence[0]?.startLine}`}
                className="is-bad is-text"
                name={message}
                title={ruleId}
                act={
                  evidence.length > 0
                    ? () => openCode({ title: ruleId, locs: evidence.slice(0, 3), note: message })
                    : undefined
                }
              />
            )}
          </Few>
        </Group>
      )}
      {gone.length > 0 && (
        <Group title="Gone but still used">
          <Few list={gone}>
            {({ name, path, uses }) => (
              <Row
                key={`${path} ${name}`}
                name={name === path ? <File path={path} /> : name}
                title={path}
                note={`Used in ${[...new Set(uses.map((one) => one.path))].join(', ')}`}
                act={() => openCode({ title: name, locs: uses.slice(0, 6) })}
              />
            )}
          </Few>
        </Group>
      )}
      <Group title="Changed files">
        {isClean && (
          <p className="sp-note">
            {review.dirty ? 'No edit that could be read.' : 'Working tree matches committed HEAD.'}
          </p>
        )}
        <Few list={changedFiles} most={12}>
          {(file) => {
            const { path, status, addedLines, removedLines } = file;
            const isGone = status === 'deleted';
            return (
              <Row
                key={path}
                name={nameOf(path)}
                title={path}
                end={
                  isGone ? (
                    'deleted'
                  ) : (
                    <>
                      {status === 'added' && 'new '}
                      <Size added={addedLines} removed={removedLines} />
                    </>
                  )
                }
                act={isGone ? undefined : () => openCode({ title: path, locs: placesOf(file) })}
              />
            );
          }}
        </Few>
      </Group>
      {affectedTests && <Tests of={affectedTests} openCode={openCode} />}
      <Reached of={blastRadius} openCode={openCode} />
      {contractDiffs.length > 0 && (
        <Group title="Contracts" testId="contract-diff-table">
          <Few list={contractDiffs}>
            {({ change, kind, role, key, beforeLoc, afterLoc }) => {
              const loc = afterLoc ?? beforeLoc;
              return (
                <Row
                  key={`${change} ${kind} ${role} ${key} ${loc?.path} ${loc?.startLine}`}
                  name={key}
                  title={`${kind}, ${role}`}
                  end={change}
                  act={afterLoc && (() => openCode({ title: key, locs: [afterLoc] }))}
                />
              );
            }}
          </Few>
        </Group>
      )}
      {soundnessDeltas.length > 0 && (
        <Group title="Unsure calls">
          <Few list={soundnessDeltas}>
            {({ name, path, loc, beforeOpen, afterOpen }) => (
              <Row
                key={`${name} ${path} ${loc.startLine}`}
                name={name}
                title={path}
                end={`${beforeOpen} to ${afterOpen}`}
                act={() => openCode({ title: name, locs: [loc] })}
              />
            )}
          </Few>
        </Group>
      )}
      {(flows.length > 0 || summary.dataflowScope) && (
        <Flows
          title="Data flows in these edits"
          list={flows}
          total={summary.dataflowFindingsCount}
          scope={summary.dataflowScope}
          openCode={openCode}
        />
      )}
      {notRead.length > 0 && (
        <Group title={`Not read to the end (${notRead.length})`} testId="review-not-read">
          <Few list={notRead}>
            {({ path, reason }) => (
              <Row
                key={`${path} ${reason}`}
                name={path ? <File path={path} /> : 'The folder'}
                title={path ?? undefined}
                note={reason}
              />
            )}
          </Few>
          <p className="sp-note">What is in them or depends on them can be missing here.</p>
        </Group>
      )}
      {!isClean && (
        <Exports
          client={client}
          repoId={repoId}
          constraints={constraints}
          isRead={notRead.length === 0}
          openCode={openCode}
          tell={tell}
        />
      )}
    </div>
  );
}
