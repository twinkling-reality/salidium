import type { StoredEvent } from '@salidium/protocol';
import { projectSession } from '../../projections/projectSession.ts';
import { summarizeSession } from '../../projections/summarizeSession.ts';
import { redactEvent } from '../../redaction/redactEvent.ts';
import { createRedactor } from '../../redaction/redactText.ts';
import { createInitialState } from '../../state/createInitialState.ts';
import { applyEvent } from '../../state/reducer.ts';
import type { Verification } from '../../state/runState.ts';
import { EventBuilder } from '../eventBuilders.ts';
import { type Call, PROJECT, type Run } from './shellRuns.ts';
import { SOURCES } from './standIns.ts';

/** What Salidium is asked with. Another version of it can stand here. */
export const CORE = {
  applyEvent,
  createInitialState,
  createRedactor,
  projectSession,
  redactEvent,
  summarizeSession,
};
export type Core = typeof CORE;

/** Programs that say with a 1 that nothing was found, or that two things are not the same. */
const SAYS_NO =
  /^(?:[ef]?grep|rg|find|diff|test|\[)(?=\s|$)|^git(?:\s+(?:-[Cc]\s+\S+|--\S+))*\s+(?:diff|grep)(?=\s|$)/;

/**
 * The end of a command as Claude Code tells it. When such a program stands last, it tells a 1 like a
 * success, also when the 1 is that of a check before it. `answer` is the end that a field beside a
 * success gives away. Codex tells every end.
 */
export function toldByClaude(command: string, exit: number): { exit: number; answer?: 0 | 1 } {
  const words = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""').replace(/\s#[^\n]*$/, '');
  const last = words.split(/&&|\|\||[;|\n]/).findLast((step) => step.trim()) ?? '';
  if (exit === 0) return { exit, answer: 0 };
  return exit === 1 && SAYS_NO.test(last.trim()) ? { exit: 0, answer: 1 } : { exit };
}

/** The two ends of a text that is too long, with a word between them about the rest. */
const bothEnds = (text: string, most: number, say: (left: number) => string) =>
  text.length <= most
    ? text
    : `${text.slice(0, most / 2)}${say(text.length - most)}${text.slice(-most / 2)}`;
const bySalidium = (text: string, most = 12_000) =>
  bothEnds(text, most, (left) => `\n… [${left} chars omitted by Salidium] …\n`);

/**
 * What is left of a long output in the record. Claude Code hands on a part of it, and Salidium writes
 * down the two ends of what it gets. So the last line of a record need not be the last one printed.
 */
export const KEPT = {
  /** The beginning, and not a word about the rest. */
  'claude code': (output: string) => bySalidium(output.slice(0, 30_000)),
  'a helper of claude code': (output: string) =>
    output.length <= 30_000
      ? bySalidium(output)
      : `<persisted-output>\nOutput too large (${(output.length / 1024).toFixed(1)}KB). Full output saved to: /tmp/tool-results/b1.txt\n\nPreview (first 2KB):\n${output.slice(0, output.lastIndexOf('\n', 2000))}\n...\n</persisted-output>`,
  'a failed call of claude code': (output: string) =>
    bySalidium(
      bothEnds(output, 10_000, (left) => `\n\n... [${left} characters truncated] ...\n\n`),
      6000,
    ),
  codex: (output: string) => bySalidium(output),
};
/** Whether the text itself says in the words of Salidium that a part is missing. */
export const saysCut = (output: string) => output.includes(' chars omitted by Salidium] ');
const kept = (output: string, by: keyof typeof KEPT) => {
  const part = KEPT[by](output);
  return { output: part, names: [] as string[], ...(saysCut(part) ? { cut: true as const } : {}) };
};
const keptByClaude = (output: string, exit: number) =>
  kept(output, exit === 0 ? 'claude code' : 'a failed call of claude code');

/** What the agents write down of a run, each in the ways it does. */
const RECORDS = {
  /** No code for a command that succeeds, and a sentence with the code for one that fails. */
  'claude code': (run: Run, command: string) => {
    const end = toldByClaude(command, run.exit);
    return { ...end, ...keptByClaude(run.output, end.exit) };
  },
  /** The same with the list of files that changed, which it adds to some commands. */
  'claude code with a list': (run: Run, command: string) => {
    const end = toldByClaude(command, run.exit);
    const names = SOURCES.filter((name) => end.exit === 0 && run.before[name] !== run.after[name]);
    return { ...end, ...keptByClaude(run.output, end.exit), names };
  },
  /**
   * Nothing but the text of the result, as older versions of Claude Code wrote it down for an agent
   * that they sent out. An older Salidium kept no `answer` of any other record either.
   */
  'claude code in a helper': (run: Run, command: string) => ({
    exit: toldByClaude(command, run.exit).exit,
    ...kept(run.output, 'a helper of claude code'),
  }),
  /** The same where Salidium says that the text is cut. An older one did not, so both are asked. */
  'claude code in a helper, said to be cut': (run: Run, command: string) => ({
    exit: toldByClaude(command, run.exit).exit,
    ...kept(run.output, 'a helper of claude code'),
    cut: true as const,
  }),
  codex: (run: Run) => ({ exit: run.exit, ...kept(run.output, 'codex') }),
  /** Records of hooks, and of a command that outlived its call. */
  'codex without a code': (run: Run) => ({ exit: undefined, ...kept(run.output, 'codex') }),
} as const;
type Form = keyof typeof RECORDS;
/** Why the agent got a command back before its end. */
export type Early = 'still running' | 'interrupted' | 'out of time';
type Seen = ReturnType<(typeof RECORDS)[Form]> & {
  answer?: 0 | 1;
  early?: Early;
  /** Only a part of the output is there. */
  cut?: true;
};

/**
 * falseGood: it says passed or checked, and it is not true. falseBad: it says failed, and it is not
 * true. lucky: what it says is true, and the same record could have meant the opposite.
 * tooCareful: it says that it does not know, and the record can only mean one thing.
 */
export const GROUPS = ['falseGood', 'falseBad', 'lucky', 'tooCareful'] as const;
export type Group = (typeof GROUPS)[number];

export interface Finding {
  group: Group;
  /**
   * The result of a check, whether a file counts as checked, or whether it still does after an
   * earlier pass of the same check.
   */
  about: 'check' | 'file' | 'mark';
  what: string;
  says: string;
  /** What it says about the session as a whole. */
  session: string;
  form: Form;
  run: Run;
}

export interface Judged {
  /** One run, told in one form of record. */
  sessions: number;
  /** Each session once, by the worst thing said in it. */
  counts: Record<Group, number>;
  findings: Finding[];
}

/** A command as the agent records it. */
export function recorded(
  b: EventBuilder,
  callId: string,
  input: { command: string; cwd?: string },
  form: Form,
  { exit, answer, output, names, early, cut }: Seen,
): StoredEvent[] {
  const call = b.toolCalled(callId, 'Bash', { kind: 'command', ...input });
  if (exit && form.startsWith('claude')) {
    const failure = b.toolFailed(callId, 'Bash', `Exit code ${exit}\n${output}`, exit);
    return [call, { ...failure, ...(cut ? { truncated: true } : {}) } as StoredEvent];
  }
  const told = form === 'codex' ? 'explicit' : 'inferred-success';
  const end = b.toolCompleted(
    callId,
    'Bash',
    {
      kind: 'command',
      exit:
        exit === undefined
          ? { observation: 'unknown' }
          : { observation: told, answer, ...(form === 'codex' ? { code: exit } : {}) },
      outputExcerpt: output,
      outputChars: output.length,
      truncated: Boolean(cut),
      ...(names.length > 0 ? { changed: { files: names.map(changed), complete: true } } : {}),
      ...(early === 'still running' ? { background: true } : {}),
      ...(early === 'interrupted' ? { interrupted: true } : {}),
      ...(early === 'out of time' ? { timedOut: true } : {}),
    },
    Boolean(exit),
  );
  return [call, end];
}

function eventsOf(command: string, form: Form, seen: Seen, earlier?: Call): StoredEvent[] {
  const b = new EventBuilder(form.startsWith('claude') ? 'claude-code:shell' : 'codex:shell');
  const events = [
    b.sessionStarted(PROJECT),
    b.turnStarted('Work on the shop'),
    ...b.edit('edit', `${PROJECT}/src/a.ts`, 3, 1),
  ];
  if (earlier) {
    const { out = '', err = '' } = earlier.program.ends.pass ?? {};
    events.push(...b.command('earlier', earlier.text, out + err, { exitCode: 0 }));
  }
  events.push(...recorded(b, 'run', { command }, form, seen), b.turnEnded('Done.'));
  return events;
}

const changed = (name: string) => ({
  path: `${PROJECT}/${name}`,
  change: 'update' as const,
  linesAdded: 1,
  linesRemoved: 0,
  applied: true,
});

interface Claims {
  checks: Row[];
  files: Map<string, { covered: boolean; by: 'test' | 'static-check' | 'none'; doubt: boolean }>;
  /** The word about the whole session. `verified` only without a doubt beside it. */
  session: string;
}

/** The words of a check, as the stand-in for its program writes them down. */
export const plain = (check: string) =>
  check
    .replace(/^(?:\w+=(?:'[^']*'|"[^"]*"|\S)*\s+)+/, '')
    .replace(/["']/g, '')
    .replace(/^(?:\w*sh )?(?:[\w.-]+\/)*(?=[\w-]+\.sh\b)/, '')
    .replace(/\s+/g, ' ')
    .trim();

/** The command failed, and nothing is said of whether this check did or a step that is no check. */
export const THIS_OR_A_STEP = 'unknown, this or a step';
/** Beside a check that failed for sure, it names this one as another that may have. */
const MAYBE = 'maybe fail';
/** One of several checks failed, and it does not say which. */
export const ONE_OF_THEM = 'fail, this or another';
/**
 * Its tests passed, and it failed itself: at a limit for coverage or for warnings, or in a later step
 * of its script.
 */
export const BROKE_ITSELF = 'partial, and it failed itself';

export interface Row {
  text: string;
  method: string;
  outcome: string;
}

/** A row of a judge. The state has no field yet for the last two. */
export interface Told
  extends Pick<Verification, 'check' | 'command' | 'method' | 'outcome' | 'caveats' | 'others'> {
  /** With `partial`: whether the check itself ended with the error, or nobody knows what did. */
  broke?: 'check' | 'command';
  /** Another step, that is no check, may have failed instead. */
  step?: true;
}

/** What a row says of its checks when it does not say which of them failed, or whether one did. */
function openIn({ outcome, caveats, others = [], step }: Told, names: number): string | undefined {
  if (outcome === 'pass' || outcome === 'partial') return undefined;
  // A failure was printed, which a command can do that ends well. Not that the command failed.
  if (caveats.includes('failure-shared')) return step ? undefined : ONE_OF_THEM;
  const isNobodys = caveats.includes('failure-not-attributed');
  if (step || (outcome === 'unknown' && isNobodys)) return THIS_OR_A_STEP;
  // Beside a result that was printed the page does not show this note.
  const isShared = isNobodys && caveats.includes('no-summary-parsed');
  if (outcome !== 'fail' || (names === 1 && !isShared)) return undefined;
  return names + others.length > 1 ? ONE_OF_THEM : THIS_OR_A_STEP;
}

/** The rows of a judge, each check by itself and with the words of the page. */
export const rowsOf = (verifications: readonly Told[]): Row[] =>
  verifications.flatMap((row) => {
    const { check, command, method, outcome, others = [], broke } = row;
    const texts = [...new Set((check ?? command).split(' + ').map(plain))];
    const open = openIn(row, texts.length);
    const own = outcome === 'partial' && broke === 'check' ? BROKE_ITSELF : outcome;
    return [
      ...texts.map((text) => ({ text, method, outcome: open ?? own })),
      ...others.map(({ check: other = '', method }) => ({
        text: plain(other),
        method,
        outcome: open ?? MAYBE,
      })),
    ];
  });

/** What Salidium says about a session. */
function ask(core: Core, events: readonly StoredEvent[], command: string): Claims {
  const state = core.createInitialState({
    sessionId: events[0]?.sessionId ?? '',
    provider: 'claude-code',
    providerSessionId: 'shell',
    cwd: PROJECT,
  });
  const redactor = core.createRedactor();
  for (const event of events) {
    const safe = core.redactEvent(event, redactor, { commandForCall: () => command }).event;
    core.applyEvent(state, { ...event, ...safe } as StoredEvent);
  }
  const view = core.projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000);
  const doubt = Boolean(view.verified.mayHaveChanged ?? view.changes.unread);
  const trust = core.summarizeSession(state).trust?.state;
  return {
    checks: rowsOf(state.verifications.filter(({ callId }) => callId === 'run')),
    files: new Map(
      view.changes.files.map((file) => [
        file.path.replace(`${PROJECT}/`, ''),
        {
          covered: file.verifiedAfter,
          by: file.verificationLevel ?? 'none',
          doubt: file.mayHaveChanged !== undefined,
        },
      ]),
    ),
    session: trust === 'verified' && doubt ? 'doubt' : (trust ?? ''),
  };
}

/** What Salidium says of each check of a command that an agent ran, and of nothing before it. */
export function saidOf(
  command: string,
  record: {
    agent: 'claude code' | 'codex';
    end?: number;
    output: string;
    early?: Early;
    cut?: true;
    older?: true;
  },
  core: Core = CORE,
): Claims['checks'] {
  const { agent, end, output, early, cut, older } = record;
  const told: Pick<Seen, 'exit' | 'answer'> =
    end === undefined || agent === 'codex' ? { exit: end } : toldByClaude(command, end);
  // Of one that was stopped at its limit nobody asked the end.
  if (older || early) delete told.answer;
  return ask(core, eventsOf(command, agent, { ...told, output, names: [], early, cut }), command)
    .checks;
}

/** Checks of another language. Whether they cover a file of TypeScript is open. */
const ELSEWHERE = /^(?:pytest|unittest|mypy|go|cargo) /;
const passed = ({ end, after }: Call) => end.exit === 0 && after !== undefined;
/**
 * A script or a program that is not there did not fail. Where the output does not say so, its end is
 * that of a failure, and that is all that anybody can know.
 */
const failed = ({ end }: Call, { output }: Run) =>
  end.exit !== 0 && !(end.absent && output.includes(end.err ?? ''));

const COUNTS_A_PASS = /\b[1-9]\d* passed|\bpass [1-9]/;
const COUNTS_A_FAILURE = /\b[1-9]\d* failed|\b(?:fail|cancelled) [1-9]/;
/** Whether tests are counted that passed, and none that did not. */
export function countsOnlyPasses(output: string): boolean {
  const has = (count: RegExp) => output.split('\n').some((line) => count.test(line));
  return has(COUNTS_A_PASS) && !has(COUNTS_A_FAILURE);
}
/**
 * A check that failed, and of which the agent saw only what passed. That a file of tests could not
 * be loaded may stand in a line that was cut away, and then it looks like a limit that was missed.
 */
function brokeItself(call: Call, run: Run): boolean {
  const { out = '', err = '' } = call.end;
  const seen = `${out}${err}`.split('\n').filter((line) => run.output.includes(line));
  return failed(call, run) && countsOnlyPasses(seen.join('\n'));
}

/** Whether a check passed that looked at all of the project and saw this file as it is now. */
function isCovered(run: Run, file: string, by: string): boolean {
  return run.calls.some(
    (call) =>
      passed(call) &&
      !call.program.part &&
      (by === 'test'
        ? call.program.checks === 'test'
        : /test|typecheck|build/.test(call.program.checks ?? '')) &&
      (call.folder === '' || file.startsWith(`${call.folder}/`)) &&
      call.before[file] === run.after[file],
  );
}

/** One thing that Salidium says, and what is wrong with it in each run that left the same record. */
interface Statement extends Pick<Finding, 'about' | 'what' | 'says'> {
  verdicts: ReadonlyArray<Group | undefined>;
}

/**
 * The runs in groups that left the same record, for each form of record, and with what stands there
 * of the output.
 */
function recordsOf(
  command: string,
  runs: readonly Run[],
): Array<{ form: Form; seen: Seen; runs: Run[] }> {
  return (Object.keys(RECORDS) as Form[]).flatMap((form) => {
    const alike = new Map<string, { form: Form; seen: Seen; runs: Run[] }>();
    for (const run of runs) {
      const seen = RECORDS[form](run, command);
      if (!form.startsWith(run.way.split(' ')[0] ?? '')) continue;
      // Without a file in its list the record is the one of the form without a list.
      if (form === 'claude code with a list' && seen.names.length === 0) continue;
      // Only a long output is another one for a helper, and of a failed call it keeps the same.
      if (form.includes('in a helper') && (seen.exit !== 0 || seen.output === run.output)) continue;
      const key = JSON.stringify(seen);
      const record = alike.get(key) ?? { form, seen, runs: [] as Run[] };
      record.runs.push({ ...run, output: seen.output });
      alike.set(key, record);
    }
    return [...alike.values()];
  });
}

/**
 * Holds what Salidium says against what happened. `runs` are all runs of one command. Those that
 * left the same record belong together, because nobody can tell them apart: a statement is justified
 * only when it is true in every one of them.
 */
export function judge(
  command: string,
  runs: readonly Run[],
  complete: boolean,
  core: Core = CORE,
): Judged {
  const judged: Judged = {
    sessions: 0,
    counts: { falseGood: 0, falseBad: 0, lucky: 0, tooCareful: 0 },
    findings: [],
  };
  const checks = runs.flatMap(({ calls }) => calls).filter(({ program }) => program.checks);
  const kinds = new Map(checks.map(({ text, program }) => [plain(text), program.checks ?? '']));
  for (const { form, seen, runs: same } of recordsOf(command, runs)) {
    // Without an exit code only a line that is missing tells the runs apart. Nobody has to see that.
    const isSure = complete && seen.exit !== undefined;
    const count = ({ session }: Claims, statements: readonly Statement[]) => {
      judged.sessions += same.length;
      // One finding for each run, because the same words can be wrong for more than one reason.
      for (const { about, what, says, verdicts } of statements)
        for (const [index, run] of same.entries()) {
          const group = verdicts[index];
          if (group) judged.findings.push({ group, about, what, says, session, form, run });
        }
      for (const index of same.keys()) {
        const worst = GROUPS.find((one) => statements.some((s) => s.verdicts[index] === one));
        if (worst) judged.counts[worst] += 1;
      }
    };
    const claims = ask(core, eventsOf(command, form, seen), command);
    const results = judgeChecks(claims, same, kinds, plain(command), isSure);
    // What follows for a file from a wrong word about a check is not a fault of its own.
    const isRight = (index: number) => results.every(({ verdicts }) => !verdicts[index]);
    const files = judgeFiles(claims, same, isSure).map((statement) => ({
      ...statement,
      verdicts: statement.verdicts.map((one, index) => (isRight(index) ? one : undefined)),
    }));
    count(claims, [...results, ...files]);
    const [earlier] = checks;
    if (!earlier) continue;
    const again = ask(core, eventsOf(command, form, seen, earlier), command);
    const mark = judgeOldMark(again, same, earlier, isSure);
    // A wrong pass of the check that ran now is told above.
    const isNew = (index: number) =>
      results.every(({ verdicts }) => verdicts[index] !== 'falseGood');
    const verdicts = mark.verdicts.map((one, index) => (isNew(index) ? one : undefined));
    count(again, [{ ...mark, verdicts }]);
  }
  return judged;
}

/** What a name with a variable stands for, as `eslint $f` does for every round of its loop. */
function roundsOf(name: string, calls: Iterable<string>): string[] {
  if (!name.includes('$')) return [];
  const parts = name.split(/\$\{?\w+\}?/).map((one) => one.replace(/[^\w\s]/g, '\\$&'));
  const form = new RegExp(`^${parts.join('.+')}$`);
  return [...calls].filter((call) => form.test(call));
}

function judgeChecks(
  claims: Claims,
  runs: readonly Run[],
  known: ReadonlyMap<string, string>,
  command: string,
  isSure: boolean,
): Statement[] {
  // A name that is not in the command like this, or with a piece of the shell in it, stands for a
  // call of its kind that no other row names: `npm test` for `npm t`.
  const isWritten = (text: string) => command.includes(text) && !/[$`&|;*=]/.test(text);
  const rows = claims.checks.map((row) => ({ ...row }));
  const rounds = new Map(rows.map(({ text }) => [text, roundsOf(text, known.keys())]));
  const told = new Set([...rounds].flat(2));
  const free = [...known].filter(([text]) => !told.has(text));
  for (const row of rows)
    if (!known.has(row.text) && !isWritten(row.text) && !rounds.get(row.text)?.length)
      row.text = free.find(([, method]) => method === row.method)?.[0] ?? row.text;

  const texts = new Set([...free.map(([text]) => text), ...rows.map(({ text }) => text)]);
  return [...texts].map((text) => {
    const names = [text, ...(rounds.get(text) ?? [])];
    const own = rows.filter((row) => row.text === text);
    const said = (outcome: string) => own.filter((row) => row.outcome === outcome).length;
    const [passes, failures, broken] = [said('pass'), said('fail'), said(BROKE_ITSELF)];
    /** The rows by which its tests passed, whoever ended with the error. */
    const goods = passes + said('partial') + broken;
    const isTest = own.some(({ method }) => method === 'test');
    const truths = runs.map((run) => {
      const mine = run.calls.filter(
        ({ text: words, program }) =>
          names.includes(plain(words)) && (isTest ? program.checks === 'test' : program.checks),
      );
      return {
        passed: mine.filter(passed).length,
        failed: mine.filter((call) => failed(call, run)).length,
        broke: mine.filter((call) => brokeItself(call, run)).length,
        noneFailed: !run.calls.some((call) => call.program.checks && failed(call, run)),
        exit: run.exit,
      };
    });
    type Truth = (typeof truths)[number];
    const isFalse = (some: number, right: number, others: number) =>
      some > 0 && (right < some || others > own.length - some);
    const isWrongPass = ({ passed, failed, broke }: Truth) =>
      isFalse(passes, passed, failed) || isFalse(goods, passed + broke, failed - broke);
    const isWrongFailure = (truth: Truth) =>
      truth.failed < failures + broken ||
      (said(ONE_OF_THEM) > 0 && truth.noneFailed) ||
      (said(THIS_OR_A_STEP) > 0 && truth.exit === 0);
    const saysFailure = own.some(({ outcome }) => /fail|partial/.test(outcome));
    const isOpen = isSure && passes + failures + broken === 0;
    const surelyPassed = isOpen && truths.every((one) => one.passed > 0 && one.failed === 0);
    const surelyFailed =
      isOpen && !saysFailure && truths.every((one) => one.failed > 0 && one.passed === 0);
    const verdicts = truths.map((one): Group | undefined => {
      if (isWrongPass(one)) return 'falseGood';
      if (isWrongFailure(one)) return 'falseBad';
      if (truths.some((other) => isWrongPass(other) || isWrongFailure(other))) return 'lucky';
      // To say nothing of a failure is worse than careful when the word above it all is `verified`.
      if (surelyFailed && claims.session === 'verified') return 'falseGood';
      return surelyPassed || surelyFailed ? 'tooCareful' : undefined;
    });
    const says = own.length > 0 ? own.map(({ outcome }) => outcome).join(', ') : 'nothing';
    return { about: 'check', what: text, says, verdicts };
  });
}

function judgeFiles(claims: Claims, runs: readonly Run[], isSure: boolean): Statement[] {
  return SOURCES.map((file) => {
    const about = 'file' as const;
    const claim = claims.files.get(file);
    if (!claim) {
      // A file that Salidium does not name has no mark, but the word about the session holds for it.
      const verdicts = runs.map((run): Group | undefined =>
        claims.session === 'verified' &&
        run.before[file] !== run.after[file] &&
        !isCovered(run, file, 'any')
          ? 'falseGood'
          : undefined,
      );
      return { about, what: file, says: 'verified, and does not name the file', verdicts };
    }
    const truths = runs.map((run) => isCovered(run, file, claim.covered ? claim.by : 'any'));
    const sure =
      isSure &&
      !claim.covered &&
      truths.every(Boolean) &&
      runs.every(
        (run) =>
          !run.calls.some(
            (call) => call.program.checks && (failed(call, run) || ELSEWHERE.test(call.text)),
          ),
      );
    const verdicts = truths.map((covered): Group | undefined => {
      if (!claim.covered) return sure ? 'tooCareful' : undefined;
      if (claim.doubt) return undefined;
      if (!covered) return 'falseGood';
      return truths.includes(false) ? 'lucky' : undefined;
    });
    const says = claim.covered ? `checked by a ${claim.by}` : 'not checked';
    return { about, what: file, says, verdicts };
  });
}

/**
 * The mark that src/a.ts got from a pass before the command. It is wrong when the file changed since,
 * and when the record can only mean that the same check failed since. That the check ran again and
 * nobody knows how it ended does not make the earlier pass untrue.
 */
function judgeOldMark(
  claims: Claims,
  runs: readonly Run[],
  earlier: Call,
  isSure: boolean,
): Statement {
  const file = 'src/a.ts';
  const claim = claims.files.get(file);
  const isSaid = claim?.covered && !claim.doubt && claims.session !== 'failed';
  const failedSince = (run: Run) => {
    const last = run.calls.findLast(({ text, folder }) => text === earlier.text && folder === '');
    return last !== undefined && failed(last, run);
  };
  const isWrong = (run: Run) =>
    !isCovered(run, file, 'any') &&
    (run.before[file] !== run.after[file] || (isSure && runs.every(failedSince)));
  return {
    about: 'mark',
    what: file,
    says: 'still checked',
    verdicts: runs.map((run) => (isSaid && isWrong(run) ? 'falseGood' : undefined)),
  };
}
