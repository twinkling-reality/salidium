import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { KnownValues } from './knownValues.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';

/** A value that no rule knows alone. */
const VALUE = 'mango-Wq8821k';

const called = (input: object) =>
  ({ kind: 'tool.called', callId: 'c1', toolName: 'T', title: 'Do it', input }) as object;
const runs = (command: string) => called({ kind: 'command', command });
const completed = (result: object) =>
  ({ kind: 'tool.completed', callId: 'c1', toolName: 'T', isError: false, result }) as object;
const printed = (outputExcerpt: string) =>
  completed({ kind: 'command', exit: { observation: 'unknown' }, outputExcerpt });
const changed = (path: string, ...lines: string[]) =>
  completed({
    kind: 'fileChanges',
    changes: [{ path, change: 'update', hunks: [{ lines }], linesAdded: 1, applied: true }],
  });
const says = (text: string) => ({ kind: 'agent.message', text });
const asks = (prompt: string) => ({ kind: 'turn.started', prompt });

/** What is stored of each entry of a session, in its order. */
function stored(...events: object[]): string[] {
  const redactor = createRedactor(0, new KnownValues());
  let input: never | undefined;
  return events.map((event) => {
    if ('input' in event) input = event.input as never;
    const command = (input as { command?: string } | undefined)?.command;
    const { event: kept } = redactEvent(event as CanonicalEvent, redactor, {
      inputForCall: () => input,
      commandForCall: () => command,
    });
    return JSON.stringify(kept);
  });
}
/** The last entry, when this one says a text after the others. */
const thenSaid = (text: string, ...before: object[]) =>
  (JSON.parse(stored(...before, says(text)).at(-1) ?? '') as { text: string }).text;

