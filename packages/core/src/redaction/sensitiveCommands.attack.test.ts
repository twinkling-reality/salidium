import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { isCredentialDumpCommand } from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

/** A line of a `.env` file that no text rule takes for a secret. */
const LINE = 'CLIENT_ROUTE=mango-tango-1';

describe('a command that prints a sensitive file', () => {
  it.each([
    ['after a comment with an apostrophe', "# don't change anything yet\ncat .env"],
    ['after a comment with a quote', 'ls # the 6" one\ncat .env'],
    ['from inside its directory', 'cd ~/.aws && cat config'],
    ['in a container', 'docker exec app cat .env'],
    ['on another machine', "ssh box 'cat /srv/app/.env'"],
    ['in a pod', 'kubectl exec web -- cat /app/.env'],
  ])('is recognised %s', (_name, command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });

  it('is recognised in the text that is stored of it, without its secret', () => {
    const command = 'API_TOKEN=abc123xyz789q&&cat .env';
    expect(isCredentialDumpCommand(command)).toBe(true);
    const { event } = redactEvent(
      {
        id: 'a',
        sessionId: 'claude-code:a',
        provider: 'claude-code',
        ts: '2026-01-01T00:00:00.000Z',
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'transcript' },
        kind: 'tool.called',
        callId: 'c',
        toolName: 'Bash',
        title: 'Read it',
        input: { kind: 'command', command },
      } as CanonicalEvent,
      createRedactor(),
    );
    const stored = (event as unknown as { input: { command: string } }).input.command;
    expect(stored).not.toContain('abc123xyz789q');
    expect(isCredentialDumpCommand(stored)).toBe(true);
  });
});

describe('a here-document before the command', () => {
  it('does not switch the check off when its text has an apostrophe', () => {
    const command = "cat > notes.md <<'EOF'\nit's done\nEOF\ncat .env";
    expect(isCredentialDumpCommand(command)).toBe(true);
  });
});

describe('what a command writes into a sensitive file', () => {
  it.each([
    ['echo to tee', `echo "${LINE}" | tee -a .env`],
    ['printf to sudo tee', `printf '${LINE}\\n' | sudo tee /srv/app/.env > /dev/null`],
    ['tee --append', `cat <<EOF | tee --append .env\n${LINE}\nEOF`],
    ['a delimiter escaped with a backslash', `cat > .env <<\\EOF\n${LINE}\nEOF`],
    ['a delimiter with a hyphen', `cat > .env <<'END-ENV'\n${LINE}\nEND-ENV`],
    ['a group', `{ echo "${LINE}"; echo "B=2"; } > .env`],
    ['a here-string', `cat > .env <<< "${LINE}"`],
    ['a path with a space', `cat > "my app/.env" <<EOF\n${LINE}\nEOF`],
    ['a continued line', `cat <<EOF \\\n  > .env\n${LINE}\nEOF`],
    ['a long echo', `echo ${LINE} ${'x '.repeat(300)} >> .env`],
    [
      'apply_patch in a shell',
      `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: .env\n+${LINE}\n*** End Patch\nEOF`,
    ],
    ['sed -i', `sed -i '' 's/^CLIENT_ROUTE=.*/${LINE}/' .env`],
  ])('is withheld: %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango-tango');
  });
});

it('reads a command with many escaped quotes in time proportional to its length', () => {
  const time = (length: number) => {
    const command = `${'echo \\"'.repeat(length / 7)} > out.txt`;
    let least = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const from = performance.now();
      withoutSensitiveWrites(command);
      least = Math.min(least, performance.now() - from);
    }
    return least;
  };
  const short = time(10_000);
  const long = time(40_000);
  // Four times the text. Linear is about 4, quadratic about 16.
  expect(long / Math.max(short, 0.5)).toBeLessThan(9);
});
