import { describe, expect, it } from 'vitest';
import { readShell, stepsOf } from '../shell/readShell.ts';
import { checkOf, gitWorkOf, isDirect, mayCheck, runsNoScript } from './checkTable.ts';
import { plannedChecks } from './classifyCommand.ts';

const ROOT = '/work/shop';

const checksIn = (command: string) =>
  [...stepsOf(readShell(command))].flatMap(({ words }) => checkOf(words, ROOT) ?? []);
const row = ({ method, runner, scope, check }: ReturnType<typeof checksIn>[number]) =>
  `${method} ${runner} ${scope}: ${check}`;
const rows = (command: string) => {
  const found = checksIn(command);
  // The quick look before the reading misses none of them.
  if (found.length > 0) expect(mayCheck(command), command).toBe(true);
  return found.map(row);
};

/** What today's table says, without runs that only watch: nobody asks for those. */
const rowsOfToday = (command: string) =>
  plannedChecks(command, ROOT, true)
    .filter(({ watch }) => !watch)
    .map(row);

describe('a program that checks something', () => {
  it.each([
    ['npx vitest run', 'test vitest full: vitest run'],
    ['pnpm exec jest', 'test jest full: jest'],
    ['yarn playwright test', 'test playwright full: playwright test'],
    ['./node_modules/.bin/mocha', 'test mocha full: mocha'],
    ['python -m pytest', 'test pytest full: pytest'],
    ['python3 -m unittest discover -s tests', 'test unittest full: unittest discover -s tests'],
    ['cargo nextest run', 'test cargo full: cargo nextest run'],
    ['go test ./...', 'test go full: go test ./...'],
    ['xcodebuild -scheme Shop test', 'test xcodebuild full: xcodebuild -scheme Shop test'],
    ['swift test', 'test swift full: swift test'],
    ['dotnet test', 'test dotnet full: dotnet test'],
    ['bundle exec rspec', 'test rspec full: rspec'],
    ['vendor/bin/phpunit', 'test phpunit full: phpunit'],
    ['mix test', 'test mix full: mix test'],
    ['./gradlew :app:testDebugUnitTest', 'test gradle partial: gradlew :app:testDebugUnitTest'],
    ['mvn -q verify', 'test maven full: mvn -q verify'],
    ['deno test', 'test deno full: deno test'],
    ['node --test', 'test node-test full: node --test'],
    ['uv run mypy .', 'typecheck mypy full: mypy .'],
    ['pyright', 'typecheck pyright full: pyright'],
    ['deno check main.ts', 'typecheck deno partial: deno check main.ts'],
    ['npx eslint .', 'lint eslint full: eslint .'],
    ['npx biome check', 'lint biome full: biome check'],
    ['ruff check .', 'lint ruff full: ruff check .'],
    ['cargo clippy', 'lint clippy full: cargo clippy'],
    ['golangci-lint run', 'lint golangci-lint full: golangci-lint run'],
    ['deno lint', 'lint deno full: deno lint'],
    ['./gradlew assembleRelease', 'build gradle partial: gradlew assembleRelease'],
    ['mvn compile', 'build maven full: mvn compile'],
    ['cargo check', 'build cargo-build full: cargo check'],
    ['go vet ./...', 'build go-build full: go vet ./...'],
    ['xcodebuild -scheme Shop', 'build xcodebuild full: xcodebuild -scheme Shop'],
    ['swift build', 'build swift-build full: swift build'],
    ['npx vite build', 'build vite-build full: vite build'],
    // What these run is written in the project.
    ['npm test', 'test npm-script unknown: npm test'],
    ['npm t', 'test npm-script unknown: npm test'],
    ['yarn typecheck', 'typecheck npm-script unknown: yarn typecheck'],
    ['bun run lint', 'lint npm-script unknown: bun run lint'],
    ['npm run -s build', 'build npm-script unknown: npm run build'],
    ['npm run check', 'other npm-script unknown: npm run check'],
    ['npx turbo run lint test', 'test turbo unknown: turbo run lint test'],
    ['deno task test', 'test deno unknown: deno task test'],
    ['make lint', 'lint make full: make lint'],
    ['make', 'build make full: make'],
  ])('%s', (command, expected) => {
    expect(rows(command)).toEqual([expected]);
  });
});

