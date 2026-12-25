import { createReadStream } from 'node:fs';
import { createRedactor, redactEvent } from '@salidium/core';
import type { CanonicalEvent, StoredEvent } from '@salidium/protocol';
import { MAX_INGEST_PAYLOAD_BYTES } from '../ingest/limits.ts';

/** Reads a record of a program again for its events. */
export type EventsInRecord = (event: StoredEvent, line: string) => CanonicalEvent[];

/** An adapter stores a request up to this length whole. */
const WHOLE_REQUEST = 5_000;
/** So much of the begin or of the end has to be the same in a request of the same turn. */
const SAME_LETTERS = 200;

/**
 * Where a request stands in the files of its session. A request that a hook delivered was stored at
 * once, without its line, and a long one without its middle. The record of the program has all of
 * it: it is known by its turn, and by how it begins and ends. Where a program names no turn in the
 * record, the same words nearest in time are taken.
 */
export async function findRequest(
  event: StoredEvent,
  paths: readonly string[],
  eventsIn: EventsInRecord,
): Promise<{ path: string; line: number } | undefined> {
  if (event.kind !== 'turn.started' || !event.promptTruncated || !event.prompt) return undefined;
  const { prompt: asked, turnId } = event;
  const redactor = createRedactor();
  let nearest: { path: string; line: number; away: number } | undefined;
  for (const path of paths)
    for await (const { line, bytes } of longLines(path)) {
      // Most of a record is what tools gave back, and that is never parsed here.
      if (!bytes.includes('"user')) continue;
      const source = { ...event.source, ref: { path, line } };
      for (const read of eventsIn({ ...event, source }, bytes.toString('utf8'))) {
        if (read.kind !== 'turn.started') continue;
        const { event: found } = redactEvent(read, redactor);
        const words = (found.kind === 'turn.started' && found.prompt) || '';
        const isSameTurn = read.turnId === turnId;
        // The rules for secrets can have changed since, and then not every letter is the same.
        const isSimilar =
          words.slice(0, SAME_LETTERS) === asked.slice(0, SAME_LETTERS) ||
          words.slice(-SAME_LETTERS) === asked.slice(-SAME_LETTERS);
        if (isSameTurn && isSimilar) return { path, line };
        const away = Math.abs(Date.parse(read.ts) - Date.parse(event.ts));
        if (words === asked && !(away >= (nearest?.away ?? Number.POSITIVE_INFINITY)))
          nearest = { path, line, away };
      }
    }
  return nearest && { path: nearest.path, line: nearest.line };
}

/** The lines that are long enough for a cut request, and not too long to be read, counted from 0. */
async function* longLines(path: string): AsyncGenerator<{ line: number; bytes: Buffer }> {
  let line = 0;
  let size = 0;
  let parts: Buffer[] = [];
  const whole = () =>
    size > WHOLE_REQUEST && size <= MAX_INGEST_PAYLOAD_BYTES ? Buffer.concat(parts) : undefined;
  try {
    for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
      for (let start = 0; start <= chunk.length; ) {
        const newline = chunk.indexOf(0x0a, start);
        const piece = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        size += piece.length;
        if (size <= MAX_INGEST_PAYLOAD_BYTES) parts.push(piece);
        else parts = [];
        if (newline < 0) break;
        const bytes = whole();
        if (bytes) yield { line, bytes };
        line += 1;
        size = 0;
        parts = [];
        start = newline + 1;
      }
    }
  } catch (error) {
    // The program removed its file, or it cannot be read: then the request is not found in it.
    if (typeof (error as NodeJS.ErrnoException).code !== 'string') throw error;
    return;
  }
  const bytes = whole();
  if (bytes) yield { line, bytes };
}
