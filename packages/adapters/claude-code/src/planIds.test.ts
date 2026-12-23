import { describe, expect, it } from 'vitest';
import { mapPlanUpdate } from './toolMapping.ts';

const SECRET = 'mango-tango-42';

describe('ids of plan items the provider gives no id', () => {
  it.each([
    ['TodoWrite', { todos: [{ content: `Rotate ${SECRET}`, status: 'pending' }] }],
    ['ExitPlanMode', { plan: `# Plan\n\n1. Rotate ${SECRET}\n2. Deploy` }],
    ['TaskCreate', { subject: `Rotate ${SECRET}` }],
    ['TaskList', {}, { tasks: [{ subject: `Rotate ${SECRET}`, status: 'pending' }] }],
  ])('hold none of the text in %s', (tool, input, result = undefined as object | undefined) => {
    const items = mapPlanUpdate(tool, input, result)?.items ?? [];
    expect(items[0]?.text).toContain(SECRET);
    expect(items[0]?.id).not.toContain('mango');
    expect(items[0]?.id).toMatch(/^(?:todo|plan|task):[0-9a-f]{16}$/);
  });

  it('stay the same when the list is reordered or spaced differently, and tell repeats apart', () => {
    const ids = (...texts: string[]) =>
      mapPlanUpdate(
        'TodoWrite',
        { todos: texts.map((content) => ({ content, status: 'pending' })) },
        undefined,
      )?.items.map((item) => item.id) ?? [];
    const [a, b] = ids('Add tests', 'Fix it');
    expect(ids('Fix  it', 'add tests')).toEqual([b, a]);
    expect(new Set(ids('Fix it', 'Fix it')).size).toBe(2);
  });
});
