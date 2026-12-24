import type { ReviewGroup, SessionView, StripView, VerdictView } from '@salidium/core';
import { useEffect, useRef, useState } from 'react';
import { shortHome } from '../lib/format.ts';
import type { PanelId } from '../store/appStore.ts';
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
  which: 'left' | 'review';
  view: SessionView;
  onRef: (ref: string) => void;
}) {
  return <StatusBlock view={view} onRef={onRef} only={which} />;
}

function StatusBlock({
  view,
  onRef,
  only,
}: {
  view: SessionView;
  onRef: (ref: string) => void;
  only: 'left' | 'review';
}) {
  const attention = view.review.groups.filter((g) => g.severity !== 'info');
  return (
    <div className="rp-cols is-single">
      {only === 'left' && (
        <div className="rp-block" id="sec-left">
          <h3 className="rp-title">Remaining</h3>
          {view.left.items.length === 0 ? (
            <p className="rp-none">Nothing recorded.</p>
          ) : (
            <ul className="rp-status">
              {view.left.items.map((i) => (
                <li key={i.id}>
                  <span className="rp-mark" aria-hidden="true">
                    {i.status === 'failing' ? '✕' : i.status === 'in_progress' ? '▸' : '○'}
                  </span>
                  <span>{i.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {only === 'review' && (
        <div className="rp-block" id="sec-review">
          <h3 className="rp-title">Review</h3>
          {attention.length === 0 ? (
            <p className="rp-none">Nothing needs you.</p>
          ) : (
            <ul className="rp-status">
              {attention.map((g) => (
                <ReviewGroupRow key={g.rule} group={g} onRef={onRef} />
              ))}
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

/**
 * Says the verdict of a running session when it turns, for someone who hears the page. The count
 * of files in the headline grows with every edit, which is not worth interrupting anybody for.
 */
export function VerdictAnnouncer({ verdict }: { verdict: VerdictView }) {
  const [said, setSaid] = useState('');
  const known = useRef(verdict.tone);
  useEffect(() => {
    if (known.current === verdict.tone) return;
    known.current = verdict.tone;
    setSaid(verdict.headline);
  }, [verdict.tone, verdict.headline]);
  return (
    <span className="sr-only" aria-live="polite">
      {said}
    </span>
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
  onOpenChecks: () => void;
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
          new RegExp(`^(At least )?${rawFileCount}\\s+files?\\b`),
          (_, atLeast = '') =>
            `${atLeast}${repoFileCount} ${repoFileCount === 1 ? 'file' : 'files'}`,
        )
      : verdict.headline;
  const note = [
    verdict.because,
    strip.waiting?.summary,
    verdict.epistemic === 'inferred' && !verdict.because ? 'Worked out, not observed.' : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  const actionableGroups = (reviewGroups ?? []).filter((g) => g.severity !== 'info');
  const warningCount = actionableGroups.length > 0 ? actionableGroups.length : strip.reviewOpen;

  return (
    <div className="masthead-verdict">
      <button
        type="button"
        className="verdict-pill"
        data-tone={verdict.tone}
        onClick={onOpenChecks}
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
                      onOpenChecks();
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
