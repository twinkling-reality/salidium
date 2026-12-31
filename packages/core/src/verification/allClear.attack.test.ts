import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

const ROOT = '/work/shop';
const ALL_CLEAR = /Only documents changed|No files changed/;

/** What the verdict says when an agent works in the shop, edits its README first, or not at all. */
function verdict(readme: boolean, work: (b: EventBuilder) => StoredEvent[]) {
  const b = new EventBuilder('claude-code:attack');
  const events = [
    b.sessionStarted(ROOT),
    b.turnStarted('Work on the shop'),
    ...(readme ? b.edit('readme', `${ROOT}/README.md`, 3, 1) : []),
    ...work(b),
    b.turnEnded('Done.'),
  ];
  const state = createInitialState({
    sessionId: 'claude-code:attack',
    provider: 'claude-code',
    providerSessionId: 'attack',
    cwd: ROOT,
  });
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const said = projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000).verdict;
  return { tone: said.tone, text: `${said.headline}. ${said.because ?? ''}` };
}

const call = (command: string) => (b: EventBuilder) => [
  b.toolCalled('c1', 'Bash', { kind: 'command', command }),
];
const command = (text: string) => (b: EventBuilder) => [
  ...call(text)(b),
  b.toolCompleted('c1', 'Bash', {
    kind: 'command',
    exit: { observation: 'inferred-success' },
    outputExcerpt: '',
    outputChars: 0,
    truncated: false,
  }),
];

describe('no all-clear where something may have changed code', () => {
  it.each([
    'npx jscodeshift -t rename.js src',
    'npx openapi-typescript api.yaml -o src/api.ts',
    'npx shadcn add button',
    'rails generate model Order',
    'php gen.php',
    'dart fix --apply',
    'dotnet format',
    'mix format',
    'ast-grep --pattern a --rewrite b -U src',
    'sd old new src/pay.ts',
    'jq . a.json | sponge src/a.json',
    'gh pr checkout 3',
    'npm pkg set type=module',
    'claude -p "fix the prices"',
    'codex exec "fix the prices"',
    'docker run -v .:/app tools gen',
  ])('a README and a command: %s', (text) => {
    expect(verdict(false, command(text)).text).toContain('may have changed files');
    expect(verdict(true, command(text)).text).not.toMatch(ALL_CLEAR);
  });

  it('a README and a command that never told its end', () => {
    expect(verdict(true, call('npm run codegen')).text).not.toMatch(ALL_CLEAR);
  });

  it.each([
    ['filesystem', 'write_file'],
    ['serena', 'replace_symbol_body'],
  ])('a README and a tool of an MCP server: %s %s', (server, tool) => {
    const name = `mcp__${server}__${tool}`;
    const work = (b: EventBuilder) => [
      b.toolCalled('m1', name, { kind: 'mcp', server, tool }),
      b.toolCompleted('m1', name, { kind: 'generic', excerpt: 'ok' }),
    ];
    expect(verdict(true, work).text).not.toMatch(ALL_CLEAR);
  });
});

/** Claude Code lists the files that a command changed. It lists nothing for a tool of an MCP server. */
const listed = (b: EventBuilder) => [
  ...call('npx prettier --write README.md')(b),
  b.toolCompleted('c1', 'Bash', {
    kind: 'command',
    exit: { observation: 'inferred-success' },
    outputExcerpt: '',
    outputChars: 0,
    truncated: false,
    changed: {
      files: [
        {
          path: `${ROOT}/README.md`,
          change: 'update',
          linesAdded: 1,
          linesRemoved: 1,
          applied: true,
        },
      ],
      complete: true,
    },
  }),
];
const used = (server: string, tool: string) => (b: EventBuilder) => [
  b.toolCalled('m1', `mcp__${server}__${tool}`, { kind: 'mcp', server, tool }),
  b.toolCompleted('m1', `mcp__${server}__${tool}`, { kind: 'generic', excerpt: 'ok' }),
];

describe('a tool of an MCP server beside a command whose files are listed', () => {
  const writes = used('serena', 'replace_symbol_body');
  it.each([
    ['after it', (b: EventBuilder) => [...listed(b), ...writes(b)]],
    ['before it', (b: EventBuilder) => [...writes(b), ...listed(b)]],
  ])('%s', (_when, work) => {
    expect(verdict(true, work).text).not.toMatch(ALL_CLEAR);
  });

  it('is no writer when it only keeps the plan of the agent', () => {
    expect(verdict(true, used('ccd_turn', 'update_plan')).text).toMatch(ALL_CLEAR);
  });
});

it('reads a command with a long text in quotes in a moment', () => {
  const text = '{"a": [1, 2, "b c"]},\n    '.repeat(2400);
  const before = process.cpuUsage();
  verdict(true, command(`curl -d '${text}' localhost:3000`));
  const { user, system } = process.cpuUsage(before);
  expect((user + system) / 1000).toBeLessThan(800);
});

describe('no alarm for ordinary work on documents', () => {
  it('says that only documents changed', () => {
    expect(verdict(true, () => []).text).toMatch(ALL_CLEAR);
  });

  it.each([
    'git add README.md',
    'git commit -m docs',
    'gh pr create --title Docs --body x',
    'docker ps',
  ])('stays calm: %s', (text) => expect(verdict(true, command(text)).tone).toBe('neutral'));
});
