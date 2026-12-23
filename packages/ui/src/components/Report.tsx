import type { ReviewGroup, SessionView, StripView, VerdictView } from '@salidium/core';
import { useEffect, useState } from 'react';
import { shortHome } from '../lib/format.ts';
import { outcomeGlyph } from '../lib/outcome.ts';
import type { Detail, PanelId } from '../store/appStore.ts';
import { useDismiss } from './Controls.tsx';
import { Icon } from './Icon.tsx';

/**
 * One column of "where it stands", on its own, because each is now opened by the badge that
 * states its headline rather than read as one of three columns nobody asked for.
 */
export function StatusColumn({
  which,
  view,
  onRef,
}: {
  which: 'checks' | 'left' | 'review';
  view: SessionView;
  onRef: (ref: string) => void;
}) {
  return <StatusBlock view={view} detail={2} onRef={onRef} only={which} />;
}

const OUTCOME_WORD: Record<string, string> = {
  pass: 'passed',
  fail: 'failed',
  partial: 'partial',
  unknown: 'unknown',
};

const CAVEAT_TEXT: Record<string, string> = {
  'exit-inferred': 'exit code not reported, read from the output',
  'exit-masked': 'exit code hidden by a pipe',
  'output-truncated': 'output was truncated',
  'no-summary-parsed': 'no summary line found in the output',
  'exit-summary-mismatch': 'the output says passed and the exit code says failed',
};

function caveatText(caveats: string[]): string {
  return caveats
    .filter((c) => c !== 'scope-partial')
    .map((c) => CAVEAT_TEXT[c] ?? c)
    .join(' · ');
}

const AT_A_GLANCE = 6;

