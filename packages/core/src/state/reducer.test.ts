import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { CLAIM_THRESHOLD } from '../claims/classifyAgentMessage.ts';
import { cloneState, replayEvents } from '../history/replay.ts';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

const VITEST_FAIL = `
 ❯ src/auth.test.ts (5 tests | 3 failed) 120ms
 Test Files  1 failed (1)
      Tests  3 failed | 42 passed (45)
   Duration  1.20s
`;
const VITEST_PASS = `
 ✓ src/auth.test.ts (45 tests) 110ms
 Test Files  1 passed (1)
      Tests  45 passed (45)
   Duration  1.10s
`;

function fresh(): RunState {
  return createInitialState({
    sessionId: 'claude-code:test-session',
    provider: 'claude-code',
    providerSessionId: 'test-session',
    cwd: '/repo/app',
  });
}

function run(events: StoredEvent[], state = fresh()) {
  const changes = events.flatMap((e) => applyEvent(state, e));
  return { state, changes };
}

describe('reducer: straightforward successful task', () => {
  it('derives files, verification, status and a semantic history', () => {
    const b = new EventBuilder();
    const events = [
      b.sessionStarted(),
      b.turnStarted('Fix login session handling so concurrent refreshes do not interfere'),
      b.message('Investigating the authentication flow to see how refresh is triggered.'),
      b.message(
        'Found duplicate refresh behavior: AuthMiddleware and SessionManager both rotate tokens.',
      ),
      b.message("I'll move refresh ownership into SessionManager and add a mutex."),
      ...b.edit('c1', '/repo/app/src/auth/SessionManager.ts', 12, 3),
      ...b.command('c2', 'pnpm vitest run', VITEST_FAIL, { exitCode: 1 }),
      ...b.edit('c3', '/repo/app/src/auth/__mocks__/session.ts', 4, 4),
      ...b.command('c4', 'pnpm vitest run', VITEST_PASS, { exitCode: 0 }),
      b.turnEnded(
        'Moved refresh ownership into SessionManager and added synchronization. All 45 tests pass.',
      ),
    ];
    const { state, changes } = run(events);

    expect(state.status).toBe('idle');
    expect(state.counters.filesChanged).toBe(2);
    expect(state.counters.linesAdded).toBe(16);
    expect(state.verifications).toHaveLength(2);
    expect(state.verifications[0]?.outcome).toBe('fail');
    expect(state.verifications[0]?.counts).toEqual({ failed: 3, passed: 42, total: 45 });
    expect(state.verifications[1]?.outcome).toBe('pass');
    expect(state.verifications[1]?.outcomeEpistemic).toBe('observed');
    expect(state.verifications[1]?.stale).toBe(false);
    expect(state.verifications[0]?.stale).toBe(true);
    // Failing check resolved by passing check
    expect(
      state.review.filter((r) => r.rule === 'verification-failed' && r.resolvedSeq === undefined),
    ).toHaveLength(0);
    // Claim about tests is backed by evidence → no claim-without-evidence item
    expect(state.review.some((r) => r.rule === 'claim-without-evidence')).toBe(false);

    const history = changes.map((c) => `${c.facet}: ${c.summary}`);
    expect(history).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^status: Session started/),
        'why: Asked: Fix login session handling so concurrent refreshes do not interfere',
        'status: Investigating the authentication flow to see how refresh is triggered.',
        'why: Found duplicate refresh behavior: AuthMiddleware and SessionManager both rotate tokens.',
        "how: I'll move refresh ownership into SessionManager and add a mutex.",
        'what: Changed SessionManager.ts (+12 −3)',
        'verified: 3 of 45 tests failed (vitest)',
        'what: Changed session.ts (+4 −4)',
        'verified: 45/45 tests passed (vitest)',
      ]),
    );
    const view = projectSession(state);
    expect(view.strip.latestVerification?.outcome).toBe('pass');
    expect(view.verified.unverifiedFiles).toEqual([]);
    expect(view.changes.files.map((f) => f.path)).toContain('/repo/app/src/auth/SessionManager.ts');
    expect(view.report.whatNow?.epistemic).toBe('reported');
    // The finding reaches the reader through the change log, asserted above. Here we check that it
    // was classified with a reason and above the threshold, which is what let it be filed at all.
    const finding = state.claims.find((c) => c.text.startsWith('Found duplicate refresh'));
    expect(finding?.kind).toBe('discovery');
    expect(finding?.rule).toBe('finding-lead');
    expect(finding?.confidence).toBeGreaterThanOrEqual(CLAIM_THRESHOLD);
    const summary = summarizeSession(state);
    expect(summary.counts.filesChanged).toBe(2);
    expect(summary.lastVerification?.outcome).toBe('pass');
  });
});

describe('the last request', () => {
  it('is kept whole, with what the person added while the agent worked on it', () => {
    const b = new EventBuilder();
    const request = `Move the invoices.\n\n${'Keep every number. '.repeat(40)}THE END`;
    const turn = (id: string, prompt: string) =>
      b.raw({ id, kind: 'turn.started', turnId: 'p1', prompt });
    const { state } = run([b.sessionStarted(), turn('one', request), turn('two', 'Also the docs')]);
    expect(projectSession(state).report.ask?.text).toBe(`${request}\n\nAlso the docs`);
  });

  it('keeps the end of a long message that came while the agent worked', () => {
    const b = new EventBuilder();
    const long = `${'Keep every number. '.repeat(250)}THE END`;
    const turn = (id: string, prompt: string) =>
      b.raw({ id, kind: 'turn.started', turnId: 'p1', prompt });
    const { state } = run([b.sessionStarted(), turn('one', 'Move it'), turn('two', long)]);
    expect(projectSession(state).report.ask?.text).toBe(`Move it\n\n${long}`);
  });
});

describe('reducer: unverified claim and destructive commands', () => {
  it('flags a claim of passing tests when nothing ran, and destructive commands', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Clean up build artifacts'),
      ...b.command('c1', 'rm -rf dist build', ''),
      ...b.edit('c2', '/repo/app/src/index.ts', 1, 1),
      b.turnEnded('Removed old artifacts and fixed the import. Tests pass.'),
    ]);
    const rules = state.review.filter((r) => r.resolvedSeq === undefined).map((r) => r.rule);
    expect(rules).toContain('claim-without-evidence');
    expect(rules).toContain('destructive:rm-rf');
    // The quoted excerpt must show the segment that tripped the rule, not the head of the
    // command — `cd <long path> && rm -rf x` otherwise reads as "recursive force delete: cd …".
    const destructive = state.review.find((r) => r.rule === 'destructive:rm-rf');
    expect(destructive?.summary).toContain('rm -rf');
    expect(rules).toContain('changes-unverified');
    const view = projectSession(state);
    expect(view.review.items[0]?.severity).toBe('medium');
    expect(view.verified.glance).toBe('No checks observed');
  });
});

