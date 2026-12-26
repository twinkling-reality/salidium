import { appendFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Piece,
  type Program,
  Recorder,
  type Step,
  type Story,
} from './__fixtures__/twoWays.ts';

/*
 * Made-up sessions in which a value becomes known at any point: before, between and after the hook
 * and the record of each entry, while Salidium runs, while it does not, and with starts between.
 * Each is told twice, with a password and with a word that is none. Both have to give the same page.
 * `KNOWN_TWICE_SESSIONS` makes it longer, and `SEED` begins it elsewhere.
 */

const SESSIONS = Number(process.env.KNOWN_TWICE_SESSIONS ?? 40);
const SEED = Number(process.env.SEED ?? 1);
const AT_ONCE = 20;
const TICKS = 5;

const SECRET = 'mango-Wq8821k';
const HARMLESS = 'mango-tango-1';

/** The same numbers for the same seed, on every computer. */
function dice(seed: number) {
  let at = seed * 2_654_435_761;
  const next = () => {
    at = (at + 0x6d2b79f5) | 0;
    let t = Math.imul(at ^ (at >>> 15), 1 | at);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (of: number) => next() < of,
    below: (n: number) => Math.floor(next() * n),
    one: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T,
  };
}
type Dice = ReturnType<typeof dice>;

/** What happens in a session, with a word in it that is a password or not. */
function stepsOf({ one, chance, below }: Dice, word: string): Step[] {
  const long = 'Please look at every file of the shop and tell me what you find there. '.repeat(90);
  const requests = [
    'Set the shop up',
    `Use ${word} for the shop`,
    `Use ${word}`,
    `What is ${word}?`,
    word,
    `The shop does not start.\n\n${word}\n\nWhy?`,
    `${long}Begin with ${word}.`,
    `Begin with ${word}. ${long}`,
  ];
  const words = [
    'Working on it.',
    `I try ${word} now.`,
    `It is ${word}. I use ${word} twice.`,
    `${long}The word is ${word}.`,
  ];
  const run = (runs: string, ok: boolean): Step => ({
    runs,
    prints: `Tests  1 ${ok ? 'passed' : 'failed'} (1)`,
    ...(ok ? {} : { code: 1 }),
  });
  const work: Array<() => Step> = [
    () => ({ says: one(words) }),
    () => run('npm test', chance(0.5)),
    () => run(`npm test -- ${word}`, chance(0.5)),
    () => run(`npx vitest run src/${word}.test.ts`, chance(0.5)),
    () => ({ runs: `ls ${word}`, prints: word }),
    () => ({ runs: `echo hello > notes/${word}.txt` }),
    () => ({ runs: `rm src/${word}.ts` }),
    () => ({ runs: `echo "SHOP_PASSWORD=${word}" >> .env` }),
    () => ({ runs: 'cat .env', prints: `SHOP_PASSWORD=${word}` }),
    () => ({
      runs: `git commit -am "Add ${word}"`,
      prints: `[main ${1_000_000 + below(1_000_000)}] Add ${word}\n 1 file changed, 1 insertion(+)`,
    }),
    () => ({ edits: `src/${word}.ts`, from: 'a', to: `b ${word}` }),
    () => ({ edits: `${word}/shop.ts`, from: 'a', to: 'b' }),
    () => ({ edits: 'src/shop.ts', from: 'a', to: `const key = '${word}'` }),
    () => ({ edits: '.env', from: 'A=1', to: `SHOP_PASSWORD=${word}` }),
  ];
  const steps: Step[] = [];
  for (let turns = 1 + below(3); turns > 0; turns--) {
    steps.push({ asks: one(requests) });
    for (let n = below(6); n > 0; n--)
      steps.push(chance(0.1) ? { asks: one(requests), added: true } : one(work)());
    if (turns > 1 || chance(0.9)) steps.push({ ends: one(words) });
  }
  return steps;
}

/** One session and its twin, and how far each way has told them. */
interface Told {
  seed: number;
  dice: Dice;
  pair: [secret: Story, harmless: Story];
  /** Without hooks, as one that is only read from its file. */
  isImported: boolean;
  hooks: number;
  records: number;
}

const partOf = (pieces: readonly Piece[], way: Piece['way'], from: number, to: number) =>
  pieces.slice(from, to).filter((piece) => piece.way === way);

