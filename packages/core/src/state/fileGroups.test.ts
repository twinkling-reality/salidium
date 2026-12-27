import type { CommandChanges, FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { composeCanvasBrief } from '../index.ts';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { recordText } from '../testing/recordText.ts';
import { markShared } from './commandWrites.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

/** Which changed files a check has to cover, which are only named, and which are not counted. */
const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';
const PAY = 'src/pay.ts';

type Records = Array<string | [name: string, change: FileChange['change']]>;
/** A string is a file that an edit tool changed, and with a `+` before it one that it made. */
type Step = string | { run: string; prints?: string; exit?: number; records?: Records };
const TESTS: Step = { run: 'npx vitest run', prints: PASS };

const whole = (name: string) => (/^[/~]/.test(name) ? name : `${ROOT}/${name}`);
const listed = (records: Records): CommandChanges => ({
  files: records.map((record) => {
    const [name, change] = typeof record === 'string' ? [record, 'update' as const] : record;
    return { path: whole(name), change, linesAdded: 4, linesRemoved: 2, applied: true };
  }),
  complete: true,
});

function read(steps: Step[], { cwd = ROOT, says = 'Done.' } = {}) {
  const b = new EventBuilder('claude-code:groups');
  const state = createInitialState({
    sessionId: 'claude-code:groups',
    provider: 'claude-code',
    providerSessionId: 'groups',
    cwd,
  });
  const events: StoredEvent[] = [b.sessionStarted(cwd), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if (typeof step === 'string') {
      const [called, done] = b.edit(id, whole(step.replace(/^\+/, '')), 3, 1);
      if (step.startsWith('+') && done?.kind === 'tool.completed') {
        const result = done.result as { changes: FileChange[] };
        for (const change of result.changes) change.change = 'add';
      }
      events.push(called as StoredEvent, done as StoredEvent);
      return;
    }
    const prints = step.prints ?? '';
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command: step.run }));
    events.push(
      step.exit
        ? b.toolFailed(id, 'Bash', prints, step.exit)
        : b.toolCompleted(id, 'Bash', {
            kind: 'command',
            exit: { observation: 'inferred-success' },
            outputExcerpt: prints,
            outputChars: prints.length,
            truncated: false,
            ...(step.records ? { changed: listed(step.records) } : {}),
          }),
    );
  });
  events.push(b.turnEnded(says));
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  const summary = summarizeSession(state, now);
  const files = view.changes.files.map((file) => file.path.replace(`${ROOT}/`, '')).sort();
  // The list of sessions, the page and its parts count the same files.
  expect([summary.counts.filesChanged, view.strip.filesChanged]).toEqual([
    files.length,
    files.length,
  ]);
  return { state, view, summary, files, trust: summary.trust?.state };
}
const session = (...steps: Step[]) => read(steps);

