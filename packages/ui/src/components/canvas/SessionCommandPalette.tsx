import {
  type FileRow,
  isUnchecked,
  lineDelta,
  parseSteeringCommand,
  type SessionDeltaSummary,
  type SessionStructuralSummary,
  type SessionView,
  type SteeringActionKind,
  sourceOf,
} from '@salidium/core';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UiExecutionLinks } from '../../api/client.ts';
import { basename } from '../../lib/format.ts';
import {
  matchCommands,
  matchSessions,
  matchWords,
  type PaletteCommand,
} from '../../lib/paletteSearch.ts';
import type { VerificationTruth } from '../../lib/sessionHygiene.ts';
import { splitDisplayPath } from '../../lib/sessionHygiene.ts';
import { answerSessionQuery } from '../../lib/sessionQuery.ts';
import { useReturnFocus } from '../../lib/useReturnFocus.ts';
import { useSettled } from '../../lib/useSettled.ts';
import { useAppStore } from '../../store/appStore.ts';
import { FileLangMark, FileNameLabel } from '../FileLangMark.tsx';
import { Icon, type IconName } from '../Icon.tsx';
import type { PrimarySessionTab } from './SessionDock.tsx';

export interface SessionCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  activeTab: PrimarySessionTab;
  onSelectTab: (tab: PrimarySessionTab) => void;
  view: SessionView;
  repoFiles: ReadonlyArray<FileRow>;
  truth: VerificationTruth;
  cwd?: string;
  resolvedLinks?: UiExecutionLinks;
  activeDelta?: SessionDeltaSummary | null;
  structural?: SessionStructuralSummary | null;
  activeFilterQuery: string;
  hasActiveScope: boolean;
  steerCount: number;
  canPersonalize: boolean;
  personalized: boolean;
  hasRewind: boolean;
  rewoundActive: boolean;
  detailLevel: 'summary' | 'standard' | 'full';
  onSelectDetailLevel: (level: 'summary' | 'standard' | 'full') => void;
  onOpenFilter: (presetQuery?: string) => void;
  onClearFilter: () => void;
  onOpenSteer: () => void;
  onApplySteeringCommand: (cmd: {
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
    note?: string;
  }) => void;
  onOpenRewind: () => void;
  onLive?: () => void;
  onOpenPersonalize: () => void;
  onOpenAppearance: () => void;
  onOpenAsk?: (query?: string) => void;
  onRef: (ref: string) => void;
  sessionId: string;
  /** Toolbar and menu controls that live outside the report. Listed only when searched for. */
  menuCommands?: ReadonlyArray<PaletteCommand>;
}

const LIST_ID = 'session-cmdk-list';
const optionId = (index: number) => `session-cmdk-option-${index}`;

const NO_SESSIONS = {};
const NO_COMMANDS: ReadonlyArray<PaletteCommand> = [];

interface CommandItem {
  id: string;
  group: 'Run' | 'Actions' | 'Views' | 'Sessions' | 'Edited files' | 'Review' | 'Turns';
  label: string;
  sub?: string;
  meta?: string;
  metaTone?: 'warn' | 'bad' | 'good' | 'accent';
  shortcut?: string;
  icon?: IconName;
  filePath?: string;
  fileName?: string;
  keywords?: string;
  onSelect: () => void;
}

const VIEW_ITEMS: ReadonlyArray<{
  key: PrimarySessionTab;
  label: string;
  shortcut: string;
  icon: IconName;
  keywords: string;
}> = [
  {
    key: 'brief',
    label: 'Brief',
    shortcut: '1',
    icon: 'record',
    keywords: 'summary narrative why how reason',
  },
  {
    key: 'system',
    label: 'Overview',
    shortcut: '2',
    icon: 'where',
    keywords: 'architecture modules topology files',
  },
  {
    key: 'sequence',
    label: 'Steps',
    shortcut: '3',
    icon: 'commit',
    keywords: 'timeline turns milestones sequence',
  },
  {
    key: 'verification',
    label: 'Checks',
    shortcut: '4',
    icon: 'check',
    keywords: 'tests verification coverage review',
  },
];

