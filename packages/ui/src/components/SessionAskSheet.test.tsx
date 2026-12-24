import type { SessionView } from '@salidium/core';
import type { ExplainerSettings, ProviderId, SessionAskResponse } from '@salidium/protocol';
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiClient, ApiError } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { SessionAskSheet } from './SessionAskSheet.tsx';

class MiniNode {
  nodeType: number;
  tagName: string;
  nodeName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  ownerDocument: MiniDoc | null = null;
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(e: unknown) => void>>();
  style: Record<string, string> = {};
  nodeValue: string | null = null;
  value = '';
  disabled = false;

  constructor(nodeType: number, tag = '') {
    this.nodeType = nodeType;
    this.tagName = tag.toUpperCase();
    this.nodeName = nodeType === 3 ? '#text' : nodeType === 8 ? '#comment' : this.tagName;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v) {
      const t = new MiniNode(3);
      t.nodeValue = v;
      t.parentNode = this;
      t.ownerDocument = this.ownerDocument;
      this.childNodes.push(t);
    }
  }
  get innerHTML(): string {
    if (this.nodeType === 3) return this.nodeValue ?? '';
    if (this.nodeType === 8) return '';
    return this.childNodes
      .map((c) => {
        if (c.nodeType === 3) return c.nodeValue ?? '';
        if (c.nodeType === 8) return '';
        const attrStr = [...c.attrs.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
        return `<${c.tagName.toLowerCase()}${attrStr}>${c.innerHTML}</${c.tagName.toLowerCase()}>`;
      })
      .join('');
  }
  appendChild(child: MiniNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child: MiniNode, ref: MiniNode | null) {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    if (idx >= 0) this.childNodes.splice(idx, 0, child);
    else this.childNodes.push(child);
    return child;
  }
  removeChild(child: MiniNode) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  setAttribute(name: string, val: string) {
    this.attrs.set(name, String(val));
    if (name === 'disabled') this.disabled = true;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
    if (name === 'disabled') this.disabled = false;
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attrs.has(name);
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatchEvent(event: {
    type: string;
    bubbles?: boolean;
    target?: unknown;
    currentTarget?: unknown;
    defaultPrevented?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }) {
    event.target = event.target ?? this;
    event.preventDefault =
      event.preventDefault ??
      (() => {
        event.defaultPrevented = true;
      });
    event.stopPropagation = event.stopPropagation ?? (() => {});
    let cur: MiniNode | null = this;
    while (cur) {
      event.currentTarget = cur;
      for (const fn of cur.listeners.get(event.type) ?? []) {
        fn(event);
      }
      if (!event.bubbles) break;
      cur = cur.parentNode;
    }
    return !event.defaultPrevented;
  }
  focus() {}
  blur() {}
  findAll(pred: (n: MiniNode) => boolean, out: MiniNode[] = []): MiniNode[] {
    if (pred(this)) out.push(this);
    for (const c of this.childNodes) c.findAll(pred, out);
    return out;
  }
}

interface MiniDoc {
  nodeType: number;
  documentElement: MiniNode;
  body: MiniNode;
  defaultView: unknown;
  createElement: (tag: string) => MiniNode;
  createElementNS: (ns: string, tag: string) => MiniNode;
  createTextNode: (text: string) => MiniNode;
  createComment: (text: string) => MiniNode;
  addEventListener: () => void;
  removeEventListener: () => void;
}

class MiniIFrameElement extends MiniNode {}

async function mountComponent(element: ReactElement) {
  const doc: MiniDoc = {
    nodeType: 9,
    documentElement: new MiniNode(1, 'html'),
    body: new MiniNode(1, 'body'),
    defaultView: null,
    createElement(tag: string) {
      const n = new MiniNode(1, tag);
      n.ownerDocument = doc;
      return n;
    },
    createElementNS(ns: string, tag: string) {
      const n = new MiniNode(1, tag);
      n.namespaceURI = ns;
      n.ownerDocument = doc;
      return n;
    },
    createTextNode(text: string) {
      const n = new MiniNode(3);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    createComment(text: string) {
      const n = new MiniNode(8);
      n.nodeValue = String(text);
      n.ownerDocument = doc;
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement.ownerDocument = doc;
  doc.body.ownerDocument = doc;
  const win = {
    document: doc,
    navigator: { userAgent: 'node' },
    HTMLElement: MiniNode,
    HTMLIFrameElement: MiniIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', win.navigator);
  vi.stubGlobal('HTMLElement', MiniNode);
  vi.stubGlobal('HTMLIFrameElement', MiniIFrameElement);

  const container = doc.createElement('div');
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  await act(async () => {
    root.render(element);
  });

  return {
    container,
    html: () => container.innerHTML,
    findByTestId: (id: string) => container.findAll((n) => n.getAttribute('data-testid') === id)[0],
    findButtons: () => container.findAll((n) => n.tagName === 'BUTTON'),
    click: async (node: MiniNode | undefined) => {
      if (!node) throw new Error('expected clickable node');
      await act(async () => {
        node.dispatchEvent({ type: 'click', bubbles: true });
      });
    },
    rerender: async (next: ReactElement) => {
      await act(async () => {
        root.render(next);
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
  };
}

function makeView(): SessionView {
  return {
    strip: {
      status: 'ended',
      turns: 1,
      filesChanged: 1,
      linesAdded: 18,
      linesRemoved: 3,
      commits: 0,
      reviewOpen: 0,
      remaining: 0,
    },
    verdict: {
      headline: '1 file changed, unverified',
      tone: 'attention',
      epistemic: 'observed',
      refs: ['call-edit-1'],
    },
    report: { plan: [], files: [] },
    review: { glance: 'No warnings', items: [], groups: [], resolvedCount: 0 },
    changes: {
      glance: '1 file',
      files: [
        {
          path: '/repo/src/auth.ts',
          changeCount: 1,
          linesAdded: 18,
          linesRemoved: 3,
          kinds: ['edit'],
          lastChangedAt: '2026-12-20T12:00:00.000Z',
          lastCallId: 'call-edit-1',
          verifiedAfter: false,
          verificationLevel: 'none',
          turnIndexes: [0],
          reason: {
            text: 'Added strict expiry check to token parser.',
            epistemic: 'reported',
            refs: ['claim-1'],
          },
        },
      ],
      commands: [],
      commits: [],
    },
    verified: {
      glance: 'Unchecked',
      runs: [],
      summary: [],
      unverifiedFiles: ['/repo/src/auth.ts'],
      claims: [],
    },
    left: { items: [] },
    turns: [
      {
        id: 't1',
        index: 0,
        prompt: 'Fix token expiry in auth.ts',
        headline: 'Edited auth.ts',
        startedAt: '2026-12-20T12:00:00.000Z',
        endedAt: '2026-12-20T12:01:00.000Z',
        outcome: 'completed',
        activityCount: 1,
        files: ['/repo/src/auth.ts'],
        linesAdded: 18,
        linesRemoved: 3,
        verifications: [],
        activities: [
          {
            callId: 'call-edit-1',
            kind: 'fileEdit',
            title: 'Edit src/auth.ts',
            toolName: 'Edit',
            startedAt: '2026-12-20T12:00:30.000Z',
            status: 'completed',
            isVerification: false,
            eventIds: ['ev-1'],
          },
        ],
        claims: [],
      },
    ],
    subagents: [],
    grounding: {
      planItems: [],
      claims: [],
      stalePlan: false,
      counts: {
        corroborated: 0,
        staticChecked: 0,
        implementedUnverified: 0,
        announcedOnly: 0,
        contradicted: 0,
        superseded: 0,
      },
    },
  } as unknown as SessionView;
}

function makeExplainer(overrides: Partial<ExplainerSettings> = {}): ExplainerSettings {
  return {
    cadence: 'session',
    backend: 'auto',
    model: null,
    envOff: false,
    backendLocked: false,
    modelLocked: false,
    activeBackend: 'auto',
    activeModel: null,
    availableBackends: ['claude'],
    routes: {
      claudeCode: { backend: 'claude', model: 'claude-haiku-4-5-20251001' },
      codex: { backend: null, model: null },
    },
    ...overrides,
  };
}

describe('SessionAskSheet', () => {
  beforeEach(() => {
    useAppStore.setState({
      api: undefined,
      authRealm: 'owner',
      explainer: makeExplainer(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders starter questions when empty and no em/en dashes', async () => {
    const mounted = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        sessionTitle="Fix token expiry"
        provider="claude-code"
        cwd="/repo"
        gitBranch="main"
        view={makeView()}
        liveLatestSeq={4}
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    const html = mounted.html();
    expect(html).toContain('data-testid="session-ask-sheet"');
    expect(html).toContain('Suggested questions');
    expect(html).toContain('Which files are unverified (1)?');
    expect(html).not.toContain('—');
    expect(html).not.toContain('–');
    await mounted.unmount();
  });

  it('strictly disables model synthesis in Local only mode while keeping local answers and handoff intact', async () => {
    const askSession = vi.fn();
    useAppStore.setState({
      api: { askSession } as unknown as ApiClient,
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'off' }),
    });
    const openModels = vi.fn();
    const mounted = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={4}
        initialQuery="Which files are unverified?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={openModels}
      />,
    );
    const html = mounted.html();
    expect(html).toContain('data-testid="ask-local-answer"');
    expect(html).toContain('No test or build run is recorded after editing 1 file.');
    expect(html).toContain('data-testid="ask-model-blocked"');
    expect(html).toContain('Model synthesis is off in Local only mode.');
    expect(html).not.toContain('data-testid="ask-synthesize-btn"');
    expect(askSession).not.toHaveBeenCalled();

    const openBtn = mounted.findButtons().find((b) => b.textContent.trim() === 'Open Models');
    await mounted.click(openBtn);
    expect(openModels).toHaveBeenCalledTimes(1);
    await mounted.unmount();
  });

  it('says once under a check what limits its result', async () => {
    const note = 'The printed results passed, but the command ended with an error.';
    const run = {
      id: 'c1',
      callId: 'c1',
      at: '2026-12-20T12:00:40.000Z',
      label: 'Tests passed but command failed (vitest)',
      method: 'test',
      outcome: 'partial',
      scope: 'full',
      exit: { code: 1, observation: 'explicit' },
      epistemic: 'observed',
      caveats: ['exit-summary-mismatch'],
      stale: false,
      command: 'npx vitest run',
      note,
    } as const;
    for (const failureExcerpt of ['Tests 12 passed (12)', undefined]) {
      const view = makeView();
      view.verified.runs = [{ ...run, caveats: [...run.caveats], failureExcerpt }];
      const dom = await mountComponent(
        <SessionAskSheet
          view={view}
          sessionId="claude-code:s1"
          provider="claude-code"
          cwd="/repo"
          liveLatestSeq={4}
          initialQuery="What checks ran?"
          onRef={() => {}}
          onFocusPath={() => {}}
          onAction={() => {}}
          onOpenModels={() => {}}
        />,
      );
      expect(dom.html().split(note)).toHaveLength(2);
      await dom.unmount();
    }
  });

  it('refuses hosted synthesis for OpenCode sessions and directs user to local Ollama', async () => {
    useAppStore.setState({
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'session', activeBackend: 'auto' }),
    });
    const mounted = await mountComponent(
      <SessionAskSheet
        sessionId="opencode:s1"
        provider={'opencode' as ProviderId}
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={4}
        initialQuery="why did it edit auth.ts?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    const html = mounted.html();
    expect(html).toContain('Hosted models do not run on OpenCode sessions.');
    expect(html).not.toContain('data-testid="ask-synthesize-btn"');
    await mounted.unmount();
  });

  it('hides model synthesis entirely in companion-readonly mode while preserving local Q&A', async () => {
    useAppStore.setState({
      authRealm: 'companion-readonly',
      explainer: makeExplainer({ cadence: 'turn' }),
    });
    const mounted = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={4}
        initialQuery="Which files are unverified?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    const html = mounted.html();
    expect(html).toContain('data-testid="ask-local-answer"');
    expect(html).toContain('Copy follow-up for agent');
    expect(html).not.toContain('data-testid="ask-model-section"');
    expect(html).not.toContain('data-testid="ask-synthesize-btn"');
    await mounted.unmount();
  });

  it('runs explicit model synthesis on click, renders clickable citations and staleness, and handles errors', async () => {
    const modelResponse: SessionAskResponse = {
      question: 'why did it edit auth.ts?',
      answer: 'The agent added strict expiry enforcement in auth.ts.',
      confidence: 'supported',
      evidencePoints: [
        {
          statement: 'auth.ts was updated in Turn 1 without a test run after.',
          citationIds: ['E1'],
        },
      ],
      citations: [
        {
          id: 'E1',
          kind: 'file',
          label: 'auth.ts',
          detail: 'src/auth.ts (+18 -3)',
          ref: 'call-edit-1',
          path: '/repo/src/auth.ts',
          epistemic: 'observed',
        },
      ],
      gaps: ['No test output was observed yet.'],
      suggestedFollowUpForAgent: 'Run vitest covering src/auth.ts.',
      epistemic: 'explained',
      model: 'claude-haiku-4-5-20251001',
      backend: 'claude',
      basedOnSeq: 3,
      generatedAt: '2026-12-20T12:05:00.000Z',
    };
    const askSession = vi.fn().mockResolvedValueOnce(modelResponse);
    useAppStore.setState({
      api: { askSession } as unknown as ApiClient,
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'session' }),
    });
    const onRef = vi.fn();
    const mounted = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={5}
        initialQuery="why did it edit auth.ts?"
        onRef={onRef}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );

    // Must never auto-call before explicit click
    expect(askSession).not.toHaveBeenCalled();

    await mounted.click(mounted.findByTestId('ask-synthesize-btn'));
    expect(askSession).toHaveBeenCalledTimes(1);

    const html = mounted.html();
    expect(html).toContain('data-testid="ask-model-answer"');
    expect(html).toContain('Explained ·');
    expect(html).toContain('Supported');
    expect(html).toContain('New session events arrived after this answer.');
    expect(html).toContain('Not in session evidence');
    expect(html).not.toContain('—');

    const citeChip = mounted
      .findButtons()
      .find((b) => b.getAttribute('class')?.includes('ask-cite-chip'));
    await mounted.click(citeChip);
    expect(onRef).toHaveBeenCalledWith('call-edit-1');
    await mounted.unmount();

    // Error state renders cleanly with retry
    const failingAsk = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('Model synthesis timed out.', 504, undefined, 'timeout'));
    useAppStore.setState({
      api: { askSession: failingAsk } as unknown as ApiClient,
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'session' }),
    });
    const errMount = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={5}
        initialQuery="why did it edit auth.ts?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    await errMount.click(errMount.findByTestId('ask-synthesize-btn'));
    expect(errMount.html()).toContain('data-testid="ask-model-error"');
    expect(errMount.html()).toContain('Model synthesis timed out.');
    expect(errMount.html()).toContain('Try again');
    await errMount.unmount();
  });

  it('sends a follow-up question with the one before it, and not across sessions', async () => {
    const answer = (question: string) =>
      ({
        question,
        answer: 'It was too permissive.',
        confidence: 'supported',
        evidencePoints: [],
        citations: [
          { id: 'E1', kind: 'file', label: 'auth.ts', ref: 'call-edit-1', epistemic: 'observed' },
        ],
        gaps: [],
        epistemic: 'explained',
        model: 'm',
        backend: 'claude',
        basedOnSeq: 3,
        generatedAt: '2026-12-20T12:05:00.000Z',
      }) as unknown as SessionAskResponse;
    const askSession = vi.fn(async (_id: string, req: { question: string }) =>
      answer(req.question),
    );
    useAppStore.setState({
      api: { askSession } as unknown as ApiClient,
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'session' }),
    });
    const sheet = (sessionId: string, query: string, nonce: number) => (
      <SessionAskSheet
        sessionId={sessionId}
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={3}
        initialQuery={query}
        initialQueryNonce={nonce}
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />
    );
    const mounted = await mountComponent(sheet('claude-code:s1', 'What changed in auth.ts?', 1));
    await mounted.click(mounted.findByTestId('ask-synthesize-btn'));
    await mounted.rerender(sheet('claude-code:s1', 'and why did it happen?', 2));
    await mounted.click(mounted.findByTestId('ask-synthesize-btn'));
    expect(askSession.mock.calls[1]?.[1]).toMatchObject({
      question: 'and why did it happen?',
      priorQuestion: 'What changed in auth.ts?',
      priorRefs: ['call-edit-1'],
    });

    await mounted.rerender(sheet('claude-code:s2', 'and why did it happen?', 2));
    await mounted.click(mounted.findByTestId('ask-synthesize-btn'));
    expect(askSession).toHaveBeenCalledTimes(3);
    expect(askSession.mock.calls[2]?.[1]).not.toHaveProperty('priorQuestion');
    await mounted.unmount();
  });

  it('surfaces clickable Explorer deep links for structural findings in owner mode and hides them in companion-readonly', async () => {
    const structural = {
      repoId: '0123456789abcdef',
      riskLevel: 'high' as const,
      couplingDelta: 0.25,
      edgesDelta: 1,
      cyclesDelta: 0,
      soundnessDelta: 0,
      soundnessRegressions: 0,
      invariantViolationsCount: 1,
      contractDiffsCount: 0,
      dataflowFindingsCount: 0,
      invariants: [
        {
          ruleId: 'ui-no-storage',
          severity: 'must' as const,
          message: 'UI must not import storage directly.',
          path: 'src/ui/panel.ts',
          line: 4,
        },
      ],
      contracts: [],
      soundness: [],
      dataflow: [],
      newCycles: [],
    };

    useAppStore.setState({
      api: undefined,
      authRealm: 'owner',
      explainer: makeExplainer({ cadence: 'off' }),
    });
    const ownerMount = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={5}
        structural={structural}
        initialQuery="Which rules are broken?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    const ownerHtml = ownerMount.html();
    expect(ownerHtml).toContain('Invariant broken: ui-no-storage');
    expect(ownerHtml).toContain('data-testid="ask-ev-explorer-link"');
    expect(ownerHtml).toContain(
      '#/explore?repoId=0123456789abcdef&tab=edits&path=src%2Fui%2Fpanel.ts&line=4',
    );
    await ownerMount.unmount();

    useAppStore.setState({
      api: undefined,
      authRealm: 'companion-readonly',
      explainer: makeExplainer({ cadence: 'off' }),
    });
    const companionMount = await mountComponent(
      <SessionAskSheet
        sessionId="claude-code:s1"
        provider="claude-code"
        cwd="/repo"
        view={makeView()}
        liveLatestSeq={5}
        structural={structural}
        initialQuery="Which rules are broken?"
        onRef={() => {}}
        onFocusPath={() => {}}
        onAction={() => {}}
        onOpenModels={() => {}}
      />,
    );
    const companionHtml = companionMount.html();
    expect(companionHtml).toContain('Invariant broken: ui-no-storage');
    expect(companionHtml).not.toContain('data-testid="ask-ev-explorer-link"');
    await companionMount.unmount();
  });
});
