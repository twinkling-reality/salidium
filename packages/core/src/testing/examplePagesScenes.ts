import type { FileChange, StoredEvent, ToolResult } from '@salidium/protocol';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import type { EventBuilder } from './eventBuilders.ts';
import type { Tell } from './examplePagesBuilder.ts';

// Short made-up sessions, each with one thing that a page, a row or a copied text once said wrong or
// left out. What compares those with each other goes through all of them.

const passed = (n = 11) => ` Test Files  2 passed (2)\n      Tests  ${n} passed (${n})\n`;
const FAILED =
  ' FAIL  src/a.test.ts > adds up\nAssertionError: expected 3 to be 4\n Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';

type Steps = ReadonlyArray<StoredEvent | StoredEvent[]>;
const ask = (b: EventBuilder, text = 'Repair the sum') => b.turnStarted(text);
const edit = (b: EventBuilder, id: string, path = 'src/a.ts') =>
  b.edit(id, path.startsWith('/') ? path : `/repo/app/${path}`, 3, 1);
/** One request with these steps and an answer. */
const doing =
  (steps: (b: EventBuilder) => Steps, answer = 'It is done.'): Tell =>
  (b) => [ask(b), ...steps(b), b.turnEnded(answer)];
/** One request with one command. */
const one = (command: string, output = '', exitCode = 0): Tell =>
  doing((b) => [b.command('c1', command, output, { exitCode })]);

type Command = Extract<ToolResult, { kind: 'command' }>;
/** A command with a result that the builder has no words for. */
const ending = (b: EventBuilder, id: string, command: string, more: Partial<Command>) => {
  const { outputExcerpt = '' } = more;
  return [
    b.toolCalled(id, 'Bash', { kind: 'command', command }),
    b.toolCompleted(id, 'Bash', {
      kind: 'command',
      exit: { observation: 'unknown' },
      outputExcerpt,
      outputChars: outputExcerpt.length,
      truncated: false,
      ...more,
    }),
  ];
};
const isOver = { code: 0, observation: 'explicit' as const };
/** What a command changed, as its record lists it. */
const changing = (b: EventBuilder, id: string, command: string, ...files: FileChange[]) =>
  ending(b, id, command, { exit: isOver, changed: { files, complete: true } });
const change = (path: string, how: FileChange['change'], added: number, removed: number) => ({
  ...{ path: `/repo/app/${path}`, change: how, applied: true },
  ...{ linesAdded: added, linesRemoved: removed },
});
const timedOut = (b: EventBuilder, id: string, outputExcerpt = '') =>
  ending(b, id, 'npx vitest run', { timedOut: true, outputExcerpt });
const inside = (agentId: string, steps: Steps) =>
  steps.flat().map((event): StoredEvent => ({ ...event, agentId }));

/** What limits a result, or leaves none. */
const runs = {
  passed: one('npx vitest run', passed()),
  failed: one('npx vitest run', FAILED, 1),
  passedWithAnError: one('npx vitest run', passed(), 1),
  passedBesideAnError: one('npx vitest run && node scripts/seed.mjs', passed(), 1),
  onlyAPart: one('npx vitest run src/a.test.ts', passed(3)),
  onlyOneTest: one('npx vitest run src/a.test.ts -t "adds up"', passed(1)),
  noNumbers: one('npm test', 'ok'),
  noExitCode: doing((b) => [ending(b, 'c1', 'npm test', {})]),
  nothingPrinted: one('npx tsc --noEmit'),
  noTests: one('npx vitest run', 'No test files found, exiting with code 1\n', 1),
  absent: one('npm test', 'npm error Missing script: "test"\n', 1),
  numbersThenTimeLimit: doing((b) => [timedOut(b, 'c1', passed(9))]),
  timeLimit: doing((b) => [timedOut(b, 'c1')]),
  ownError: doing((b) => [
    ending(b, 'c1', 'npx vitest run', { interrupted: true, outputExcerpt: passed(4) }),
  ]),
  oneOfThree: one('npm run lint && npm run typecheck && npm test', 'error', 1),
  oneOfThirty: one(
    Array.from({ length: 30 }, (_, at) => `npm run lint -w packages/part-${at}`).join(' && '),
    'error',
    1,
  ),
  anotherStep: one('node scripts/seed.mjs && npm test', 'Error: no table', 1),
  aStepBehind: one('npx tsc --noEmit && git push', 'rejected', 1),
  inAFolder: one('cd web && npm test', FAILED, 1),
  inNoKnownFolder: one('cd "$PLACE" && npm test', passed()),
  inAnotherProject: one('cd /repo/other && npm test', FAILED, 1),
  inTwoFolders: one('cd packages/a && npm test && cd ../b && npm test', passed(3) + FAILED, 1),
  inBrackets: one('(cd packages/a && npm test) && (cd packages/b && npm test)', passed(3)),
  inALoop: one('for p in a b; do (cd packages/$p && npm test); done', passed(3) + passed(5)),
  twice: one('npx vitest run && npx vitest run', passed(5) + passed(5)),
  behindAPipe: one('npx vitest run 2>&1 | tail -5', passed(5)),
  failedBehindAPipe: one('npx vitest run 2>&1 | tail -5', FAILED),
  errorTakenAway: one('npx vitest run || true', FAILED),
  errorPrinted: one('npx vitest run; echo "exit $?"', `${FAILED}exit 1\n`),
  intoAFile: one('npx vitest run > out.txt 2>&1; tail -3 out.txt', passed(5)),
  onFourLines: one('cd packages/a\nnpm test\ncd ../b\nnpm test', passed(3) + passed(5)),
  aVariable: one('export DATABASE=test && npm test', passed()),
  inAShell: one('bash -c "npx vitest run src/a.test.ts"', passed(5)),
  withheld: one('cat .env && npx vitest run', `${SUPPRESSED}\n${FAILED}`, 1),
  allWithheld: one('cat .env && npm test', SUPPRESSED),
  longCommand: one(`npx vitest run ${'src/a.test.ts '.repeat(60)}`.trim(), passed()),
  longName: one('pnpm --filter @acme/payments-service-with-a-long-name test', 'ok'),
  longOutput: one(
    'npx vitest run',
    `${Array.from({ length: 80 }, (_, at) => ` FAIL src/x${at}.test.ts > case ${at}`).join('\n')}\n${FAILED}`,
    1,
  ),
} satisfies Record<string, Tell>;

