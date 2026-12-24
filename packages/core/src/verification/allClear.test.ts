import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** "Only documents changed" is said of everything that ran, so one call that may have changed code ends it. */
const ROOT = '/work/shop';
const ALL_CLEAR = 'Only documents changed';

type Work = (b: EventBuilder) => StoredEvent[];

function read(work: Work, { readme = true, ends = true } = {}) {
  const b = new EventBuilder('claude-code:docs');
  const events = [
    b.sessionStarted(ROOT),
    b.turnStarted('Work on the shop'),
    ...(readme ? b.edit('readme', `${ROOT}/README.md`, 3, 1) : []),
    ...work(b),
    ...(ends ? [b.turnEnded('Done.')] : []),
  ];
  const state = createInitialState({
    sessionId: 'claude-code:docs',
    provider: 'claude-code',
    providerSessionId: 'docs',
    cwd: ROOT,
  });
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  const { verdict } = view;
  return {
    tone: verdict.tone,
    text: `${verdict.headline}. ${verdict.because ?? ''}`,
    more: view.changes.unread?.text,
    row: summarizeSession(state, now),
  };
}

const called =
  (command: string, id = 'c1') =>
  (b: EventBuilder) => [b.toolCalled(id, 'Bash', { kind: 'command', command })];

/** `lists` is what Claude Code tells of the files that a command changed. */
const ran =
  (command: string, prints = '', lists?: string[], id = 'c1') =>
  (b: EventBuilder) => [
    ...called(command, id)(b),
    b.toolCompleted(id, 'Bash', {
      kind: 'command',
      exit: { observation: 'inferred-success' },
      outputExcerpt: prints,
      outputChars: prints.length,
      truncated: false,
      ...(lists && {
        changed: {
          files: lists.map((name) => ({
            path: `${ROOT}/${name}`,
            change: 'update' as const,
            linesAdded: 1,
            linesRemoved: 1,
            applied: true,
          })),
          complete: true as const,
        },
      }),
    }),
  ];

const usedTool = (server: string, tool: string) => (b: EventBuilder) => [
  b.toolCalled('m1', `mcp__${server}__${tool}`, { kind: 'mcp', server, tool }),
  b.toolCompleted('m1', `mcp__${server}__${tool}`, { kind: 'generic', excerpt: 'ok' }),
];

