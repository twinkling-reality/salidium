import { expect, it } from 'vitest';
import { createRedactor } from './redactText.ts';

it.each([
  ['the reset that `tput sgr0` prints', '\u001b(B\u001b[m'],
  ['a color written as an escape in a script', '\\033[31m'],
])('finds a token right after %s', (_name, before) => {
  const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
  expect(createRedactor().redact(`${before}${token}`).text).not.toContain(token);
});
