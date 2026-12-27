import { TriadStatusSchema } from '@salidium/protocol';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SILENT } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import {
  AgentRow,
  IngestStorageContent,
  LedgerSection,
  perDayLabel,
  ToolsSection,
} from './IngestStorage.tsx';
import { DeletionWords, writeLogNote } from './StorageComposition.tsx';
import { closeLast, useEscape } from './session/parts.tsx';

const untouched = useAppStore.getState();

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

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
    expect(text).toContain('The agents’ own records of these sessions stay on this machine.');
  });

  it('speaks of one session as one', () => {
    const preview = { sessions: 1, bytes: 5000, oldestAt: null, newestAt: null };
    expect(
      textOf(renderToStaticMarkup(<DeletionWords project="/work/shop" preview={preview} />)),
    ).toContain('The agent’s own record of this session stays on this machine.');
  });
});

describe('the gaps in what was recorded', () => {
  const gap = (reason: string, event?: string) => {
    const episode = { reason, event, firstDroppedAt: '2026-12-01T10:00:00.000Z' };
    const health = { gaps: { activeEpisodes: [], recoveredEpisodes: [episode] } };
    return textOf(
      renderToStaticMarkup(
        <LedgerSection health={health as never} now={Date.parse('2026-12-20T10:00:00.000Z')} />,
      ),
    );
  };

  it('are not called recovered when what was missed is too old to read back', () => {
    const text = gap('collection-stopped-past-history');
    expect(text).toContain('Salidium was not recording');
    expect(text).toContain('too long ago to be read back');
    expect(text).not.toContain('recovered');
  });

  it.each([
    [
      'collection-paused',
      'You paused collection',
      'What your agents did during the pause was left out, as you asked',
    ],
    [
      'session-forgotten',
      'Deleted sessions were used again',
      'A deleted session is not recorded again, so the new work in it is left out',
    ],
    [
      'collection-pause-marker-invalid',
      'A pause could not be read',
      'What your agents did until it was lifted is not recorded',
    ],
  ])('say what was left out on purpose: %s', (reason, title, left) => {
    const text = gap(reason);
    expect(text).toContain(title);
    expect(text).toContain(left);
    expect(text).not.toMatch(/recovered|missing|captured/i);
  });

  it.each(['pressure', 'lifecycle-reserve-full', 'ordinary-capacity-full'])(
    'are over, and still named, when Salidium lost some events under load: %s',
    (reason) => {
      const text = gap(reason, 'PostToolUse');
      expect(text).toContain('Some activity was not recorded');
      expect(text).toContain('Salidium could not keep up (PostToolUse).');
    },
  );

  it.each([
    'hook-payload-oversized',
    'hook-payload-malformed',
    'hook-envelope-unattributed',
    'not-running',
    'pressure-marker-invalid',
    'one that a later version writes',
  ])('blame no load where another reason is written: %s', (reason) => {
    const text = gap(reason, 'PostToolUse');
    expect(text).toContain('Some activity may be missing (PostToolUse)');
    expect(text).not.toContain('keep up');
    expect(gap(reason)).not.toContain('(');
  });
});

describe('the tools on this machine', () => {
  const shown = (seorak: object) => {
    const none = { discovered: false, mcpConfigured: false };
    const triad = TriadStatusSchema.parse({ seorak, palate: none, noru: none });
    return textOf(renderToStaticMarkup(<ToolsSection triad={triad} />));
  };

  it('stand in Settings with what they recorded', () => {
    expect(shown({ discovered: true, reachable: true, totalCostUsd: 12.5 })).toBe(
      'Tools on this machineSeorak$12.50 spent',
    );
  });

  it('are not named for being installed alone', () => {
    expect(shown({ discovered: true, reachable: true })).toBe('');
  });
});

describe('storage growth', () => {
  const growth = (sampleWindowSeconds: number) => ({
    value: 1024,
    unit: 'bytes/minute' as const,
    sampleWindowSeconds,
    samples: 4,
    basis: 'derived' as const,
  });

  it('gives no daily figure from the first minutes', () => {
    expect(perDayLabel(growth(15))).toBe('');
    expect(perDayLabel(growth(3590))).toBe('about 1.5 MB per day');
  });
});

describe('two sizes for one store', () => {
  const mb = 1024 * 1024;

  it('names the write log when the disk holds more than was measured', () => {
    expect(writeLogNote({ totalBytes: 9 * mb, walBytes: 8 * mb }, mb)).toContain('write log');
  });

  it('says nothing when there is no difference to explain', () => {
    expect(writeLogNote({ totalBytes: mb, walBytes: 0 }, mb)).toBeUndefined();
    expect(writeLogNote({ totalBytes: mb, walBytes: mb / 2 }, 2 * mb)).toBeUndefined();
    expect(writeLogNote({ totalBytes: null, walBytes: null }, mb)).toBeUndefined();
    expect(writeLogNote(undefined, mb)).toBeUndefined();
  });
});

describe('an agent in Settings', () => {
  it('is disconnected by a second press, not by a double click', async () => {
    const disconnectHooks = vi.fn();
    useAppStore.setState({ disconnectHooks });
    const agent = { id: 'claude-code', displayName: 'Claude Code', hookStatus: 'configured' };
    const page = await mountWithMiniDom(<AgentRow agent={agent as never} />);
    const click = (name: string, detail: number) =>
      act(async () => page.findButtonByText(`${name} Claude Code`)?.dispatchClick(detail));
    await click('Disconnect', 1);
    await click('Confirm disconnect?', 2);
    expect(disconnectHooks).not.toHaveBeenCalled();
    await click('Confirm disconnect?', 1);
    expect(disconnectHooks).toHaveBeenCalledExactlyOnceWith('claude-code');
    await page.unmount();
  });

  it('cancels Confirm disconnect on Escape before closing Settings', async () => {
    const closePanel = vi.fn();
    const agent = { id: 'claude-code', displayName: 'Claude Code', hookStatus: 'configured' };
    function WithPanel() {
      useEscape(true, closePanel);
      return <AgentRow agent={agent as never} />;
    }
    const page = await mountWithMiniDom(<WithPanel />);
    await act(async () => page.findButtonByText('Disconnect Claude Code')?.dispatchClick(1));
    expect(page.findButtonByText('Confirm disconnect? Claude Code') !== undefined).toBe(true);
    await act(async () => closeLast());
    expect(page.findButtonByText('Confirm disconnect? Claude Code') === undefined).toBe(true);
    expect(page.findButtonByText('Disconnect Claude Code') !== undefined).toBe(true);
    expect(closePanel).not.toHaveBeenCalled();
    await page.unmount();
  });
});

describe('an action that got no answer', () => {
  it.each([
    [SILENT, 'Salidium did not answer, so it is not known whether this was done.'],
    ['Salidium reported an error (500)', 'Action could not be completed.'],
  ])('is said to have failed only when that is known: %s', async (operationsActionError, said) => {
    useAppStore.setState({ operationsActionError });
    const page = await mountWithMiniDom(<IngestStorageContent />);
    expect(page.html()).toContain(said);
    expect(page.html().includes('could not be completed')).toBe(operationsActionError !== SILENT);
    await page.unmount();
  });
});
