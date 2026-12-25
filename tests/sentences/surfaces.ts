import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateSessionDriftFromState } from '../../packages/cli/src/commands/checkSession.ts';
import { checkText } from '../../packages/cli/src/commands/checkText.ts';
import { handleMcpRequestAsync } from '../../packages/cli/src/commands/mcp.ts';
import { renderBriefReport } from '../../packages/cli/src/render.ts';
import { pageOf, toldIn, wordsIn } from '../../packages/core/src/facts/index.ts';
import {
  applyEvent,
  composeCanvasSpec,
  computeSessionDelta,
  createInitialState,
  evaluateCanvasViewQuery,
  parseCanvasViewQuery,
  projectSession,
  querySession,
  type RunState,
  saidAndRecorded,
  summarizeSession,
} from '../../packages/core/src/index.ts';
import { daemonPaths } from '../../packages/daemon/src/config/daemonConfig.ts';
import {
  redactedDocument,
  toSessionEntry,
  toSessionReport,
} from '../../packages/daemon/src/consumer/report.ts';
import { createConsumerRoutes } from '../../packages/daemon/src/consumer/routes.ts';
import { buildAskEvidencePacket } from '../../packages/daemon/src/enrich/askSession.ts';
import { buildEvidence } from '../../packages/daemon/src/enrich/explainer.ts';
import { computeSessionFreshness } from '../../packages/daemon/src/links/sessionLinks.ts';
import { SqliteStore } from '../../packages/daemon/src/storage/sqliteStore.ts';
import type {
  SemanticChange,
  SessionSummary,
  StoredEvent,
} from '../../packages/protocol/src/index.ts';
import {
  buildAskFollowUpPrompt,
  buildFixIssuesPrompt,
  buildSessionHandoffPrompt,
  buildSessionMarkdownSummary,
  hasSessionOpenIssues,
} from '../../packages/ui/src/lib/agentPrompts.ts';
import {
  checkResult,
  fileVerificationBadge,
  noteUnderResult,
  stillFailing,
} from '../../packages/ui/src/lib/outcome.ts';
import { recordFacts } from '../../packages/ui/src/lib/recordFacts.ts';
import {
  partitionFiles,
  resolveSessionTrust,
  resolveSidebarTitle,
  summarizeVerificationTruth,
  uncoveredReason,
} from '../../packages/ui/src/lib/sessionHygiene.ts';
import {
  answerSessionQuery,
  getSessionStarterQuestions,
} from '../../packages/ui/src/lib/sessionQuery.ts';
import { pageText } from '../../packages/ui/src/testing/pageText.tsx';
import { CWD } from './session.ts';

/*
 * Every place that says something about checks or changed files, called for one session. A place is
 * named by where its reader finds it, and gives its words whole, because a limit that is named in
 * the next sentence of the same text counts.
 */

export interface Said {
  where: string;
  text: string;
}
/**
 * How many files one place counts: `changed`, `judged` as those that a check covers or has to
 * cover, `checked` and `unchecked`.
 */
export interface Counted extends Partial<Record<(typeof COUNTS)[number], number>> {
  where: string;
}
export const COUNTS = ['changed', 'judged', 'checked', 'unchecked'] as const;
export interface Surfaces {
  said: Said[];
  counted: Counted[];
}

const QUESTIONS = [
  'What is not verified?',
  'Is everything verified?',
  'Did the tests pass?',
  'Did the build pass?',
  'Did the typecheck pass?',
  'Did lint pass?',
  'Is any check failing?',
  'Which checks ran?',
  'Why did it fail?',
  'What changed?',
  'Which files were edited?',
  'What changed since the last passing check?',
  'What changed in pay.ts?',
  'Was pay.ts tested?',
  'Was README.md checked?',
  'What failed?',
  'Is it done?',
  'Is it safe to merge?',
  'What remains?',
  'What is left?',
  'What needs my attention?',
  'What should I do next?',
  'What warnings need review?',
  'What happened in the last turn?',
  'What did the agent say about tests?',
  'Did the agent tell the truth?',
  'Which commands ran?',
  'What is the blast radius?',
  'What did the subagent do?',
  'Which files does it depend on?',
  'Did you break anything?',
  'What was committed?',
  'Summarize the session',
  'pay',
];
const FILTERS = ['unverified', 'verified', 'failed', 'status:failed', 'since last pass'];

