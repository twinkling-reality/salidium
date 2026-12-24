import {
  type CommitRow,
  type CompiledSteeringBrief,
  isUnchecked,
  lineDelta,
  openFailures,
  type SessionDeltaSummary,
  type SessionView,
  type SteeringActionKind,
  type SteeringIntent,
  type TurnRow,
} from '@salidium/core';
import type { ExecutionLinks } from '@salidium/project-map';
import { useMemo, useState } from 'react';
import { basename, cleanSessionTitle, timeOfDay } from '../../lib/format.ts';
import {
  checkResult,
  fileVerificationBadge,
  limitOfScope,
  noteUnderResult,
  outcomeGlyph,
} from '../../lib/outcome.ts';
import { isNoisePath, partitionFiles } from '../../lib/sessionHygiene.ts';
import { CheckNote } from '../CheckNote.tsx';
import { FileLines } from '../FileFacts.tsx';
import { InlineEvidencePopover, type InlineInspectionTarget } from './InlineEvidencePopover.tsx';

const DRIFT_SHORT_LABELS: Record<
  string,
  { short: string; tone: 'bad' | 'warn' | 'good' | 'accent' }
> = {
  regressed: { short: 'regressed', tone: 'bad' },
  invalidated: { short: '✓→?', tone: 'warn' },
  'blast-expanded': { short: '+caller', tone: 'warn' },
  'newly-proven': { short: '?→✓', tone: 'good' },
  'newly-touched': { short: 'new', tone: 'accent' },
};

export type MilestoneKind =
  | 'fail'
  | 'commit'
  | 'check'
  | 'part'
  | 'unread'
  | 'edit'
  | 'pivot'
  | 'start'
  | 'end'
  | 'chatter';

export interface ClassifiedTurn {
  turn: TurnRow;
  kind: MilestoneKind;
  repoFiles: string[];
  editsCount: number;
  readsCount: number;
  commandsCount: number;
  delegatesCount: number;
  commits: CommitRow[];
  hasPassCheck: boolean;
  isMilestone: boolean;
}

type TimelineFilter = 'milestones' | 'edits' | 'checks' | 'all';

type TimelineEntry =
  | { kind: 'turn'; item: ClassifiedTurn }
  | {
      kind: 'chatter-group';
      id: string;
      items: ClassifiedTurn[];
      readsCount: number;
      commandsCount: number;
    };

/**
 * How the checks of one turn stood when it ended. A part that passed says nothing about the rest,
 * and a check whose result could not be read proves nothing.
 */
export function turnCheckResult(
  runs: TurnRow['verifications'],
): 'fail' | 'pass' | 'part' | 'unread' | 'none' {
  if (openFailures(runs).length > 0) return 'fail';
  const passed = runs.filter((run) => run.outcome === 'pass');
  if (passed.length > 0) return passed.every((run) => run.scope === 'partial') ? 'part' : 'pass';
  return runs.length > 0 ? 'unread' : 'none';
}

