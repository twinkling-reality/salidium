import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished } from 'vitest';
import { SqliteStore } from './sqliteStore.ts';

/** Holds a store alone for a moment, as a program does that opens it first or closes it last. */
const HOLD = `
  const { parentPort, workerData } = require('node:worker_threads');
  const db = new (require('node:sqlite').DatabaseSync)(workerData);
  db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE');
  parentPort.postMessage('held');
  setTimeout(() => db.close(), 200);
`;

it('is opened for reading as soon as another program lets go of it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'salidium-busy-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'db.sqlite');
  new SqliteStore(path).close();
  const other = new Worker(HOLD, { eval: true, workerData: path });
  await once(other, 'message');
  const ended = once(other, 'exit');
  const store = new SqliteStore(path, { readOnly: true });
  expect(store.listSessions()).toEqual([]);
  store.close();
  await ended;
});