describe('what stands before a program', () => {
  it.each([
    ['CI=1 E2E=1 npx vitest run', 'E2E=1 vitest run'],
    ['env -u A B=2 timeout -k 5 60 npx vitest run', 'B=2 vitest run'],
    ['sudo -u me nice -n 5 pytest', 'pytest'],
    ['npx -y -p typescript tsc -b', 'tsc -b'],
    ['npm exec -- vitest run', 'vitest run'],
    ['pnpm vitest run', 'vitest run'],
    ['uv run --with pytest-cov pytest', 'pytest'],
    ['python3 -B -m unittest', 'unittest'],
    ['python -W error -m pytest -q', 'pytest -q'],
    ['.venv/bin/python -Xdev -um pytest', 'pytest'],
    ['pnpm --filter api test', 'pnpm --filter api test'],
    ['npm test -w api', 'npm -w api test'],
    ['yarn workspace api test', 'yarn workspace api test'],
    ['pnpm -r exec vitest run', 'pnpm -r exec vitest run'],
  ])('%s', (command, check) => {
    expect(checksIn(command).map((one) => one.check)).toEqual([check]);
  });

  it.each([
    ['npm --prefix api test', '/work/shop/api'],
    ['pnpm -C ../web test', '/work/web'],
    ['env -C api npm test', '/work/shop/api'],
    ['make -C "api" test', '/work/shop/api'],
    ['npx tsc -p web/tsconfig.json', '/work/shop/web'],
    ['npx tsc -p tsconfig.build.json', '/work/shop'],
    ['npx vitest run --root web', '/work/shop/web'],
    ['npx vitest run -r web', '/work/shop/web'],
    ['npx vitest run --project web', '/work/shop'],
    ['pytest -r fE', '/work/shop'],
    ['npx vitest run --root ./web', '/work/shop/web'],
    ['npm --prefix $DIR test', null],
    ['npm test', '/work/shop'],
  ])('tells the folder: %s', (command, folder) => {
    expect(checksIn(command).map((one) => one.folder)).toEqual([folder]);
  });
});

describe('how much of the project a check looks at', () => {
  it.each([
    ['npx vitest run', 'full'],
    ['npx tsc -b', 'full'],
    ['npx tsc --noEmit -p tsconfig.json', 'full'],
    ['npx vitest run src/a.test.ts', 'partial'],
    ['npx vitest run -t "adds *"', 'partial'],
    ['pytest tests/test_a.py', 'partial'],
    ['npm run test:unit', 'partial'],
    ['npm run test:ci', 'unknown'],
    ['pnpm --filter api test', 'partial'],
    ['npx tsc --noEmit src/a.ts', 'partial'],
    // A tsconfig.json that only refers to others checks nothing.
    ['npx tsc --noEmit', 'unknown'],
    // The pattern may leave tests out that stand deeper, or none.
    ['node --test test/*.test.js', 'unknown'],
    ['npx jest "src/**/*.test.ts" --shard=1/2', 'partial'],
    ['npx tsc -p ../other', 'unknown'],
    ['npm test --workspaces', 'unknown'],
    ['pnpm -r exec vitest run', 'unknown'],
  ])('%s: %s', (command, scope) => {
    expect(checksIn(command).map((one) => one.scope)).toEqual([scope]);
  });
});

describe('a script of the project that is named after a check', () => {
  it.each([
    'sh scripts/test.sh',
    'tests/run.sh',
    'bash ./tests/run_all.sh -v',
    'bash --norc -e tests/run.sh -n',
    './scripts/run-tests.sh',
    'python3 tools/check_links.py out',
  ])('%s', (command) => {
    expect(checksIn(command)).toMatchObject([{ runner: 'script', script: true, check: command }]);
  });

  it.each([
    'sh scripts/deploy.sh',
    'python tests/run_server.py',
    'cat tests/run.sh',
    'python3 -m tests.run',
    'node scripts/latest.js',
  ])('none: %s', (command) => {
    expect(checksIn(command)).toEqual([]);
  });
});