describe('reducer: what clears unverified changes', () => {
  /*
   * A passing lint is a passing check and is not evidence that the work runs. Every reader of
   * `lastPass` already excluded it, so when the review rule did not, one report answered the same
   * question twice: the verdict said "unverified" while the item a person was meant to act on had
   * been withdrawn from Needs you.
   */
  it('does not let a passing lint clear the unverified-changes item, but a passing test does', () => {
    const b = new EventBuilder();
    const open = (state: RunState) =>
      state.review.some((r) => r.rule === 'changes-unverified' && r.resolvedSeq === undefined);

    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Change a file and check nothing'),
      ...b.edit('c1', '/repo/app/src/index.ts', 8, 2),
      b.turnEnded('Edited the entry point.'),
    ]);
    expect(open(state)).toBe(true);

    run(
      [
        b.turnStarted('Lint it'),
        ...b.command('c2', 'eslint .', 'All files pass linting.', { exitCode: 0 }),
        b.turnEnded('Lint passes.'),
      ],
      state,
    );
    expect(state.verifications.at(-1)?.method).toBe('lint');
    expect(state.verifications.at(-1)?.outcome).toBe('pass');
    expect(state.verifications.at(-1)?.scope).toBe('full');
    expect(open(state)).toBe(true);

    run(
      [
        b.turnStarted('Now actually test it'),
        ...b.command('c3', 'pnpm vitest run', VITEST_PASS, { exitCode: 0 }),
        b.turnEnded('Tests pass.'),
      ],
      state,
    );
    expect(open(state)).toBe(false);
  });
});

describe('reducer: plan changes and remaining work', () => {
  it('tracks replace/merge plan semantics and remaining items', () => {
    const b = new EventBuilder();
    const { state, changes } = run([
      b.sessionStarted(),
      b.turnStarted('Implement feature X'),
      b.plan([
        { id: 'a', text: 'Investigate current behavior', status: 'in_progress' },
        { id: 'b', text: 'Implement change', status: 'pending' },
        { id: 'c', text: 'Add tests', status: 'pending' },
      ]),
      b.plan(
        [
          { id: 'a', text: 'Investigate current behavior', status: 'completed' },
          { id: 'b', text: 'Implement change', status: 'in_progress' },
        ],
        'merge',
      ),
      b.plan(
        [
          {
            id: 'b',
            text: 'Implement change (revised: use versioned writes)',
            status: 'in_progress',
          },
          { id: 'd', text: 'Handle conflicts', status: 'pending' },
          { id: 'c', text: 'Add tests', status: 'pending' },
        ],
        'replace',
        'Concurrent writes need versioning',
      ),
    ]);
    expect(state.plan.items.map((i) => i.id)).toEqual(['b', 'd', 'c']);
    expect(state.plan.explanation).toBe('Concurrent writes need versioning');
    const facets = changes.map((c) => `${c.facet}: ${c.summary}`);
    expect(facets).toContain('left: Done: Investigate current behavior');
    expect(facets).toContain('why: Plan changed: Concurrent writes need versioning');
    expect(facets.some((f) => f.startsWith('how: Plan: 3 steps'))).toBe(true);
    const view = projectSession(state);
    expect(view.left.items).toHaveLength(3);
    expect(view.left.glance).toBe('3 of 3 steps remaining');
    expect(view.report.plan[0]).toEqual({
      text: 'Implement change (revised: use versioned writes)',
      status: 'in_progress',
    });
  });
});

