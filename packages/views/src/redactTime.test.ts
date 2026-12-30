/**
 * A file of a repository is read by whoever checks it out, so no line in it may hold a snapshot up:
 * the time to redact a text has to grow with its length and no faster. Four times the text takes
 * about four times as long when that holds, and sixteen times as long when a rule reads the line
 * again from every position.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { type DataMode, redact } from './redact.ts';

const LENGTH = 400_000;
/** Four is linear, sixteen is not. */
const MAX_GROWTH = 9;
/** Less than this is too short to compare, so it counts as this long. */
const FLOOR_MS = 2;

/** The least processor time of three runs: other work on the machine only ever adds to it. */
function fastest(run: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const from = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(from);
    best = Math.min(best, (user + system) / 1000);
  }
  return Math.max(best, FLOOR_MS);
}

function assertLinear(make: (n: number) => string, data: DataMode): void {
  const short = make(LENGTH / 4);
  const long = make(LENGTH);
  let last = '';
  const fine = [1, 2, 3].some(() => {
    const small = fastest(() => redact(short, { data }));
    const big = fastest(() => redact(long, { data }));
    last = `${Math.round(small)} ms, then ${Math.round(big)} ms for four times the length`;
    return big / small < MAX_GROWTH && big < 5_000;
  });
  assert.ok(fine, last);
}

const fill =
  (unit: string, head = '', tail = '') =>
  (n: number): string =>
    head + unit.repeat(Math.ceil(n / unit.length)) + tail;

const SHAPES: [string, (n: number) => string][] = [
  // Tokens and names.
  ['letters', fill('x')],
  ['base64', fill('QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkrLw')],
  ['secret words', fill('tokenpassword')],
  ['secret words and dots', fill('a.token_')],
  ['assignments that end in a call', fill('token=', '', 'x(')],
  ['schemes of addresses', fill('a+')],
  ['addresses with a password filled in', fill('a://b:$'.concat('{c}'), '', '@d')],
  ['starts of a web token', fill('eyJ-')],
  ['keys of a settings file', fill('x_key')],
  ['open brackets below a password', fill('{"password":["a",')],
  ['calls behind a question mark', fill('?a.token=!a(')],
  ['calls behind a semicolon', fill(';a.token=a.b(')],
  ['a chain that was hidden', fill('.a', 'x="password=1', '"')],
  ['quotes that are escaped before one that is not', fill("\\'", '', " password = 'a")],
  ['quotes that are escaped in patterns', fill("=/\\'\\'/ ", '', " password = 'a")],
  ['quotes that all begin a string', fill("password = 'a ")],
  ['templates without a value filled in', fill('`a=>', 'password=', ' password')],
  ['brackets of a pattern that never ends', fill('[=/aaaaaaaaaa]')],
  ['shell counters', fill('a ', 'password: $((')],
  ['rows that never end', fill("('a', 'b'), ", 'INSERT INTO t (name, password) VALUES ')],
  ['statements that never begin', fill('insert into t (password')],
  ['quotes in a row that never close', fill('\\\'a"', 'insert into t (password) values (')],
  ['calls in a text', fill(`"md5('password=md5('`)],
  ['lines of code in a text', fill('password = f("a1") ?? ', "x = '", "'")],
  ['values without a quote in a text', fill('password=x', "x = '", "'")],
  ['texts of three quotes', fill('"""TOKEN=abc123"""')],
  ['entries in a text of three quotes', fill('TOKEN=abc123;', 'x = """')],
  // Numbers.
  ['names and numbers', fill('pin=4829,')],
  ['many numbers in one list', fill('pin, code, 48291, "4829", ', 'const a = [', '];')],
  ['brackets before a number', fill('([{', 'pins = ', ' 4829')],
  ['open tags', fill('<a', 'pin ', ' 4829')],
  ['types in types', fill(`a<${'b,'.repeat(28)}`, 'pin ', ' 4829')],
  ['open comments', fill('/*a ', 'pin ', ' 4829')],
  ['groups of digits', fill('48 ', 'pin = ')],
  ['names with parts', fill('pin.', '', 'x = 4829')],
  ['spaces', fill(' ', 'pin', '4829')],
  ['switches', fill('switch (pin) ', '', '{ case 4829')],
  ['functions in functions', fill('function pin() { ', '', 'return 4829')],
  ['cells of a table', fill('| pin | 4829 ', '|')],
  ['words of a key', fill('door code ', '', '4829')],
  // Many lines.
  ['short lines with a list', fill('pins:\n  - 4829\n')],
  ['short lines that leave a bracket open', fill('pins = [\n', '', '4829')],
  ['lines far from any number', fill(`pins = [\n${'x\n'.repeat(400)}`, '', '4829')],
  [
    'key headers',
    fill(`${'-'.repeat(5)}BEGIN PRIVATE KEY${'-'.repeat(5)}\nQUJDREVGR0hJSktMTU5P\n`),
  ],
];

describe('the time a hostile text takes', () => {
  for (const [label, make] of SHAPES)
    it(`grows with its length: ${label}`, () => {
      for (const data of [false, true]) assertLinear(make, data);
    });
});
