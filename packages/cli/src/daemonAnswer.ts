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
