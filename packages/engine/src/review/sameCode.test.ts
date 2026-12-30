import { describe, expect, it } from 'vitest';
import { sameCode } from './sameCode.ts';

const js = 'const a = 1;\n\nexport function f(x) {\n  return x + a;\n}\n';

describe('an edit that changes no code', () => {
  it.each([
    ['a.ts', js, js.replace('  return', '  // a remark\n  return')],
    ['a.ts', js, js.replace('x + a;', 'x + a; // the sum')],
    ['a.ts', js, js.replace('\n\n', '\n\n\n\n')],
    ['a.ts', js, js.replace('x + a', 'x  +  a')],
    ['a.ts', js, js.replaceAll('\n', '\r\n')],
    ['a.ts', js, js.replace('const a', '/* one\n * two\n */\nconst a')],
    ['a.ts', js, js],
    [
      'a.ts',
      'a();\n',
      '// Exported for the tests, falls back to a type: webpack has none.\na();\n',
    ],
    ['a.d.ts', 'export type A = 1;\n', '/** One. */\nexport type A = 1;\n'],
    ['a.jsx', 'const a = <p>{/* a */}</p>;\n', 'const a = <p>{/* b */}</p>;\n'],
    ['a.js', '/** @param {string} x the name */\n', '/** @param {string} x a name */\n'],
    ['a.py', 'def f():\n    return 1\n', '# a\ndef f():\n\n    # b\n    return 1  # c\n'],
    ['a.go', 'package a\n\nfunc F() {}\n', '// Package a adds.\npackage a\n\nfunc F() {}\n'],
    ['a.rs', "fn f<'a>(x: &'a str) {}\n", "/// One.\nfn f<'a>(x: &'a str) {} /* /* two */ */\n"],
    ['a.c', '#define F(x) x\n', '/* a */\n#define F(x) x\n'],
  ])('%s %j -> %j', (path, before, after) => {
    expect(sameCode(path, before, after)).toBe(true);
    expect(sameCode(path, after, before)).toBe(true);
  });
});

describe('an edit that changes code', () => {
  it.each([
    ['another word', 'a.ts', js, js.replace('x + a', 'x - a')],
    ['a line that is code now', 'a.ts', '// go();\n', 'go();\n'],
    ['a line that is no code now', 'a.ts', 'go();\n', '// go();\n'],
    ['a line break behind return', 'a.ts', 'return a;', 'return\na;'],
    ['a line break in a comment', 'a.ts', 'return /* a */ a;', 'return /*\n*/ a;'],
    ['the text of a string', 'a.ts', "a('b  c');", "a('b c');"],
    ['what looks like a comment', 'a.ts', "a('// b');", "a('// c');"],
    ['a link in a tag', 'a.tsx', 'a = <p>http://b.example</p>;', 'a = <p>http://c.example</p>;'],
    ['slashes in a tag', 'a.tsx', 'a = <p>a // b</p>;', 'a = <p>a // c</p>;'],
    ['a pattern', 'a.js', 'if (a) /b\\//.test(c);', 'if (a) /b\\// .test(d);'],
    ['the kind of quote in C', 'a.c', "a = 'b';", 'a = "b";'],
    ['the sort of string in Python', 'a.py', 'a = "{b}"\n', 'a = f"{b}"\n'],
    ['the depth in Python', 'a.py', 'if a:\n    b()\n    c()\n', 'if a:\n    b()\nc()\n'],
    ['a tab for spaces in Python', 'a.py', 'if a:\n    b()\n', 'if a:\n\tb()\n'],
    ['a space in a C macro', 'a.c', '#define F(x) x\n', '#define F (x) x\n'],
    ['a comment in C that goes on', 'a.c', '// a \\\nb();\n', '// a\nb();\n'],
    ['the lifetime', 'a.rs', "fn f(x: &'a str) {}", 'fn f(x: &a str) {}'],
    ['a text that cannot be compared', 'a.vue', '<!-- a -->', '<!-- b -->'],
  ])('%s', (_name, path, before, after) => {
    expect(sameCode(path, before, after)).toBe(false);
    expect(sameCode(path, after, before)).toBe(false);
  });

  it.each([
    ['a.ts', '// @ts-expect-error old'],
    ['a.ts', '/// <reference types="node" />'],
    ['a.ts', '/* eslint-disable no-eval */'],
    ['a.ts', '// biome-ignore lint/a: b'],
    ['a.js', '/* global a, b */'],
    ['a.js', '// falls through'],
    ['a.ts', 'const a = () => import(/* webpackChunkName: "a" */ "./a");'],
    ['a.ts', 'const a = /* @__PURE__ */ b();'],
    ['a.ts', '/* istanbul ignore next */'],
    ['a.ts', '//# sourceMappingURL=a.map'],
    ['a.js', '/** @type {string} */'],
    ['a.js', '/** @param {string} x the name */'],
    ['a.ts', '#!/usr/bin/env node'],
    ['a.py', '#!/usr/bin/env python3'],
    ['a.py', '# -*- coding: latin-1 -*-'],
    ['a.py', 'a = b()  # type: ignore'],
    ['a.py', '# pragma: no cover'],
    ['a.py', 'import a  # noqa: F401'],
    ['a.py', '# /// script\n# dependencies = ["a"]\n# ///'],
    ['a.go', '//go:build linux'],
    ['a.go', '// +build linux'],
    ['a.go', '//go:embed a.txt\nvar a string'],
    ['a.go', '//export F'],
    ['a.go', '//nolint:errcheck'],
    ['a.go', '// #include <stdio.h>\nimport "C"'],
    ['a.c', '// NOLINTNEXTLINE'],
    ['a.c', '/* fall through */'],
    ['a.java', '//noinspection unchecked'],
    ['Package.swift', '// swift-tools-version:5.9'],
  ])('steers a tool: %s %j', (path, text) => {
    const code = path.endsWith('.py') ? 'b = 1\n' : 'b;\n';
    // Taken out, put in, or moved below the next line.
    const without = `${text
      .split('\n')
      .map((l) => l.replace(/\/\*.*?\*\/|\/\/.*|#.*/, '').trimEnd())
      .join('\n')}\n${code}`;
    expect(sameCode(path, `${text}\n${code}`, without)).toBe(false);
    expect(sameCode(path, without, `${text}\n${code}`)).toBe(false);
  });

  it('counts a directive that moved to another line', () => {
    expect(sameCode('a.ts', '// @ts-ignore\na();\nb();\n', 'a();\n// @ts-ignore\nb();\n')).toBe(
      false,
    );
  });

  it('does not say that code of which it saw only a part is the same', () => {
    const long = 'a;'.repeat(200_001);
    expect(sameCode('a.ts', long, `${long}\n// b\n`)).toBe(false);
  });
});