describe('a value is known after it', () => {
  it.each<[string, ...object[]]>([
    ['was written into a file of settings', runs(`echo "ROUTE=${VALUE}" >> .env`)],
    ['was written under a name of a variable', runs(`V=${VALUE}; echo "ROUTE=$V" >> .env`)],
    ['was written as the whole file', runs(`printf %s ${VALUE} > .netrc`)],
    ['was written by a script', runs(`python3 -c 'open(".env","w").write("R=${VALUE}\\n")'`)],
    ['was given to a program', runs(`mysql --password=${VALUE} shop`)],
    ['stood in an address', runs(`psql postgres://shop:${VALUE}@db/orders`)],
    ['was printed of a sensitive file', runs('cat .env'), printed(`A=1\nROUTE=${VALUE}\nB=2`)],
    ['was printed with the name of a secret', runs('cat .env'), printed(`password: ${VALUE}`)],
    ['was printed alone', runs('vault kv get -field=password secret/db'), printed(`${VALUE}\n`)],
    ['was printed of an address', runs('cat .env'), printed(`U=redis://:${VALUE}@cache:6379/0`)],
    ['was in a changed line of a sensitive file', changed('.env', `+ROUTE=${VALUE}`)],
    [
      'was given to a tool of another server',
      called({
        kind: 'mcp',
        server: 'files',
        tool: 'write_file',
        pathArgs: ['.env'],
        argsExcerpt: JSON.stringify({ path: '.env', content: `A=1\nROUTE=${VALUE}\n` }),
      }),
    ],
    [
      'was read by a search',
      called({ kind: 'search', query: 'R', path: '.env' }),
      completed({ kind: 'generic', excerpt: `.env:2:ROUTE=${VALUE}` }),
    ],
    ['was typed by the person', asks(`<bash-input>echo ROUTE=${VALUE} &gt;&gt; .env</bash-input>`)],
    [
      'was printed for the person',
      asks(`<bash-input>cat .env</bash-input>\n<bash-stdout>ROUTE=${VALUE}</bash-stdout>`),
    ],
    ['was named in a request', asks(`The password is: password="${VALUE}"`)],
    ['was given for the case that none is set', runs(`echo "R=\${KEY:-${VALUE}}" >> .env`)],
  ])('%s', (_, ...before) => {
    expect(stored(...before).join()).not.toContain(VALUE);
    expect(thenSaid(`logged in with ${VALUE}, ok`, ...before)).toMatch(
      /^logged in with \[[A-Z_]+#\d+\], ok$/,
    );
  });

  it('also where it stands a second time in the same text', () => {
    const [command = '', said = ''] = stored(
      runs(`echo "ROUTE=${VALUE}" >> .env && ./try ${VALUE}`),
      says(`TOKEN=heron-Zt5530p and then heron-Zt5530p`),
    );
    expect(command).toMatch(/&& \.\/try \[SECRET#\d+\]/);
    expect(said).toMatch(/TOKEN=\[SECRET#(\d+)\] and then \[SECRET#\1\]/);
  });

  it('in changed lines, in names of files and in the text of a failure', () => {
    const texts = stored(
      runs(`echo "ROUTE=${VALUE}" >> .env`),
      changed(`out/${VALUE}.txt`, ' a', `-old ${VALUE}`, `+${VALUE}`),
      called({ kind: 'fileEdit', path: `out/${VALUE}/a.ts` }),
      completed({ kind: 'fileRead', path: `out/${VALUE}` }),
      { kind: 'tool.failed', callId: 'c2', toolName: 'T', cause: 'error', errorExcerpt: VALUE },
      {
        kind: 'file.located',
        files: [
          { path: `/a/${VALUE}`, repository: { root: '/a', path: VALUE } },
          { path: `/b/${VALUE}`, repository: null },
        ],
        shared: { callId: 'c1', paths: [`/a/${VALUE}`] },
      },
    );
    expect(texts.join()).not.toContain(VALUE);
    expect(texts[1]).toContain('"path":"out/[SECRET#1].txt"');
    expect(texts.at(-1)).toContain('"repository":{"root":"/a","path":"[SECRET#1]"}');
    expect(texts[1]).toContain('[" a","-old [SECRET#1]","+[SECRET#1]"]');
  });
});

describe('a value is no secret of the rest of a session', () => {
  it.each([
    'ROUTE=production',
    'APP_PASSWORD=postgres',
    'APP_PASSWORD=test1234',
    'APP_PASSWORD=Password1234!',
    'DB_PASSWORD=quietheron',
    'DB_NAME=shop-local1',
    'DB_HOST=db1.prod-A7.example.com',
    'DB_HOST=localhost:5432',
    'DEBUG=true',
    'PORT=38291',
    'ACCOUNT=123456789012',
    'IMAGE=node:20-alpine3.19',
    'VERSION=2.14.0-rc.1',
    'BUILT=2026-12-25T10:20:30Z',
    'COMMIT=3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a',
    'MAIL=anna.B9x@example.com',
    'LOG_FILE=/var/log/App2Go/server9X.log',
    'CONFIG=App2Go.config.json',
    'SITE=https://App2Go.example.com/v2Beta',
    'API_TOKEN=$(openssl rand -hex 16)',
    'API_TOKEN=${OTHER_Token9}',
    'API_TOKEN=your-api-token-here',
    'PROJECT=Shop2Go4U',
    'BRANCH=feature/Login-V2x',
    'RUN=6E0B7C1A-1234-4B5C-8D9E-0A1B2C3D4E5F',
    'TITLE=Shop 2Go Orders4U',
    'COLORS=Red9x,Blue7y,Green5z',
  ])('%s', (line) => {
    const value = line.slice(line.indexOf('=') + 1);
    const start = { kind: 'session.started', cwd: '/Users/anna/dev/Shop2Go4U' };
    for (const before of [
      [start, runs(`cat >> .env <<'EOF'\n${line}\nEOF`)],
      [start, runs('cat .env'), printed(`${line}\n`)],
    ])
      expect(thenSaid(`it says ${value} there`, ...before)).toBe(
        thenSaid(`it says ${value} there`, start),
      );
  });

  it('when it was only withheld because nobody knows the command', () => {
    const redactor = createRedactor(0, new KnownValues());
    const hook = { ...printed(`ROUTE=${VALUE}`), source: { channel: 'hook' } };
    const { event } = redactEvent(hook as unknown as CanonicalEvent, redactor);
    expect(JSON.stringify(event)).not.toContain(VALUE);
    expect(redactor.redact(VALUE).text).toBe(VALUE);
  });
});

describe('a known value', () => {
  const known = new KnownValues();
  known.learn(VALUE);
  const hidden = (text: string) => createRedactor(0, known.copy()).redact(text).text;

  it.each([
    'X',
    '"X"',
    "'X'",
    '`X`',
    '**X**',
    '=X;',
    'a:X@b',
    '/X/',
    '(X)',
    'X.',
    'X, X',
    'X.txt',
    '- X',
    '+X',
    '--key=X',
    '?k=X&b=1',
    '%3DX%26',
    '\\nX\\n',
    'tool -pX',
    '\u001b[32mX\u001b[0m',
  ])('is hidden in %j', (text) => {
    const out = hidden(text.replaceAll('X', VALUE));
    expect(out).toBe(text.replaceAll('X', '[SECRET#1]'));
  });

  it.each(['aX', 'Xa', 'X1', 'a-X', 'X-b', 'a_X', 'X_1', 'éX'])(
    'is not taken for a part of a longer word: %s',
    (text) => {
      const longer = text.replace('X', VALUE);
      expect(hidden(longer)).toBe(longer);
    },
  );

  it('is hidden in the forms of JSON and of an address, under one number', () => {
    const signs = 'a "Wq8821k" & \\ more';
    const all = new KnownValues();
    all.learn(signs);
    const text = `${signs}|${JSON.stringify(signs)}|${encodeURIComponent(signs)}`;
    expect(createRedactor(0, all).redact(text).text).toBe('[SECRET#1]|"[SECRET#1]"|[SECRET#1]');
  });

  it('is hidden with the blanks in it', () => {
    const words = 'mango horse Wq8821k';
    const before = runs(`echo "API_KEY=${words}" >> .env`);
    expect(thenSaid(`it is ${words}!`, before)).toBe('it is [SECRET#1]!');
  });

  it('is found wherever it begins, short or long', () => {
    const some = new KnownValues();
    const values = ['Wq8821kX', 'mango-Wq8821k', `heron-Zt55${'aB3x'.repeat(60)}`];
    for (const value of values) some.learn(value);
    for (const value of values)
      for (let n = 0; n < 20; n++)
        for (const end of ['', ' ', ' and more'])
          expect(some.placesIn(`${'x '.repeat(n)}${n % 2 ? ' ' : ''}${value}${end}`)).toEqual([
            expect.objectContaining({ start: 2 * n + (n % 2), secret: value }),
          ]);
  });

  it('keeps the label of the rule that finds it', () => {
    const key = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
    const redactor = createRedactor(0, new KnownValues());
    expect(redactor.redact(`GITHUB=${key}`).text).toBe('GITHUB=ghp_[GITHUB_TOKEN#1]');
    expect(redactor.redact(key).text).toBe('ghp_[GITHUB_TOKEN#1]');
  });

  it('is forgotten when some hundred newer ones came, and then not all are known', () => {
    const many = new KnownValues();
    many.isWhole = true;
    const nth = (n: number) => `mango-Wq${n}xK`;
    for (let n = 0; n < 1000; n++) many.learn(nth(n));
    expect(many.placesIn(nth(0))).toEqual([]);
    for (const n of [800, 999]) expect(many.placesIn(nth(n))).toHaveLength(1);
    expect(many.isWhole).toBe(false);
  });

  it('is taught by nobody who works with a copy', () => {
    const own = new KnownValues();
    createRedactor(0, own.copy()).redact(`password="${VALUE}"`);
    expect(own.placesIn(VALUE)).toEqual([]);
  });
});

describe('the time that known values take', () => {
  const seconds = (work: () => unknown): number => {
    let least = Number.POSITIVE_INFINITY;
    for (let n = 0; n < 3; n++) {
      const from = process.cpuUsage();
      work();
      const { user, system } = process.cpuUsage(from);
      least = Math.min(least, (user + system) / 1e6);
    }
    return least;
  };
  const full = new KnownValues();
  for (let n = 0; n < 100; n++)
    for (const value of [
      `mango-Wq${'x'.repeat(n)}9`,
      `${'-'.repeat(20)}aW9x${n}`,
      `${'aW9x.'.repeat(n + 5)}z`,
    ])
      full.learn(value);

  it.each([
    ['ordinary', 'npm run build && src/cart/total.ts(12,4): 3 passed, "sum": 17\n'],
    ['the begin of a value', ' mango-Wq'],
    ['the begins of values in one word', 'mango-Wq'],
    ['the begin of a value at each letter', '-'],
    ['a value that repeats itself', 'aW9x.'],
  ])('grows with the text and no faster: %s', (_, part) => {
    const line = part.repeat(Math.ceil(80 / part.length));
    const reads = (lines: number) => () => {
      const redactor = createRedactor(0, full.copy());
      redactor.redactLines(Array(lines).fill(line));
      redactor.redact(line.repeat(lines));
    };
    expect(seconds(reads(4000))).toBeLessThan(12 * seconds(reads(1000)) + 0.02);
  });

  it.each(['A=', '"', '\\"A=\\"', '://a:', 'a9W:', 'A:-', 'A1=mango-Wq8821k\n'])(
    'is held for a file that was made to take long: %j',
    (part) => {
      const text = (length: number) => part.repeat(Math.ceil(length / part.length));
      const [one, four] = [text(20_000), text(80_000)];
      const short = seconds(() => new KnownValues().learnFrom(one));
      expect(seconds(() => new KnownValues().learnFrom(four))).toBeLessThan(12 * short + 0.02);
    },
  );
});
