import { describe, expect, it } from 'vitest';
import { isCredentialDumpCommand } from './sensitivePaths.ts';

/** A word that only stands in quotes prints nothing, and the output of its command says something. */
describe('a command that only names a secret command in quotes keeps its output', () => {
  it.each([
    'rg "env" packages',
    "rg 'env'",
    'grep -rn "env | sort" docs',
    'curl -s localhost:3000/config | grep "env"',
    'npx vitest run -t "env"',
    "npx vitest run -t 'cat .env'",
    'npx vitest run 2>&1 | grep "env"',
    'pytest -k "env"',
    'npx vitest run && echo "env"',
    'git log --oneline --grep="printenv"',
    'git commit -m "cat .env: hide what it prints"',
    'python3 -c "print(\'env\')"',
    'npm test # not "env"',
    `cat > a.test.ts <<'EOF'\nit('env | sort', () => {});\nEOF\nnpx vitest run a.test.ts`,
  ])('%j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(false);
  });
});

describe('a quote in a text hides no secret command after it', () => {
  it.each([
    "cat > notes.md <<'EOF'\nIt's a note\nEOF\ncat .env",
    `git commit -F - <<'EOF'\nsay "hello\nEOF\necho 'ok' && cat .env`,
    "# don't worry\ncat .env",
  ])('%j', (command) => {
    expect(isCredentialDumpCommand(command)).toBe(true);
  });
});
