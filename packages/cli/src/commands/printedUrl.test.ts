import { describe, expect, it } from 'vitest';
import { openedAddress, printedUrl } from './shared.ts';

const daemon = { pid: 1, port: 47822, token: 'a'.repeat(64) } as Parameters<typeof printedUrl>[0];

describe('the address a command prints', () => {
  it('holds the access token on a terminal only', () => {
    expect(printedUrl(daemon, true)).toBe(`http://127.0.0.1:47822/#token=${daemon.token}`);
    expect(printedUrl(daemon, false)).toBe(
      'http://127.0.0.1:47822/ (sign in with `npx salidium open`)',
    );
  });

  it('is also what `open` prints, for a person whose machine opens no browser', () => {
    const address = `http://127.0.0.1:47822/#/storage&token=${daemon.token}\n`;
    expect(openedAddress(daemon, 'storage', false, true)).toBe(
      `If no browser opens, go to ${address}`,
    );
    expect(openedAddress(daemon, 'storage', true, true)).toBe(address);
    const piped = openedAddress(daemon, undefined, false, false);
    expect(piped).toContain('http://127.0.0.1:47822/');
    expect(piped).not.toContain(daemon.token);
  });
});