function nextDetailLevel(level: 'summary' | 'standard' | 'full'): 'summary' | 'standard' | 'full' {
  if (level === 'summary') return 'standard';
  if (level === 'standard') return 'full';
  return 'summary';
}

export function SessionCommandPalette({
  open,
  onClose,
  activeTab,
  onSelectTab,
  view,
  repoFiles,
  truth,
  cwd,
  resolvedLinks,
  activeDelta,
  structural,
  activeFilterQuery,
  hasActiveScope,
  steerCount,
  canPersonalize,
  personalized,
  hasRewind,
  rewoundActive,
  detailLevel,
  onSelectDetailLevel,
  onOpenFilter,
  onClearFilter,
  onOpenSteer,
  onApplySteeringCommand,
  onOpenRewind,
  onLive,
  onOpenPersonalize,
  onOpenAppearance,
  onOpenAsk,
  onRef,
  sessionId,
  menuCommands = NO_COMMANDS,
}: SessionCommandPaletteProps) {
  // Read only while open, so a closed palette does no work when another session moves.
  const singleKeys = useAppStore((s) => s.singleKeyShortcuts);
  const sessions = useAppStore((s) => (open ? s.sessions : NO_SESSIONS));
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  useReturnFocus(open, modalRef);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelectedIndex(0);
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      const frame = requestAnimationFrame(() => inputRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
    const timer = setTimeout(() => inputRef.current?.focus(), 0);
    return () => clearTimeout(timer);
  }, [open]);

  const trimmed = query.trim();

  const parsedSteer = useMemo(
    () => (trimmed ? parseSteeringCommand(trimmed, view, resolvedLinks) : null),
    [trimmed, view, resolvedLinks],
  );

  const isAlgebraSyntax = useMemo(
    () =>
      Boolean(
        trimmed &&
          /^(?:drift:|status:|file:|turn:|since\s+last\s+pass|unverified\s+files|failed\s+checks|unedited\s+callers)/i.test(
            trimmed,
          ),
      ),
    [trimmed],
  );

  const queryAnswer = useMemo(
    () =>
      trimmed.length >= 2
        ? answerSessionQuery(trimmed, view, repoFiles, truth, cwd, {
            links: resolvedLinks,
            delta: activeDelta,
            structural,
          })
        : null,
    [trimmed, view, repoFiles, truth, cwd, resolvedLinks, activeDelta, structural],
  );

  const items = useMemo<CommandItem[]>(() => {
    const q = trimmed.toLowerCase();
    const list: CommandItem[] = [];

    if (parsedSteer) {
      list.push({
        id: 'cmd-apply-steer',
        group: 'Run',
        label: `Steer: ${parsedSteer.action.replaceAll('-', ' ')} ${basename(parsedSteer.targetPath)}`,
        sub: parsedSteer.viaPath
          ? `via ${basename(parsedSteer.viaPath)}`
          : 'Adds planned directive',
        shortcut: '↵',
        icon: 'edit',
        onSelect: () => {
          onApplySteeringCommand(parsedSteer);
          onClose();
        },
      });
    }

    if (isAlgebraSyntax) {
      list.push({
        id: 'cmd-apply-filter',
        group: 'Run',
        label: `Filter canvas by "${trimmed}"`,
        sub: 'Highlights matching files and callers',
        shortcut: '↵',
        icon: 'filter',
        onSelect: () => {
          onOpenFilter(trimmed);
          onClose();
        },
      });
    }

    const pushAsk = () => {
      if (
        !onOpenAsk ||
        trimmed.length < 2 ||
        parsedSteer ||
        isAlgebraSyntax ||
        !queryAnswer ||
        !(queryAnswer.looksLikeQuestion || queryAnswer.coverage === 'needs-synthesis')
      )
        return;
      list.push({
        id: 'cmd-open-ask',
        group: 'Run',
        label: `Inspect answer: "${trimmed}"`,
        sub:
          queryAnswer.coverage === 'direct'
            ? 'Open the answer and its evidence'
            : 'Open the evidence found in this session',
        shortcut: '↵',
        icon: 'help',
        onSelect: () => {
          onOpenAsk(trimmed);
          onClose();
        },
      });
    };
    if (queryAnswer?.looksLikeQuestion) pushAsk();

    const actionItems: CommandItem[] = [];
    if (activeFilterQuery || hasActiveScope) {
      actionItems.push({
        id: 'act-clear-filter',
        group: 'Actions',
        label: 'Clear active filter and scope',
        sub: activeFilterQuery || 'Showing narrowed scope',
        icon: 'close',
        keywords: 'reset clear filter scope',
        onSelect: () => {
          onClearFilter();
          onClose();
        },
      });
    }

    if (truth.repoUnverified > 0 && activeFilterQuery.toLowerCase() !== 'unverified files') {
      actionItems.push({
        id: 'act-filter-unverified',
        group: 'Actions',
        label: `Filter to unverified files (${truth.repoUnverified})`,
        shortcut: 'F',
        icon: 'filter',
        keywords: 'filter scope unverified unchecked status',
        onSelect: () => {
          onOpenFilter('unverified files');
          onClose();
        },
      });
    } else {
      actionItems.push({
        id: 'act-filter-open',
        group: 'Actions',
        label: 'Filter and scope',
        shortcut: 'F',
        icon: 'filter',
        keywords: 'filter scope drift subagent turn',
        onSelect: () => {
          onOpenFilter();
          onClose();
        },
      });
    }

    if (onOpenAsk) {
      actionItems.push({
        id: 'act-ask',
        group: 'Actions',
        label: 'Ask about this session',
        sub: 'Answered from what was recorded',
        shortcut: '?',
        icon: 'help',
        keywords: 'ask question qa why explain summary claims failed unverified',
        onSelect: () => {
          onOpenAsk(trimmed.length >= 2 ? trimmed : undefined);
          onClose();
        },
      });
    }

    actionItems.push({
      id: 'act-steer',
      group: 'Actions',
      label: 'Draft next instructions (Steer)',
      meta: steerCount > 0 ? `${steerCount} planned` : undefined,
      metaTone: steerCount > 0 ? 'accent' : undefined,
      shortcut: 'S',
      icon: 'edit',
      keywords: 'steer prompt instructions revert reroute',
      onSelect: () => {
        onOpenSteer();
        onClose();
      },
    });

    if (rewoundActive && onLive) {
      actionItems.push({
        id: 'act-back-live',
        group: 'Actions',
        label: 'Return to live session',
        shortcut: 'L',
        icon: 'live',
        keywords: 'live rewind exit snapshot',
        onSelect: () => {
          onLive();
          onClose();
        },
      });
    }

    if (hasRewind) {
      actionItems.push({
        id: 'act-rewind',
        group: 'Actions',
        label: `Rewind session timeline (${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'})`,
        shortcut: 'R',
        icon: 'history',
        keywords: 'rewind timeline scrub history replay',
        onSelect: () => {
          onOpenRewind();
          onClose();
        },
      });
    }

    if (canPersonalize) {
      actionItems.push({
        id: 'act-personalize',
        group: 'Actions',
        label: personalized ? 'Edit personalized terms' : 'Personalize explanation terms',
        shortcut: 'P',
        icon: 'sparkles',
        keywords: 'personalize terms analogies style',
        onSelect: () => {
          onOpenPersonalize();
          onClose();
        },
      });
    }

    // Elsewhere only for who looks for it: it says nothing about the view that is open.
    if (activeTab === 'system' || q) {
      const next = nextDetailLevel(detailLevel);
      actionItems.push({
        id: 'act-detail',
        group: 'Actions',
        label: `Overview detail: ${detailLevel}`,
        sub: `Switch to ${next}`,
        icon: 'sliders',
        keywords: 'overview detail details level more less summary standard full density',
        onSelect: () => {
          onSelectDetailLevel(next);
          if (activeTab !== 'system') onSelectTab('system');
          onClose();
        },
      });
    }

    actionItems.push({
      id: 'act-appearance',
      group: 'Actions',
      label: 'Appearance and theme',
      shortcut: '⌘,',
      icon: 'settings',
      keywords:
        'theme surface dark light mode accent colors contrast density layout sections keyboard shortcuts settings customize customise preferences look',
      onSelect: () => {
        onOpenAppearance();
        onClose();
      },
    });

    for (const action of actionItems) {
      if (!q || matchWords(q, `${action.label} ${action.sub ?? ''} ${action.keywords ?? ''}`)) {
        list.push(action);
      }
    }

    for (const command of matchCommands(q, menuCommands)) {
      list.push({
        id: `menu-${command.id}`,
        group: 'Actions',
        label: command.label,
        icon: command.icon,
        onSelect: () => {
          command.run();
          onClose();
        },
      });
    }
    // Who types "delete" means the action, so Enter must not ask a question about the word.
    if (!queryAnswer?.looksLikeQuestion) pushAsk();

    for (const v of VIEW_ITEMS) {
      if (!q || matchWords(q, `${v.label} ${v.keywords}`)) {
        list.push({
          id: `view-${v.key}`,
          group: 'Views',
          label: v.label,
          meta: activeTab === v.key ? 'Current' : undefined,
          shortcut: v.shortcut,
          icon: v.icon,
          onSelect: () => {
            onSelectTab(v.key);
            onClose();
          },
        });
      }
    }

    for (const session of matchSessions(q, Object.values(sessions), sessionId)) {
      list.push({
        id: `session-${session.id}`,
        group: 'Sessions',
        label: session.title,
        sub: session.project,
        icon: 'record',
        onSelect: () => {
          useAppStore.getState().select(session.id);
          onClose();
        },
      });
    }

    const filesSource = repoFiles.length > 0 ? repoFiles : view.changes.files;
    const matchedFiles = q
      ? queryAnswer && queryAnswer.matchedFiles.length > 0
        ? queryAnswer.matchedFiles
        : filesSource
            .filter((f) => f.path.toLowerCase().includes(q))
            .slice(0, 6)
            .map((f) => {
              const split = splitDisplayPath(f.path, cwd);
              return {
                path: f.path,
                name: split.name,
                dir: split.dir,
                verifiedAfter: f.verifiedAfter,
                lines: lineDelta(f),
                inferred: f.inferred,
                shared: f.shared,
                aside: f.aside,
                callId: f.lastCallId,
              };
            })
      : filesSource.slice(0, 5).map((f) => {
          const split = splitDisplayPath(f.path, cwd);
          return {
            path: f.path,
            name: split.name,
            dir: split.dir,
            verifiedAfter: f.verifiedAfter,
            lines: lineDelta(f),
            inferred: f.inferred,
            shared: f.shared,
            aside: f.aside,
            callId: f.lastCallId,
          };
        });

    for (const f of matchedFiles) {
      list.push({
        id: `file-${f.path}`,
        group: 'Edited files',
        label: f.name,
        filePath: f.path,
        fileName: f.name,
        sub: [f.dir, sourceOf(f)].filter(Boolean).join(' · ') || undefined,
        meta: f.lines,
        metaTone: f.verifiedAfter ? 'good' : isUnchecked(f) ? 'warn' : undefined,
        onSelect: () => {
          onRef(f.callId);
          onClose();
        },
      });
    }

    if (q && queryAnswer) {
      for (const group of queryAnswer.matchedReviews.slice(0, 3)) {
        list.push({
          id: `rev-${group.rule}`,
          group: 'Review',
          label: group.label,
          meta: `${group.occurrences}x`,
          metaTone: 'warn',
          icon: 'flag',
          onSelect: () => {
            const ref = group.items[0]?.refs[0];
            if (ref) onRef(ref);
            else onSelectTab('verification');
            onClose();
          },
        });
      }

      for (const t of queryAnswer.matchedTurns.slice(0, 3)) {
        list.push({
          id: `turn-${t.index}`,
          group: 'Turns',
          label: t.title,
          meta: `#${t.index + 1}`,
          icon: 'commit',
          onSelect: () => {
            if (t.callId) onRef(t.callId);
            else onSelectTab('sequence');
            onClose();
          },
        });
      }
    }

    return list;
  }, [
    trimmed,
    parsedSteer,
    isAlgebraSyntax,
    activeFilterQuery,
    hasActiveScope,
    truth.repoUnverified,
    steerCount,
    rewoundActive,
    onLive,
    hasRewind,
    view.turns.length,
    canPersonalize,
    personalized,
    activeTab,
    detailLevel,
    repoFiles,
    view.changes.files,
    queryAnswer,
    cwd,
    onApplySteeringCommand,
    onClose,
    onOpenFilter,
    onClearFilter,
    onOpenSteer,
    onOpenRewind,
    onOpenPersonalize,
    onSelectDetailLevel,
    onOpenAppearance,
    onOpenAsk,
    onSelectTab,
    onRef,
    menuCommands,
    sessions,
    sessionId,
  ]);

  // That nothing in the session holds the word says nothing beside a command that does.
  const shownAnswer =
    queryAnswer?.intent === 'general' &&
    queryAnswer.evidence.length === 0 &&
    items.some((item) => item.id !== 'cmd-open-ask')
      ? null
      : queryAnswer;

  // Said once typing has paused, or every letter would be read over the last.
  const outcome = !open
    ? ''
    : [
        trimmed.length >= 2 ? (shownAnswer?.summary ?? '') : '',
        items.length === 0
          ? `No match for ${trimmed}.`
          : `${items.length} ${items.length === 1 ? 'result' : 'results'}.`,
      ]
        .filter(Boolean)
        .join(' ');
  const announcement = useSettled(outcome, 500);

  const clampedIndex = items.length === 0 ? 0 : Math.min(selectedIndex, items.length - 1);

  useEffect(() => {
    if (!open) return;
    const moveTo = (index: number) => {
      setSelectedIndex(index);
      document.getElementById(optionId(index))?.scrollIntoView({ block: 'nearest' });
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveTo(items.length > 0 ? (clampedIndex + 1) % items.length : 0);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveTo(items.length > 0 ? (clampedIndex - 1 + items.length) % items.length : 0);
      } else if (e.key === 'Enter' && e.target === inputRef.current) {
        // Only from the field. A focused button is pressed by its own Enter.
        const active = items[clampedIndex];
        if (active) {
          e.preventDefault();
          active.onSelect();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, items, clampedIndex, onClose]);

  if (!open) return null;

  const grouped: Array<{
    group: CommandItem['group'];
    rows: Array<{ item: CommandItem; idx: number }>;
  }> = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item) continue;
    const last = grouped[grouped.length - 1];
    if (last && last.group === item.group) {
      last.rows.push({ item, idx });
    } else {
      grouped.push({ group: item.group, rows: [{ item, idx }] });
    }
  }

  const palette = (
    // biome-ignore lint/a11y/noStaticElementInteractions: backdrop dismisses modal on outside pointer click.
    <div
      className="session-cmdk-backdrop"
      data-testid="session-cmdk-palette"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="session-cmdk-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Session commands and search"
      >
        <div className="session-cmdk-input-row">
          <Icon name="search" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={items.length > 0}
            aria-controls={LIST_ID}
            aria-autocomplete="list"
            aria-activedescendant={items.length > 0 ? optionId(clampedIndex) : undefined}
            className="session-cmdk-input"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
            }}
            placeholder="Ask a question, find a session or file, or run action..."
            aria-label="Ask a question, find a session or file, or run action"
            spellCheck={false}
            autoComplete="off"
          />
          <button
            type="button"
            className="session-cmdk-esc mono"
            onClick={onClose}
            aria-label="Close command menu"
          >
            Esc
          </button>
        </div>

        {trimmed.length >= 2 && shownAnswer && (
          <div className="session-cmdk-summary" data-tone={shownAnswer.tone}>
            <span>{shownAnswer.summary}</span>
            <div className="session-cmdk-summary-actions">
              {onOpenAsk && (
                <button
                  type="button"
                  className="session-cmdk-summary-btn"
                  data-testid="cmdk-open-answer-btn"
                  onClick={() => {
                    onOpenAsk(trimmed);
                    onClose();
                  }}
                >
                  Open answer
                </button>
              )}
              {shownAnswer.suggestedAction && (
                <button
                  type="button"
                  className="session-cmdk-summary-btn"
                  onClick={() => {
                    const kind = shownAnswer.suggestedAction?.kind;
                    if (kind === 'checks') onSelectTab('verification');
                    else if (kind === 'steps') onSelectTab('sequence');
                    else if (kind === 'overview') onSelectTab('system');
                    else if (kind === 'steer') onOpenSteer();
                    else if (kind === 'explorer' && shownAnswer.suggestedAction?.explorerHref) {
                      window.location.hash = shownAnswer.suggestedAction.explorerHref;
                    } else if (kind === 'filter-unverified') {
                      onOpenFilter(shownAnswer.suggestedAction?.filterQuery ?? 'unverified files');
                    }
                    onClose();
                  }}
                >
                  {shownAnswer.suggestedAction.label}
                </button>
              )}
            </div>
          </div>
        )}

        <div
          id={LIST_ID}
          className="session-cmdk-list scroll-fade"
          role="listbox"
          aria-label="Session commands"
        >
          {grouped.length === 0 ? (
            <p className="session-cmdk-empty">
              No matching sessions, files, checks, or actions for "{trimmed}".
            </p>
          ) : (
            grouped.map(({ group, rows }) => (
              <div key={group} className="session-cmdk-group">
                <div className="session-cmdk-group-label">{group}</div>
                {rows.map(({ item, idx }) => {
                  const active = idx === clampedIndex;
                  return (
                    <button
                      key={item.id}
                      id={optionId(idx)}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`session-cmdk-row ${active ? 'is-active' : ''}`}
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={item.onSelect}
                    >
                      <span className="session-cmdk-row-lead">
                        {item.filePath ? (
                          <FileLangMark path={item.filePath} />
                        ) : item.icon ? (
                          <Icon name={item.icon} />
                        ) : null}
                        <span className={`session-cmdk-row-label ${item.filePath ? 'mono' : ''}`}>
                          {item.filePath && item.fileName ? (
                            <FileNameLabel name={item.fileName} path={item.filePath} />
                          ) : (
                            item.label
                          )}
                        </span>
                        {item.sub && (
                          <span className={`session-cmdk-row-sub ${item.filePath ? 'mono' : ''}`}>
                            {item.sub}
                          </span>
                        )}
                      </span>
                      <span className="session-cmdk-row-end">
                        {item.meta && (
                          <span
                            className={`session-cmdk-row-meta mono num ${item.metaTone ? `is-${item.metaTone}` : ''}`}
                          >
                            {item.meta}
                          </span>
                        )}
                        {item.shortcut && (singleKeys || !/^[A-Z0-9?]$/.test(item.shortcut)) && (
                          <kbd className="session-cmdk-kbd mono">{item.shortcut}</kbd>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <p className="sr-only" aria-live="polite">
          {announcement}
        </p>

        <div className="session-cmdk-foot" aria-hidden="true">
          <span>
            <kbd className="mono">↑↓</kbd> Navigate
          </span>
          <span>
            <kbd className="mono">↵</kbd> Select
          </span>
        </div>
      </div>
    </div>
  );
  // On the body, because the report is a size container and so a stacking context: painted inside
  // it, no z-index lifts the palette over the toolbar. Inline where there is no body to reach.
  return typeof document !== 'undefined' && document.body
    ? createPortal(palette, document.body)
    : palette;
}
