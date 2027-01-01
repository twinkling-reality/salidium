import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Loading } from './Loading.tsx';

describe('Loading', () => {
  it('is one ring that turns, with words for what is waited for', () => {
    const html = renderToStaticMarkup(<Loading label="Loading model settings" block />);

    expect(html).toContain('class="loading is-block"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Loading model settings');
    // The ring says nothing to those who hear the page, the words do.
    expect(html.match(/class="sp-works" aria-hidden="true"/g)).toHaveLength(1);
  });
});
