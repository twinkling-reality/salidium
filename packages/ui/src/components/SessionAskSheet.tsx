import type { FileRow, SessionStructuralSummary, SessionView } from '@salidium/core';
import type {
  ProviderId,
  SessionAskCitation,
  SessionAskErrorCode,
  SessionAskResponse,
} from '@salidium/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, type UiExecutionLinks } from '../api/client.ts';
import { buildAskFollowUpPrompt } from '../lib/agentPrompts.ts';
import { copyText } from '../lib/copy.ts';
import { activeExplanationCadence } from '../lib/explanationMode.ts';
import { modelName } from '../lib/modelName.ts';
import {
  cleanModelLabel,
  partitionFiles,
  summarizeVerificationTruth,
} from '../lib/sessionHygiene.ts';
import {
  answerSessionQuery,
  getSessionStarterQuestions,
  type SessionQueryEvidenceItem,
  type SessionQuerySuggestedAction,
} from '../lib/sessionQuery.ts';
import { useSettled } from '../lib/useSettled.ts';
import { useAppStore } from '../store/appStore.ts';
import { CheckNote } from './CheckNote.tsx';
import { FileLangMark, FileNameLabel } from './FileLangMark.tsx';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';

export interface SessionAskSheetProps {
  sessionId: string;
  sessionTitle?: string;
  provider: ProviderId;
  cwd: string;
  gitBranch?: string;
  view: SessionView;
  liveLatestSeq: number;
  links?: UiExecutionLinks;
  structural?: SessionStructuralSummary | null;
  initialQuery?: string;
  initialQueryNonce?: number;
  onRef: (ref: string) => void;
  onFocusPath: (path: string) => void;
  onAction: (action: SessionQuerySuggestedAction) => void;
  onOpenModels: () => void;
}

interface ModelSynthesisState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  forQuery?: string;
  response?: SessionAskResponse;
  error?: string;
  errorCode?: SessionAskErrorCode;
}

const EPISTEMIC_LABEL: Record<string, string> = {
  observed: 'Observed',
  inferred: 'Inferred',
  reported: 'Reported',
  planned: 'Planned',
  explained: 'Explained',
};

const CONFIDENCE_LABEL: Record<SessionAskResponse['confidence'], string> = {
  supported: 'Supported',
  partial: 'Partial evidence',
  insufficient: 'Insufficient evidence',
};

const FOLLOWUP_PRONOUN_RE = /\b(it|its|that|this|those|them|they|same|also|more)\b/i;

function evidenceKindIcon(kind: SessionQueryEvidenceItem['kind']) {
  switch (kind) {
    case 'check':
      return 'check' as const;
    case 'review':
      return 'flag' as const;
    case 'command':
      return 'terminal' as const;
    case 'commit':
      return 'commit' as const;
    case 'subagent':
      return 'delegate' as const;
    case 'caller':
      return 'where' as const;
    case 'turn':
      return 'history' as const;
    case 'claim':
      return 'record' as const;
    default:
      return 'diff' as const;
  }
}

