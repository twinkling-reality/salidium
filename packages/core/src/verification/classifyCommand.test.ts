import { runInThisContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { classifyCommand, detectDestructiveCommand } from './classifyCommand.ts';

/** Runs `work` with a deadline that stops it, so a pattern that never finishes fails its test. */
function within<T>(ms: number, work: () => T): T {
  const scope = globalThis as { boundedWork?: () => T };
  scope.boundedWork = work;
  try {
    return runInThisContext('boundedWork()', { timeout: ms }) as T;
  } finally {
    delete scope.boundedWork;
  }
}

/**
 * Synthetic script shapes that pin which command segment a destructive-operation warning quotes.
 */
describe('detectDestructiveCommand', () => {
  it('quotes the offending line of a script, not the line it opens with', () => {
    const d = detectDestructiveCommand(
      'cd /Users/example/dev/sample-app\nrm -rf apps/demo/.cache-tool\npnpm --silent sample-tool',
    );
    expect(d?.id).toBe('rm-rf');
    expect(d?.segment).toBe('rm -rf apps/demo/.cache-tool');
  });

  it('does not run past the delete into the next command', () => {
    const d = detectDestructiveCommand(
      'rm -rf /tmp/sample/probe1/.cache-tool\nNO_COLOR=1 pnpm --silent sample-tool --cwd /tmp/sample',
    );
    expect(d?.segment).toBe('rm -rf /tmp/sample/probe1/.cache-tool');
  });

  it('still splits on the shell operators', () => {
    const d = detectDestructiveCommand('cd /some/very/long/path && rm -rf build');
    expect(d?.segment).toBe('rm -rf build');
  });

  it('keeps a heredoc body from being read as the offending line', () => {
    // The `rm -rf` is real and on its own line; the heredoc above it mentions nothing dangerous
    // but is long, and used to be what got quoted.
    const d = detectDestructiveCommand(
      "python3 - <<'PY'\nimport pathlib\np = pathlib.Path('x')\nPY\nrm -rf .cache-tool",
    );
    expect(d?.segment).toBe('rm -rf .cache-tool');
  });

  it('does not flag a command that merely writes text mentioning a delete', () => {
    expect(
      detectDestructiveCommand("git commit -m 'document why rm -rf .cache is needed'"),
    ).toBeUndefined();
    expect(
      detectDestructiveCommand("cat > cleanup.md <<'EOF'\nRun rm -rf build to clean.\nEOF"),
    ).toBeUndefined();
  });

  it('reports the line for a delete inside a loop body', () => {
    const d = detectDestructiveCommand(
      'for p in probe1 probeW\ndo rm -rf /tmp/sample-regress/$p/.cache-tool\ndone',
    );
    expect(d?.segment).toBe('do rm -rf /tmp/sample-regress/$p/.cache-tool');
  });
});

/**
 * A separator inside a quoted string is not a separator. Splitting on it produces a segment whose
 * command word is whatever the quotes contained, and the classifier then reports the pipeline as
 * a run of that tool and reads the exit code as its verdict. This used to let a `pgrep` assert a
 * passing test suite.
 */
describe('classifyCommand segmentation', () => {
  it('ignores runner names inside quoted arguments', () => {
    expect(
      classifyCommand(
        "pgrep -af 'node --test|astro check|playwright test|vite.*4321' || true\nlsof -nP -iTCP:4312",
      ),
    ).toBeUndefined();
    expect(classifyCommand("rg -n 'pnpm test|vitest' src")).toBeUndefined();
    expect(classifyCommand('echo "run pnpm test later"')).toBeUndefined();
  });

  it('treats a newline as a separator, so a check inside a script still counts', () => {
    expect(classifyCommand('cd packages/core\npnpm vitest run')).toMatchObject({
      method: 'test',
      runner: 'vitest',
    });
  });

  it('still classifies real compound commands', () => {
    expect(classifyCommand('npm run build && npm run lint')).toMatchObject({ method: 'build' });
    expect(classifyCommand('node --test tests/a.test.ts')).toMatchObject({ runner: 'node-test' });
  });
});

describe('long scripts', () => {
  it('classifies thousands of repeated openers without stalling', () => {
    for (const unit of ['<<EOF\n', "<<'A'\n", 'git commit ', 'git push ']) {
      const script = unit.repeat(200_000 / unit.length);
      expect(within(5000, () => detectDestructiveCommand(script))).toBeUndefined();
      expect(within(5000, () => classifyCommand(script))).toBeUndefined();
    }
  });

  it('still masks each heredoc that has a terminator and nothing after one that has none', () => {
    expect(
      detectDestructiveCommand("cat <<A\nrm -rf a\nA\ncat <<-'B'\nrm -rf b\n\tB\r\necho done"),
    ).toBeUndefined();
    expect(detectDestructiveCommand('cat <<A\nrm -rf a')?.segment).toBe('rm -rf a');
    expect(detectDestructiveCommand('cat <<A\nx\nA\nrm -rf after')?.segment).toBe('rm -rf after');
  });

  it('finds a flag only between its git command and the next separator', () => {
    expect(detectDestructiveCommand('git push origin main --force')?.id).toBe('git-force-push');
    expect(detectDestructiveCommand('git push & git push -f')?.id).toBe('git-force-push');
    expect(detectDestructiveCommand('git commit -m x --no-verify')?.id).toBe('no-verify');
    expect(detectDestructiveCommand('git push & tail -f log')).toBeUndefined();
  });
});
