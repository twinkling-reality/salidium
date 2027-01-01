import type {
  FileChange,
  OtherChange,
  SessionPage,
  StoredEvent,
  StoredEventOf,
  ToolResult,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import {
  LOOKED_AT,
  sessionFrom,
  stateOf,
  type Tell,
  toldOf,
} from '../testing/examplePagesBuilder.ts';
import { copiedCommands, copiedForAgent, recordedLines } from './copied.ts';
import { type Around, moreFiles, moreTurns, pageOf, wholeTurn } from './pageOf.ts';
import { rowGroup, rowOf } from './rowOf.ts';
import { bytesOf } from './size.ts';
import { toldIn } from './told.ts';
import { requestOfStep, wayOf } from './wayOf.ts';
import { wordsIn } from './words.ts';

// Short lists of events, and the page that each one gives. The first event is at 10:30:05.

const say = wordsIn('UTC');
const JUST_NOW = Date.parse('2026-08-16T10:31:00.000Z');
const LATER = '2026-08-16T11:00:00.000Z';
const PASSED = ' Test Files  2 passed (2)\n      Tests  11 passed (11)\n';
const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';

/** For a page out of the state alone. */
const NOTHING_TOLD: Around = { ends: undefined };

const pageFrom = (tell: Tell, around?: Partial<Around>, now?: number): SessionPage =>
  sessionFrom(tell, around, now).page;
/** One request with these steps and an answer. */
const doing =
  (tell: Tell): Tell =>
  (b) => [b.turnStarted('Do it'), ...tell(b), b.turnEnded('It is done.')];
/** The checks of a session with these commands: what each printed, and its exit code. */
const checks = (...commands: Array<[command: string, output?: string, exitCode?: number]>) =>
  sessionFrom(
    doing((b) =>
      commands.map(([command, output = '', exitCode = 0], at) =>
        b.command(`c${at + 1}`, command, output, { exitCode }),
      ),
    ),
  );
const groupOf = ({ row, page }: ReturnType<typeof sessionFrom>) =>
  rowGroup(row, page.last, Date.parse(LATER));
/** A command that began, and one result for it. */
const result = (more: Partial<Extract<ToolResult, { kind: 'command' }>>): ToolResult => ({
  kind: 'command',
  exit: { observation: 'unknown' },
  outputExcerpt: '',
  outputChars: 0,
  truncated: false,
  ...more,
});
const began = (b: EventBuilder, id: string, command: string) =>
  b.toolCalled(id, 'Bash', { kind: 'command', command });
const mark = (n: number) => `\n… [${n} chars omitted by Salidium] …\n`;

describe('the name of a session', () => {
  it('stands only where it says something else than the first request', () => {
    const named = (title: string) =>
      pageFrom((b) => [
        b.raw({ id: 'named', kind: 'session.updated', title }),
        b.turnStarted('Add a limit to the upload'),
      ]).name;
    expect(named('Upload limit')).toBe('Upload limit');
    expect([named('Add a limit…'), named('add a limit to  the upload')]).toEqual([
      undefined,
      undefined,
    ]);
    expect(named('Background (from the session that started this one): The shop…')).toBeUndefined();
  });
});

describe('a command that the program answers itself', () => {
  const work: Tell = (b) => [
    b.turnStarted('Add a limit'),
    b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
    b.turnEnded('The upload stops at 10 MB.'),
  ];
  const soon = Date.parse('2026-08-16T10:32:00.000Z');

  it.each(['/exit', '/model opus', '/clear', '/compact'])(
    'is no request, and leaves the session as it was: %s',
    (typed) => {
      const { page, row } = sessionFrom((b) => [...work(b), b.turnStarted(typed)], {}, soon);
      expect(page).toMatchObject({ state: 'answered', requests: 1, first: 'Add a limit' });
      expect(page.turns.map(({ asked }) => asked?.text)).toEqual(['Add a limit']);
      expect(rowGroup(row, page.last, soon)).toBe('day');
      const before = sessionFrom((b) => [b.turnStarted(typed), ...work(b)]);
      expect(before.page).toMatchObject({ requests: 1, first: 'Add a limit', state: 'answered' });
    },
  );

  it('ends no work: an agent that has not come to an end goes on', () => {
    const page = pageFrom(
      (b) => [b.turnStarted('Add a limit'), b.message('I look.'), b.turnStarted('/model')],
      {},
      soon,
    );
    expect(page).toMatchObject({ state: 'works', requests: 1 });
  });

  it('is a request when the agent answered it, and all there is when nothing else was asked', () => {
    const skill = pageFrom((b) => [...work(b), b.turnStarted('/ship'), b.turnStarted('/help me')]);
    expect(skill.turns.map(({ asked }) => asked?.text)).toEqual(['Add a limit', '/ship']);
    const answered = pageFrom((b) => [
      ...work(b),
      b.turnStarted('/memory'),
      b.turnEnded('I noted it.'),
    ]);
    expect(answered.requests).toBe(2);
    const alone = pageFrom((b) => [b.turnStarted('/model')], {}, soon);
    expect(alone).toMatchObject({ requests: 1, state: 'ended' });
    expect(alone.turns[0]?.asked?.text).toBe('/model');
  });
});

describe('a notice that an older version stored as a request', () => {
  const notice =
    '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>';
  const noticed: Tell = (b) => [
    b.turnStarted(notice),
    b.command('c9', 'npx vitest run', PASSED, { exitCode: 0 }),
    b.turnEnded('The build is through.'),
  ];

  it('belongs to the request before it', () => {
    const page = pageFrom((b) => [
      b.turnStarted('Add a limit'),
      b.turnEnded('I wait for the build.'),
      ...noticed(b),
      ...noticed(b),
    ]);
    expect(page).toMatchObject({ requests: 1, first: 'Add a limit' });
    expect(page.turns[0]?.later.map(({ text }) => text)).toEqual(
      Array(2).fill('The build is through.'),
    );
  });

  it('has no words of a person where nothing stands before it', () => {
    const page = pageFrom((b) => [...noticed(b), ...noticed(b), b.turnStarted('Now the limit')]);
    expect(page).toMatchObject({ requests: 2, first: 'Now the limit' });
    expect(page.turns.map(({ asked }) => asked?.text)).toEqual([undefined, 'Now the limit']);
    // Then it is told by what the agent said.
    expect(pageFrom(noticed)).toMatchObject({ name: 'The build is through.' });
    expect(pageFrom(noticed).first).toBeUndefined();
  });
});

describe('the name of a check', () => {
  it('is that of its program where a long list of settings stands in front of it', () => {
    const settings = Array.from(
      { length: 9 },
      (_, n) => `SETTING_${n}="/tmp/a folder/number ${n}"`,
    );
    const nameOf = (command: string) =>
      pageFrom((b) => [b.turnStarted('Test it'), b.command('c1', command, PASSED, { exitCode: 0 })])
        .facts.runs[0]?.check;
    expect(nameOf(`${settings.join(' ')} npx vitest run`)).toBe('vitest run');
    expect(nameOf('DB=test npx vitest run')).toBe('DB=test vitest run');
  });
});

describe('a finished request', () => {
  const { page, row } = sessionFrom((b) => [
    b.turnStarted('Add a limit to the upload. It should be 10 MB.'),
    b.edit('e1', '/repo/app/src/upload.ts', 3, 1),
    b.command('c1', 'npx vitest run', PASSED, { exitCode: 0, description: 'Run the tests' }),
    b.turnEnded('The upload stops at 10 MB. All 11 tests pass.'),
  ]);

  it('has its words, its answer and its state', () => {
    expect(page).toMatchObject({
      state: 'answered',
      requests: 1,
      first: 'Add a limit to the upload.',
      project: 'app',
      way: { steps: 2 },
      turns: [
        {
          n: 1,
          asked: { text: 'Add a limit to the upload. It should be 10 MB.' },
          answer: { text: 'The upload stops at 10 MB. All 11 tests pass.' },
          later: [],
          did: { steps: 2, more: 0, files: { files: 1, added: 3, removed: 1 } },
        },
      ],
    });
    expect([page.name, page.turns[0]?.end]).toEqual([undefined, undefined]);
  });

  it('has the last run, and says nothing about the files as they are now', () => {
    expect(page.facts).toMatchObject({
      known: 'runs',
      runs: [{ command: 'npx vitest run', end: 'passed', counts: { passed: 11 }, step: 'c1' }],
      after: [{ changed: [], perhaps: [], wrote: [], others: [], pauses: 0 }],
    });
    // Nothing changed or ran behind this run, so the page states it.
    expect(page.facts.after.map(say.held)).toEqual([
      'No later changes are recorded in this session.',
    ]);
    expect([row.run?.end, row.late]).toEqual(['passed', undefined]);
  });
});

describe('what the judges of today say', () => {
  it('leaves open whether a check failed when the judge cannot say it', () => {
    const { state, events } = checks(['npm test; npm run lint', '', 1]);
    const [run] = Object.values(state.verifications);
    if (!run) throw new Error('no run');
    Object.assign(run, {
      outcome: 'unknown',
      caveats: ['failure-not-attributed'],
      others: undefined,
    });
    const page = pageOf({ ...state, verifications: [run] }, Date.parse(LATER), toldIn(events));
    expect(page.facts.runs).toMatchObject([{ end: 'failed', among: [], amongStep: true }]);
    expect(page.facts.runs[0]?.why).toBeUndefined();
    const row = rowOf(page);
    expect(rowGroup(row, page.last, Date.parse(LATER))).toBe('day');
    expect(say.fact(row, page.last ?? '')).toBe(
      `The command failed. The record does not show whether ${page.facts.runs[0]?.check} or another step of it failed.`,
    );
  });

  it('names no model that is none', () => {
    const named = (model: string) =>
      pageFrom((b) => [b.raw({ id: 'm', kind: 'session.updated', model }), b.turnStarted('Do it')])
        .model;
    expect([named('claude-opus-5-6'), named('<synthetic>')]).toEqual([
      'claude-opus-5-6',
      undefined,
    ]);
  });

  it('names the other checks of a command that failed as a whole', () => {
    const all = 'npm run lint && npm run typecheck && npm test';
    const session = checks([all, '', 1]);
    const [run] = session.page.facts.runs;
    expect(run).toMatchObject({
      end: 'failed',
      among: ['npm run typecheck', 'npm test'],
      command: all,
    });
    expect(run?.printed).toBeUndefined();
    expect(groupOf(session)).toBe('red');
    expect(say.fact(session.row, LATER)).toBe(run && say.among(run));
  });

  it('names no check as failed when a step before it may have failed', () => {
    const session = checks(['node scripts/seed.mjs && npm test', '', 1]);
    const [run] = session.page.facts.runs;
    expect(run).toMatchObject({ among: [], command: 'node scripts/seed.mjs && npm test' });
    expect(groupOf(session)).toBe('day');
    expect(session.row.run?.among).toEqual([]);
    // A later change is news, whichever step it was.
    const changed = sessionFrom(
      doing((b) => [
        b.command('c1', 'node scripts/seed.mjs && npm test', '', { exitCode: 1 }),
        b.edit('e1', '/repo/app/src/a.ts', 1, 0),
      ]),
    );
    expect(groupOf(changed)).toBe('behindRun');
  });

  it.each(['cd api', 'export CI=1', 'source .venv/bin/activate', 'mkdir -p out'])(
    'blames the check after `%s`',
    (before) => {
      const session = checks([`${before} && npm test`, '', 1]);
      expect(session.page.facts.runs).toMatchObject([{ end: 'failed', command: 'npm test' }]);
      expect(session.page.facts.runs[0]?.among).toBeUndefined();
      expect(groupOf(session)).toBe('red');
    },
  );

  it('tells a check that is not there from a program that its command lacks', () => {
    expect(
      checks(['npx vitest run', 'sh: vitest: command not found', 127]).page.facts.runs,
    ).toMatchObject([{ end: 'unknown', why: 'absent' }]);
    const command = 'npm run build && npx vitest run';
    expect(checks([command, 'sh: esbuild: command not found', 127]).page.facts.runs).toMatchObject([
      { end: 'unknown', why: 'missing', command },
    ]);
  });

  it('has the whole of a command that is too long for the state, from its event', () => {
    const command = `npx vitest run ${'src/part.test.ts '.repeat(75).trim()}`;
    expect(command.length).toBeGreaterThan(1_200);
    const [run] = checks([command, PASSED]).page.facts.runs;
    expect([run?.command, run?.half]).toEqual([command, undefined]);
  });

  it('shows the end of a long output, and says that it is the end', () => {
    const cases = Array.from({ length: 80 }, (_, n) => ` FAIL  src/a.test.ts > case ${n + 1}\n`);
    const printed = (output: string) =>
      checks(['npx vitest run', output, 1]).page.facts.runs[0]?.printed;
    expect(printed(`${cases.join('')}${FAILED}`)).toMatchObject({
      text: expect.stringMatching(/^ FAIL {2}src\/a\.test\.ts > case \d\d\n/),
      tail: true,
    });
    expect(printed(FAILED)).toEqual({ text: FAILED, more: false });
  });

  it('gives nothing to copy when the event has not all of it either', () => {
    const command = `npx vitest run${' src/a.test.ts'.repeat(90)}${mark(400)}src/b.test.ts`;
    const { page, state } = checks([command, PASSED]);
    expect(page.facts.runs).toMatchObject([{ half: true }]);
    expect(page.facts.runs[0]?.command).toMatch(/src\/a\.test\.ts … src\/b\.test\.ts$/);
    // Without the events only the beginning is known.
    expect(pageOf(state, JUST_NOW, NOTHING_TOLD).facts.runs).toMatchObject([{ half: true }]);
    // Of a check behind that beginning only the name is.
    const behind = checks([`cat > notes.txt <<'E'\n${'note\n'.repeat(300)}E\nnpm test`, PASSED]);
    expect(behind.page.facts.runs[0]).toMatchObject({ command: 'npm test' });
    expect(pageOf(behind.state, JUST_NOW, NOTHING_TOLD).facts.runs).toMatchObject([
      { check: 'npm test', command: 'npm test…', half: true },
    ]);
    // A password is not in the record, so the command cannot run again as it stands here.
    const run = (typed: string) => checks([typed, FAILED, 1]).page.facts.runs[0];
    expect(run('npm test -- --token=[SECRET#1]')).toMatchObject({
      command: 'npm test -- --token=[SECRET#1]',
      half: true,
      printed: { more: false },
    });
    expect(run(`echo ${SUPPRESSED} >> .env && npm test`)).toMatchObject({ command: 'npm test' });
  });

  it('calls the check of a tool a tool, because its name is no command', () => {
    const { page, row } = sessionFrom(
      doing((b) => [
        b.toolCalled('d1', 'mcp__palate__check_design', {
          kind: 'mcp',
          server: 'palate',
          tool: 'check_design',
          argsExcerpt: '{}',
        }),
        b.toolCompleted('d1', 'mcp__palate__check_design', {
          kind: 'generic',
          excerpt: '{"passed": false, "why": "The button is too small"}',
        }),
      ]),
    );
    expect(page.facts.runs).toMatchObject([
      {
        command: 'palate:check_design',
        end: 'failed',
        tool: true,
        printed: { text: expect.stringContaining('too small'), more: false },
      },
    ]);
    expect(row.run?.tool).toBe(true);
  });

  it('counts the other questions that wait', () => {
    const questions = ['Which one?', 'Since when?', 'For whom?'];
    const asks = (list: string[]) =>
      pageFrom(
        (b) => [
          b.turnStarted('Do it'),
          b.toolCalled('q1', 'AskUserQuestion', { kind: 'question', questions: list }),
        ],
        {},
        JUST_NOW,
      ).waits;
    expect(asks(questions)).toMatchObject({ for: 'answer', words: 'Which one?', more: 2 });
    expect(asks(questions.slice(0, 1))?.more).toBeUndefined();
  });

  it('shows what was kept of an output, without the mark that the rest is missing', () => {
    const { page } = checks(['cat .env && npx vitest run', `${SUPPRESSED}\n${FAILED}`, 1]);
    expect(page.facts.runs[0]?.printed).toEqual({ text: FAILED, more: true, withheld: true });
    expect(JSON.stringify(page)).not.toContain(SUPPRESSED);
  });

  it('never shows the mark of an output that was not kept', () => {
    const unread = checks(['cat .env && npm test | tail -5', SUPPRESSED]);
    expect(unread.page.facts.runs).toMatchObject([{ end: 'unknown', why: 'withheld' }]);
    expect(unread.row.run?.why).toBe('withheld');
    const failed = checks(['cat .env && npm test', SUPPRESSED, 1]);
    expect(failed.page.facts.runs[0]?.printed).toEqual({ text: '', more: true, withheld: true });
    for (const { page, row } of [unread, failed])
      expect(JSON.stringify([page, row])).not.toContain(SUPPRESSED);
  });

  it('keeps the report on top when the program of the agent tells something later', () => {
    const tell: Tell = (b) => [
      b.turnStarted('Do it'),
      b.edit('e1', '/repo/app/src/a.ts', 1, 0),
      b.turnEnded('The limit is 10 MB now. The tests still run.'),
      b.turnEnded('The tests have ended: all pass.'),
    ];
    const { page, state } = sessionFrom(tell);
    expect(page.turns).toMatchObject([
      {
        answer: {
          text: 'The limit is 10 MB now. The tests still run.',
          at: page.to && expect.any(String),
        },
        later: [{ text: 'The tests have ended: all pass.' }],
      },
    ]);
    // The state keeps the last words only. That is why the ends come from the events.
    const { turns } = pageOf(state, JUST_NOW, NOTHING_TOLD);
    expect(turns[0]?.answer?.text).toBe('The tests have ended: all pass.');
  });
});

describe('the last commit', () => {
  it('has the files behind it that changed at the same moment, but later', () => {
    const { git } = pageFrom((b) => {
      const start = b.turnStarted('Do it');
      const steps = [
        b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        b.command('c1', 'git commit -m x', '[main 4f1c2aa] x', { exitCode: 0 }),
        b.edit('e2', '/repo/app/src/b.ts', 1, 1),
      ].flat();
      return [start, steps.map((one) => ({ ...one, ts: '2026-08-16T10:30:20.000Z' }))];
    }).facts;
    expect(git).toMatchObject({ commits: 1, last: { sha: '4f1c2aa', changedAfter: 1 } });
  });

  const A = '/repo/app/src/a.ts';
  const COMMIT = 'git commit -am x';
  const behind = (tell: Tell) => {
    const { facts } = pageFrom(doing(tell));
    return [say.behind(facts), say.leftOut(facts)].filter(Boolean).join(' ') || undefined;
  };
  const commits = (b: EventBuilder, more = '') =>
    b.command('c1', `${COMMIT}${more}`, '[main 4f1c2aa] x\n 1 file changed, 1 insertion(+)\n', {
      exitCode: 0,
    });

  it('has behind it also what a later step of the same command changed', () => {
    const makes = (command: string) =>
      behind((b) => [
        b.edit('e1', A, 1, 1),
        began(b, 'c1', command),
        b.toolCompleted(
          'c1',
          'Bash',
          result({
            exit: { code: 0, observation: 'explicit' },
            outputExcerpt: '[main 4f1c2aa] x\n 1 file changed, 1 insertion(+)\n',
            changed: {
              files: [
                {
                  path: '/repo/app/src/z.ts',
                  change: 'add',
                  applied: true,
                  linesAdded: 1,
                  linesRemoved: 0,
                },
              ],
              complete: true,
            },
          }),
        ),
      ]);
    expect(makes(`${COMMIT} && echo "x" > src/z.ts`)).toBe('1 file changed after this commit.');
    // Before it that is a new file which `git commit -a` leaves out.
    expect(makes(`echo "x" > src/z.ts && ${COMMIT}`)).toBe(
      'Changes to 1 file are in no recorded commit of this session: src/z.ts.',
    );
    // Of a file that only its words name nobody knows whether it changed.
    const sed = " && sed -i '' s/a/b/ src/a.ts";
    expect(behind((b) => [b.edit('e1', A, 1, 1), commits(b, sed)])).toBe(
      'Possibly 1 file changed after this commit.',
    );
  });

  it('may have a file behind it that came back from an older one', () => {
    const then = (command: string) =>
      behind((b) => [
        ...[b.edit('e1', A, 1, 1), commits(b)],
        b.command('r1', command, '', { exitCode: 0 }),
      ]);
    for (const older of ['git restore --source=HEAD~1 src/a.ts', 'git checkout HEAD~1 -- src/a.ts'])
      expect(then(older), older).toBe('Possibly 1 file changed after this commit.');
    for (const same of ['git restore src/a.ts', 'git checkout HEAD -- src/a.ts'])
      expect(then(same), same).toBeUndefined();
    // The next commit has it as it came back.
    expect(
      behind((b) => [
        ...[b.edit('e1', A, 1, 1), commits(b)],
        b.command('r1', 'git restore --source=HEAD~1 src/a.ts', '', { exitCode: 0 }),
        b.command('c2', COMMIT, '[main 5a1c2bb] y\n 1 file changed, 1 insertion(+)\n', {
          exitCode: 0,
        }),
      ]),
    ).toBeUndefined();
  });

  it('has behind it only those that its command names behind it', () => {
    const [sedA, sedB] = ["sed -i '' s/a/b/ src/a.ts", "sed -i '' s/a/b/ src/b.ts"];
    expect(
      behind((b) => [
        ...[b.edit('e1', A, 1, 1), b.edit('e2', '/repo/app/src/b.ts', 1, 1)],
        b.command(
          'c1',
          `${sedA} && ${COMMIT} && ${sedB}`,
          '[main 4f1c2aa] x\n 2 files changed, 2 insertions(+)\n',
          { exitCode: 0 },
        ),
      ]),
    ).toBe('Possibly 1 file changed after this commit.');
  });
});

it('tells what the agent said in the order of its times, also of two turns of one request', () => {
  const { turns } = pageFrom((b) => {
    const asked = b.turnStarted('Do it');
    const own = (event: StoredEvent) => ({ ...event, turnId: 'own' });
    const [first, second] = [own(b.turnEnded('One.')), b.turnEnded('Two.')];
    return [asked, own(b.message('One.')), second, { ...first, seq: second.seq + 1 }];
  });
  expect(turns).toMatchObject([{ answer: { text: 'One.' }, later: [{ text: 'Two.' }] }]);
});

describe('a commit or a push that may never have been made', () => {
  type Ran = [command: string, output?: string, exitCode?: number];
  const saidOn = (page: SessionPage) => [say.commits(page), say.pushed(page)];
  const said = (...commands: Ran[]) => saidOn(checks(...commands).page);
  const edited = (tell: Tell) =>
    say.commits(pageFrom(doing((b) => [b.edit('e1', '/repo/app/a.ts', 1, 1), ...tell(b)])));
  const UNSURE = 'The record does not show whether the commit at 10:30 was made.';

  it('is neither told nor denied where the end of the command hides it', () => {
    expect(
      edited((b) => [b.command('c1', 'git commit -qm x; git status --short', ' M a.ts')]),
    ).toBe(UNSURE);
    expect(said(['git commit -qm x || true'])).toEqual([UNSURE, undefined]);
    expect(said(['git push -q; git status'])).toEqual([
      undefined,
      'The record does not show whether the push at 10:30 went through.',
    ]);
    const twice: Ran[] = [['git commit -qm x; ls'], ['git commit -qm y; ls']];
    expect(said(...twice)[0]).toBe(
      'The record does not show whether 2 commits were made, the last at 10:30.',
    );
  });

  it('is told by the own line of Git, however the command ended', () => {
    const [made, sent] = ['[main 4f1c2aa] x\n 1 file changed', '   1a2b3c4..4f1c2aa  main -> main'];
    expect(said(['git commit -m x; git status', made])[0]).toBe(
      'Commit 4f1c2aa on branch main, 10:30.',
    );
    expect(said(['git commit -m x && npm test', `${made}\n${FAILED}`, 1])[0]).toBe(
      'Commit 4f1c2aa on branch main, 10:30.',
    );
    expect(said(['git push | tail -1', sent])[1]).toBe('Pushed branch main at 10:30.');
    // A fetch prints the same, with the name of the other side before the branch.
    const fetched = '   1a2b3c4..4f1c2aa  main       -> origin/main';
    expect(said(['git pull; git push -q; ls', fetched])[1]).toContain('does not show whether');
  });

  it('is open when a step behind it may have failed instead', () => {
    expect(said(['git commit -qm x && npm test', FAILED, 1])[0]).toBe(UNSURE);
    expect(said(['npm test && git commit -qm x', FAILED, 1])[0]).toBeUndefined();
    expect(said(['git push', ' ! [rejected]  main -> main (fetch first)', 1])[1]).toBeUndefined();
  });

  const REFUSED = " ! [rejected]  main -> main\nerror: failed to push some refs to '../r.git'";

  it('was not made where Git itself says so', () => {
    const none = 'No commit is recorded in this session.';
    for (const output of ['nothing to commit, working tree clean', 'fatal: not a git repository'])
      expect(edited((b) => [b.command('c1', 'git commit -m x; ls', output)])).toBe(none);
    expect(said(['git push; ls', REFUSED])[1]).toBeUndefined();
    // Of a push that was refused the last lines are often all that is kept.
    const hints = [
      "hint: 'git pull' before pushing again.",
      "hint: See the 'Note about fast-forwards' in 'git push --help' for details.",
    ];
    expect(said(['git push 2>&1 | tail -2', hints.join('\n')])[1]).toBeUndefined();
  });

  it('is not denied by the error of another step', () => {
    expect(said(['git commit -qm x; git push', REFUSED, 1])).toEqual([UNSURE, undefined]);
    expect(said(['git commit -qm x; cargo build', 'error: could not compile `a`', 1])[0]).toBe(
      UNSURE,
    );
    expect(said(['git push -q; cargo build', 'error: could not compile `a`', 1])[1]).toContain(
      'does not show whether',
    );
  });

  it('is told as soon as the end of a command in the background is known', () => {
    const ran = (...ends: Array<Parameters<typeof result>[0]>) =>
      saidOn(
        pageFrom(
          doing((b) => [
            began(b, 'c1', 'git commit -qm x && git push -q'),
            ...ends.map((end) => b.toolCompleted('c1', 'Bash', result(end))),
          ]),
        ),
      );
    expect(ran({ background: true })).toEqual([UNSURE, expect.stringContaining('whether')]);
    const over = { exit: { code: 0, observation: 'explicit' } } as const;
    expect(ran({ background: true }, over)).toEqual(['A commit, 10:30.', 'Pushed at 10:30.']);
  });

  it('is open for a command without an end, once no agent is at it any more', () => {
    const open: Tell = (b) => [
      b.turnStarted('Do it'),
      began(b, 'c1', 'git commit -qm x && git push -q'),
    ];
    const isAt = (page: SessionPage) => [page.state, ...saidOn(page)];
    expect(isAt(pageFrom(open, {}, Date.parse('2026-08-16T10:32:00.000Z')))).toEqual([
      'works',
      undefined,
      undefined,
    ]);
    expect(isAt(pageFrom((b) => [...open(b), b.sessionEnded()]))).toEqual([
      'ended',
      UNSURE,
      'The record does not show whether the push at 10:30 went through.',
    ]);
  });

  it('is open for a command from before the last start of the program, also while the agent works', () => {
    const again = (b: EventBuilder) => {
      const event = { ...b.sessionStarted(), id: 'again', reason: 'resume' };
      return { ...event, ts: '2026-08-16T10:30:59.000Z' };
    };
    const isAt = (tell: Tell) => {
      const page = pageFrom(tell, {}, Date.parse('2026-08-16T10:32:00.000Z'));
      return [page.state, ...saidOn(page)];
    };
    const open = [
      'works',
      UNSURE,
      'The record does not show whether the push at 10:30 went through.',
    ];
    const both = 'git commit -qm x && git push -q';
    // The next request is not in the record yet.
    expect(isAt((b) => [b.turnStarted('Do it'), began(b, 'c1', both), again(b)])).toEqual(open);
    // The call of a helper does not end with the next request.
    expect(
      isAt((b) => [
        b.turnStarted('Do it'),
        b.subagentStarted('h1', 'worker', 'Raise it'),
        { ...began(b, 'c1', both), agentId: 'h1' },
        again(b),
        { ...b.turnStarted('Go on'), ts: '2026-08-16T10:31:00.000Z' },
      ]),
    ).toEqual(open);
  });

  it('stands before the last commit that is known, and not after a later push', () => {
    const all = said(
      ['git commit -qm x; git push -q; ls'],
      ['git commit -m y && git push', '[main 4f1c2aa] y'],
    );
    expect(all).toEqual([`${UNSURE} Commit 4f1c2aa on branch main, 10:30.`, 'Pushed at 10:30.']);
  });

  it('is open for a command that was stopped, and none for one that was refused', () => {
    const ended = (cause: 'interrupted' | 'rejected') => (b: EventBuilder) => [
      began(b, 'c1', 'npm test && git commit -qm x'),
      { ...b.toolFailed('c1', 'Bash', '', undefined, true), cause },
    ];
    expect(edited(ended('interrupted'))).toBe(UNSURE);
    expect(edited(ended('rejected'))).toBe('No commit is recorded in this session.');
  });
});

describe('a commit or a push that is not of the branch or the folder of the page', () => {
  const exit = { code: 0, observation: 'explicit' } as const;
  const ran = (command: string, output = '', cwd?: string) => ({ command, output, cwd });
  type Told = Array<string | ReturnType<typeof ran>>;
  /** A text alone is the branch that the record names next. */
  const after = (...told: Told) =>
    doing((b) => [
      b.edit('e1', '/repo/app/a.ts', 1, 1),
      ...told.flatMap((one, index) => {
        if (typeof one === 'string')
          return [b.raw({ id: `b${index}`, kind: 'session.updated', gitBranch: one })];
        const { output, ...input } = one;
        return [
          b.toolCalled(`c${index}`, 'Bash', { kind: 'command', ...input }),
          b.toolCompleted(`c${index}`, 'Bash', result({ exit, outputExcerpt: output })),
        ];
      }),
    ]);
  /** The line about Git after these commands. */
  const line = (...told: Told) => {
    const page = pageFrom(after(...told));
    return [say.branch, say.commits, say.pushed].flatMap((tell) => tell(page) ?? []).join(' ');
  };
  const commit = (name: string, id = '4f1c2aa') => ran('git commit -m x', `[${name} ${id}] x`);
  const push = (name: string) => ran('git push', `   1a2b3c4..4f1c2aa  ${name} -> ${name}`);
  const quiet = 'git commit -qm x';

  it('has its own branch beside it', () => {
    expect(line('main', commit('main'), push('main'))).toBe(
      'Branch main. Commit 4f1c2aa, 10:30. Pushed at 10:30.',
    );
    expect(line('main', 'fix', commit('fix'), push('fix'), 'main')).toBe(
      'Most recently on branch main. Commit 4f1c2aa on branch fix, 10:30. Pushed branch fix at 10:30.',
    );
    expect(line('main', commit('main', '1a2b3c4'), commit('fix'))).toBe(
      'Branch main. 2 commits, the last 4f1c2aa on branch fix, 10:30.',
    );
    expect(line('main', push('main'), ran('git push -q; ls'))).toMatch(
      / Pushed at 10:30\. The record does not show whether the push at 10:30 went through\.$/,
    );
    // Of no branch that is known, the last one counts.
    expect(line(ran('git push -q'), push('next'))).toMatch(/ Pushed branch next at 10:30\.$/);
    // This one was pushed too, whatever came after it.
    expect(line('main', push('main'), push('fix'))).toMatch(/ Pushed at 10:30\.$/);
  });

  it('is on no branch for certain when it was made quietly and there were several', () => {
    expect(line('fix', ran(quiet), 'main')).toBe('Most recently on branch main. A commit, 10:30.');
  });

  it('belongs to the folder in which it was made', () => {
    const depot = ran('cd ../depot && git commit -m x && git push -q', '[main 7654321] x');
    expect(line('main', depot)).toBe(
      'Branch main. Commit 7654321 in another folder, “depot”, 10:30.',
    );
    expect(line('main', commit('main'), depot, push('main'))).toBe(
      'Branch main. Commit 7654321 in another folder, “depot”, 10:30. Commit 4f1c2aa, 10:30. Pushed at 10:30.',
    );
    expect(line('main', depot, depot)).toBe(
      'Branch main. 2 commits in another folder, “depot”, the last at 10:30.',
    );
    const worktree = ran(quiet, '', '/repo/app/.claude/worktrees/apart');
    expect(line('main', depot, worktree)).toBe(
      'Branch main. 2 commits in other folders, the last in “apart” at 10:30.',
    );
  });

  it('is of the page where the files of the page lie, also in another working tree', () => {
    const fix = '/repo/app/.claude/worktrees/fix';
    const told = (cwd: string, ...then: Tell[]) => {
      const page = pageFrom((b) => [
        ...doing((b) => [b.edit('e1', `${fix}/a.ts`, 1, 1)])(b),
        b.toolCalled('c1', 'Bash', { kind: 'command', command: `${quiet} && git push -q`, cwd }),
        b.toolCompleted('c1', 'Bash', result({ exit, outputExcerpt: '' })),
        ...then.flatMap((tell) => tell(b)),
      ]);
      return [say.commits(page), say.behind(page.facts), say.pushed(page)];
    };
    const again: Tell = (b) => [b.edit('e2', `${fix}/b.ts`, 1, 1)];
    expect(told(fix, again)).toEqual([
      'A commit in another folder, “fix”, 10:30.',
      '1 file changed after this commit.',
      'Pushed at 10:30.',
    ]);
    // One in the folder of the session holds nothing of those files, and so is not held against them.
    expect(told('/repo/app', again)).toEqual([
      'A commit in the folder of the session, 10:30.',
      undefined,
      undefined,
    ]);
  });

  it('has its folder beside it at an earlier request too', () => {
    const depot = ran(`cd ../depot && ${quiet}`);
    const told = after('main', commit('main'), depot);
    const { turns } = pageFrom((b) => [...told(b), b.turnStarted('And?')]);
    expect(turns[0]?.did.commits.map((one) => say.commit(one, say.shownOver(turns[0])))).toEqual([
      'Commit 4f1c2aa, 10:30.',
      'A commit in another folder, “depot”, 10:30.',
    ]);
  });

  it('is in no known folder when the command does not tell which', () => {
    expect(line('main', ran(`cd "$(mktemp -d)" && git init -q && ${quiet}`))).toBe(
      'Branch main. A commit in a folder that is not recorded, 10:30.',
    );
  });

  it('is of the project in every folder of it and above it', () => {
    for (const folder of ['/repo/app/src', '/repo'])
      expect(line('main', ran(quiet, '', folder))).toBe('Branch main. A commit, 10:30.');
  });

  it('is of the project beside the folder of the session when both lie in one repository', () => {
    const core = after('main', ran(quiet, '', '/repo/core'));
    const snapshot = { id: 'g', kind: 'git.snapshot', repoRoot: '/repo' } as const;
    expect(say.commits(pageFrom(core))).toBe('A commit in another folder, “core”, 10:30.');
    const known = pageFrom((b) => [b.raw(snapshot), ...core(b)]);
    expect(say.commits(known)).toBe('A commit, 10:30.');
  });
});

describe('a check that did not run', () => {
  const calls = (b: EventBuilder) => [
    b.edit('e1', '/repo/app/a.ts', 1, 1),
    b.command('c0', 'ls', '', { exitCode: 0 }),
    b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npx vitest run' }, 'Run the tests'),
  ];
  const refused = (cause: 'rejected' | 'denied', more: { byHook?: true } = {}) =>
    sessionFrom(
      doing((b) => [
        ...calls(b),
        b.raw({
          id: 'f1',
          kind: 'tool.failed',
          callId: 'c1',
          toolName: 'Bash',
          errorExcerpt: 'No',
          cause,
          ...more,
          interrupted: false,
          turnId: 'p1',
        }),
      ]),
    );

  it.each(['rejected', 'denied'] as const)('did not start when it was %s', (cause) => {
    const session = refused(cause);
    expect(session.page.facts).toMatchObject({ known: 'refused', runs: [], started: [] });
    expect(say.none(session.page.facts)).toBe('A check was not permitted. None has run.');
    expect(session.row.started).toBeUndefined();
    expect(say.fact(session.row, LATER)).toBe('A check was not permitted. None has run.');
  });

  it('says that a hook blocked it, and nobody else', () => {
    const { page, row } = refused('denied', { byHook: true });
    expect(page.facts).toMatchObject({ known: 'blocked', runs: [], started: [] });
    const text = 'A check was blocked by a hook. None has run.';
    expect([say.none(page.facts), say.fact(row, LATER)]).toEqual([text, text]);
  });

  it('waits when it needs a permission', () => {
    const { page, row } = sessionFrom(
      (b) => [b.turnStarted('Do it'), ...calls(b), b.permission('Bash', 'Run the tests')],
      {},
      JUST_NOW,
    );
    expect(page).toMatchObject({ state: 'waits', facts: { known: 'waits', started: [] } });
    expect(say.fact(row, LATER)).toBe('A check is waiting for your permission. None has run yet.');
  });

  it('has the command that waits, up to a limit', () => {
    const waits = (command: string) =>
      pageFrom(
        (b) => [
          b.turnStarted('Do it'),
          b.toolCalled('c1', 'Bash', { kind: 'command', command }, 'Echo it'),
          b.permission('Bash', 'Echo it'),
        ],
        {},
        JUST_NOW,
      ).waits;
    expect(waits('echo it')).toMatchObject({ command: 'echo it' });
    const short = `echo ${'a'.repeat(3_995)}`;
    expect(waits(short)).toMatchObject({ command: short });
    expect(waits(short)).not.toHaveProperty('left');
    // What it does at last is what somebody has to see before the yes.
    const long = `cat > notes.txt <<'E'\n${'one more note\n'.repeat(500)}E\nrm -rf ~/Documents`;
    const { command = '', left } = waits(long) ?? {};
    const [start = '', dots, end = ''] = command.split(/\n(…)\n/);
    expect([dots, left]).toEqual(['…', long.length - start.length - end.length]);
    expect([long.startsWith(start), long.endsWith(end)]).toEqual([true, true]);
    expect([start.length, end.length]).toEqual([3_000, 1_000]);
    expect(command).toMatch(/\nrm -rf ~\/Documents$/);
    // Half of a sign is none.
    const signs = waits(`echo a${'😀'.repeat(3_000)}`)?.command ?? '';
    expect(signs.isWellFormed()).toBe(true);
  });

  it('is not named when one ran', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.command('c9', 'npm run lint', '', { exitCode: 0 }),
      ...calls(b),
      b.permission('Bash', 'Run the tests'),
    ]);
    expect(page.facts).toMatchObject({ known: 'runs', runs: [{ step: 'c9' }] });
  });
});

