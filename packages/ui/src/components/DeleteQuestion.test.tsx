import { OPERATIONS_CONTRACT_VERSION } from '@salidium/protocol';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { DeleteQuestion } from './DeleteQuestion.tsx';
import { closeLast } from './session/parts.tsx';

const SESSION = 'claude-code:s1';
const UNKNOWN = 'Salidium did not answer, so it is not known whether the session was deleted.';
const untouched = useAppStore.getState();

afterEach(() => {
  vi.unstubAllGlobals();
  useAppStore.setState(untouched, true);
});

/** The question over a page, with a daemon that answers the deletion when `answer` is called. */
async function asked() {
  let answer: (how: () => Response) => void = () => {};
  const onClose = vi.fn();
  const onDeleted = vi.fn();
  vi.stubGlobal('fetch', (path: string) =>
    path === '/api/operations/storage/delete'
      ? new Promise<() => Response>((done) => {
          answer = done;
        }).then((how) => how())
      : Promise.resolve(new Response(null, { status: 404 })),
  );
  useAppStore.setState({ api: new ApiClient('token') });
  const page = await mountWithMiniDom(
    <DeleteQuestion open sessionId={SESSION} onClose={onClose} onDeleted={onDeleted} />,
  );
  const press = (name: string) => act(async () => page.findButtonByText(name)?.dispatchClick());
  await press('Delete session');
  return {
    page,
    press,
    onClose,
    onDeleted,
    answer: (how: () => Response) => act(async () => answer(how)),
  };
}

describe('the question before a session is deleted', () => {
  it('stays until the deletion is answered, and goes on then', async () => {
    const { page, press, onClose, onDeleted, answer } = await asked();
    expect(page.html()).toContain('Deleting…');
    await act(async () => closeLast());
    await press('Keep session');
    expect(onClose).not.toHaveBeenCalled();
    await answer(() =>
      Response.json({
        contractVersion: OPERATIONS_CONTRACT_VERSION,
        scope: { kind: 'session', sessionId: SESSION },
        removedSessions: 1,
        removedEvents: 5,
        removedBytes: 100,
        oldestAt: null,
        newestAt: null,
      }),
    );
    expect(onDeleted).toHaveBeenCalledTimes(1);
    await page.unmount();
  });

  it('says that the session was not deleted when Salidium says so', async () => {
    const { page, press, onClose, answer } = await asked();
    await answer(() => new Response(null, { status: 500 }));
    expect(page.html()).toContain('The session was not deleted. Salidium reported an error (500).');
    await press('Keep session');
    expect(onClose).toHaveBeenCalledTimes(1);
    await page.unmount();
  });

  it.each([
    [
      'none came',
      () => {
        throw new TypeError('Failed to fetch');
      },
    ],
    ['it broke off', () => new Response('{"contractVersion":')],
  ])('claims nothing about the session when no answer is there: %s', async (_, how) => {
    const { page, onDeleted, answer } = await asked();
    await answer(how);
    expect(page.html()).toContain(UNKNOWN);
    expect(page.html()).not.toContain('was not deleted');
    expect(page.findButtonByText('Keep session')).toBeDefined();
    expect(onDeleted).not.toHaveBeenCalled();
    await page.unmount();
  });
});
