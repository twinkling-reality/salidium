import { createHash } from 'node:crypto';
import { textId } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import {
  excerpt,
  inputMark,
  normalizeProviderTimestamp,
  parseMarkdownPlan,
  pathArgumentMetadata,
} from './recordHelpers.ts';

describe('normalizeProviderTimestamp', () => {
  it('normalizes explicit RFC 3339 offsets and precision to UTC milliseconds', () => {
    expect(normalizeProviderTimestamp('2026-08-19T08:34:56.7-04:00')).toBe(
      '2026-08-19T12:34:56.700Z',
    );
    expect(normalizeProviderTimestamp('2026-08-19T12:34:56.789123Z')).toBe(
      '2026-08-19T12:34:56.789Z',
    );
  });

  it('does not guess a timezone or accept JavaScript-only date syntax', () => {
    for (const value of [
      undefined,
      '',
      '2026-08-19T12:34:56.789',
      '08/19/2026 12:34:56',
      '2026-02-30T12:34:56Z',
      'invalid',
    ]) {
      expect(normalizeProviderTimestamp(value), String(value)).toBeUndefined();
    }
  });
});

describe('excerpt', () => {
  const words = (text: string) => text.split(/\s+/);
  const filled = (letters: number) => 'lorem ipsum dolor '.repeat(700).slice(0, letters);

  it('cuts no word in two, because nobody knows half a secret for one', () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    for (let shift = 0; shift < 60; shift++) {
      const side = filled(5950 + shift);
      const text = `${side} ${secret} ${filled(4000)} ${secret} ${side}`;
      const { text: kept } = excerpt(text);
      const whole = new Set(words(text));
      const [head = '', omitted, tail = ''] = kept.split(
        /\n… \[(\d+) chars omitted by Salidium\] …\n/,
      );
      expect(words(`${head} ${tail}`).filter((word) => !whole.has(word))).toEqual([]);
      expect(head.length + Number(omitted) + tail.length).toBe(text.length);
    }
  });

  it('cuts between two lines when one ends near, so a value keeps its name', () => {
    const text = `${filled(5990)}\npassword: one two\n${filled(3000)}\npassword: three four\n${filled(5990)}`;
    expect(excerpt(text).text).toBe(
      `${filled(5990)}\n… [${text.length - 2 * 5990} chars omitted by Salidium] …\n${filled(5990)}`,
    );
  });

  it.each([
    [600, 200],
    [800, 400],
    [1500, 500],
    [4000, 1000],
  ])('keeps nearly all of a small end as well, where a result stands (%i, %i)', (head, tail) => {
    const lines = `${filled(5000)}\n Tests  1 failed | 4 passed (5) in ${'a long folder, '.repeat(8)}\n`;
    const { text } = excerpt(lines, head, tail);
    expect(text).toContain('Tests  1 failed | 4 passed (5)');
    const [kept = '', end = ''] = text.split(/\n… \[\d+ chars omitted by Salidium\] …\n/);
    expect(kept.length).toBeGreaterThanOrEqual(head * 0.75);
    expect(end.length).toBeGreaterThanOrEqual(tail * 0.75);
  });

  it('leaves no part of a value in JSON without blanks', () => {
    const value = 'q7'.repeat(20);
    for (let before = 250; before < 300; before++) {
      const json = JSON.stringify({ a: 'x'.repeat(before), value, b: ['y'.repeat(200)] });
      const { text } = excerpt(json, 300, 0);
      expect(text.includes('q7')).toBe(text.includes(value));
    }
  });

  it.each([
    [600, 200],
    [4000, 1000],
    [6000, 6000],
  ])('leaves no part of a long token or of a key on one line (%i, %i)', (head, tail) => {
    const token = 'eyJhbGciOi.Zm9vYmFy_-'.repeat(75);
    for (let shift = -token.length - 20; shift < 20; shift += 37) {
      for (const at of [head + shift, 20_000 - tail + shift]) {
        const text = `${filled(at)} ${token} ${filled(20_000 - at)}`;
        const { text: kept } = excerpt(text, head, tail);
        expect(kept.includes('eyJhbG')).toBe(kept.includes(token));
      }
    }
  });

  it.each([
    [600, 200],
    [6000, 6000],
  ])('keeps the ends of a text in a language that writes without blanks (%i, %i)', (head, tail) => {
    const text = '请把按钮改成蓝色然后运行所有测试并告诉我结果。'.repeat(900);
    const { text: kept } = excerpt(text, head, tail);
    const [begin = '', end = ''] = kept.split(/\n… \[\d+ chars omitted by Salidium\] …\n/);
    expect(begin).toBe(text.slice(0, head));
    expect(end).toBe(text.slice(-tail));
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const hidden = excerpt(`${text.slice(0, head - 9)}${secret}${text}`, head, tail).text;
    expect(hidden).toContain(text.slice(0, head - 9));
    expect(hidden).not.toContain('ghp_');
  });

  it('keeps no value of one long line whose name was left out', () => {
    for (let after = 940; after < 1010; after++) {
      const json = `{"rows":[${'[1, 2], '.repeat(1000)}"db_password": "hunter2horse", "note": "${'x '.repeat(after / 2)}"]}`;
      const { text } = excerpt(json, 4000, 1000);
      expect(text.includes('hunter2')).toBe(text.includes('db_password'));
    }
  });

  it('cuts at the limit where there is no blank', () => {
    const { text } = excerpt('x'.repeat(20_000));
    expect(text).toBe(
      `${'x'.repeat(6000)}\n… [8000 chars omitted by Salidium] …\n${'x'.repeat(6000)}`,
    );
  });

  it('does not split UTF-16 surrogate pairs on head or tail cuts', () => {
    const text = `a${'😀'.repeat(10_000)}`;
    const { text: kept } = excerpt(text, 6000, 6000);
    const [head = '', omitted, tail = ''] = kept.split(
      /\n… \[(\d+) chars omitted by Salidium\] …\n/,
    );
    expect(/[\uD800-\uDBFF]$/.test(head)).toBe(false);
    expect(/^[\uDC00-\uDFFF]/.test(tail)).toBe(false);
    expect(head.length + Number(omitted) + tail.length).toBe(text.length);
  });
});

