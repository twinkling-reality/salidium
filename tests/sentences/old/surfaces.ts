import {
  applyEvent,
  createInitialState,
  projectSession,
  type RunState,
  type SessionView,
  summarizeSession,
} from '../../../packages/core/src/index.ts';
import type {
  SemanticChange,
  SessionSummary,
  StoredEvent,
} from '../../../packages/protocol/src/index.ts';
import { CWD } from './session.ts';

/*
 * Every old place that says something about checks or changed files. The new page takes the place of
 * most of them, so each is one block with its own imports, and one deletion takes it out:
 *
 *   delete the block with its comment and one empty line beside it, and nothing else.
 *
 * Types, Biome and the test stay green then. The numbers of the block stay behind in
 * `ceilings.json`, where nobody reads them any more, until somebody runs the test with `LOWER=1`.
 * When the last block goes, this folder goes, with `sentences.test.ts` beside it.
 *
 * A place is named by where its reader finds it, and gives its words whole, because a limit that is
 * named in the next sentence of the same text counts.
 */

/** What every place is made from. */
interface Seen {
  events: readonly StoredEvent[];
  state: RunState;
  history: SemanticChange[];
  now: number;
  view: SessionView;
  summary: SessionSummary;
}
export const COUNTS = ['changed', 'judged', 'checked', 'unchecked'] as const;
/**
 * How many files one place counts: `changed`, `judged` as those that a check covers or has to
 * cover, `checked` and `unchecked`.
 */
export type Numbers = Partial<Record<(typeof COUNTS)[number], number>>;
interface Tell {
  /** Words that stand together. */
  say(where: string, ...texts: (string | undefined)[]): void;
  /** Numbers that are held against those of the report. */
  count(where: string, numbers: Numbers): void;
}
type Surface = (seen: Seen, tell: Tell) => Promise<void>;

