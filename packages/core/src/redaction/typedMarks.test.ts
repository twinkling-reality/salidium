import { expect, it } from 'vitest';
import { createRedactor } from './redactText.ts';

it.each(['input', 'stdout', 'stderr'])(
  'knows a setting right behind the mark of a typed command: %s',
  (mark) => {
    const content = `<bash-${mark}>DB_PASSWORD=mango-river-4417-lamp npm run migrate</bash-${mark}>`;
    const line = JSON.stringify({ message: { content } });
    expect(createRedactor().redact(line).text).not.toContain('mango');
  },
);