describe('inputMark', () => {
  it('is equal for the same input only, and does not say what it may have been', () => {
    const mark = inputMark({ command: 'login 1234' });
    expect(inputMark({ command: 'login 1234' })).toBe(mark);
    expect(inputMark({ command: 'login 1235' })).not.toBe(mark);
    const digest = createHash('sha256').update('{"command":"login 1234"}').digest('hex');
    expect(digest).not.toContain(mark);
  });
});

describe('pathArgumentMetadata', () => {
  it('marks a path it had to shorten as truncated, since the cut can hide what it names', () => {
    const long = `/home/me/${'x/../'.repeat(97)}.aws/${'y/../'.repeat(98)}cli/cache/abc.json`;
    expect(long.length).toBeGreaterThan(1000);
    const metadata = pathArgumentMetadata({ path: long });
    expect(metadata.truncated).toBe(true);
    expect(metadata.paths[0]?.length).toBeLessThanOrEqual(1000);
    expect(pathArgumentMetadata({ path: '/repo/src/a.ts' })).toEqual({
      paths: ['/repo/src/a.ts'],
      truncated: false,
      undecodable: false,
    });
  });

  it('takes paths under any key that names one, and never what the file holds', () => {
    const paths = (value: unknown) => pathArgumentMetadata(value).paths;
    expect(paths({ relative_path: 'a' })).toEqual(['a']);
    expect(paths({ targetFile: 'a', fileName: 'b', PATH: 'c' })).toEqual(['a', 'b', 'c']);
    expect(paths({ files: [{ path: '.env', content: 'A=1' }, { name: 'b' }] })).toEqual([
      '.env',
      'b',
    ]);
    expect(paths({ profile: 'a', query: 'b' })).toEqual([]);
  });

  it('records a malformed escape under a URI key, and not under a path key', () => {
    expect(pathArgumentMetadata({ uri: '/repo/%ZZ/a.md' }).undecodable).toBe(true);
    expect(
      pathArgumentMetadata({ request: { hrefs: ['file:///repo/%E0%A4%A'] } }).undecodable,
    ).toBe(true);
    expect(pathArgumentMetadata({ path: '/repo/100%.md' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ uri: 'file:///repo/100%25.md' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ url: 'https://x/?q=100%' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ url: 'file:///repo/100%' }).undecodable).toBe(true);
    expect(pathArgumentMetadata({ file_uri: 'file:///repo/%ZZ' })).toEqual({
      paths: ['file:///repo/%ZZ'],
      truncated: false,
      undecodable: true,
    });
    expect(
      pathArgumentMetadata({
        resource_uri: 'file:///repo/.env',
        file_url: 'file:///repo/.npmrc',
        documentUri: 'file:///repo/id_rsa',
        DOCUMENTURI: 'file:///repo/.ssh/config',
        duration: '500ms',
        curvature: '0.5',
        security: 'high',
        maturity: 'stable',
        hourly: 'true',
        curl: 'https://example.com',
      }),
    ).toEqual({
      paths: [
        'file:///repo/.env',
        'file:///repo/.npmrc',
        'file:///repo/id_rsa',
        'file:///repo/.ssh/config',
      ],
      truncated: false,
      undecodable: false,
    });
  });
});

