import type { Verification, VerificationMethod } from '../state/runState.ts';
import { stripAnsi } from './parseRunnerOutput.ts';

// The words by which an output tells whose failure it shows, where no runner printed a result.

/**
 * What a check of each kind prints when it fails, in forms that are no result of a runner.
 * `own`: only a check of this kind prints it, so it says whose failure it was. `common`: others print
 * it too, so it says that only when none of them ran behind the check. `any`: what a hook of Git and
 * a server behind `git push` print as well. A build has no words of its own, because what is deployed
 * or documented behind it is often built once more. Of a linter only the sum is its own: several
 * print the same line for a fault, and often a second one runs behind the first.
 */
const SIGNS: Partial<Record<VerificationMethod, { own?: RegExp; common: RegExp; any?: RegExp }>> = {
  test: {
    own: /^[ \t]*(?:Test Suites|Tests): .*\b[1-9]\d* failed\b|\b[1-9]\d* failed, \d+ passed\b.* in [\d.]+ ?s\b|\btests? completed, [1-9]\d* failed\b|\bTest failed\. +See above/im,
    common:
      /(?:^|[=,:(|])[ \t]*[1-9]\d* (?:tests? |suites? )?(?:failed|failing|failures?)\b|\b[1-9]\d* errors? in [\d.]+ ?s/im,
    any: /\bAssertionError\b/,
  },
  build: {
    common:
      /\bFailed to compile\b|\berror during build\b|^[^\w\n]{0,20}build fail(?:ed|ure)\b|\bwith [1-9]\d* errors?\b|\berror TS\d+:|[✘X] \[ERROR\] |^\S+\.go:\d+:\d+: /im,
    any: /\bRollupError\b|\[ERROR\] /,
  },
  typecheck: {
    own: /\bFound [1-9]\d* errors? in [1-9]\d* files? \(checked /i,
    common: /\berror TS\d+:|\bFound [1-9]\d* (?:type )?errors?\b/i,
  },
  lint: {
    own: /(?:^|\s)[1-9]\d* problems? \([1-9]\d* errors?\b/i,
    common:
      /\bFound [1-9]\d* (?:errors?|issues?|problems?)\b|(?:^|\s)[1-9]\d* (?:problems?\b|offenses?\b|issues?:)|^\S+:\d+:\d+: [A-Z]{1,4}\d{2,4}\b|\bCode style issues\b|\bOops! Something went wrong!/im,
  },
};
/** A script or a target that failed, with its name. */
const NAMED =
  /^npm (?:ERR!|error) Lifecycle script [`'"]([\w:./-]+)|^g?make(?:\[\d+\])?: \*\*\* \[(?:[^\]\s]+: )?([\w./-]+)\] Error/gim;
const GIT = /^[\s({]*git\s/;
/** Steps that print none of these words. What a file holds, `cat` prints too. */
const QUIET = /^[\s({]*(?:ls|pwd|which|type|sleep|date|cd|pushd|popd)(?=[\s)}]|$)/;
/** What stands in an output when a hook of Git failed. A hook runs checks of its own. */
const HOOK =
  /\bhusky\b|\blefthook\b|\blint-staged\b|\bhook id: |\bpre-(?:commit|push) (?:hook|script)\b/i;

/** Whether an output says itself that this check failed. `behind`: the steps that ran after it. */
export function saysItFailed(
  { method, check = '' }: Pick<Verification, 'method' | 'check'>,
  output: string,
  behind: readonly string[],
): boolean {
  const text = stripAnsi(output);
  if (HOOK.test(text) && behind.some((step) => GIT.test(step))) return false;
  const names = [...text.matchAll(NAMED)].map(([, script, target]) => script ?? target);
  if (check.split(/\s+/).some((word) => names.includes(word))) return true;
  const { own, common, any } = SIGNS[method] ?? {};
  if (own?.test(text)) return true;
  const others = behind.filter((step) => !QUIET.test(step));
  if (others.length === 0 && any?.test(text)) return true;
  return others.every((step) => GIT.test(step)) && common?.test(text) === true;
}

/** A folder that a command went to and that is not there. What stands behind that step never ran. */
const NO_FOLDER =
  /(?:^|[\s:])(?:cd|pushd|popd):(?:\d+:)? (?:(?:no such file or directory|not a directory|permission denied|string not in pwd): .+|directory stack empty|.+: (?:no such file or directory|not a directory|permission denied))\s*(?:Shell cwd was reset to .*)?\s*$/i;

/** Whether an output ends with the word of the shell that it could not go to a folder. */
export const wentNowhere = (output: string): boolean =>
  NO_FOLDER.test(stripAnsi(output.slice(-600)));
