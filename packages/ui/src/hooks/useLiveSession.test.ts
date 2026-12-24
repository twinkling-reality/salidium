import type { SessionList, SessionSummary, StreamMessage } from '@salidium/protocol';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

let useAppStore: typeof import('../store/appStore.ts').useAppStore;
let followSessionList: typeof import('./useLiveSession.ts').followSessionList;

beforeAll(async () => {
  const none = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal('localStorage', none);
  vi.stubGlobal('sessionStorage', none);
  vi.stubGlobal('document', { documentElement: { dataset: {} } });
  useAppStore = (await import('../store/appStore.ts')).useAppStore;
  followSessionList = (await import('./useLiveSession.ts')).followSessionList;
});

beforeEach(() => useAppStore.setState(useAppStore.getInitialState(), true));

/** `day` of the last event, so a higher one stands higher in the list. */
const row = (id: string, day: number) =>
  ({ id, cwd: '/repo', title: id, lastEventAt: `2026-12-${day}T10:00:00.000Z` }) as SessionSummary;

type Status = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** A daemon that answers when the test says so. */
function daemon(first: SessionSummary[]) {
  let tell: (m: StreamMessage) => void = () => {};
  let turn: (status: Status) => void = () => {};
  const asked: Array<{ answer(list: Partial<SessionList>): void; fail(): void }> = [];
  const stop = followSessionList({
    sessions: async () => first,
    searchSessions: () =>
      new Promise<SessionList>((resolve, reject) => {
        asked.push({
          answer: (list) =>
            resolve({
              sessions: [],
              matched: list.sessions?.length ?? 0,
              total: 0,
              query: '',
              ...list,
            }),
          fail: () => reject(new Error('gone')),
        });
      }),
    stream: (_path, onMessage, onStatus) => {
      tell = onMessage;
      turn = onStatus;
      return () => {};
    },
  });
  turn('connecting');
  turn('open');
  return {
    asked,
    stop,
    says: (summary: SessionSummary) => tell({ type: 'session', summary }),
    removes: (id: string) => tell({ type: 'sessionRemoved', id }),
    comesBack: () => {
      turn('reconnecting');
      turn('open');
    },
  };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));
const listed = () => useAppStore.getState().sessionOrder;

describe('the session list after the connection was cut', () => {
  it('drops a session that was removed in the meantime, also the open one', async () => {
    const live = daemon([row('new', 20), row('removed', 15), row('oldest', 10)]);
    await settled();
    useAppStore.getState().select('removed');
    expect(live.asked).toHaveLength(0);

    live.comesBack();
    live.asked[0]?.answer({ sessions: [row('new', 20)] });
    await settled();

    expect(listed()).toEqual(['new']);
    expect(useAppStore.getState().selectedId).toBe('new');
  });

  it('drops it also when the page goes on with the new key of a restarted daemon', async () => {
    const before = daemon([row('new', 20), row('removed', 15)]);
    await settled();
    before.stop();

    const live = daemon([row('new', 20)]);
    live.asked[0]?.answer({ sessions: [row('new', 20)] });
    await settled();
    expect(listed()).toEqual(['new']);
  });

  it('keeps a session that began after the daemon had made its answer', async () => {
    const live = daemon([row('old', 10)]);
    await settled();
    live.comesBack();
    live.says(row('begun', 21));
    live.asked[0]?.answer({ sessions: [row('old', 10)] });
    await settled();
    expect(listed()).toEqual(['begun', 'old']);
  });

  it('does not bring back a session that was removed after the daemon had made its answer', async () => {
    const live = daemon([row('new', 20), row('old', 10)]);
    await settled();
    live.comesBack();
    live.removes('old');
    live.asked[0]?.answer({ sessions: [row('new', 20), row('old', 10)] });
    await settled();
    expect(listed()).toEqual(['new']);
  });

  it('keeps an older session where the answer is only the newest part of the store', async () => {
    const live = daemon([row('new', 20), row('removed', 18), row('last', 15), row('older', 10)]);
    await settled();
    live.comesBack();
    live.asked[0]?.answer({ sessions: [row('new', 20), row('last', 15)], matched: 3 });
    await settled();
    expect(listed()).toEqual(['new', 'last', 'older']);
  });

  it('keeps the list when the daemon does not answer, and asks again after the next cut', async () => {
    const live = daemon([row('new', 20), row('removed', 15)]);
    await settled();
    live.comesBack();
    live.asked[0]?.fail();
    await settled();
    expect(listed()).toEqual(['new', 'removed']);

    live.comesBack();
    live.asked[1]?.answer({ sessions: [row('new', 20)] });
    await settled();
    expect(listed()).toEqual(['new']);
  });

  it('leaves the list alone once the page has turned to another daemon', async () => {
    const live = daemon([row('new', 20), row('other', 15)]);
    await settled();
    live.comesBack();
    live.stop();
    live.asked[0]?.answer({ sessions: [row('new', 20)] });
    await settled();
    expect(listed()).toEqual(['new', 'other']);
  });
});