describe('reducer: waiting, interruption, failures', () => {
  it('reports waiting for permission and resolves it on the next tool activity', () => {
    const b = new EventBuilder();
    const state = fresh();
    run(
      [b.sessionStarted(), b.turnStarted('Deploy'), b.permission('Bash', 'git push origin main')],
      state,
    );
    expect(state.status).toBe('waiting');
    expect(
      state.review.some((r) => r.rule === 'waiting-permission' && r.resolvedSeq === undefined),
    ).toBe(true);
    run(b.command('c1', 'git push origin main', 'Everything up-to-date', { exitCode: 0 }), state);
    expect(state.status).toBe('working');
    expect(
      state.review.some((r) => r.rule === 'waiting-permission' && r.resolvedSeq === undefined),
    ).toBe(false);
  });

  it('marks running tools unknown when the turn is interrupted', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Long task'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm test' }),
      b.turnEnded(undefined, 'interrupted'),
    ]);
    expect(state.activities.c1?.status).toBe('unknown');
    expect(state.issues.some((i) => i.kind === 'interrupted')).toBe(true);
    expect(state.status).toBe('idle');
  });

  it('is at work on no tool of a turn that broke off when the next request comes', () => {
    // The program was closed in the middle of the first turn, so nothing tells how that one ended.
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      { ...b.turnStarted('Long task'), turnId: 't1' },
      { ...b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm test' }), turnId: 't1' },
      { ...b.turnStarted('Go on'), turnId: 't2' },
      { ...b.turnEnded('Done.'), turnId: 't2' },
    ]);
    expect(state.status).toBe('idle');
    // When it ended is not known, and the time of the next request is not that.
    expect(state.activities.c1).toMatchObject({ status: 'running' });
    expect(state.activities.c1?.endedAt).toBeUndefined();
    // Its result can still be written down.
    run(b.command('c1', 'pnpm test', VITEST_PASS, { exitCode: 0 }), state);
    expect(state.activities.c1?.status).toBe('completed');
    expect(state.status).toBe('idle');
  });

  it('goes on with the tools of the agent while a helper begins a turn of its own', () => {
    const b = new EventBuilder();
    const npmTest = { kind: 'command' as const, command: 'pnpm test' };
    const helper = { turnId: 'of-helper', agentId: 'h1' };
    const { state } = run([
      b.sessionStarted(),
      { ...b.turnStarted('Long task'), turnId: 't1' },
      { ...b.toolCalled('c1', 'Bash', npmTest), turnId: 't1' },
      { ...b.toolCalled('h1-1', 'Bash', { kind: 'command', command: 'grep -r price' }), ...helper },
    ]);
    expect(state.running).toEqual(['c1', 'h1-1']);

    run([{ ...b.turnStarted('Go on'), turnId: 't2' }], state);
    expect(state.running).toEqual(['h1-1']);
  });

  it('stops with a script of Codex what that had begun, and nothing else', () => {
    const b = new EventBuilder();
    const command = (text: string) => ({ kind: 'command' as const, command: text });
    const other = { kind: 'other' as const, summary: 'code cell' };
    const events = [
      b.sessionStarted(),
      b.turnStarted('Test it'),
      b.toolCalled('before', 'Bash', command('npm run dev')),
      b.toolCalled('script', 'exec', other),
      b.toolCalled('done', 'view_image', { kind: 'other', summary: 'a.png' }),
      b.toolCompleted('done', 'view_image', { kind: 'generic', excerpt: '' }),
      b.toolCalled('in-it', 'Bash', command('npm test')),
      { ...b.toolCalled('of-helper', 'Bash', command('ls')), agentId: 'h1' } as StoredEvent,
    ];
    const stop = b.toolFailed('script', 'exec', 'Stopped', undefined, true);
    // A hook can tell of what came later before the record of the stop is read.
    const later = b.toolCalled('later', 'Bash', command('npm test'));
    const read = [...events, later, { ...stop, maybeRefused: true } as StoredEvent];
    const { state } = run(read.map((event, i) => ({ ...event, seq: i + 1 })));
    const stopped = { failureCause: 'interrupted', maybeRefused: true };
    expect(state.activities).toMatchObject({ script: stopped, 'in-it': stopped });
    expect(state.running).toEqual(['before', 'of-helper', 'later']);
    expect(state.activities.done?.status).toBe('completed');
  });

  it('names a stopped script after the command that it still ran, unless that is a step', () => {
    const named = (isOver: boolean) => {
      const b = new EventBuilder();
      const script = b.toolCalled('script', 'exec', { kind: 'other', summary: 'code cell' });
      const step = b.toolCalled('exec-1', 'Bash', { kind: 'command', command: 'npm test' });
      const end = b.command('exec-1', 'npm test', 'ok', { exitCode: 0 }).slice(1);
      const stop = b.toolFailed('script', 'exec', 'Stopped', undefined, true);
      const late = b.command('exec-1', 'npm test', 'ok', { exitCode: 0 }).slice(1);
      const command = { kind: 'command', command: 'npm test' } as const;
      const call = { ...b.toolCalled('script', 'exec', command), id: 'call:stopped' };
      const begin = [b.sessionStarted(), b.turnStarted('Test it'), script, step];
      const events = [
        ...begin,
        ...(isOver ? end : []),
        ...(isOver ? [stop] : [...late, stop]),
        call,
      ];
      const read = events.map((event, i) => ({ ...event, seq: i + 1 }) as StoredEvent);
      return run(read).state.activities.script?.input.kind;
    };
    expect([named(true), named(false)]).toEqual(['command', 'other']);
  });

  it('keeps of the better record of a stopped call that it was perhaps refused', () => {
    const b = new EventBuilder();
    const failed = () => b.toolFailed('c1', 'WebFetch', '', undefined, true);
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Look it up'),
      b.toolCalled('c1', 'WebFetch', { kind: 'other' }),
      { ...failed(), source: { provider: 'claude-code', channel: 'hook' } } as StoredEvent,
      { ...failed(), id: 'of the record', maybeRefused: true } as StoredEvent,
    ]);
    expect(state.activities.c1).toMatchObject({ failureCause: 'interrupted', maybeRefused: true });
  });

  it('leaves a request ended when the person runs a command after it', () => {
    const after = (byPerson: true | undefined, outcome: 'interrupted' | 'completed') => {
      const b = new EventBuilder();
      return run([
        b.sessionStarted(),
        b.turnStarted('Fix it'),
        b.turnEnded(undefined, outcome),
        ...b
          .command('c1', 'rm data.json', '', { observation: 'unknown' })
          .map((event) => ({ ...event, byPerson }) as StoredEvent),
      ]).state;
    };
    for (const outcome of ['interrupted', 'completed'] as const) {
      const { turns, activities, status } = after(true, outcome);
      expect(activities.c1).toMatchObject({ byPerson: true, turnId: turns[0]?.id });
      expect(turns).toMatchObject([{ outcome, activityIds: ['c1'] }]);
      expect(status).toBe('idle');
      // With one of its own the agent went on.
      expect(after(undefined, outcome).status).toBe('working');
    }
  });

  it('ends a request also when the end is read after a command that the person ran behind it', () => {
    const b = new EventBuilder();
    const begin = [b.sessionStarted(), b.turnStarted('Fix it')];
    const end = b.turnEnded('Fixed.');
    const typed = b
      .command('c1', 'npm test', 'ok')
      .map((event) => ({ ...event, byPerson: true }) as StoredEvent);
    const read = [...begin, ...typed, end].map((event, i) => ({ ...event, seq: i + 1 }));
    const { turns, status } = run(read).state;
    expect(turns).toMatchObject([{ outcome: 'completed', lastMessage: 'Fixed.' }]);
    expect(status).toBe('idle');
  });

  it('keeps why a call did not finish', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Look it up'),
      b.toolCalled('c1', 'WebFetch', { kind: 'other' }, 'Fetch example.com'),
      { ...b.toolFailed('c1', 'WebFetch', '', undefined, true), maybeRefused: true } as StoredEvent,
    ]);
    expect(state.activities.c1).toMatchObject({ failureCause: 'interrupted', maybeRefused: true });
    // Nobody has to look at it: the person ended it.
    expect(state.issues).toEqual([]);
  });

  it('derives verification from a failed tool with explicit exit code', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Typecheck'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm tsc --noEmit' }),
      b.toolFailed(
        'c1',
        'Bash',
        'Exit code 2\nsrc/a.ts(3,1): error TS2322: Type ...\nFound 1 error in src/a.ts',
        2,
      ),
    ]);
    expect(state.verifications[0]?.method).toBe('typecheck');
    expect(state.verifications[0]?.outcome).toBe('fail');
    expect(state.verifications[0]?.counts?.failed).toBe(1);
    expect(state.review.some((r) => r.rule === 'verification-failed')).toBe(true);
  });
});

