import type { Run, SessionPage } from '@salidium/protocol';
import { endOf, isUnsure, kindOf, many } from './checkKind.ts';

/** What the record comes to, in a sentence or two. `bad`: something printed that it failed. */
export interface Finding {
  text: string;
  bad?: true;
  /** The files as they are now were not checked. What checks them again is offered. */
  behind?: true;
  /** What follows from it for what happens now. */
  more?: string;
}

const LAST_WORD: Record<string, string> = {
  Tests: 'the tests',
  Lint: 'lint',
  'Type check': 'the type check',
  'Format check': 'the format check',
  Build: 'the build',
};
const theCheck = ({ check }: Run) => LAST_WORD[kindOf(check)] ?? 'the last check';
const isTests = ({ check }: Run) => kindOf(check) === 'Tests';
const startsLarge = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function failedOf(runs: readonly Run[]): Finding | undefined {
  const failed = runs.filter((run) => run.end === 'failed' && !isUnsure(run));
  const [first, second] = failed;
  if (!first) return undefined;
  if (failed.length > 2) return { text: `${failed.length} checks failed.`, bad: true };
  if (second)
    return {
      text: `${startsLarge(theCheck(first))} and ${theCheck(second)} failed.`,
      bad: true,
    };
  const { failed: n, passed } = first.counts ?? {};
  if (isTests(first) && n && passed !== undefined)
    return { text: `${n} of ${many(n + passed, 'test')} failed.`, bad: true };
  return { text: `${endOf(first)}.`, bad: true };
}

/** The finding over the checks: a failure first, then what they did not see, then how they ended. */
function checksOf({ facts, way }: SessionPage): Finding {
  const { runs, after, more } = facts;
  if (!runs.length) {
    if (facts.known === 'nothing') return { text: 'Nothing was run or changed.' };
    return { text: way.steps ? 'No check recorded.' : 'Nothing was run.' };
  }
  const failed = failedOf(runs);
  if (failed) return failed;
  if (runs.some(isUnsure)) return { text: 'One of the checks failed.' };

  const lateFor = (run: Run) => {
    const later = after[run.after];
    return (later?.changed.length ?? 0) + (later?.more ?? 0);
  };
  const passed = runs.filter(({ end }) => end === 'passed');
  const behind = passed.filter(lateFor);
  const last = behind.find(isTests) ?? behind[0];
  if (last)
    return {
      text: `${many(lateFor(last), 'file')} changed after ${theCheck(last)} passed.`,
      behind: true,
    };

  const without = runs.length - passed.length;
  const [first] = runs;
  if (without && first)
    return {
      text:
        runs.length === 1
          ? `${endOf(first)}.`
          : `${without} of ${many(runs.length, 'check')} ${without === 1 ? 'has' : 'have'} no result.`,
    };
  const isStill = runs.every((run) => after[run.after]?.held);
  const how =
    runs.length > 1
      ? more
        ? 'No check failed.'
        : 'All checks passed.'
      : first && `${endOf(first)}.`;
  return { text: `${how}${isStill ? ' No later changes.' : ''}` };
}

/**
 * The line that stands over the record. It says only what was recorded: how the session stands, and
 * what the checks came to. `clock` writes a time as the page does. `paused`: what is said while
 * recording is paused. Then its first sentence is the finding.
 */
export function findingOf(
  page: SessionPage,
  clock: (at: string) => string,
  paused?: string,
): Finding {
  const { state, waits, facts, turns } = page;
  if (paused) {
    const [, text = paused, more] = /^(.*?\.) (.+)$/.exec(paused) ?? [];
    return { text, more };
  }
  if (waits && state === 'waits') {
    const what = { permission: 'your permission', answer: 'your answer', person: 'you' }[waits.for];
    return { text: `Waits for ${what} since ${clock(waits.since)}.` };
  }
  if (state === 'works') {
    const running = facts.started.find(({ left }) => !left);
    const kind = running && kindOf(running.label);
    if (kind === 'Tests') return { text: 'Working. The tests are running.' };
    if (kind && kind !== 'Check')
      return { text: `Working. ${startsLarge(LAST_WORD[kind] ?? kind)} is running.` };
    if (!facts.runs.length) return { text: 'Working. No check yet.' };
    const found = checksOf(page);
    return { ...found, behind: undefined, text: `Working. ${found.text}` };
  }
  const end = turns.at(-1)?.end;
  if (!end) return checksOf(page);
  const how =
    end.how === 'error'
      ? 'Ended with an error.'
      : end.how === 'silent'
        ? waits
          ? 'Ended while it waited for you.'
          : 'Stopped without an answer.'
        : end.error
          ? 'It was stopped.'
          : 'You stopped it.';
  const found = facts.known === 'nothing' ? undefined : checksOf(page);
  return { ...found, text: found ? `${how} ${found.text}` : how };
}