describe('the last run of each check', () => {
  it('is the last one, and an earlier failure of the same check is gone', () => {
    const { runs } = pageFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
        b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        b.command('c2', 'npx vitest run', PASSED, { exitCode: 0 }),
      ]),
    ).facts;
    expect(runs).toMatchObject([{ end: 'passed', step: 'c2' }]);
  });

  it('puts what failed first, with its numbers and what was printed', () => {
    const { runs } = checks(['npx vitest run', FAILED, 1], ['npx tsc --noEmit']).page.facts;
    expect(runs).toMatchObject([
      { end: 'failed', counts: { passed: 9, failed: 2 }, printed: { more: false } },
      { end: 'passed', step: 'c2' },
    ]);
    expect(runs[0]?.printed?.text).toContain('2 failed');
  });

  it('puts a failure of which nobody knows the check behind a clear one', () => {
    const { runs } = checks(
      ['npx tsc --noEmit', 'src/a.ts(1,1): error TS2322', 2],
      ['node scripts/seed.mjs && npm test', '', 1],
    ).page.facts;
    expect(runs.map(({ step }) => step)).toEqual(['c1', 'c2']);
  });

  it('says that a printed text is not of the check alone', () => {
    const more = (command: string) =>
      checks([command, FAILED, 1]).page.facts.runs[0]?.printed?.more;
    expect(more('npx vitest run')).toBe(false);
    expect(more('npx vitest run 2>&1 | tail -20')).toBe(false);
    expect(more('node seed.mjs && npx vitest run')).toBe(true);
    expect(more('npx vitest run; npx tsc --noEmit')).toBe(true);
  });

  it('counts a run whose result nobody could read as a run', () => {
    const { page, row } = checks(['npm test | tail -1', 'Done in 4.2s.']);
    const why = 'exit-hidden';
    expect(page.facts).toMatchObject({ known: 'runs', runs: [{ end: 'unknown', why }] });
    expect(row).toMatchObject({ known: 'runs', run: { why } });
  });

  it('keeps a known result when later tries have none, and names the last reason', () => {
    const { page, row } = sessionFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
        ...['c2', 'c3'].flatMap((id) => [
          began(b, id, 'npx vitest run'),
          b.toolCompleted(id, 'Bash', result({ timedOut: true })),
        ]),
      ]),
    );
    expect(page.facts.runs).toMatchObject([
      { end: 'passed', step: 'c1', again: { times: 2, why: 'timeout' } },
    ]);
    expect(row.run).toMatchObject({ end: 'passed', counts: { passed: 11 } });
  });

  it('keeps a known result when a later try broke off after it had printed numbers', () => {
    const { page, row } = sessionFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
        b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        began(b, 'c2', 'npx vitest run'),
        b.toolCompleted('c2', 'Bash', result({ timedOut: true, outputExcerpt: PASSED })),
      ]),
    );
    expect(page.facts.runs).toMatchObject([
      {
        end: 'failed',
        step: 'c1',
        again: { times: 1, why: 'timeout', counts: { passed: 11 } },
      },
    ]);
    expect(rowGroup(row, page.last, Date.parse(LATER))).toBe('red');
    expect(say.fact(row, LATER)).toBe(
      '9\u00a0passed, 2\u00a0failed. The result of a later run is uncertain.',
    );
    // Alone it has its numbers, and the reason why they may not be all.
    const [alone] = pageFrom(
      doing((b) => [
        began(b, 'c2', 'npx vitest run'),
        b.toolCompleted('c2', 'Bash', result({ timedOut: true, outputExcerpt: PASSED })),
      ]),
    ).facts.runs;
    expect(alone).toMatchObject({ end: 'unknown', counts: { passed: 11 }, why: 'timeout' });
  });

  it('puts a file that changed before a try without a result behind the last finished run', () => {
    const session = sessionFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
        b.edit('e1', '/repo/app/src/cart.ts', 1, 1),
        began(b, 'c2', 'npx vitest run'),
        b.toolCompleted('c2', 'Bash', result({ timedOut: true })),
      ]),
    );
    expect(groupOf(session)).toBe('behindRun');
    expect(say.fact(session.row, LATER)).toBe('11\u00a0passed. A later run has no result.');
    expect(say.changedAfter(session.row)).toBe(
      'cart.ts changed after the last completed vitest run',
    );
    // The list of the changed files names the same ones as the box of that run.
    expect(session.page.facts.after[0]?.changed).toMatchObject([{ path: 'src/cart.ts' }]);
    expect(session.page.files.list.map(say.late)).toEqual([
      'Changed after the last completed vitest run',
    ]);
  });

  it('takes a larger run without a result for no other try of a smaller one', () => {
    const { runs } = pageFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run src/a.test.ts', FAILED, { exitCode: 1 }),
        began(b, 'c2', 'npx vitest run'),
        b.toolCompleted('c2', 'Bash', result({ timedOut: true })),
      ]),
    ).facts;
    expect(runs).toMatchObject([
      { end: 'failed', step: 'c1' },
      { end: 'unknown', step: 'c2', why: 'timeout' },
    ]);
    expect(runs[0]?.again).toBeUndefined();
  });

  it('settles a failed command of several checks when each of them ran again', () => {
    const both = 'npm run lint && npm test';
    const failed: [string, string, number] = [both, 'assertion failed: total is 3', 1];
    const runsOf = (...later: Array<[string, string?, number?]>) =>
      checks(failed, ...later).page.facts.runs.map(({ command, end }) => [command, end]);
    expect(runsOf(['npm run lint'])).toEqual([
      [both, 'failed'],
      ['npm run lint', 'passed'],
    ]);
    expect(groupOf(checks(failed, ['npm run lint']))).toBe('red');
    expect(runsOf(['npm run lint'], ['npm test', PASSED])).toEqual([
      ['npm test', 'passed'],
      ['npm run lint', 'passed'],
    ]);
    expect(runsOf([both, PASSED])).toEqual([
      ['npm test', 'passed'],
      ['npm run lint', 'passed'],
    ]);
    // The same command that failed in the same way stands once.
    expect(checks(failed, failed).page.facts.runs).toMatchObject([{ step: 'c2', command: both }]);
  });

  it('does not blame a check when a step behind it may have failed', () => {
    const { page, row } = checks([
      'npx tsc --noEmit && git push',
      ' ! [rejected]  main -> main',
      1,
    ]);
    const [run] = page.facts.runs;
    expect(run).toMatchObject({ end: 'failed', among: [], amongStep: true });
    expect(run && say.among(run)).toBe(
      'The command failed. The record does not show whether tsc --noEmit or another step of it failed.',
    );
    expect(rowGroup(row, page.last, Date.parse(LATER))).toBe('day');
    // What stands before a check that passed has passed.
    const after = checks(['npx vitest run && npm run lint', PASSED, 1]).page.facts.runs;
    expect(after.map(({ check, end, among }) => [check, end, among])).toEqual([
      ['npm run lint', 'failed', undefined],
      ['vitest run', 'passed', undefined],
    ]);
  });

  it.each([
    ['npx vitest run', 'check', 'red'],
    ['cd api && npx vitest run', 'check', 'red'],
    ['npm run build:css && npx vitest run', 'check', 'red'],
    ['npx vitest run && npm run deploy', 'command', 'day'],
    ['npx vitest run && ./deploy.sh staging', 'command', 'day'],
    ['npx vitest run || exit 1', 'check', 'red'],
  ])('knows whose error it is when all printed tests passed: %s', (command, broke, group) => {
    const session = checks([command, PASSED, 1]);
    const run = session.page.facts.runs.at(-1);
    expect(run).toMatchObject({ end: 'passed', counts: { passed: 11 }, broke });
    expect(session.row.run?.broke).toBe(broke);
    expect(groupOf(session)).toBe(group);
    expect(say.fact(session.row, LATER)).toMatch(
      /^11\u00a0passed.*, but the command reported an error(?:\.|$)/,
    );
    // With a second step that may have failed all of the command stands there.
    if (broke === 'command') expect(run?.command).toBe(command);
  });

  it.each([
    ['npm test && git push', "error: failed to push some refs to 'origin'"],
    ['pytest -q && python3 manage.py migrate', 'django.db.utils.OperationalError: refused'],
    ['npx vitest run; node scripts/sync.mjs', 'Error: no database'],
  ])('tells of the error of a command whose tests passed: %s', (command, error) => {
    const printed = command.startsWith('pytest') ? '11 passed in 0.12s\n' : PASSED;
    const session = checks([command, printed + error, 1]);
    expect(session.page.facts.runs).toMatchObject([
      { end: 'unknown', counts: { passed: 11 }, broke: 'command', command },
    ]);
    expect(groupOf(session)).toBe('day');
    expect(say.fact(session.row, LATER)).toMatch(
      /^11\u00a0passed, but the command reported an error\. The /,
    );
    // Go prints no number, and then nobody can tell more than that the command failed.
    const go = checks(['go test ./... && docker build .', `ok  \tshop/pay\t0.31s\n${error}`, 1]);
    expect(say.fact(go.row, LATER)).toBe(
      'The command failed. The record does not show whether go test ./... or another step of it failed.',
    );
  });

  it('does not call a session failed for numbers that another step may have printed', () => {
    const failed = '      Tests  1 failed | 10 passed (11)\n';
    const session = checks(['npm test; cat last.log', failed]);
    expect(session.page.facts.runs).toMatchObject([
      { end: 'unknown', counts: { failed: 1 }, why: 'result-shared' },
    ]);
    expect(groupOf(session)).toBe('day');
  });

  it('puts a check that ended with an error before others that passed later', () => {
    const later = '  5 passed (3.2s)\n';
    const { runs } = checks(['npx vitest run', PASSED, 1], ['npx playwright test', later]).page
      .facts;
    expect(runs.map(({ step }) => step)).toEqual(['c1', 'c2']);
  });

  // A pattern or a script of the project may take all tests, and nothing records which there are.
  it.each([
    'npx vitest run src/a.test.ts',
    'npx vitest run "src/**/*.test.ts"',
    'npm run test:unit',
    'bash scripts/test.sh',
  ])(
    'says that a run may have covered only a part of the tests, also in the list: %s',
    (command) => {
      const { page, row } = checks([command, PASSED]);
      const [run] = page.facts.runs;
      expect(run && say.notes(page, run)).toEqual([
        'This run may have covered only a part of the tests.',
      ]);
      expect(say.fact(row, LATER)).toBe('11\u00a0passed (possibly partial)');
    },
  );

  it.each(['npx vitest run', 'npm test', 'npm run test:ci'])(
    'says nothing of a part when the command is one for all tests: %s',
    (command) => {
      const { page, row } = checks([command, PASSED]);
      const [run] = page.facts.runs;
      expect(run && say.notes(page, run)).toEqual([]);
      expect(say.fact(row, LATER)).toBe('11\u00a0passed');
    },
  );

  it('knows each run of a command that checks two folders', () => {
    const passed = (n: number) => ` Test Files  1 passed (1)\n      Tests  ${n} passed (${n})\n`;
    const command = 'cd packages/a && npx vitest run && cd ../b && npx vitest run';
    const { runs } = checks([command, `${passed(3)}${passed(5)}`]).page.facts;
    expect(
      runs.map(({ command, where, counts }) => [command, where?.name, counts?.passed]),
    ).toEqual([
      ['npx vitest run', 'packages/a', 3],
      ['npx vitest run', 'packages/b', 5],
    ]);
    // What the second one printed stands behind the output of the first.
    const failed = checks([command, `${passed(3)}${FAILED}`, 1]).page.facts.runs[0];
    expect(failed).toMatchObject({ where: { name: 'packages/b' }, printed: { more: true } });
  });

  it('knows no result of tests that were all left out', () => {
    const { runs } = checks(['npx vitest run', '      Tests  3 skipped (3)\n']).page.facts;
    expect(runs).toMatchObject([{ end: 'unknown', counts: { skipped: 3 }, why: 'empty' }]);
    expect(runs[0] && say.notes(checks(['ls']).page, runs[0])).toEqual(['No tests ran.']);
  });

  it('does not call it broken off when only the end of a run is not recorded', () => {
    const run = pageFrom(
      doing((b) => [began(b, 'c1', 'npm test'), b.toolCompleted('c1', 'Bash', result({}))]),
    ).facts.runs[0];
    expect(run?.why).toBe('no-end');
  });

  it('tells the reasons for a missing result apart', () => {
    const why = (more: Parameters<typeof result>[0]) =>
      pageFrom(
        doing((b) => [began(b, 'c1', 'npm test'), b.toolCompleted('c1', 'Bash', result(more))]),
      ).facts.runs[0]?.why;
    const code = { code: 0, observation: 'explicit' as const };
    expect(why({ timedOut: true })).toBe('timeout');
    expect(why({ interrupted: true })).toBe('broken');
    expect(why({ exit: code, outputExcerpt: 'No test files found, exiting with code 0' })).toBe(
      'empty',
    );
  });

  it('says of a stopped check that it was perhaps refused, unless the hooks tell otherwise', () => {
    /** A record of a stopped call that reads the same for one that was refused. */
    const why = (hooked: boolean, ...asked: string[]) =>
      pageFrom(
        doing((b) => {
          const call = b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm test' }, 'Test');
          const source = { provider: 'claude-code', channel: 'hook' } as const;
          const requests = asked.map((title) => b.permission('Bash', title));
          const end = { ...b.toolFailed('c1', 'Bash', '', undefined, true), maybeRefused: true };
          return [hooked ? { ...call, source } : call, ...requests, end as StoredEvent];
        }),
      ).facts.runs[0]?.why;
    expect(why(false)).toBe('maybe-refused');
    expect(why(true)).toBe('broken');
    expect(why(true, 'Test')).toBe('maybe-refused');
    // A hook of the person can change the words of a call before anybody is asked.
    expect(why(true, 'Test, as a hook has changed it')).toBe('maybe-refused');
  });

  it('counts what a command did behind a check that came to its end before it was stopped', () => {
    const afterOf = (outputExcerpt: string) =>
      pageFrom(
        doing((b) => [
          began(b, 'c1', 'npx vitest run; jq .tax config/all.json > config/tax.json'),
          b.toolCompleted('c1', 'Bash', result({ interrupted: true, outputExcerpt })),
        ]),
      ).facts.after[0]?.perhaps;
    expect(afterOf(PASSED)).toEqual(['config/tax.json']);
    expect(afterOf('')).toEqual([]);
  });

  it('does not say that a run was broken off when two records contradict each other', () => {
    const { facts } = pageFrom(
      doing((b) => [
        began(b, 'c1', 'npm test'),
        b.toolCompleted('c1', 'Bash', result({ exit: { code: 0, observation: 'explicit' } })),
        b.toolCompleted('c1', 'Bash', result({ exit: { code: 1, observation: 'explicit' } }), true),
      ]),
    );
    expect(facts.runs).toMatchObject([{ end: 'unknown', why: 'unread', conflict: true }]);
  });

  it('shows runs of one kind that cannot be told apart as one, until each ran again', () => {
    const both = 'npx vitest run src/a.test.ts && npx vitest run src/b.test.ts';
    const [run, ...others] = checks([both, FAILED, 1]).page.facts.runs;
    expect([run?.command, others]).toEqual([both, []]);
    const again = checks(
      [both, FAILED, 1],
      ['npx vitest run src/a.test.ts', PASSED],
      ['npx vitest run src/b.test.ts', PASSED],
    ).page.facts.runs;
    expect(again.map(({ step }) => step)).toEqual(['c3', 'c2']);
  });

  it('has the piece of the command that is the check, as it was typed', () => {
    const typed = (command: string, output = PASSED) =>
      checks([command, output]).page.facts.runs.map((run) => run.command);
    expect(typed('cd api && npx vitest run src/a.test.ts 2>&1 | tail -5')).toEqual([
      'npx vitest run src/a.test.ts',
    ]);
    expect(typed('npm run lint && npm test', '')).toEqual(['npm test', 'npm run lint']);
    expect(typed('npx vitest run -t "the first one"')).toEqual([
      'npx vitest run -t "the first one"',
    ]);
  });
});

