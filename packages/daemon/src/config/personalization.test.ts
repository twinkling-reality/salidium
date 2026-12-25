import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalizationSettingsSchema } from '@salidium/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { deleteTerms, NO_TERMS, savedTerms } from './personalization.ts';

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-terms-'));
  file = join(home, 'personalization.json');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it.each([
  [
    'a file of 0.9.0',
    '{"version":2,"enabled":true,"revision":"a1","profile":{"guidance":"Simply."}}',
  ],
  ['an older one', '{"version":1,"enabled":true,"revision":"a1","profile":{"context":"Simply."}}'],
  ['a damaged one', '{not-json'],
])('says that terms are saved, and neither what they say nor changes them: %s', (_, text) => {
  writeFileSync(file, text);
  const answer = PersonalizationSettingsSchema.parse(savedTerms(home));
  expect(answer).toEqual({ ...NO_TERMS, revision: 'saved' });
  expect(readFileSync(file, 'utf8')).toBe(text);
});

it('deletes them, also when there are none', () => {
  writeFileSync(file, '{}');
  expect(deleteTerms(home)).toEqual(NO_TERMS);
  expect(existsSync(file)).toBe(false);
  expect(savedTerms(home)).toEqual(NO_TERMS);
  expect(deleteTerms(home)).toEqual(NO_TERMS);
});

it('says so when they cannot be deleted', () => {
  mkdirSync(file);
  expect(() => deleteTerms(home)).toThrow();
  expect(savedTerms(home).revision).toBe('saved');
});
