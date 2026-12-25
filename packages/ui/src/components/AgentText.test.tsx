import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AgentText, LastExchange } from './AgentText.tsx';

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

  it('name the file that stands beside the marks of a block of code', () => {
    const block = (open: string) => shown(`${open}\nconst a = 1;\n\`\`\``);
    expect(block('```ts src/pay/refund.ts')).toContain(
      '<p><code>ts src/pay/refund.ts</code></p><pre>const a = 1;</pre>',
    );
    expect(block('```12:14:apps/api/cart.ts')).toContain('12:14:apps/api/cart.ts');
    for (const plain of ['```', '```ts', '```c++', '```objective-c'])
      expect(block(plain)).toBe('<div class="agent-text"><pre>const a = 1;</pre></div>');
  });

  it('show what would turn the direction of the letters behind it, also in code and a request', () => {
    const turn = String.fromCharCode(0x202e);
    const name = `user${turn}gnp.exe`;
    const seen = 'user[U+202E]gnp.exe';
    const html = [
      shown(`${name} and \`${name}\`, [a](${name})\n\n| ${name} |\n\n\`\`\`\n${name}\n\`\`\``),
      renderToStaticMarkup(
        <LastExchange
          view={
            {
              turns: [],
              strip: { status: 'working' },
              report: { ask: { text: name }, whatNow: { text: name, author: 'agent' } },
            } as never
          }
        />,
      ),
    ].join('');
    expect(html).not.toContain(turn);
    expect(html.split(seen)).toHaveLength(8);
    // Hebrew and Arabic need no such mark, and the ones they are written with stay.
    const arabic = `${String.fromCharCode(0x0627, 0x0644, 0x200f)}!`;
    expect(words(arabic)).toBe(arabic);
  });

  it('keep code in a sentence that only looks like a link', () => {
    for (const text of ['It calls handlers[name](event) now.', 'f(x)[0](y)', 'rows[1][2](z)'])
      expect(words(text)).toBe(text);
  });
});