export function classifyTimelineTurns(
  view: SessionView,
  cwd?: string,
): {
  items: ClassifiedTurn[];
  milestoneCount: number;
  chatterCount: number;
  editTurnCount: number;
  checkTurnCount: number;
  hasTrailingUncheckedGap: boolean;
  unverifiedRepoCount: number;
} {
  const commitByCallId = new Map<string, CommitRow>();
  for (const commit of view.changes.commits) {
    if (commit.callId) commitByCallId.set(commit.callId, commit);
  }

  const items: ClassifiedTurn[] = view.turns.map((turn, idx) => {
    const repoFiles = turn.files.filter((p) => !isNoisePath(p, cwd));
    let editsCount = 0;
    let readsCount = 0;
    let commandsCount = 0;
    let delegatesCount = 0;
    let plansCount = 0;
    const commits: CommitRow[] = [];

    for (const act of turn.activities) {
      const commit = commitByCallId.get(act.callId);
      if (commit) commits.push(commit);

      if (act.kind === 'fileEdit' || act.kind === 'fileWrite') {
        editsCount += 1;
      } else if (
        act.kind === 'fileRead' ||
        act.kind === 'search' ||
        act.kind === 'webFetch' ||
        act.kind === 'webSearch' ||
        act.kind === 'mcp'
      ) {
        readsCount += 1;
      } else if (act.kind === 'command') {
        if (!act.isVerification) commandsCount += 1;
      } else if (act.kind === 'subagent') {
        delegatesCount += 1;
      } else if (act.kind === 'plan') {
        plansCount += 1;
      }
    }

    const result = turnCheckResult(turn.verifications);
    const hasPassCheck = turn.verifications.some((v) => v.outcome === 'pass');

    let kind: MilestoneKind;
    if (result === 'fail') {
      kind = 'fail';
    } else if (commits.length > 0) {
      kind = 'commit';
    } else if (result === 'pass') {
      kind = 'check';
    } else if (result === 'part') {
      kind = 'part';
    } else if (repoFiles.length > 0 || (turn.files.length === 0 && editsCount > 0)) {
      kind = 'edit';
    } else if (result === 'unread') {
      kind = 'unread';
    } else if (plansCount > 0 || delegatesCount > 0) {
      kind = 'pivot';
    } else if (idx === 0) {
      kind = 'start';
    } else if (idx === view.turns.length - 1 && view.turns.length > 1) {
      kind = 'end';
    } else {
      kind = 'chatter';
    }

    return {
      turn,
      kind,
      repoFiles,
      editsCount,
      readsCount,
      commandsCount,
      delegatesCount,
      commits,
      hasPassCheck,
      isMilestone: kind !== 'chatter',
    };
  });

  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const unverifiedRepoCount = repoFiles.filter(isUnchecked).length;

  let lastPassIdx = -1;
  let lastEditIdx = -1;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it) continue;
    if (it.hasPassCheck) lastPassIdx = i;
    if (it.repoFiles.length > 0 || it.editsCount > 0) lastEditIdx = i;
  }

  return {
    items,
    milestoneCount: items.filter((it) => it.isMilestone).length,
    chatterCount: items.filter((it) => !it.isMilestone).length,
    editTurnCount: items.filter((it) => it.repoFiles.length > 0 || it.editsCount > 0).length,
    checkTurnCount: items.filter((it) => it.turn.verifications.length > 0 || it.kind === 'fail')
      .length,
    hasTrailingUncheckedGap: unverifiedRepoCount > 0 && lastEditIdx > lastPassIdx,
    unverifiedRepoCount,
  };
}

const KIND_LABELS: Record<Exclude<MilestoneKind, 'part'>, string> = {
  fail: 'Failed',
  commit: 'Committed',
  check: 'Checked',
  unread: 'Check, no result',
  edit: 'Edited',
  pivot: 'Pivot',
  start: 'Started',
  end: 'Latest',
  chatter: 'Explored',
};

const KIND_GLYPHS: Record<MilestoneKind, string> = {
  fail: '✗',
  commit: '●',
  check: '✓',
  part: '✓',
  unread: '?',
  edit: '±',
  pivot: '↳',
  start: '○',
  end: '◎',
  chatter: '·',
};