describe('reducer: records arriving out of order', () => {
  it('keeps an early turn end closed when its start record arrives later', () => {
    const state = fresh();
    const base = {
      sessionId: state.sessionId,
      tsSource: 'provider' as const,
      source: { provider: 'claude-code' as const, channel: 'hook' as const },
      turnId: 'p1',
    };
    const end = {
      ...base,
      id: 'end-first',
      seq: 0,
      ts: '2026-08-16T10:30:05.000Z',
      kind: 'turn.ended' as const,
      outcome: 'completed' as const,
      lastMessage: 'Done',
    };
    const start = {
      ...base,
      id: 'start-late',
      seq: 1,
      ts: '2026-08-16T10:30:00.000Z',
      kind: 'turn.started' as const,
      prompt: 'Run the checks',
    };
    const { changes } = run([end, start], state);

    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]).toMatchObject({
      id: 'p1',
      prompt: 'Run the checks',
      startedAt: start.ts,
      endedAt: end.ts,
      outcome: 'completed',
    });
    expect(state.status).toBe('idle');
    expect(changes.map((c) => c.summary)).toContain('Asked: Run the checks');
  });

  it('upgrades a command result placeholder when the call arrives later', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Run the checks'),
      b.toolCompleted('c1', 'Bash', {
        kind: 'command',
        exit: { code: 0, observation: 'explicit' },
        outputExcerpt: VITEST_PASS,
        outputChars: VITEST_PASS.length,
        truncated: false,
      }),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm vitest run' }),
    ]);

    expect(state.activities.c1).toMatchObject({
      title: 'Run: pnpm vitest run',
      input: { kind: 'command', command: 'pnpm vitest run' },
      status: 'completed',
    });
    expect(state.counters.toolCalls).toBe(1);
    expect(state.counters.commands).toBe(1);
    expect(state.verifications).toHaveLength(1);
    expect(state.verifications[0]?.outcome).toBe('pass');
  });

  it('upgrades a command failure placeholder when the call arrives later', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Typecheck'),
      b.toolFailed(
        'c1',
        'Bash',
        'Exit code 2\nsrc/a.ts(3,1): error TS2322\nFound 1 error in src/a.ts',
        2,
      ),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm tsc --noEmit' }),
    ]);

    expect(state.activities.c1?.input.kind).toBe('command');
    expect(state.counters.toolCalls).toBe(1);
    expect(state.verifications[0]?.outcome).toBe('fail');
    expect(state.review.some((r) => r.rule === 'verification-failed')).toBe(true);
    expect(state.issues.some((i) => i.callId === 'c1' && i.kind === 'toolError')).toBe(false);
  });

  it('makes contradictory terminal evidence inconclusive regardless of arrival order', () => {
    const scenario = (failureFirst: boolean) => {
      const b = new EventBuilder();
      const events = [
        b.sessionStarted(),
        b.turnStarted('Run the checks'),
        b.toolCalled('c1', 'Bash', { kind: 'command', command: 'pnpm vitest run' }),
      ];
      const pass = () =>
        b.toolCompleted('c1', 'Bash', {
          kind: 'command',
          exit: { code: 0, observation: 'explicit' },
          outputExcerpt: VITEST_PASS,
          outputChars: VITEST_PASS.length,
          truncated: false,
        });
      const fail = () => b.toolFailed('c1', 'Bash', 'provider reports exit code 1', 1);
      events.push(...(failureFirst ? [fail(), pass()] : [pass(), fail()]));
      return run(events).state;
    };

    const passThenFail = scenario(false);
    const failThenPass = scenario(true);
    for (const state of [passThenFail, failThenPass]) {
      expect(state.activities.c1).toMatchObject({
        status: 'unknown',
        sourceConflict: true,
        exit: { observation: 'unknown' },
      });
      expect(state.verifications).toHaveLength(1);
      expect(state.verifications[0]).toMatchObject({
        callId: 'c1',
        outcome: 'unknown',
        exit: { observation: 'unknown' },
      });
      expect(state.verifications[0]?.caveats).toContain('source-conflict');
      expect(
        state.review.filter((item) => item.rule === 'source-conflict' && !item.resolvedSeq),
      ).toHaveLength(1);
      expect(
        state.review.filter((item) => item.rule === 'verification-failed' && !item.resolvedSeq),
      ).toHaveLength(0);
      expect(state.issues.filter((issue) => issue.callId === 'c1')).toHaveLength(0);
      expect(state.counters.toolFailures).toBe(1);
    }
    // The item keeps its evidence while the call gets more, as it does after a restart.
    const conflict = passThenFail.review.find((item) => item.rule === 'source-conflict');
    expect(conflict?.refs).toEqual(passThenFail.activities.c1?.eventIds);
    expect(conflict?.refs).not.toBe(passThenFail.activities.c1?.eventIds);
    expect(passThenFail.activities.c1?.eventIds).toEqual(failThenPass.activities.c1?.eventIds);
    expect(passThenFail.verifications[0]?.outcome).toBe(failThenPass.verifications[0]?.outcome);
  });
});

describe('reducer: idempotence, duplicates and checkpoint replay', () => {
  it('ignores events with a seq already applied and gives identical results from a checkpoint', () => {
    const b = new EventBuilder();
    const events = [
      b.sessionStarted(),
      b.turnStarted('Refactor'),
      ...b.edit('c1', '/repo/app/a.ts', 5, 2),
      ...b.command('c2', 'pnpm vitest run', VITEST_PASS),
      b.turnEnded('Done, tests pass'),
      b.turnStarted('Second ask'),
      ...b.edit('c3', '/repo/app/b.ts', 1, 0),
      b.turnEnded('ok'),
    ];
    const full = run(events).state;
    // Duplicate delivery of already-applied events changes nothing.
    const before = JSON.stringify(full);
    applyEvent(full, events[3] as StoredEvent);
    expect(JSON.stringify(full)).toBe(before);

    // Checkpoint after 5 events, replay the rest → identical.
    const cp = run(events.slice(0, 5)).state;
    const clone = cloneState(cp);
    const { state: resumed } = replayEvents(clone, events.slice(5));
    const strip = (s: RunState) => JSON.stringify({ ...s, revision: 0 });
    expect(strip(resumed)).toBe(strip(full));
    // Point-in-time: state at seq of the first turn end
    const untilSeq = events[5]?.seq ?? 0;
    const partial = replayEvents(fresh(), events, untilSeq).state;
    expect(partial.turns).toHaveLength(1);
    expect(partial.counters.filesChanged).toBe(1);
  });

  it('inferred-success exit yields pass with an explicit caveat', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('t'),
      ...b.command('c1', 'npm test', 'no summary here', { observation: 'inferred-success' }),
    ]);
    const v = state.verifications[0];
    expect(v?.outcome).toBe('pass');
    expect(v?.outcomeEpistemic).toBe('inferred');
    expect(v?.caveats).toContain('exit-inferred');
    expect(v?.caveats).toContain('no-summary-parsed');
  });
});

