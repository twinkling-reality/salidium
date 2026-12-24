import type { SessionSummary } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { merged } from './sessionStoreHelpers.ts';

const row = (id: string, more: Partial<SessionSummary>) =>
  ({ id, cwd: '/repo', title: id, ...more }) as SessionSummary;
const OWN = '[salidium-explainer] Explain this session';

describe('the sessions in the list', () => {
  it('leaves out what Salidium itself ran, also a row that arrived before that was known', () => {
    const helper = { title: OWN, cwd: '/home/me/.salidium/explainer' };
    const listed = merged({ early: row('early', { title: undefined }) }, [
      row('early', helper),
      row('told', { internal: true }),
      row('person', {}),
    ]);
    expect(Object.keys(listed)).toEqual(['person']);
  });

  it('keeps the session of a person whose request only quotes such a title', () => {
    const quoted = row('quoted', { title: `Why is "${OWN}" in my list?` });
    const denied = row('denied', { title: OWN, internal: false });
    expect(Object.keys(merged({}, [quoted, denied]))).toEqual(['quoted', 'denied']);
  });
});
