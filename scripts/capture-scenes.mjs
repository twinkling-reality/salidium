/*
 * The way that the tour of the README and the film of the front page take through the product: from
 * the answer of the agent to the file that changed after the tests, to the run itself, and on to a
 * session with a failed check.
 *
 * Each scene begins with a press on something that is in sight then, the first one with none. `there`
 * is on the page once the press has worked. `look` is what the film goes closer to.
 */
import { facts, LABELS, list, main, part, tab } from './capture-context.mjs';

export const SCENES = [
  {
    name: 'session',
    there: (page) => main(page).getByText('118 passed'),
    look: (page) => main(page),
  },
  {
    name: 'changed-after',
    press: (page) => tab(page, 'Files'),
    there: (page) => part(page, LABELS.files).getByText('stripe.ts'),
    look: (page) => part(page, LABELS.files),
  },
  {
    name: 'run',
    press: (page) => tab(page, 'Checks'),
    there: (page) => facts(page).getByText('pnpm vitest run'),
    look: (page) => facts(page),
  },
  {
    name: 'failed',
    press: (page) => list(page).getByRole('link', { name: /Move product images to the CDN/ }),
    there: (page) => main(page).getByText('3 failed'),
    look: (page) => main(page),
  },
];

/** Goes back to the first scene. */
export const START = {
  press: (page) => list(page).getByRole('link', { name: /Fix double charges on checkout retry/ }),
  there: (page) => main(page).getByText('returns the first charge again'),
};