describe('after the last run', () => {
  const tell = doing((b) => [
    b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
    b.edit('e1', '/repo/app/src/tax.ts', 1, 1),
    b.edit('e2', '/repo/app/README.md', 2, 0),
  ]);

  it('names what changed, at the run and at the file', () => {
    const { page, row } = sessionFrom(tell);
    const [run] = page.facts.runs;
    expect(page.facts.after[run?.after ?? -1]?.changed).toMatchObject([
      { path: 'src/tax.ts', kind: 'code' },
      { path: 'README.md', kind: 'text' },
    ]);
    expect(page.files.list.map((file) => file.late)).toEqual([run?.check, run?.check]);
    expect(row.late).toMatchObject({
      names: [
        { name: 'tax.ts', kind: 'code' },
        { name: 'README.md', kind: 'text' },
      ],
      more: 0,
    });
  });

  it('is recorded only since the end of the pause in which the session began', () => {
    const says = (tell: Tell, pauses: Around['pauses'] = []) => {
      const later: Tell = (b) => [
        b.sessionStarted(),
        ...tell(b).map((event) => ({ ...event, ts: LATER })),
      ];
      return say.recorded(pageFrom(later, { pauses }, Date.parse(LATER) + 60_000));
    };
    const works: Tell = (b) => [b.turnStarted('Do it')];
    const over = doing(() => []);
    const pause = { from: '2026-08-16T10:20:00.000Z', to: '2026-08-16T10:55:00.000Z' };
    expect(says(over)).toBe('Recorded by Salidium, 10:30 to 11:00');
    expect(says(over, [pause])).toBe('Recorded by Salidium, 10:55 to 11:00');
    expect(says(works, [pause])).toBe('Recorded by Salidium since 10:55');
    // One that came later has its own line.
    const inside = { ...pause, from: '2026-08-16T10:40:00.000Z' };
    expect(says(over, [inside])).toBe('Recorded by Salidium, 10:30 to 11:00');
  });

  it('says nothing of a time in which it may have been paused, and does not count on it', () => {
    const ran = doing((b) => [b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 })]);
    const of = (around: Partial<Around>) => {
      const page = pageFrom(ran, around);
      const after = page.facts.after.map((one) => say.held({ ...one, held: 'record' }));
      return [say.recorded(page), page.facts.pauses, after];
    };
    const held = 'No later changes are recorded in this session.';
    const around = { from: '2026-08-16T10:00:00.000Z', to: '2026-08-16T10:50:00.000Z' };
    const [recorded] = of({});
    expect(of({})).toEqual([recorded, [], [held]]);
    expect(of({ perhapsPaused: [around] })).toEqual([recorded, [], [undefined]]);
  });

  it('takes in what the daemon knows of other sessions, of pauses and of what it left out', () => {
    const others = [
      { path: 'src/tax.ts', at: LATER, session: 'x', tree: 'same' as const },
      { path: 'src/old.ts', at: '2026-08-16T10:00:00.000Z', session: 'x', tree: 'same' as const },
    ];
    const pauses = [{ from: '2026-08-16T10:40:00.000Z', to: '2026-08-16T10:50:00.000Z' }];
    const { facts } = pageFrom(tell, { others, pauses, uncompared: 12 });
    expect(facts).toMatchObject({ pauses, others: [], uncompared: 12 });
    expect(facts.after).toMatchObject([{ others: [{ path: 'src/tax.ts' }], pauses: 1 }]);
    expect(pageFrom(tell, { uncompared: 0 }).facts.uncompared).toBeUndefined();
    const without = pageFrom(
      doing((b) => [b.edit('e1', '/repo/app/src/tax.ts', 1, 1)]),
      { others },
    );
    expect(without.facts.others.map((one) => one.path)).toEqual(['src/tax.ts']);
  });

  it('calls a file that only a command names perhaps changed', () => {
    const { files, facts } = checks(
      ['npx vitest run', PASSED],
      ['jq .tax config/all.json > config/tax.json'],
    ).page;
    expect(facts.after).toMatchObject([{ perhaps: ['config/tax.json'], wrote: [], changed: [] }]);
    expect(files).toMatchObject({ list: [], perhaps: ['config/tax.json'], sum: { perhaps: 1 } });
  });

  it('leaves such a file to its step when the program lists what its commands change', () => {
    const add = { path: '/repo/app/docs/tax.md', change: 'add', applied: true } as const;
    const files: FileChange[] = [{ ...add, linesAdded: 3, linesRemoved: 0 }];
    const { files: changed, turns } = pageFrom(
      doing((b) => [
        // It was put back at the end, so nothing of it is in the list.
        b.command('c1', 'jq .tax config/all.json > config/tax.json', '', { exitCode: 0 }),
        began(b, 'c2', 'node docs.mjs'),
        b.toolCompleted(
          'c2',
          'Bash',
          result({
            exit: { code: 0, observation: 'explicit' },
            changed: { files, complete: true },
          }),
        ),
      ]),
    );
    expect(changed).toMatchObject({ perhaps: [], wrote: [], sum: { files: 1, perhaps: 0 } });
    expect(turns[0]?.did.files).toMatchObject({ files: 1, perhaps: 0 });
    expect(say.files(changed.sum)).toBe('1 file, new');
  });

  it('counts what tells nothing of its changes beside such a program', () => {
    const lists: Tell = (b) => [
      began(b, 'l1', 'node docs.mjs'),
      b.toolCompleted(
        'l1',
        'Bash',
        result({
          exit: { code: 0, observation: 'explicit' },
          changed: { files: [], complete: true },
        }),
      ),
    ];
    const says = (tell: Tell) => say.maybe(pageFrom(doing(tell)).files);
    // The list is of commands, never of what another tool did.
    const tool = 'mcp__files__write_file';
    const input = { kind: 'mcp', server: 'files', tool: 'write_file', argsExcerpt: '{}' } as const;
    const wrote: Tell = (b) => [
      b.toolCalled('t1', tool, input),
      b.toolCompleted('t1', tool, { kind: 'generic', excerpt: 'Done.' }),
    ];
    expect(says(lists)).toBeUndefined();
    expect(says((b) => [...lists(b), ...wrote(b)])).toBe('1 step may have modified more files.');
    // Of a script the steps are recorded, so it counts only without one.
    const script = (b: EventBuilder) =>
      b.toolCalled('s1', 'exec', { kind: 'other', summary: 'code cell' }, 'Code cell');
    expect(says((b) => [script(b)])).toBe('1 step may have modified more files.');
    expect(says((b) => [script(b), ...b.edit('e1', '/repo/app/src/a.ts', 1, 1)])).toBeUndefined();
  });

  it('is in doubt about it all the same after a command that gave no list', () => {
    const [A, B] = ['/repo/app/src/a.ts', '/repo/app/src/b.ts'];
    const change = { change: 'update', applied: true, linesAdded: 1, linesRemoved: 1 } as const;
    /** With this command it is known that the program lists what its commands change. */
    const lists: Tell = (b) => [
      began(b, 'l1', 'node gen.mjs'),
      b.toolCompleted(
        'l1',
        'Bash',
        result({
          exit: { code: 0, observation: 'explicit' },
          changed: { files: [{ path: A, ...change }], complete: true },
        }),
      ),
    ];
    const sed = "sed -i '' s/a/b/ src/b.ts";
    const listed: Tell = (b) => b.command('s1', sed, '', { exitCode: 0 });
    const failed: Tell = (b) => b.command('s1', `${sed} && false`, '', { exitCode: 1 });
    const helped: Tell = (b) =>
      b.command('s1', sed, '', { exitCode: 0 }).map((one) => ({ ...one, agentId: 'h1' }));
    /** What the page says of all files, and of those of each request. */
    const says = (tell: Tell) => {
      const { files, turns } = pageFrom((b) => [
        ...[b.turnStarted('One'), ...lists(b), ...tell(b), b.turnEnded('Done.')],
        ...[b.turnStarted('Two'), b.edit('e2', A, 1, 1), b.turnEnded('Done.')],
      ]);
      return [files.sum, ...turns.map(({ did }) => did.files)].map((one) => say.files(one));
    };
    expect(says(listed)).toEqual(['1 file', '1 file', '1 file']);
    for (const without of [failed, helped])
      expect(says(without)).toEqual([
        ...['1 file, possibly 1 more', '1 file, possibly 1 more', '1 file'],
      ]);
    // At a file that was changed before, the lines that it may have changed are missing.
    const lines = (tell: Tell) => {
      const { files, turns } = pageFrom(
        doing((b) => [...lists(b), b.edit('e1', B, 1, 1), ...tell(b)]),
      );
      return [files.sum, turns[0]?.did.files ?? files.sum].map((one) => say.lines(one, true));
    };
    expect(lines(listed)).toEqual(Array(2).fill('+2 −2 lines'));
    expect(lines(failed)).toEqual(Array(2).fill('at least +2 −2 lines in 2 recorded changes'));
  });

  it('says what a program was given that has no name of a file in its own', () => {
    const wrote = (...commands: string[]) =>
      checks(...commands.map((command): [string] => [command])).page.files.wrote.map(
        ({ what, times }) => [what, times],
      );
    expect(wrote('cd web && cp /repo/app/a.json $OUT/b.json && echo done')).toEqual([
      ['cp a.json $OUT/b.json', 1],
    ]);
    expect(wrote('tar xf a.tgz', 'tar xf b.tgz', 'tar xf a.tgz', '(patch -p1 < a.diff)')).toEqual([
      ['tar xf a.tgz', 2],
      ['tar xf b.tgz', 1],
      ['patch -p1 < a.diff', 1],
    ]);
    // The name of a script or a target says it alone.
    expect(wrote('node bin/parcel.js 12 --json', 'make report')).toEqual([
      ['bin/parcel.js', 1],
      ['make report', 1],
    ]);
    // Core knows no place for these, so what was typed stands there when it is one step.
    expect(wrote('docker compose exec app ./init', 'cd web && docker compose up -d')).toEqual([
      ['docker compose exec app ./init', 1],
      ['docker compose', 1],
    ]);
    const long = (name: string) => `src/${'very/'.repeat(20)}${name}.json`;
    const [[given = ''] = []] = wrote(`cp ${long('from')} $OUT/${long('to')}`) as [string][];
    expect(given).toMatch(/^cp src\/very\/.+ … .+\/to\.json$/);
    expect(given.length).toBeLessThan(90);
  });

  it('names Git commands that may have moved files, and commands that may have written some', () => {
    const { facts, files } = checks(
      ['npx vitest run', PASSED],
      ['git pull'],
      ['node codemod.mjs'],
      ['node codemod.mjs'],
    ).page;
    const wrote = [
      { what: 'git pull', times: 1, step: 'c2' },
      { what: 'codemod.mjs', times: 2, step: 'c4' },
    ];
    expect(facts.after).toMatchObject([{ wrote }]);
    expect(files.wrote).toEqual(wrote);
  });

  it('names a command without a program of its own from the place on where it may write', () => {
    const { wrote } = checks(
      [`cd /repo/app/${'packages/'.repeat(9)}web && node -e "fs.writeFileSync(name, 1)"`],
      ['cat a.txt &&\n  echo a \\\n > "$OUT"'],
    ).page.files;
    expect(wrote).toMatchObject([
      { what: 'node -e "fs.writeFileSync(name, 1)"', times: 1, step: 'c1' },
      { what: 'echo a \\ > "$OUT"', times: 1, step: 'c2' },
    ]);
  });

  const passes = (b: EventBuilder, command = 'npx vitest run') =>
    b.command('c1', command, PASSED, { exitCode: 0 });

  it('names what may have written in the same command only when it stands behind the check', () => {
    const wrote = (command: string) =>
      pageFrom(doing((b) => [b.edit('e1', '/repo/app/src/a.ts', 1, 1), passes(b, command)])).facts
        .after[0]?.wrote;
    expect(wrote('npx vitest run && npx prettier --write .')).toMatchObject([
      { what: 'npx prettier --write .' },
    ]);
    expect(wrote('npx prettier --write . && npx vitest run')).toEqual([]);
  });

  it('names a changed file again when a later command may have changed it once more', () => {
    const { facts, files } = pageFrom(
      doing((b) => [
        b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        b.edit('e2', '/repo/app/src/b.ts', 1, 1),
        passes(b),
        b.command('c2', "sed -i '' s/one/two/ src/a.ts", '', { exitCode: 0 }),
      ]),
    );
    expect(facts.after).toMatchObject([{ changed: [], perhaps: ['src/a.ts'] }]);
    // It stands among the changed files already, so no line there says it a second time.
    expect(files.perhaps).toEqual([]);
  });

  it('names what another session changed since the run began', () => {
    const { others } =
      pageFrom(
        doing((b) => [b.edit('e1', '/repo/app/src/a.ts', 1, 1), passes(b)]),
        // The run takes from 10:30:12 to 10:30:15.
        {
          others: ['11', '13', '16'].map((second) => ({
            path: `src/at-${second}.ts`,
            at: `2026-08-16T10:30:${second}.000Z`,
            session: 'claude-code:other',
            tree: 'same' as const,
          })),
        },
      ).facts.after[0] ?? {};
    expect(others?.map(({ path }) => path)).toEqual(['src/at-16.ts', 'src/at-13.ts']);
  });

  describe('when many other sessions changed much', () => {
    const minute = (n: number) => `2026-08-16T11:${String(n).padStart(2, '0')}:00.000Z`;
    const theirs = (path: string, n: number): OtherChange => ({
      ...{ path, at: minute(n), session: `claude-code:other-${n}` },
      tree: n % 2 ? 'other' : 'same',
    });
    // Each of twenty changes the same list of packages, and two files of its own.
    const others = Array.from({ length: 20 }, (_, n) => [
      theirs('package.json', n),
      ...['a', 'b'].map((name) => theirs(`src/other-${n}/${name}.ts`, n)),
    ]).flat();
    const mine = (b: EventBuilder) => [
      b.edit('e1', '/repo/app/src/mine.ts', 1, 1),
      b.edit('e2', '/repo/app/package.json', 1, 1),
    ];
    const all = { sessions: 20, at: minute(19), trees: ['same', 'other'] };

    it('names each file once with its newest time here, first those of this session, and five', () => {
      const list = [theirs('src/mine.ts', 3), ...others];
      const { after } = pageFrom(
        doing((b) => [...mine(b), passes(b)]),
        { others: list },
      ).facts;
      expect(after).toHaveLength(1);
      expect(after[0]?.others.map(({ path, at }) => [path, at])).toEqual([
        ['package.json', minute(18)],
        ['src/mine.ts', minute(3)],
        ['src/other-19/a.ts', minute(19)],
        ['src/other-19/b.ts', minute(19)],
        ['src/other-18/a.ts', minute(18)],
      ]);
      // Of the others stand the number of the files, and what the sentence over them says of all.
      expect(after[0]).toMatchObject({ less: { others: 42 - 5 }, otherSum: all });
    });

    it('names the change in the same folder before a later one in another working tree', () => {
      // The one at minute 5 was made in another tree.
      const list = [theirs('src/mine.ts', 4), theirs('src/mine.ts', 5)];
      const [after] = pageFrom(
        doing((b) => [...mine(b), passes(b)]),
        { others: list },
      ).facts.after;
      expect(after?.others.map(({ session, tree }) => [session, tree])).toEqual([
        ['claude-code:other-4', 'same'],
      ]);
      expect(after?.otherSum).toEqual({ sessions: 2, at: minute(5), trees: ['same', 'other'] });
    });

    it('does so without any run too, there only for the files of this session', () => {
      const { facts } = pageFrom(doing(mine), { others });
      expect(facts.others.map(({ path, at }) => [path, at])).toEqual([
        ['package.json', minute(18)],
      ]);
      expect([facts.less, facts.otherSum]).toEqual([undefined, all]);
    });

    it('says nothing more when all of it is named', () => {
      const { after } = pageFrom(
        doing((b) => [...mine(b), passes(b)]),
        {
          others: others.slice(0, 3),
        },
      ).facts;
      expect(after[0]?.others).toHaveLength(3);
      expect(after[0]).not.toHaveProperty('otherSum');
      expect(after[0]).not.toHaveProperty('less');
    });
  });

  it('is no news in the list when only documents changed', () => {
    const session = sessionFrom(
      doing((b) => [passes(b), b.edit('e1', '/repo/app/README.md', 1, 1)]),
    );
    expect(session.page.facts.after).toMatchObject([{ changed: [{ kind: 'text' }] }]);
    expect([session.row.late, groupOf(session)]).toEqual([undefined, 'day']);
  });

  it('gives runs with the same later changes one entry', () => {
    const { runs, after } = pageFrom(
      doing((b) => [
        b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
        b.command('c2', 'npx tsc --noEmit', '', { exitCode: 0 }),
        b.edit('e1', '/repo/app/src/tax.ts', 1, 1),
        b.command('c3', 'npx eslint .', '', { exitCode: 0 }),
      ]),
    ).facts;
    expect(after).toHaveLength(2);
    expect(runs.map((run) => after[run.after]?.changed.length)).toEqual([1, 0, 1]);
  });
});

