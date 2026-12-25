import { Worker } from 'node:worker_threads';

/*
 * A text and no module: the published program is one file, and beside it a module of its own would
 * not be found.
 */
const VACUUM = `
const { workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(workerData);
try {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON; PRAGMA temp_store = FILE');
  db.exec('VACUUM');
  // The write-ahead log holds the whole new store now, and moving it into the file takes as long again.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
} finally {
  db.close();
}
`;

/**
 * Writes the database file anew on another thread. Meanwhile this one can read it and not write.
 * It cannot be called off: whoever closes the store waits for it.
 */
export function vacuumAside(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(VACUUM, { eval: true, workerData: path });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`the thread that writes the store anew ended with ${code}`));
    });
  });
}