export function SessionAskSheet({
  sessionId,
  sessionTitle,
  provider,
  cwd,
  gitBranch,
  view,
  liveLatestSeq,
  links,
  structural,
  initialQuery,
  initialQueryNonce = 0,
  onRef,
  onFocusPath,
  onAction,
  onOpenModels,
}: SessionAskSheetProps) {
  const api = useAppStore((s) => s.api);
  const explainer = useAppStore((s) => s.explainer);
  const loadExplainer = useAppStore((s) => s.loadExplainer);
  const authRealm = useAppStore((s) => s.authRealm);

  const [draft, setDraft] = useState(initialQuery ?? '');
  const [activeQuery, setActiveQuery] = useState(initialQuery?.trim() ?? '');
  const [recentQueries, setRecentQueries] = useState<string[]>([]);
  const [modelState, setModelState] = useState<ModelSynthesisState>({ status: 'idle' });
  const [copiedSource, setCopiedSource] = useState<'local' | 'model' | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastSessionIdRef = useRef(sessionId);
  /** The last question a model answered, so "why did it happen?" can be sent with what "it" is. */
  const lastAnswerRef = useRef<{ question: string; response: SessionAskResponse } | null>(null);

  const isCompanion = authRealm === 'companion-readonly';

  useEffect(() => {
    if (api && !explainer && !isCompanion) {
      loadExplainer();
    }
  }, [api, explainer, isCompanion, loadExplainer]);

  // Reset ephemeral state when switching sessions.
  useEffect(() => {
    if (lastSessionIdRef.current !== sessionId) {
      lastSessionIdRef.current = sessionId;
      abortRef.current?.abort();
      abortRef.current = null;
      lastAnswerRef.current = null;
      setDraft(initialQuery ?? '');
      setActiveQuery(initialQuery?.trim() ?? '');
      setRecentQueries([]);
      setModelState({ status: 'idle' });
      setCopiedSource(null);
    }
  }, [sessionId, initialQuery]);

  // Sync explicit initial queries sent from Cmd+K or ? shortcut.
  useEffect(() => {
    if (initialQueryNonce === 0) return;
    if (initialQuery?.trim()) {
      const next = initialQuery.trim();
      abortRef.current?.abort();
      abortRef.current = null;
      setDraft(next);
      setActiveQuery(next);
      setModelState({ status: 'idle' });
      setRecentQueries((prev) => [next, ...prev.filter((q) => q !== next)].slice(0, 4));
    }
    inputRef.current?.focus();
  }, [initialQuery, initialQueryNonce]);

  // Focus input on initial mount.
  useEffect(() => {
    inputRef.current?.focus();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!copiedSource) return;
    const timer = setTimeout(() => setCopiedSource(null), 1800);
    return () => clearTimeout(timer);
  }, [copiedSource]);

  const { repoFiles } = useMemo(
    () => partitionFiles(view.changes.files, cwd),
    [view.changes.files, cwd],
  );
  const truth = useMemo(() => summarizeVerificationTruth(view, repoFiles), [view, repoFiles]);
  const starterQuestions = useMemo(
    () => getSessionStarterQuestions(view, repoFiles, links, structural),
    [view, repoFiles, links, structural],
  );

  const localAnswer = useMemo(() => {
    if (activeQuery.length < 2) return null;
    return answerSessionQuery(activeQuery, view, repoFiles, truth, cwd, { links, structural });
  }, [activeQuery, view, repoFiles, truth, cwd, links, structural]);

  const submitQuestion = useCallback((raw: string) => {
    const clean = raw.trim();
    if (clean.length < 2) return;
    abortRef.current?.abort();
    abortRef.current = null;
    setDraft(clean);
    setActiveQuery(clean);
    setModelState({ status: 'idle' });
    setRecentQueries((prev) => [clean, ...prev.filter((q) => q !== clean)].slice(0, 4));
  }, []);

  // Determine Layer 2 model synthesis eligibility strictly matching Settings > Models rules.
  const synthesisEligibility = useMemo(() => {
    if (isCompanion) {
      return { kind: 'hidden' as const };
    }
    if (!explainer) {
      return { kind: 'loading-settings' as const };
    }
    const cadence = activeExplanationCadence(explainer);
    if (explainer.envOff) {
      return {
        kind: 'blocked' as const,
        reason: 'Model synthesis is disabled by the daemon environment.',
        canOpenModels: false,
      };
    }
    if (cadence === 'off') {
      return {
        kind: 'blocked' as const,
        reason: 'Model synthesis is off in Local only mode.',
        canOpenModels: true,
      };
    }
    const ollamaSelected = explainer.activeBackend === 'ollama';
    if (provider === 'opencode' && !ollamaSelected) {
      return {
        kind: 'blocked' as const,
        reason:
          'Hosted models do not run on OpenCode sessions. Choose a local Ollama model in Models.',
        canOpenModels: true,
      };
    }
    if (ollamaSelected) {
      if (explainer.ollama?.refused) {
        return {
          kind: 'blocked' as const,
          reason: `Ollama address refused: ${explainer.ollama.refused}.`,
          canOpenModels: true,
        };
      }
      if (!explainer.activeModel) {
        return {
          kind: 'blocked' as const,
          reason: 'Choose an installed Ollama model in Models to enable synthesis.',
          canOpenModels: true,
        };
      }
      return {
        kind: 'eligible' as const,
        modelLabel: `${explainer.activeModel} · Ollama`,
        localModel: true,
      };
    }
    const route = provider === 'codex' ? explainer.routes.codex : explainer.routes.claudeCode;
    if (!route.backend) {
      return {
        kind: 'blocked' as const,
        reason: explainer.backendLocked
          ? 'The locked model provider is unavailable.'
          : 'No model provider is installed on this machine.',
        canOpenModels: true,
      };
    }
    const cleanModel = cleanModelLabel(route.model);
    const label = cleanModel
      ? modelName(cleanModel)
      : route.backend === 'codex'
        ? 'Codex'
        : 'Claude';
    return {
      kind: 'eligible' as const,
      modelLabel: label,
      localModel: false,
    };
  }, [isCompanion, explainer, provider]);

  const runModelSynthesis = useCallback(async () => {
    if (!api || !activeQuery || activeQuery.length < 2) return;
    if (synthesisEligibility.kind !== 'eligible') return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const last = lastAnswerRef.current;
    const prior =
      last && last.question !== activeQuery && FOLLOWUP_PRONOUN_RE.test(activeQuery)
        ? last
        : undefined;
    const priorRefs = prior?.response.citations
      .map((c) => c.ref ?? (c.path ? `file:${c.path}` : undefined))
      .filter((r): r is string => Boolean(r))
      .slice(0, 8);
    const focusPath =
      localAnswer?.matchedFiles.length === 1 ? localAnswer.matchedFiles[0]?.path : undefined;

    setModelState({ status: 'loading', forQuery: activeQuery });
    try {
      const response = await api.askSession(
        sessionId,
        {
          question: activeQuery,
          ...(focusPath ? { focusPath } : {}),
          ...(prior ? { priorQuestion: prior.question } : {}),
          ...(priorRefs && priorRefs.length > 0 ? { priorRefs } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      lastAnswerRef.current = { question: activeQuery, response };
      setModelState({ status: 'ready', forQuery: activeQuery, response });
    } catch (err) {
      if (controller.signal.aborted) {
        setModelState((prev) =>
          prev.status === 'loading' ? { status: 'idle', forQuery: activeQuery } : prev,
        );
        return;
      }
      if (err instanceof ApiError) {
        setModelState({
          status: 'error',
          forQuery: activeQuery,
          error: err.message,
          errorCode: err.code,
        });
      } else {
        setModelState({
          status: 'error',
          forQuery: activeQuery,
          error: err instanceof Error ? err.message : 'Model synthesis failed.',
          errorCode: 'failed',
        });
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [api, activeQuery, synthesisEligibility.kind, localAnswer, sessionId]);

  const cancelModelSynthesis = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setModelState({ status: 'idle', forQuery: activeQuery });
  }, [activeQuery]);

  const handleCopyFollowUp = useCallback(
    (source: 'local' | 'model') => {
      if (!activeQuery) return;
      const modelRes =
        source === 'model' && modelState.status === 'ready' && modelState.forQuery === activeQuery
          ? modelState.response
          : undefined;
      const citations = modelRes
        ? modelRes.citations.map((c) => ({
            kind: c.kind,
            label: c.label,
            detail: c.detail,
            path: c.path,
          }))
        : (localAnswer?.evidence ?? []).slice(0, 6).map((item) => ({
            kind: item.kind,
            label: item.label,
            detail: item.detail,
            path: item.path,
          }));
      const prompt = buildAskFollowUpPrompt({
        sessionId,
        title: sessionTitle,
        cwd,
        gitBranch,
        view,
        structural,
        question: activeQuery,
        deterministicSummary: localAnswer?.summary,
        citations,
        modelAnswer: modelRes?.answer,
        suggestedFollowUp: modelRes?.suggestedFollowUpForAgent ?? null,
      });
      void copyText(prompt).then((res) => {
        if (res === 'copied') setCopiedSource(source);
      });
    },
    [
      activeQuery,
      modelState,
      localAnswer,
      sessionId,
      sessionTitle,
      cwd,
      gitBranch,
      view,
      structural,
    ],
  );

  const handleCitationActivate = useCallback(
    (citation: { ref?: string; path?: string }) => {
      if (citation.ref) {
        onRef(citation.ref);
      } else if (citation.path) {
        onFocusPath(citation.path);
      }
    },
    [onRef, onFocusPath],
  );

  const activeModelResponse =
    modelState.status === 'ready' && modelState.forQuery === activeQuery
      ? modelState.response
      : undefined;
  const activeModelLoading = modelState.status === 'loading' && modelState.forQuery === activeQuery;
  const activeModelError =
    modelState.status === 'error' && modelState.forQuery === activeQuery ? modelState : undefined;
  const modelResponseStale = Boolean(
    activeModelResponse && liveLatestSeq > activeModelResponse.basedOnSeq,
  );

  const citationById = useMemo(() => {
    const map = new Map<string, SessionAskCitation>();
    for (const c of activeModelResponse?.citations ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [activeModelResponse]);

  // Said once typing has paused, or every letter would be read over the last.
  const announcement = useSettled(localAnswer?.summary ?? '', 600);

  const filesByPath = useMemo(() => {
    const map = new Map<string, FileRow>();
    for (const f of view.changes.files) map.set(f.path, f);
    return map;
  }, [view.changes.files]);

  return (
    <div className="ask-sheet" data-testid="session-ask-sheet">
      <p className="sr-only" aria-live="polite" data-testid="ask-announcement">
        {announcement}
      </p>
      <form
        className="ask-sheet-form"
        onSubmit={(e) => {
          e.preventDefault();
          submitQuestion(draft);
        }}
      >
        <div className="sheet-search-wrap ask-input-wrap">
          <Icon name="search" />
          <input
            ref={inputRef}
            type="text"
            className="sheet-search-input"
            data-testid="ask-sheet-input"
            placeholder="Ask about files, checks, claims, or turns..."
            aria-label="Ask a question about this session"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={400}
            spellCheck={false}
            autoComplete="off"
          />
          {draft && (
            <button
              type="button"
              className="sheet-search-clear"
              onClick={() => {
                setDraft('');
                setActiveQuery('');
                cancelModelSynthesis();
                inputRef.current?.focus();
              }}
              aria-label="Clear question"
            >
              <Icon name="close" />
            </button>
          )}
        </div>
        <button
          type="submit"
          className="btn ask-submit-btn"
          data-testid="ask-sheet-submit"
          disabled={draft.trim().length < 2}
        >
          Ask
        </button>
      </form>

      <div className="ask-sheet-pane scroll-fade">
        {!localAnswer ? (
          <div className="ask-empty">
            <p className="ask-empty-copy">
              Ask about this session. Local answers run immediately from observed files, checks,
              claims, and dependency links.
            </p>
            <div className="ask-section-label">Suggested questions</div>
            <ul className="ask-starter-list">
              {starterQuestions.map((item) => (
                <li key={item.query}>
                  <button
                    type="button"
                    className="ask-starter-btn"
                    data-tone={item.tone ?? 'neutral'}
                    onClick={() => submitQuestion(item.query)}
                  >
                    <span className="ask-starter-dot" aria-hidden="true" />
                    <span className="ask-starter-label">{item.label}</span>
                    <Icon name="next" />
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <>
            <section
              className="ask-card"
              data-tone={localAnswer.tone}
              data-testid="ask-local-answer"
              aria-label="Local deterministic answer"
            >
              <div className="ask-card-head">
                <span className="ask-card-title">Local answer</span>
                <div className="ask-card-badges">
                  <span className="ask-badge mono">
                    {EPISTEMIC_LABEL[localAnswer.epistemic] ?? localAnswer.epistemic}
                  </span>
                  {localAnswer.coverage === 'needs-synthesis' && (
                    <span className="ask-badge is-muted">Needs synthesis</span>
                  )}
                </div>
              </div>

              <p className="ask-summary">{localAnswer.summary}</p>
              {localAnswer.detail && <p className="ask-detail">{localAnswer.detail}</p>}

              {localAnswer.evidence.length > 0 && (
                <ul className="ask-evidence-list" aria-label="Matched session records">
                  {localAnswer.evidence.map((item) => {
                    const interactive = Boolean(item.ref || item.path);
                    const fileRow = item.path ? filesByPath.get(item.path) : undefined;
                    const note =
                      item.kind === 'check'
                        ? view.verified.runs.find((run) => item.id === `check:${run.id}`)?.note
                        : undefined;
                    const body = (
                      <>
                        <span className="ask-ev-lead">
                          {item.kind === 'file' && item.path ? (
                            <FileLangMark path={item.path} />
                          ) : (
                            <Icon name={evidenceKindIcon(item.kind)} />
                          )}
                          <span
                            className={`ask-ev-label ${item.kind === 'file' || item.kind === 'command' || item.kind === 'commit' || item.kind === 'caller' ? 'mono' : ''}`}
                          >
                            {item.kind === 'file' && item.path ? (
                              <FileNameLabel name={item.label} path={item.path} />
                            ) : (
                              item.label
                            )}
                          </span>
                        </span>
                        {item.detail && <span className="ask-ev-detail">{item.detail}</span>}
                        {note && !item.detail?.includes(note) && <CheckNote note={note} />}
                        <span className="ask-ev-foot">
                          <span className="ask-ev-prov mono">
                            {EPISTEMIC_LABEL[item.epistemic] ?? item.epistemic}
                          </span>
                          {item.meta && <span className="ask-ev-meta mono num">{item.meta}</span>}
                          {!item.meta && fileRow && (
                            <span className="ask-ev-meta mono num">
                              +{fileRow.linesAdded}
                              {fileRow.linesRemoved > 0 ? ` -${fileRow.linesRemoved}` : ''}
                            </span>
                          )}
                        </span>
                      </>
                    );

                    return (
                      <li key={item.id} className="ask-ev-item" data-tone={item.tone ?? 'neutral'}>
                        {interactive ? (
                          <button
                            type="button"
                            className="ask-ev-btn"
                            onClick={() => handleCitationActivate(item)}
                            title={item.ref ? 'Open source record' : 'Filter canvas to this file'}
                          >
                            {body}
                          </button>
                        ) : (
                          <div className="ask-ev-static">{body}</div>
                        )}
                        {item.explorerHref && !isCompanion && (
                          <a
                            href={item.explorerHref}
                            className="ask-ev-explorer-link"
                            data-testid="ask-ev-explorer-link"
                          >
                            <span>Inspect in Explorer</span>
                            <Icon name="next" />
                          </a>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="ask-actions">
                {localAnswer.suggestedActions.slice(0, 2).map((act) =>
                  act.kind === 'explorer' && act.explorerHref ? (
                    !isCompanion ? (
                      <a
                        key={`${act.kind}:${act.label}`}
                        href={act.explorerHref}
                        className="btn ask-action-btn"
                        data-testid="ask-open-explorer-action"
                      >
                        <span>{act.label}</span>
                        <Icon name="next" />
                      </a>
                    ) : null
                  ) : (
                    <button
                      key={`${act.kind}:${act.label}`}
                      type="button"
                      className="btn ask-action-btn"
                      onClick={() => onAction(act)}
                    >
                      {act.label}
                    </button>
                  ),
                )}
                <button
                  type="button"
                  className="btn ask-action-btn"
                  data-testid="ask-copy-local-followup"
                  onClick={() => handleCopyFollowUp('local')}
                >
                  <Icon name={copiedSource === 'local' ? 'check' : 'copy'} />
                  <span>{copiedSource === 'local' ? 'Copied' : 'Copy follow-up for agent'}</span>
                </button>
              </div>
            </section>

            {synthesisEligibility.kind !== 'hidden' && (
              <section
                className="ask-model-section"
                data-testid="ask-model-section"
                aria-label="Optional model synthesis"
              >
                {synthesisEligibility.kind === 'loading-settings' && (
                  <p className="ask-model-note">Checking model settings...</p>
                )}

                {synthesisEligibility.kind === 'blocked' && (
                  <div className="ask-model-notice" data-testid="ask-model-blocked">
                    <p>{synthesisEligibility.reason}</p>
                    {synthesisEligibility.canOpenModels && (
                      <button type="button" className="sheet-text-link" onClick={onOpenModels}>
                        Open Models
                      </button>
                    )}
                  </div>
                )}

                {synthesisEligibility.kind === 'eligible' && (
                  <>
                    {!activeModelResponse && !activeModelLoading && (
                      <div className="ask-model-cta">
                        <button
                          type="button"
                          className="btn ask-synthesize-btn"
                          data-testid="ask-synthesize-btn"
                          onClick={() => void runModelSynthesis()}
                        >
                          <Icon name="sparkles" />
                          <span>Synthesize with {synthesisEligibility.modelLabel}</span>
                        </button>
                        <p className="ask-model-note">
                          {synthesisEligibility.localModel
                            ? 'Runs locally through Ollama using bounded, redacted session evidence.'
                            : 'Uses your configured CLI on bounded, redacted session evidence only.'}
                        </p>
                      </div>
                    )}

                    {activeModelLoading && (
                      <div className="ask-model-loading" role="status">
                        <Loading label={`Synthesizing with ${synthesisEligibility.modelLabel}`} />
                        <button
                          type="button"
                          className="sheet-text-link"
                          onClick={cancelModelSynthesis}
                        >
                          Cancel
                        </button>
                      </div>
                    )}

                    {activeModelError && (
                      <div className="ask-model-error" role="alert" data-testid="ask-model-error">
                        <p>{activeModelError.error}</p>
                        <div className="ask-actions">
                          {activeModelError.errorCode === 'local-only' ||
                          activeModelError.errorCode === 'hosted-refused' ||
                          activeModelError.errorCode === 'unavailable' ? (
                            <button
                              type="button"
                              className="sheet-text-link"
                              onClick={onOpenModels}
                            >
                              Open Models
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn ask-action-btn"
                              onClick={() => void runModelSynthesis()}
                            >
                              Try again
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {activeModelResponse && (
                      <div className="ask-model-card" data-testid="ask-model-answer">
                        <div className="ask-card-head">
                          <span className="ask-card-title">Model synthesis</span>
                          <div className="ask-card-badges">
                            <span className="ask-badge mono">
                              Explained · {modelName(activeModelResponse.model)}
                            </span>
                            <span className={`ask-badge is-conf-${activeModelResponse.confidence}`}>
                              {CONFIDENCE_LABEL[activeModelResponse.confidence]}
                            </span>
                          </div>
                        </div>

                        {modelResponseStale && (
                          <div className="ask-stale-bar" role="status">
                            <span>New session events arrived after this answer.</span>
                            <button
                              type="button"
                              className="sheet-text-link"
                              onClick={() => void runModelSynthesis()}
                            >
                              Update
                            </button>
                          </div>
                        )}

                        <p className="ask-model-answer">{activeModelResponse.answer}</p>

                        {activeModelResponse.evidencePoints.length > 0 && (
                          <ul className="ask-model-points">
                            {activeModelResponse.evidencePoints.map((pt, idx) => (
                              // biome-ignore lint/suspicious/noArrayIndexKey: ordered model evidence points
                              <li key={`${idx}:${pt.statement}`} className="ask-model-point">
                                <span>{pt.statement}</span>
                                {pt.citationIds.length > 0 && (
                                  <span className="ask-cite-row">
                                    {pt.citationIds.map((cid) => {
                                      const cite = citationById.get(cid);
                                      if (!cite) return null;
                                      const clickable = Boolean(cite.ref || cite.path);
                                      return clickable ? (
                                        <button
                                          key={cid}
                                          type="button"
                                          className="ask-cite-chip mono"
                                          onClick={() => handleCitationActivate(cite)}
                                          title={
                                            cite.detail
                                              ? `${cite.label}: ${cite.detail}`
                                              : cite.label
                                          }
                                        >
                                          {cite.label}
                                        </button>
                                      ) : (
                                        <span key={cid} className="ask-cite-chip is-static mono">
                                          {cite.label}
                                        </span>
                                      );
                                    })}
                                  </span>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}

                        {activeModelResponse.gaps.length > 0 && (
                          <div className="ask-gaps">
                            <div className="ask-section-label">Not in session evidence</div>
                            <ul>
                              {activeModelResponse.gaps.map((gap) => (
                                <li key={gap}>{gap}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        <div className="ask-actions">
                          <button
                            type="button"
                            className="btn ask-action-btn"
                            data-testid="ask-copy-model-followup"
                            onClick={() => handleCopyFollowUp('model')}
                          >
                            <Icon name={copiedSource === 'model' ? 'check' : 'copy'} />
                            <span>
                              {copiedSource === 'model' ? 'Copied' : 'Copy follow-up for agent'}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn ask-action-btn"
                            onClick={() => onAction({ label: 'Draft steer', kind: 'steer' })}
                          >
                            Draft steer
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </section>
            )}
          </>
        )}

        {recentQueries.length > 1 && (
          <section className="ask-recent" aria-label="Recent questions">
            <div className="ask-section-label">Recent questions</div>
            <div className="ask-recent-list">
              {recentQueries
                .filter((q) => q !== activeQuery)
                .map((q) => (
                  <button
                    key={q}
                    type="button"
                    className="ask-recent-chip"
                    onClick={() => submitQuestion(q)}
                  >
                    {q}
                  </button>
                ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
