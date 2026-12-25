/*
 * The way that the tour of the README and the film of the front page take through the product: from
 * the answer of the agent to the file that changed after the tests, to the run itself, and on to a
 * session with a failed check.
 *
 * Each scene begins with a press on something that is in sight then, the first one with none. `there`
 * is on the page once the press has worked. `look` is what the film goes closer to.
 */
import { facts, fold, LABELS, list, main, part } from './capture-context.mjs';

/** By the words that are seen. Behind them a button says to those who hear the page where it leads. */
const button = (within, words) => within.getByRole('button').filter({ hasText: words }).first();

export const SCENES = [
  {
    name: 'session',
    there: (page) => facts(page).getByText('118 passed'),
    look: (page) => facts(page),
  },
  {
    name: 'changed-after',
    press: (page) => button(facts(page), 'stripe.ts'),
    there: (page) => part(page, LABELS.files).getByText('created.set(key, charge)'),
    look: (page) => part(page, LABELS.files),
  },
  {
    name: 'run',
    press: (page) => button(facts(page), 'pnpm vitest run'),
    there: (page) => part(page, LABELS.way).getByText('Test Files'),
    look: (page) => fold(part(page, LABELS.way), 'Run all tests').locator('..'),
  },
  {
    name: 'failed',
    press: (page) => list(page).getByRole('link', { name: /Move product images to the CDN/ }),
    there: (page) => facts(page).getByText('3 failed'),
    look: (page) => facts(page),
  },
];

/** Goes back to the first scene. */
export const START = {
  press: (page) => list(page).getByRole('link', { name: /Fix double charges on checkout retry/ }),
  there: (page) => main(page).getByText('returns the first charge again'),
};