/** More than one run, and what came between and after them. */
const later = {
  twoChecks: doing((b) => [
    b.command('c1', 'npm run lint', '', { exitCode: 0 }),
    edit(b, 'e1'),
    b.command('c2', 'npx vitest run', passed(), { exitCode: 0 }),
  ]),
  changesBetween: doing((b) => [
    edit(b, 'e0', 'src/0.ts'),
    b.command('c1', 'npm run lint', 'ok', { exitCode: 0 }),
    edit(b, 'e1', 'src/1.ts'),
    b.command('c2', 'npm test', 'ok', { exitCode: 0 }),
    edit(b, 'e2', 'src/2.ts'),
  ]),
  onlyADocument: doing((b) => [
    b.command('c1', 'npx vitest run', passed(), { exitCode: 0 }),
    edit(b, 'e1', 'README.md'),
  ]),
  thenNoResult: doing((b) => [
    b.command('c1', 'npx vitest run', passed(), { exitCode: 0 }),
    edit(b, 'e1'),
    timedOut(b, 'c2'),
    timedOut(b, 'c3', passed(5)),
  ]),
  failedThenNoResult: doing((b) => [
    b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
    edit(b, 'e1'),
    ending(b, 'c2', 'npx vitest run', { background: true }),
  ]),
  thenManyChanges: doing((b) => [
    b.command('c1', 'npx vitest run', passed(), { exitCode: 0 }),
    ...Array.from({ length: 70 }, (_, at) => edit(b, `e${at}`, `src/part-${at}.ts`)),
  ]),
  thenManyScripts: doing((b) => [
    b.command('c0', 'npx vitest run', passed(), { exitCode: 0 }),
    ...Array.from({ length: 70 }, (_, at) =>
      b.command(`c${at + 1}`, `node scripts/generate-${at}.mjs`, 'ok', { exitCode: 0 }),
    ),
  ]),
  deleted: doing((b) => [
    edit(b, 'e1'),
    edit(b, 'e2', 'src/old.ts'),
    b.command('c1', 'npx vitest run', passed(), { exitCode: 0 }),
    b.command('c2', 'rm src/old.ts', '', { exitCode: 0 }),
  ]),
  writesThenChecks: one("sed -i '' 's/3/4/' src/a.ts && npx vitest run", passed(5)),
  checksThenWrites: one("npx vitest run && sed -i '' 's/3/4/' src/a.ts", passed(5)),
  writesByHand: one("cat > src/n.ts <<'EOF'\nexport const a = 1;\nEOF\nnpx vitest run", passed(5)),
} satisfies Record<string, Tell>;