describe('files that changed while something else worked here too', () => {
  const at = '/repo/app/src/a.ts';
  const change = { path: at, change: 'update', applied: true, linesAdded: 0, linesRemoved: 0 };
  /** A run that passed, and then a build beside which others worked. */
  const { page, row } = sessionFrom(
    doing((b) => [
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      began(b, 'c2', 'npm run build'),
      b.toolCompleted(
        'c2',
        'Bash',
        result({
          exit: { code: 0, observation: 'explicit' },
          changed: { files: [change as FileChange], shared: true },
        }),
      ),
    ]),
  );

  it('are told as changed, by whom is not known, and not as named by a command', () => {
    expect(page.files).toMatchObject({ list: [], perhaps: [], shared: ['src/a.ts'] });
    expect(page.files.sum).toMatchObject({ files: 0, perhaps: 1 });
    expect(page.turns[0]?.did.files).toMatchObject({ files: 0, perhaps: 1 });
    expect(page.facts.after[0]).toMatchObject({ changed: [], perhaps: [], shared: ['src/a.ts'] });
    expect(say.shared(page.files.shared, false)).toBe(
      'Changed while another command or session was also at work. Which of them changed it is not recorded.',
    );
  });

  it('make the run before them doubtful, and offer it again', () => {
    const [after] = page.facts.after;
    expect(row.perhaps).toBe(true);
    expect(copiedCommands(say, page.facts)?.label).toBe('Copy the 2 commands to run them again');
    expect(say.fact(row, page.last ?? '')).toBe('11\u00a0passed. Files may have changed since.');
    expect(after && say.held({ ...after, wrote: [], held: 'record' })).toBeUndefined();
    expect(recordedLines(say, page)).toContain(
      'Changed after these 2 runs, while another command or session was also at work. Which of them changed it is not recorded: src/a.ts',
    );
  });
});

describe('a line of the list', () => {
  const line = (tell: Tell) => {
    const session = sessionFrom(doing(tell));
    return { group: groupOf(session), text: say.fact(session.row, session.page.last ?? '') };
  };
  const passes = (b: EventBuilder) => b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 });

  it('is as doubtful as the page, when files may have changed after the run', () => {
    const doubt = { group: 'day', text: '11\u00a0passed. Files may have changed since.' };
    expect(line((b) => [passes(b)])).toEqual({ group: 'day', text: '11\u00a0passed' });
    expect(line((b) => [passes(b), b.command('c2', 'node scripts/fmt.mjs', '', {})])).toEqual(
      doubt,
    );
    // Where a change of code is known, the line over it names the file.
    const known = line((b) => [
      passes(b),
      b.command('c2', 'node scripts/fmt.mjs', '', {}),
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
    ]);
    expect(known).toEqual({ group: 'behindRun', text: '11\u00a0passed' });
  });

  it('does not doubt a run that has no result', () => {
    const { text } = line((b) => [
      began(b, 'c1', 'npx vitest run'),
      b.toolCompleted('c1', 'Bash', result({ timedOut: true })),
      b.command('c2', 'node scripts/fmt.mjs', '', {}),
    ]);
    expect(text).toBe('npx vitest run: The command exceeded its time limit.');
  });
});

