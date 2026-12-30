import { workerData } from 'node:worker_threads';
import { type IndexJob, makeStoredIndex } from './indexAside.ts';

// The thread of `indexMadeAside` where this package runs from its own files. The bundled command has
// `__explorer-index` for it.
makeStoredIndex(workerData as IndexJob);
