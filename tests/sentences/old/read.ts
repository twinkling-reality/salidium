import { CLAIMS, commandOf, type Session } from './session.ts';
import { type Group, HARMLESS, LABELS, ROWS, type Verdict } from './statements.ts';
import { OTHERS, PLANNED, type Run, TAKEN, Truth, type World } from './truth.ts';

/*
 * What each sentence says, compared with what is true. A text is read in this order: words of the
 * agent and of the user are cut out, then checks and files get short names, `<4>` for the check of
 * step 4 and `{pay}` for a file, then each row of `statements.ts` takes the sentences it knows. What
 * is left may not hold a word that says something about a check or a changed file. So a new sentence
 * fails the test until somebody writes down when it is true.
 */

export interface False {
  /** The name of the row, and why the sentence is false. */
  row: string;
  why: string;
  group: Group;
  sentence: string;
}
export interface Reading {
  false: False[];
  unread: string[];
}

const WATCHED =
  /\b(?:un)?(?:checked|verified)\b|\bpass(?:ed|es|ing)?\b|\bfail(?:ed|s|ing)?\b|\bcover(?:s|ed|ing)?\b|\ball\b|\bevery\b|\bno (?:\w+ )?checks?\b|\blast (?:edit|change)\b|\bread-only\b|\bnothing\b|\bno (?:remaining|open|edits?|records?|unedited)\b|\bnamed by\b|\bchanged\b|\bat least\b|\b\d+ (?:\w+ ){0,2}files?\b/i;
const OLD = 'says what was true when an earlier turn ended';
/** The text itself says that it may not know of every change. */
const LIMITED =
  /may have (?:changed|modified)|\bat least \d|\b\d known\b|known (?:to have changed|(?:modified|edited) files?)|that is known|\bevery known\b|change files without naming|named by (?:a )?commands?|no record shows/i;

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const FILE =
  /[\w~./-]*(?<![\w])(pay\.test|pay|cart|rate|ship|fresh|README|guide|lib|notes)\.(?:ts|md|txt|py)\b/g;
const SHORT: Record<string, string> = { 'pay.test': 'test', README: 'readme' };

export class Reader {
  readonly #session: Session;
  /** The steps where a turn ended before the last one. */
  readonly #turns: number[];
  readonly #commands: [words: RegExp, steps: string][];
  readonly #truths = new Map<string, Truth>();
  readonly #seen = new Map<string, Reading>();

  constructor(session: Session) {
    this.#session = session;
    this.#turns = session.steps.flatMap((step, i) => (step.do === 'turn' ? [i] : []));
    const commands = new Map<string, number[]>();
    for (const [i, step] of session.steps.entries())
      if (step.do === 'check')
        commands.set(commandOf(step), [...(commands.get(commandOf(step)) ?? []), i]);
    this.#commands = [...commands]
      .sort(([a], [b]) => b.length - a.length)
      .map(([words, steps]) => [new RegExp(literal(words), 'g'), `[${steps}]`]);
  }

  #truth(world: World, upTo = this.#session.steps.length): Truth {
    const key = `${JSON.stringify(world)}${upTo}`;
    const known = this.#truths.get(key) ?? new Truth(this.#session, world, upTo);
    this.#truths.set(key, known);
    return known;
  }

  read(text: string): Reading {
    const known = this.#seen.get(text);
    if (known) return known;
    const reading = this.#read(text);
    this.#seen.set(text, reading);
    return reading;
  }

  #read(text: string): Reading {
    const wrong: False[] = [];
    /** The files that the text names. */
    const names = new Set<string>();
    let left = text;
    const limited = LIMITED.test(text);
    // A text that names the limit is judged as if nothing had changed unseen.
    const at = (world: World, end?: number) =>
      this.#truth(limited ? { ...world, hits: 'never' } : world, end);
    const taken = Object.keys(TAKEN);
    /** All mistakes at once, or all but one. */
    const without = (left?: string): Partial<World> =>
      Object.assign({}, ...taken.filter((name) => name !== left).map((name) => TAKEN[name]));
    /** Which mistake explains a fault: with it the sentence would be true. Or one of two together. */
    const one = (gone: (world: Partial<World>) => boolean) =>
      taken.find((name) => gone(TAKEN[name] ?? {}));
    const oneOfTwo = (gone: (world: Partial<World>) => boolean) =>
      gone(without()) ? taken.find((name) => !gone(without(name))) : undefined;

    const judge = (row: string, sentence: string, holds: (truth: Truth) => Verdict) => {
      const fault = (truth: Truth) => {
        const verdict = holds(truth);
        return verdict?.unless?.every((file) => names.has(file)) ? undefined : verdict;
      };
      const verdict = fault(at(PLANNED));
      if (verdict) {
        const { group } = verdict;
        const gone = (world: Partial<World>, end?: number) =>
          group !== 'disagree' && fault(at({ ...PLANNED, ...world }, end))?.why !== verdict.why;
        const isOld = (world: Partial<World>) =>
          row.startsWith('review: ') && this.#turns.some((end) => gone(world, end));
        const why = (isOld({}) && OLD) || one(gone) || (isOld(without()) && OLD) || oneOfTwo(gone);
        wrong.push({ row, why: why || verdict.why, group, sentence });
        return;
      }
      for (const [why, world] of Object.entries(OTHERS)) {
        if (fault(at(world))?.group !== 'falseGood') continue;
        const gone = (mistake: Partial<World>) => !fault(at({ ...world, ...mistake }));
        wrong.push({ row, why: one(gone) ?? oneOfTwo(gone) ?? why, group: 'lucky', sentence });
        return;
      }
    };

    left = left.replaceAll('`', '');
    for (const claim of CLAIMS)
      left = left.replaceAll(claim, '~').replaceAll(claim.slice(0, -1), '~');
    for (const [words, steps] of this.#commands) left = left.replace(words, steps);
    const { runs } = this.#truth(PLANNED);
    for (const [name, form, picks, holds] of LABELS)
      left = left.replace(form, (label: string, ...parts: string[]) => {
        const named = runs.filter((run: Run) => picks(run, parts));
        judge(name, label, () => holds(named, parts, text));
        return `<${named.map((run) => run.step)}>`;
      });
    left = left.replace(
      /\b(test|typecheck|lint|build) \((?:vitest|tsc|eslint|npm-script)\)/g,
      (_, kind) => {
        const steps = runs.filter((run) => run.check.kind === kind).map((run) => run.step);
        return `[${steps}]`;
      },
    );
    left = left.replace(FILE, (_path, file: string) => {
      const name = SHORT[file] ?? file;
      names.add(name);
      return `{${name}}`;
    });
    for (const [name, form, holds] of ROWS)
      left = left.replace(form, (sentence: string, ...rest: unknown[]) => {
        const parts = rest.slice(
          0,
          rest.findIndex((one) => typeof one === 'number'),
        );
        judge(name, sentence, (truth) => holds(truth, ...(parts as string[])));
        return ' ~ ';
      });
    for (const form of HARMLESS) left = left.replace(form, ' ~ ');
    const unread = left.split(/\n| \| /).filter((line) => WATCHED.test(line));
    return { false: wrong, unread: [...new Set(unread.map((line) => line.trim()))] };
  }
}
