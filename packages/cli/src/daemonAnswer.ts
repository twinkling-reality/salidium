import type { DaemonJson } from '@salidium/daemon';

/** So long may a daemon be silent. It can be busy with the first import, and so can the computer. */
const SILENCE_MS = 60_000;

/**
 * The whole answer of the daemon. One that is silent for too long ends it with a `TimeoutError`.
 * The time begins anew with each part that comes, so a long answer is not cut off.
 */
export async function askDaemon(
  { port, token }: Pick<DaemonJson, 'port' | 'token'>,
  path: string,
  silenceMs = SILENCE_MS,
): Promise<Response> {
  const silence = new AbortController();
  const timer = setTimeout(
    () => silence.abort(new DOMException('No answer came in time.', 'TimeoutError')),
    silenceMs,
  );
  try {
    const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: silence.signal,
    });
    timer.refresh();
    const parts: Uint8Array[] = [];
    for await (const part of answer.body ?? []) {
      timer.refresh();
      parts.push(part);
    }
    return new Response(parts.length > 0 ? Buffer.concat(parts) : null, { status: answer.status });
  } finally {
    clearTimeout(timer);
  }
}

/** The daemon answered with a number that says no. `sessionId` is the one it was asked for. */
export class RefusedError extends Error {
  readonly status: number;
  readonly sessionId: string | undefined;
  constructor(what: string, status: number, sessionId?: string) {
    super(`${what}: ${status}`);
    this.status = status;
    this.sessionId = sessionId;
  }
}

/** The daemon knows each question of its own version, so a 404 comes from one of another version. */
export const OTHER_VERSION =
  'the daemon that runs is another version of Salidium than this command; run `npx salidium restart`';

/** Why the daemon did not do what it was asked. */
export const refusal = (what: string, status: number, why?: string): string =>
  status === 404 ? OTHER_VERSION : `daemon refused ${what} (${status})${why ? `: ${why}` : ''}`;

/** With a question about a session, a 404 can also mean that the session is gone. The answer says so. */
export async function notFound(answer: Response, sessionId: string): Promise<Error> {
  const { error } = (await answer.json().catch(() => ({}))) as { error?: string };
  return new Error(error === 'unknown session' ? `no session ${sessionId}` : OTHER_VERSION);
}