describe('the state of a session', () => {
  it('is at work while its last entry is young, and then without an answer', () => {
    const tell: Tell = (b) => [
      b.turnStarted('Look at it'),
      b.message('I look at the tests first.'),
      began(b, 'c1', 'npx vitest run'),
    ];
    const young = pageFrom(tell, {}, JUST_NOW);
    expect(young).toMatchObject({
      state: 'works',
      turns: [{ spoke: { text: 'I look at the tests first.' } }],
      facts: { known: 'runs', runs: [], started: [{ label: 'vitest run', step: 'c1' }] },
    });
    expect(young.turns[0]?.end).toBeUndefined();
    expect(pageFrom(tell)).toMatchObject({ state: 'ended', turns: [{ end: { how: 'silent' } }] });
  });

  it('waits for a permission, with the whole command, and asks nobody else', () => {
    const command = `rm -r build && ${'touch build/a.js && '.repeat(70)}ls`;
    const { page } = sessionFrom(
      (b) => [
        b.turnStarted('Clean up'),
        b.toolCalled('c1', 'Bash', { kind: 'command', command }, 'Remove the build'),
        b.permission('Bash', 'Remove the build'),
      ],
      { ask: { can: 'start' } },
      JUST_NOW,
    );
    expect(page).toMatchObject({
      state: 'waits',
      waits: { for: 'permission', words: 'Remove the build', command },
      ask: { can: 'none' },
    });
  });

  describe('at work', () => {
    /** The same as a hook tells it, when the program begins the call. */
    const begins = (b: EventBuilder, id: string, command: string) => ({
      ...began(b, id, command),
      source: { provider: 'claude-code' as const, channel: 'hook' as const },
    });
    const ends = (b: EventBuilder, id: string) =>
      b.toolCompleted(id, 'Bash', result({ exit: { code: 0, observation: 'explicit' } }));
    /** What stands at the top, half a minute after the last entry. */
    const says = (tell: Tell) => {
      const asked: Tell = (b) => [b.turnStarted('Measure it'), ...tell(b)];
      const last = Date.parse(sessionFrom(asked).state.lastEventAt ?? '');
      return say.works(sessionFrom(asked, {}, last + 30_000).page);
    };
    const LAST = 'The agent is working. The last recorded activity was at 10:30.';
    const BENCH = 'The agent is working. Running since 10:30: npm run bench.';
    const CALLED = 'The agent is working. No result since 10:30: npm run bench.';

    it('names the command that runs now', () => {
      expect(says((b) => [begins(b, 'c1', 'npm run bench')])).toBe(BENCH);
      expect(says((b) => [begins(b, 'c1', 'npm run bench'), ends(b, 'c1')])).toBe(LAST);
      // As among the facts: in one line, cut, and without the marks of the recorder.
      const long = `cat ${SUPPRESSED}\nfor i in 1 2 3; do node bench/one.js --rounds 400; done`;
      expect(says((b) => [begins(b, 'c1', long)])).toBe(
        'The agent is working. Running since 10:30: cat … ⏎ for i in 1 2 3; do node….',
      );
    });

    it('does not say that a command runs when it can also wait for a yes', () => {
      // Without hooks the record has its call alone, and nothing of what the program asks.
      expect(says((b) => [began(b, 'c1', 'npm run bench')])).toBe(CALLED);
      expect(says((b) => [began(b, 'c1', 'npm run bench'), ends(b, 'c1')])).toBe(LAST);
      const seen = (later: number) => {
        const tell: Tell = (b) => [b.turnStarted('Test it'), began(b, 'c1', 'npx vitest run')];
        const { page, row, state, events, around } = sessionFrom(tell, {}, JUST_NOW + later);
        const [step] = wayOf(state, events, around, page.turns[0]?.id ?? '')?.entries ?? [];
        return [
          page.facts.started.map((one) => say.started(page, one)).join(),
          say.fact(row, page.last ?? ''),
          step?.is === 'step' && say.how(step, page.state === 'works'),
        ];
      };
      expect(seen(0)).toEqual([
        'No result since 10:30.',
        'vitest run: No result since 10:30.',
        'no result yet',
      ]);
      expect(seen(24 * 60 * 60 * 1_000)).toEqual([
        'Called at 10:30. No completion is recorded.',
        'vitest run: Called at 10:30. No completion is recorded.',
        'no completion recorded',
      ]);
    });

    it('does not say that a command runs that the agent or its program left behind', () => {
      const tells = (command: string, ...rest: Tell[]) => {
        const tell: Tell = (b) => [
          b.turnStarted('Test it'),
          begins(b, 'c1', command),
          ...rest.flatMap((one) => one(b)),
        ];
        const now = Date.parse(sessionFrom(tell).state.lastEventAt ?? '') + 30_000;
        const { page, row, state, events, around } = sessionFrom(tell, {}, now);
        expect(page.state).toBe('works');
        const [step] = wayOf(state, events, around, 'p1')?.entries ?? [];
        return [
          say.works(page),
          page.facts.started.map((one) => say.started(page, one)).join(),
          say.fact(row, page.last ?? ''),
          ...(step?.is === 'step'
            ? [
                ...step.runs.map((run) => say.whyShort(run, true, say.shown(page))),
                say.how(step, true),
              ]
            : []),
        ];
      };
      const asks: Tell = (b) => [b.turnStarted('Go on')];
      const again: Tell = (b) => [
        { ...b.sessionStarted(), id: 'again', reason: 'resume', ts: '2026-08-16T10:30:59.000Z' },
      ];
      const letGo: Tell = (b) => [
        b.toolCompleted(
          'c1',
          'Bash',
          result({ exit: { observation: 'unknown' }, background: true }),
        ),
      ];
      const OPEN = 'Started at 10:30. No completion is recorded.';
      const RUNS = 'Running since 10:30.';
      const left = [LAST, OPEN, `vitest run: ${OPEN}`, 'no completion recorded'];
      expect(tells('npx vitest run', asks)).toEqual(left);
      expect(tells('npx vitest run', again)).toEqual(left);
      expect(tells('npm run bench', again)).toEqual([LAST, '', expect.anything(), left[3]]);
      const inList = (words: string) => [LAST, words, `vitest run: ${words}`, words, undefined];
      expect(tells('npx vitest run', letGo)).toEqual(inList(RUNS));
      expect(tells('npx vitest run', letGo, again)).toEqual(inList(OPEN));
    });

    it('says that a command runs when the hook of its own program came after its record', () => {
      const saysAfter = (reason: string, ...rest: Tell[]) =>
        says((b) => [
          began(b, 'c1', 'npm run bench'),
          // Between the two accounts of the call, which are of 10:30:07 and 10:30:09.
          { ...b.sessionStarted(), id: reason, reason, ts: '2026-08-16T10:30:08.000Z' },
          ...rest.flatMap((one) => one(b)),
        ]);
      expect(saysAfter('startup')).toBe(CALLED);
      expect(saysAfter('resume', (b) => [begins(b, 'c1', 'npm run bench')])).toBe(BENCH);
      expect(saysAfter('resume')).toBe(LAST);
    });

    it('does not name a check a second time', () => {
      const tell: Tell = (b) => [b.turnStarted('Test it'), begins(b, 'c1', 'npx vitest run')];
      const { page } = sessionFrom(tell, {}, JUST_NOW);
      expect(page.facts.started.map((one) => say.started(page, one))).toEqual([
        'Running since 10:30.',
      ]);
      expect(says(tell)).toBe(LAST);
      // It runs since its hook came, and not since it was called beside others.
      const held: Tell = (b) => [
        ...[b.turnStarted('Test it'), began(b, 'c1', 'npx vitest run')],
        ...Array.from({ length: 10 }, () => b.message('')),
        begins(b, 'c1', 'npx vitest run'),
      ];
      expect(sessionFrom(held).page.facts.started).toMatchObject([
        { at: '2026-08-16T10:30:59.000Z' },
      ]);
    });

    describe('when recording was paused after that', () => {
      const pause = { from: '2026-08-16T10:31:00.000Z', to: '2026-08-16T10:36:00.000Z' };
      const behind = '2026-08-16T10:40:00.000Z';
      /** What the page, the row and the step say a minute behind these entries. */
      const seen = (tell: Tell, after: Tell = () => []) => {
        const all: Tell = (b) => [
          ...[b.turnStarted('Test it'), ...tell(b)],
          ...after(b)
            .flat()
            .map((event) => ({ ...event, ts: behind })),
        ];
        const told = sessionFrom(all, { pauses: [pause] }, Date.parse(behind) + 60_000);
        const { page, row, state, events, around } = told;
        const [turn] = page.turns;
        const step = wayOf(state, events, around, turn?.id ?? '')?.entries.find(
          (one) => one.is === 'step',
        );
        const top = [say.works(page), say.waits(page), turn && say.ended(page, turn)];
        return {
          states: [page.state, row.state],
          top: top.filter(Boolean).join(' '),
          open: page.facts.started.map((one) => `${one.label}: ${say.started(page, one)}`),
          row: say.fact(row, page.last ?? ''),
          step: step && say.how(step, page.state === 'works', say.shownAt(step)),
        };
      };
      const LOST = 'Its result is not known: recording was paused at 10:31.';

      it('says that nobody knows how it stands', () => {
        const top = 'The last recorded activity was at 10:30. Recording was paused at 10:31.';
        const step = 'result not known, recording was paused at 10:31';
        const run = `vitest run: Started at 10:30. ${LOST}`;
        const [states, bench] = [['ended', 'ended'], `npm run bench: Started at 10:30. ${LOST}`];
        const check = seen((b) => [begins(b, 'c1', 'npx vitest run')]);
        expect(check).toEqual({ states, top, open: [run], row: run, step });
        const other = seen((b) => [begins(b, 'c1', 'npm run bench')]);
        expect(other).toEqual({ states, top, open: [bench], row: bench, step });
        // Without a hook nobody knows either that it began.
        const called = seen((b) => [began(b, 'c1', 'npx vitest run')]);
        expect(called.open).toEqual([`vitest run: Called at 10:30. ${LOST}`]);
      });

      it('believes an entry behind the pause, and only about what it is an entry of', () => {
        const run: Tell = (b) => [begins(b, 'c1', 'npx vitest run')];
        const LATELY = 'The agent is working. The last recorded activity was at 10:40.';
        const over = seen(run, (b) => [ends(b, 'c1')]);
        expect(over).toMatchObject({ states: ['works', 'works'], top: LATELY, open: [] });
        expect(over.step).toBeUndefined();
        // The agent went on. Whether this run did is still not known.
        const wrote = seen(run, (b) => [b.message('I go on.')]);
        expect(wrote).toMatchObject({ states: ['works', 'works'], top: LATELY });
        expect(wrote.open).toEqual([`vitest run: Started at 10:30. ${LOST}`]);
        const bench = seen(
          (b) => [begins(b, 'c1', 'npm run bench')],
          (b) => [b.toolCalled('s1', 'WebSearch', { kind: 'other', summary: 'Look for it' })],
        );
        expect(bench.top).toBe(LATELY);
        // One that began behind the pause runs, as always.
        const next = seen(
          () => [],
          (b) => [begins(b, 'c1', 'npx vitest run')],
        );
        expect(next.open).toEqual(['vitest run: Running since 10:40.']);
      });

      it('does not say that the agent still waits for the person', () => {
        const asks: Tell = (b) => [
          began(b, 'c1', 'npx vitest run'),
          b.permission('Bash', 'npx vitest run'),
        ];
        expect(seen(asks)).toMatchObject({
          states: ['ended', 'ended'],
          top: expect.stringMatching(
            /^The agent asked for your permission at 10:30, and no answer is recorded /,
          ),
        });
      });

      it('says in the place of the state that recording is paused now, for as long as it is', () => {
        const DAY = 24 * 60 * 60 * 1_000;
        const PAUSED = 'Recording has been paused since 10:31. What happens now is not recorded.';
        const now = (tell: Tell, later: number, pausedSince: string | undefined = pause.from) => {
          const { page } = sessionFrom(tell, { pausedSince }, Date.parse(pause.from) + later);
          return [page.state, say.paused(page, say.shown(page))];
        };
        const works: Tell = (b) => [b.turnStarted('Test it'), begins(b, 'c1', 'npx vitest run')];
        for (const later of [1_000, DAY]) expect(now(works, later)).toEqual(['ended', PAUSED]);
        const waits: Tell = (b) => [
          ...[b.turnStarted('Test it'), began(b, 'c1', 'npx vitest run')],
          b.permission('Bash', 'npx vitest run'),
        ];
        expect(now(waits, DAY)).toEqual(['ended', PAUSED]);
        // One that was over then has nothing in the pause, and one that had been silent for long too.
        expect(now(doing(works), 1_000)).toEqual(['answered', undefined]);
        expect(now(works, DAY, LATER)).toEqual(['ended', undefined]);
        // An entry behind its beginning says that the session is recorded.
        expect(now(works, 1_000, '2026-08-16T10:29:00.000Z')).toEqual(['works', undefined]);

        const { page } = sessionFrom(works, { pausedSince: pause.from });
        const copied = copiedForAgent(say, page);
        expect(copied).toContain(PAUSED.slice(0, -1));
        expect(copied).not.toMatch(/The last recorded activity|The agent is working/);
      });

      it('does not say that something still runs in the background', () => {
        const goesOn = result({ background: true });
        const tell: Tell = (b) => [
          ...[b.turnStarted('Serve it'), began(b, 'c1', 'npm run dev')],
          ...[b.toolCompleted('c1', 'Bash', goesOn), b.turnEnded('It runs.')],
        ];
        const says = (around: Partial<Around>) =>
          say.background(sessionFrom(tell, around, Date.parse(behind)).page.facts);
        expect(says({})).toBe('Still running in the background: npm run dev.');
        const lost = 'Started in the background, no completion recorded: npm run dev.';
        expect(says({ pauses: [pause] })).toBe(lost);
        expect(says({ pausedSince: pause.from })).toBe(lost);
      });

      it('says it at an earlier request whose answer can have been in the pause', () => {
        const next: Tell = (b) => [b.turnStarted('And now?'), b.turnEnded('It is done.')];
        expect(seen((b) => [b.message('I look.')], next).top).toBe(
          'Recording was paused at 10:31.',
        );
        const answered: Tell = (b) => [b.turnEnded('All tests pass now.')];
        expect(seen(answered, next).top).toBe('');
      });
    });

    it('names of commands that were called together the one at which the agent is', () => {
      const both = (b: EventBuilder) => [
        began(b, 'c1', 'npm run bench'),
        began(b, 'c2', 'npm run seed'),
      ];
      expect(says((b) => [...both(b), ends(b, 'c2')])).toBe(CALLED);
      // The second may wait for the first. A hook tells which one began, and when.
      expect(says(both)).toBe(CALLED);
      const hooks: Tell = (b) => [...both(b), begins(b, 'c1', 'npm run bench'), ends(b, 'c1')];
      expect(says(hooks)).toBe(LAST);
      const later: Tell = (b) => [
        ...hooks(b),
        ...Array.from({ length: 10 }, () => b.message('')),
        begins(b, 'c2', 'npm run seed'),
      ];
      expect(says(later)).toBe('The agent is working. Running since 10:31: npm run seed.');
      // Something else that has no end yet can hold up what was called after it.
      const search: Tell = (b) => [
        b.toolCalled('s1', 'WebSearch', { kind: 'other', summary: 'Look for it' }),
        began(b, 'c1', 'npm run bench'),
      ];
      expect(says(search)).toBe(LAST);
    });

    it('names none when the agent went on without its end', () => {
      const lost: Tell = (b) => [began(b, 'c1', 'npm run bench')];
      expect(says((b) => [...lost(b), b.message('Now the next one.')])).toBe(LAST);
      const next: Tell = (b) => [
        ...lost(b),
        ...b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        began(b, 'c2', 'npm run seed'),
      ];
      expect(says(next)).toBe('The agent is working. No result since 10:30: npm run seed.');
    });

    describe('and no longer, after a quarter of an hour', () => {
      const STARTED = 'npm run bench: Started at 10:30. No completion is recorded.';
      const NONE = 'Salidium recognizes none of the recorded commands as a test or other check.';
      const bench: Tell = (b) => [begins(b, 'c1', 'npm run bench')];
      const asks = (b: EventBuilder, more = {}): StoredEvent => ({
        ...b.permission('Bash', 'Measure'),
        ...more,
      });
      const seen = (tell: Tell, minutes = 16) => {
        const asked: Tell = (b) => [b.turnStarted('Measure it'), ...tell(b)];
        const last = Date.parse(sessionFrom(asked).state.lastEventAt ?? '');
        const { page, row } = sessionFrom(asked, {}, last + minutes * 60_000);
        const { started } = page.facts;
        return [
          page.state,
          started.map((one) => `${one.label}: ${say.started(page, one)}`).join(),
          say.fact(row, page.last ?? ''),
        ];
      };

      it('names the command that began and has no end, as it names a check', () => {
        expect(seen(bench, 14)).toEqual(['works', '', NONE]);
        expect(seen(bench)).toEqual(['ended', STARTED, STARTED]);
        // Its program was closed, or the agent was stopped, and nobody told what became of it.
        expect(seen((b) => [...bench(b), b.sessionEnded()])).toEqual(['ended', STARTED, STARTED]);
        expect(seen((b) => [...bench(b), b.turnEnded(undefined, 'interrupted')])).toEqual([
          ...['ended', STARTED, STARTED],
        ]);
        const helper: Tell = (b) => [
          b.toolCalled('h1', 'Agent', { kind: 'subagent', description: 'Measure it' }),
          b.raw({ id: 'h1:start', kind: 'subagent.started', subagentId: 'h1' }),
          { ...begins(b, 'c1', 'npm run bench'), agentId: 'h1' },
        ];
        expect(seen(helper)[1]).toBe(STARTED);
        // A check stands first, and is not named twice.
        const both: Tell = (b) => [begins(b, 'c2', 'npx vitest run'), ...bench(b)];
        expect(seen(both)).toEqual([
          'ended',
          `vitest run: Started at 10:30. No completion is recorded.,${STARTED}`,
          'vitest run: Started at 10:30. No completion is recorded.',
        ]);
        expect(pageFrom(both).facts.known).toBe('runs');
        expect(pageFrom(bench).facts.known).toBe('no-check');
        // One answer of an agent can hold several commands.
        const two: Tell = (b) => [...bench(b), begins(b, 'c2', 'npm run seed')];
        const SEEDS = 'npm run seed: Started at 10:30. No completion is recorded.';
        expect(seen(two)).toEqual(['ended', `${STARTED},${SEEDS}`, STARTED]);
      });

      it('names none that has an end, or after which the agent went on', () => {
        expect(seen((b) => [...bench(b), ends(b, 'c1')])).toEqual(['ended', '', NONE]);
        expect(seen((b) => [...bench(b), b.message('Now the next one.')])[1]).toBe('');
        expect(seen((b) => [...bench(b), b.turnEnded('Done.')])).toEqual(['answered', '', NONE]);
        expect(seen((b) => [...bench(b), b.turnStarted('Another thing')])[1]).toBe('');
      });

      it('names none of which nobody knows that it began', () => {
        expect(seen((b) => [began(b, 'c1', 'npm run bench')])).toEqual(['ended', '', NONE]);
        // The program asked for a yes, and no record says that it came.
        const asked: Tell = (b) => [...bench(b), asks(b)];
        expect(seen(asked, 4 * 24 * 60)).toEqual(['ended', '', NONE]);
        expect(seen((b) => [...asked(b), b.sessionEnded()])).toEqual(['ended', '', NONE]);
      });

      it('knows for which of the commands the program asked', () => {
        const marked = (b: EventBuilder, id: string, command: string): StoredEvent => ({
          ...(begins(b, id, command) as StoredEventOf<'tool.called'>),
          inputMark: `of ${id}`,
        });
        const both: Tell = (b) => [
          ...[marked(b, 'c1', 'npm run bench'), marked(b, 'c2', 'git push')],
        ];
        const after = (more: object) =>
          seen((b) => [...both(b), asks(b, more), b.sessionEnded()]).slice(1);
        const PUSHED = 'git push: Started at 10:30. No completion is recorded.';
        expect(after({ inputMark: 'of c2' })).toEqual([STARTED, STARTED]);
        expect(after({ inputMark: 'of c1' })).toEqual([PUSHED, PUSHED]);
        expect(after({ agentId: 'h1' })).toEqual([`${STARTED},${PUSHED}`, STARTED]);
        // A hook of the person changed the command, or an older record has no marks.
        expect(after({ inputMark: 'of neither' })).toEqual(['', NONE]);
        expect(after({})).toEqual(['', NONE]);
      });

      it('says of a check that was only asked for that it was called', () => {
        const CALLED = 'vitest run: Called at 10:30. No completion is recorded.';
        const tell: Tell = (b) => [begins(b, 'c1', 'npx vitest run'), asks(b), b.sessionEnded()];
        expect(seen(tell)).toEqual(['ended', CALLED, CALLED]);
      });
    });

    it('names the command of a subagent for which the agent waits', () => {
      const helper: Tell = (b) => [
        b.toolCalled('h1', 'Agent', { kind: 'subagent', description: 'Measure it' }),
        b.raw({ id: 'h1:start', kind: 'subagent.started', subagentId: 'h1' }),
        { ...begins(b, 'c1', 'npm run bench'), agentId: 'h1' },
      ];
      expect(says(helper)).toBe(BENCH);
      expect(says((b) => [...helper(b), b.subagentEnded('h1', 'Done.')])).toBe(LAST);
    });
  });

  describe('that waits for the person', () => {
    const HOUR = 60 * 60 * 1_000;
    const DAY = 24 * HOUR;
    const permission: Tell = (b) => [
      b.turnStarted('Test it'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npx vitest run' }, 'Run the tests'),
      b.permission('Bash', 'Run the tests'),
    ];
    const question: Tell = (b) => [
      b.turnStarted('Plan it'),
      b.toolCalled('q1', 'AskUserQuestion', { kind: 'question', questions: ['Which one?'] }),
    ];
    /** So long after its last entry. `started`: the computer, that much later than that entry. */
    const seen = (tell: Tell, after: number, started?: number) => {
      const last = Date.parse(sessionFrom(tell).state.lastEventAt ?? '');
      const bootedAt = started === undefined ? undefined : new Date(last + started).toISOString();
      const { page, row } = sessionFrom(tell, bootedAt ? { bootedAt } : {}, last + after);
      return { page, row, group: rowGroup(row, page.last, last + after) };
    };

    it('still waits after two days', () => {
      for (const tell of [permission, question]) {
        const { page, group } = seen(tell, 2 * DAY);
        expect([page.state, group]).toEqual(['waits', 'waiting']);
        expect(say.there(page)).toBe('Respond in Claude Code.');
      }
      // The computer had been started before.
      expect(seen(permission, 2 * DAY, -HOUR).page.state).toBe('waits');
    });

    it.each([
      ['after three days', [3 * DAY + 1]],
      ['when the computer was started again', [2 * HOUR, HOUR]],
    ] as const)('waits no more %s, and says what is recorded', (_when, [after, started]) => {
      const one = seen(permission, after, started);
      expect([one.page.state, one.group]).toEqual(['ended', 'unanswered']);
      expect(one.page.waits).toMatchObject({ words: 'Run the tests', command: 'npx vitest run' });
      expect([say.waits(one.page), say.there(one.page), say.needs(one.row)]).toEqual([
        'The agent asked for your permission at 10:30, and no answer is recorded',
        undefined,
        'Permission request, no answer recorded:',
      ]);
      expect(copiedForAgent(say, one.page)).toContain(
        'at 10:30, and no answer is recorded:\nRun the tests\nnpx vitest run\n',
      );
      expect(one.page.facts.known).toBe('unanswered');
      expect(say.fact(one.row, one.page.last ?? '')).toBe(
        'A check was waiting for your permission. No run is recorded.',
      );
      const other = seen(question, after, started);
      expect([other.page.state, other.group]).toEqual(['ended', 'unanswered']);
      expect([say.waits(other.page), say.needs(other.row)]).toEqual([
        'The agent asked you a question at 10:30, and no answer is recorded',
        'Question, no answer recorded:',
      ]);
    });

    it('has only answered, when it had come to its end and waited for the next request', () => {
      const idle: Tell = (b) => [
        b.turnStarted('Go on'),
        b.turnEnded('Done.'),
        b.raw({
          ...{ id: 'idle', kind: 'notification', notificationType: 'agent_needs_input' },
          message: 'Claude is waiting for your input',
        }),
      ];
      expect(seen(idle, DAY).page).toMatchObject({ state: 'waits', waits: { for: 'person' } });
      const { page, group } = seen(idle, 3 * DAY + 1);
      expect([page.state, page.waits, group]).toEqual(['answered', undefined, 'day']);
    });

    it('is not at work either after a new start of the computer, nor is anything in the background', () => {
      const works: Tell = (b) => [b.turnStarted('Go on'), b.edit('e1', '/repo/app/src/a.ts', 1, 1)];
      const MINUTE = 60_000;
      expect(seen(works, 5 * MINUTE).page.state).toBe('works');
      expect(seen(works, 5 * MINUTE, -MINUTE).page.state).toBe('works');
      expect(seen(works, 5 * MINUTE, MINUTE).page.state).toBe('ended');
      const server: Tell = (b) => [
        b.turnStarted('Start it'),
        b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev', background: true }),
        b.toolCompleted('c1', 'Bash', {
          ...{ kind: 'command', exit: { observation: 'unknown' }, background: true },
          ...{ outputExcerpt: '', outputChars: 0, truncated: false },
        }),
        b.turnEnded('It runs.'),
      ];
      const line = (started: number) =>
        say.background(seen(server, 5 * MINUTE, started).page.facts);
      expect(line(-MINUTE)).toBe('Still running in the background: npm run dev.');
      expect(line(MINUTE)).toBe('Started in the background, no completion recorded: npm run dev.');
    });
  });

  it('says that its program was closed, when the record does', () => {
    const agent = (reason: string | undefined, ...more: Tell[]) =>
      say.agent(
        pageFrom((b) => [
          b.turnStarted('Go'),
          b.turnEnded('Done.'),
          b.raw({ id: 'end', kind: 'session.ended', reason }),
          ...more.flatMap((tell) => tell(b)),
        ]),
      );
    const closed = 'Claude Code, test-model. The program was closed at 10:30.';
    for (const reason of ['prompt_input_exit', 'logout', 'other'])
      expect(agent(reason)).toBe(closed);
    // With these the same program goes on with another session, and of others nobody knows it.
    for (const reason of ['clear', 'resume', 'something new', undefined])
      expect(agent(reason)).toBe('Claude Code, test-model');
    const again: Tell = (b) => [
      b.raw({ id: 'again', kind: 'session.started', cwd: '/repo/app', reason: 'resume' }),
    ];
    expect(agent('other', again)).toBe('Claude Code, test-model');
    expect(agent('other', (b) => [b.turnStarted('Go on')])).toBe('Claude Code, test-model');
  });

  it('does not take the end of a session of Codex for a closed program', () => {
    // Codex also ends one that was archived, or that nobody looked at for half an hour.
    const b = new EventBuilder('codex:test-session');
    const source = { provider: 'codex' as const, channel: 'hook' as const };
    const events = [
      ...[b.sessionStarted(), b.turnStarted('Go'), b.turnEnded('Done.'), b.sessionEnded()],
    ].map((event) => ({ ...event, source }));
    const state = stateOf(events, { id: b.sessionId, program: 'codex', cwd: '/repo/app' });
    expect(state.endedAt).toBeDefined();
    expect(pageOf(state, Date.parse(LATER), toldOf(state, events)).closed).toBeUndefined();
  });

  it('was stopped, or ended with an error that is quoted', () => {
    const end = (outcome: 'interrupted' | 'failed', words?: string, error?: string) =>
      pageFrom((b) => [b.turnStarted('Go'), b.turnEnded(words, outcome, error)]).turns[0];
    expect(end('interrupted')?.end?.how).toBe('stopped');
    expect(end('failed', undefined, 'API Error: 529')).toMatchObject({
      end: { how: 'error', error: 'API Error: 529' },
    });
    // Codex names a reason. Only the ordinary one is the person.
    const stopped = (reason?: string) => {
      const page = pageFrom((b) => [
        b.turnStarted('Go'),
        b.turnEnded(undefined, 'interrupted', reason),
      ]);
      const [turn] = page.turns;
      return [turn && say.ended(page, turn), turn?.end?.error];
    };
    expect(stopped()).toEqual(['You stopped the agent at 10:30.', undefined]);
    expect(stopped('interrupted')).toEqual(['You stopped the agent at 10:30.', undefined]);
    expect(stopped('budget_limited')).toEqual([
      'The agent was stopped at 10:30.',
      'budget_limited',
    ]);
    // What an agent had written before it was stopped is no answer.
    expect(end('interrupted', 'I begin with')?.answer).toBeUndefined();
  });

  describe('after a first account, when the agent goes on', () => {
    const SOON = 'The tests run in the background. I will report when they are done.';
    /** An account, then more work on the same request, and what came of that. */
    const goingOn = (after: Tell, now?: number) =>
      sessionFrom(
        (b) => [
          b.turnStarted('Do it'),
          b.edit('e1', '/repo/app/a.ts', 1, 1),
          b.turnEnded(SOON),
          ...after(b),
        ],
        {},
        now,
      );
    const repairs = (b: EventBuilder) => [
      b.message('One test fails, I repair it.'),
      b.edit('e2', '/repo/app/a.ts', 1, 1),
    ];

    it.each([
      ['failed', 'API Error: 529 Overloaded', { how: 'error', error: 'API Error: 529 Overloaded' }],
      ['interrupted', undefined, { how: 'stopped' }],
    ] as const)('it has no final answer when that %s', (outcome, error, end) => {
      const { page, row } = goingOn((b) => [...repairs(b), b.turnEnded(undefined, outcome, error)]);
      expect(page.state).toBe('ended');
      expect(page.turns).toMatchObject([
        { answer: { text: SOON }, end, spoke: { text: 'One test fails, I repair it.' }, later: [] },
      ]);
      expect([row.state, row.end]).toMatchObject(['ended', end]);
      expect(rowGroup(row, page.last, Date.parse(LATER))).toBe('unanswered');
    });

    it('it has none when nothing more came of that either', () => {
      const { page } = goingOn(repairs);
      expect(page.state).toBe('ended');
      expect(page.turns[0]).toMatchObject({ answer: { text: SOON }, end: { how: 'silent' } });
      expect(goingOn(repairs, JUST_NOW).page).toMatchObject({ state: 'works' });
      expect(goingOn(repairs, JUST_NOW).page.turns[0]?.end).toBeUndefined();
    });

    it('it ended with an error when the next turn failed at once', () => {
      const { page } = goingOn((b) => [
        b.raw({
          id: 'n1',
          kind: 'turn.ended',
          turnId: 'notice',
          outcome: 'failed',
          error: 'API Error: 529 Overloaded',
        }),
      ]);
      expect(page.turns).toMatchObject([{ answer: { text: SOON }, end: { how: 'error' } }]);
    });

    it('it stays answered when nothing was left open', () => {
      const cases: Tell[] = [
        // Esc a moment after the answer.
        (b) => [b.turnEnded(undefined, 'interrupted')],
        // The same words, as the record of the conversation has them.
        (b) => [b.message(SOON), b.turnEnded(undefined, 'interrupted')],
        (b) => [...repairs(b), b.turnEnded()],
        (b) => [...repairs(b), b.turnEnded('All tests pass now.')],
      ];
      for (const after of cases) {
        const { page } = goingOn(after);
        expect([page.state, page.turns[0]?.end]).toEqual(['answered', undefined]);
      }
    });

    it('it does not count the steps of a helper that goes on', () => {
      const { page } = goingOn((b) => [
        b.raw({
          id: 'h1',
          kind: 'tool.called',
          callId: 'h1',
          toolName: 'Read',
          title: 'Read a.ts',
          agentId: 'helper',
          input: { kind: 'fileRead', path: '/repo/app/a.ts' },
        }),
      ]);
      expect(page.turns[0]?.end).toBeUndefined();
    });
  });

  it('is blank when nothing at all is recorded', () => {
    const { page, row } = sessionFrom(() => []);
    expect([page.facts.known, page.turns.length, row.state]).toEqual(['nothing', 1, 'blank']);
  });

  it('keeps the answer to an earlier request when a new one is at work', () => {
    const { page, row } = sessionFrom(
      (b) => [
        b.turnStarted('Name the ports'),
        b.turnEnded('There are three.'),
        b.turnStarted('Sort them'),
      ],
      {},
      JUST_NOW,
    );
    expect(page.turns.map((turn) => turn.answer?.text)).toEqual(['There are three.', undefined]);
    expect(row).toMatchObject({ requests: 2, latest: 'Sort them', state: 'works' });
  });

  it.each([
    ['no-check', (b: EventBuilder) => b.command('c1', 'ls', 'a.ts', { exitCode: 0 })],
    ['no-command', (b: EventBuilder) => b.edit('e1', '/repo/app/a.ts', 1, 0)],
    ['nothing', () => []],
  ] as Array<[string, (b: EventBuilder) => StoredEvent[]]>)('knows %s', (known, step) => {
    const { facts } = pageFrom(doing((b) => [step(b)]));
    expect([facts.known, facts.runs]).toEqual([known, []]);
  });
});

describe('requests', () => {
  /** What the person wrote while the first request was at work. */
  const adding = (b: EventBuilder, prompt: string) =>
    b.raw({ id: 'added', kind: 'turn.started', turnId: 'p1', prompt });

  /** The program begins a turn by itself. No entry tells its start. */
  const notice = (b: EventBuilder) => {
    b.turnStarted('');
    return [];
  };

  it('of Codex answers no earlier request when it began in a pause that keeps its words out', () => {
    // So version 0.9.0 stored it: with its steps and its end, and without what was asked.
    const b = new EventBuilder('codex:test-session');
    const events: StoredEvent[] = [
      ...[b.turnStarted('Where is the label?'), b.turnEnded('In the header.')],
      ...notice(b),
      ...b.command('c1', 'cat letter.txt', 'Dear', { exitCode: 0 }),
      b.turnEnded('The letter says it.'),
    ];
    const state = stateOf(events, { id: b.sessionId, program: 'codex', cwd: '/repo/app' });
    const span = { from: state.turns[1]?.startedAt ?? '', to: LATER };
    const turns = (around: Partial<Around>) =>
      pageOf(state, Date.parse(LATER), { ...toldOf(state, events), ...around }).turns.map((one) => [
        one.asked?.text,
        one.answer?.text,
        ...one.later.map(({ text }) => text),
        one.did.steps,
      ]);
    const [asked, answer, later] = ['Where is the label?', 'In the header.', 'The letter says it.'];
    // As where Codex works on by itself.
    expect(turns({})).toEqual([[asked, answer, later, 1]]);
    for (const around of [{ pauses: [span] }, { perhapsPaused: [span] }])
      expect(turns(around)).toEqual([
        [asked, answer, 0],
        [undefined, later, 1],
      ]);
  });

  it('are the words of the person: a notice of the program belongs to the one before', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Build it'),
      b.turnEnded('The build runs.'),
      ...notice(b),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.turnEnded('The build has ended, and the tests pass.'),
      b.turnStarted('Thanks. Commit it.'),
      b.turnEnded('Committed.'),
    ]);
    expect(page).toMatchObject({
      requests: 2,
      turns: [
        {
          n: 1,
          answer: { text: 'The build runs.' },
          later: [{ text: 'The build has ended, and the tests pass.' }],
          did: { steps: 1, runs: [{ end: 'passed' }] },
        },
        { n: 2, answer: { text: 'Committed.' }, did: { steps: 0, runs: [] } },
      ],
    });
  });

  it('do not begin with a turn in which nobody asked, said or did anything', () => {
    // Version 0.9.0 stored only the end of a turn where the person ran a command of their own.
    const typed = (b: EventBuilder) => {
      b.turnStarted('');
      return b.turnEnded();
    };
    const asked = (b: EventBuilder) => [b.turnStarted('Where is it?'), b.turnEnded('In a.ts.')];
    const { page } = sessionFrom((b) => [typed(b), ...asked(b)]);
    expect(page).toMatchObject({ requests: 1, turns: [{ n: 1, asked: { text: 'Where is it?' } }] });
    // Where there is nothing else, it is all that can be shown.
    expect(sessionFrom((b) => [typed(b)]).page.requests).toBe(1);
  });

  it('tell when they were taken back, and that nothing shows whether their changes were undone', () => {
    const { page } = sessionFrom((b) => [
      ...[b.turnStarted('To 99'), b.edit('e1', '/repo/app/a.ts', 1, 1), b.turnEnded('It is 99.')],
      ...[b.turnStarted('Why?'), b.turnEnded('You asked for it.')],
      b.turnStarted('To 20'),
      b.raw({ id: 'record', kind: 'session.updated', takesBack: ['p1', 'p2'] }),
    ]);
    const [first, second, third] = page.turns.map((turn) => say.ended(page, turn));
    expect([first, second]).toEqual([
      'You took this request back. The record does not show whether its changes were undone.',
      'You took this request back.',
    ]);
    expect(third).not.toContain('took');
  });

  it('are also those without words, such as a picture alone', () => {
    const { page, state, events, around } = sessionFrom((b) => [
      ...[b.turnStarted('Make it blue'), b.edit('e1', '/repo/app/src/a.ts', 3, 1)],
      b.turnEnded('It is blue.'),
      ...[b.turnStarted(''), b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 })],
      b.turnEnded('The picture shows the old header. The new one is tested.'),
      ...notice(b),
      b.turnEnded('The build has ended.'),
    ]);
    expect(page.turns).toMatchObject([
      { id: 'p1', n: 1, answer: { text: 'It is blue.' }, later: [], did: { steps: 1, runs: [] } },
      {
        ...{ id: 'p2', n: 2, answer: { text: expect.stringMatching(/^The picture/) } },
        ...{ later: [{ text: 'The build has ended.' }], did: { steps: 1, runs: [{}] } },
      },
    ]);
    expect(page.turns[1]?.asked).toBeUndefined();
    expect(requestOfStep(state, around, 'c1')?.id).toBe('p2');
    const steps = ['p1', 'p2'].map((id) =>
      wayOf(state, events, around, id)?.entries.flatMap((one) => (one.is === 'step' ? one.id : [])),
    );
    expect(steps).toEqual([['e1'], ['c1']]);
  });

  it('have what was added while the agent worked', () => {
    const { page } = sessionFrom((b) => [b.turnStarted('Build it'), adding(b, 'And test it.')]);
    expect(page.turns).toMatchObject([
      { asked: { text: 'Build it' }, added: [{ text: 'And test it.' }] },
    ]);
  });

  it('leave out what the program told the agent while it worked', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Build it'),
      adding(b, '<ci-monitor-event>\nAll green.\n</ci-monitor-event>'),
    ]);
    expect(page.turns).toMatchObject([{ asked: { text: 'Build it' }, added: [] }]);
  });

  it('say where the whole text of a cut request, addition and answer is', () => {
    const cut = `Begin${mark(1_200)}end`;
    const { page, events } = sessionFrom((b) => [
      b.turnStarted(cut),
      adding(b, `And${mark(300)}so on`),
      b.turnEnded(cut),
    ]);
    const [raw, answer] = [events[1]?.id, events[3]?.id];
    expect(page.turns).toMatchObject([
      {
        asked: { text: 'Beginend', gap: { at: 5, n: 1_200, raw } },
        added: [{ text: 'Andso on', gap: { at: 3, n: 300, raw: 'added' } }],
        answer: { text: 'Beginend', gap: { at: 5, n: 1_200, raw: answer } },
      },
    ]);
  });

  it('have their own whole text where another one looks the same without its middle', () => {
    const cut = `Begin${mark(1_200)}end`;
    const { page, events } = sessionFrom((b) => [
      ...[b.turnStarted(cut), b.turnEnded('One.')],
      ...[b.turnStarted(cut), b.turnEnded('Two.')],
    ]);
    expect(page.turns.map(({ asked }) => asked?.gap?.raw)).toEqual([events[1]?.id, events[3]?.id]);
  });

  it('have their whole text also where the state put them into another turn than their entry', () => {
    // All that a copied session took over has one turn, and version 0.9.0 kept its first request alone.
    const { page } = sessionFrom((b) => {
      const first = b.turnStarted('Build it');
      const end = b.turnEnded('Done.');
      const lost = b.turnStarted(`And${mark(300)}so on`);
      return [first, end, { ...lost, id: `${first.id}:lost`, ts: first.ts }];
    });
    expect(page.turns).toMatchObject([
      {
        asked: { text: 'Build it' },
        added: [{ gap: { n: 300, raw: expect.stringMatching(/:lost$/) } }],
      },
    ]);
  });

  it('are answered by what a hook of the person let pass, and not by what it sent back', () => {
    const codex = (event: StoredEvent, channel: 'hook' | 'rollout') => ({
      ...event,
      id: `${event.id}:${channel}:${event.seq}`,
      source: { provider: 'codex' as const, channel },
    });
    const pages = [false, true].map((isRecordFirst) => {
      const { page, state, events, around } = sessionFrom((b) => {
        const asked = b.turnStarted('Repair the sum');
        const [first, back] = [b.message('Repaired.', 'final'), b.turnEnded('Repaired.')];
        const answer = 'Now it is repaired.';
        const last = b.message(answer, 'final');
        const [hook, end] = [b.turnEnded(answer), b.turnEnded(answer)];
        const hooks = [codex(back, 'hook'), codex(hook, 'hook')];
        const record = [first, last, codex(end, 'rollout')];
        return [asked, isRecordFirst ? [...record, ...hooks] : [...hooks, ...record]];
      });
      return [page.turns, wayOf(state, events, around, 'p1')?.entries];
    });
    for (const [turns, entries] of pages) {
      expect(turns).toMatchObject([{ answer: { text: 'Now it is repaired.' }, later: [] }]);
      expect(entries).toMatchObject([{ is: 'said', text: 'Repaired.' }]);
    }
  });

  it('stay stopped when the person only had the conversation compacted after that', () => {
    const { page } = sessionFrom((b) => [
      ...[b.turnStarted('Run all the tests'), b.message('I run them.')],
      b.turnEnded(undefined, 'interrupted'),
      ...notice(b),
      b.turnEnded(),
    ]);
    expect(page.turns).toMatchObject([{ n: 1, end: { how: 'stopped' } }]);
  });

  it('end with the last turn when the agent spoke in it, or when nothing tells the end before', () => {
    const endOf = (tell: Tell) => {
      const { page, events } = sessionFrom((b) => [
        ...[b.turnStarted('Run all the tests'), b.message('I run them.')],
        ...tell(b),
        b.turnEnded(),
      ]);
      const [turn] = page.turns;
      expect(page.turns).toHaveLength(1);
      return [turn?.end?.how, turn?.end?.at === events.at(-1)?.ts];
    };
    const stopped: Tell = (b) => [b.turnEnded(undefined, 'interrupted'), ...notice(b)];
    expect(endOf((b) => [...stopped(b), b.message('One still runs.')])).toEqual(['silent', true]);
    expect(endOf(stopped)).toEqual(['stopped', false]);
    expect(endOf(notice)).toEqual(['silent', true]);
    const { page, events } = sessionFrom((b) => [...notice(b), b.turnEnded()]);
    expect(page.turns).toMatchObject([{ end: { how: 'silent', at: events.at(-1)?.ts } }]);
  });

  it('have nothing said on the way when only the number of a hidden word is another one', () => {
    const saidIn = (words: string) =>
      sessionFrom((b) => [
        b.turnStarted('Set it'),
        b.message('[API_KEY#1] is set.'),
        b.turnEnded(words),
      ]).page.way.said;
    expect(saidIn('[API_KEY#2] is set.')).toBeUndefined();
    expect(saidIn('[API_KEY#2] is in the file.')).toBe(true);
  });

  it('count the lines of their own steps in a file that others changed too', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('One'),
      b.edit('e1', '/repo/app/src/a.ts', 5, 2),
      b.turnEnded('Done.'),
      b.turnStarted('Two'),
      b.edit('e2', '/repo/app/src/a.ts', 1, 1),
      b.edit('e3', '/repo/app/src/b.ts', 4, 0),
      b.turnEnded('Done.'),
    ]);
    expect(page.turns.map(({ did }) => did.files)).toMatchObject([
      { files: 1, added: 5, removed: 2 },
      { files: 2, added: 5, removed: 1 },
    ]);
    expect(page.files.sum).toMatchObject({ files: 2, added: 10, removed: 3 });
  });

  it('say over how many changes the lines are added up, when a line may count twice', () => {
    const says = (tell: Tell) => {
      const { files, turns } = pageFrom(tell);
      return {
        sum: say.lines(files.sum, true),
        list: files.list.map((file) => [say.newOrGone(file), say.lines(file)]),
        turns: turns.map(({ did }) => say.lines(did.files, true)),
      };
    };
    const [a, b2] = ['/repo/app/src/a.ts', '/repo/app/src/b.ts'];
    // One line that was changed three times, and a file with a single change.
    expect(
      says((b) => [
        b.turnStarted('One'),
        ...['e1', 'e2'].flatMap((id) => b.edit(id, a, 1, 1)),
        b.edit('e3', b2, 1, 1),
        b.turnEnded('Done.'),
        b.turnStarted('Two'),
        b.edit('e4', a, 1, 1),
        b.turnEnded('Done.'),
      ]),
    ).toEqual({
      sum: '+4 −4 lines in 4 changes',
      list: [
        ['3 changes', '+3 −3'],
        [undefined, '+1 −1'],
      ],
      turns: ['+3 −3 lines in 3 changes', '+1 −1 lines'],
    });
    // Lines that only came, or only went, are the same at the end.
    expect(
      says(
        doing((b) => [
          ...['e1', 'e2'].flatMap((id) => b.edit(id, a, 2, 0)),
          ...['e3', 'e4'].flatMap((id) => b.edit(id, b2, 0, 1)),
        ]),
      ),
    ).toEqual({
      sum: '+4 −2 lines',
      list: [
        [undefined, '+4'],
        [undefined, '−2'],
      ],
      turns: ['+4 −2 lines'],
    });
  });

  it('count a file at the request that deleted or moved it, also without a list of the changes', () => {
    const later = (command: string) =>
      pageFrom((b) => [
        b.turnStarted('One'),
        b.edit('e1', '/repo/app/src/a.ts', 5, 2),
        b.turnEnded('Done.'),
        b.turnStarted('Two'),
        b.command('c1', command, '', { exitCode: 0 }),
        b.turnEnded('Done.'),
      ]).turns.map(({ did }) => did.files);
    const [none, first] = [
      { made: 0, perhaps: 0, added: 0, removed: 0 },
      { files: 1, made: 0, gone: 0, perhaps: 0, added: 5, removed: 2 },
    ];
    // How many lines went with it is not recorded.
    expect(later('rm src/a.ts')).toEqual([first, { ...none, files: 1, gone: 1, least: true }]);
    expect(later('git mv src/a.ts src/b.ts')).toEqual([first, { ...none, files: 1, gone: 0 }]);
    expect(later('cat src/a.ts')).toEqual([first, { ...none, files: 0, gone: 0 }]);
  });

  it('count a new file at the request that made it, also when a later one gave it another name', () => {
    const { files, turns } = pageFrom((b) => [
      b.turnStarted('One'),
      b.toolCalled('w1', 'Write', { kind: 'fileWrite', path: '/repo/app/src/a.ts' }),
      b.toolCompleted('w1', 'Write', {
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/app/src/a.ts',
            change: 'add',
            applied: true,
            linesAdded: 2,
            linesRemoved: 0,
          },
        ],
      }),
      ...[b.turnEnded('Done.'), b.turnStarted('Two')],
      b.command('c1', 'git mv src/a.ts src/b.ts', '', { exitCode: 0 }),
      b.command('c2', 'git mv src/b.ts src/c.ts', '', { exitCode: 0 }),
      b.turnEnded('Done.'),
    ]);
    expect([files.sum, ...turns.map(({ did }) => did.files)].map((one) => say.files(one))).toEqual([
      '1 file, new',
      '1 file, new',
      '1 file',
    ]);
  });

  it('are whole for the last four, short before that, and 20 of them are listed', () => {
    const long = 'word '.repeat(100).trim();
    const { page, state, around } = sessionFrom((b) =>
      Array.from({ length: 23 }, () => [b.turnStarted(long), b.turnEnded(long)]),
    );
    expect([page.requests, page.turns.length, page.turns[0]?.n]).toEqual([23, 20, 4]);
    const texts = page.turns.map(({ asked }) => [asked?.text.length, asked?.left]);
    // Whole words up to 150 characters.
    expect(texts).toEqual([...Array(16).fill([149, 350]), ...Array(4).fill([499, undefined])]);
    expect(moreTurns(state, 4, around)).toMatchObject({
      turns: [{ n: 1 }, { n: 2 }, { n: 3 }],
      more: 0,
    });
    expect(wholeTurn(state, 'p1', around)?.asked?.text).toBe(long);
    expect(wholeTurn(state, 'p99', around)).toBeUndefined();
  });

  it('come on a press, 50 at a time, the newest first of all', () => {
    const { state, around } = sessionFrom((b) =>
      Array.from({ length: 80 }, () => [b.turnStarted('Go on.'), b.turnEnded('Done.')]),
    );
    const first = moreTurns(state, 61, around);
    expect([first.turns?.length, first.turns?.at(-1)?.n, first.more]).toEqual([50, 60, 10]);
    const rest = moreTurns(state, first.turns?.[0]?.n ?? 0, around);
    expect([rest.turns?.length, rest.more]).toEqual([10, 0]);
  });
});

