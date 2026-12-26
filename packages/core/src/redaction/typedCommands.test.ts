import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import { recordsSensitiveCommand, typedCommand, withoutProgramValues } from './typedCommands.ts';

const input = (command: string) => `<bash-input>${command}</bash-input>`;
const printed = (output: string, error = '') =>
  `<bash-stdout>${output}</bash-stdout><bash-stderr>${error}</bash-stderr>`;

describe('a command typed after an exclamation mark', () => {
  it('loses what it writes into a sensitive file, also with its signs written out', () => {
    expect(withoutProgramValues(input('echo "ROUTE=mango" >> .env && npm test'))).toBe(
      input(`echo "ROUTE=${SUPPRESSED}" >> .env && npm test`),
    );
    expect(withoutProgramValues(input('echo "ROUTE=mango" &gt;&gt; .env'))).not.toContain('mango');
    expect(withoutProgramValues('<bash-input>echo "ROUTE=mango" >> .env')).not.toContain('mango');
    // The start of it in a title.
    expect(withoutProgramValues('<bash-input>echo "ROUTE=mango"…')).not.toContain('mango');
  });

  it.each(['git status', 'echo "a &amp; b"', 'npm test 2>&1 | tail -5'])(
    'stays as it was: %s',
    (command) => {
      expect(withoutProgramValues(input(command))).toBe(input(command));
      expect(withoutProgramValues(printed('mango', 'mango'), command)).toBe(
        printed('mango', 'mango'),
      );
    },
  );

  it('leaves no output of a sensitive file, and none whose command is not known', () => {
    for (const before of ['cat .env', undefined])
      expect(withoutProgramValues(printed('ROUTE=mango', 'mango'), before)).toBe(
        printed(SUPPRESSED, SUPPRESSED),
      );
    expect(withoutProgramValues(printed(''), undefined)).toBe(printed(''));
  });

  it('leaves no value in an output that repeats it', () => {
    const command = 'V=mango12345; echo "ROUTE=$V" >> .env; echo "it is $V"; npm test';
    expect(withoutProgramValues(printed('it is mango12345\n3 passed'), command)).toBe(
      printed(`it is ${SUPPRESSED}\n3 passed`),
    );
  });

  it('leaves nothing beside it that is a secret in the output as it was printed', () => {
    const { event } = redactEvent(
      {
        id: 't',
        sessionId: 'claude-code:s',
        provider: 'claude-code',
        ts: '2026-12-25T00:00:00.000Z',
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'transcript' },
        kind: 'turn.started',
        prompt: printed('https://Xq7m24Lp:pw123x@example.com/a'),
      } as CanonicalEvent,
      createRedactor(),
      { typedBefore: 'echo "LOGIN=Xq7m24Lp" >> .env && ./show' },
    );
    expect(JSON.stringify(event)).toContain('@example.com/a');
    expect(JSON.stringify(event)).not.toMatch(/Xq7m24Lp|pw123x/);
  });

  it.each(['&', '<', '>'])('leaves no password with a %s, which Claude Code escapes', (sign) => {
    const password = `Kq2m"${sign}V9bT`;
    const inRecord = (text: string) =>
      text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    const typed = input(inRecord(`echo 'DB_PASSWORD=${password}' >> .env; ./show`));
    for (const said of [password, JSON.stringify({ password })]) {
      const text = withoutProgramValues(typed + printed(inRecord(`<b> ${said} </b>`)));
      expect(text).not.toMatch(/Kq2m|V9bT/);
      expect(text).toContain('<bash-stdout>&lt;b&gt; ');
    }
  });

  it('is told from a request that quotes one', () => {
    const request = `${printed('mango')}\nWhy does it print this?`;
    expect(withoutProgramValues(request)).toBe(request);
    expect(typedCommand(`${input('cat .env')} is what I typed`)).toBeUndefined();
    expect(typedCommand(input('cat a &gt; b'))).toBe('cat a > b');
  });

  it('is found in the original line of a record of Codex, which holds it with its output', () => {
    const line = (command: string) =>
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: `<user_shell_command>\n<command>\n${command}\n</command>\n<result>\nExit code: 0\nOutput:\nROUTE=mango\n</result>\n</user_shell_command>`,
            },
          ],
        },
      });
    expect(recordsSensitiveCommand(line('cat .env'))).toBe(true);
    expect(recordsSensitiveCommand(line('echo "ROUTE=mango" >> .env'))).toBe(true);
    expect(recordsSensitiveCommand(line('cat routes.txt'))).toBe(false);
  });

  it('goes from a notice that was stored before', () => {
    const notice = (message: string, notificationType = 'person-shell') =>
      redactEvent(
        {
          id: 'n',
          sessionId: 'opencode:s',
          ts: '2026-12-25T00:00:00.000Z',
          tsSource: 'provider',
          source: { provider: 'opencode', channel: 'transcript' },
          kind: 'notification',
          notificationType,
          message,
        } as CanonicalEvent,
        createRedactor(),
      ).event;
    expect(notice('The person ran a command: echo "ROUTE=mango" >> .env (exit 0)')).toMatchObject({
      message: `The person ran a command: echo "ROUTE=${SUPPRESSED}" >> .env (exit 0)`,
    });
    const harmless = 'The person ran a command: echo "ROUTE=mango" >> notes.md (timed out)';
    expect(notice(harmless)).toMatchObject({ message: harmless });
  });

  it('is found in the original line of a record', () => {
    const line = (content: unknown) =>
      JSON.stringify({ type: 'user', message: { role: 'user', content } });
    const typed = line(input('cat .env'));
    expect(recordsSensitiveCommand(line(input('echo "ROUTE=mango" > .env')))).toBe(true);
    expect(recordsSensitiveCommand(line(printed('ROUTE=mango')), typed)).toBe(true);
    expect(recordsSensitiveCommand(line(printed('ROUTE=mango')))).toBe(true);
    expect(recordsSensitiveCommand(line(printed('clean')), line(input('git status')))).toBe(false);
    expect(
      recordsSensitiveCommand(
        line([
          {
            type: 'text',
            text: '<summary>Background command "echo ROUTE=mango &gt; .env" completed</summary>',
          },
        ]),
      ),
    ).toBe(true);
    expect(recordsSensitiveCommand(line('cat .env and <bash-input>'))).toBe(false);
    expect(recordsSensitiveCommand('<bash-input> not a record')).toBe(false);
  });
});

