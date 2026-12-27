import type { Epistemic, Facet, SemanticChange, StoredEvent } from '@salidium/protocol';

/** Accumulates the semantic changes produced while folding one event. */
export class ChangeLog {
  private ordinal = 0;
  readonly changes: SemanticChange[] = [];
  /** Older runs turned out to stand apart, or not to, so what is said of the checks changes. */
  hasNewMarks = false;
  private readonly sessionId: string;
  private readonly event: StoredEvent;

  constructor(sessionId: string, event: StoredEvent) {
    this.sessionId = sessionId;
    this.event = event;
  }

  add(
    facet: Facet,
    summary: string,
    epistemic: Epistemic,
    detail?: Record<string, unknown>,
    refs?: string[],
  ): void {
    this.changes.push({
      sessionId: this.sessionId,
      seq: this.event.seq,
      ordinal: this.ordinal++,
      ts: this.event.ts,
      facet,
      summary: clip(summary, 160),
      epistemic,
      refs: refs ?? [this.event.id],
      ...(detail ? { detail } : {}),
    });
  }
}

export function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/**
 * A text without the numbers of what was cut out of it. The daemon counts anew when it starts, so
 * two accounts of the same thing can have others.
 */
export const unnumbered = (text: string) => text.replace(/\[([A-Z_]+)#\d+\]/g, '[$1]');

/**
 * A request without what its two accounts can write differently. Only the record marks a picture,
 * and it gives a command its full name. So two requests can be the same here and are still two.
 */
export const askedWords = (prompt: string) =>
  unnumbered(prompt)
    .replaceAll('[image]', ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\/[\w:.-]+(?: .*)?$/, '/');

export function basename(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i >= 0 ? path.slice(i + 1) : path;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}