let recorder: Recorder;
afterEach(() => recorder.end());

/** With one sign for the word, whatever stands for it, and without what names the session. */
const alike = (value: unknown, { id, repo }: Story) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll(id, 'ID')
      .replaceAll(repo, 'REPO')
      .replaceAll(repo.split('/').at(-1) ?? repo, 'REPO')
      // Whichever of the two ways was read first names the tool and the entry, and has its own time.
      .replace(/(#\w+:\w+:\w+):hook(?::[\d-]+)?/g, '$1')
      .replace(/(:\d\d)\.\d00Z/g, '$1Z')
      .replaceAll('exec_command', 'Bash')
      .replace(/\[[A-Z_]+#\d+\]/g, '***')
      .replaceAll(SECRET, '***')
      .replaceAll(HARMLESS, '***'),
  );

async function shownOf(story: Story) {
  const page = JSON.stringify(await recorder.page(story), (key, value) =>
    // A command that holds a password cannot run again, and a long text is cut some letters earlier.
    ['version', 'rerun', 'half'].includes(key) ? undefined : key === 'gap' ? value.n > 0 : value,
  );
  return alike(
    { page: JSON.parse(page), text: (await recorder.textFor(story)).split('\n') },
    story,
  );
}

describe('a session with a password', () => {
  const worlds = Math.ceil(SESSIONS / AT_ONCE);
  it.each(Array.from({ length: worlds }, (_, n) => SEED + n))(
    'has the same page as one with a harmless word in its place, from seed %i',
    async (world) => {
      recorder = new Recorder();
      const { chance } = dice(world);
      const all = Array.from({ length: AT_ONCE }, (_, n): Told => {
        const seed = world * 1000 + n;
        const program: Program = n % 2 ? 'codex' : 'claude-code';
        const pair = [recorder.story(program), recorder.story(program)] as Told['pair'];
        for (const [i, word] of [SECRET, HARMLESS].entries())
          pair[i]?.tell(...stepsOf(dice(seed), word));
        const own = dice(seed + 0.5);
        return { seed, dice: own, pair, isImported: own.chance(0.15), hooks: 0, records: 0 };
      });
      let isRunning = false;
      for (let tick = 1; tick <= TICKS; tick++) {
        const isLast = tick === TICKS;
        if (isRunning && chance(0.5)) {
          await recorder.stop();
          isRunning = false;
        }
        if (!isRunning && (isLast || chance(0.6))) {
          await recorder.start();
          isRunning = true;
        }
        const later: Array<() => void> = [];
        for (const one of all) {
          const { length } = one.pair[0].pieces;
          const to = isLast
            ? length
            : one.hooks +
              one.dice.below(1 + Math.ceil((2 * (length - one.hooks)) / (TICKS - tick + 1)));
          const until = Math.min(to, length);
          // The file can be read later than the hooks come, and before them.
          const recordsTo = isLast || one.dice.chance(0.8) ? until : one.records;
          const [isHookFirst, isMixed] = [one.dice.chance(0.5), one.dice.chance(0.4)];
          for (const story of one.pair) {
            const hooks = one.isImported ? [] : partOf(story.pieces, 'hook', one.hooks, until);
            const records = partOf(story.pieces, 'record', one.records, recordsTo);
            if (isMixed)
              recorder.give(
                story,
                [...hooks, ...records].sort((a, b) => a.at - b.at),
              );
            else {
              recorder.give(story, isHookFirst ? hooks : records);
              later.push(() => recorder.give(story, isHookFirst ? records : hooks));
            }
          }
          Object.assign(one, { hooks: until, records: recordsTo });
        }
        if (isRunning) await recorder.read();
        for (const give of later) give();
        if (isRunning) await recorder.read();
      }
      for (const { seed, pair } of all) {
        const [secret, harmless] = [await shownOf(pair[0]), await shownOf(pair[1])];
        if (process.env.KNOWN_TWICE_OUT)
          appendFileSync(
            process.env.KNOWN_TWICE_OUT,
            `${JSON.stringify({ seed, secret, harmless })}\n`,
          );
        else expect(secret, `seed ${seed}`).toEqual(harmless);
      }
    },
    120_000,
  );
});
