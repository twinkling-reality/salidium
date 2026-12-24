import { describe, expect, it } from 'vitest';
import { privateKeys } from './privateKeys.ts';
import { withoutSensitiveWrites } from './sensitivePaths.ts';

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

describe('the time a rule takes grows with the text and not with its square', () => {
  it.each([
    ['a run of backslashes', (n: number) => privateKeys(`${'\\'.repeat(n)}\n${END}`)],
    ['gaps inside a line', (n: number) => privateKeys(`a${' ,'.repeat(n / 2)}x\n${END}`)],
    [
      'escaped quotes',
      (n: number) => withoutSensitiveWrites(`${'echo \\"'.repeat(n / 7)} > out.txt`),
    ],
    [
      'quotes of both kinds that never end',
      (n: number) => withoutSensitiveWrites(`${`echo "'`.repeat(n / 7)}" > out.txt`),
    ],
    ['many writers', (n: number) => withoutSensitiveWrites(`${'echo a '.repeat(n / 7)}> .env`)],
  ])('for %s', (_name, read) => {
    const short = best(() => read(20_000));
    const long = best(() => read(80_000));
    // In proportion is about 4, the square about 16. Below 5 ms a pause of the machine decides.
    expect(long / Math.max(short, 5)).toBeLessThan(10);
  });
});

describe('text that a command writes into a sensitive file', () => {
  it.each([
    [`echo "CLIENT_ROUTE=mango" >> .env`],
    [`echo 'say \\' ; echo CLIENT_ROUTE=mango > .env`],
    [`echo "a \\" > b" CLIENT_ROUTE=mango > .env`],
    [`bash -c "echo CLIENT_ROUTE=mango > .env"`],
    [`printf '%s\\n' ${'x '.repeat(400)} CLIENT_ROUTE=mango > .env`],
  ])('is withheld: %s', (command) => {
    const kept = withoutSensitiveWrites(command);
    expect(kept).not.toContain('mango');
    expect(kept).toMatch(/> \.env/);
  });

  it('stays when the file is not one', () => {
    const command = `echo "CLIENT_ROUTE=mango" > notes.txt; echo mango | wc -l`;
    expect(withoutSensitiveWrites(command)).toBe(command);
  });
});
