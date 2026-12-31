import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRedactor, redactAlways } from './redactText.ts';

const token = '0f1e2d3c4b5a69788796a5b4c3d2e1f0'.repeat(2);
let forget: () => void;
beforeEach(() => {
  forget = redactAlways(token, 'SALIDIUM_TOKEN');
});
afterEach(() => forget());

it('masks the access token of Salidium where a terminal broke the line', () => {
  const text = `open http://127.0.0.1:47822/\n#token=${token.slice(0, 40)}\n${token.slice(40)} now`;
  const out = createRedactor().redact(text).text;
  expect(out).not.toContain(token.slice(40));
});
