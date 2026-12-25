import { describe, expect, it } from 'vitest';
import { privateKeys } from './privateKeys.ts';
import { isCredentialDumpCommand } from './sensitivePaths.ts';
import { patchesSensitiveFile, withoutSensitiveWrites } from './sensitiveWrites.ts';

const END = '-----END PRIVATE KEY-----';

/** Milliseconds of processor time for the best of five runs, since others use this machine too. */
function best(run: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 5; i++) {
    const from = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(from);
    least = Math.min(least, (user + system) / 1000);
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
    [
      'here-documents without an end',
      (n) => withoutSensitiveWrites('cat <<A > .env\n'.repeat(n / 15)),
    ],
    [
      'here-documents in one another',
      (n) => withoutSensitiveWrites(`${'sh <<A\n'.repeat(n / 14)}> .env${'\nA'.repeat(n / 14)}`),
    ],
    [
      'an open quote on many lines',
      (n) => withoutSensitiveWrites(`sh <<A\necho "${`"it's\n> .env\n`.repeat(n / 13)}\nA`),
    ],
    ['texts of a script', (n) => withoutSensitiveWrites(`node -e "${"('.env','".repeat(n / 9)}"`)],
    [
      'a long list of names in a script',
      (n) => withoutSensitiveWrites(`node -e "a = [${"'.env', ".repeat(n / 8)}]; open(a)"`),
    ],
    [
      'names that are made of others in a script',
      (n) =>
        withoutSensitiveWrites(`node -e "a = '.env';${'b = a; a = b;'.repeat(n / 13)}open(a)"`),
    ],
    [
      'names of folders in a script',
      (n) =>
        withoutSensitiveWrites(`python3 -c "open('.env', 'w').write('${'aB/'.repeat(n / 3)}')"`),
    ],
    [
      'texts within the values of texts',
      (n) =>
        withoutSensitiveWrites(
          `node <<'A'\nfs.writeFileSync('.env', 'A');${'`${'.repeat(n / 6)}\nA`,
        ),
    ],
    [
      'a text that a function of a script collects',
      (n) =>
        withoutSensitiveWrites(
          `node <<'A'\nlet a = '';\nfunction f(p, v) { ${'a += v; '.repeat(n / 60)}fs.writeFileSync(p, a); }\n${"f('.env', 'b c');\n".repeat(n / 60)}A`,
        ),
    ],
    [
      'names of a script that are given a value in one line',
      (n) =>
        withoutSensitiveWrites(
          `node <<'A'\nvar ${Array.from({ length: n / 12 }, (_, i) => `v${i} = ${i}`).join(', ')};\nfs.writeFileSync('.env', v0);\nA`,
        ),
    ],
    [
      'names of a script that are given as many values',
      (n) =>
        withoutSensitiveWrites(
          `python3 <<'A'\n${'a, '.repeat(n / 6)}b = ${'1, '.repeat(n / 6)}2, 3\nopen('.env', 'w').write(b)\nA`,
        ),
    ],
    [
      'names of a script that are given one value',
      (n) =>
        withoutSensitiveWrites(
          `python3 <<'A'\n${'a = '.repeat(n / 4)}1\nopen('.env', 'w').write(a)\nA`,
        ),
    ],
    [
      'parts of a name in a script',
      (n) =>
        withoutSensitiveWrites(
          `node <<'A'\nx${'.b'.repeat(n / 2)} = 1;\nfs.writeFileSync('.env', 'a b');\nA`,
        ),
    ],
    ['open brackets', (n) => withoutSensitiveWrites(`${'echo "$('.repeat(n / 8)}> .env`)],
    [
      'variables made of others',
      (n) => withoutSensitiveWrites(`${'A=$A$A;'.repeat(n / 7)}echo a > $A`),
    ],
    ['a patch of backslashes', (n) => patchesSensitiveFile(`*** Add File: ${'\\'.repeat(n)}`)],
    [
      'folders in brackets',
      (n) => isCredentialDumpCommand('pushd ab;(cd c;(ls;'.repeat(n / 19) + ')'.repeat(n / 9)),
    ],
    ['folder after folder', (n) => isCredentialDumpCommand('cd ab;cat c;'.repeat(n / 12))],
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
