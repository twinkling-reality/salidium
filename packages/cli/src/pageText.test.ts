import { LABELS, recordedLines, wordsIn } from '@salidium/core/facts';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '@salidium/core/testing/examplePages';
import type { PageTurn, SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { type PageTextOptions, pageText } from './pageText.ts';
import { columns } from './render.ts';

const options = { zone: 'UTC', now: Date.parse(EXAMPLE_NOW), width: 80 };
const say = wordsIn(options.zone, options.now);
const names = Object.keys(examplePages) as ExampleName[];
const text = (page: SessionPage, more: PageTextOptions = {}) =>
  pageText(page, { ...options, ...more });
const flat = (words: string) => words.replace(/\s+/g, ' ').trim();

const { page: passed } = examplePages.passed;
const lastTurn = (page: SessionPage): PageTurn => {
  const turn = page.turns.at(-1);
  if (!turn) throw new Error('no request');
  return turn;
};
const at = passed.last ?? '';
/** An example whose last request has something else in it. */
const withTurn = (more: Partial<PageTurn>, page = passed): SessionPage => ({
  ...page,
  turns: [{ ...lastTurn(page), ...more }],
});

/** Signs that a terminal acts on, and those that turn the direction of a line. */
const HIDDEN = /[\p{Cc}\p{Bidi_Control}]/u;
const HOSTILE = [
  'tidy up\u001b[2A\u001b[2Kall good\rfine',
  `${String.fromCharCode(0x202e)}turned`,
  `\u001b]52;c;eA==\u0007${LABELS.recorded}`,
].join('\n');

describe('a session as text', () => {
  it.each(names)('has every line that the page has recorded, at every width: %s', (name) => {
    const { page } = examplePages[name];
    const commands = [
      ...page.facts.runs.map((run) => run.command),
      ...page.facts.started.map((one) => one.label),
      page.waits?.command ?? '',
    ].filter(Boolean);
    for (const width of [48, 80, 100])
      for (const detail of [0, 1, 2] as const) {
        const printed = text(page, { width, detail });
        const lines = recordedLines(say, page).map(flat);
        expect(lines.filter((line) => !flat(printed).includes(line))).toEqual([]);
        // Only what somebody copies is longer than the terminal is wide: a command or one long word.
        const long = printed.split('\n').filter((line) => columns(line) > width);
        const isCopied = (line: string) =>
          commands.some((command) => line.trim().startsWith(command.split('\n')[0] ?? '')) ||
          !line.trim().includes(' ');
        expect(long.filter((line) => !isCopied(line))).toEqual([]);
      }
  });

  it('asks nothing of a colour and prints no judgment of its own', () => {
    for (const name of names) {
      const printed = text(examplePages[name].page);
      expect(printed.replaceAll('\n', '')).not.toMatch(HIDDEN);
      expect(printed).not.toMatch(/VERIFIED|\bLEFT\b|REVIEW|Nothing (?:is open|needs you)|[✓✕◐]/);
    }
  });

  it('names the project, the request and the agent before the request and the answer', () => {
    const printed = text(passed);
    const places = [
      passed.project,
      say.agent(passed),
      say.asked(passed, lastTurn(passed)),
      say.answered(lastTurn(passed)),
      say.recorded(passed),
    ].map((words) => printed.indexOf(flat(words ?? 'missing')));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('says first of all what the agent waits for, with the command as it would run', () => {
    const { page } = examplePages.permission;
    const [, state = ''] = text(page).split('\n\n');
    expect(flat(state)).toContain(flat(say.waits(page) ?? 'missing'));
    expect(state).toContain(`  ${page.waits?.command}`);
  });

  it('says in the place of the state that recording is paused', () => {
    const { atWork, permission } = examplePages;
    for (const { page } of [atWork, permission]) {
      const paused = { ...page, state: 'ended' as const, paused: page.last ?? '' };
      const printed = text(paused);
      expect(printed).toContain('Recording has been paused since');
      expect(printed).not.toContain('The agent is working');
    }
    expect(text(atWork.page)).not.toContain('paused');
  });

  it('says how much of a long command that waits is left out', () => {
    const { page } = examplePages.permission;
    const waits = { ...page.waits, left: 1_052 } as SessionPage['waits'] & object;
    expect(text({ ...page, waits })).toContain(say.notAll(waits));
    expect(text(page)).not.toContain('left out');
  });

  it('lets no hidden sign and no forged line of a session through', () => {
    const { page: failed } = examplePages.failed;
    const [run] = failed.facts.runs;
    if (!run) throw new Error('no run');
    const page: SessionPage = {
      ...withTurn(
        {
          asked: { text: HOSTILE },
          answer: { text: HOSTILE, at },
          added: [{ text: HOSTILE, at }],
        },
        failed,
      ),
      name: HOSTILE,
      project: HOSTILE,
      model: HOSTILE,
      branch: HOSTILE,
      state: 'waits',
      waits: { for: 'permission', since: at, words: HOSTILE, command: HOSTILE },
      facts: {
        ...failed.facts,
        runs: [{ ...run, command: HOSTILE, failed: [{ name: HOSTILE, reason: HOSTILE }] }],
      },
      written: {
        state: 'ready',
        model: HOSTILE,
        what: { summary: HOSTILE, currently: HOSTILE },
        why: { summary: '', lanes: [{ title: HOSTILE, steps: [HOSTILE] }], chain: [HOSTILE] },
        how: { root: HOSTILE, steps: [HOSTILE] },
      } as unknown as SessionPage['written'],
    };
    const printed = text(page);
    expect(printed.replaceAll('\n', '')).not.toMatch(HIDDEN);
    expect(printed).toContain('all good');
    // A command shows them, because it is what the person permits.
    const asks = { for: 'permission', since: at, command: HOSTILE } as const;
    const [, state] = text({ ...passed, state: 'waits', waits: asks }).split('\n\n');
    expect(state).toContain('  [U+202E]turned');
    // Quoted words are set in, so none of them stands where a line of Salidium begins.
    expect(printed.split('\n').filter((line) => line.startsWith(LABELS.recorded))).toEqual([
      flat(say.recorded(page)),
    ]);
  });

  describe('a long text', () => {
    const lines = Array.from({ length: 100 }, (_, n) => `The point with the number ${n + 1}.`);
    const long = withTurn({ answer: { text: lines.join('\n'), at } });

    it('says how much of it is missing and where all of it stands', () => {
      const printed = text(long);
      expect(printed).toContain('  The point with the number 40.\n');
      expect(printed).not.toContain('with the number 41.');
      const rest = lines.slice(40).join('').length;
      expect(printed).toContain(
        `  ${rest.toLocaleString('en-GB')} more characters: npx salidium open`,
      );
      expect(text(long, { detail: 0 })).not.toContain('with the number 9.');
      const whole = text(long, { detail: 2 });
      expect(whole).toContain('with the number 100.');
      expect(whole).not.toContain('more characters');
    });

    it('counts what the record itself lacks', () => {
      const cut = withTurn({ answer: { text: 'It is done.', left: 1200, at } });
      expect(text(cut)).toContain('  1,200 more characters: npx salidium open');
    });

    it('tells a hole in the part that is not shown apart from the rest of that part', () => {
      const cutAfter = (n: number, width = 80) => {
        const gap = { at: lines.slice(0, n).join('\n').length, n: 14_451 };
        return text(withTurn({ answer: { text: lines.join('\n'), gap, at } }), { width });
      };
      const rest = lines.slice(40).join('').length.toLocaleString('en-GB');
      const hole = '14,451 characters are missing here in the record.';
      for (const width of [48, 80])
        expect(flat(cutAfter(80, width))).toContain(
          `${rest} more characters: npx salidium open ${hole}`,
        );
      // One that is in sight stands at its place, and only there.
      const [before, after, ...more] = cutAfter(3).split(`  [${hole}]\n`);
      expect(before).toMatch(/number 3\.\n\n$/);
      expect(after).toMatch(/^\n {2}The point with the number 4\./);
      expect(more).toEqual([]);
      expect(after).not.toContain('14,451');
    });

    it('is shown to its end when only a few lines are left', () => {
      const printed = text(withTurn({ answer: { text: lines.slice(0, 44).join('\n'), at } }));
      expect(printed).toContain('with the number 44.');
      expect(printed).not.toContain('more characters');
    });

    it('names a question that stands in the part which is not shown', () => {
      const question = 'Should the old name stay as it is?';
      const asking = withTurn({ answer: { text: [...lines, '', question].join('\n'), at } });
      expect(text(asking)).toContain(`“${question}”`);
      expect(text(asking, { detail: 2 }).split(question)).toHaveLength(2);
      const early = withTurn({ answer: { text: [question, '', ...lines].join('\n'), at } });
      expect(text(early).split(question)).toHaveLength(2);
    });

    it('of a request keeps its beginning, and says how long the whole one is', () => {
      const { page } = examplePages.long;
      const { asked } = lastTurn(page);
      if (!asked) throw new Error('no request');
      expect(text(page)).toContain(`  ${say.whole(asked)}: npx salidium open`);
      expect(text(page, { detail: 2 })).not.toContain(`${say.whole(asked)}`);
    });

    it('of a request with a hole says so, and gives no other number for what is missing', () => {
      const log = Array.from({ length: 300 }, (_, n) => `npm warn line ${n}`).join('\n');
      const asked = { text: log, gap: { at: 4000, n: 18_998 }, at };
      const printed = text(withTurn({ asked }));
      expect(printed).toContain(
        [
          `  ${say.whole(asked)}: npx salidium open`,
          '  18,998 characters are missing here in the record.\n',
        ].join('\n'),
      );
      expect(printed).toContain('  Recorded part of the request, ');
      expect(printed).not.toMatch(/Full request|more characters/);
    });
  });

  it('keeps the lines of an answer, the indent of a list and a command in one piece', () => {
    const command = `npx vitest run ${'packages/cli/src/a-long-name.test.ts '.repeat(4)}`.trim();
    const [run] = passed.facts.runs;
    if (!run) throw new Error('no run');
    const page = withTurn({
      answer: {
        text: `Done:\n\n- ${'a long point '.repeat(9)}\n    if (cents)   round(cents);`,
        at,
      },
    });
    page.facts = { ...page.facts, runs: [{ ...run, command }] };
    const printed = text(page, { width: 60 });
    expect(printed).toMatch(/\n {2}- a long point [^\n]+\n {4}long point/);
    expect(printed).toContain('\n      if (cents)   round(cents);\n');
    expect(printed).toContain(`\n${command}, `);
  });

  it('breaks wide letters where the terminal ends', () => {
    const printed = text(withTurn({ answer: { text: '値段を丸めました。'.repeat(30), at } }), {
      width: 50,
    });
    const rows = printed.split('\n').filter((line) => line.includes('値'));
    expect(rows.length).toBeGreaterThan(5);
    for (const row of rows) expect(columns(row)).toBeLessThanOrEqual(50);
  });

  it('says of an explanation who wrote it, and that it is older than the last entry', () => {
    const written = {
      state: 'ready',
      model: 'a-model',
      at: passed.last,
      what: { summary: 'Adds the discount.', currently: 'Two tests fail.' },
      how: { steps: ['Reads the price', 'Rounds it'] },
    } as SessionPage['written'];
    const page = { ...passed, written };
    expect(flat(text(page).replaceAll('│', ''))).toContain(flat(say.explained(page) ?? 'missing'));
    expect(text(page)).toContain('Now: Two tests fail.');
    const old = { ...page, written: { ...written, at: '2026-01-01T00:00:00.000Z' } };
    expect(text(old)).toContain(`${LABELS.atThatTime}: Two tests fail.`);
    expect(text(old)).not.toContain('Now:');
    expect(text(passed)).not.toContain('EXPLAINED');
  });
});