describe('parseMarkdownPlan', () => {
  it('parses markdown checklists and combines header with intro summary', () => {
    const plan = parseMarkdownPlan(
      [
        '# Session Refresh Mutex',
        '',
        'Serialize concurrent token refreshes inside SessionManager.',
        '',
        '- [x] Audit current refresh callers',
        '- [~] Add async lock around token rotation',
        '- [ ] Add concurrent refresh regression test',
        '```md',
        '- [ ] Ignored checklist inside fenced code block',
        '```',
      ].join('\n'),
    );
    expect(plan).toEqual({
      explanation:
        'Session Refresh Mutex: Serialize concurrent token refreshes inside SessionManager.',
      items: [
        {
          id: textId('plan', 'audit current refresh callers'),
          text: 'Audit current refresh callers',
          status: 'completed',
        },
        {
          id: textId('plan', 'add async lock around token rotation'),
          text: 'Add async lock around token rotation',
          status: 'in_progress',
        },
        {
          id: textId('plan', 'add concurrent refresh regression test'),
          text: 'Add concurrent refresh regression test',
          status: 'pending',
        },
      ],
    });
  });

  it('parses numbered steps and unwraps <proposed_plan> tags when no checklist is present', () => {
    const plan = parseMarkdownPlan(
      [
        '<proposed_plan>',
        '## Adapter Symmetry Plan',
        '1. Add `locateAll` to `StoreSource`',
        '2. Wire `SALIDIUM_EXTRA_CLAUDE_DIRS`',
        '</proposed_plan>',
      ].join('\n'),
    );
    expect(plan).toEqual({
      explanation: 'Adapter Symmetry Plan',
      items: [
        {
          id: textId('plan', 'add `locateall` to `storesource`'),
          text: 'Add `locateAll` to `StoreSource`',
          status: 'pending',
        },
        {
          id: textId('plan', 'wire `salidium_extra_claude_dirs`'),
          text: 'Wire `SALIDIUM_EXTRA_CLAUDE_DIRS`',
          status: 'pending',
        },
      ],
    });
  });

  it('falls back to a single pending item for prose-only plans and rejects empty text', () => {
    const prose = parseMarkdownPlan(
      '# Quick Fix\n\nCap exponential backoff at 5 attempts with jitter enabled.',
    );
    expect(prose).toEqual({
      explanation: 'Quick Fix',
      items: [
        {
          id: textId('plan', 'cap exponential backoff at 5 attempts with jitter enabled.'),
          text: 'Cap exponential backoff at 5 attempts with jitter enabled.',
          status: 'pending',
        },
      ],
    });
    expect(parseMarkdownPlan('   \n```ts\nconst x = 1;\n```\n')).toBeUndefined();
  });
});

describe('the id of a step of a plan', () => {
  const step = (password: string) => `Put DB_PASSWORD=${password} into the deploy script`;
  const GUESSES = ['otter-41-lagoon', 'heron-77-meadow'];

  it('is the same for every end that is cut off', () => {
    const [plan, other] = GUESSES.map((end) =>
      parseMarkdownPlan(`1. ${'Say how it goes on. '.repeat(30)}${end}\n2. Deploy`),
    );
    expect(JSON.stringify(plan)).not.toContain('lagoon');
    expect(plan).toEqual(other);
  });

  it('counts the steps of a plan that differ only in what is hidden', () => {
    const plan = parseMarkdownPlan(GUESSES.map((password) => `- [ ] ${step(password)}`).join('\n'));
    const id = textId('plan', step('any-other-9-value'));
    expect(plan?.items.map((item) => item.id)).toEqual([`${id}#1`, id]);
  });
});