/** Several requests, and what each of them did. */
const requests = {
  deletedInTheNext: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('Done.')],
    ...[ask(b, 'Delete it'), b.command('c1', 'rm src/a.ts', '', { exitCode: 0 })],
    b.turnEnded('Deleted.'),
  ],
  deletedWithItsLines: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('Done.')],
    ...[ask(b, 'Delete it'), changing(b, 'c1', 'rm src/a.ts', change('src/a.ts', 'delete', 0, 9))],
    b.turnEnded('Deleted.'),
  ],
  movedInTheNext: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('Done.')],
    ask(b, 'Rename it'),
    changing(
      ...([b, 'c1', 'git mv src/a.ts src/b.ts'] as const),
      ...[change('src/a.ts', 'delete', 0, 10), change('src/b.ts', 'add', 10, 0)],
    ),
    b.command('c2', 'npx vitest run', passed(), { exitCode: 0 }),
    edit(b, 'e2', 'src/b.ts'),
    b.turnEnded('Renamed.'),
  ],
  movedByItsWords: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('Done.')],
    ...[ask(b, 'Rename it'), b.command('c1', 'mv src/a.ts src/b.ts', '', { exitCode: 0 })],
    b.turnEnded('Renamed.'),
  ],
  madeAndDeleted: (b) => [
    ask(b),
    changing(b, 'c1', 'touch tmp.ts', change('tmp.ts', 'add', 2, 0)),
    b.turnEnded('I have a helper file.'),
    ask(b, 'Take it away'),
    changing(b, 'c2', 'rm tmp.ts', change('tmp.ts', 'delete', 0, 2)),
    b.turnEnded('It is gone.'),
  ],
  deletedAndMadeAgain: (b) => [
    ask(b),
    changing(b, 'c1', 'rm src/a.ts', change('src/a.ts', 'delete', 0, 5)),
    changing(b, 'c2', 'touch src/a.ts', change('src/a.ts', 'add', 2, 0)),
    b.turnEnded('I wrote it again.'),
  ],
  oneFileInBoth: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('Done.')],
    ...[ask(b, 'Once more'), edit(b, 'e2'), edit(b, 'e3', 'src/b.ts'), b.turnEnded('Done.')],
  ],
  runInEach: (b) => [
    ask(b),
    b.command('c1', 'npx vitest run src/a.test.ts', passed(3), { exitCode: 1 }),
    b.turnEnded('Part of it passes.'),
    ask(b, 'And the rest?'),
    b.command('c2', 'npm run lint && npm run typecheck', 'error', { exitCode: 1 }),
    b.turnEnded('It does not.'),
    ask(b, 'Then commit it'),
    b.command('c3', 'git commit -m x', '[main 4f1c2aa] x', { exitCode: 0 }),
    b.turnEnded('Committed.'),
  ],
  beforeTheFirst: (b) => [
    ...[edit(b, 'e1'), b.command('c1', 'npx vitest run', passed(), { exitCode: 0 })],
    ...[ask(b, 'Go on'), edit(b, 'e2', 'src/b.ts'), b.turnEnded('Done.')],
  ],
  withOtherAgents: (b) => [
    ask(b, 'Do it with others'),
    b.subagentStarted('h1', 'general-purpose', 'Repair a'),
    b.subagentStarted('h2', 'general-purpose', 'Repair b'),
    inside('h1', [edit(b, 'e1'), b.command('c1', 'npx vitest run', passed(), { exitCode: 0 })]),
    inside('h2', [edit(b, 'e2', 'src/b.ts')]),
    b.subagentEnded('h1', 'All tests pass.'),
    b.subagentEnded('h2', 'It is repaired.'),
    b.turnEnded('Both are repaired.'),
  ],
} satisfies Record<string, Tell>;

/** How a session stands or ended. */
const ends = {
  onlyOutside: doing((b) => [edit(b, 'e1', '/Users/sam/.zshrc')], 'It is in place.'),
  stopped: (b) => [ask(b), edit(b, 'e1'), b.turnEnded(undefined, 'interrupted')],
  stoppedByItsBudget: (b) => [ask(b), b.turnEnded(undefined, 'interrupted', 'budget_limited')],
  stoppedInARun: (b) => [
    ask(b),
    ending(b, 'c1', 'npx vitest run', { interrupted: true, outputExcerpt: 'RUN' }),
    b.turnEnded(undefined, 'interrupted'),
  ],
  stoppedLater: (b) => [
    ...[ask(b), edit(b, 'e1'), b.turnEnded('The first part is done.')],
    ...[ask(b, 'Now the second'), edit(b, 'e2', 'src/b.ts')],
    b.turnEnded(undefined, 'interrupted'),
  ],
  brokeOff: (b) => [
    ask(b),
    edit(b, 'e1'),
    b.message('One test fails, I repair it.'),
    b.turnEnded(undefined, 'failed', 'API error 529: overloaded'),
  ],
  silent: (b) => [ask(b), b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm test' })],
  unread: (b) => [
    b.turnStarted(`Repair this:\n${'a'.repeat(900)}\n… [21480 chars omitted by Salidium] …\nthat`),
    b.turnEnded('I left\n… [900 chars omitted by Salidium] …\nnothing open.'),
  ],
  withAQuestion: doing((b) => [edit(b, 'e1')], 'It is done. Shall I also delete the old one?'),
  withAPlan: doing((b) => [
    b.plan([
      { id: '1', text: 'Write\nPushed at 11:43.', status: 'pending' },
      { id: '2', text: 'Look', status: 'completed' },
    ]),
  ]),
  refused: doing((b) => [
    b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm test' }),
    b.raw({
      ...{ id: 'f1', kind: 'tool.failed', callId: 'c1', toolName: 'Bash', turnId: 'p1' },
      ...{ errorExcerpt: 'No', cause: 'rejected', interrupted: false },
    }),
  ]),
} satisfies Record<string, Tell>;

export const exampleScenes: Record<string, Tell> = { ...runs, ...later, ...requests, ...ends };
