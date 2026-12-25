import { CanonicalEventSchema, type StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { extractTurnsFromEvents } from './sessionAttribution.ts';

const FOLDER = '/made-up/shop';

function turnsOf(provider: string) {
  let seq = 0;
  const event = (more: object): StoredEvent => ({
    ...CanonicalEventSchema.parse({
      id: `e${++seq}`,
      sessionId: `${provider}:s1`,
      ts: '2026-08-19T12:34:56.000Z',
      tsSource: 'provider',
      source: { provider, channel: 'transcript' },
      ...more,
    }),
    seq,
  });
  const edits = (file: string, more = {}) =>
    event({
      kind: 'tool.completed',
      callId: file,
      toolName: 'apply_patch',
      isError: false,
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path: `${FOLDER}/${file}`,
            change: 'update',
            linesAdded: 1,
            linesRemoved: 1,
            applied: true,
          },
        ],
      },
      ...more,
    });
  const { turns } = extractTurnsFromEvents(
    [
      event({ kind: 'turn.started', prompt: 'Let a helper write euro on the label' }),
      edits('price.ts'),
      event({ kind: 'turn.started', prompt: 'Write euro on the label', agentId: 'h1' }),
      edits('label.ts', { agentId: 'h1' }),
      event({ kind: 'turn.started', prompt: 'Now the footer' }),
      edits('footer.ts'),
    ],
    FOLDER,
    [],
  );
  return turns.map(({ turnIndex, label, touchedFiles }) => [turnIndex, label, [...touchedFiles]]);
}

it('takes the task of a helper, as 0.9.0 stored it for Codex, for no request of the person', () => {
  expect(turnsOf('codex')).toEqual([
    [1, 'Let a helper write euro on the label', ['price.ts', 'label.ts']],
    [2, 'Now the footer', ['footer.ts']],
  ]);
});

it('says so of no other program, where nothing is known of such an entry', () => {
  expect(turnsOf('claude-code')).toHaveLength(3);
});