describe('the changed files', () => {
  it('stand in the order in which they changed first', () => {
    const { list } = pageFrom(
      doing((b) => [
        b.edit('e1', '/repo/app/src/a.ts', 1, 1),
        b.edit('e2', '/repo/app/src/b.ts', 1, 1),
        b.edit('e3', '/repo/app/src/a.ts', 2, 0),
      ]),
    ).files;
    expect(list).toMatchObject([
      { path: 'src/a.ts', changes: 2, added: 3, removed: 1, step: 'e3' },
      { path: 'src/b.ts', changes: 1 },
    ]);
  });

  /** One change of a file by a tool, as its record tells it. */
  const changing = (id: string, path: string, more: object) => (b: EventBuilder) => {
    const change = {
      path,
      change: 'update',
      linesAdded: 0,
      linesRemoved: 0,
      applied: true,
      ...more,
    };
    return [
      b.toolCalled(id, 'Edit', { kind: 'fileEdit', path }),
      b.toolCompleted(id, 'Edit', { kind: 'fileChanges', changes: [change] } as ToolResult),
    ];
  };
  const a = '/repo/app/src/a.ts';

  it('count the lines of a new file as it stands now', () => {
    const { files } = pageFrom(
      doing((b) => [
        changing('e1', a, { change: 'add', linesAdded: 40 })(b),
        changing('e2', a, { linesAdded: 3, linesRemoved: 5 })(b),
      ]),
    );
    expect(files.list).toMatchObject([{ made: true, added: 38, removed: 0, changes: 2 }]);
    expect(files.sum).toMatchObject({ made: 1, added: 38, removed: 0 });
    expect(say.lines(files.sum, true)).toBe('+38 lines');
    // Without the lines of each change the numbers are a floor, and nothing is taken off them.
    const floor = pageFrom(
      doing((b) => [
        changing('e1', a, { change: 'add', linesAdded: 40 })(b),
        changing('e2', a, { linesUnknown: true })(b),
      ]),
    ).files.list;
    expect(floor).toMatchObject([{ made: true, added: 40, least: true }]);
  });

  it('lack only the lines of the last change, when an earlier one has them', () => {
    const says = (tell: Tell) => pageFrom(doing(tell)).files.list.map((one) => say.noLines(one));
    const unknown = changing('e2', a, { linesUnknown: true });
    expect(says((b) => [b.edit('e1', a, 2, 1), unknown(b)])).toEqual([
      'lines of the last change not recorded',
    ]);
    expect(says((b) => [unknown(b)])).toEqual(['changed lines not recorded']);
    const both = [changing('e1', a, { linesUnknown: true }), unknown];
    expect(says((b) => both.map((one) => one(b)))).toEqual(['changed lines not recorded']);
  });

  it('call a moved file moved, without new lines', () => {
    const { list } = pageFrom(
      doing((b) => [
        changing('e1', '/repo/app/lib/a.ts', { change: 'move', movedFrom: a })(b),
        b.command('c1', 'ls lib', 'a.ts', { exitCode: 0 }),
      ]),
    ).files;
    expect(list).toMatchObject([{ path: 'lib/a.ts', from: 'src/a.ts', added: 0, removed: 0 }]);
  });

  /** Git lists a moved file as a new one and as one that is gone. */
  const moving = (id: string, lines: number, more: Partial<FileChange> = {}) => {
    const change = { applied: true, linesAdded: 0, linesRemoved: 0 };
    const files: FileChange[] = [
      { ...change, path: a, change: 'delete', linesRemoved: lines },
      { ...change, path: '/repo/app/lib/a.ts', change: 'add', linesAdded: lines, ...more },
    ];
    return (b: EventBuilder) => [
      began(b, id, 'git mv src/a.ts lib/a.ts'),
      b.toolCompleted(
        id,
        'Bash',
        result({
          exit: { code: 0, observation: 'explicit' },
          changed: { files, complete: true },
        }),
      ),
    ];
  };

  it('have no new lines when Git moved them, and keep the name from which they came', () => {
    const moved = pageFrom(doing((b) => [moving('c1', 40)(b)]));
    const [file] = moved.files.list;
    expect(file).toMatchObject({ path: 'lib/a.ts', from: 'src/a.ts', added: 0, removed: 0 });
    // That it has no changed lines is known, so nothing is missing.
    expect([file?.hunks, file && say.noLines(file)]).toEqual([[], undefined]);
    expect(moved.files.sum).toMatchObject({ files: 1, added: 0, removed: 0 });
    expect(moved.turns[0]?.did.files).toMatchObject({ files: 1, added: 0, removed: 0 });

    const changed = pageFrom((b) => [
      b.turnStarted('Correct it'),
      b.edit('e1', a, 2, 1),
      moving('c1', 41)(b),
      b.turnEnded('Corrected and moved.'),
      b.turnStarted('Once more'),
      b.edit('e2', '/repo/app/lib/a.ts', 5, 3),
      b.turnEnded('Done.'),
    ]);
    expect(changed.files.list).toMatchObject([
      { path: 'lib/a.ts', from: 'src/a.ts', added: 7, removed: 4, changes: 2 },
    ]);
    // That Git moved it is no change of its lines.
    expect(changed.turns.map(({ did }) => say.lines(did.files, true))).toEqual([
      '+2 −1 lines',
      '+5 −3 lines',
    ]);
    expect(say.lines(changed.files.sum, true)).toBe('+7 −4 lines in 2 changes');
    // The lines of the edit before the move are still those of the last change.
    const [last] = pageFrom(
      doing((b) => [b.edit('e1', a, 1, 1, ['-one', '+two']), moving('c1', 41)(b)]),
    ).files.list;
    expect(last).toMatchObject({ changes: 1, hunks: [{ lines: ['-one', '+two'] }] });
    expect(last && [say.noLines(last), say.lastOf(last)]).toEqual([undefined, undefined]);
    // Changed on its way: then the numbers are the least that it can be.
    const other = pageFrom(doing((b) => [moving('c1', 40, { linesAdded: 44 })(b)])).files.list;
    expect(other).toMatchObject([{ from: 'src/a.ts', added: 4, least: true }]);
  });

  it('come from the place that they had first, and from none when they are back or were replaced', () => {
    const fromOf = (...commands: string[]) =>
      pageFrom(
        doing((b) => [
          b.edit('e1', a, 2, 1),
          ...commands.map((command, at) => b.command(`c${at}`, command, '', { exitCode: 0 })),
        ]),
      ).files.list.map(({ path, from }) => [path, from]);
    const once = 'git mv src/a.ts lib/a.ts';
    expect(fromOf(once)).toEqual([['lib/a.ts', 'src/a.ts']]);
    expect(fromOf(once, 'git mv lib/a.ts lib/b.ts')).toEqual([['lib/b.ts', 'src/a.ts']]);
    expect(fromOf(once, 'git mv lib/a.ts src/a.ts')).toEqual([['src/a.ts', undefined]]);
    // Written beside it and put in its place: that is a change of the file.
    expect(fromOf("sed 's/a/b/' src/a.ts > src/tmp && mv src/tmp src/a.ts")).toEqual([
      ['src/a.ts', undefined],
    ]);
  });

  it('keep the lines of a file with secrets to themselves, and say so', () => {
    const { list } = pageFrom(
      doing((b) => [b.edit('e1', '/repo/app/.env', 1, 0, ['+TOKEN=abc'])]),
    ).files;
    expect(list).toMatchObject([{ path: '.env', withheld: true }]);
    expect(list[0]?.hunks).toBeUndefined();
  });

  it('do not show the lines of an earlier change as those of the last', () => {
    const { list } = pageFrom(
      doing((b) => [
        b.edit('e1', a, 2, 1),
        changing('e2', a, { linesAdded: 7, linesRemoved: 4 })(b),
      ]),
    ).files;
    expect(list).toMatchObject([{ added: 9, removed: 5 }]);
    expect(list[0]?.hunks).toBeUndefined();
  });

  it('outside of the project are named apart', () => {
    const { files } = pageFrom(
      doing((b) => [
        b.edit('e1', a, 1, 0),
        b.edit('e2', '/repo/other/b.ts', 1, 0),
        changing('e3', '/tmp/c.ts', { change: 'add', linesAdded: 1 })(b),
      ]),
    );
    expect(files).toMatchObject({
      sum: { files: 1 },
      outside: { files: 2, scratch: 1, paths: ['/repo/other/b.ts', '/tmp/c.ts'] },
    });
    // The log of a check is no change that anybody has to know of.
    const written = checks(['npm test > ../other/out.txt; jq .a b.json > ../other/d.json']).page;
    expect(written.files.outside).toMatchObject({ perhaps: 1, paths: ['/repo/other/d.json'] });
  });

  it('that another agent could not open are counted by the daemon', () => {
    const tell: Tell = (b) => [b.turnStarted('Do it'), b.edit('e1', '/repo/app/.env', 1, 0)];
    expect(sessionFrom(tell, { closed: 1 }).page.files.closed).toBe(1);
    expect(sessionFrom(tell, { closed: 0 }).page.files).not.toHaveProperty('closed');
  });
});

describe('calls of one message', () => {
  it('begin one after the other, so a run sees the change that stands before it', () => {
    const { page } = sessionFrom((b) => {
      const hook = (one: StoredEvent): StoredEvent => ({
        ...one,
        source: { ...one.source, channel: 'hook' },
      });
      const start = b.turnStarted('Do it');
      const [called, changed] = b.edit('e1', '/repo/app/src/a.ts', 1, 1);
      const [begun, ended] = b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 });
      if (!called || !changed || !begun || !ended) throw new Error('Two calls');
      // The record has both calls at the time of their message. A hook comes when one begins.
      const written = { ...begun, id: `${begun.id}:written`, ts: called.ts };
      return [start, called, written, hook(changed), hook(begun), hook(ended)].map(
        (one, index) => ({ ...one, seq: index + 1 }),
      );
    });
    expect(page.facts.runs).toMatchObject([{ end: 'passed' }]);
    expect(page.facts.after[0]?.changed).toEqual([]);
  });
});