export const SURFACES = {
  /** The report, as `/view` and the old page have it. */
  async report({ view }, { say }) {
    const { changes, verified, review, left } = view;
    say('verdict', verdictText(view.verdict));
    say('changes', changes.glance, changes.unrecorded, changes.unread?.text, changes.scratch?.text);
    say('verified.glance', verified.glance);
    say('uncoveredBecause', verified.uncoveredBecause);
    for (const run of verified.runs)
      say('run', run.label, run.note, run.stale ? '(before the latest changes)' : undefined);
    for (const item of review.items) say('review', item.summary);
    say('left.glance', left.glance);
  },

  /** The lines of the history. What they say about work left open was true when they were written. */
  async history({ history }, { say }) {
    for (const line of history)
      if (line.facet === 'what' || line.facet === 'verified') say('history', line.summary);
  },

  /** `show --brief`, and the same for `salidium_get_brief`. */
  async brief({ view }, { say, count }) {
    const { composeCanvasSpec } = await import('../../../packages/core/src/index.ts');
    const spec = composeCanvasSpec(view, {});
    say('spec', specText(spec));
    for (const { method, status } of spec.brief?.move3Verification?.methods ?? [])
      if (status !== 'none') say('brief.methods', `method ${method} is ${status}`);
    say('brief', briefText(spec.brief));
    count('brief', {
      changed: spec.brief?.move2Footprint?.editedFiles.length,
      checked: spec.brief?.move3Verification?.verifiedCount,
      unchecked: spec.brief?.move3Verification?.unverifiedCount,
    });
  },

  /** The same brief as it stands in a terminal. */
  async briefInTerminal({ view, state }, { say }) {
    const { composeCanvasSpec } = await import('../../../packages/core/src/index.ts');
    const { renderBriefReport } = await import('../../../packages/cli/src/render.ts');
    const { brief } = composeCanvasSpec(view, {});
    if (!brief) return;
    const options = { project: 'shop', agent: 'Claude Code', status: 'idle', width: 100 };
    const text = renderBriefReport(view, { sessionId: state.sessionId, brief }, options);
    say('brief --text', text.replace(/[\s│╭╮╰╯─]+/g, ' '));
  },

  /** `show --delta`. */
  async delta({ view }, { say }) {
    const { computeSessionDelta } = await import('../../../packages/core/src/index.ts');
    const delta = computeSessionDelta(view, { kind: 'since-last-pass' });
    for (const { method, before, after } of delta.verificationTransitions)
      say('delta', `${method} went from ${before} to ${after}`);
  },

  /** `show --query`. */
  async filter({ view }, { say }) {
    const { evaluateCanvasViewQuery, parseCanvasViewQuery } = await import(
      '../../../packages/core/src/index.ts'
    );
    for (const filter of ['unverified', 'verified', 'failed', 'status:failed', 'since last pass'])
      say('filter', evaluateCanvasViewQuery(view, parseCanvasViewQuery(filter, view)).summaryText);
  },

  /** The brief that other programs read, through the real handler with a made-up registry. */
  async consumerBrief({ state, summary, now }, { say }) {
    const { createConsumerRoutes } = await import(
      '../../../packages/daemon/src/consumer/routes.ts'
    );
    const quiet = () => {};
    const routes = createConsumerRoutes({
      registry: { readSession: () => ({ state, summary }), listSessions: () => [summary] },
      credentials: { verify: () => ({ id: 'made-up' }), stillValid: () => true },
      discovery: () => ({}),
      now: () => now,
      log: { warn: quiet, info: quiet, debug: quiet, error: quiet },
    } as unknown as Parameters<typeof createConsumerRoutes>[0]);
    let body = '';
    const response = {
      headers: {},
      setHeader: quiet,
      end: (text: string) => {
        body = text;
      },
    } as unknown as import('node:http').ServerResponse;
    const url = new URL(
      `http://localhost/consumer/v1/sessions/${encodeURIComponent(summary.id)}/brief`,
    );
    const request = { method: 'GET', headers: { authorization: 'Bearer made-up' } };
    await routes.handle(request as Parameters<typeof routes.handle>[0], response, url);
    routes.close();
    const answer = JSON.parse(body) as { brief: Brief; steeringBrief?: { markdown?: string } };
    say('consumer.brief', briefText(answer.brief));
    say('consumer.steering', answer.steeringBrief?.markdown);
  },

  /** The report and the entry of a list that other programs read. */
  async consumerReport({ state, view, summary, now }, { say, count }) {
    const { redactedDocument, toSessionEntry, toSessionReport } = await import(
      '../../../packages/daemon/src/consumer/report.ts'
    );
    const report = redactedDocument((text) => toSessionReport(state, view, summary, now, text));
    const entry = redactedDocument((text) => toSessionEntry(summary, now, text));
    say('consumer.report', verdictText(report.verdict));
    say(
      'consumer.report',
      report.changes.glance,
      report.verification.glance,
      report.remaining.glance,
    );
    /** A field that only names files, as a sentence. */
    const field = (name: string, paths: readonly string[]) =>
      `${name}: ${paths.join(', ') || 'none'}.`;
    const covered = report.changes.files.filter((file) => file.coverage.verifiedAfter);
    say(
      'consumer.report',
      field(
        'verifiedAfter',
        covered.map((file) => file.path),
      ),
      // Rule: this one names a document as unchecked too, so its number is held against nothing.
      field('unverifiedFiles', report.verification.unverifiedFiles),
    );
    say('consumer.entry', `filesChanged: ${entry.counts.filesChanged}`);
    count('consumer.entry', { changed: entry.counts.filesChanged });
  },

  /** What another agent gets to go on with, `show --steer`. */
  async steering({ state }, { say }) {
    const { evaluateSessionDriftFromState } = await import(
      '../../../packages/cli/src/commands/checkSession.ts'
    );
    const drift = evaluateSessionDriftFromState(state, {});
    if (drift.hasDrift) say('steering', drift.steeringBrief.markdown);
  },

  /**
   * The reasons for the exit code of `check-session`, and of the page above them only what limits
   * them. The page itself is read by `pageSurface.ts`.
   */
  async checkSession({ events, state, now }, { say, count }) {
    const { evaluateSessionDriftFromState } = await import(
      '../../../packages/cli/src/commands/checkSession.ts'
    );
    const { checkText } = await import('../../../packages/cli/src/commands/checkText.ts');
    const { pageOf, toldIn, wordsIn } = await import('../../../packages/core/src/facts/index.ts');
    const drift = evaluateSessionDriftFromState(state, {});
    const { files } = pageOf(state, now, toldIn(events));
    const outcome = { drift: 'Exit code 2', none: 'Exit code 0' };
    say(
      'check-session',
      wordsIn('UTC', now).maybe(files),
      checkText(undefined, drift, { outcome }),
    );
    count('check-session', { unchecked: drift.unverifiedFiles.length });
  },

  /** What a model gets that writes the explanation. */
  async explainer({ state }, { say }) {
    const { buildEvidence } = await import('../../../packages/daemon/src/enrich/explainer.ts');
    say('explainer', JSON.stringify(JSON.parse(buildEvidence(state)).checks));
  },

  /** How a session stands beside others that worked on the same files. */
  async freshness({ state, now }, { say }) {
    const { computeSessionFreshness } = await import(
      '../../../packages/daemon/src/links/sessionLinks.ts'
    );
    say('freshness', computeSessionFreshness(state, [], { now }).summary);
  },

  /** How many files the summary of a session counts, for the list and for `list`. */
  async summary({ summary }, { count }) {
    count('summary', { changed: summary.counts.filesChanged });
  },

  /** The facts beside one record of the timeline. */
  async records({ events }, { say }) {
    const { recordFacts } = await import('../../../packages/ui/src/lib/recordFacts.ts');
    for (const event of events)
      if (event.kind === 'tool.completed')
        say(
          'record',
          ...recordFacts(event).facts.map(
            (fact) => `${fact.label}: ${fact.value} ${fact.note ?? ''}`,
          ),
        );
  },
} satisfies Record<string, Surface>;

