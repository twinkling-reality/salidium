import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentText } from './AgentText.tsx';

const shown = (text: string) => renderToStaticMarkup(<AgentText text={text} />);
const words = (text: string) => shown(text).replace(/<[^>]+>/g, '');

describe('the words of an agent on the page', () => {
  it('name the target behind every link, and open none', () => {
    expect(
      words('See [index.ts](packages/api/index.ts) and [index.ts](packages/ui/index.ts).'),
    ).toBe('See index.ts (packages/api/index.ts) and index.ts (packages/ui/index.ts).');
    expect(words('[`pay.ts`](src/pay.ts:3), [the docs](https://example.com/a)')).toBe(
      'pay.ts (src/pay.ts:3), the docs (https://example.com/a)',
    );
    expect(words('[src/pay.ts](src/pay.ts)')).toBe('src/pay.ts');
    expect(words('参见[文档](docs/a.md)')).toBe('参见文档 (docs/a.md)');
    expect(shown('[click](javascript:alert(1)) [a](https://example.com)')).not.toMatch(/<a|href/);
  });

  it('keep code in a sentence that only looks like a link', () => {
    for (const text of ['It calls handlers[name](event) now.', 'f(x)[0](y)', 'rows[1][2](z)'])
      expect(words(text)).toBe(text);
  });
});
