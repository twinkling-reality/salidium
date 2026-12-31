import { expect, it } from 'vitest';
import { scanGoImports } from './scan.ts';

/** One import repeated n times, and one name of it used n times. */
const source = (n: number) =>
  `package a\nimport (\n${'"a"\n'.repeat(n)})\nvar x = ${'a.B,'.repeat(n)}`;
const time = (text: string) => {
  const began = performance.now();
  scanGoImports(text);
  return performance.now() - began;
};

/** The scanner yields only between files, so one such file holds the daemon's only thread. */
it('takes time in proportion to the length of a Go file', () => {
  time(source(500));
  const small = Math.min(time(source(1_000)), time(source(1_000)));
  const large = time(source(6_000));
  // Six times the text. Linear is 6, quadratic is 36.
  expect(large / small).toBeLessThan(18);
});
