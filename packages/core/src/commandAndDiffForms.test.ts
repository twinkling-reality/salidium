import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redaction/redactEvent.ts';
import { createRedactor } from './redaction/redactText.ts';
import { detectGitWork } from './verification/classifyCommand.ts';

const secret = 'tr0ub4dor-Kx81';

/** The lines of one hunk as they would be stored. */
function stored(lines: string[]): string {
  const event = {
    id: 'claude-code:test#result:edit-1',
    sessionId: 'claude-code:test',
    provider: 'claude-code',
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'edit-1',
    toolName: 'Edit',
    isError: false,
    result: {
      kind: 'fileChanges',
      changes: [
        {
          path: '/repo/app/deploy.txt',
          change: 'update',
          linesAdded: 1,
          linesRemoved: 1,
          hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines }],
        },
      ],
    },
  } as unknown as CanonicalEvent;
  return JSON.stringify(redactEvent(event, createRedactor()).event);
}
/** Invented key text: the shape of a PEM body, one line per number. */
const body = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) =>
    Buffer.from(
      `synthetic-key-line-${String(from + i).padStart(4, '0')}-${'q'.repeat(23)}`,
    ).toString('base64'),
  );

describe('a git command with many options', () => {
  // 26 flags take about 20 ms, and each flag after that multiplies the time by about 1.6.
  it.each(['-c', '-C'])('reads a git command with %s repeated in linear time', (flag) => {
    const time = (count: number) => {
      const from = process.cpuUsage();
      detectGitWork(`git ${`${flag} `.repeat(count)}x`);
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    };
    time(20);
    expect(Math.min(time(30), time(30), time(30))).toBeLessThan(20);
  });

  it.each([
    ['one very long option', 'git commit -qm x; git status -', 's', '!'],
    ['a text of which only the first line is known', 'git commit -m "', '\\"', ''],
  ])('reads %s in linear time', (_, before, unit, behind) => {
    const time = (count: number) => {
      const from = process.threadCpuUsage();
      detectGitWork(before + unit.repeat(count) + behind);
      return process.threadCpuUsage(from).user / 1000;
    };
    // Four times the length takes about 4 times as long in proportion, and 16 times for the square.
    expect(time(32_000) / Math.max(time(8_000), 2)).toBeLessThan(10);
  });
});

describe('secrets in the forms of a change and of a terminal', () => {
  it('hides a setting that one side of a merge added', () => {
    const merge = `@@@ -1,1 -1,1 +1,2 @@@\n  HOST=a\n +DB_PASSWORD=${secret}\n`;
    expect(createRedactor().redact(merge).text).not.toContain(secret);
    expect(createRedactor().redact(JSON.stringify({ output: merge })).text).not.toContain(secret);
  });

  it('hides a known token and a setting that follow a terminal colour', () => {
    const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
    const text = `\x1b[32m+\x1b[m\x1b[32m${token}\x1b[m\n\x1b[32m+DB_PASSWORD=${secret}\x1b[m\n`;
    const out = createRedactor().redact(text).text;
    expect(out).not.toContain(token);
    expect(out).not.toContain(secret);
  });

  it('hides both keys when a 4096-bit private key is replaced in place', () => {
    const old = body(0, 50);
    const fresh = body(100, 50);
    const text = stored([
      ' -----BEGIN PRIVATE KEY-----',
      ...old.map((line) => `-${line}`),
      ...fresh.map((line) => `+${line}`),
      ' -----END PRIVATE KEY-----',
    ]);
    expect([...old, ...fresh].filter((line) => text.includes(line))).toEqual([]);
  });

  it('hides a short private key when the change is two lines below it', () => {
    const [key = ''] = body(0, 1);
    const text = stored([` ${key}`, ' -----END PRIVATE KEY-----', ' HOST=a', '-PORT=1', '+PORT=2']);
    expect(text).not.toContain(key);
  });
});
