import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

// Every value here is made up. Each input was masked by the redactor of 0.9.0.
const VALUE = 'q7Rk2mXv9Lp4Wz8T';
const RUN = 'aB3dE6gH9kM2nP5qR8sT1uV4wX7yZ0cF3hJ6';
const NPM = `npm_${RUN}`;
const AWS = `AKIA${'Q7RKZMXVYLP4WZ2T'}`;
const HEX = '3f9a1c7e5b2d8064'.repeat(4);
const JWT = `eyJhbGciOiJIUzI1NiJ9.eyJ${RUN.repeat(8)}.${RUN}`;
const ESC = '\u001b';

const redact = (text: string): string => createRedactor().redact(text).text;

function redactHunk(lines: string[]): string {
  const event = {
    kind: 'tool.completed',
    callId: 'call',
    result: { kind: 'fileChanges', changes: [{ path: 'deploy.yml', hunks: [{ lines }] }] },
  } as unknown as CanonicalEvent;
  return JSON.stringify(redactEvent(event, createRedactor()).event);
}

describe('a key without a value does not hide the key on the next line', () => {
  it.each([
    ['yaml, unquoted', `credentials:\n  client_secret: ${VALUE}`],
    ['yaml, quoted', `credentials:\n  access_token: "${VALUE}"`],
    ['prose', `Here are the credentials:\nclient_secret = ${VALUE}`],
    ['env file, new key word', `DB_PASS=\nAPI_KEY="${VALUE}"`],
    ['env file, encryption key', `ENCRYPTION_KEY=\nSTRIPE_TOKEN="${VALUE}"`],
    ['quoted key', `passphrase:\n  "api_key": "${VALUE}"`],
  ])('%s', (_, text) => {
    expect(redact(text)).not.toContain(VALUE);
  });

  it.each([
    ['env lines', ['+  DB_PASSWORD=', `+  API_KEY="${VALUE}"`]],
    ['yaml secrets', ['+secrets:', `+  access_token: "${VALUE}"`]],
    ['yaml token', [' token:', `+  client_secret: ${VALUE}`]],
    ['headers', ['+x-api-key:', `+Authorization: Bearer ${VALUE}`]],
  ])('in a hunk: %s', (_, lines) => {
    expect(redactHunk(lines)).not.toContain(VALUE);
  });
});

describe('a line of a hunk is not excused by the line before it', () => {
  it.each([
    ['comment', ['+# digest of the build', `+  api_token: "${HEX}"`]],
    ['key', [' commit: main', `+  token: ${HEX}`]],
  ])('hash word in a %s', (_, lines) => {
    expect(redactHunk(lines)).not.toContain(HEX);
  });

  it('template literal that closes on a later line', () => {
    expect(redactHunk(['+  password: `hunter2x', '+second line`'])).not.toContain('hunter2x');
  });
});

describe('a color after a token still ends it', () => {
  it.each([
    ['full stop', `Using ${NPM}${ESC}[0m.`, RUN],
    ['full stop, raw record', `Using ${NPM}\\u001b[0m.`, RUN],
    ['slash', `x ${NPM}${ESC}[39m/${ESC}[0m`, RUN],
    ['word', `key ${AWS}${ESC}[0mdone`, AWS],
    ['cursor move between columns', `${AWS}${ESC}[5Cus-east-1`, AWS],
  ])('%s', (_, text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });
});

describe('a shorter new match does not leave the rest of a longer secret', () => {
  it.each([
    ['curl -u with a web address', `curl -u https://bob:${JWT}@a.test`],
    ['npmrc', `//r.test/:_auth=password=pypi-AgEIcHlwaS5vcmc${RUN.repeat(20)}`],
    ['line after a mention of a private key', `-----BEGIN PRIVATE KEY-----\n${JWT}`],
  ])('%s', (_, text) => {
    expect(redact(text)).not.toContain(RUN);
  });
});

describe('ordinary web addresses and time', () => {
  it.each([
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text of a template is the subject.
    'http://localhost:${port}/@vite/client',
    'http://[::1]:3000/@fs/src/main.ts',
  ])('keeps %s', (text) => {
    expect(redact(text)).toBe(text);
  });

  it('reads many parameters in linear time', () => {
    const time = (size: number): number => {
      const text = '&token='.repeat(size);
      const start = performance.now();
      redact(text);
      return performance.now() - start;
    };
    time(1000);
    const small = time(4000);
    expect(time(16000) / small).toBeLessThan(9);
  });
});
