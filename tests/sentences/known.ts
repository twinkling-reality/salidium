import {
  edit,
  listed,
  make,
  run,
  type Session,
  say,
  script,
  session,
  shared,
  turn,
  words,
} from './session.ts';

/*
 * Small sessions that show or showed a false sentence, by the reason why it is false. The test asks
 * them every time, and `ceilings.json` has the number of sessions for each sentence. They stay here
 * when the fault is repaired, so that it is seen when it comes back.
 */
export interface Known {
  /** Why the sentences are false, in the words of `statements.ts`, `truth.ts` and `read.ts`. */
  why: string;
  shown: Session[];
}

export const KNOWN: Known[] = [
  {
    why: 'does not say that a command nobody can read may have changed files',
    shown: [
      session(script('cart'), run('test', 'fail')),
      session(edit('test'), run('types'), words('test')),
      session(script('cart'), edit('readme')),
      session(edit('ship'), run('types', 'pass', 'pay'), words('ship', false)),
      session(script(), run('part')),
      session(words('pay'), script('unseen')),
      session(script('pay'), run('test'), edit('readme', 'helper')),
      { ...session(script('pay')), end: 'waiting' },
      session(script(), run('types', 'fail')),
      session(edit('ship'), script('cart'), run('test')),
      session(edit('lib'), run('test', 'pass', 'rate'), run('types'), script()),
      session(edit('pay'), run('types'), run('script'), edit('rate', 'helper'), script()),
      session(edit('ship'), edit('rate'), run('testB'), run('part'), script()),
      session(edit('pay'), run('test'), words('rate'), run('types'), script('cart')),
    ],
  },
  {
    why: 'counts a type check of another project for every file',
    shown: [
      session(edit('cart'), edit('lib', 'helper'), run('typesTools'), run('script')),
      session(words('ship'), run('typesTools')),
      session(
        shared('rate'),
        edit('test'),
        run('strict'),
        run('typesTools', 'odd', undefined, 'helper'),
      ),
      session(edit('pay'), run('typesTools', 'pass', 'test')),
      session(edit('lib', 'helper'), edit('cart'), run('typesTools')),
      session(edit('lib'), run('testB', 'pass', 'test'), run('typesTools'), run('part')),
      session(run('test'), words('guide', false), run('typesTools')),
    ],
  },
  {
    why: 'forgets that all tests failed once a part of them failed',
    shown: [
      session(edit('test'), run('strict'), edit('pay'), run('test', 'fail'), run('testB', 'fail')),
      session(
        words('test'),
        run('strict'),
        run('test', 'fail'),
        run('testA', 'fail'),
        run('testB', 'pass', 'rate'),
      ),
    ],
  },
  {
    why: 'counts fewer files than the first line of the report',
    shown: [
      session(shared('test'), edit('rate'), run('testA'), run('test', 'hiddenPass')),
      session(words('cart'), run('test'), make('fresh'), run('typesTools')),
      session(edit('lib', 'helper'), words('test'), run('test', 'hiddenPass')),
      session(listed('rate'), run('testB', 'pass', 'pay'), listed('readme')),
      session(words('ship', false), make('fresh'), run('test')),
      session(edit('pay'), run('test'), words('ship', false), run('testB')),
    ],
  },
  {
    why: 'leaves out that a check of the file failed later',
    shown: [session(edit('notes'), run('test'), run('script', 'odd', undefined, 'helper'))],
  },
  {
    why: 'leaves out a file that changed and that no check covers',
    shown: [
      session(make('fresh'), run('test'), edit('guide'), script()),
      session(edit('guide', 'helper'), run('testB')),
      session(edit('test'), run('strict'), words('lib'), words('pay', false)),
    ],
  },
  {
    why: 'is only true if a check without a result passed',
    shown: [
      {
        ...session(edit('test', 'helper'), turn, run('test', 'hiddenPass', 'cart')),
        end: 'waiting',
      },
      session(run('strict'), words('rate'), run('types', 'hiddenPass')),
      {
        ...session(
          run('test'),
          edit('rate'),
          turn,
          run('types', 'hiddenPass'),
          run('script', 'pass', 'ship', 'helper'),
        ),
        end: 'waiting',
      },
      {
        ...session(edit('cart'), run('part'), turn, run('test', 'hiddenPass'), listed('pay')),
        end: 'waiting',
      },
      session(
        edit('rate'),
        run('typesTools'),
        words('cart'),
        words('lib', false),
        run('test', 'hiddenPass'),
      ),
    ],
  },
  {
    why: 'says what was true when an earlier turn ended',
    shown: [
      session(make('fresh'), run('typesTools'), turn, edit('ship')),
      session(
        run('test', 'fail'),
        turn,
        run('test'),
        say('Changed cart.ts. The build passes.'),
        turn,
      ),
      session(edit('lib'), turn, run('testB')),
      {
        ...session(run('script', 'pass', 'pay', 'helper'), turn, run('strict', 'fail', 'test')),
        end: 'waiting',
      },
      { ...session(edit('lib'), run('test'), turn, edit('rate')), end: 'working' },
      { ...session(edit('pay', 'helper'), run('part'), turn, edit('ship')), end: 'working' },
    ],
  },
  {
    why: 'a file changed later',
    shown: [
      session(run('build'), edit('readme')),
      session(shared('cart'), run('test'), listed('ship'), run('typesTools')),
      session(run('test', 'pass', 'cart', 'helper'), run('types'), edit('readme')),
    ],
  },
  {
    why: 'the named check does not cover all of them',
    shown: [
      session(edit('cart', 'helper'), run('test', 'pass', 'rate'), run('testA')),
      session(script('pay'), edit('pay'), edit('ship'), run('test'), run('testB')),
    ],
  },
  {
    why: 'fewer files than changed',
    shown: [session(edit('readme'))],
  },
  {
    why: 'fewer unchecked files than there are',
    shown: [session(edit('notes'), run('test'), run('script', 'odd', undefined, 'helper'))],
  },
  {
    why: 'fewer files changed after it',
    shown: [
      session(
        edit('rate'),
        run('test'),
        words('rate', false),
        say('Fixed pay.ts and all tests pass.'),
      ),
    ],
  },
  {
    why: 'no check is failing',
    shown: [session(edit('readme'))],
  },
  {
    why: 'the agent changed it itself',
    shown: [session(edit('readme'))],
  },
  {
    why: 'has another number of judged files than the report',
    shown: [session(edit('readme'))],
  },
  {
    why: 'has another number of unchecked files than the report',
    shown: [session(edit('readme'))],
  },
  {
    why: 'more checked files than there are',
    shown: [session(run('strict', 'pass', 'test', 'helper'), shared('lib'))],
  },
  {
    why: 'a record shows that it changed',
    shown: [session(shared('notes'))],
  },
  {
    why: 'a file that changed in it is not checked',
    shown: [session(run('testA', 'pass', 'pay'))],
  },
  {
    why: 'leaves out that only a part ran, or that nobody knows which',
    shown: [session(run('part'))],
  },
  {
    why: 'leaves out that only a part of the tests ran',
    shown: [session(run('part'))],
  },
  {
    why: 'has another number of checked files than the report',
    shown: [session(edit('notes', 'helper'), run('test'))],
  },
  {
    why: 'one failed',
    shown: [session(run('testA', 'odd', 'pay'), run('test'))],
  },
  {
    why: 'a later one passed',
    shown: [session(run('test', 'odd'), run('testA'))],
  },
  {
    why: 'the result of an earlier one is recorded',
    shown: [session(run('test'), run('test', 'empty'))],
  },
  {
    why: 'a permission is asked for',
    shown: [{ ...session(), end: 'waiting' }],
  },
  {
    why: 'the turn failed',
    shown: [{ ...session(), end: 'failed' }],
  },
  {
    why: 'one ran',
    shown: [session(words('ship', false), run('build', 'hiddenPass'))],
  },
  {
    why: 'the check did pass before it was said',
    shown: [session(run('typesTools'), say('Changed cart.ts. The build passes.'))],
  },
  {
    why: 'a test run passed after the last edit',
    shown: [session(edit('test', 'helper'), run('types'), run('script'))],
  },
  {
    why: 'leaves out that files changed after it began',
    shown: [session(run('test'), edit('notes'), say('All tests pass.'))],
  },
  {
    why: 'it did not',
    shown: [
      session(
        edit('pay'),
        shared('ship'),
        run('test', 'pass', undefined, 'helper'),
        run('test', 'fail'),
      ),
    ],
  },
  {
    why: 'the file did not change later',
    shown: [session(edit('guide', 'helper'), run('testB'))],
  },
  {
    why: 'a check of this kind is failing',
    shown: [session(run('test', 'fail'), run('testA'), run('script'))],
  },
  {
    why: 'nothing changed after it',
    shown: [session(run('test'), make('fresh'), say('All tests pass.'), run('build'))],
  },
  {
    why: 'a check ran',
    shown: [session(run('part'), words('guide', false))],
  },
  {
    why: 'a code file changed later',
    shown: [
      session(
        make('fresh'),
        run('test'),
        run('types', 'pass', 'cart', 'helper'),
        run('types'),
        edit('readme'),
      ),
    ],
  },
  {
    why: 'a file changed before it',
    shown: [session(edit('readme'), run('test', 'fail'), edit('ship'))],
  },
  { why: 'a file changed', shown: [session(shared('readme'))] },
];
