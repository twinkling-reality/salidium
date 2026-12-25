import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { codexAdapter } from '@salidium/adapter-codex';
import { createRedactor, redactEvent } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EventsInRecord, findRequest } from './rawRecord.ts';

const AT = '2026-08-20T12:00:00.000Z';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-raw-record-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const adapters = { 'claude-code': claudeCodeAdapter, codex: codexAdapter };
const eventsIn: EventsInRecord = (event, line) => {
  const { provider, ref } = event.source;
  const parser = adapters[provider as keyof typeof adapters].createRecordParser({
    sessionId: event.sessionId,
    providerSessionId: 's',
    path: ref?.path ?? '',
    observedAt: event.ts,
  });
  return parser.parseRecord(line, ref?.line ?? 0);
};

/** A request of 9,000 letters. Its middle is `middle`, and it ends with `end`. */
const long = (begin: string, middle: string, end = 'Thank you.') =>
  `${begin} ${'Read this first. '.repeat(260)}${middle}${' And then this.'.repeat(300)} ${end}`;

/** The event as the hook delivers it, with the rules for secrets of today. */
function hooked(provider: keyof typeof adapters, prompt: string, turn = 'p1'): StoredEvent {
  const payload = { hook_event_name: 'UserPromptSubmit', session_id: 's', cwd: '/made-up', prompt };
  const [event] = adapters[provider].parseHookPayload(
    { ...payload, prompt_id: turn, turn_id: turn },
    { receivedAt: AT },
  );
  if (event?.kind !== 'turn.started') throw new Error('no request');
  return { ...redactEvent(event, createRedactor()).event, seq: 0 } as StoredEvent;
}

const minutes = (n: number) => new Date(Date.parse(AT) + n * 60_000).toISOString();
const claude = (text: string, promptId: string | undefined, at = 0) =>
  JSON.stringify({
    type: 'user',
    uuid: `u${at}`,
    sessionId: 's',
    timestamp: minutes(at),
    ...(promptId ? { promptId } : {}),
    message: { role: 'user', content: text },
  });
const codex = (message: string, at = 0) =>
  JSON.stringify({
    timestamp: minutes(at),
    type: 'event_msg',
    payload: { type: 'user_message', message },
  });
const printed = (length: number) =>
  JSON.stringify({ type: 'tool_result', content: 'x'.repeat(length) });

function file(name: string, lines: string[], end = '\n'): string {
  const path = join(dir, name);
  writeFileSync(path, lines.join('\n') + end);
  return path;
}

describe('the record of a long request that a hook delivered', () => {
  it('is found by its turn, behind records that are long themselves', async () => {
    const asked = long('Show the price.', 'With the tax of each country.');
    const event = hooked('claude-code', asked);
    expect(event).toMatchObject({ promptTruncated: true });
    expect(event.source.ref?.line).toBeUndefined();
    // Longer than what is read of a file at once, so a line begins in one part and ends in another.
    const path = file('s.jsonl', [
      claude('Short', 'p0'),
      printed(150_000),
      '',
      claude(asked, 'p2', 1),
      claude(asked, 'p1', 60),
      claude(asked, 'p3', 0),
    ]);
    const read = vi.fn(eventsIn);
    expect(await findRequest(event, [path], read)).toEqual({ path, line: 4 });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('is found where the program names no turn: the same words, nearest in time', async () => {
    const asked = long('Show the price.', 'With the tax.');
    const other = long('Show the price.', 'Without the tax of any country.');
    const path = file(
      'rollout.jsonl',
      [codex(asked, -90), codex(other, 0), codex(asked, 1), codex(asked, 45)],
      '',
    );
    expect(await findRequest(hooked('codex', asked), [path], eventsIn)).toEqual({ path, line: 2 });
    // The last line has no end yet.
    const late = file('late.jsonl', [codex(asked, 1)], '');
    expect(await findRequest(hooked('codex', asked), [join(dir, 'gone'), late], eventsIn)).toEqual({
      path: late,
      line: 0,
    });
  });

  it('is found although it was cleaned with other rules at one end', async () => {
    const asked = long('Show the price.', 'With the tax.', 'The word is swordfish.');
    const event = hooked('claude-code', asked);
    if (event.kind !== 'turn.started') throw new Error('no request');
    const cleaned = { ...event, prompt: event.prompt.replace('swordfish', '[redacted]') };
    const path = file('s.jsonl', [claude(asked, 'p1')]);
    for (const word of ['swordfish', 'price'])
      expect(
        await findRequest(
          { ...event, prompt: event.prompt.replace(word, '[redacted]') },
          [path],
          eventsIn,
        ),
        word,
      ).toEqual({ path, line: 0 });
    // Another turn with nearly the same words is another request.
    const others = file('t.jsonl', [claude(asked, 'p7')]);
    expect(await findRequest(cleaned, [others], eventsIn)).toBeUndefined();
  });

  it('is not looked for when nothing is missing, and not found in other words', async () => {
    const path = file('s.jsonl', [
      claude(long('Something else.', 'Entirely.', 'Bye.'), 'p1'),
      claude('Show the price.', 'p1'),
    ]);
    const read = vi.fn(eventsIn);
    expect(
      await findRequest(hooked('claude-code', 'Show the price.'), [path], read),
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const event = hooked('claude-code', long('Show the price.', 'With the tax.'));
    expect(await findRequest(event, [path], read)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });
});
