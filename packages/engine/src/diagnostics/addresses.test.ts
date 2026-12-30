import { describe, expect, it } from 'vitest';
import { hostIsFixed, leadingValue, looksAtAddress } from './addresses.ts';

describe('the value that an address begins with', () => {
  it.each([
    ['next', 'next'],
    ["next || '/'", 'next'],
    ["req.query.next ?? '/'", 'req.query.next'],
    ["req.query['next']", "req.query['next']"],
    ["req.param('next')", "req.param('next')"],
    ['String(req.query.next).trim()', 'req.query.next'],
    ['decodeURIComponent(next)', 'next'],
    ['req.query.next as string', 'req.query.next'],
    ['await params', 'params'],
    ['`${next}?a=1`', 'next'],
    ["next + '?a=1'", 'next'],
    ["next ? next : '/'", 'next'],
    ['next.toString()', 'next'],
  ])('%s', (expr, value) => {
    expect(leadingValue(expr)).toBe(value);
  });

  it.each([
    "'/users/' + id",
    '`/users/${id}`',
    '`${base()}/users/${id}`',
    'safe(next)',
    'url.format({ query })',
    "next.startsWith('/') ? next : '/'",
    "String(next).startsWith('/') ? next : '/'",
    "ok ? next : '/'",
    "next === '/' ? next : '/a'",
    '',
  ])('nothing for %s', (expr) => {
    expect(leadingValue(expr)).toBe(null);
  });
});

describe('the host of an address', () => {
  const isInput = (part: string) => part.includes('input');
  it.each([
    "'https://api.example.com/users/' + input",
    '`https://api.example.com/users/${input}`',
    '`http://localhost:3000?q=${input}`',
    '`${API}/users/${input}`',
    '`${process.env.API_URL}/users/${input}`',
    "API + '/users/' + input",
    'f"https://api.example.com/{input}"',
    'f"{BASE}/users/{input}"',
    '"https://api.example.com/{}".format(input)',
    '"{}/users/{}".format(BASE, input)',
    'fmt.Sprintf("https://api.example.com/%s", input)',
    'fmt.Sprintf("%s/users/%s", base, input)',
    '&format!("https://api.example.com/{}", input)',
    'upstream + r.URL.Path',
    '"http://10.0.0.1:80" + input.URL.Path + "?" + input.URL.RawQuery',
  ])('is fixed in %s', (expr) => {
    expect(hostIsFixed(expr, isInput)).toBe(true);
  });

  it.each([
    'input',
    '`https://${input}/users`',
    '`https://${input}.example.com/users`',
    "'https://example.com' + input",
    '`https://example.com${input}`',
    '`${input}/users`',
    '`${protocol}//${input}/users`',
    "protocol + '//' + input",
    "input + '/users'",
    'f"https://{input}/users"',
    'f"{input}/users"',
    'fmt.Sprintf("https://%s/users", input)',
    'fmt.Sprintf("%s/users", input)',
    '"https://" + input.URL.Path[1:]',
    'input + r.URL.Path',
    'fmt.Sprintf("%s://%s/users", scheme, input)',
  ])('is not fixed in %s', (expr) => {
    expect(hostIsFixed(expr, isInput)).toBe(false);
  });
});

it('a condition looks at an address when it asks more than whether it is there', () => {
  for (const cond of ["next.startsWith('/')", '!ok(next)', "to.origin !== 'https://a.com'"])
    expect(looksAtAddress(cond), cond).toBe(true);
  for (const cond of [
    'next',
    '!next',
    "typeof next !== 'string'",
    'next === undefined',
    "next !== ''",
  ])
    expect(looksAtAddress(cond), cond).toBe(false);
});
