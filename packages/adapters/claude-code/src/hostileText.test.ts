import { expect, it } from 'vitest';
import { typedLine } from './prompts.ts';
import { parseFailure } from './toolMapping.ts';

it.each<[what: string, read: (text: string) => unknown, unit: string, before?: string]>([
  ['what a typed command printed', typedLine, '</bash-stdout><bash-stderr>', '<bash-stdout>'],
  ['why a call failed', (text) => parseFailure(text, 'WebFetch'), 'Permission to use '],
])('reads %s in a time that grows with the length alone', (_, read, unit, before = '') => {
  const time = (length: number) => {
    const text = before + unit.repeat(length / unit.length);
    const from = process.threadCpuUsage();
    read(text);
    return process.threadCpuUsage(from).user / 1000;
  };
  // Four times the length takes about 4 times as long in proportion, and 16 times for the square.
  expect(time(64_000) / Math.max(time(16_000), 2)).toBeLessThan(10);
});
