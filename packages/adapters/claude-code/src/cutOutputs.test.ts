import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/** Whether each event with an output says that a part of it is missing. */
const cutIn = ({ events }: ReturnType<typeof imported>) =>
  events.flatMap((event) => {
    if (event.kind === 'tool.failed') return [event.truncated === true];
    const result = event.kind === 'tool.completed' ? event.result : undefined;
    return result?.kind === 'command' ? [result.truncated] : [];
  });

describe('an output that Claude Code itself cut', () => {
  it.each(WAYS)('is told as a part when it was very long (%s)', (way) => {
    // Beside the first 30,000 characters stands the size of all of it.
    const { state, ...told } = replay('2.1.346-a-very-long-output', way);
    expect(cutIn({ state, ...told }).every(Boolean)).toBe(true);
    expect(state.activities.toolu_1?.result).toMatchObject({ truncated: true });
  });

  it.each([
    [
      'a preview',
      '<persisted-output>\nOutput too large (36.6KB).\n\nPreview (first 2KB):\nline 0\n',
      true,
    ],
    ['its beginning', `line 0\n\n... [12 lines truncated] ...`, true],
    ['the words alone', 'The log was [truncated].', false],
  ])('is told as a part when only %s came back', (_, content, isPart) => {
    const b = syntheticLines();
    const call = (id: string) => b.called(id, 'Bash', { command: 'npm test' });
    const lines = [b.asked('Test it'), call('c1'), b.result('c1', content, undefined)];
    const failed = `Exit code 1\n${content}`;
    lines.push(call('c2'), b.result('c2', failed, `Error: ${failed}`));
    expect(cutIn(imported(lines))).toEqual([isPart, isPart]);
  });

  it('is told as a part when the person ran the command', () => {
    const b = syntheticLines();
    const output = 'line 0\n\n... [1058 characters truncated] ...\n\nline 99';
    const lines = [b.asked('Test it'), b.said('Done.'), ...b.typed('npm test', output)];
    expect(cutIn(imported([...lines, b.said('I see.')]))).toEqual([true]);
  });

  it('is told as a part when the middle of a failed call is missing', () => {
    const b = syntheticLines();
    const failed = `Exit code 1\n1 failed\n\n... [1058 characters truncated] ...\n\nnpm error`;
    const lines = [
      b.asked('Test it'),
      b.called('c1', 'Bash', { command: 'npm test' }),
      b.result('c1', failed, `Error: ${failed}`),
      b.called('c2', 'Bash', { command: 'npm test' }),
      b.result(
        'c2',
        `Exit code 1\n${'x'.repeat(9_000)}`,
        `Error: Exit code 1\n${'x'.repeat(9_000)}`,
      ),
    ];
    // The second one was cut by Salidium.
    expect(cutIn(imported(lines))).toEqual([true, true]);
  });
});
