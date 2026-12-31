import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { privateKeys } from './privateKeys.ts';
import { createRedactor } from './redactText.ts';

const BEGIN = '-----BEGIN PRIVATE KEY-----';
const END = '-----END PRIVATE KEY-----';

/** Milliseconds for the best of three runs, so a pause of the machine does not decide. */
function best(run: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const from = performance.now();
    run();
    least = Math.min(least, performance.now() - from);
  }
  return least;
}

describe('reading back from the last line of a private key', () => {
  it.each([
    ['a run of backslashes', (n: number) => `${'\\'.repeat(n)}\n${END}`],
    ['a gap inside the line before it', (n: number) => `a${' ,'.repeat(n / 2)}x\n${END}`],
  ])('takes time in proportion to %s', (_name, text) => {
    const short = best(() => privateKeys(text(5_000)));
    const long = best(() => privateKeys(text(20_000)));
    // Four times the text. Linear is about 4, quadratic about 16.
    expect(long / Math.max(short, 0.5)).toBeLessThan(9);
  });
});

describe('a private key printed with line numbers or a file name', () => {
  const lines = (bytes: number) =>
    randomBytes(bytes)
      .toString('base64')
      .match(/.{1,64}/g) as string[];
  const shown = (key: string[], prefix: (n: number) => string) =>
    [BEGIN, ...key, END].map((line, i) => `${prefix(i + 1)}${line}`).join('\n');

  it.each([
    ['cat -n of an RSA 8192 key', 4_700, (n: number) => `${String(n).padStart(6)}\t`],
    ['grep -rn of an RSA 4096 key', 2_370, (n: number) => `deploy/certs/server.txt:${n}:`],
  ])('is hidden: %s', (_name, bytes, prefix) => {
    const key = lines(bytes);
    const out = createRedactor().redact(shown(key, prefix)).text;
    expect(key.slice(0, -1).filter((line) => out.includes(line))).toHaveLength(0);
  });

  it('is hidden when its last line was cut off', () => {
    const key = lines(1_190);
    const text = shown(key, (n) => `${String(n).padStart(6)}\t`).slice(0, 1_200);
    const out = createRedactor().redact(text).text;
    expect(key.filter((line) => out.includes(line))).toHaveLength(0);
  });
});
