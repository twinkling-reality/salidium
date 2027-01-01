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
import { fileNames } from '../../lib/fileNames.ts';
import { keyed, Printed } from '../session/parts.tsx';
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
import { placesOf } from './projectParts.ts';
import { useLast } from './useLast.ts';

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
  tell,
}: {
  client: ExplorerClient;
  repoId: string;
  constraints: ExportedConstraintsDto | undefined;
  /** Every edit was read, so that no rule can be missing. */
  isRead: boolean;
  tell: (text: string) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [said, setSaid] = useState('');
  const say = (text: string) => {
    setSaid(text);
    tell(text);
  };
  const { constraints: rules = [], promptText = '' } = constraints ?? {};
  return (
    <Group title="Export">
      <div className="ex-acts">
        <button
          type="button"
          className="sp-press"
          aria-expanded={isOpen}
          data-testid="export-constraints-btn"
          title="What an agent should keep to when it goes on with these edits"
          onClick={async () => {
            setIsOpen((was) => !was);
            if (isOpen || !promptText) return;
            const done = (await copyText(promptText)) === 'copied';
            say(done ? 'The rules are copied.' : 'The browser did not copy the rules.');
          }}
        >
          Copy Agent Rules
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
          {/* It is written for an agent, so it stands there as what was copied, word for word. */}
          {rules.length > 0 && (
            <div className="sp-box">
              <Printed className="sp-out-text" text={promptText} name="Agent Rules" />
            </div>
          )}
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
        <Group title="Without A Test">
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
        <Group title="Affected Tests" testId="review-affected-tests-bar">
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
  return complete && openSites === 0 ? undefined : 'unsure';
};

/** The names of the code in a sentence of the engine, set as code, so that none reads like a word of it. */
function Noted({ text }: { text: string }) {
  const [, before, names, after] =
    /^(.* that uses? )(.+?)( (?:without a call|in another way).*)$/.exec(text) ?? [];
  if (!names) return text;
  return (
    <>
      {before}
      {keyed(names.split(/(, | and \d+ more)/), (one) => one).map(([key, one], at) =>
        at % 2 || !one ? one : <code key={key}>{one}</code>,
      )}
      {after}
    </>
  );
}

/** What is reached. Its part and its file stand in its label too, and the file ends the line. */
function reachedName({ targetLabel, targetSubsystem, targetLoc }: ImpactPathDto): string {
  const part = `${targetSubsystem} (`;
  return targetLabel.startsWith(part) && targetLabel.endsWith(')')
    ? targetLabel.slice(part.length, -1)
    : targetLabel.replace(` (${targetLoc.path})`, '');
}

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
    <Group title="Can Be Affected" testId="review-impact-paths">
      <Few list={all}>
        {(one) => (
          <OpenRow
            key={`${one.direction} ${one.targetLabel} ${one.targetLoc.path} ${one.targetLoc.startLine}`}
            name={reachedName(one)}
            end={one.targetLoc.path.slice(one.targetLoc.path.lastIndexOf('/') + 1)}
          >
            {one.hops.map((hop) => (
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
          <Noted text={one} />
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
  const ask = useLast();
  const load = useCallback(async () => {
    const isLast = ask();
    setError(undefined);
    try {
      const now = await client.changeReview({
        repoId,
        ...(others ? { workspaceRepoIds: others.split(' ') } : {}),
      });
      if (isLast()) setAnswer(now);
    } catch (cause) {
      if (isLast())
        setError(cause instanceof Error ? cause.message : 'The edits could not be read.');
    }
  }, [client, repoId, others, ask]);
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
        <Group title="Broken Rules" testId="review-invariant-violations">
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
        <Group title="Gone But Used">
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
      {isClean ? (
        <p className="ex-none">
          {review.dirty ? 'No edit that could be read.' : 'No changes since the last commit.'}
        </p>
      ) : (
        <Group title="Changed Files">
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
      )}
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
        <Group title="Untraced Uses">
          <Few list={soundnessDeltas}>
            {({ name, path, loc, beforeOpen, afterOpen }) => (
              <Row
                key={`${name} ${path} ${loc.startLine}`}
                name={name}
                title={path}
                end={`${beforeOpen} before, ${afterOpen} now`}
                act={() => openCode({ title: name, locs: [loc] })}
              />
            )}
          </Few>
        </Group>
      )}
      <Flows list={flows} total={summary.dataflowFindingsCount} openCode={openCode} />
      {notRead.length > 0 && (
        <Group title="Not Fully Read" testId="review-not-read">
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
          tell={tell}
        />
      )}
    </div>
  );
}
