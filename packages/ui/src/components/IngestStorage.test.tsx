import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DeletionWords } from './StorageComposition.tsx';

const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"');

describe('the question before a deletion', () => {
  it.each([undefined, '/work/shop'])('says what is removed and what stays: %s', (project) => {
    const preview = { sessions: 2, bytes: 5000, oldestAt: null, newestAt: null };
    const text = textOf(
      renderToStaticMarkup(<DeletionWords {...(project ? { project } : {})} preview={preview} />),
    );
    expect(text).toContain('permanently removes 2 sessions');
    expect(text).toContain('This cannot be undone.');
    expect(text).toContain("The agents' own records of these sessions stay on this machine.");
  });

  it('speaks of one session as one', () => {
    const preview = { sessions: 1, bytes: 5000, oldestAt: null, newestAt: null };
    expect(
      textOf(renderToStaticMarkup(<DeletionWords project="/work/shop" preview={preview} />)),
    ).toContain("The agent's own record of this session stays on this machine.");
  });
});
