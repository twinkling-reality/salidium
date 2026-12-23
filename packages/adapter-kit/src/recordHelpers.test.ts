import { describe, expect, it } from 'vitest';
import {
  normalizeProviderTimestamp,
  parseMarkdownPlan,
  pathArgumentMetadata,
  textId,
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

  it('records a malformed escape under a URI key, and not under a path key', () => {
    expect(pathArgumentMetadata({ uri: '/repo/%ZZ/a.md' }).undecodable).toBe(true);
    expect(
      pathArgumentMetadata({ request: { hrefs: ['file:///repo/%E0%A4%A'] } }).undecodable,
    ).toBe(true);
    expect(pathArgumentMetadata({ path: '/repo/100%.md' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ uri: 'file:///repo/100%25.md' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ url: 'https://x/?q=100%' }).undecodable).toBe(false);
    expect(pathArgumentMetadata({ url: 'file:///repo/100%' }).undecodable).toBe(true);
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