describe('no all-clear where something may have changed code', () => {
  it.each([
    ['npx jscodeshift -t rename.js src', 'jscodeshift'],
    ['npx openapi-typescript api.yaml -o src/api.ts', 'openapi-typescript'],
    ['rails generate model Order', 'rails generate'],
    ['php gen.php', 'php'],
    ['dart fix --apply', 'dart fix'],
    ['dotnet format', 'dotnet format'],
    ['ast-grep --pattern a --rewrite b -U src', 'ast-grep'],
    ['sd old new src/pay.ts', 'sd'],
    ['jq . a.json | sponge src/a.json', 'sponge'],
    ['gh pr checkout 3', 'gh pr'],
    ['npm pkg set type=module', 'npm pkg'],
    ['claude -p "fix the prices"', 'claude'],
    ['docker run -v .:/app tools gen', 'docker run'],
    ['cargo clippy --fix', 'cargo clippy'],
  ])('%s', (command, program) => {
    const alone = read(ran(command), { readme: false });
    expect(alone.text).toContain(`Commands ran that may have changed files: ${program}`);
    const beside = read(ran(command));
    expect(beside.text).toContain(
      'At least 1 file changed. Only documents are known to have changed.',
    );
    expect(beside.more).toContain(`A command may have changed more files: ${program}`);
    expect(beside.row.counts.filesAtLeast).toBe(true);
  });

  it('a command that never told its end', () => {
    expect(read(called('npm run codegen')).text).not.toContain(ALL_CLEAR);
  });

  it('a command that is too long to keep', () => {
    const long = `echo ${'word '.repeat(400)}; npx jscodeshift src`;
    const { text, more } = read(ran(long));
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain('jscodeshift');
  });

  it.each([
    ['filesystem', 'write_file'],
    ['serena', 'replace_symbol_body'],
    ['jetbrains', 'renameElement'],
  ])('a tool of an MCP server: %s %s', (server, tool) => {
    const { text, more } = read(usedTool(server, tool));
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain(`A tool may have changed more files: ${tool}.`);
  });

  it('a tool of an MCP server, also when the agent lists what its commands changed', () => {
    const { text, more } = read((b) => [
      ...ran('npx prettier --write README.md', '', ['README.md'])(b),
      ...usedTool('serena', 'replace_symbol_body')(b),
    ]);
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain('A tool may have changed more files: replace_symbol_body.');
  });

  it('a subagent of which nothing was recorded', () => {
    const { text, more } = read((b) => [
      b.subagentStarted('s1', 'general-purpose', 'Fix the prices'),
      b.subagentEnded('s1', 'Fixed.'),
    ]);
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain('Nothing was recorded of a subagent.');
  });

  it('a commit that holds more files than the session knows', () => {
    const prints = '[main 1234567] Docs\n 5 files changed, 40 insertions(+), 3 deletions(-)';
    const { text, more } = read(ran('git add -A && git commit -m Docs', prints));
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain('A commit holds 5 files.');
  });

  it('more changed files in the folder than the session knows', () => {
    const git = (b: EventBuilder, trigger: 'session.started' | 'turn.ended', dirty: string[]) =>
      b.raw({
        id: `git:${trigger}`,
        kind: 'git.snapshot',
        trigger,
        repoRoot: ROOT,
        head: 'a'.repeat(40),
        branch: 'main',
        dirty: dirty.map((path) => ({ path, status: 'M' })),
      });
    const { text, more } = read(
      (b) => [
        git(b, 'session.started', []),
        b.turnEnded('Done.'),
        git(b, 'turn.ended', ['README.md', 'src/pay.ts', 'src/cart.ts']),
      ],
      { ends: false },
    );
    expect(text).not.toContain(ALL_CLEAR);
    expect(more).toContain('Git shows 3 changed files.');
  });
});

describe('no alarm for ordinary work on documents', () => {
  it.each<[string, Work]>([
    ['nothing else', () => []],
    [
      'a commit of the same file',
      ran('git add README.md && git commit -m docs', ' 1 file changed'),
    ],
    ['a pull request', ran('gh pr create --title Docs --body "$(cat a.md)"')],
    ['a look at containers', ran('docker ps')],
    ['a check', ran('npx markdownlint-cli2 README.md')],
    ['a tool of a service', usedTool('github', 'create_issue')],
    ['a tool that reads', usedTool('filesystem', 'read_file')],
    ['the plan of the agent', usedTool('app', 'update_plan')],
  ])('%s', (_what, work) => {
    expect(read(work)).toMatchObject({ tone: 'neutral', text: expect.stringContaining(ALL_CLEAR) });
  });

  it('a command of which the agent lists every file it changed', () => {
    const listed = (b: EventBuilder) => [
      ...ran('npx prettier --write README.md', '', ['README.md'])(b),
      ...ran('npx jscodeshift src', '', undefined, 'c2')(b),
    ];
    expect(read(listed).text).toContain(ALL_CLEAR);
    expect(read(ran('npx jscodeshift src')).text).not.toContain(ALL_CLEAR);
  });

  it('a command that was refused', () => {
    const refused = (b: EventBuilder) => [
      ...called('npx jscodeshift src')(b),
      b.raw({
        id: 'tool:c1:failed',
        kind: 'tool.failed',
        callId: 'c1',
        toolName: 'Bash',
        errorExcerpt: 'The user refused.',
        cause: 'rejected',
        interrupted: false,
      }),
    ];
    expect(read(refused).text).toContain(ALL_CLEAR);
  });
});