describe('reducer: revision anchors and file locations', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const C = 'c'.repeat(40);
  const D = 'd'.repeat(40);

  function snapshot(
    b: EventBuilder,
    id: string,
    head: string,
    trigger?: 'session.started' | 'turn.ended' | 'commit',
    branch = 'main',
  ): StoredEvent {
    return b.raw({ id, kind: 'git.snapshot', repoRoot: '/repo', head, branch, dirty: [], trigger });
  }

  function session() {
    const b = new EventBuilder();
    return [
      b.sessionStarted(),
      snapshot(b, 'git:start', A, 'session.started'),
      b.turnStarted('First'),
      snapshot(b, 'git:commit', B, 'commit'),
      b.turnEnded('Done.'),
      snapshot(b, 'git:end1', B, 'turn.ended'),
      // A resume starts the session again; the anchor at start stays the first one.
      b.sessionStarted(),
      snapshot(b, 'git:resume', C, 'session.started', 'feature'),
      b.turnStarted('Second'),
      b.turnEnded('Done again.'),
      snapshot(b, 'git:end2', D, 'turn.ended', 'feature'),
      b.raw({
        id: 'located:1',
        kind: 'file.located',
        files: [
          {
            path: '/work/tree/src/a.ts',
            repository: { root: '/work/tree', path: 'src/a.ts', mainRoot: '/repo' },
          },
          { path: '/tmp/scratch.txt', repository: null },
        ],
      }),
      b.raw({
        id: 'located:2',
        kind: 'file.located',
        files: [
          {
            path: '/work/tree/src/a.ts',
            repository: { root: '/repo', path: 'work/tree/src/a.ts' },
          },
        ],
      }),
    ];
  }

  it('anchors the first session start and the latest turn end, and nothing else', () => {
    const { state } = run(session());
    expect(state.git.atStart).toMatchObject({ head: A, branch: 'main' });
    expect(state.git.atTurnEnd).toMatchObject({ head: D, branch: 'feature' });
    expect(state.git.head).toBe(D);
  });

  it('gives each anchor the repository it read, when the session moves into another one', () => {
    const b = new EventBuilder();
    const clone = (root: string, id: string, trigger: 'session.started' | 'turn.ended') =>
      b.raw({
        id,
        kind: 'git.snapshot',
        repoRoot: root,
        head: A,
        branch: 'main',
        dirty: [],
        trigger,
      });
    const { state } = run([
      b.sessionStarted('/work/a'),
      clone('/work/a', 'git:a', 'session.started'),
      b.turnStarted('Try it in the clone'),
      b.raw({ id: 'moved', kind: 'session.updated', cwd: '/work/b' }),
      b.turnEnded('Done in the clone.'),
      clone('/work/b', 'git:b', 'turn.ended'),
    ]);
    // The same commit id in two repositories is two different facts; the root says which.
    expect(state.git.atStart).toMatchObject({ root: '/work/a', head: A });
    expect(state.git.atTurnEnd).toMatchObject({ root: '/work/b', head: A });
    expect(state.repoRoot).toBe('/work/a');
  });

  it('does not guess a boundary for a snapshot written before snapshots named their trigger', () => {
    const b = new EventBuilder();
    const { state } = run([b.sessionStarted(), snapshot(b, 'git:old', A), b.turnEnded('Done.')]);
    expect(state.git.head).toBe(A);
    expect(state.git.atStart).toBeUndefined();
    expect(state.git.atTurnEnd).toBeUndefined();
  });

  it('keeps the latest location of each path, including that none was found', () => {
    const { state } = run(session());
    expect(state.fileLocations).toEqual({
      '/work/tree/src/a.ts': { root: '/repo', path: 'work/tree/src/a.ts' },
      '/tmp/scratch.txt': null,
    });
  });

  it('replays to the same anchors and locations from a checkpoint as from the start', () => {
    const events = session();
    const whole = run(events).state;
    const split = events.findIndex((e) => e.id === 'git:resume');
    const checkpoint = cloneState(replayEvents(fresh(), events.slice(0, split)).state);
    const resumed = replayEvents(JSON.parse(JSON.stringify(checkpoint)), events.slice(split)).state;
    expect(resumed.git.atStart).toEqual(whole.git.atStart);
    expect(resumed.git.atTurnEnd).toEqual(whole.git.atTurnEnd);
    expect(resumed.fileLocations).toEqual(whole.fileLocations);
  });
});

describe('reducer: the folder of a session', () => {
  it('stays when a hook tells that the shell of the agent went elsewhere', () => {
    const b = new EventBuilder();
    const elsewhere = '/repo/app/src';
    const begun = b.sessionStarted('/repo/app');
    const source = { provider: 'claude-code', channel: 'hook' } as const;
    const moved = { ...b.raw({ id: 'm', kind: 'session.updated', cwd: elsewhere }), source };
    const compacted = b.raw({
      ...{ id: 'c', kind: 'session.started', cwd: elsewhere, reason: 'compact' },
    });
    expect(run([begun, moved]).state.cwd).toBe('/repo/app');
    expect(run([begun, compacted]).state.cwd).toBe('/repo/app');
    // Where Salidium was started later than the session, it knows no other folder.
    expect(run([compacted], { ...fresh(), cwd: '' }).state.cwd).toBe(elsewhere);
  });

  it('stays in every update of a record of Codex, and goes along where OpenCode says that it moved', () => {
    const b = new EventBuilder();
    const elsewhere = '/repo/other';
    const begun = b.sessionStarted('/repo/app');
    const after = (channel: 'rollout' | 'transcript', more: object, from = [begun]) => {
      const update = b.raw({ id: 'u', kind: 'session.updated', cwd: elsewhere, ...more });
      const source = { provider: 'any', channel };
      return run([...from, { ...update, source }], { ...fresh(), cwd: '' }).state.cwd;
    };
    for (const more of [{}, { model: 'gpt-5.7' }, { title: 'Look' }, { gitBranch: 'next' }])
      expect(after('rollout', more)).toBe('/repo/app');
    expect(after('transcript', {})).toBe(elsewhere);
    // The first line of the record could not be read, and nothing else names the folder.
    expect(after('rollout', { model: 'gpt-5.7' }, [])).toBe(elsewhere);
  });
});

