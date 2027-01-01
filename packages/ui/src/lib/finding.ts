import { rowGroup, rowOf } from '@salidium/core/facts';
import type { Run, SessionPage } from '@salidium/protocol';
import {
  endOf,
  hasFailed,
  hasPassed,
  isUnsure,
  kindOf,
  many,
  scopeOf,
  unsureOf,
} from './checkKind.ts';

/** What the record comes to, in a sentence or two. `bad`: something printed that it failed. */
export interface Finding {
  text: string;
  bad?: true;
  /** It is the question that the agent left, in its own words. */
  asks?: true;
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
/** The check in a sentence. Of tests it says of which file they were, when only those ran. */
const theCheck = (run: Run) => {
  const scope = kindOf(run.check) === 'Tests' && scopeOf(run);
  return `${LAST_WORD[kindOf(run.check)] ?? 'the last check'}${scope ? ` in ${scope}` : ''}`;
};
const isTests = ({ check }: Run) => kindOf(check) === 'Tests';
/** All tests that ran may have been only a part of them. */
const isPart = (runs: readonly Run[]) => {
  const tests = runs.filter(isTests);
  return tests.length > 0 && tests.every(({ part }) => part);
};
export const startsLarge = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function failedOf(runs: readonly Run[]): Finding | undefined {
  const failed = runs.filter(hasFailed);
  const [first, second, third] = failed;
  if (!first) return undefined;
  if (second && !third)
    return {
      text: `${startsLarge(theCheck(first))} and ${theCheck(second)} failed.`,
      bad: true,
    };
  const { failed: n, passed } = first.counts ?? {};
  const how =
    isTests(first) && n && passed !== undefined
      ? `${n} of ${many(n + passed, 'test')} failed`
      : endOf(first);
  // The list names the first one too.
  const others = third ? `, and ${failed.length - 1} other checks` : '';
  return { text: `${how}${others}.`, bad: true };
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
  const unsure = runs.filter(isUnsure);
  const [one] = unsure.toSorted((a, b) => Number(a.amongStep ?? 0) - Number(b.amongStep ?? 0));
  if (one) return { text: `${unsureOf(one)}.` };
  const broken = runs.find(({ broke }) => broke);
  if (broken) return { text: `${endOf(broken)}, but the command reported an error.` };

  const lateFor = (run: Run) => {
    const later = after[run.after];
    return (later?.changed.length ?? 0) + (later?.more ?? 0);
  };
  // A text for people cannot change how a check ends, so it alone is no reason here, as in the list.
  const isBehind = (run: Run) => after[run.after]?.changed.some(({ kind }) => kind === 'code');
  const passed = runs.filter(hasPassed);
  const behind = passed.filter(isBehind);
  const last = behind.find(isTests) ?? behind[0];
  if (last) {
    const { changed = [], more } = after[last.after] ?? {};
    const did = !more && changed.every(({ gone }) => gone) ? 'deleted' : 'changed';
    return {
      text: `${many(lateFor(last), 'file')} ${did} after ${theCheck(last)} passed.`,
    };
  }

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
  // A line that names the file or the number of its tests says by itself how much of them ran.
  const isOpen = isPart(runs) && !(first && !runs[1] && (scopeOf(first) || first.counts?.passed));
  const how =
    runs.length > 1 ? (more ? 'No check failed' : 'All checks passed') : first && endOf(first);
  const limit = isOpen ? `, but ${runs[1] ? 'the tests ' : ''}may have run only in part` : '';
  return { text: `${how}${limit}.${isStill ? ' No later changes.' : ''}` };
}

/**
 * The question that an answer leaves open. The row of the list is asked for it, so that the page and
 * the list never say two things: what is older than a week waits for nobody there.
 */
export function questionOf(page: SessionPage, now: number): string | undefined {
  const row = rowOf(page);
  return rowGroup(row, page.last, now) === 'holds' ? row.questions?.list[0] : undefined;
}

/**
 * The line that stands over the record. It says only what was recorded: what the person is asked,
 * how the session stands, and what the checks came to. `clock` writes a time as the page does.
 * `paused`: what is said while recording is paused. Then its first sentence is the finding.
 */
export function findingOf(
  page: SessionPage,
  now: number,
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
    return { text: `Waiting for ${what} since ${clock(waits.since)}.` };
  }
  if (state === 'works') {
    const running = facts.started.find(({ left }) => !left);
    const kind = running && kindOf(running.label);
    if (kind === 'Tests') return { text: 'The tests are running.' };
    if (kind && kind !== 'Check')
      return { text: `${startsLarge(LAST_WORD[kind] ?? kind)} is running.` };
    // What the last check came to stands in its line. It can be another thing in a minute.
    return { text: 'Working.' };
  }
  const question = questionOf(page, now);
  if (question) return { text: `“${question}”`, asks: true };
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