function StatusBlock({
  view,
  detail,
  onRef,
  only,
}: {
  view: SessionView;
  detail: Detail;
  onRef: (ref: string) => void;
  only?: 'checks' | 'left' | 'review';
}) {
  const summary = view.verified.summary;
  const attention = view.review.groups.filter((g) => g.severity !== 'info');
  const clip = <T,>(items: T[]) => (detail > 1 ? items : items.slice(0, AT_A_GLANCE));
  const more = (n: number) =>
    detail > 1 || n <= AT_A_GLANCE ? null : (
      <li className="rp-none">…{n - AT_A_GLANCE} more, under Records</li>
    );
  const show = (col: 'checks' | 'left' | 'review') => only === undefined || only === col;
  return (
    <div className={`rp-cols${only ? ' is-single' : ''}`}>
      {show('checks') && (
        <div className="rp-block" id="sec-verified">
          <h3 className="rp-title">Verified</h3>
          {summary.length === 0 ? (
            <p className="rp-none">No checks observed.</p>
          ) : (
            <ul className="rp-status">
              {summary.map((v) => {
                const caveat = caveatText(v.caveats);
                return (
                  <li key={v.id} className={`v-${v.outcome}`}>
                    <span className="rp-mark" aria-hidden="true">
                      {outcomeGlyph(v.outcome)}
                    </span>
                    <button
                      type="button"
                      className="rp-status-label"
                      onClick={() => onRef(v.callId)}
                    >
                      {v.method}
                      <span className="sr-only">{OUTCOME_WORD[v.outcome] ?? v.outcome}</span>
                      {v.counts?.total !== undefined && (
                        <span className="mono rp-counts">
                          {v.counts.passed ?? 0}/{v.counts.total}
                        </span>
                      )}
                    </button>
                    {v.scope === 'partial' && <span className="rp-subset">subset</span>}
                    {v.laterUnreadable > 0 && (
                      <span
                        className="rp-stale"
                        title={`${v.laterUnreadable} later ${v.laterUnreadable === 1 ? 'run' : 'runs'} of ${v.method} produced no readable outcome`}
                      >
                        not the latest run
                      </span>
                    )}
                    {caveat && <span className="rp-caveat">{caveat}</span>}
                    {detail > 1 && v.epistemic === 'inferred' && (
                      <span className="rp-derived">derived</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {show('left') && (
        <div className="rp-block" id="sec-left">
          <h3 className="rp-title">Remaining</h3>
          {view.left.items.length === 0 ? (
            <p className="rp-none">Nothing recorded.</p>
          ) : (
            <ul className="rp-status">
              {clip(view.left.items).map((i) => (
                <li key={i.id}>
                  <span className="rp-mark" aria-hidden="true">
                    {i.status === 'failing' ? '✕' : i.status === 'in_progress' ? '▸' : '○'}
                  </span>
                  <span>{i.text}</span>
                </li>
              ))}
              {more(view.left.items.length)}
            </ul>
          )}
        </div>
      )}

      {show('review') && (
        <div className="rp-block" id="sec-review">
          <h3 className="rp-title">Review</h3>
          {attention.length === 0 ? (
            <p className="rp-none">Nothing needs you.</p>
          ) : (
            <ul className="rp-status">
              {clip(attention).map((g) => (
                <ReviewGroupRow key={g.rule} group={g} onRef={onRef} />
              ))}
              {more(attention.length)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function ReviewGroupRow({ group, onRef }: { group: ReviewGroup; onRef: (ref: string) => void }) {
  const [open, setOpen] = useState(false);
  const one = group.items[0];
  if (group.occurrences === 1 && one)
    return (
      <li className="is-attn">
        <span className="rp-mark" aria-hidden="true">
          ⚠
        </span>
        <span>{one.summary}</span>
        {one.refs[0] && (
          <button type="button" className="link rp-ev" onClick={() => onRef(one.refs[0] as string)}>
            record
          </button>
        )}
      </li>
    );
  return (
    <li className="is-attn rp-group">
      <span className="rp-mark" aria-hidden="true">
        ⚠
      </span>
      <div className="rp-group-body">
        <button
          type="button"
          className="rp-group-head"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
        >
          <span className="rp-group-label">{group.label}</span>
          <span className="rp-group-count num">
            {group.occurrences}
            {group.items.length < group.occurrences && (
              <span className="rp-group-distinct"> · {group.items.length} distinct</span>
            )}
          </span>
        </button>
        {open && (
          <ul className="rp-group-items">
            {group.items.map((i) => (
              <li key={i.id}>
                <span className="mono" title={i.instance ?? i.label}>
                  {shortHome(i.instance ?? i.label)}
                </span>
                {i.repeats > 1 && <span className="rp-group-repeats num">×{i.repeats}</span>}
                {i.refs[0] && (
                  <button
                    type="button"
                    className="link rp-ev"
                    onClick={() => onRef(i.refs[0] as string)}
                  >
                    record
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

export function VerdictBadge({
  verdict,
  strip,
  reviewGroups,
  repoFileCount,
  rawFileCount,
  onOpen,
  onOpenChecks,
  onCopyFixPrompt,
  onRef,
}: {
  verdict: VerdictView;
  strip: StripView;
  reviewGroups?: ReadonlyArray<ReviewGroup>;
  repoFileCount?: number;
  rawFileCount?: number;
  onOpen: (panel: PanelId) => void;
  onOpenChecks?: () => void;
  onCopyFixPrompt?: () => Promise<'copied' | 'refused'>;
  onRef?: (ref: string) => void;
}) {
  const [warningsOpen, setWarningsOpen] = useState(false);
  const [fixCopied, setFixCopied] = useState(false);
  const warningsRef = useDismiss(warningsOpen, () => setWarningsOpen(false));

  useEffect(() => {
    if (!fixCopied) return;
    const t = setTimeout(() => setFixCopied(false), 1800);
    return () => clearTimeout(t);
  }, [fixCopied]);

  const headline =
    repoFileCount !== undefined &&
    rawFileCount !== undefined &&
    repoFileCount > 0 &&
    repoFileCount < rawFileCount
      ? verdict.headline.replace(
          new RegExp(`^${rawFileCount}\\s+files?\\b`),
          `${repoFileCount} ${repoFileCount === 1 ? 'file' : 'files'}`,
        )
      : verdict.headline;
  const note = [
    verdict.because,
    strip.waiting?.summary,
    verdict.epistemic === 'inferred' && !verdict.because ? 'Worked out, not observed.' : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  const handleVerdictClick = () => {
    if (onOpenChecks) onOpenChecks();
    else onOpen('checks');
  };

  const actionableGroups = (reviewGroups ?? []).filter((g) => g.severity !== 'info');
  const warningCount = actionableGroups.length > 0 ? actionableGroups.length : strip.reviewOpen;

  return (
    <div className="masthead-verdict">
      <button
        type="button"
        className="verdict-pill"
        data-tone={verdict.tone}
        onClick={handleVerdictClick}
        title={note || 'Open verification checks for this session'}
      >
        <span className="verdict-pill-dot" aria-hidden="true" />
        <span className="verdict-pill-label">{headline}</span>
      </button>
      {warningCount > 0 && (
        <div className="pop" ref={warningsRef}>
          <button
            type="button"
            className={`verdict-count ${warningsOpen ? 'is-on' : ''}`}
            data-tone="attention"
            data-testid="masthead-warnings-btn"
            aria-expanded={warningsOpen}
            onClick={() => {
              if (actionableGroups.length > 0) setWarningsOpen((o) => !o);
              else onOpen('review');
            }}
            title="Inspect warnings raised during this session"
          >
            <span className="num">{warningCount}</span>
            <span>{warningCount === 1 ? 'warning' : 'warnings'}</span>
            {actionableGroups.length > 0 && <Icon name="chevron-down" />}
          </button>
          {actionableGroups.length > 0 && (
            <div
              className={`pop-panel is-narrow masthead-warnings-pop arrives ${warningsOpen ? 'is-open' : ''}`}
              role="dialog"
              aria-label="Session warnings"
              aria-hidden={!warningsOpen || undefined}
              inert={!warningsOpen}
            >
              <div className="pop-head">
                <span>Warnings in this session</span>
              </div>
              <ul className="masthead-warnings-list">
                {actionableGroups.map((group) => {
                  const firstItem = group.items[0];
                  const firstRef = firstItem?.refs[0];
                  const rawSub = firstItem?.instance
                    ? firstItem.instance
                    : firstItem?.summary && firstItem.summary !== group.label
                      ? firstItem.summary.startsWith(`${group.label}: `)
                        ? firstItem.summary.slice(group.label.length + 2)
                        : firstItem.summary
                      : undefined;
                  const subIsInstance = Boolean(firstItem?.instance);
                  return (
                    <li key={group.rule} className="masthead-warning-item">
                      {firstRef && onRef ? (
                        <button
                          type="button"
                          className="masthead-warning-btn"
                          onClick={() => {
                            setWarningsOpen(false);
                            onRef(firstRef);
                          }}
                        >
                          <span className="masthead-warning-copy">
                            <span className="masthead-warning-title">{group.label}</span>
                            {rawSub && (
                              <span
                                className={`masthead-warning-sub${subIsInstance ? ' mono' : ''}`}
                              >
                                {rawSub}
                              </span>
                            )}
                          </span>
                          {group.occurrences > 1 && (
                            <span className="masthead-warning-count mono num">
                              {group.occurrences}x
                            </span>
                          )}
                        </button>
                      ) : (
                        <div className="masthead-warning-btn is-static">
                          <span className="masthead-warning-copy">
                            <span className="masthead-warning-title">{group.label}</span>
                            {rawSub && (
                              <span
                                className={`masthead-warning-sub${subIsInstance ? ' mono' : ''}`}
                              >
                                {rawSub}
                              </span>
                            )}
                          </span>
                          {group.occurrences > 1 && (
                            <span className="masthead-warning-count mono num">
                              {group.occurrences}x
                            </span>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              <div className="masthead-warnings-foot">
                <div className="masthead-warnings-foot-nav">
                  <button
                    type="button"
                    className="masthead-warnings-link"
                    onClick={() => {
                      setWarningsOpen(false);
                      if (onOpenChecks) onOpenChecks();
                      else onOpen('checks');
                    }}
                  >
                    Open Checks
                  </button>
                  <button
                    type="button"
                    className="masthead-warnings-link"
                    onClick={() => {
                      setWarningsOpen(false);
                      onOpen('review');
                    }}
                  >
                    Full details
                  </button>
                </div>
                {onCopyFixPrompt && (
                  <button
                    type="button"
                    className={`masthead-warnings-copy ${fixCopied ? 'is-copied' : ''}`}
                    data-testid="warnings-copy-fix-btn"
                    onClick={() => {
                      const result = onCopyFixPrompt();
                      if (result && typeof result.then === 'function') {
                        void result.then((status) => {
                          if (status === 'copied') setFixCopied(true);
                        });
                      } else {
                        setFixCopied(true);
                      }
                    }}
                  >
                    <Icon name={fixCopied ? 'check' : 'copy'} />
                    <span>{fixCopied ? 'Copied' : 'Copy fix prompt'}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {strip.remaining > 0 && (
        <button
          type="button"
          className="verdict-count"
          onClick={() => onOpen('left')}
          title="Remaining plan steps or unresolved checks"
        >
          <span className="num">{strip.remaining}</span>
          <span>left</span>
        </button>
      )}
    </div>
  );
}