/** These take longer than all the others, so only some sessions ask them. */
export const SLOW_SURFACES = {
  /** What the tool for agents answers, which reads a session from the store. */
  async getBrief({ events, summary }, { say }) {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { handleMcpRequestAsync } = await import('../../../packages/cli/src/commands/mcp.ts');
    const { daemonPaths } = await import('../../../packages/daemon/src/config/daemonConfig.ts');
    const { SqliteStore } = await import('../../../packages/daemon/src/storage/sqliteStore.ts');
    const home = mkdtempSync(join(tmpdir(), 'salidium-sentences-'));
    const store = new SqliteStore(daemonPaths(home).db);
    try {
      store.insertEvents([...events]);
      store.upsertSession(summary);
      const params = { name: 'salidium_get_brief', arguments: { cwd: CWD } };
      const request = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params };
      const answer = await handleMcpRequestAsync(request, home);
      const { content } = (answer as { result: { content: [{ text: string }] } }).result;
      const { brief, steeringBrief } = JSON.parse(content[0].text);
      say('mcp.get_brief', `${specText(brief)}\n${briefText(brief.brief)}`);
      say('mcp.get_brief', steeringBrief.markdown);
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
} satisfies Record<string, Surface>;

/*
 * What several blocks share. Exported, so that nobody has to delete one of them together with the
 * last block that uses it.
 */

const plain = (segments: readonly { text?: string; label?: string; detail?: string }[]) =>
  segments.map((one) => one.text ?? [one.label, one.detail].filter(Boolean).join(' ')).join('');

export type Brief = {
  moves: readonly { kind: string; segments: Parameters<typeof plain>[0] }[];
};
export const briefText = (brief: Brief | undefined) =>
  (brief?.moves ?? []).map((move) => `${move.kind}: ${plain(move.segments)}`).join('\n');

export const specText = (spec: { headline: string; blocks: readonly { reason: string }[] }) =>
  [spec.headline, ...spec.blocks.map((block) => block.reason)].join('\n');

export const verdictText = ({ headline, because }: { headline: string; because?: string | null }) =>
  `${headline}. ${because ?? ''}`;

/* All of them for one session. */

export interface Said {
  surface: string;
  where: string;
  text: string;
}
export interface Counted {
  surface: string;
  where: string;
  numbers: Numbers;
}

export async function surfaces(events: readonly StoredEvent[], slow: boolean) {
  const state = createInitialState({
    sessionId: 'claude-code:made-up',
    provider: 'claude-code',
    providerSessionId: 'made-up',
    cwd: CWD,
  });
  const history = events.flatMap((event) => applyEvent(state, event));
  const now = Date.parse(events.at(-1)?.ts ?? '') + 1000;
  const view = projectSession(state, now);
  const summary = summarizeSession(state, now);
  const { files } = view.changes;
  const report: Numbers = {
    changed: files.length,
    judged: files.filter((file) => file.verifiedAfter || !file.aside).length,
    checked: files.filter((file) => file.verifiedAfter).length,
    unchecked: view.verified.unverifiedFiles.length,
  };
  const said: Said[] = [];
  const counted: Counted[] = [];
  const all: Record<string, Surface> = { ...SURFACES, ...(slow ? SLOW_SURFACES : {}) };
  for (const [surface, tell] of Object.entries(all))
    await tell(
      { events, state, history, now, view, summary },
      {
        say(where, ...texts) {
          const text = texts.filter(Boolean).join('\n');
          if (text) said.push({ surface, where, text });
        },
        count: (where, numbers) => counted.push({ surface, where, numbers }),
      },
    );
  return { said, counted, report };
}
