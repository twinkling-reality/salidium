import { describe, expect, it } from 'vitest';
import { printedUrl } from './shared.ts';

const daemon = { pid: 1, port: 47822, token: 'a'.repeat(64) } as Parameters<typeof printedUrl>[0];

describe('the address a command prints', () => {
  it('holds the access token on a terminal only', () => {
    expect(printedUrl(daemon, true)).toBe(`http://127.0.0.1:47822/#token=${daemon.token}`);
    expect(printedUrl(daemon, false)).toBe(
      'http://127.0.0.1:47822/ (sign in with `npx salidium open`)',
    );
  });
});