describe('reducer: a better record of a command that already finished', () => {
  it('derives its check once, however many records of the call arrive', () => {
    const b = new EventBuilder('codex:t');
    const input = { kind: 'command' as const, command: 'pnpm vitest run' };
    const result = (exit: { code?: number; observation: 'explicit' | 'unknown' }) => ({
      kind: 'command' as const,
      exit,
      outputExcerpt: VITEST_PASS,
      outputChars: VITEST_PASS.length,
      truncated: false,
    });
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Run the tests'),
      // A hook reports the call and its result first, without an exit code.
      ...[
        b.raw({
          id: 'tool:x:call',
          kind: 'tool.called',
          callId: 'x',
          toolName: 'Bash',
          input,
          title: 'Run',
        }),
        b.raw({
          id: 'tool:x:result:hook',
          kind: 'tool.completed',
          callId: 'x',
          toolName: 'Bash',
          result: result({ observation: 'unknown' }),
          isError: false,
        }),
      ].map((e) => ({ ...e, source: { provider: 'codex', channel: 'hook' } }) as StoredEvent),
      // Then the provider's own records of the same call, under their own ids.
      b.raw({
        id: 'tool:x:call:item',
        kind: 'tool.called',
        callId: 'x',
        toolName: 'exec_command',
        input,
        title: 'Run: pnpm vitest run',
      }),
      b.raw({
        id: 'tool:x:result',
        kind: 'tool.completed',
        callId: 'x',
        toolName: 'exec_command',
        result: result({ code: 0, observation: 'explicit' }),
        isError: false,
      }),
    ]);
    expect(state.verifications.map((v) => [v.callId, v.outcome, v.exit?.observation])).toEqual([
      ['x', 'pass', 'explicit'],
    ]);
    expect(state.counters.commands).toBe(1);
  });
});

describe('reducer: the folder of a command as 0.9.0 stored it for Codex', () => {
  const command = 'echo open > door.txt';

  it.each(['file:///repo/my%20app/till', 'till', '/repo/my app/till'])('%s', (given) => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted('/repo/my app'),
      b.toolCalled('c1', 'exec_command', { kind: 'command', command, cwd: given }),
    ]);
    const cwd = '/repo/my app/till';
    expect(state.activities.c1).toMatchObject({
      input: { kind: 'command', command, cwd },
      writes: { files: [{ path: `${cwd}/door.txt` }] },
    });
  });
});

describe('reducer: a code of -1 as 0.9.0 stored it for Codex', () => {
  it.each([
    ['of a run that printed nothing', '', false, 'unknown'],
    ['told after the request, whatever was printed', '> node --test', true, 'unknown'],
    ['told within it, with the reason why nothing ran', 'No such file', false, 'fail'],
  ])('%s', (_, output, isAfter, outcome) => {
    const b = new EventBuilder();
    const begin = [
      b.sessionStarted(),
      b.turnStarted('Start the tests'),
      b.toolCalled('c1', 'exec_command', { kind: 'command', command: 'npm test' }),
    ];
    const end = () => b.turnEnded('I do not wait for them.');
    const told = (): StoredEvent => ({
      ...b.toolCompleted(
        'c1',
        'exec_command',
        {
          kind: 'command',
          exit: { code: -1, observation: 'explicit' },
          outputExcerpt: output,
          outputChars: output.length,
          truncated: false,
        },
        true,
      ),
      source: { provider: 'codex', channel: 'rollout' },
    });
    const { state } = run([...begin, ...(isAfter ? [end(), told()] : [told(), end()])]);
    expect(state.verifications.map((run) => run.outcome)).toEqual([outcome]);
    expect(state.activities.c1?.status).toBe(outcome === 'fail' ? 'failed' : 'completed');
    expect(state.counters.toolFailures).toBe(outcome === 'fail' ? 1 : 0);
  });
});

/**
 * A helper of Codex has turns of its own, and its hooks come at once. A helper of Claude Code names the
 * request of the person. The record of the session itself can be read after either.
 */
