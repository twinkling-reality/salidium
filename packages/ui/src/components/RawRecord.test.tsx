import type { StoredEvent } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { RawRecord } from './RawRecord.tsx';
import { AroundPages } from './session/parts.tsx';

const SESSION = 'claude-code:s1';

/** The words of a person, as the agent wrote them into its file and as Salidium stored them. */
const entry = (seq: number, text: string) => ({
  event: {
    id: `e${seq}`,
    sessionId: SESSION,
    ts: '2026-12-24T18:01:09.000Z',
    tsSource: 'provider',
    turnId: 'turn-1',
    source: { provider: 'claude-code', channel: 'transcript', version: '2.1.233' },
    seq,
    kind: 'user.prompt',
    text,
  } as unknown as StoredEvent,
  raw: { type: 'user', message: `written: ${text}` },
  path: '/home/me/s1.jsonl',
  line: 9,
});

/** The record opened at an entry, with a daemon whose answers come when `answer` is called. */
async function opened(at: string) {
  const waiting = new Map<string, (found: unknown) => void>();
  const raw = vi.fn(
    (_: string, id: string) => new Promise<unknown>((done) => waiting.set(id, done)),
  );
  const events = async () => [1, 2, 3].map((seq) => entry(seq, '').event);
  useAppStore.setState({
    api: { raw, events } as unknown as ApiClient,
    rawOpen: { sessionId: SESSION, eventId: at },
  });
  const shown = await mountWithMiniDom(
    <AroundPages
      value={{ client: undefined as never, to: () => '#/', at: () => SESSION, tell: () => {} }}
    >
      <RawRecord />
    </AroundPages>,
  );
  return {
    ...shown,
    answer: (seq: number, text: string, instead?: { raw: null; reason: string }) =>
      act(async () => waiting.get(`e${seq}`)?.({ ...entry(seq, text), ...instead })),
    press: (name: string) =>
      act(async () =>
        (shown.findButtonByText(name) ?? shown.findByAttr('aria-label', name))?.dispatchClick(),
      ),
  };
}

afterEach(() => {
  useAppStore.setState({ api: undefined, rawOpen: undefined });
  vi.unstubAllGlobals();
});

describe('the raw record', () => {
  it('shows what Salidium stored, and what the agent wrote with its file and line', async () => {
    const record = await opened('e2');
    expect(record.html()).toContain('Loading the entry');
    await record.answer(2, 'Make it round');
    expect(record.html()).toContain('Make it round');
    expect(record.html()).not.toContain('written: Make it round');
    await record.press('Written By Agent');
    expect(record.html()).toContain('written: Make it round');
    expect(record.html()).toContain('s1.jsonl:10');
    await record.unmount();
  });

  it('leads to the entry before and after by the arrows, also once a side was chosen', async () => {
    vi.stubGlobal('HTMLTextAreaElement', class {});
    const record = await opened('e2');
    await record.answer(2, 'Make it round');
    const written = 'Written By Agent';
    await record.press(written);
    const arrow = (key: string) =>
      act(async () => void record.findButtonByText(written)?.dispatchKey(key));
    await arrow('ArrowLeft');
    expect(useAppStore.getState().rawOpen?.eventId).toBe('e1');
    await record.answer(1, 'And test it');
    // The side stays, so one record after the other can be read there.
    expect(record.html()).toContain('written: And test it');
    await arrow('ArrowRight');
    expect(useAppStore.getState().rawOpen?.eventId).toBe('e2');
    await record.unmount();
  });

  it.each([
    ['no provider record (hook or derived event)', 'No file of the agent holds this entry.'],
    ['suppressed: sensitive file contents or credential dump', 'it may hold passwords or keys.'],
    ['provider record exceeds 8388608 bytes; raw suppressed', 'too long to be shown.'],
    ['provider record changed since ingestion', 'The agent’s file has changed since'],
    ['a reason that this page does not know', 'a reason that this page does not know.'],
  ])('says in plain words why the line of the agent is missing: %s', async (reason, words) => {
    const record = await opened('e2');
    await record.answer(2, 'Make it round', { raw: null, reason });
    await record.press('Written By Agent');
    expect(record.html()).toContain(words);
    await record.unmount();
  });

  it('goes to the entry before and after, and an answer that comes late does not take its place', async () => {
    const record = await opened('e2');
    await record.answer(2, 'the second');
    await record.press('Next Entry');
    expect(useAppStore.getState().rawOpen?.eventId).toBe('e3');
    await record.press('Previous Entry');
    // Its neighbours are not known yet, so it stays at the third.
    expect(useAppStore.getState().rawOpen?.eventId).toBe('e3');
    await act(async () => useAppStore.getState().openRaw(SESSION, 'e1'));
    await record.answer(3, 'the third');
    expect(record.html()).not.toContain('the third');
    await record.answer(1, 'the first');
    expect(record.html()).toContain('the first');
    await record.unmount();
  });
});