describe('a program of the table that checks nothing this time', () => {
  it.each([
    'npx tsc -b --clean',
    'npx jest --clearCache',
    'ruff check --show-files',
    'ruff check --show-settings',
    'go test -c ./pay',
    'gradle test -m',
    'mix test --only none',
    'swift test list',
    'swift build --show-bin-path',
    'npx tsc --version',
    'command -v vitest',
    'npx playwright test --list',
    'pytest --collect-only',
    'make -n test',
    'make -t test',
    // The shell reads the script and runs none of it.
    'bash -n scripts/check.sh',
    'sh --posix -vn tests/run.sh',
    // It never comes to a result.
    'npx vitest --watch',
    'npm run test:watch',
    // Only a name in the words of another program.
    'rg pytest src',
    'pnpm add -D vitest',
    'echo npx vitest run',
    'python3 scripts/pytest_notes.py',
  ])('%s', (command) => {
    expect(rows(command)).toEqual([]);
  });

  it('takes a build that leaves the tests out for a build', () => {
    expect(rows('./gradlew build -x test')).toEqual(['build gradle full: gradlew build -x test']);
    expect(rows('mvn package -DskipTests')).toEqual(['build maven full: mvn package -DskipTests']);
  });
});

/** Every command of classifyCommand.test.ts. */
const OF_ITS_TEST = [
  'cd /Users/example/dev/sample-app\nrm -rf apps/demo/.cache-tool\npnpm --silent sample-tool',
  'rm -rf /tmp/sample/probe1/.cache-tool\nNO_COLOR=1 pnpm --silent sample-tool --cwd /tmp/sample',
  'cd /some/very/long/path && rm -rf build',
  "python3 - <<'PY'\nimport pathlib\np = pathlib.Path('x')\nPY\nrm -rf .cache-tool",
  "git commit -m 'document why rm -rf .cache is needed'",
  "cat > cleanup.md <<'EOF'\nRun rm -rf build to clean.\nEOF",
  'for p in probe1 probeW\ndo rm -rf /tmp/sample-regress/$p/.cache-tool\ndone',
  "pgrep -af 'node --test|astro check|playwright test|vite.*4321' || true\nlsof -nP -iTCP:4312",
  "rg -n 'pnpm test|vitest' src",
  'echo "run pnpm test later"',
  'cd packages/core\npnpm vitest run',
  'npm run build && npm run lint',
  'node --test tests/a.test.ts',
  '<<EOF\n'.repeat(1000),
  "<<'A'\n".repeat(1000),
  'git commit '.repeat(1000),
  'git push '.repeat(1000),
  "cat <<A\nrm -rf a\nA\ncat <<-'B'\nrm -rf b\n\tB\r\necho done",
  'cat <<A\nrm -rf a',
  'cat <<A\nx\nA\nrm -rf after',
  'git push origin main --force',
  'git push & git push -f',
  'git commit -m x --no-verify',
  'git push & tail -f log',
];

/** Others that both tables have to read alike. */
const MORE = [
  'npx vitest run src/a.test.ts --coverage',
  'npx jest --onlyChanged',
  'npx playwright test --project=chromium',
  'python -m pytest -k pay -x',
  'cargo test -p pay',
  'cargo --version',
  'go test ./pay/...',
  'xcodebuild -project Shop.xcodeproj -showBuildSettings',
  'xcodebuild test-without-building -only-testing:Pay',
  'dotnet test Shop.sln -v minimal',
  './gradlew build -x test',
  './gradlew test -x lint',
  'mvn test -Dtest=Pay',
  'mvn package -DskipTests',
  'deno task test:unit',
  'npx turbo run build --filter=web',
  'npx tsc -b',
  'biome format --write .',
  'ruff format --check',
  'make -j4 all',
  'make install test',
  'gmake check',
  'pnpm -r test',
  'npm run test:unit -- src/a.test.ts',
  'yarn test:ci',
  'bun test src',
  'npm run validate:all',
  'npm run check-types',
  'npm install && npm run typecheck',
  'E2E=1 npm test 2>&1 | tail -5',
  'timeout 60 npx vitest run || exit 1',
  'NODE_OPTIONS="--max-old-space-size=4096 --no-warnings" npx jest',
  'sh scripts/test.sh',
  './scripts/verify.sh --fast',
];

