import { describe, expect, it } from 'vitest';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

const patchOf = (file: string, ...lines: string[]) =>
  `*** Begin Patch\n*** Update File: ${file}\n@@\n${lines.join('\n')}\n*** End Patch`;
const GUIDE = [
  ' Make the file:',
  '+echo "ROUTE=plum x" > .env',
  '+cat > .env <<EOF',
  '+ROUTE=plum y',
  '+EOF',
];

describe('a patch that says how to write a sensitive file', () => {
  it.each([
    ['of a guide', patchOf('README.md', ...GUIDE)],
    ['of a test', patchOf('src/a.test.ts', `+  run('echo "ROUTE=plum x" > .env'); // doesn't end`)],
  ])('%s stays as it is', (_, patch) => {
    for (const command of [
      patch,
      `apply_patch <<'EOP'\n${patch}\nEOP`,
      `apply_patch '${patch.replaceAll("'", "'\\''")}'`,
    ])
      expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it('also one that git reads', () => {
    const command = `git apply <<'EOP'\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n Make it:\n+echo "ROUTE=plum x" > .env\nEOP`;
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it.each(['scripts/setup.sh', 'Makefile', '.github/workflows/ci.yml'])(
    'loses what %s would put into that file',
    (file) => {
      const patch = patchOf(file, ' cd app', '+\techo "ROUTE=mango x" > .env', '+\tnpm test');
      for (const command of [patch, `apply_patch <<'EOP'\n${patch}\nEOP`]) {
        const kept = withoutSensitiveWrites(command);
        expect(kept).not.toContain('mango');
        expect(kept).toContain('> .env\n+\tnpm test');
      }
    },
  );

  it('loses its lines for the sensitive file and no other', () => {
    const patch = `*** Begin Patch\n*** Add File: .env\n+ROUTE=mango x\n*** Update File: README.md\n@@\n+Write ROUTE=plum into .env\n*** End Patch`;
    const kept = withoutSensitiveWrites(patch);
    expect(kept).not.toContain('mango');
    expect(kept).toContain('+Write ROUTE=plum into .env');
  });

  it('stays where lines are written into a guide one by one', () => {
    const command = `printf '%s\\n' 'Make it:' 'echo "ROUTE=plum x" > .env' | tee -a docs/start.md`;
    expect(withoutSensitiveWrites(command)).toBe(command);
  });
});
