import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { plannedChecks } from './classifyCommand.ts';

/** A command can hold text that nobody runs: a file it writes, a message, a comment. */
const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
/** The state keeps the first 1,200 characters of a command. */
const LONG = `${'One more line of the text.\n'.repeat(60)}`;

function session(run: string, prints = '', records?: string[]) {
  const b = new EventBuilder('claude-code:text');
  const state = createInitialState({
    sessionId: 'claude-code:text',
    provider: 'claude-code',
    providerSessionId: 'text',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [
    b.sessionStarted(ROOT),
    b.turnStarted('Work on the shop'),
    ...b.edit('c0', `${ROOT}/src/pay.ts`, 3, 1),
    b.toolCalled('c1', 'Bash', { kind: 'command', command: run }),
    b.toolCompleted('c1', 'Bash', {
      kind: 'command',
      exit: { observation: 'inferred-success' },
      outputExcerpt: prints,
      outputChars: prints.length,
      truncated: false,
      ...(records
        ? {
            changed: {
              files: records.map((name) => ({
                path: `${ROOT}/${name}`,
                change: 'update' as const,
                linesAdded: 1,
                linesRemoved: 1,
                applied: true,
              })),
              complete: true as const,
            },
          }
        : {}),
    }),
    b.turnEnded('Done.'),
  ];
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  return {
    state,
    view: projectSession(state, now),
    trust: summarizeSession(state, now).trust?.state,
  };
}

const NOTHING_RAN: Array<[what: string, command: (text: string) => string]> = [
  ['a file', (text) => `cat > README.md <<'EOF'\nTo test:\n\n    npm test\n${text}EOF`],
  ['a file that a program writes', (text) => `tee README.md <<EOF\nnpx vitest run\n${text}EOF`],
  ['a message', (text) => `git commit -m "Check types\n\nnpx tsc --noEmit\n${text}"`],
  ['the last line of one', (text) => `git commit -m "Check\n${text}npm test" --no-verify`],
  [
    'a message from a here-document',
    (text) => `git commit -m "$(cat <<'EOF'\nTell more\n\nmake test\n${text}EOF\n)"`,
  ],
  ['single quotes', (text) => `node -e '\nnpm test\n${text}'`],
  ['a comment', (text) => `ls src\n# still to do; npx tsc --noEmit\n# ${text}ls`],
  ['a comment with a quote', (text) => `ls # don't; npm test\n# it's not done: ${text}ls`],
  [
    'text whose last line ends in a backslash',
    (text) => `cat > README.md <<'EOF'\n${text}npm test \\\nEOF`,
  ],
  ['a script that is only written', (text) => `cat > x.sh <<'EOF'\nset -e\n${text}npm test\nEOF`],
];

describe('text that a command only writes down', () => {
  it.each(NOTHING_RAN)('is no check: %s', (_what, command) => {
    for (const text of ['', LONG]) {
      const run = command(text);
      const { state, view, trust } = session(run);
      expect([plannedChecks(run), state.verifications, trust]).toEqual([[], [], 'unchecked']);
      expect(view.verdict.headline).not.toMatch(/passed/);
    }
  });

  it.each(['', LONG])('is no push', (text) => {
    const { state } = session(`git commit -F - <<'EOF'\nSay when to\n\ngit push\n${text}EOF`);
    expect([state.git.pushes, state.review.map(({ rule }) => rule)]).toEqual([
      [],
      expect.not.arrayContaining(['git-push']),
    ]);
  });
});

describe('a check beside such text', () => {
  const README = (text: string) => `cat > README.md <<'EOF'\nnpm test\n${text}EOF`;

  it.each(['', LONG])('counts as before', (text) => {
    for (const run of [
      `${README(text)}\nnpx vitest run`,
      `npx vitest run\n# don't; ${text.replaceAll('\n', ' ')}`,
      `npx vitest run # all of them; it's quick ${text.replaceAll('\n', ' ')}`,
      `git commit -m "Say \\"go\\"\n${text}" && npx vitest run`,
    ]) {
      const { state, trust } = session(run, PASS);
      expect(state.verifications.map(({ runner, scope }) => [runner, scope])).toEqual([
        ['vitest', 'full'],
      ]);
      expect(trust).toBe('verified');
    }
  });

  it.each([
    `npx vitest run -t "doesn't crash" > t.log 2>&1 || echo "it's red"`,
    `npx vitest run > t.log # don't stop\necho "it's done"`,
    'npx vitest run -t "a\nb" || true',
    'npx vitest run > t.log # all \\\necho done',
    'npx vitest run \\\n  > t.log; echo done',
  ])('is hidden by what stands behind it: %s', (run) => {
    expect(plannedChecks(run)).toMatchObject([{ runner: 'vitest', hiddenBy: expect.anything() }]);
  });

  it('shows its result only in what it prints when another shell runs the text', () => {
    const run = "bash <<'EOF'\nnpx vitest run\necho done\nEOF";
    expect(session(run).trust).toBe('unchecked');
    expect(session(run, PASS).trust).toBe('verified');
  });

  it('is found behind the part of the command that is not kept', () => {
    const text = README(LONG);
    const push = session(`${text}\ngit add -A && git commit -m x && git push`).state;
    expect([push.git.pushes.length, push.review.map(({ rule }) => rule)]).toEqual([
      1,
      expect.arrayContaining(['git-push']),
    ]);
    const script = session(`${text}\nsh scripts/check.sh`, PASS).state;
    expect(script.verifications).toMatchObject([{ callId: 'c1', outcome: 'pass' }]);
    const report = session(`${text}\nnpx vitest run | tee t.log`, PASS, ['t.log', 'README.md']);
    expect(report.trust).toBe('verified');
    expect(report.view.changes.scratch?.text).toBe('1 scratch file not counted: t.log.');
  });
});