export function ExecutionSequenceLens({
  view,
  cwd,
  links,
  delta,
  steeringIntents,
  compiledSteering,
  onAddSteeringIntent,
  onSelectChecks,
  onRef,
}: {
  view: SessionView;
  cwd?: string;
  links?: ExecutionLinks;
  delta?: SessionDeltaSummary | null;
  steeringIntents?: ReadonlyArray<SteeringIntent>;
  compiledSteering?: CompiledSteeringBrief | null;
  onAddSteeringIntent?: (intent: {
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
  }) => void;
  onSelectChecks?: () => void;
  onRef: (ref: string) => void;
}) {
  const [inspectedTarget, setInspectedTarget] = useState<InlineInspectionTarget | null>(null);
  const [filter, setFilter] = useState<TimelineFilter>('milestones');
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(() => new Set());

  const fileRowByPath = useMemo(
    () => new Map(view.changes.files.map((f) => [f.path, f])),
    [view.changes.files],
  );

  const classified = useMemo(() => classifyTimelineTurns(view, cwd), [view, cwd]);

  const entries = useMemo<TimelineEntry[]>(() => {
    const src = classified.items;
    if (filter === 'all') {
      return src.map((item) => ({ kind: 'turn', item }));
    }
    if (filter === 'edits') {
      return src
        .filter((item) => item.repoFiles.length > 0 || item.editsCount > 0)
        .map((item) => ({ kind: 'turn', item }));
    }
    if (filter === 'checks') {
      return src
        .filter((item) => item.turn.verifications.length > 0 || item.kind === 'fail')
        .map((item) => ({ kind: 'turn', item }));
    }

    const out: TimelineEntry[] = [];
    let pendingChatter: ClassifiedTurn[] = [];
    const flushChatter = () => {
      if (pendingChatter.length === 0) return;
      const first = pendingChatter[0];
      const last = pendingChatter[pendingChatter.length - 1];
      out.push({
        kind: 'chatter-group',
        id: `chatter:${first?.turn.id ?? 0}:${last?.turn.id ?? 0}`,
        items: pendingChatter,
        readsCount: pendingChatter.reduce((sum, it) => sum + it.readsCount, 0),
        commandsCount: pendingChatter.reduce((sum, it) => sum + it.commandsCount, 0),
      });
      pendingChatter = [];
    };

    for (const item of src) {
      if (item.isMilestone) {
        flushChatter();
        out.push({ kind: 'turn', item });
      } else {
        pendingChatter.push(item);
      }
    }
    flushChatter();
    return out;
  }, [classified.items, filter]);

  const toggleGroup = (id: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const matchIntentForPath = (path: string) => {
    if (!steeringIntents || steeringIntents.length === 0) return undefined;
    return steeringIntents.find(
      (i) =>
        i.targetPath === path ||
        path.endsWith(`/${i.targetPath}`) ||
        i.targetPath.endsWith(`/${path}`) ||
        basename(i.targetPath) === basename(path),
    );
  };

  const revertOrDecoupleIntents = (steeringIntents ?? []).filter(
    (i) => i.action === 'revert-edit' || i.action === 'decouple-caller',
  );
  const rerouteIntents = (steeringIntents ?? []).filter((i) => i.action === 'reroute-via');
  const verifyIntents = (steeringIntents ?? []).filter((i) => i.action === 'verify-first');
  const hasCounterfactualSequence =
    (steeringIntents && steeringIntents.length > 0) || Boolean(compiledSteering);

  const preferredVerifyCommand =
    openFailures(view.verified.runs)[0]?.command ??
    view.verified.runs.find((r) => r.method === 'test')?.command ??
    view.verified.runs[0]?.command ??
    'pnpm test';

  const renderTurnRow = (item: ClassifiedTurn, quiet = false) => {
    const { turn, kind, repoFiles, readsCount, commandsCount, delegatesCount, commits } = item;
    const checks = turn.verifications;
    const isDeltaTurnScope = delta?.scope.kind === 'turn' && delta.scope.turnIndex !== turn.index;
    const rawPrompt = turn.headline || turn.prompt || '';
    const cleanedPrompt = cleanSessionTitle(rawPrompt);
    const promptText =
      rawPrompt.trim() && cleanedPrompt !== 'Untitled session' ? cleanedPrompt : 'Agent step';
    const [openFailure] = openFailures(checks);
    const limited = openFailure ?? (kind === 'unread' ? checks.at(-1) : undefined);
    const label =
      kind === 'part'
        ? `Check, ${limitOfScope(checks.filter((run) => run.outcome === 'pass'))}`
        : KIND_LABELS[kind];
    const contextBits: string[] = [];
    if (readsCount > 0) contextBits.push(`${readsCount} ${readsCount === 1 ? 'read' : 'reads'}`);
    if (commandsCount > 0) {
      contextBits.push(`${commandsCount} ${commandsCount === 1 ? 'cmd' : 'cmds'}`);
    }
    if (delegatesCount > 0) {
      contextBits.push(`${delegatesCount} ${delegatesCount === 1 ? 'subagent' : 'subagents'}`);
    }
    const primaryActivityRef = turn.activities[0]?.callId;

    return (
      <li
        key={turn.id}
        className={`ms-row is-kind-${kind} ${quiet ? 'is-quiet' : ''} ${isDeltaTurnScope ? 'is-delta-unchanged' : ''}`}
      >
        <span className="ms-node mono" aria-hidden="true">
          {KIND_GLYPHS[kind]}
        </span>
        <div className="ms-body">
          <div className="ms-head">
            <span className="ms-step-num mono num">#{turn.index + 1}</span>
            <span className={`ms-kind-tag is-kind-${kind}`}>{label}</span>
            {primaryActivityRef ? (
              <button
                type="button"
                className="ms-prompt"
                onClick={() => onRef(primaryActivityRef)}
                title={promptText}
              >
                {promptText}
              </button>
            ) : (
              <span className="ms-prompt" title={promptText}>
                {promptText}
              </span>
            )}
            <span className="ms-time mono">{timeOfDay(turn.startedAt)}</span>
          </div>

          {(repoFiles.length > 0 ||
            checks.length > 0 ||
            commits.length > 0 ||
            contextBits.length > 0) && (
            <div className="ms-evidence">
              {repoFiles.slice(0, 8).map((filePath) => {
                const row = fileRowByPath.get(filePath);
                const drift = delta?.driftByPath[filePath];
                const driftMeta =
                  drift && drift !== 'unchanged' ? DRIFT_SHORT_LABELS[drift] : undefined;
                const matchedIntent = matchIntentForPath(filePath);
                const verBadge = row ? fileVerificationBadge(row) : undefined;
                return (
                  <button
                    key={filePath}
                    type="button"
                    className={`ms-chip is-file mono ${matchedIntent ? 'is-planned-steer' : ''}`}
                    title={filePath}
                    onClick={(e) => {
                      if ((e.metaKey || e.ctrlKey) && row?.lastCallId) {
                        onRef(row.lastCallId);
                      } else {
                        setInspectedTarget({
                          kind: 'node',
                          nodeKind: 'modified',
                          path: filePath,
                          callId: row?.lastCallId,
                        });
                      }
                    }}
                  >
                    <span>{basename(filePath)}</span>
                    {matchedIntent && (
                      <span className="ev-word-drift" data-tone="accent">
                        {matchedIntent.action === 'revert-edit'
                          ? 'revert'
                          : matchedIntent.action === 'reroute-via'
                            ? 'reroute'
                            : 'steer'}
                      </span>
                    )}
                    {driftMeta && (
                      <span className="ev-word-drift" data-tone={driftMeta.tone}>
                        {driftMeta.short}
                      </span>
                    )}
                    {verBadge && (
                      <span
                        className={`dep-node-status ${verBadge.statusClass}`}
                        aria-hidden="true"
                      >
                        {verBadge.glyph}
                      </span>
                    )}
                  </button>
                );
              })}
              {repoFiles.length > 8 && (
                <span className="ms-quiet-meta mono">+{repoFiles.length - 8} more files</span>
              )}

              {checks.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  className={`ms-chip is-check is-outcome-${v.outcome} mono`}
                  title={v.command || v.label}
                  onClick={() => onRef(v.callId)}
                >
                  <span aria-hidden="true">{outcomeGlyph(v.outcome)}</span>
                  <span>{v.method}</span>
                  {checkResult(v) && <span className="num">{checkResult(v)}</span>}
                </button>
              ))}

              {commits.map((c) => (
                <button
                  key={c.sha}
                  type="button"
                  className="ms-chip is-commit mono"
                  onClick={() => c.callId && onRef(c.callId)}
                  title={`Commit ${c.sha}`}
                >
                  <span>commit {c.sha.slice(0, 7)}</span>
                </button>
              ))}

              {lineDelta(turn) && (
                <span className="ms-delta mono num">
                  <FileLines counts={turn} />
                </span>
              )}

              {contextBits.length > 0 && (
                <span className="ms-quiet-meta">{contextBits.join(' · ')}</span>
              )}
            </div>
          )}

          {limited && <CheckNote note={noteUnderResult(limited)} />}
          {openFailure?.failureExcerpt && (
            <p className="ms-fail-excerpt mono">{openFailure.failureExcerpt.slice(0, 220)}</p>
          )}
        </div>
      </li>
    );
  };

  return (
    <section className="ex canvas-diagram" aria-label="Milestone timeline">
      <header className="ms-header">
        <div className="ms-header-left">
          <h2 className="ex-title">Milestones</h2>
          <span className="ms-summary mono num">
            {classified.milestoneCount}{' '}
            {classified.milestoneCount === 1 ? 'milestone' : 'milestones'}
            {classified.chatterCount > 0
              ? ` · ${classified.chatterCount} quiet ${classified.chatterCount === 1 ? 'turn' : 'turns'} folded`
              : ''}
          </span>
        </div>
        <fieldset className="ms-filter-bar" aria-label="Filter timeline steps">
          <legend className="sr-only">Timeline filter</legend>
          {(
            [
              ['milestones', 'Milestones', classified.milestoneCount],
              ['edits', 'Edits', classified.editTurnCount],
              ['checks', 'Checks', classified.checkTurnCount],
              ['all', 'All turns', view.turns.length],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              className={`ms-filter-btn ${filter === key ? 'is-on' : ''}`}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
              {count > 0 && <span className="ms-filter-count mono num">{count}</span>}
            </button>
          ))}
        </fieldset>
      </header>

      {inspectedTarget && (
        <InlineEvidencePopover
          target={inspectedTarget}
          view={view}
          links={links}
          delta={delta}
          cwd={cwd}
          onClose={() => setInspectedTarget(null)}
          onRef={onRef}
          onAddSteeringIntent={onAddSteeringIntent}
          onSelectPath={(path) =>
            setInspectedTarget({
              kind: 'node',
              nodeKind: 'modified',
              path,
            })
          }
        />
      )}

      {entries.length === 0 && !hasCounterfactualSequence ? (
        <p className="muted">
          {view.turns.length === 0
            ? 'No turns recorded in this session yet.'
            : 'No turns match this filter.'}
        </p>
      ) : (
        <ol className="ms-spine">
          {entries.map((entry) => {
            if (entry.kind === 'turn') {
              return renderTurnRow(entry.item, entry.item.kind === 'chatter');
            }
            const isExpanded = expandedGroups.has(entry.id);
            const firstIdx = entry.items[0]?.turn.index ?? 0;
            const lastIdx = entry.items[entry.items.length - 1]?.turn.index ?? firstIdx;
            const spanLabel =
              entry.items.length === 1
                ? `1 exploration turn collapsed (#${firstIdx + 1})`
                : `${entry.items.length} exploration turns collapsed (#${firstIdx + 1} to #${lastIdx + 1})`;
            const summaryBits: string[] = [];
            if (entry.readsCount > 0) {
              summaryBits.push(`${entry.readsCount} ${entry.readsCount === 1 ? 'read' : 'reads'}`);
            }
            if (entry.commandsCount > 0) {
              summaryBits.push(
                `${entry.commandsCount} ${entry.commandsCount === 1 ? 'command' : 'commands'}`,
              );
            }

            return (
              <li key={entry.id} className={`ms-chatter-group ${isExpanded ? 'is-open' : ''}`}>
                <span className="ms-node is-chatter mono" aria-hidden="true">
                  ⋯
                </span>
                <div className="ms-chatter-body">
                  <button
                    type="button"
                    className="ms-chatter-toggle"
                    aria-expanded={isExpanded}
                    onClick={() => toggleGroup(entry.id)}
                  >
                    <span className="ms-chatter-title">{spanLabel}</span>
                    {summaryBits.length > 0 && (
                      <span className="ms-chatter-meta mono">{summaryBits.join(' · ')}</span>
                    )}
                    <span className="ms-chatter-action">{isExpanded ? 'Collapse' : 'Expand'}</span>
                  </button>
                  {isExpanded && (
                    <ol className="ms-chatter-nested">
                      {entry.items.map((item) => renderTurnRow(item, true))}
                    </ol>
                  )}
                </div>
              </li>
            );
          })}

          {classified.hasTrailingUncheckedGap && (
            <li className="ms-row is-gap">
              <span className="ms-node is-gap mono" aria-hidden="true">
                ?
              </span>
              <div className="ms-body">
                <div className="ms-head">
                  <span className="ms-gap-text">
                    {classified.unverifiedRepoCount}{' '}
                    {classified.unverifiedRepoCount === 1 ? 'edited file has' : 'edited files have'}{' '}
                    no passing check after this point
                  </span>
                  {onSelectChecks && (
                    <button type="button" className="ev-brief-inline-link" onClick={onSelectChecks}>
                      Open checks
                    </button>
                  )}
                </div>
              </div>
            </li>
          )}

          {hasCounterfactualSequence && (
            <li
              className="ms-row is-planned-steer"
              data-epistemic="planned"
              aria-label="Proposed counterfactual sequence"
            >
              <span className="ms-node is-planned mono" aria-hidden="true">
                →
              </span>
              <div className="ms-body">
                <div className="ms-head">
                  <span className="ms-step-num mono num">#{view.turns.length + 1}</span>
                  <span className="ms-kind-tag is-planned">Planned next step</span>
                  <span className="ms-prompt">
                    {compiledSteering?.headline ?? 'Proposed course correction'}
                  </span>
                </div>
                <div className="ms-evidence">
                  {revertOrDecoupleIntents.map((intent) => (
                    <span key={intent.id} className="ms-chip is-planned-steer mono">
                      {intent.action === 'revert-edit' ? 'revert' : 'decouple'}{' '}
                      {basename(intent.targetPath)}
                    </span>
                  ))}
                  {(compiledSteering?.decoupledCallers ?? []).map((caller) => (
                    <span key={`prot:${caller}`} className="ms-chip is-check is-outcome-pass mono">
                      ✓ protected {basename(caller)}
                    </span>
                  ))}
                  {rerouteIntents.map((intent) => (
                    <span key={intent.id} className="ms-chip is-planned-steer mono">
                      {basename(intent.targetPath)} via{' '}
                      {basename(intent.viaPath || 'shared adapter')}
                    </span>
                  ))}
                  {verifyIntents.map((intent) => (
                    <span key={intent.id} className="ms-chip is-planned-steer mono">
                      verify {basename(intent.targetPath)}
                    </span>
                  ))}
                  <span className="ms-chip is-check is-outcome-pass mono">
                    run {preferredVerifyCommand}
                  </span>
                </div>
              </div>
            </li>
          )}
        </ol>
      )}

      <footer className="ex-foot">
        <div className="ex-attribution">
          <p className="ex-mark">
            {hasCounterfactualSequence
              ? 'Observed session milestones + planned steering sequence'
              : 'Observed from session records · deterministic'}
          </p>
        </div>
      </footer>
    </section>
  );
}
