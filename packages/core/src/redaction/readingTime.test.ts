import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { plannedChecks } from '../verification/classifyCommand.ts';
import { KnownValues } from './knownValues.ts';
import { privateKeys } from './privateKeys.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { isCredentialDumpCommand } from './sensitivePaths.ts';
import { patchesSensitiveFile, withoutSensitiveWrites } from './sensitiveWrites.ts';

const END = '-----END PRIVATE KEY-----';

/** Milliseconds of processor time for the best of three runs, since others use this machine too. */
function best(run: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const from = process.threadCpuUsage();
    run();
    const { user, system } = process.threadCpuUsage(from);
    least = Math.min(least, (user + system) / 1000);
  }
  return least;
}

/**
 * How many times as long the second takes. What grows too fast does so each time, while a busy
 * machine or a pause to free memory makes one round long, so three have to be over the limit. Below
 * 5 ms such a pause decides alone.
 */
function growth(limit: number, first: () => void, second: () => void): number {
  let least = Number.POSITIVE_INFINITY;
  for (let round = 0; round < 3 && least >= limit; round++)
    least = Math.min(least, best(second) / Math.max(best(first), 5));
  return least;
}

/** What is stored of an error, with the text that is stored of its command. */
const failed = (command: string) =>
  redactEvent(
    {
      id: 'a',
      sessionId: 'claude-code:a',
      ts: '2026-01-01T00:00:00.000Z',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'tool.failed',
      callId: 'c',
      toolName: 'Bash',
      cause: 'error',
      errorExcerpt: 'It failed.',
    } as unknown as CanonicalEvent,
    createRedactor(),
    { commandForCall: () => command },
  );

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
    ['empty steps after a check', (n) => plannedChecks(`npm test\n${'; '.repeat(n / 2)}`)],
    ['pipes to nothing after a check', (n) => plannedChecks(`npm test ${'| '.repeat(n / 2)}`)],
    ['a setting made of settings', (n) => failed(`${'a='.repeat(n / 2)}[SECRET#1]`)],
    ['many writers', (n: number) => withoutSensitiveWrites(`${'echo a '.repeat(n / 7)}> .env`)],
  ])(
    'for %s',
    (_name, read) => {
      // In proportion is about 8, the square about 64, and about 35 where it only begins to show.
      const grown = growth(
        18,
        () => read(20_000),
        () => read(160_000),
      );
      expect(grown).toBeLessThan(18);
    },
    60_000,
  );
});

// A pattern that can read one part in two ways takes twice as long for each part more, as soon as the
// end does not fit. So these are short: with some ten parts more such a one would never be through.
describe('a text of many parts that ends in something else takes no longer for each part', () => {
  const learn = (text: string) => new KnownValues().learnFrom(text);
  const sed = (script: string) => isCredentialDumpCommand(`sed -i '\n${script}\n' .env`);
  it.each([
    ['a list of versions in a setting', 11, (n: number) => learn(`HOSTS=${'v1.'.repeat(n)}X`)],
    ['lines of sed', 2, (n) => sed(`${'    s/OLD/NEW/g\n'.repeat(n)}    y/a/b/`)],
    ['lines of sed before a block', 2, (n) => sed(`${'    s/a/b/\n'.repeat(n)}    /a/,/b/{\n}`)],
    ['blanks in a script of sed', 150, (n) => sed(`s/a/b/;${' '.repeat(n)}y/a/b/`)],
    ['texts that sed adds', 11, (n) => sed(`${'a b;'.repeat(n)}\ny/a/b/`)],
    [
      'variables behind one another',
      12,
      (n) =>
        withoutSensitiveWrites(`put() { echo "$1=$2" >> .env; }\nput HOSTS "${'$A_'.repeat(n)}!"`),
    ],
  ])('%s', (_name, parts, read) => {
    const grown = growth(
      8,
      () => read(parts),
      () => read(2 * parts),
    );
    expect(grown).toBeLessThan(8);
  });
});

describe('a command that gives a password is read in a time that grows with its length', () => {
  const many = (begin: string, one: string, end: string) => (n: number) =>
    `${begin}${one.repeat(n / one.length)}${end}`;
  it.each([
    ['programs that take one', many('', 'docker login -p a7bcdefg; ', '')],
    ['options without a value', many('docker login', ' -p', '')],
    ['options with one', many('docker login', ' -p a', '')],
    ['an option that decides about the last word', many('htpasswd', ' -b $a', '')],
    ['options in front of another program', many('sshpass', ' -v', '')],
    ['settings in front of a program', many('', 'a=b=c=d ', 'sudo')],
    ['programs that start one another', many('', 'sudo -u ', '')],
    ['names of a setting', many('x', ' set a-b', '')],
    ['one long word', many('x --password ', 'a-', '')],
    ['quotes of both kinds', many('docker login -p ', `"'`, '')],
    ['programs that print into one another', many('', 'echo a | ', 'sudo -S ls')],
    ['scripts in scripts', many('', 'bash -c "', '')],
    ['scripts beside one another', many('bash -c ', '"echo a | sudo -S b" ', '')],
    ['texts that a program reads', many('', 'passwd <<A\na\nA\n', '')],
    ['lines of settings', many('fly secrets import <<A\n', 'a=', '\nA')],
    ['words of SQL', many('psql -c "', 'user a password ', '"')],
    ['texts in SQL', many('psql -c "', `identified by 'a' `, '"')],
  ])('%s', (_name, make) => {
    const read = (n: number) => {
      const command = make(n);
      return () => createRedactor(0, new KnownValues()).redactCommand(command);
    };
    expect(growth(18, read(6_000), read(48_000))).toBeLessThan(18);
  });
});

// Each addition is read for each call, up to the steps that one command may take.
it('a text that a function of a script collects takes far less time than the square of its length', () => {
  const read = (n: number) =>
    withoutSensitiveWrites(
      `node <<'A'\nlet a = '';\nfunction f(p, v) { ${'a += v; '.repeat(n / 60)}fs.writeFileSync(p, a); }\n${"f('.env', 'b c');\n".repeat(n / 60)}A`,
    );
  const grown = growth(
    12,
    () => read(20_000),
    () => read(80_000),
  );
  expect(grown).toBeLessThan(12);
}, 60_000);

it('a name of stars takes no more time than one of letters', () => {
  const script = (letter: string) =>
    `python3 <<'A'\na = '${letter.repeat(4000)}.md'\n${"open(a, 'w').write('b c')\n".repeat(60)}open('.env', 'w').write('a b')\nA`;
  const more = growth(
    3,
    () => withoutSensitiveWrites(script('b')),
    () => withoutSensitiveWrites(script('*')),
  );
  expect(more).toBeLessThan(3);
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