describe('what a check printed or reported', () => {
  it.each<[string, string]>([
    ['npx vitest run > test.log 2>&1; cat test.log', 'test.log'],
    ['npx vitest run 2>&1 | tee test.log | tail -5', 'test.log'],
    ['cd /work/shop && (npx vitest run | tee out/run.txt)', 'out/run.txt'],
    ['npx vitest run --reporter=json --outputFile=out/report.json', 'out/report.json'],
    ['npx vitest run --coverage', 'coverage/lcov.info'],
  ])('is not counted, and does not make the check old: %s', (run, output) => {
    const { view, files, trust } = session(PAY, { run, prints: PASS, records: [output] });
    expect([files, trust]).toEqual([[PAY], 'verified']);
    expect(view.verified.runs[0]?.stale).toBe(false);
    const name = output.replace(/^.*\//, '');
    expect(view.changes.scratch?.text).toBe(`1 scratch file not counted: ${name}.`);
    expect(view.changes.glance).toBe('1 file changed (+3 \u22121) · 1 command');
  });

  it('is a change of its own again once something else writes the file', () => {
    const run = { run: 'npx vitest run > notes.json', prints: PASS, records: ['notes.json'] };
    expect(session(PAY, run).files).toEqual([PAY]);
    const later = session(PAY, run, 'notes.json');
    expect([later.files, later.trust]).toEqual([['notes.json', PAY], 'unchecked']);
  });

  it.each([
    'npx vitest run && echo done > src/state.json',
    'npx vitest run > src/tax.ts',
    'npx vitest run; python3 gen.py',
  ])('is not what another step writes, and no code: %s', (run) => {
    const name = /src\/[\w.]+/.exec(run)?.[0] ?? 'src/made.ts';
    const { files, trust } = session(PAY, { run, prints: PASS, records: [name] });
    expect([files, trust]).toEqual([[name, PAY].sort(), 'unchecked']);
  });

  it('may be a new snapshot, which the run itself vouches for', () => {
    const records: Records = [['src/__snapshots__/pay.test.ts.snap', 'add']];
    const { files, trust } = session(PAY, { run: 'npx vitest run', prints: PASS, records });
    expect([files.length, trust]).toEqual([2, 'verified']);
  });
});

describe('a file that is there no more', () => {
  const script = "cat > tools/days.py <<'EOF'\nprint(1)\nEOF\npython3 tools/days.py";
  it.each<[string, Step[]]>([
    ['made and removed in one command', [{ run: `${script}\nrm tools/days.py` }]],
    [
      'recorded both times',
      [
        { run: 'python3 a.py', records: [['tools/days.py', 'add']] },
        { run: 'python3 b.py', records: [['tools/days.py', 'delete']] },
      ],
    ],
    [
      'recorded when it was made',
      [{ run: 'python3 a.py', records: [['tools/days.py', 'add']] }, { run: 'rm tools/days.py' }],
    ],
  ])('leaves the count when it was made here: %s', (_what, steps) => {
    const { files, trust } = session(PAY, TESTS, ...steps);
    expect([files, trust]).toEqual([[PAY], 'verified']);
  });

  it.each<[string, Step[]]>([
    ['it was there before', [{ run: 'x', records: [['tools/days.py', 'delete']] }]],
    // `cat >` also writes over a file that was there.
    ['only words say that it was made', [{ run: script }, { run: 'rm -rf tools/days.py' }]],
    ['it was only changed here', ['tools/days.py', { run: 'rm tools/days.py' }]],
    ['it may still be there', [{ run: script }, { run: 'test -f x || rm tools/days.py' }]],
    ['it was made again', [{ run: script }, { run: 'rm tools/days.py' }, { run: script }]],
  ])('stays in the count when %s', (_what, steps) => {
    expect(session(PAY, ...steps).files).toContain('tools/days.py');
  });
});

describe('a file whose place or owner changes later', () => {
  /** What is kept from one event to the next has to be what a read from the start gives. */
  const again = (state: RunState) => {
    const copy = structuredClone(state);
    const now = Date.parse(state.lastEventAt ?? '') + 1000;
    expect(projectSession(state, now)).toEqual(projectSession(copy, now));
  };

  it('has to be checked again when a document became code', () => {
    const { state, trust, view } = session(PAY, 'notes.md', TESTS, {
      run: 'mv notes.md src/notes.ts',
    });
    expect(trust).toBe('unchecked');
    expect(view.verified.runs[0]?.stale).toBe(true);
    again(state);
  });

  it('makes no floor of the count once another session may have changed it', () => {
    const { state, view } = session(PAY, { run: "sed -i '' s/a/b/ src/tax.ts" });
    expect(view.changes.atLeast).toBe(true);
    markShared(state, 'c1', [`${ROOT}/src/tax.ts`]);
    again(state);
    expect(projectSession(state, 0).changes.atLeast).toBeUndefined();
  });

  /** The mark of a file that another session changed comes when the turn is over. */
  const afterTheEnd = (says: string, ...steps: Step[]) => {
    const list = `${ROOT}/src/list.ts`;
    const call = steps.findIndex((step) => typeof step === 'object' && step.records);
    const { state } = read(steps, { says });
    const open = () => state.review.filter((item) => item.resolvedSeq === undefined);
    const before = open().map((item) => item.label);
    const shared = { callId: `c${call}`, paths: [list] };
    const mark = { id: 'mark', kind: 'file.located', files: [], shared } as never;
    const ts = state.lastEventAt ?? '';
    applyEvent(state, { ...new EventBuilder(state.sessionId).raw(mark), ts, seq: 100 });
    again(state);
    return { before, after: open().map((item) => item.label), state };
  };
  const theirs: Step = { run: 'npm run gen', records: ['src/list.ts'] };

  it.each(['Done.', 'All tests pass.'])('asks for nothing more after "%s"', (says) => {
    const { before, after, state } = afterTheEnd(says, PAY, TESTS, theirs);
    expect(before[0]).toBe('1 file changed since the last passing check');
    expect(before).toHaveLength(says === 'Done.' ? 1 : 2);
    expect(after).toEqual([]);
    expect(summarizeSession(state, 0).trust?.state).toBe('verified');
  });

  it('still asks for the files of this session', () => {
    const { before, after } = afterTheEnd('All tests pass.', PAY, TESTS, 'src/tax.ts', theirs);
    expect(before[0]).toBe('2 files changed since the last passing check');
    expect(after).toEqual(['1 file changed since the last passing check', before[1]]);
  });

  it('takes a file that this session changed before as it was then', () => {
    const LIST = 'src/list.ts';
    const { before, after, state } = afterTheEnd('Done.', LIST, TESTS, theirs);
    expect(before).toEqual(['1 file changed since the last passing check']);
    expect(after).toEqual([]);
    expect(state.files).toEqual(read([LIST, TESTS]).state.files);
    expect(state.verifications.map((run) => run.stale === true)).toEqual([false]);
  });

  it('takes it as it was before all commands beside which others worked, in any order of the marks', () => {
    const LIST = `${ROOT}/src/list.ts`;
    for (const order of [
      ['c2', 'c3'],
      ['c3', 'c2'],
    ]) {
      const { state } = read([PAY, 'src/list.ts', theirs, theirs]);
      for (const id of order) markShared(state, id, [LIST]);
      again(state);
      expect(state.files[LIST], order.join()).toEqual(read([PAY, 'src/list.ts']).state.files[LIST]);
      // Without a change of its own nothing says that the session changed it.
      const { state: only } = read([PAY, theirs, theirs]);
      for (const id of order) markShared(only, id === 'c2' ? 'c1' : 'c2', [LIST]);
      expect(only.files[LIST], order.join()).toMatchObject({ shared: true, inferred: true });
    }
  });

  it('leaves it alone when this session changed it again', () => {
    const { before, after, state } = afterTheEnd('Done.', TESTS, theirs, 'src/list.ts');
    expect(after).toEqual(before);
    expect(state.files[`${ROOT}/src/list.ts`]).toMatchObject({ changeCount: 2, lastCallId: 'c2' });
  });

  it('leaves a check outdated when no other file has a record', () => {
    // What is not sure to be of this session counts alone, and not beside a recorded file.
    const stale = (...steps: Step[]) =>
      afterTheEnd('Done.', ...steps).state.verifications.map((run) => run.stale === true);
    expect(stale(TESTS, theirs)).toEqual([true]);
    expect(stale(PAY, TESTS, theirs)).toEqual([false]);
  });

  it('leaves words without a run behind them open, whatever a later turn ran', () => {
    const { state } = read([PAY, theirs], { says: 'All tests pass.' });
    const b = new EventBuilder(state.sessionId, '2026-08-17T00:00:00.000Z');
    // The first turn is the one that was read.
    b.turnStarted('');
    const shared = { callId: 'c1', paths: [`${ROOT}/src/list.ts`] };
    const events = [
      b.turnStarted('Run the checks'),
      b.toolCalled('v', 'Bash', { kind: 'command', command: 'npx vitest run' }),
      b.toolCompleted('v', 'Bash', {
        kind: 'command',
        exit: { observation: 'explicit', code: 0 },
        outputExcerpt: PASS,
        outputChars: PASS.length,
        truncated: false,
      }),
      b.toolCalled('t', 'Bash', { kind: 'command', command: 'npx tsc --noEmit' }),
      b.toolFailed('t', 'Bash', 'src/a.ts(3,1): error TS2322: Not a number.', 2),
      b.turnEnded('The types fail.'),
      b.raw({ id: 'mark', kind: 'file.located', files: [], shared } as never),
    ];
    events.forEach((event, n) => {
      applyEvent(state, { ...event, seq: 100 + n });
    });
    const open = state.review.filter((item) => item.resolvedSeq === undefined);
    expect(open.map((item) => item.label)).toContain(
      'Agent reports tests passing, but no passing test run was observed this turn',
    );
  });

  it('opens nothing for a turn that asked for nothing', () => {
    const { before, after } = afterTheEnd('Done.', PAY, theirs, TESTS);
    expect([before, after]).toEqual([[], []]);
  });
});

describe('what the work leaves behind', () => {
  it.each([
    '+/private/tmp/claude-501/x/scratchpad/plan.md',
    '+/tmp/fix.py',
    '+/var/folders/ab/T/x.json',
    { run: 'git clone x /tmp/x', records: ['/tmp/x/a.ts'] },
    '/Users/sam/.claude/projects/shop/memory/MEMORY.md',
    { run: 'npm i', records: ['node_modules/.vite/results.json'] },
    { run: 'python3 a.py', records: ['pkg/__pycache__/pay.cpython-312.pyc'] },
    { run: 'make cov', records: ['packages/a/coverage/lcov-report/index.html'] },
    { run: 'open .', records: ['.DS_Store'] },
  ])('is not counted: %j', (step) => {
    const { files, view, trust } = session(PAY, TESTS, step);
    expect([files, trust]).toEqual([[PAY], 'verified']);
    expect(view.turns[0]).toMatchObject({ files: [`${ROOT}/${PAY}`], linesAdded: 3 });
    expect(view.verdict.because).toBe('Ran after the last of 1 file changed.');
  });

  it.each([
    'dist/index.js',
    'build/main.css',
    'src/coverage/index.ts',
    // An edit tool changed them, and that is no report and no cache.
    'src/coverage/styles.css',
    'src/coverage/plans.json',
    'packages/a/test-results/table.ts',
    '/tmp/clone/src/a.ts',
    '/Users/sam/.claude/settings.json',
    '/work/other/src/a.ts',
  ])('is not this: %s', (path) => {
    expect(session(PAY, TESTS, path)).toMatchObject({ trust: 'unchecked', files: { length: 2 } });
  });

  it('names two and counts the rest', () => {
    const { view } = session(PAY, '+/tmp/a.py', '+/tmp/b.py', '+/tmp/c.py', '+/tmp/d.py');
    expect(view.changes.scratch?.text).toBe('4 scratch files not counted: d.py, c.py and 2 more.');
  });

  it('is the work itself when all of it was done in a temporary folder', () => {
    const { files, trust } = read(['+/tmp/demo/a.ts', TESTS, '+/tmp/demo/b.ts']);
    expect([files.length, trust]).toEqual([2, 'unchecked']);
    const inside = read(['/tmp/demo/a.ts', '/tmp/demo/b.ts'], { cwd: '/tmp/demo' });
    expect(inside.files).toHaveLength(2);
  });
});

describe('a document', () => {
  it.each(['README.md', 'docs/guide.rst', 'docs/notes/plan.txt', 'debug.log'])(
    'that changes after the tests does not make them old, and is named: %s',
    (path) => {
      const { view, files, trust, state } = session(PAY, TESTS, path);
      const name = path.replace(/^.*\//, '');
      expect([files.length, trust]).toEqual([2, 'verified']);
      expect(view.verdict).toMatchObject({
        headline: '12/12 tests passed (vitest)',
        because: `Ran after the last code change. ${name} changed later.`,
      });
      expect(view.verified.runs[0]?.stale).toBe(false);
      expect(state.review.filter((item) => item.rule === 'changes-unverified')).toEqual([]);
      expect(view.changes.files.find((file) => file.path.endsWith(name))).toMatchObject({
        aside: true,
        verifiedAfter: false,
      });
      expect(recordText(state)).toContain(`Changed after this run: ${path}\n`);
      expect(JSON.stringify(composeCanvasBrief(view).moves)).not.toContain('lack a');
    },
  );

  it('is not the only one named when more changed later', () => {
    const two = session(PAY, TESTS, 'README.md', 'CHANGELOG.md');
    expect(two.view.verdict.because).toBe(
      'Ran after the last code change. CHANGELOG.md and README.md changed later.',
    );
    expect(recordText(two.state)).toContain('Changed after this run: README.md, CHANGELOG.md\n');
    const three = session(PAY, TESTS, 'docs/a.md', 'README.md', 'CHANGELOG.md');
    expect(three.view.verdict.because).toContain(
      'CHANGELOG.md, README.md and 1 more changed later.',
    );
    expect(recordText(three.state)).toContain(
      'Changed after this run: docs/a.md, README.md, CHANGELOG.md\n',
    );
  });

  it.each(['src/page.mdx', 'requirements.txt', 'package.json', 'src/docs.ts'])(
    'is not every text: %s',
    (path) => expect(session(PAY, TESTS, path).trust).toBe('unchecked'),
  );

  it('counts as checked like any other file when the tests came after it', () => {
    const { view } = session(PAY, 'README.md', TESTS);
    expect(view.verdict.because).toBe('Ran after the last of 2 files changed.');
  });

  it('does not hide that code changed after the tests', () => {
    const { view, trust } = session(PAY, TESTS, 'src/tax.ts', 'README.md');
    expect(trust).toBe('unchecked');
    expect(view.verdict).toMatchObject({
      headline: '1 of 3 files changed, unverified',
      because: '1 file changed after the last passing check began (12/12 tests passed (vitest)).',
    });
  });

  it('does not make a failure old', () => {
    const failing: Step = { run: 'npx vitest run', prints: FAIL, exit: 1 };
    expect(session(PAY, failing, 'README.md').view.verdict.because ?? '').not.toContain('changed');
    expect(session(PAY, failing, PAY).view.verdict.because).toContain('1 file changed after');
  });

  it('is no reason to doubt what the agent said of the tests', () => {
    const { view, state } = read([PAY, TESTS, 'README.md'], { says: 'All tests pass.' });
    expect(state.review).toEqual([]);
    expect(view.grounding.claims.map((claim) => claim.grounding)).toEqual(['corroborated']);
  });

  it('may be all that changed', () => {
    const { view, trust } = session('README.md', 'docs/a.md');
    expect(view.verdict).toMatchObject({
      headline: '2 files changed',
      tone: 'neutral',
      because: 'Only documents changed, and no check has to cover them.',
    });
    expect(trust).not.toBe('unchecked');
    expect(session(TESTS, 'README.md').view.verdict.because).toBe(
      'No code changed. README.md changed later.',
    );
  });
});