/** What today's table says otherwise, and why. */
const DIFFER: Array<[reason: string, command: string, today: string[], now: string[]]> = [
  [
    'the settings of the folder may only refer to other projects, and then nothing is checked',
    'npx tsc --noEmit',
    ['typecheck tsc full: tsc --noEmit'],
    ['typecheck tsc unknown: tsc --noEmit'],
  ],
  [
    'a pattern may fit all tests or some',
    'node --test test/*.test.js',
    ['test node-test partial: node --test test/*.test.js'],
    ['test node-test unknown: node --test test/*.test.js'],
  ],
  [
    'the folder is another project',
    'npx tsc -p ../other',
    ['typecheck tsc full: tsc -p ../other'],
    ['typecheck tsc unknown: tsc -p ../other'],
  ],
  [
    'how many packages there are is not known',
    'pnpm -r exec vitest run',
    ['test vitest full: pnpm -r exec vitest run'],
    ['test vitest unknown: pnpm -r exec vitest run'],
  ],
  [
    'options of Python stand before its module',
    'python3 -B -m unittest',
    [],
    ['test unittest full: unittest'],
  ],
  [
    'options of uv stand before the program',
    'uv run --with pytest-cov pytest',
    [],
    ['test pytest full: pytest'],
  ],
  [
    'the folder says what the script is for',
    'tests/run.sh',
    [],
    ['test script partial: tests/run.sh'],
  ],
  [
    "today's first look at a command misses a name that goes on behind `check_`",
    'python3 tools/check_links.py',
    [],
    ['test script partial: python3 tools/check_links.py'],
  ],
  ...[
    'command -v vitest',
    'npx tsc -b --clean',
    'ruff check --show-files',
    'go test -c ./pay',
    'gradle test -m',
    'mix test --only none',
    'swift test list',
    'bash -n scripts/check.sh',
  ].map((command): (typeof DIFFER)[number] => [
    'it checks nothing',
    command,
    [expect.any(String)],
    [],
  ]),
];

describe("beside today's table", () => {
  it.each([...OF_ITS_TEST, ...MORE])('says the same: %#', (command) => {
    expect(rows(command)).toEqual(rowsOfToday(command));
  });

  it.each(DIFFER)('%s: %s', (_, command, today, now) => {
    expect([rowsOfToday(command), rows(command)]).toEqual([today, now]);
  });
});

describe('whether a check starts a script of the project', () => {
  it.each([
    ['npx vitest run', true],
    ['go test ./...', true],
    ['npm test', false],
    ['make test', false],
    ['npx turbo run test', false],
    ['tests/run.sh', false],
  ])('%s', (command, expected) => {
    expect(checksIn(command).map(isDirect)).toEqual([expected]);
  });

  it.each([
    ['vitest run', true],
    ['rimraf dist && tsc -b && echo done', true],
    ['npm run build && vitest run', false],
    ['node build.mjs', false],
    ['vitest run "', false],
  ])('in the text of a script: %s', (text, expected) => {
    expect(runsNoScript(text)).toBe(expected);
  });
});

describe('what a step does with Git', () => {
  it.each([
    ['git commit -m x', { commit: { amend: false } }],
    ['git -C api -c a=b commit --amend --no-edit', { commit: { amend: true } }],
    ['sudo git push origin main', { push: true }],
    ['git commit -m "say --amend"', { commit: { amend: false } }],
    ['git push -n', undefined],
    ['git commit --dry-run', undefined],
    ['git push --help', undefined],
    ['git status', undefined],
    ['git log --grep push', undefined],
    ['echo git push', undefined],
    ['rg "git commit"', undefined],
  ])('%s', (command, expected) => {
    const [step] = stepsOf(readShell(command));
    expect(step && gitWorkOf(step)).toEqual(expected);
  });
});

describe('a step with very many words', () => {
  it('takes at most two and a half times as long when it is twice as long', () => {
    const units = [
      'a=b ',
      'env ',
      'npx ',
      'pnpm -r ',
      'gradlew a ',
      'make a ',
      'node --a ',
      'turbo a ',
    ];
    const steps = (count: number) =>
      units.flatMap((unit) => [...stepsOf(readShell(unit.repeat(count)))]);
    const [short, twice] = [steps(8000), steps(16_000)];
    const timeFor = (all: typeof short) => {
      const from = process.cpuUsage();
      for (const { words } of all) checkOf(words, ROOT);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    // Warm up before timing, and take the middle of several pairs to ignore runner noise.
    timeFor(short);
    timeFor(twice);
    const pairs = Array.from({ length: 7 }, () => timeFor(twice) / timeFor(short));
    expect(pairs.sort((a, b) => a - b)[3]).toBeLessThan(2.5);
  });
});