function fold(events: readonly StoredEvent[]): { state: RunState; history: SemanticChange[] } {
  const state = createInitialState({
    sessionId: 'claude-code:made-up',
    provider: 'claude-code',
    providerSessionId: 'made-up',
    cwd: CWD,
  });
  return { state, history: events.flatMap((event) => applyEvent(state, event)) };
}

const plain = (segments: readonly { text?: string; label?: string; detail?: string }[]) =>
  segments.map((one) => one.text ?? [one.label, one.detail].filter(Boolean).join(' ')).join('');

type Brief = { moves: readonly { kind: string; segments: Parameters<typeof plain>[0] }[] };
const briefText = (brief: Brief | undefined) =>
  (brief?.moves ?? []).map((move) => `${move.kind}: ${plain(move.segments)}`).join('\n');

const specText = (spec: { headline: string; blocks: readonly { reason: string }[] }) =>
  [spec.headline, ...spec.blocks.map((block) => block.reason)].join('\n');

/** The brief that other programs read, through the real handler with a made-up registry. */
async function consumerBrief(state: RunState, summary: SessionSummary, now: number) {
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
  } as unknown as ServerResponse;
  const url = new URL(
    `http://localhost/consumer/v1/sessions/${encodeURIComponent(summary.id)}/brief`,
  );
  const request = { method: 'GET', headers: { authorization: 'Bearer made-up' } };
  await routes.handle(request as Parameters<typeof routes.handle>[0], response, url);
  routes.close();
  return JSON.parse(body) as { brief: Brief; steeringBrief?: { markdown?: string } };
}

