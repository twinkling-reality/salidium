import { describe, expect, it } from 'vitest';
import {
  namedSession,
  pickSession,
  providerDisplayName,
  sessionNotPicked,
  sessionSearchQuery,
} from './showSession.ts';

describe('show session provider handling', () => {
  it('searches the provider session suffix for built-in and namespaced full ids', () => {
    expect(sessionSearchQuery('claude-code:session-1')).toBe('session-1');
    expect(sessionSearchQuery('example/agent:session-2')).toBe('session-2');
  });

  it('does not reinterpret arbitrary colon-shaped search text as a provider id', () => {
    expect(sessionSearchQuery('Not/A/Provider:session-2')).toBe('Not/A/Provider:session-2');
    expect(sessionSearchQuery('project: task')).toBe('project: task');
  });

  it('uses descriptor labels and never calls an unknown provider Codex', () => {
    expect(
      providerDisplayName('example/agent', [
        {
          id: 'example/agent',
          displayName: 'Example Agent',
          hooksInstalled: false,
          sourcesWatched: 0,
        },
      ]),
    ).toBe('Example Agent');
    expect(providerDisplayName('another/agent')).toBe('another/agent');
    expect(providerDisplayName('claude-code')).toBe('Claude Code');
    expect(providerDisplayName('codex')).toBe('Codex');
  });
});

describe('which session a person named', () => {
  const rows = [
    { id: 'claude-code:aaaa1111-0000-4000-8000-00000000beef', title: 'Fix the login' },
    { id: 'codex:aaaa2222-0000-4000-8000-00000000cafe', title: 'Tidy the aaaa1111 notes' },
  ];
  const [first, second] = rows as [(typeof rows)[0], (typeof rows)[0]];

  it('takes the whole id, its start or its end, with or without the agent', () => {
    for (const text of [
      first.id,
      'aaaa1111-0000-4000-8000-00000000beef',
      'AAAA1111-0000-4000-8000-00000000BEEF',
    ])
      expect(pickSession(rows, text), text).toEqual({ kind: 'one', session: first, by: 'id' });
    for (const text of [
      'aaaa1111',
      'AAAA1111',
      '0000beef',
      'claude-code:aaaa1111',
      'claude-code:aaaa',
    ])
      expect(pickSession(rows, text), text).toEqual({ kind: 'one', session: first, by: 'part' });
  });

  it('names both when two fit', () => {
    const pick = pickSession(rows, 'aaaa');
    expect(pick).toEqual({ kind: 'several', sessions: rows, by: 'part' });
    if (pick.kind !== 'several') throw new Error('unreachable');
    expect(sessionNotPicked('aaaa', pick)).toBe(
      `more than one session matches aaaa. Name one by its id:\n  ${first.id}  "Fix the login"\n  ${second.id}  "Tidy the aaaa1111 notes"\n`,
    );
  });

  it('uses the words only when no id fits, and says so', () => {
    expect(pickSession([second], 'notes')).toEqual({ kind: 'one', session: second, by: 'words' });
    // Three letters are a word. An id that happens to start with them is not what was meant.
    expect(pickSession(rows, 'aaa')).toEqual({ kind: 'one', session: second, by: 'words' });
  });

  it('says what to type for a second word, and for a value that would not be read', () => {
    expect(namedSession(['show'])).toEqual({ wanted: undefined });
    expect(namedSession(['--json', 'check', 'fix login', '--since=0'])).toEqual({
      wanted: 'fix login',
    });
    for (const [typed, right] of [
      [['show', 'fix', "the $x's", '--width=80'], `show 'fix the $x'\\''s' --width=80`],
      [['check-session', 'a1', '--since', 'last-pass'], 'check-session a1 --since=last-pass'],
      [['show', '--query', 'failed checks', '--brief'], 'show "--query=failed checks" --brief'],
    ] as const)
      expect(namedSession(typed)).toEqual({
        problem: expect.stringContaining(`: npx salidium ${right}`),
      });
  });

  it('never reads a whole id as words, although another session has it in its name or path', () => {
    for (const text of [
      'dddd5555-0000-4000-8000-000000000bad',
      'claude-code:dddd5555-0000-4000-8000-000000000bad',
      'claude-code:notes',
    ])
      expect(pickSession([first], text), text).toEqual({ kind: 'none' });
  });

  it('never takes the session of another agent for the one that was named', () => {
    expect(pickSession([first], 'codex:aaaa1111')).toEqual({ kind: 'none' });
    expect(sessionNotPicked('codex:aaaa1111', { kind: 'none' })).toBe(
      'no session matching codex:aaaa1111, by id, name, repository or path\n',
    );
  });
});
