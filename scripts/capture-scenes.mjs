/*
 * The way that the tour of the README and the film of the front page take through the product: from
 * the answer of the agent to the file that changed after the tests, to the run itself, and on to a
 * session with a failed check.
 *
 * Each scene begins with a press on something that is in sight then, the first one with none. `there`
 * is on the page once the press has worked. `look` is what the film goes closer to, from the first of
 * these to the last. Without it the camera stays where it is.
 */
import { facts, fold, list, main } from './capture-context.mjs';

export const SCENES = [
  {
    name: 'session',
    there: (page) => facts(page).getByText('118 tests passed'),
  },
  {
    name: 'changed-after',
    press: (page) => fold(facts(page), 'stripe.ts'),
    there: (page) => facts(page).getByText('created.set(key, charge)'),
    look: (page) => [
      fold(facts(page), '118 tests passed'),
      fold(facts(page), 'stripe.ts').locator('..'),
    ],
  },
  {
    name: 'run',
    press: (page) => fold(facts(page), '118 tests passed'),
    there: (page) => facts(page).getByText('pnpm vitest run'),
  },
  {
    name: 'failed',
    press: (page) => list(page).getByRole('link', { name: /Move product images to the CDN/ }),
    there: (page) => facts(page).getByText('3 tests failed'),
  },
];

/** Goes back to the first scene. */
export const START = {
  press: (page) => list(page).getByRole('link', { name: /Fix double charges on checkout retry/ }),
  there: (page) => main(page).getByText('returns the first charge again'),
};