describe('the branch', () => {
  const now = (b: EventBuilder, id: string, gitBranch: string) =>
    b.raw({ id, kind: 'session.updated', gitBranch });
  const test = (b: EventBuilder, id: string, check: string) =>
    b.command(id, check, PASSED, { exitCode: 0 });
  const failed = (b: EventBuilder, id: string, check: string) =>
    b.command(id, check, '      Tests  1 failed (1)\n', { exitCode: 0 });
  const branches = (tell: Tell) => {
    const { branch, switched, facts } = pageFrom(doing(tell));
    const runs = facts.runs.map((run) => [run.check, run.branch]);
    return { branch, switched, runs: Object.fromEntries(runs) };
  };
  const [first, second, third] = ['npm test', 'npm run lint', 'npm run build'];

  it('is the last one, and each run has its own when there were several', () => {
    expect(branches((b) => [now(b, '1', 'main'), test(b, 'c1', first)])).toEqual({
      ...{ branch: 'main', switched: undefined },
      runs: { [first]: undefined },
    });
    const there = branches((b) => [
      ...[now(b, '1', 'main'), test(b, 'c1', first), now(b, '2', 'later'), test(b, 'c2', second)],
      ...[now(b, '3', 'main'), test(b, 'c3', third)],
    ]);
    expect(there).toEqual({
      ...{ branch: 'main', switched: true },
      runs: { [first]: 'main', [second]: 'later', [third]: 'main' },
    });
  });

  it('is not told of a run when the record names it only now and then', () => {
    // A program that names its branch when it is started, and was started twice.
    const starts = (b: EventBuilder, id: string, gitBranch: string) =>
      b.raw({ id, kind: 'session.started', cwd: '/repo/app', gitBranch });
    const { runs } = branches((b) => [
      ...[starts(b, '1', 'main'), test(b, 'c1', first)],
      ...[starts(b, '2', 'later'), test(b, 'c2', second)],
    ]);
    expect(runs).toEqual({ [first]: undefined, [second]: 'later' });

    // Another one was found by a look with git at the end of the request.
    const look = (b: EventBuilder, trigger: 'session.started' | 'turn.ended', branch: string) =>
      b.raw({ id: trigger, kind: 'git.snapshot', trigger, repoRoot: '/repo/app', branch });
    const found = pageFrom((b) => [
      ...[starts(b, '1', 'main'), look(b, 'session.started', 'main'), b.turnStarted('Do it')],
      ...[test(b, 'c1', first), b.turnEnded('Done.'), look(b, 'turn.ended', 'later')],
    ]);
    expect(found).toMatchObject({ branch: 'later', switched: true });
    expect(found.facts.runs.map(({ branch }) => branch)).toEqual([undefined]);
  });

  it('follows a git switch that worked for Codex and keeps the earlier branch on its run', () => {
    const b = new EventBuilder('codex:switch');
    const source = { provider: 'codex' as const, channel: 'rollout' as const };
    const events: StoredEvent[] = [
      { ...b.sessionStarted('/repo/app'), source, gitBranch: 'main' } as StoredEvent,
      { ...b.turnStarted('Switch'), source } as StoredEvent,
      ...b
        .command('c1', 'npm test', '      Tests  1 failed (1)\n', { exitCode: 1 })
        .map((e) => ({ ...e, source }) as StoredEvent),
      ...b
        .command(
          'c2',
          'git commit -qam "Leave free items out" && git switch -c later',
          "[main 44cc39f] Leave free items out\nSwitched to a new branch 'later'\n",
          { exitCode: 0 },
        )
        .map((e) => ({ ...e, source }) as StoredEvent),
    ];
    const state = stateOf(events, { id: b.sessionId, program: 'codex', cwd: '/repo/app' });
    const page = pageOf(state, Date.parse('2026-08-16T12:00:00.000Z'), toldIn(events));
    expect(page).toMatchObject({ branch: 'later', switched: true });
    expect(rowOf(page).branch).toBe('later');
    expect(page.facts.runs.map(({ branch }) => branch)).toEqual(['main']);
  });

  it('is not told of a run whose command went to another one', () => {
    // The record names the new one with what came back of the command.
    const started = (b: EventBuilder, id: string, command: string) =>
      b.toolCalled(id, 'Bash', { kind: 'command', command });
    const ended = (b: EventBuilder, id: string) =>
      b.toolCompleted(id, 'Bash', {
        ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
        ...{ outputExcerpt: PASSED, outputChars: PASSED.length, truncated: false },
      });
    const { runs } = branches((b) => [
      ...[now(b, '1', 'main'), started(b, 'c1', first), now(b, '2', 'later'), ended(b, 'c1')],
      ...[now(b, '3', 'main'), started(b, 'c2', `gh pr checkout 12 && ${second}`), ended(b, 'c2')],
      ...[now(b, '4', 'pr-12'), test(b, 'c3', `git switch main && ${third}; git switch -`)],
      test(b, 'c4', 'git checkout main -- src/a.ts && npm run typecheck'),
    ]);
    expect(runs).toEqual({
      [first]: undefined,
      [second]: undefined,
      [third]: undefined,
      'npm run typecheck': 'pr-12',
    });
  });

  it('is not told of a run whose command came back to the only one that the record names', () => {
    const there = `git checkout main && ${first}; git checkout fix`;
    const long = `cat > notes.txt <<'END'\n${'a line\n'.repeat(250)}END\n`;
    for (const command of [there, `${long}${there}`]) {
      const found = branches((b) => [now(b, '1', 'fix'), failed(b, 'c1', command)]);
      expect(found).toEqual({ branch: 'fix', switched: true, runs: { [first]: undefined } });
      // A pass there says nothing about the files on this one.
      const passed = pageFrom(doing((b) => [now(b, '1', 'fix'), test(b, 'c1', command)]));
      expect(passed).toMatchObject({ branch: 'fix', switched: true });
      expect(passed.facts).toMatchObject({ runs: [], apart: [{ kind: 'other', on: 'main' }] });
    }
  });

  it.each<[before: string, goes: boolean]>([
    ...[
      ...['git checkout main', 'git checkout -b fix/a.b', 'git -C . checkout -q v1.0'],
      ...['git checkout main --', 'git --no-pager switch release/0.10', 'gh pr checkout 12'],
    ].map((before): [string, boolean] => [before, true]),
    ...[
      ...['git checkout .', 'git checkout src/a.ts', 'git checkout HEAD -- src/a.ts'],
      ...['git log --grep checkout', 'git commit -am "Now switch to it"', 'git restore a.ts'],
    ].map((before): [string, boolean] => [before, false]),
  ])('is told of a run behind a command that takes only files: %s', (before, goes) => {
    const { runs } = branches((b) => [
      ...[now(b, '1', 'main'), test(b, 'c1', second), now(b, '2', 'fix')],
      test(b, 'c2', `${before} && ${first}`),
    ]);
    expect(runs).toEqual({ [first]: goes ? undefined : 'fix', [second]: 'main' });
  });

  describe('in a record that names it only at the start', () => {
    const go = (b: EventBuilder, id: string, command: string) =>
      b.command(id, command, '', { exitCode: 0 });
    /** What a page says of these steps, when they are of Codex. */
    const inCodex = (tell: Tell) => {
      const { events } = sessionFrom((b) => [
        b.raw({ id: 'start', kind: 'session.started', cwd: '/repo/app', gitBranch: 'main' }),
        ...tell(b),
      ]);
      const state = stateOf(events, { id: 'codex:x', program: 'codex', cwd: '/repo/app' });
      const { branch, switched, facts } = pageOf(state, LOOKED_AT, toldOf(state, events));
      return [branch, switched, ...facts.runs.map((run) => `${run.check}: ${run.branch}`).sort()];
    };

    it('is told of what ran before and after a switch that worked, and not behind an unsure one', () => {
      for (const command of ['git switch -c later', 'cd web && git checkout -b later main'])
        expect(
          inCodex((b) => [test(b, 'c1', first), go(b, 'g', command), test(b, 'c2', second)]),
        ).toEqual(['later', true, 'npm run lint: later', 'npm test: main']);
      expect(
        inCodex((b) => [
          test(b, 'c1', first),
          go(b, 'g', 'git switch -c later 2>/dev/null; true'),
          test(b, 'c2', second),
        ]),
      ).toEqual([undefined, true, 'npm run lint: undefined', 'npm test: main']);
      expect(inCodex((b) => [go(b, 'g', 'git checkout HEAD~1'), failed(b, 'c1', first)])).toEqual([
        undefined,
        true,
        'npm test: undefined',
      ]);
      // It came back, or another agent went there in the same folder.
      const away = (b: EventBuilder) =>
        go(b, 'g1', 'git switch later').map((one) => ({ ...one, agentId: 'h1' }) as StoredEvent);
      expect(
        inCodex((b) => [away(b), failed(b, 'c1', first), go(b, 'g2', 'git switch main')]),
      ).toEqual([undefined, true, 'npm test: undefined']);
    });

    it('is told as long as nothing went anywhere, also where a person did not allow it', () => {
      const refused = (b: EventBuilder) => [
        b.toolCalled('g', 'exec_command', { kind: 'command', command: 'git switch later' }),
        b.raw({
          ...{ id: 'no', kind: 'tool.failed', callId: 'g', toolName: 'exec_command' },
          ...{ errorExcerpt: 'rejected by user', cause: 'rejected' },
        }),
      ];
      const files = (b: EventBuilder) => go(b, 'g', 'git checkout -- src/a.ts');
      for (const step of [refused, files])
        expect(inCodex((b) => [...step(b), test(b, 'c1', first)])).toEqual([
          ...['main', undefined],
          'npm test: undefined',
        ]);
    });

    it('is told of what ran while the agent was on another one', () => {
      const back = (b: EventBuilder) => [
        ...[go(b, 'g1', 'git switch later'), failed(b, 'c1', first)],
        ...go(b, 'g2', 'git switch main'),
        b.raw({
          ...{ id: 'look', kind: 'git.snapshot', trigger: 'turn.ended', repoRoot: '/repo/app' },
          branch: 'main',
        }),
      ];
      expect(inCodex(back)).toEqual(['main', true, 'npm test: later']);
    });

    it('is the one that a look with git found after that', () => {
      const look = (b: EventBuilder, branch?: string) =>
        b.raw({
          ...{ id: 'look', kind: 'git.snapshot', trigger: 'turn.ended', repoRoot: '/repo/app' },
          ...(branch ? { branch } : {}),
        });
      const told = (branch?: string) =>
        inCodex((b) => [go(b, 'g', 'git switch later'), test(b, 'c1', first), look(b, branch)]);
      expect(told('later')).toEqual(['later', true, 'npm test: later']);
      // On no branch at all.
      expect(told()).toEqual([undefined, true, 'npm test: undefined']);
    });

    it('marks a switch as switched even when the session started without a branch', () => {
      const { events } = sessionFrom((b) => [
        b.raw({ id: 'start', kind: 'session.started', cwd: '/repo/app' }),
        failed(b, 'c1', first),
        go(b, 'g', 'git switch -c later'),
      ]);
      const state = stateOf(events, { id: 'opencode:x', program: 'opencode', cwd: '/repo/app' });
      const page = pageOf(state, LOOKED_AT, toldOf(state, events));
      expect(page).toMatchObject({ branch: 'later', switched: true });
      expect(page.facts.runs.map(({ branch }) => branch)).toEqual([undefined]);
    });
  });

  it('is not told of a run by another agent, which may have gone to one of its own', () => {
    const { runs } = branches((b) => [
      ...[now(b, '1', 'main'), now(b, '2', 'later')],
      ...test(b, 'c1', first).map((event) => ({ ...event, agentId: 'h1' }) as StoredEvent),
    ]);
    expect(runs).toEqual({ [first]: undefined });
  });
});

describe('the model', () => {
  it('is the last one, and all of them stand in their order when there were several', () => {
    const now = (b: EventBuilder, id: string, model: string) =>
      b.raw({ id, kind: 'session.updated', model });
    const one = pageFrom(doing((b) => [now(b, '1', 'opus')]));
    expect([one.model, one.models]).toEqual(['opus', undefined]);
    const two = pageFrom(doing((b) => [now(b, '1', 'opus'), now(b, '2', 'haiku')]));
    expect([two.model, two.models]).toEqual(['haiku', ['opus', 'haiku']]);
    const back = pageFrom(
      doing((b) => [now(b, '1', 'opus'), now(b, '2', 'haiku'), now(b, '3', 'opus')]),
    );
    expect([back.model, back.models]).toEqual(['opus', ['opus', 'haiku']]);
    // The last message was one of Claude Code itself.
    const own = pageFrom(doing((b) => [now(b, '1', 'opus'), now(b, '2', '<synthetic>')]));
    expect([own.model, own.models]).toEqual(['opus', undefined]);
  });
});

describe('what goes on in the background', () => {
  const MINUTE = 60_000;
  const behind =
    (id: string, command: string): Tell =>
    (b) => [
      b.toolCalled(id, 'Bash', { kind: 'command', command, background: true }),
      b.toolCompleted(id, 'Bash', {
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt: 'Command running in background with ID: b1. Output is being written to: x',
        outputChars: 0,
        truncated: false,
        background: true,
      }),
    ];
  const helper =
    (id: string): Tell =>
    (b) => [
      b.toolCalled(`call-${id}`, 'Agent', {
        kind: 'subagent',
        description: 'Look for it',
        background: true,
      }),
      b.toolCompleted(`call-${id}`, 'Agent', {
        kind: 'subagent',
        agentId: id,
        status: 'launched',
      }),
    ];
  /** The line about it, so many minutes after the last entry. */
  const line = (tells: Tell[], after = 1, then: Tell = () => []) => {
    const tell: Tell = (b) => [
      b.turnStarted('Do it'),
      ...tells.flatMap((one) => [...one(b)]),
      b.turnEnded('It is on its way.'),
      ...then(b),
    ];
    const { events } = sessionFrom(tell);
    const last = Date.parse(events.at(-1)?.ts ?? '');
    const { page } = sessionFrom(tell, {}, last + after * MINUTE);
    expect(page.state).toBe('answered');
    return say.background(page.facts);
  };

  it('stands beside an answer while it has no end', () => {
    expect(line([helper('h1'), behind('c1', 'npm run watch')])).toBe(
      'Still running in the background: 1 subagent, npm run watch.',
    );
    expect(line([helper('h1'), helper('h2')])).toBe(
      'Still running in the background: 2 subagents.',
    );
    expect(line([])).toBeUndefined();
    // Its end: a report, and the result that a notice brings.
    const ends: Tell = (b) => [
      b.subagentEnded('h1', 'Found.'),
      b.toolCompleted('c1', 'Bash', {
        kind: 'command',
        exit: { code: 0, observation: 'explicit' },
        outputExcerpt: '',
        outputChars: 0,
        truncated: true,
      }),
    ];
    const both = [helper('h1'), behind('c1', 'npm run watch')];
    expect(line(both, 1, ends)).toBeUndefined();
    expect(line(both, 1, (b) => [b.subagentEnded('h1', 'Found.')])).toBe(
      'Still running in the background: npm run watch.',
    );
  });

  it('is not said to run on when nothing came for a quarter of an hour', () => {
    const both = [helper('h1'), behind('c1', 'npm run watch')];
    expect(line(both, 15)).toMatch(/^Still running/);
    expect(line(both, 16)).toBe(
      'Started in the background, no completion recorded: 1 subagent, npm run watch.',
    );
  });

  it('is over with the program that ran it', () => {
    const both = [helper('h1'), behind('c1', 'npm run watch')];
    expect(line(both, 1, (b) => [b.sessionEnded()])).toBeUndefined();
    const again =
      (reason: string): Tell =>
      (b) => [b.raw({ id: `again:${reason}`, kind: 'session.started', cwd: '/repo/app', reason })];
    expect(line(both, 1, again('resume'))).toBeUndefined();
    expect(line(both, 1, again('compact'))).toMatch(/^Still running/);
  });

  /** The agent stops something, with the answer of Claude Code or of an older one. */
  const stop =
    (id: string, answer: object | string, tool = 'TaskStop'): Tell =>
    (b) => [
      b.toolCalled(id, tool, { kind: 'other', summary: tool }),
      typeof answer === 'string'
        ? b.toolFailed(id, tool, answer)
        : b.toolCompleted(id, tool, { kind: 'generic', excerpt: JSON.stringify(answer) }),
    ];
  const stopped = (command: string, mark = 'b1') => ({
    message: `Successfully stopped task: ${mark} (${command})`,
    ...{ task_id: mark, task_type: 'local_bash', command },
  });

  it('is over when the agent stopped it itself', () => {
    const [dev, docs] = [behind('c1', 'npm run dev'), behind('c2', 'npm run dev:docs')];
    expect(line([dev, stop('s1', stopped('npm run dev'))])).toBeUndefined();
    const older = { message: 'Successfully killed shell: b1 (npm run dev)', shell_id: 'b1' };
    expect(line([dev, stop('s1', older, 'KillShell')])).toBeUndefined();
    // Of two commands that begin alike it is the one that it names.
    const left = 'Still running in the background: npm run dev';
    expect(line([dev, docs, stop('s1', stopped('npm run dev:docs'))])).toBe(`${left}.`);
    expect(line([dev, docs, stop('s1', stopped('npm run dev'))])).toBe(`${left}:docs.`);
    // Begun once more, or twice and stopped once, it still runs.
    const again = behind('c3', 'npm run dev');
    expect(line([dev, stop('s1', stopped('npm run dev')), again])).toBe(`${left}.`);
    expect(line([dev, again, stop('s1', stopped('npm run dev'))])).toBe(`${left}.`);
    expect(line([dev, stop('s1', 'No task found with ID: b1')])).toBe(`${left}.`);
  });

  it('is over with a helper that the agent stopped, and with a command too long to be told whole', () => {
    const report = { ...stopped('Look for it', 'h1'), task_type: 'local_agent' };
    expect(line([helper('h1'), helper('h2'), stop('s1', report)])).toBe(
      'Still running in the background: 1 subagent.',
    );
    const long = `PORT=3000 node -e "require('http')\n${'// a server\n'.repeat(60)}"`;
    expect(line([behind('c1', 'top'), behind('c2', long), stop('s1', stopped(long))])).toBe(
      'Still running in the background: top.',
    );
  });

  it('is not said to run on when nobody knows what the agent stopped', () => {
    const both = [helper('h1'), behind('c1', 'npm run dev')];
    expect(line([...both, stop('s1', { message: 'Stopped.' })])).toBeUndefined();
    expect(line([...both, stop('s1', {}), behind('c2', 'top')])).toMatch(/background: top\.$/);
  });

  it('is a check without a result when the agent stopped it', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Watch the tests'),
      ...behind('c1', 'npx vitest --watch')(b),
      ...behind('c2', 'npm test')(b),
      ...stop('s1', stopped('npm test'))(b),
    ]);
    expect(page.facts.started).toEqual([]);
    expect(page.facts.runs).toMatchObject([{ check: 'npm test', end: 'unknown', why: 'broken' }]);
    const [run] = page.facts.runs;
    expect(run && say.why(page, run)).toBe(
      'The command was interrupted, and no end of this check is recorded.',
    );
  });

  it('is named short, and what stands elsewhere is not named twice', () => {
    const long = `npm run watch -- --folder ${'src/part '.repeat(20)}`.trim();
    const names = ['npm run dev', long, 'node server.js\n  --port 1', 'npm run docs', 'top'];
    expect(line(names.map((name, at) => behind(`c${at}`, name)))).toBe(
      'Still running in the background: npm run dev, npm run watch -- --folder src/part…, node server.js ⏎ --port 1, 2 more commands.',
    );
    // A check has a line of its own, and a helper that the agent waited for is no such work.
    const check = sessionFrom((b) => [
      b.turnStarted('Do it'),
      ...behind('c1', 'npm test')(b),
      b.turnEnded('It is on its way.'),
    ]).page.facts;
    expect(check.started).toHaveLength(1);
    expect(check).not.toHaveProperty('background');
    const waited = sessionFrom((b) => [
      b.turnStarted('Do it'),
      b.subagentStarted('h1', 'general-purpose', 'Look for it'),
    ]).page.facts;
    expect(waited).not.toHaveProperty('background');
  });
});

describe('the list of the agent', () => {
  it('is no step when it is marked, but a plan that the agent shows is one', () => {
    const plan = (b: EventBuilder, id: string, tool: string) =>
      b.toolCalled(id, tool, { kind: 'plan' });
    const { page, state, events, around } = sessionFrom(
      doing((b) => [
        ...[plan(b, 't1', 'TodoWrite'), plan(b, 't2', 'TaskUpdate'), plan(b, 't3', 'ExitPlanMode')],
        b.command('c1', 'ls', '', { exitCode: 0 }),
      ]),
    );
    expect([page.way.steps, page.turns[0]?.did.steps]).toEqual([2, 2]);
    const listed = wayOf(state, events, around, 'p1')?.entries.map(({ id }) => id);
    expect(listed).toEqual(['t3', 'c1']);
    expect(requestOfStep(state, around, 't1')).toBeUndefined();
  });
});

describe('a new file', () => {
  it('has its lines in its record when the agent wrote it itself', () => {
    const add = (path: string) => ({
      ...{ path: `/repo/app/${path}`, change: 'add' as const, applied: true },
      ...{ linesAdded: 3, linesRemoved: 0 },
    });
    const { page } = sessionFrom(
      doing((b) => [
        b.toolCalled('w1', 'Write', { kind: 'fileWrite', path: '/repo/app/src/a.ts' }),
        b.toolCompleted('w1', 'Write', { kind: 'fileChanges', changes: [add('src/a.ts')] }),
        began(b, 'c1', 'cp src/a.ts src/b.ts'),
        b.toolCompleted(
          ...(['c1', 'Bash'] as const),
          result({
            exit: { code: 0, observation: 'explicit' },
            changed: { files: [add('src/b.ts')], complete: true },
          }),
        ),
        b.edit('e1', '/repo/app/src/c.ts', 1, 1),
      ]),
    );
    expect(page.files.list.map((file) => [file.path, say.noLines(file)])).toEqual([
      ['src/a.ts', 'New file. Its lines are in the original record.'],
      ['src/b.ts', 'New file'],
      ['src/c.ts', undefined],
    ]);
  });

  it('are not called missing when they come on a press', () => {
    const lines = Array.from(
      { length: 30 },
      (_, n) => `${n % 2 ? '+' : '-'}${'x'.repeat(100)}${n}`,
    );
    const { files } = pageFrom(
      doing((b) =>
        Array.from({ length: 40 }, (_, n) =>
          b.edit(`e${n}`, `/repo/app/src/f${n}.ts`, 15, 15, lines),
        ),
      ),
    );
    const later = files.list.filter((file) => !file.hunks);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every(({ left }) => left)).toBe(true);
    expect(files.list.flatMap((file) => say.noLines(file) ?? [])).toEqual([]);
  });
});