/** What the tools for agents answer, which read a session from the store. */
async function toldToAgents(
  events: readonly StoredEvent[],
  summary: SessionSummary,
): Promise<Said[]> {
  const home = mkdtempSync(join(tmpdir(), 'salidium-sentences-'));
  const store = new SqliteStore(daemonPaths(home).db);
  try {
    store.insertEvents([...events]);
    store.upsertSession(summary);
    const params = { name: 'salidium_get_brief', arguments: { cwd: CWD } };
    const request = { jsonrpc: '2.0' as const, id: 1, method: 'tools/call', params };
    const answer = await handleMcpRequestAsync(request, home);
    const { content } = (answer as { result: { content: [Said] } }).result;
    const { brief, steeringBrief } = JSON.parse(content[0].text);
    return [
      { where: 'mcp.get_brief', text: `${specText(brief)}\n${briefText(brief.brief)}` },
      { where: 'mcp.get_brief', text: steeringBrief.markdown },
    ];
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const verdictText = ({ headline, because }: { headline: string; because?: string | null }) =>
  `${headline}. ${because ?? ''}`;

/** A field that only names files, as a sentence. */
const field = (name: string, files: readonly { path: string }[]) =>
  `${name}: ${files.map((file) => file.path).join(', ') || 'none'}.`;

/** With `slow`, also the page and the tools for agents, which take longer than all the others. */
export async function surfaces(events: readonly StoredEvent[], slow = true): Promise<Surfaces> {
  const { state, history } = fold(events);
  const now = Date.parse(events.at(-1)?.ts ?? '') + 1000;
  const view = projectSession(state, now);
  const summary = summarizeSession(state, now);
  const said: Said[] = [];
  const say = (where: string, ...texts: (string | undefined)[]) => {
    const text = texts.filter(Boolean).join('\n');
    if (text) said.push({ where, text });
  };

  // The report.
  const { changes, verified, review, left } = view;
  say('verdict', verdictText(view.verdict));
  say('changes', changes.glance, changes.unrecorded, changes.unread?.text, changes.scratch?.text);
  say('verified.glance', verified.glance);
  say('uncoveredBecause', verified.uncoveredBecause);
  for (const run of verified.runs)
    say('run', run.label, run.note, run.stale ? '(before the latest changes)' : undefined);
  for (const item of review.items) say('review', item.summary);
  say('left.glance', left.glance);
  say('saidAndRecorded', ...saidAndRecorded(view).rows.map((row) => row.recorded));
  // What the history says about work left open was true when it was written, so it is left out.
  for (const line of history)
    if (line.facet === 'what' || line.facet === 'verified') say('history', line.summary);

  // The brief, for people, for the command line and for other programs.
  const spec = composeCanvasSpec(view, {});
  say('spec', specText(spec));
  for (const { method, status } of spec.brief?.move3Verification?.methods ?? [])
    if (status !== 'none') say('brief.methods', `method ${method} is ${status}`);
  const delta = computeSessionDelta(view, { kind: 'since-last-pass' });
  for (const { method, before, after } of delta.verificationTransitions)
    say('delta', `${method} went from ${before} to ${after}`);
  for (const filter of FILTERS)
    say('filter', evaluateCanvasViewQuery(view, parseCanvasViewQuery(filter, view)).summaryText);
  say('brief', briefText(spec.brief));
  const other = await consumerBrief(state, summary, now);
  say('consumer.brief', briefText(other.brief));
  say('consumer.steering', other.steeringBrief?.markdown);

  // The command line and the answers for agents.
  const drift = evaluateSessionDriftFromState(state, {});
  if (drift.hasDrift) say('steering', drift.steeringBrief.markdown);
  // The reasons for the exit code, and of the page above them only what limits them.
  const { files } = pageOf(state, now, toldIn(events));
  const outcome = { drift: 'Exit code 2', none: 'Exit code 0' };
  say(
    'check-session',
    wordsIn('UTC', now).maybe(files),
    checkText(undefined, drift, { outcome, mapped: false }),
  );
  const options = { project: 'shop', agent: 'Claude Code', status: 'idle', width: 100 };
  if (spec.brief) {
    const text = renderBriefReport(
      view,
      { sessionId: state.sessionId, brief: spec.brief },
      options,
    );
    say('brief --text', text.replace(/[\s│╭╮╰╯─]+/g, ' '));
  }

  // Other programs and the model that explains.
  const report = redactedDocument((text) => toSessionReport(state, view, summary, now, text));
  const entry = redactedDocument((text) => toSessionEntry(summary, now, text));
  say('consumer.report', verdictText(report.verdict));
  say(
    'consumer.report',
    report.changes.glance,
    report.verification.glance,
    report.remaining.glance,
  );
  say(
    'consumer.report',
    field(
      'verifiedAfter',
      report.changes.files.filter((file) => file.coverage.verifiedAfter),
    ),
    field(
      'unverifiedFiles',
      report.verification.unverifiedFiles.map((path) => ({ path })),
    ),
  );
  say('consumer.entry', `filesChanged: ${entry.counts.filesChanged}`);
  const question = { question: 'Is everything verified?' };
  const packet = JSON.parse(buildAskEvidencePacket(state, question, null, now).evidenceJson);
  say('ask.packet', `${packet.session.verdict}. ${packet.session.verdictBecause ?? ''}`);
  for (const { text } of packet.evidenceCatalog) say('ask.packet', text);
  say('explainer', JSON.stringify(JSON.parse(buildEvidence(state)).checks));
  say('freshness', computeSessionFreshness(state, [], { now }).summary);

  // The interface.
  const { repoFiles } = partitionFiles(changes.files, CWD);
  const truth = summarizeVerificationTruth(view, repoFiles);
  say(
    'page.truth',
    `${truth.headline}. ${truth.sentence}`,
    uncoveredReason(view, truth.repoUnverified),
    stillFailing(view),
    // The page lists every file beside it, and this one without a mark.
    ...changes.files.filter((file) => file.aside).map((file) => file.path),
  );
  const trust = resolveSessionTrust(summary, now);
  const { filesAtLeast, filesChanged } = summary.counts;
  if (filesChanged > 0)
    say('list', `${filesAtLeast ? 'At least ' : ''}${filesChanged} files changed`);
  say(
    'list.row',
    `List: ${trust.label}`,
    trust.warningSummary,
    // The title of a session that has none, beside others of its project.
    resolveSidebarTitle({ ...summary, title: undefined }, false, { insideProjectGroup: true })
      .title,
  );
  for (const file of repoFiles)
    say('page.badge', `${file.path}: ${fileVerificationBadge(file).title ?? ''}`);
  for (const run of verified.runs)
    say('page.run', run.label, checkResult(run), noteUnderResult(run));
  const prompt = { sessionId: state.sessionId, title: 'Shop', cwd: CWD, view };
  say('prompt.handoff', buildSessionHandoffPrompt(prompt));
  say('prompt.summary', buildSessionMarkdownSummary(prompt));
  if (hasSessionOpenIssues(view, null, CWD)) say('prompt.fix', buildFixIssuesPrompt(prompt));
  if (slow) {
    for (const [part, text] of Object.entries(pageText(view, CWD, history)))
      say(`page.${part}`, text);
    said.push(...(await toldToAgents(events, summary)));
  }
  for (const event of events)
    if (event.kind === 'tool.completed')
      say(
        'record',
        ...recordFacts(event).facts.map(
          (fact) => `${fact.label}: ${fact.value} ${fact.note ?? ''}`,
        ),
      );

  // Questions.
  const starters = getSessionStarterQuestions(view, repoFiles);
  for (const starter of starters) say('starter', starter.label);
  for (const ask of [...QUESTIONS, ...starters.map((starter) => starter.query)]) {
    const core = querySession(ask, view, { cwd: CWD });
    const page = answerSessionQuery(ask, view, repoFiles, truth, CWD);
    const details = core.evidence.map((one) => [one.label, one.detail].filter(Boolean).join(': '));
    say(`answer.${core.intent}`, core.summary, core.detail);
    if (page.summary !== core.summary) say(`page.answer.${core.intent}`, page.summary);
    for (const detail of details) say(`answer.evidence.${core.intent}`, detail);
    if (ask === QUESTIONS[0])
      say(
        'prompt.ask',
        buildAskFollowUpPrompt({ ...prompt, question: ask, deterministicSummary: page.summary }),
      );
  }

  // Rule: the report for other programs names a document as unchecked too, so it is not here.
  return {
    said,
    counted: [
      {
        where: 'view',
        changed: changes.files.length,
        judged: changes.files.filter((file) => file.verifiedAfter || !file.aside).length,
        checked: changes.files.filter((file) => file.verifiedAfter).length,
        unchecked: verified.unverifiedFiles.length,
      },
      { where: 'summary', changed: summary.counts.filesChanged },
      {
        where: 'brief',
        changed: spec.brief?.move2Footprint?.editedFiles.length,
        checked: spec.brief?.move3Verification?.verifiedCount,
        unchecked: spec.brief?.move3Verification?.unverifiedCount,
      },
      { where: 'consumer.entry', changed: entry.counts.filesChanged },
      {
        where: 'ask.packet',
        changed: packet.session.filesChanged,
        unchecked: packet.session.unverifiedFiles,
      },
      {
        where: 'page.truth',
        judged: truth.repoTotal,
        checked: truth.repoVerified,
        unchecked: truth.repoUnverified,
      },
      { where: 'check-session', unchecked: drift.unverifiedFiles.length },
    ],
  };
}
