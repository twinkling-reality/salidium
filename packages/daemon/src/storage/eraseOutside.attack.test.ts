import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { eraseOutsideStore } from './eraseOutside.ts';

const UUID = 'aaaaaaaa-1111-4111-8111-111111111111';
const WORDS = 'the title of the session';
let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-erase-'));
  writeFileSync(join(home, 'salidium.db'), '');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** The Explorer's database, with one row about a session. */
function driftDb(sessionId: string): string {
  const folder = join(home, 'engine', 'drift');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'drift.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE session_attributions (session_id, title)');
  db.prepare('INSERT INTO session_attributions VALUES (?, ?)').run(sessionId, WORDS);
  db.close();
  return path;
}

it('keeps the files of a person whose own folder is called engine', () => {
  // A home inside a folder that already has one. Nothing in it is of the Explorer.
  const files = ['catalog/parts.csv', 'remote/server.conf', 'tmp/draft.txt', 'snapshots/a.jpg'];
  for (const file of files) {
    mkdirSync(join(home, 'engine', file, '..'), { recursive: true });
    writeFileSync(join(home, 'engine', file), 'mine');
  }
  eraseOutsideStore(home, 'all');
  const left = readdirSync(home, { recursive: true, encoding: 'utf8' });
  for (const file of files) expect(left).toContain(join('engine', file));
});

it('says so when the words of a session stay, because another program reads them', () => {
  const path = driftDb(`claude-code:${UUID}`);
  const reader = new DatabaseSync(path);
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) FROM session_attributions').get();
  try {
    const { problems } = eraseOutsideStore(home, [`claude-code:${UUID}`]);
    expect(readFileSync(path).includes(WORDS)).toBe(true);
    expect(problems).toHaveLength(1);
  } finally {
    reader.close();
  }
});

it("removes a row that names the session by the agent's own id", () => {
  // As `salidium verify --session=ID` stored it: the id was taken as it was typed.
  const path = driftDb(UUID);
  eraseOutsideStore(home, [`claude-code:${UUID}`]);
  expect(readFileSync(path).includes(WORDS)).toBe(false);
});