describe('commands that may have written files', () => {
  it('are more than those listed when the state could not keep them all', () => {
    const files = (n: number) =>
      pageFrom(
        doing((b) =>
          Array.from({ length: n }, (_, at) =>
            b.command(`c${at}`, `npx prettier --write packages/p${at}`, '', { exitCode: 0 }),
          ),
        ),
      ).files;
    expect(files(3).wroteMore).toBeUndefined();
    expect(files(60).wroteMore).toBe(true);
  });
});

describe('a number that was changed in a test', () => {
  const numbers = (lines: string[], path = '/repo/app/test/price.test.ts') =>
    pageFrom(doing((b) => [b.edit('e1', path, 1, 1, lines)])).facts.numbers;
  const before = '-  expect(total).toBe(12);';
  const now = '+  expect(total).toBe(13);';

  it('is quoted with the test in which its line stands', () => {
    expect(numbers([" it('adds the tax', () => {", before, now, ' });'])).toEqual([
      {
        path: 'test/price.test.ts',
        test: 'adds the tax',
        before: 'expect(total).toBe(12);',
        now: 'expect(total).toBe(13);',
      },
    ]);
    // A title that does not stand above the line is not its test.
    expect(numbers([before, now, ' ', " it('adds the tax', () => {"])[0]?.test).toBeUndefined();
  });

  it('is none in a version, in the title of a test, in other files and beside other changes', () => {
    expect(numbers(["-  version: '1.2.3',", "+  version: '1.2.4',"])).toEqual([]);
    expect(numbers(["-it('takes 2 files', () => {", "+it('takes 3 files', () => {"])).toEqual([]);
    expect(numbers([before, now], '/repo/app/src/price.ts')).toEqual([]);
    expect(numbers([before, '+  expect(sum).toBe(13);'])).toEqual([]);
  });

  it('is told also when a later command touched the file, unless that can have the old one', () => {
    const TEST = '/repo/app/test/price.test.ts';
    const edit = (b: EventBuilder) => b.edit('e1', TEST, 1, 1, [before, now]);
    const ran = (b: EventBuilder, id: string, command: string, output = '') =>
      b.command(id, command, output, { exitCode: 0 });
    const said = (tell: Tell) => pageFrom(doing(tell)).facts.numbers.length;
    for (const later of [
      ...["sed -i '' s/adds/sums/ test/price.test.ts", "echo '// end' >> test/price.test.ts"],
      'cp test/price.test.ts /tmp/x.ts && cp /tmp/x.ts test/price.test.ts',
    ])
      expect(
        said((b) => [edit(b), ran(b, 'c1', later)]),
        later,
      ).toBe(1);
    for (const back of [
      "sed -i '' 's/toBe(13)/toBe(12)/' test/price.test.ts",
      'git checkout -- test/price.test.ts',
    ])
      expect(
        said((b) => [edit(b), ran(b, 'c1', back)]),
        back,
      ).toBe(0);
    // After a commit the file comes back with the new number.
    const made = '[main 4f1c2aa] x\n 1 file changed, 1 insertion(+), 1 deletion(-)\n';
    expect(
      said((b) => [
        ...[edit(b), ran(b, 'c1', 'git commit -am x', made)],
        ran(b, 'c2', 'git checkout -- test/price.test.ts'),
      ]),
    ).toBe(1);
    // Another number of that line is not the one that was changed.
    const [four, five] = ['-  expect(sum(4, 8)).toBe(12);', '+  expect(sum(4, 8)).toBe(13);'];
    expect(
      said((b) => [
        b.edit('e1', TEST, 1, 1, [four, five]),
        ran(b, 'c1', "sed -i '' 4d test/price.test.ts"),
      ]),
    ).toBe(1);
    // After a second edit nobody can tell which number stood there first.
    expect(
      said((b) => [
        edit(b),
        b.edit('e2', TEST, 1, 1, [`-${now.slice(1)}`, '+  expect(total).toBe(14);']),
      ]),
    ).toBe(0);
    // A command before the edit can have written the number that the edit replaced.
    for (const first of [
      'git checkout -- test/price.test.ts',
      'mv -n /tmp/price.ts test/price.test.ts',
    ])
      expect(
        said((b) => [ran(b, 'c1', first), edit(b)]),
        first,
      ).toBe(0);
  });

  it('is counted and not cut when its line is very long, because the number may stand in the rest', () => {
    const rest = ` // ${'x'.repeat(300)}`;
    const { facts } = pageFrom(
      doing((b) => [
        b.edit('e1', '/repo/app/test/a.test.ts', 1, 1, [before + rest, now + rest]),
        b.edit('e2', '/repo/app/test/b.test.ts', 1, 1, [before, now]),
      ]),
    );
    expect(facts.numbers).toMatchObject([{ path: 'test/b.test.ts' }]);
    expect(facts.less).toEqual({ numbers: 1 });
  });

  it('is only one in a program that its folder or its own name calls a test', () => {
    const at = (path: string, cwd = '/repo/app') =>
      pageFrom((b) => [
        b.sessionStarted(cwd),
        b.turnStarted('Do it'),
        b.edit('e1', `${cwd}/${path}`, 1, 1, [before, now]),
      ]).facts.numbers.length > 0;
    const tests = [
      'test/price.ts',
      'src/__tests__/price.tsx',
      'src/price.spec.js',
      'tests/test_price.py',
      'price_test.go',
      'test.ts',
      'src/test/java/PriceIT.java',
      'src/PriceTests.swift',
    ];
    expect(tests.filter((path) => !at(path))).toEqual([]);
    const others = [
      '.github/workflows/test.yml',
      'docs/test-plan.md',
      'spec/openapi.yaml',
      'App.spec',
      'src/ab-test/style.css',
      'packages/speed-test/src/limits.ts',
      'src/latest.ts',
      'src/contest.py',
    ];
    expect(others.filter((path) => at(path))).toEqual([]);
    // The name of the project says nothing.
    expect(at('src/limits.ts', '/Users/me/test')).toBe(false);
    expect(at('src/limits.ts', '/Users/me/my-test-app')).toBe(false);
  });
});

describe('what the agent reports', () => {
  it('is quoted when no run behind it is recorded, with the sentence itself', () => {
    const says = (tell: Tell) =>
      pageFrom((b) => [
        b.turnStarted('Do it'),
        ...tell(b),
        b.turnEnded('The limit is 10 MB. I ran everything once more, and all tests pass.'),
      ]).facts.claim?.quote;
    expect(says(() => [])).toBe('I ran everything once more, and all tests pass.');
    expect(says((b) => [b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 })])).toBe(
      undefined,
    );
    // The numbers were printed, only the end is not known. That says nothing against the agent.
    const ending = (command: string, more: Parameters<typeof result>[0]) =>
      says((b) => [began(b, 'c1', command), b.toolCompleted('c1', 'Bash', result(more))]);
    const isOver = { exit: { code: 0, observation: 'explicit' as const } };
    expect(
      ending('npx vitest run | head -40', { outputExcerpt: PASSED, truncated: true }),
    ).toBeUndefined();
    // Nor does a run that printed nothing that Salidium can read, or a command with an output that
    // is not recorded: in the background, still open, or not kept.
    expect(ending('npx vitest run | tail -1', { ...isOver, outputExcerpt: 'ok' })).toBeUndefined();
    const behind = 'Command running in background with ID: b1';
    expect(ending('npm run watch', { ...isOver, outputExcerpt: behind })).toBeUndefined();
    expect(ending('npm run watch', { exit: { observation: 'unknown' } })).toBeUndefined();
    expect(ending('cat .env', { ...isOver, outputExcerpt: SUPPRESSED })).toBeUndefined();
    expect(says((b) => [began(b, 'c1', 'npm run watch')])).toBeUndefined();
    // One that printed something else, or nothing, is no such run.
    expect(ending('ls', { ...isOver, outputExcerpt: 'a.ts' })).toMatch(/all tests pass\.$/);
    expect(ending('mkdir out', isOver)).toMatch(/all tests pass\.$/);
    // What a command had printed when it went on in the background is not its end.
    const inBackground = { background: true, outputExcerpt: 'building...' } as const;
    expect(ending('make verify', inBackground)).toBeUndefined();
    expect(ending('make verify', { ...inBackground, ...isOver })).toMatch(/all tests pass\.$/);
  });

  it('is quoted with the sentence before it when only the two together say it', () => {
    const { claim } = pageFrom((b) => [
      b.turnStarted('Do it'),
      b.turnEnded('The limit is 10 MB. I ran npm test. All 12 pass.'),
    ]).facts;
    expect(claim?.quote).toBe('I ran npm test. All 12 pass.');
  });

  it('is one about tests only when the agent speaks of tests', () => {
    const says = (text: string) => {
      const { facts } = pageFrom((b) => [b.turnStarted('Do it'), b.turnEnded(text)]);
      return say.claim(facts)?.split(':')[0];
    };
    expect(says('All tests pass.')).toBe('The agent reports passing tests');
    expect(says('The build and the tests pass.')).toBe('The agent reports passing tests');
    for (const text of ['The build passes.', 'Typecheck passes.', 'All checks pass.'])
      expect(says(text)).toBe('The agent reports passing checks');
  });

  it('is not held against a record with a gap in which the tests may have run', () => {
    const says = (tell: Tell, around: Partial<Around> = {}) =>
      pageFrom(
        (b) => [b.turnStarted('Do it'), ...tell(b), b.turnEnded('It works. All tests pass.')],
        around,
      ).facts.claim?.quote;
    const pauses = [{ from: '2026-08-16T10:30:20.000Z', to: '2026-08-16T10:45:00.000Z' }];
    const helper = (b: EventBuilder) => b.subagentStarted('h1', 'general-purpose', 'Run the tests');
    const its = (b: EventBuilder) =>
      b.command('c1', 'ls', 'a.ts', { exitCode: 0 }).map((one) => ({ ...one, agentId: 'h1' }));
    expect(says(() => [])).toBe('All tests pass.');
    expect(says(() => [], { pauses })).toBeUndefined();
    expect(says(() => [], { perhapsPaused: pauses })).toBeUndefined();
    expect(says((b) => [helper(b)])).toBeUndefined();
    expect(says((b) => [helper(b), its(b)])).toBe('All tests pass.');
  });

  it('is its plan, as far as it is still open', () => {
    const items = ['Look', 'Change', 'Test', 'Write', 'Commit'].map((text, index) => ({
      id: String(index),
      text,
      status: index < 1 ? ('completed' as const) : ('pending' as const),
    }));
    const { plan } = pageFrom((b) => [b.turnStarted('Do it'), b.plan(items)]).facts;
    expect(plan).toEqual({ done: 1, all: 5, open: ['Change', 'Test', 'Write'] });
    // One that the agent has taken back is no step that it left open.
    const taken = items.map((one, index) => (index > 1 ? { ...one, status: 'cancelled' } : one));
    const less = pageFrom((b) => [b.turnStarted('Do it'), b.plan(taken as typeof items)]).facts;
    expect(less.plan).toEqual({ done: 1, all: 2, open: ['Change'] });
    // The steps of a plan that waits for a yes are no such list. Nothing marks them as complete.
    const shown = items.map((one) => ({ ...one, id: `plan:${one.id}` }));
    expect(pageFrom((b) => [b.turnStarted('Do it'), b.plan(shown)]).facts.plan).toBeUndefined();
  });
});

describe('a record that is not whole', () => {
  it('counts commands of which only a part is recorded, as long as no check is known', () => {
    const half = `cat a.txt ${mark(500)}| sort`;
    expect(checks([half]).page.facts).toMatchObject({ known: 'no-check', cut: 1 });
    expect(checks([half], ['npm test', PASSED]).page.facts.cut).toBe(0);
    // One that is only too long for the state was read as a whole.
    expect(checks([`echo ${'a'.repeat(1_300)}`]).page.facts.cut).toBe(0);
  });

  it('has its first steps at a request of their own, where the words are missing', () => {
    const { page, row, state, events, around } = sessionFrom((b) => [
      b.message('I go on.'),
      b.edit('e1', '/repo/app/src/a.ts', 1, 0),
      b.edit('e2', '/repo/app/src/b.ts', 2, 0),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.turnStarted('Now the other one'),
      b.edit('e3', '/repo/app/src/b.ts', 3, 0),
      b.command('c2', 'git commit -m x', '[main 4f1c2aa] x', { exitCode: 0 }),
      b.turnEnded('Done.'),
    ]);
    expect(page.turns).toMatchObject([
      {
        id: 'start',
        n: 1,
        spoke: { text: 'I go on.' },
        did: { steps: 3, files: { files: 2, added: 3 }, runs: [{ end: 'passed' }], commits: [] },
      },
      {
        n: 2,
        asked: { text: 'Now the other one' },
        did: { steps: 2, files: { files: 1, added: 3 }, runs: [] },
      },
    ]);
    expect(page.turns[0]?.asked).toBeUndefined();
    expect([page.requests, page.first, row.first]).toEqual([
      2,
      'Now the other one',
      'Now the other one',
    ]);
    expect(requestOfStep(state, around, 'c1')?.id).toBe('start');
    const ids = (request: string) =>
      wayOf(state, events, around, request)?.entries.map(({ id }) => id);
    expect(ids('start')).toEqual([expect.stringMatching(/#msg:/), 'e1', 'e2', 'c1']);
    expect(ids('p1')).toEqual(['e3', 'c2']);
  });

  it('gets a page without its beginning', () => {
    const { page } = sessionFrom((b) => [
      b.edit('e1', '/repo/app/src/a.ts', 1, 0),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
    ]);
    expect(page).toMatchObject({
      requests: 1,
      turns: [{ did: { steps: 2, files: { files: 1 }, runs: [{ end: 'passed' }] } }],
    });
    expect(page.turns[0]?.asked).toBeUndefined();
  });
});

describe('the size of a page', () => {
  const LIMIT = 256 * 1024;
  /** Files with long names, checks with long commands, and long words. */
  const huge = (n: number, wide: number): Tell => {
    const deep = 'very-long-folder-name/'.repeat(wide);
    return (b) => [
      b.turnStarted('Change all '.repeat(4_000)),
      ...Array.from({ length: n }, (_, index) => [
        ...b.edit(`e${index}`, `/repo/app/${deep}part-${index}.ts`, 40, 0),
        ...b.command(`c${index}`, `npx vitest run ${deep}part-${index}.test.ts`, PASSED, {
          exitCode: 0,
        }),
        ...b.command(`w${index}`, `node ${deep}write-${index}.mjs`, '', { exitCode: 0 }),
      ]),
      b.turnEnded('Done. '.repeat(20_000)),
    ];
  };

  it.each([
    ['many', 330, 1],
    ['long names', 120, 40],
    ['far too long names', 60, 180],
  ])('stays under its limit with %s, and what is left out is counted', (_name, n, wide) => {
    const { page, row, state, around } = sessionFrom(huge(n, wide));
    const { facts, files, turns } = page;
    expect(bytesOf(JSON.stringify(page))).toBeLessThanOrEqual(LIMIT);
    expect(bytesOf(JSON.stringify(row))).toBeLessThanOrEqual(1_536);
    expect(files.list.length + files.more).toBe(n);
    expect(files.sum.files).toBe(n);
    expect(facts.runs.length + facts.more).toBe(n);
    expect(row.more).toBe(n - 1);
    for (const run of facts.runs) {
      const after = facts.after[run.after];
      const place = Number(run.step?.slice(1));
      expect((after?.changed.length ?? 0) + (after?.more ?? 0)).toBe(n - 1 - place);
    }
    expect((turns[0]?.answer?.left ?? 0) + (turns[0]?.answer?.text.length ?? 0)).toBe(119_999);
    // A press goes on where the page ends.
    const next = moreFiles(state, files.list.length, around);
    const seen = new Set([...files.list, ...(next.files ?? [])].map(({ path }) => path));
    expect(seen.size + (next.more ?? 0)).toBe(n);
  });

  it('counts the bytes of a text as they are sent', () => {
    for (const text of ['abc', 'Prüfung', '日本語', 'a😀b'])
      expect(bytesOf(text)).toBe(new TextEncoder().encode(text).length);
  });
});

describe('the same record', () => {
  const tell = doing((b) => [
    b.command('c1', 'npx vitest run', FAILED, { exitCode: 1 }),
    b.edit('e1', '/repo/app/src/a.ts', 1, 1),
  ]);

  it('gives the same page, and reading it changes nothing', () => {
    const { state, around, page } = sessionFrom(tell);
    const before = JSON.stringify(state);
    expect(pageOf(state, Date.parse('2026-08-16T12:00:00.000Z'), around)).toEqual(page);
    expect(JSON.stringify(state)).toBe(before);
    expect(rowOf(page)).toEqual(rowOf(structuredClone(page)));
  });

  it('gives the same page when its events are read one after the other', () => {
    const { state, events, page } = sessionFrom(tell);
    const told = { ends: undefined };
    for (const event of events) toldIn([event], told);
    expect(pageOf(state, Date.parse('2026-08-16T12:00:00.000Z'), told)).toEqual(page);
  });
});

describe('T4 page facts: held, gaps, behind, open stashes, and tmp paths', () => {
  const ran = doing((b) => [b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 })]);

  it('sets held only when no gap, uncompared session, behind program, or open stash lies after the run', () => {
    expect(pageFrom(ran).facts.after[0]?.held).toBe('record');
    expect(pageFrom(ran, { uncompared: 1 }).facts.after[0]?.held).toBeUndefined();
    expect(
      pageFrom(ran, {
        gaps: [{ from: '2026-08-16T10:40:00.000Z', to: '2026-08-16T10:50:00.000Z' }],
      }).facts.after[0]?.held,
    ).toBeUndefined();
    expect(
      pageFrom(ran, { gaps: [{ from: '2026-08-16T10:40:00.000Z', to: null }] }).facts.after[0]
        ?.held,
    ).toBeUndefined();
    expect(
      pageFrom(ran, {
        gaps: [{ from: '2026-08-16T09:00:00.000Z', to: '2026-08-16T09:30:00.000Z' }],
      }).facts.after[0]?.held,
    ).toBe('record');
    expect(
      pageFrom(
        doing((b) => [
          b.command('c1', 'npx vitest run && scripts/after.sh', PASSED, { exitCode: 0 }),
        ]),
      ).facts.after[0]?.held,
    ).toBeUndefined();
  });

  it('names an open stash and clears held after the run', () => {
    const stashed = doing((b) => [
      b.edit('e1', '/repo/app/src/a.ts', 1, 1),
      b.command('c1', 'npx vitest run', PASSED, { exitCode: 0 }),
      b.command('s1', 'git stash', 'Saved working directory and index state WIP on main\n', {
        exitCode: 0,
      }),
    ]);
    const page = pageFrom(stashed);
    expect(page.facts.stashes).toHaveLength(1);
    expect(page.facts.after[0]?.held).toBeUndefined();
    expect(say.stashes(page.facts, say.shown(page))).toMatch(
      /^A stash made at \d{2}:\d{2} is still open \(git stash\)\.$/,
    );
    expect(recordedLines(say, page)).toContain(say.stashes(page.facts, say.shown(page)));
  });

  it('treats /private/tmp as /tmp in cwd and rerun commands', () => {
    const b = new EventBuilder();
    const events = [
      b.sessionStarted('/tmp/shop'),
      b.turnStarted('Do it'),
      b.toolCalled('c1', 'Bash', {
        kind: 'command',
        command: 'npm test',
        cwd: '/private/tmp/shop',
      }),
      b.toolCompleted(
        'c1',
        'Bash',
        {
          kind: 'command',
          exit: { code: 0, observation: 'explicit' },
          outputExcerpt: PASSED,
          outputChars: PASSED.length,
          truncated: false,
        },
        false,
      ),
      b.turnEnded('Done.'),
    ];
    const state = stateOf(events, { id: b.sessionId, program: 'claude-code', cwd: '/tmp/shop' });
    const page = pageOf(state, LOOKED_AT, toldOf(state, events));
    expect(page.facts.runs[0]?.rerun?.command).toBe('npm test');
    expect(page.facts.runs[0]?.where).toBeUndefined();
  });

  it('normalizes /private/tmp outside paths and cwd to /tmp', () => {
    const page = pageFrom(doing((b) => [b.edit('e1', '/private/tmp/other/note.txt', 1, 0)]));
    expect(page.files.outside?.paths).toEqual(['/tmp/other/note.txt']);
    const b = new EventBuilder();
    const events = [b.sessionStarted('/private/tmp/shop'), b.turnStarted('Hi'), b.turnEnded('Ok.')];
    const state = stateOf(events, {
      id: b.sessionId,
      program: 'claude-code',
      cwd: '/private/tmp/shop',
    });
    expect(pageOf(state, LOOKED_AT, toldOf(state, events)).cwd).toBe('/tmp/shop');
  });

  it('counts a pause strictly inside a run in pauses and clears held', () => {
    const b = new EventBuilder();
    const events = [
      b.sessionStarted('/repo/app'),
      b.turnStarted('Check'),
      {
        ...b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npx vitest run' }),
        ts: '2026-08-16T10:30:00.000Z',
      },
      {
        ...b.toolCompleted(
          'c1',
          'Bash',
          {
            kind: 'command',
            exit: { code: 0, observation: 'explicit' },
            outputExcerpt: PASSED,
            outputChars: PASSED.length,
            truncated: false,
          },
          false,
        ),
        ts: '2026-08-16T10:30:20.000Z',
      },
      { ...b.turnEnded('Done.'), ts: '2026-08-16T10:30:25.000Z' },
    ];
    const state = stateOf(events, { id: b.sessionId, program: 'claude-code', cwd: '/repo/app' });
    const page = pageOf(state, LOOKED_AT, {
      ...toldOf(state, events),
      pauses: [{ from: '2026-08-16T10:30:05.000Z', to: '2026-08-16T10:30:10.000Z' }],
    });
    expect(page.facts.after[0]?.pauses).toBe(1);
    expect(page.facts.after[0]?.held).toBeUndefined();
  });
});