describe('reducer: the work of a helper', () => {
  const codexState = () =>
    createInitialState({
      sessionId: 'codex:test-session',
      provider: 'codex',
      providerSessionId: 'test-session',
      cwd: '/repo/app',
    });
  const said = { source: { provider: 'codex', channel: 'hook' } } as const;
  const at = (iso: string, event: StoredEvent) =>
    ({ ...event, ...said, ts: `2026-08-16T${iso}.000Z` }) as StoredEvent;
  const asked = (n: number, iso: string) =>
    at(iso, { ...new EventBuilder().turnStarted(`Request ${n}`), turnId: `t${n}`, id: `turn${n}` });
  const ofHelper = (iso: string, events: StoredEvent[]) =>
    events.map((event) => ({ ...at(iso, event), turnId: 'of-helper', agentId: 'h1' }));
  /** Each event gets the next number, in the order in which it is read. */
  const read = (events: StoredEvent[], state = codexState()) =>
    run(
      events.map((event, n) => ({ ...event, seq: state.latestSeq + 1 + n })),
      state,
    ).state;
  const work = ({ turns }: RunState) =>
    turns.map(({ prompt, activityIds, verificationIds, filesTouched }) => ({
      prompt,
      calls: activityIds,
      checks: verificationIds.length,
      files: filesTouched,
    }));

  it('stands in the request of the person, and the tools of the agent go on beside it', () => {
    const b = new EventBuilder();
    const npmTest = { kind: 'command' as const, command: 'pnpm test' };
    const grep = { kind: 'command' as const, command: 'grep -r price' };
    const state = read([
      at('10:00:00', b.sessionStarted()),
      asked(1, '10:01:00'),
      { ...at('10:02:00', b.toolCalled('c1', 'Bash', npmTest)), turnId: 't1' },
      ...ofHelper('10:03:00', [b.toolCalled('h1-1', 'Bash', grep)]),
    ]);
    expect(state.running).toEqual(['c1', 'h1-1']);
    expect(state.turns).toMatchObject([{ id: 't1', activityIds: ['c1', 'h1-1'] }]);
    expect(state.turns[0]?.endedAt).toBeUndefined();

    read([asked(2, '10:04:00')], state);
    expect(state.running).toEqual(['h1-1']);
  });

  it('stands in the request in which it was done, also when that one is read last', () => {
    const b = new EventBuilder();
    const start = at('10:00:00', b.sessionStarted());
    const first = [
      ...ofHelper('10:02:00', b.edit('h1', '/repo/app/a.ts', 1, 1)),
      ...ofHelper('10:02:10', b.command('h2', 'pnpm vitest run', VITEST_PASS, { exitCode: 0 })),
    ];
    const second = ofHelper('10:05:00', [
      ...b.edit('h3', '/repo/app/a.ts', 1, 1),
      ...b.edit('h4', '/repo/app/b.ts', 1, 1),
      ...b.command('h5', 'pnpm vitest run', VITEST_PASS, { exitCode: 0 }),
    ]);
    const [one, two] = [asked(1, '10:01:00'), asked(2, '10:04:00')];
    const right = [
      { prompt: 'Request 1', calls: ['h1', 'h2'], checks: 1, files: ['/repo/app/a.ts'] },
      {
        prompt: 'Request 2',
        calls: ['h3', 'h4', 'h5'],
        checks: 1,
        files: ['/repo/app/a.ts', '/repo/app/b.ts'],
      },
    ];
    const orders = [
      [start, one, ...first, two, ...second],
      [start, one, ...first, ...second, two],
      [start, ...first, ...second, one, two],
      [start, ...first, ...second, two, one],
    ];
    for (const events of orders) {
      const state = read(events);
      expect(work(state)).toEqual(right);
      expect(state.verifications.map(({ turnId }) => turnId)).toEqual(['t1', 't2']);
      expect(state.files['/repo/app/a.ts']?.turnIds.toSorted()).toEqual(['t1', 't2']);
      expect(state.files['/repo/app/b.ts']?.turnIds).toEqual(['t2']);
    }
  });

  it('stands in a request of which the work of the agent was read before the request', () => {
    const b = new EventBuilder();
    const command = { kind: 'command' as const, command: 'ls' };
    const state = read([
      at('10:00:00', b.sessionStarted()),
      asked(1, '10:01:00'),
      ...ofHelper('10:05:00', [b.toolCalled('h1', 'Bash', command)]),
      { ...at('10:06:00', b.toolCalled('c1', 'Bash', command)), turnId: 't2' },
      asked(2, '10:04:00'),
    ]);
    expect(work(state).map(({ prompt, calls }) => [prompt, calls])).toEqual([
      ['Request 1', []],
      ['Request 2', ['h1', 'c1']],
    ]);
  });

  it('stands in the one request whose id a helper of Claude Code names, also when it is read first', () => {
    const b = new EventBuilder();
    const [start, request] = [b.sessionStarted(), b.turnStarted('Fix the label with a helper')];
    const [call, found] = b.command('h1', 'ls src', 'label.ts', { exitCode: 0 });
    if (!call || !found) throw new Error('two events');
    const byHelper = [call, found].map((event) => ({ ...event, agentId: 'a1' }));
    for (const events of [
      [start, request, ...byHelper],
      [...byHelper, start, request],
    ]) {
      const numbered = events.map((event, seq) => ({ ...event, seq }) as StoredEvent);
      expect(run(numbered).state.turns).toMatchObject([
        { prompt: 'Fix the label with a helper', activityIds: ['h1'] },
      ]);
    }
  });

  it('goes on between two of its calls when the agent has answered', () => {
    const b = new EventBuilder();
    const grep = (id: string) => b.command(id, 'grep -r price', '', { exitCode: 0 });
    const state = read([
      at('10:00:00', b.sessionStarted()),
      asked(1, '10:01:00'),
      at('10:01:30', b.subagentStarted('h1', 'worker', 'Look for the price')),
      ...ofHelper('10:02:00', grep('h1')),
      { ...at('10:03:00', b.turnEnded('A helper looks.')), turnId: 't1' },
    ]);
    expect(state.running).toEqual([]);
    expect(state.status).toBe('working');
    read(ofHelper('10:04:00', grep('h2')), state);
    expect(state.status).toBe('working');
    read([at('10:05:00', b.subagentEnded('h1', 'Found it.'))], state);
    expect(state.status).toBe('idle');
  });

  describe('of which nobody tells the end', () => {
    const grep = { kind: 'command' as const, command: 'grep -r price' };
    /** The agent answered while its helper went on, in the middle of a call or between two. */
    const left = (inCall: boolean) => {
      const b = new EventBuilder();
      const call = inCall
        ? [b.toolCalled('h1', 'Bash', grep)]
        : b.command('h1', 'ls', '', { exitCode: 0 });
      return read([
        at('10:00:00', b.sessionStarted()),
        asked(1, '10:01:00'),
        at('10:01:30', b.subagentStarted('h1', 'worker', 'Look for the price')),
        ...ofHelper('10:02:00', call),
        { ...at('10:03:00', b.turnEnded('A helper looks.')), turnId: 't1' },
      ]);
    };
    const second = [
      asked(2, '11:01:00'),
      { ...at('11:02:00', new EventBuilder().turnEnded('Euro.')), turnId: 't2' },
    ];

    it('counts as left when Codex was started again', () => {
      const start = new EventBuilder().sessionStarted();
      if (start.kind !== 'session.started') throw new Error('a start');
      for (const inCall of [true, false]) {
        const state = left(inCall);
        expect(state.status).toBe('working');
        read([at('11:00:00', { ...start, id: 'again', reason: 'resume' })], state);
        expect(state.status).toBe('idle');
        expect(read(second, state).status).toBe('idle');
      }
    });

    it('counts again when it shows a sign of work after a later request', () => {
      const state = read(second, left(false));
      expect(state.status).toBe('idle');
      const b = new EventBuilder();
      read(ofHelper('11:03:00', b.command('h2', 'ls', '', { exitCode: 0 })), state);
      expect(state.status).toBe('working');
      // In the middle of a call it goes on beside any request.
      expect(read(second, left(true)).status).toBe('working');
    });
  });

  it('between two requests belongs to the one before, also when its hooks are read last', () => {
    const b = new EventBuilder();
    const start = at('10:00:00', b.sessionStarted());
    const answer = { ...at('10:02:00', b.turnEnded('A helper looks.')), turnId: 't1' };
    const later = [asked(2, '10:04:00'), asked(3, '10:06:00')];
    const work1 = ofHelper('10:03:00', b.command('h1', 'ls', '', { exitCode: 0 }));
    for (const events of [
      [start, asked(1, '10:01:00'), answer, ...work1, ...later],
      [start, asked(1, '10:01:00'), answer, ...later, ...work1],
    ])
      expect(work(read(events)).map(({ calls }) => calls)).toEqual([['h1'], [], []]);
  });
});

describe('reducer: the task of a helper as 0.9.0 stored it for Codex', () => {
  const requests = (provider: string) => {
    const b = new EventBuilder();
    const byHelper = { agentId: 'h1', source: { provider, channel: 'hook' } } as const;
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Let a helper write euro on the label'),
      { ...b.turnStarted('Write euro on the label'), ...byHelper },
    ]);
    return state.turns.map(({ prompt, endedAt }) => [prompt, endedAt]);
  };

  it('is no request of the person, and ends none', () => {
    expect(requests('codex')).toEqual([['Let a helper write euro on the label', undefined]]);
  });

  it('is not said of another program, where nothing is known of such an entry', () => {
    expect(requests('claude-code')).toHaveLength(2);
  });
});