describe('the original line of a command', () => {
  const line = (bashEditDiff: unknown) =>
    JSON.stringify({ type: 'user', toolUseResult: { stdout: '', bashEditDiff } });
  const diff = (filePath: string) => ({ filePath, hunks: [{ lines: ['+ROUTE=mango'] }] });

  it.each([
    ['with its lines', { files: [diff('/repo/a.ts'), diff('/repo/.env')] }],
    ['by its name alone', { files: [], changedFiles: ['/repo/config/.env.local'] }],
    ['as a new one', { files: [], createdFiles: ['/repo/.env'], skipped: false }],
  ])('holds a sensitive file that it changed, %s', (_how, changed) => {
    expect(recordsSensitiveCommand(line(changed))).toBe(true);
  });

  it.each([
    ['other files', { files: [diff('/repo/a.ts')], changedFiles: ['/repo/a.ts'] }],
    ['nothing', null],
    ['an unknown shape', { files: 7, changedFiles: [null, 3, {}], more: { a: 1 } }],
  ])('holds none with %s', (_what, changed) => {
    expect(recordsSensitiveCommand(line(changed))).toBe(false);
  });

  it('is no line that only quotes such a record, or that holds something else', () => {
    const quoted = JSON.stringify({ toolUseResult: line({ files: [diff('/repo/.env')] }) });
    for (const other of [quoted, 'null "bashEditDiff"', '"bashEditDiff"', '{"bashEditDiff":'])
      expect(recordsSensitiveCommand(other)).toBe(false);
  });
});