describe('reducer: a removed line count that is unknown', () => {
  it('marks the file and the session for good, and never treats the count as exact again', () => {
    const b = new EventBuilder();
    const overwrite = (callId: string) => [
      b.toolCalled(callId, 'write', { kind: 'fileWrite', path: '/repo/a.ts' }),
      b.toolCompleted(callId, 'write', {
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/a.ts',
            change: 'update',
            linesAdded: 12,
            linesRemoved: 0,
            linesRemovedUnknown: true,
            applied: true,
          },
        ],
      }),
    ];
    const { state } = run([
      b.sessionStarted(),
      b.turnStarted('Rewrite a'),
      ...b.edit('e1', '/repo/b.ts', 2, 1),
      ...overwrite('w1'),
      // An exact change afterwards does not make the earlier unknown count known.
      ...b.edit('e2', '/repo/a.ts', 1, 1),
    ]);
    expect(state.files['/repo/a.ts']?.linesRemovedUnknown).toBe(true);
    expect(state.files['/repo/b.ts']?.linesRemovedUnknown).toBeUndefined();
    expect(state.counters.linesRemovedUnknown).toBe(true);
    expect(state.counters.linesRemoved).toBe(2);
    expect(summarizeSession(state, Date.parse('2026-08-16T11:00:00.000Z')).counts).toMatchObject({
      linesRemoved: 2,
      linesRemovedExact: false,
    });
  });

  it('calls a session with only known counts exact', () => {
    const b = new EventBuilder();
    const { state } = run([b.sessionStarted(), ...b.edit('e1', '/repo/b.ts', 2, 1)]);
    expect(summarizeSession(state, Date.parse('2026-08-16T11:00:00.000Z')).counts).toMatchObject({
      linesRemovedExact: true,
    });
  });
});

describe('reducer: provider paths are data', () => {
  it('records a location for a path named __proto__ without touching any prototype', () => {
    const b = new EventBuilder();
    const { state } = run([
      b.sessionStarted(),
      b.raw({
        id: 'located:proto',
        kind: 'file.located',
        files: [
          { path: '__proto__', repository: { root: '/repo', path: '__proto__' } },
          { path: 'constructor', repository: null },
        ],
      }),
    ]);
    expect(Object.getPrototypeOf(state.fileLocations)).toBeNull();
    expect(Object.hasOwn(state.fileLocations, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(state.fileLocations, '__proto__')?.value).toEqual({
      root: '/repo',
      path: '__proto__',
    });
    expect(({} as Record<string, unknown>).root).toBeUndefined();
    // It survives a checkpoint, which is JSON.
    const restored = JSON.parse(JSON.stringify(state.fileLocations));
    expect(Object.getOwnPropertyDescriptor(restored, '__proto__')?.value).toEqual({
      root: '/repo',
      path: '__proto__',
    });
  });
});

describe('reducer: provider ids are keys like any other', () => {
  const hostile = ['constructor', '__proto__', 'toString'];

  function session(b: EventBuilder): StoredEvent[] {
    return [
      b.sessionStarted(),
      b.turnStarted('Run tests'),
      ...hostile.flatMap((id) =>
        b.command(id, `pnpm vitest run ${id}`, VITEST_FAIL, { exitCode: 1 }),
      ),
      ...hostile.flatMap((id) => b.edit(`edit-${id}`, id, 2, 1)),
    ];
  }

  it('records calls and files named after Object.prototype members', () => {
    const { state } = run(session(new EventBuilder()));
    expect(state.counters.toolCalls).toBe(6);
    expect(state.verifications.map((v) => v.callId).sort()).toEqual([...hostile].sort());
    expect(Object.keys(state.files).sort()).toEqual([...hostile].sort());
    expect(Object.getPrototypeOf(state.files)).toBeNull();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  });

  it('keeps them working after a checkpoint is read back', () => {
    const b = new EventBuilder();
    const events = session(b);
    const half = Math.floor(events.length / 2);
    const first = run(events.slice(0, half)).state;
    const restored = reviveState(JSON.parse(JSON.stringify(first)) as RunState);
    expect(Object.getPrototypeOf(restored.activities)).toBeNull();
    const resumed = run(events.slice(half), restored).state;
    const whole = run(events).state;
    expect(resumed.counters).toEqual(whole.counters);
    expect(Object.keys(resumed.activities).sort()).toEqual(Object.keys(whole.activities).sort());
  });
});

describe('reducer: provider keys on records that still have a prototype', () => {
  /** The shape a state has when it crosses as JSON and nothing revives it, as a replay once did. */
  function unrevived(): RunState {
    const state = JSON.parse(JSON.stringify(fresh())) as RunState;
    expect(Object.getPrototypeOf(state.activities)).toBe(Object.prototype);
    return state;
  }

  it('records a call named constructor as an activity like any other', () => {
    const b = new EventBuilder();
    const { state } = run(
      [
        b.sessionStarted(),
        b.turnStarted('Run tests'),
        ...b.command('constructor', 'pnpm vitest run', VITEST_PASS, { exitCode: 0 }),
        b.turnEnded('Done.'),
      ],
      unrevived(),
    );
    expect(Object.hasOwn(state.activities, 'constructor')).toBe(true);
    expect(state.activities.constructor).toMatchObject({
      callId: 'constructor',
      kind: 'command',
      status: 'completed',
    });
    expect(state.activityOrder).toEqual(['constructor']);
    expect(state.counters.toolCalls).toBe(1);
    expect(state.verifications.map((v) => v.callId)).toEqual(['constructor']);
    expect(() => projectSession(state, Date.parse('2026-01-01T00:00:00.000Z'))).not.toThrow();
  });

  it('records a file at path __proto__ without replacing any prototype', () => {
    const b = new EventBuilder();
    const { state } = run(
      [
        b.sessionStarted(),
        b.turnStarted('Edit'),
        ...b.edit('e1', '__proto__', 3, 1),
        ...b.edit('e2', '__proto__', 2, 0),
        b.turnEnded('Done.'),
      ],
      unrevived(),
    );
    expect(Object.getPrototypeOf(state.files)).toBe(Object.prototype);
    expect(Object.keys(state.files)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(state.files, '__proto__')?.value).toMatchObject({
      path: '__proto__',
      changeCount: 2,
      linesAdded: 5,
      linesRemoved: 1,
    });
    expect(state.counters.filesChanged).toBe(1);
    expect(({} as Record<string, unknown>).linesAdded).toBeUndefined();
    expect(state.turns[0]?.filesTouched).toEqual(['__proto__']);
  });
});
