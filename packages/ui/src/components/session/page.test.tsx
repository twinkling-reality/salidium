import { blocks, copiedCommands, LABELS, near, plain } from '@salidium/core/facts';
import { type ExamplePage, examplePages } from '@salidium/core/testing/examplePages';
import {
  type ChangedFile,
  type Hunk,
  OPERATIONS_CONTRACT_VERSION,
  type Run,
  type SessionPage,
  type ShortRun,
  type Words,
} from '@salidium/protocol';
import { act, useRef, useState } from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.ts';
import type { PageClient } from '../../api/pageClient.ts';
import { CLI } from '../../lib/cli.ts';
import { usePageMemory } from '../../lib/pageMemory.ts';
import { useAppStore } from '../../store/appStore.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { Aloud, eventBetween } from './Aloud.tsx';
import { Parts, read, startOf } from './Answer.tsx';
import { FileLines } from './FileLines.tsx';
import { Noticed, NoticeLine } from './NoticeLine.tsx';
import { AroundPages, CopyPress, placeOf, Soft, say, useSought } from './parts.tsx';
import { Quoting, quotesOf } from './Quoted.tsx';
import { atNow, pace, useSessionPage } from './useSessionPage.ts';

const all = Object.entries(examplePages);
const address = (page: SessionPage) => `#/s/${encodeURIComponent(page.id)}`;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, name) => ENTITIES[name] ?? '');
/** Only letters and numbers: marks, breaks and signs of a list are set differently on the page. */
const bare = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');

/** The page of an example across its workspace tabs (overview, files, checks), combined. */
async function print(example: ExamplePage) {
  const page = await openPages(address(example.page), [example]);
  const parts = [page.html()];
  for (const tabId of ['files', 'checks'] as const) {
    const tab = page.findByAttr('data-tab', tabId);
    if (tab) {
      await act(async () => tab.dispatchClick());
      parts.push(page.html());
    }
  }
  await page.unmount();
  const html = parts.join('\n');
  return { html, text: textOf(html) };
}

/**
 * The daemon answers so from now on. The promise is kept when it is asked, so a test waits for that
 * and not for a while: a loaded machine takes its time.
 */
const whenAsked = (answer: typeof fetch) =>
  new Promise<void>((done) => {
    vi.stubGlobal('fetch', (...request: Parameters<typeof fetch>) => {
      done();
      return answer(...request);
    });
  });

afterEach(closePages);

describe.each(all)('the page of the example %s', (_, example) => {
  const { page } = example;
  const turn = page.turns.at(-1);

  it('shows every word of the last request and of its answer', async () => {
    const { text } = await print(example);
    const shown = bare(text);
    const quoted = [turn?.asked, ...(turn?.added ?? []), turn?.answer, ...(turn?.later ?? [])];
    const spoke = turn?.answer ? undefined : turn?.spoke;
    for (const words of [...quoted, spoke, turn?.heard] as Array<Words | undefined>)
      for (const block of words ? blocks(words) : []) {
        // A link shows where it leads as well, so its words do not stand side by side.
        if (!('text' in block) || /\]\(/.test(block.text)) continue;
        expect(shown).toContain(bare(near(plain(block.text), page)));
      }
  });

  it('says who wrote what, and what was recorded', async () => {
    const { text } = await print(example);
    const { facts } = page;
    const runs = facts.runs.flatMap((run) => [
      ...say.notes(page, run),
      // With numbers only they stand there, unless they are not the result.
      ...(run.among || (run.counts && run.end !== 'unknown')
        ? []
        : [say.result({ ...run, counts: undefined })]),
      say.output(run),
    ]);
    for (const sentence of [
      turn && say.asked(page, turn),
      turn && say.nth(page, turn),
      turn && say.answered(turn),
      say.waits(page),
      say.there(page),
      say.recorded(page),
      say.none(facts),
      say.cutOff(facts),
      say.numbers(facts),
      say.background(facts),
      say.files(page.files.sum),
      say.folder(page.files),
      say.plan(facts),
      say.agent(page),
      ...(facts.runs.length > 0 ? [say.lastRun(facts)] : []),
      ...runs,
    ])
      if (sentence) expect(bare(text)).toContain(bare(sentence));
  });

  it('is red only where a run printed that something failed', async () => {
    const { html } = await print(example);
    const red = [...html.matchAll(/<b class="sp-bad">(.*?)<\/b>/g)].map((hit) =>
      textOf(hit[1] ?? ''),
    );
    // When one of several checks failed and nobody knows which, no check is shown as failed.
    const failed = (runs: readonly ShortRun[]) =>
      runs
        .filter((run) => !run.among)
        .flatMap((run) => say.results(run))
        .flatMap((one) => (one.bad ? one.text : []));
    const last = failed(page.facts.runs);
    const earlier = failed(page.turns.slice(0, -1).flatMap(({ did }) => did.runs));
    expect(red).toEqual(expect.arrayContaining(last));
    expect([...last, ...earlier]).toEqual(expect.arrayContaining(red));
  });
});

describe('those who hear the page', () => {
  /** The titles and the named boxes, one after the other. */
  const heard = (html: string) =>
    [...html.matchAll(/<(h[1-3]|aside|\w+(?= role="group"))([^>]*)>/g)].map(
      ([sign, tag = '', attributes = ''], _, all) => {
        const title = (id: string) =>
          new RegExp(` id="${id}"[^>]*>(.*?)</h2>`, 's').exec(html)?.[1];
        const [by] = /(?<=aria-labelledby=")[^"]+/.exec(attributes) ?? [];
        const [label] = /(?<=aria-label=")[^"]+/.exec(attributes) ?? [];
        const at = (all[_]?.index ?? 0) + sign.length;
        const text = tag.startsWith('h')
          ? html.slice(at, html.indexOf(`</${tag}>`, at))
          : (label ?? title(by ?? '') ?? '');
        return [tag.startsWith('h') ? tag : 'box', textOf(text)];
      },
    );

  it('hear of each press where it leads, and no arrow', async () => {
    const { toStep, toWay, toFile, toFiles, toPart, toEarlier } = LABELS;
    const heard = new Set<string>();
    for (const [name, example] of all) {
      const { html } = await print(example);
      const said = html.replace(/<(i|span) aria-hidden="true">.*?<\/\1>/g, '');
      expect(said, name).not.toContain('↓');
      const { steps } = example.page.way;
      if (steps) expect(textOf(said), name).toContain(`${say.many(steps, 'step')}, ${toWay}`);
      for (const [press, inside = ''] of said.matchAll(
        /<button[^>]*"sp-go".*?>(.*?)<\/button>/gs,
      )) {
        // The words in sight come first.
        const [, seen, unseen] =
          /^(.+)<span class="sr-only sp-unseen">, (.+)<\/span>$/s.exec(inside) ?? [];
        expect(textOf(seen ?? ''), press).toMatch(/\S/);
        heard.add(unseen ?? press);
      }
    }
    expect([...heard].sort()).toEqual([toStep, toWay, toFile, toFiles, toPart, toEarlier].sort());
  });

  it('hear what each of two presses does that look the same', async () => {
    const example = all
      .map(([, one]) => one)
      .find(({ page }) => (say.words(page)?.list.length ?? 0) > 0);
    if (!example) throw new Error('no example explains a word');
    usePageMemory.setState({ helpClosed: false });
    const { text } = await print(example);
    for (const what of [LABELS.ofHelp, LABELS.ofWords])
      expect(text).toContain(`${LABELS.close}, ${what}`);
  });

  it('never hear the words of the agent as a part of the record', async () => {
    let checked = 0;
    for (const [name, example] of all) {
      if (!example.page.turns.at(-1)?.answer) continue;
      const page = await openPages(address(example.page), [example]);
      const checksTab = page.findByAttr('data-tab', 'checks');
      if (checksTab) await act(async () => checksTab.dispatchClick());
      const checksHtml = page.html();
      const order = heard(checksHtml);
      const facts = order.findIndex(([, words]) => words === say.recorded(example.page));
      const [box, title, next] = order.slice(facts);
      expect([box, title], name).toEqual([
        ['box', say.recorded(example.page)],
        ['h2', say.recorded(example.page)],
      ]);
      // The record lives on the Checks tab, separate from the agent's answer headings.
      expect(next?.[0], name).not.toBe('h3');
      checked += 1;
      await page.unmount();
    }
    expect(checked).toBeGreaterThan(2);
  });

  it('hear a name for every shaded box', async () => {
    for (const [name, example] of all) {
      const { html } = await print(example);
      const boxes = html.match(/<\w+(?=[^>]*class="[^"]*sp-(?:recorded|piece)\b)[^>]*>/g) ?? [];
      expect(boxes.length, name).toBeGreaterThan(0);
      for (const box of boxes) expect(box).toMatch(/aria-label(?:ledby)?="[^"]+"/);
      expect(heard(html).filter(([, words]) => !words)).toEqual([]);
    }
  });
});

describe('what is told aloud while a page is open', () => {
  const { atWork, atWorkLater, permission, question, newRequest, passed, stopped, silent } =
    examplePages;
  const last = (page: SessionPage) => page.turns.at(-1);

  it('is that the agent waits, for what, and since when', () => {
    expect(eventBetween(atWork.page, permission.page)).toBe(say.waits(permission.page));
    expect(eventBetween(atWork.page, question.page)).toBe(say.waits(question.page));
    expect(eventBetween(question.page, { ...question.page, branch: 'other' })).toBeUndefined();
  });

  it('is that recording was paused, in the place of what stood there', async () => {
    const { page } = atWork;
    const paused: SessionPage = { ...page, state: 'ended', paused: page.last ?? '' };
    const says = say.paused(paused, say.shown(paused)) ?? '';
    expect(says).toMatch(/^Recording has been paused since \d\d:\d\d\. /);
    expect(eventBetween(page, paused)).toBe(says);
    expect(eventBetween(paused, { ...paused, branch: 'other' })).toBeUndefined();
    const { text } = await print({ ...atWork, page: paused });
    expect(text).toContain(says);
    expect(text).not.toContain(say.works(page));
  });

  it('is that the agent does not wait any more, and only then once', async () => {
    const ended: SessionPage = { ...permission.page, state: 'ended', version: 'ended' };
    expect(say.waits(ended)).not.toBe(say.waits(permission.page));
    expect(eventBetween(permission.page, ended)).toBe(say.waits(ended));
    expect(eventBetween(ended, { ...ended, branch: 'other' })).toBeUndefined();
    // A program that waits again after it had ended says so, too.
    expect(eventBetween(ended, permission.page)).toBe(say.waits(permission.page));
    // It answered after all, and what was said of the wait goes.
    const answered = { ...passed.page, id: ended.id };
    expect(eventBetween(permission.page, answered)).not.toBe(say.waits(permission.page));
  });

  it('is a new request of the person, and not a turn that the program began by itself', () => {
    const { page } = newRequest;
    expect(eventBetween(passed.page, page)).toBe(say.asksNow(last(page)?.at ?? ''));
    const byItself = page.turns.map((turn) => ({ ...turn, asked: undefined }));
    expect(eventBetween(passed.page, { ...page, turns: byItself })).toBeUndefined();
  });

  it('is how a request ended: with an answer, stopped by the person, or silent', () => {
    for (const { page } of [passed, stopped, silent]) {
      const turn = last(page);
      if (!turn) throw new Error('the example has no request');
      const before: SessionPage = { ...page, state: 'works', turns: [{ ...turn, end: undefined }] };
      const told = eventBetween(before, page);
      expect(told).toBe(
        { [passed.page.id]: say.answered(turn), [stopped.page.id]: say.ended(page, turn) }[
          page.id
        ] ?? say.silent(turn),
      );
      expect(told).toMatch(/\w/);
    }
  });

  it('is that another agent was asked, that it answered, or why it did not, and no word of it', async () => {
    const { looking, heard, askFailed } = examplePages;
    const beforeOf = ({ page }: ExamplePage): SessionPage => ({
      ...page,
      ask: { can: 'start' },
      turns: page.turns.map((turn) => ({ ...turn, heard: undefined })),
    });
    expect(eventBetween(beforeOf(looking), looking.page)).toBe(say.looking(looking.page));
    expect(eventBetween(beforeOf(askFailed), askFailed.page)).toBe(say.failure(askFailed.page));
    const turn = last(heard.page);
    expect(turn && say.came(turn)).toMatch(/\w/);
    expect(eventBetween(beforeOf(heard), heard.page)).toBe(turn && say.came(turn));
    // Its answer does not stand in a place that is read out by itself when it comes.
    const { html } = await print(heard);
    expect(html).toContain('sp-heard');
    expect(html.match(/<section[^>]*class="[^"]*\bsp-ask\b[^"]*"[^>]*>/)?.[0]).not.toContain(
      'aria-live',
    );
  });

  it('is never a step, a run or a word of the agent', () => {
    expect(eventBetween(atWork.page, atWorkLater.page)).toBeUndefined();
    expect(eventBetween(passed.page, { ...passed.page, version: 'another' })).toBeUndefined();
  });

  it('is that the agent waits or had waited only for as long as that is true', async () => {
    let show: (page: SessionPage) => void = () => undefined;
    const Page = () => {
      const [page, setPage] = useState(atWork.page);
      show = setPage;
      return <Aloud page={page} deleted={false} />;
    };
    const shown = await mountWithMiniDom(<Page />);
    const heardAt = async (page: SessionPage) => {
      await act(async () => show(page));
      return textOf(shown.html());
    };
    const waiting: SessionPage = { ...atWork.page, state: 'waits', waits: permission.page.waits };
    const ended: SessionPage = { ...waiting, state: 'ended' };
    expect(await heardAt(waiting)).toBe(say.waits(waiting));
    expect(await heardAt(atWork.page)).toBe('');
    expect(await heardAt(waiting)).toBe(say.waits(waiting));
    expect(await heardAt(ended)).toBe(say.waits(ended));
    expect(await heardAt(atWork.page)).toBe('');
    await shown.unmount();
  });

  it('stands in a line that is there from the start and says nothing at first', async () => {
    const shown = await openPages(address(passed.page), [passed]);
    expect(shown.html()).toMatch(/<p(?=[^>]*class="sr-only")(?=[^>]*role="status")[^>]*><\/p>/);
    await shown.unmount();
  });
});

describe('the last answer', () => {
  it('stands open, whatever its length', async () => {
    for (const example of [examplePages.long, examplePages.requests, examplePages.heard]) {
      const { html } = await print(example);
      // The answer of an earlier request opens on a press.
      const [last = ''] = html.split('id="earlier"');
      const inside = (last.match(/<details|<\/details>|class="sp-part"/g) ?? []).reduce(
        ({ depth, folded }, sign) => ({
          depth: depth + (sign === '<details' ? 1 : sign === '</details>' ? -1 : 0),
          folded: folded || (sign.startsWith('class') && depth > 0),
        }),
        { depth: 0, folded: false },
      );
      expect(inside, example.page.id).toEqual({ depth: 0, folded: false });
    }
  });
});

describe('the titles over an answer', () => {
  const { page } = examplePages.talk;
  const titled = (count: number): ExamplePage => ({
    ...examplePages.talk,
    page: {
      ...page,
      turns: page.turns.map((turn) => ({
        ...turn,
        answer: {
          at: turn.answer?.at ?? '',
          text: Array.from({ length: count }, (_, at) => `## Part ${at + 1}\n\nWords.`).join(
            '\n\n',
          ),
        },
      })),
    },
  });
  const titlesOf = (html: string) =>
    textOf(
      (/<p class="sp-titles".*?<\/p>/s.exec(html)?.[0] ?? '').replace(
        /<span class="[^"]*sp-unseen">.*?<\/span>/g,
        '',
      ),
    ).trim();

  it('are six at most, and the rest comes on a press', async () => {
    const shown = await openPages(address(page), [titled(25)]);
    const more = say.andMore(19, 'title') ?? '';
    expect(titlesOf(shown.html())).toBe(`Part 1· Part 2· Part 3· Part 4· Part 5· Part 6· ${more}`);
    await act(async () => shown.findButtonByText(more)?.dispatchClick());
    expect(titlesOf(shown.html())).toMatch(/^Part 1· .* Part 25$/);
    expect(titlesOf(shown.html())).not.toContain(more);
    await shown.unmount();
    expect(titlesOf((await print(titled(6))).html)).toMatch(/Part 6$/);
  });
});

describe('the points of an answer', () => {
  const { page } = examplePages.talk;
  /** The lists of an answer, with nothing but the words in them. */
  const listsOf = (text: string) =>
    renderToStaticMarkup(
      <Quoting value={quotesOf(page)}>
        <Parts of={read({ text })} />
      </Quoting>,
    )
      .replace(/<(ul|ol) role="list">/g, '<$1>')
      .replace(/<\/?(?:div|p|span)[^>]*>/g, '');

  it('are lists, and a list in a list keeps its step, up to four', () => {
    expect(listsOf('- a\n  - b\n    - c\n      - d\n- e')).toBe(
      '<ul><li>a<ul><li>b<ul><li>c<ul><li>d</li></ul></li></ul></li></ul></li><li>e</li></ul>',
    );
    const steps = (text: string) =>
      renderToStaticMarkup(
        <Quoting value={quotesOf(page)}>
          <Parts of={read({ text })} />
        </Quoting>,
      ).match(/sp-point[^"]*/g);
    expect(steps('- a\n    - b\n        - c\n            - d')).toEqual([
      'sp-point',
      'sp-point is-1',
      'sp-point is-2',
      'sp-point is-3',
    ]);
  });

  it('that are counted stand in a list of their own', () => {
    expect(listsOf('- a\n- b\n1. c\n2. d')).toBe(
      '<ul><li>a</li><li>b</li></ul><ol><li>1.c</li><li>2.d</li></ol>',
    );
    // A passage between two points belongs to the first one, and the second one stands further out.
    expect(listsOf('1. a\n\n   More.\n\n   - b\n2. c')).toBe(
      '<ol><li>1.a</li></ol>More.<ul><li>b</li></ul><ol><li>2.c</li></ol>',
    );
  });
});

describe('the same record', () => {
  it('gives the same page on any day', async () => {
    const { page } = examplePages.failed;
    const on = async (day: string) => {
      const shown = await openPages(address(page), [examplePages.failed], {
        now: Date.parse(day),
      });
      const html = shown.html();
      await shown.unmount();
      return html;
    };
    expect(await on('2027-03-14T09:00:00.000Z')).toBe(await on('2026-12-31T23:59:00.000Z'));
  });
});

describe('a paired device', () => {
  it('has nothing that changes something', async () => {
    const { page } = examplePages.paired;
    useAppStore.setState({ authRealm: 'companion-readonly' });
    const shown = await openPages(address(page), [examplePages.paired]);
    expect(shown.html()).toContain(LABELS.readOnly);
    for (const press of [LABELS.putAway, LABELS.ask, LABELS.copyQuestion])
      expect(shown.findButtonByText(press), press).toBeUndefined();
    expect(textOf(shown.html())).toContain(LABELS.keyMove);
    expect(textOf(shown.html())).not.toContain(LABELS.keyAway);
    const [recorded = '', ...others] = say.help(false);
    expect(textOf(shown.html())).toContain(recorded);
    for (const other of others) expect(textOf(shown.html())).not.toContain(other);
    await shown.unmount();
  });
});

describe('the time of a run', () => {
  it('stands there with its day when no request above names one', async () => {
    const { page } = examplePages.named;
    const [run] = page.facts.runs;
    expect(page.turns.at(-1)?.asked).toBeUndefined();
    if (!run) throw new Error('the example has no run');
    expect((await print(examplePages.named)).text).toContain(say.moment(run.at));
  });
});

describe('many checks', () => {
  /** What stands there before anything is pressed. */
  const atFirst = (html: string) => textOf(html.replace(/<details.*?<\/details>/gs, ''));
  const { page } = examplePages.failed;
  const [bad, good] = page.facts.runs;
  if (!bad || !good) throw new Error('the example has too few runs');
  const others = Array.from({ length: 6 }, (_, n) => ({ ...good, command: `npm run check-${n}` }));

  it('stand as three that passed and a press for the others, and none is lost', async () => {
    const { html, text } = await print({
      ...examplePages.failed,
      page: { ...page, facts: { ...page.facts, runs: [bad, ...others] } },
    });
    expect(text).toContain(say.andMore(3, 'check'));
    for (const [n, { command }] of others.entries()) {
      expect(text).toContain(command);
      expect(atFirst(html).includes(command)).toBe(n < 3);
    }
  });

  it('never hide one that failed, or one that has no result', async () => {
    const [after] = page.facts.after;
    if (!after) throw new Error('the example has nothing after its runs');
    // Each has something else after it, so none stands in the group of another.
    const alone = [bad, bad, bad, bad, bad].map((run, n) => ({
      ...run,
      command: `npm run bad-${n}`,
      after: n,
    }));
    const lost = { ...good, command: 'npm run lost', end: 'unknown', why: 'empty' } as const;
    const { html } = await print({
      ...examplePages.failed,
      page: {
        ...page,
        facts: {
          ...page.facts,
          runs: [...alone, ...[...others, lost].map((run) => ({ ...run, after: 4 }))],
          after: alone.map(() => after),
        },
      },
    });
    for (const { command } of [...alone, lost]) expect(atFirst(html)).toContain(command);
  });
});

describe('a wait that has ended', () => {
  const { permission, silent } = examplePages;

  it('says what the agent had asked for, and neither where to respond nor the same twice', async () => {
    const [turn] = permission.page.turns;
    if (!turn) throw new Error('the example has no request');
    const page: SessionPage = {
      ...permission.page,
      state: 'ended',
      turns: [{ ...turn, end: silent.page.turns.at(-1)?.end ?? { how: 'silent' } }],
    };
    const { html, text } = await print({ ...permission, page });
    expect(text).toContain(say.waits(page));
    expect(text).toContain(page.waits?.command);
    expect(text).not.toContain('Respond in');
    expect(html).not.toMatch(/<p class="sp-note"><\/p>/);
    expect(text).not.toContain(say.silent({ ...turn, end: { how: 'silent' } }));
  });

  it('leaves the error in sight with which the request ended', async () => {
    const [turn] = permission.page.turns;
    if (!turn) throw new Error('the example has no request');
    const failed = { ...turn, end: { how: 'error' as const, error: 'API Error: 529 Overloaded' } };
    const page: SessionPage = { ...permission.page, state: 'ended', turns: [failed] };
    const { text } = await print({ ...permission, page });
    expect(text).toContain(say.waits(page));
    expect(text).toContain(say.ended(page, failed));
    expect(text).toContain('API Error: 529 Overloaded');
    // That there is no answer stands over the page already.
    expect(text).not.toContain(say.silent(failed));
  });
});

describe('what is left out', () => {
  it('has its number under a long command that waits', async () => {
    const { page } = examplePages.permission;
    const waits = { ...page.waits, left: 1_052 } as SessionPage['waits'] & object;
    const { text } = await print({ ...examplePages.permission, page: { ...page, waits } });
    expect(text).toContain(say.notAll(waits));
  });

  it('counts in the sentence over the files of other sessions', async () => {
    const { page } = examplePages.changedAfter;
    const [first, ...rest] = page.facts.after;
    if (!first) throw new Error('the example has nothing after its run');
    const otherSum = { sessions: 20, at: page.last ?? '', trees: ['same' as const] };
    const after = [{ ...first, otherSum, less: { others: 9 } }, ...rest];
    const { text } = await print({
      ...examplePages.changedAfter,
      page: { ...page, facts: { ...page.facts, after } },
    });
    expect(text).toContain(say.other(first.others, say.shown(page), otherSum));
    expect(text).toContain(say.andMore(9, 'file'));
  });

  it('names the files that changed while something else worked here too', async () => {
    const { page } = examplePages.changedAfter;
    const [first, ...rest] = page.facts.after;
    if (!first) throw new Error('the example has nothing after its run');
    const shared = ['src/shared.ts'];
    const { text } = await print({
      ...examplePages.changedAfter,
      page: {
        ...page,
        facts: { ...page.facts, after: [{ ...first, shared }, ...rest] },
        files: { ...page.files, shared },
      },
    });
    for (const isLater of [true, false]) expect(text).toContain(say.shared(shared, isLater));
    expect(text.split('shared.ts')).toHaveLength(3);
  });
});

describe('a command that cannot be run again', () => {
  const copies = async (more: Partial<Run>) => {
    const { page } = examplePages.changedAfter;
    const runs = page.facts.runs.map((run) => ({ ...run, ...more }));
    const example = {
      ...examplePages.changedAfter,
      page: { ...page, facts: { ...page.facts, runs } },
    };
    const shown = await openPages(address(page), [example]);
    const press = shown.findButtonByText(copiedCommands(say, page.facts)?.label ?? '');
    await shown.unmount();
    return press !== undefined;
  };

  it('has no press that copies it', async () => {
    expect(await copies({})).toBe(true);
    expect(await copies({ rerun: undefined })).toBe(false);
  });
});

describe('recorded text that wants to deceive', () => {
  it('shows a sign that turns the direction of writing, and runs nothing', async () => {
    const { page } = examplePages.passed;
    const turned = String.fromCharCode(0x202e);
    const command = `make ${turned}test\nrm -rf /`;
    const runs = page.facts.runs.map((run) => ({ ...run, command }));
    const text = `See ${turned}txt.exe and <img src=x onerror=alert(1)> [here](javascript:alert(1)).`;
    const turns = page.turns.map((turn) => ({ ...turn, answer: { at: page.last ?? '', text } }));
    const shown = await openPages(address(page), [
      {
        ...examplePages.passed,
        page: { ...page, name: `A ${turned}name`, turns, facts: { ...page.facts, runs } },
      },
    ]);
    const overviewHtml = shown.html().replace(/<aside class="sp-beside.*?<\/aside>/s, '');
    const checksTab = shown.findByAttr('data-tab', 'checks');
    if (checksTab) await act(async () => checksTab.dispatchClick());
    const checksHtml = shown.html().replace(/<aside class="sp-beside.*?<\/aside>/s, '');
    await shown.unmount();
    expect(overviewHtml).not.toContain(turned);
    expect(overviewHtml).toContain('[U+202E]txt.exe');
    expect(overviewHtml).not.toMatch(/<img|href="javascript/);
    // A second command in the next line is not taken for a part of the first one.
    expect(checksHtml).not.toContain(turned);
    expect(textOf(checksHtml)).toContain('make [U+202E]test ⏎ rm -rf /');
    expect(checksHtml).not.toMatch(/<img|href="javascript/);
  });

  it('shows where a link leads when its words name another address, and else only the words', async () => {
    const { page } = examplePages.passed;
    const text =
      '[https://good.test](https://bad.test/x), [good.test/in](https://bad.test/y), [https://good.test/a](https://www.good.test/a), [the notes](https://good.test/b), [page.ts](https://good.test/c).';
    const turns = page.turns.map((turn) => ({ ...turn, answer: { at: page.last ?? '', text } }));
    const shown = await openPages(address(page), [
      { ...examplePages.passed, page: { ...page, turns } },
    ]);
    const words = textOf(shown.html());
    await shown.unmount();
    expect(words).toContain(
      'https://good.test (https://bad.test/x), good.test/in (https://bad.test/y)',
    );
    expect(words).toContain('https://good.test/a, the notes');
  });
});

describe('what the copied record names too', () => {
  it('is what went on beside the agent, and the one folder in which all changes lie', async () => {
    const { page } = examplePages.passed;
    const background = { helpers: 1, commands: ['npm run dev'], lately: true } as const;
    const facts = { ...page.facts, background: { ...background, commands: ['npm run dev'] } };
    const files = { ...page.files, folder: { name: 'packages/app', inside: false } };
    const { text } = await print({ ...examplePages.passed, page: { ...page, facts, files } });
    const [beside, folder] = [say.background(facts), say.folder(files)];
    if (!beside || !folder) throw new Error('no sentence says it');
    for (const one of [beside, folder]) expect(text).toContain(one);
  });
});

describe('what the page leaves out', () => {
  it('is always named, with its number', async () => {
    const { page } = examplePages.changedAfter;
    const [turn] = page.turns.slice(-1);
    const [first] = page.facts.after;
    if (!turn || !first) throw new Error('the example has no request and no run');
    const less = { perhaps: 11, wrote: 12, others: 13 };
    const { text } = await print({
      ...examplePages.changedAfter,
      page: {
        ...page,
        turns: [
          {
            ...turn,
            asked: { text: 'The beginning.', left: 1_021 },
            answer: { at: turn.answer?.at ?? '', text: 'Done.', left: 1_022 },
            less: { added: 14, later: 15 },
          },
        ],
        facts: {
          ...page.facts,
          more: 16,
          after: [
            {
              ...first,
              more: 17,
              perhaps: ['a.ts'],
              wrote: [{ what: 'make', times: 1 }],
              others: [{ path: 'b.ts', at: page.last ?? '', session: 'x', tree: 'same' }],
              less,
            },
            ...page.facts.after.slice(1),
          ],
          others: [{ path: 'c.ts', at: page.last ?? '', session: 'x', tree: 'same' }],
          numbers: [{ path: 'd.test.ts', before: 'is(1)', now: 'is(2)' }],
          uncompared: 23,
          less: { started: 18, apart: 19, others: 20, numbers: 21, pauses: 22 },
        },
        waits: { for: 'answer', since: page.last ?? '', words: 'Which one?', more: 24 },
        state: 'waits',
      },
    });
    for (const [n, what] of [
      [11, 'file'],
      [12, 'command'],
      [13, 'file'],
      [14, 'message'],
      [15, 'message'],
      [16, 'check'],
      [17, 'file'],
      [18, 'check'],
      [19, 'check'],
      [20, 'file'],
      [21, 'number'],
      [22, 'pause'],
      [24, 'question'],
    ] as const)
      expect(text).toContain(say.andMore(n, what));
    for (const left of [1_021, 1_022]) expect(text).toContain(say.left({ text: '', left }));
    expect(text).toContain(say.uncompared({ ...page.facts, uncompared: 23 }));
  });
});

describe('the name of a changed file that did not come with the page', () => {
  const { page, more } = examplePages.long;
  const file = more?.files?.at(-1);

  /** Presses the name. Gives the places to which the page went, and what it said then. */
  async function press(answer: () => Response) {
    const [first] = page.facts.after;
    if (!file || !first) throw new Error('the example leaves out no file');
    const { path, at, kind } = file;
    const facts = { ...page.facts, after: [{ ...first, changed: [{ path, at, kind }] }] };
    const shown = await openPages(
      address(page),
      [{ ...examplePages.long, page: { ...page, facts } }],
      { other: (asked) => (asked.endsWith('/page/more') ? answer() : undefined) },
    );
    const went: (string | null)[] = [];
    const filesTab = shown.findByAttr('data-tab', 'files');
    if (filesTab) await act(async () => filesTab.dispatchClick());
    const section = shown.findByAttr('id', placeOf.changed);
    if (!section) throw new Error('missing changed files section');
    vi.stubGlobal('HTMLDetailsElement', section.constructor);
    Object.assign(Object.getPrototypeOf(section), {
      scrollIntoView(this: { getAttribute(name: string): string | null }) {
        went.push(this.getAttribute('id'));
      },
    });
    expect(shown.findByAttr('id', placeOf.file(path)) === undefined).toBe(true);
    const checksTab = shown.findByAttr('data-tab', 'checks');
    if (checksTab) await act(async () => checksTab.dispatchClick());
    const name = path.slice(path.lastIndexOf('/') + 1);
    const button = shown.findButtonByText(`${name}, ${LABELS.toFile}`);
    if (!button) throw new Error(`no press says ${name}`);
    await act(async () => button.dispatchClick());
    while (useSought.getState().place)
      await act(() => new Promise<void>((done) => setTimeout(done)));
    const text = textOf(shown.html());
    await shown.unmount();
    return { went, text };
  }

  it('leads there, once it is loaded', async () => {
    const { went } = await press(() => Response.json(more));
    expect(went).toEqual([placeOf.changed, placeOf.file(file?.path ?? '')]);
  });

  it('leads to the changed files when it does not come, and says so', async () => {
    const { went, text } = await press(() => new Response(null, { status: 500 }));
    expect(went).toEqual([placeOf.changed]);
    expect(text).toContain(say.notDone('part', 'error'));
  });

  it('leads to the changed files when it is not among them any more', async () => {
    const { went } = await press(() => Response.json({ files: [], more: 0 }));
    expect(went).toEqual([placeOf.changed]);
  });
});

describe('two entries that read the same', () => {
  it('each keep a place of their own', async () => {
    const { page } = examplePages.failed;
    const [turn] = page.turns.slice(-1);
    const [run] = page.facts.runs;
    if (!turn || !run) throw new Error('the example has no request and no run');
    const at = page.last ?? '';
    const twice = <T,>(one: T): T[] => [one, one];
    const same = { path: 'c.ts', at, session: 'x', tree: 'same' as const };
    const alike = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { text } = await print({
      ...examplePages.failed,
      page: {
        ...page,
        turns: [
          {
            ...turn,
            added: twice({ at, text: 'One more thing.' }),
            answer: { at, text: '> Said before.\n>\n> Said before.' },
            later: twice({ at, text: 'It goes on.' }),
          },
        ],
        facts: {
          ...page.facts,
          runs: [{ ...run, failed: twice({ name: 'TestTotal' }) }, ...page.facts.runs.slice(1)],
          others: twice(same),
          numbers: twice({ path: 'd.test.ts', before: 'is(1)', now: 'is(2)' }),
        },
      },
    });
    for (const words of ['One more thing.', 'Said before.', 'It goes on.', 'TestTotal', 'is(2)'])
      expect(text.split(words), words).toHaveLength(3);
    expect(alike).not.toHaveBeenCalled();
    alike.mockRestore();
  });
});

describe('the rest of a long text', () => {
  it('can be asked for again when it did not come', async () => {
    const { page } = examplePages.passed;
    const [turn] = page.turns.slice(-1);
    if (!turn?.asked) throw new Error('the example has no request');
    const cut = { ...turn, asked: { ...turn.asked, left: 1_200 } };
    const whole = { ...turn, asked: { text: 'The request with all of its words.' } };
    let asked = 0;
    const shown = await openPages(
      address(page),
      [{ ...examplePages.passed, page: { ...page, turns: [cut] } }],
      {
        other: (path) => {
          if (!path.endsWith('/page/turn')) return undefined;
          asked += 1;
          return asked === 1 ? new Response(null, { status: 500 }) : Response.json(whole);
        },
      },
    );
    const load = () =>
      act(async () => shown.findButtonByText(say.left(cut.asked) ?? '')?.dispatchClick());
    await load();
    expect(textOf(shown.html())).not.toContain(whole.asked.text);
    expect(textOf(shown.html())).toContain(say.notDone('part', 'error'));
    await load();
    expect(textOf(shown.html())).toContain(whole.asked.text);
    await shown.unmount();
  });
});

describe('a press that the daemon does not follow', () => {
  const { page } = examplePages.passed;
  const pressed = async (away: string | undefined, answer: () => Response) => {
    const shown = await openPages(
      address(page),
      [
        { ...examplePages.passed, page: { ...page, ...(away ? { away } : {}) } },
        examplePages.failed,
      ],
      { other: (path) => (path.endsWith('/put-away') ? answer() : undefined) },
    );
    const name = away ? LABELS.takeBack : LABELS.putAway;
    await act(async () => shown.findButtonByText(name)?.dispatchClick());
    const text = textOf(shown.html());
    const checksTab = shown.findByAttr('data-tab', 'checks');
    if (checksTab) await act(async () => checksTab.dispatchClick());
    const checksText = textOf(shown.html());
    await shown.unmount();
    // The session stays open.
    expect(checksText).toContain(say.recorded(page));
    return text;
  };
  const answers = (status: number) => () => new Response(null, { status });

  it('says what may not have happened, and why', async () => {
    expect(await pressed(undefined, answers(503))).toContain(say.notDone('archive', 'error'));
    expect(await pressed(undefined, answers(404))).toContain(say.notDone('archive', 'gone'));
    const lost = () => {
      throw new TypeError('Failed to fetch');
    };
    expect(await pressed(undefined, lost)).toContain(say.notDone('archive', 'offline'));
    expect(await pressed(page.last, answers(503))).toContain(say.notDone('restore', 'error'));
  });

  it('says it for what More copies, too', async () => {
    const [turn] = page.turns.slice(-1);
    if (!turn?.asked) throw new Error('the example has no request');
    const cut = { ...turn, asked: { ...turn.asked, left: 1_200 } };
    const shown = await openPages(
      address(page),
      [{ ...examplePages.passed, page: { ...page, turns: [cut] } }],
      { other: (path) => (path.endsWith('/page/turn') ? answers(500)() : undefined) },
    );
    await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
    await act(async () => shown.findButtonByText(LABELS.copyForAgent)?.dispatchClick());
    expect(textOf(shown.html())).toContain(say.notDone('part', 'error'));
    await shown.unmount();
  });
});

describe('the lines of a file', () => {
  const hunk = (line: string): Hunk => ({
    oldStart: 1,
    oldLines: 0,
    newStart: 1,
    newLines: 1,
    lines: [`+${line}`],
  });

  it('are those of its last change, also when all of the one before were shown', async () => {
    const [file] = examplePages.passed.page.files.list;
    if (!file) throw new Error('the example changed no file');
    const first: ChangedFile = { ...file, hunks: [hunk('one')], left: 1 };
    let change = (_: ChangedFile) => {};
    function Shown() {
      const [now, setNow] = useState(first);
      change = setNow;
      return <FileLines session="x" file={now} />;
    }
    const client = { lines: async () => [hunk('one'), hunk('two')] };
    const shown = await mountWithMiniDom(
      <AroundPages
        value={{
          client: client as unknown as PageClient,
          to: () => '',
          at: () => undefined,
          tell: () => undefined,
        }}
      >
        <Shown />
      </AroundPages>,
    );
    await act(async () => shown.findButtonByText(LABELS.allLines)?.dispatchClick());
    expect(textOf(shown.html())).toContain('two');
    await act(async () => change({ ...first }));
    expect(textOf(shown.html())).toContain('two');
    await act(async () => change({ ...first, at: '2026-12-24T23:59:00Z', hunks: [hunk('three')] }));
    expect(textOf(shown.html())).toContain('three');
    expect(textOf(shown.html())).not.toContain('two');
    await shown.unmount();
  });
});

describe('an open page that could not be renewed', () => {
  it('says so over what it knew last', async () => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [examplePages.passed]);
    const asked = whenAsked(async () => new Response(null, { status: 500 }));
    await act(async () => {
      useAppStore.setState({ listConnection: 'open' });
      await asked;
    });
    const checksTab = shown.findByAttr('data-tab', 'checks');
    if (checksTab) await act(async () => checksTab.dispatchClick());
    expect(textOf(shown.html())).toContain(say.notDone('page', 'error'));
    expect(textOf(shown.html())).toContain(say.recorded(page));
    // Without a connection there is one word about it, and not two.
    await act(async () => useAppStore.setState({ listConnection: 'reconnecting' }));
    expect(textOf(shown.html())).toContain(say.offline());
    expect(textOf(shown.html())).not.toContain(say.notDone('page', 'error'));
    await shown.unmount();
  });

  it('says how to start Salidium again when it does not answer', async () => {
    const { page } = examplePages.passed;
    for (const authRealm of ['owner', 'companion-readonly'] as const) {
      const shown = await openPages(address(page), [examplePages.passed]);
      const asked = whenAsked(() => Promise.reject(new TypeError('Failed to fetch')));
      const how = say.restart(CLI, authRealm !== 'owner');
      expect(textOf(shown.html())).not.toContain(how);
      await act(async () => {
        useAppStore.setState({ authRealm, listConnection: 'reconnecting' });
        await asked;
      });
      const checksTab = shown.findByAttr('data-tab', 'checks');
      if (checksTab) await act(async () => checksTab.dispatchClick());
      expect(textOf(shown.html())).toContain(`${say.offline()} ${how}`);
      expect(textOf(shown.html())).toContain(say.recorded(page));
      await shown.unmount();
    }
  });

  it('says it also where the list could not be renewed', async () => {
    const shown = await openPages('#/', [examplePages.passed]);
    await act(async () =>
      useAppStore.setState({ daemonError: { message: '500', unreachable: false } }),
    );
    expect(textOf(shown.html())).toContain(say.notDone('page', 'error'));
    await act(async () => useAppStore.setState({ daemonError: undefined }));
    expect(textOf(shown.html())).not.toContain(say.notDone('page', 'error'));
    await shown.unmount();
  });
});

describe('a session that is deleted while its page is open', () => {
  it('says so, also when the page is asked for once more', async () => {
    const examples: ExamplePage[] = [examplePages.passed];
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), examples);
    const checksTab = shown.findByAttr('data-tab', 'checks');
    if (checksTab) await act(async () => checksTab.dispatchClick());
    expect(textOf(shown.html())).toContain(say.recorded(page));
    examples.pop();
    for (const listConnection of ['open', 'reconnecting', 'open'] as const) {
      const asked = whenAsked(fetch);
      await act(async () => {
        useAppStore.setState({ listConnection });
        await asked;
      });
      expect(textOf(shown.html()), listConnection).toContain(say.deleted());
    }
    expect(shown.findButtonByText(LABELS.putAway)).toBeUndefined();
    await shown.unmount();
  });

  it('closes the question whether to delete it, when another window has deleted it', async () => {
    const examples: ExamplePage[] = [examplePages.passed];
    const shown = await openPages(address(examplePages.passed.page), examples);
    const press = (name: string) => act(async () => shown.findButtonByText(name)?.dispatchClick());
    await press(LABELS.more);
    await press(LABELS.delete);
    expect(shown.html()).toContain('Delete this session?');
    examples.pop();
    const asked = whenAsked(fetch);
    await act(async () => {
      useAppStore.setState({ listConnection: 'reconnecting' });
      await asked;
    });
    expect(textOf(shown.html())).toContain(say.deleted());
    expect(shown.html()).not.toContain('Delete this session?');
    await shown.unmount();
  });

  it('still leads to the session that stood behind it, or to the one behind that', async () => {
    const examples = [
      examplePages.talk,
      examplePages.passed,
      examplePages.numbers,
      examplePages.failed,
    ];
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), examples);
    const next = () =>
      Array.from(shown.html().matchAll(/href="#\/s\/([^"]+)"/g), ([, id]) => id).find(
        (one) => one !== encodeURIComponent(page.id),
      );
    /** Takes a session out of the daemon and out of the list. */
    const remove = async (id: string) => {
      examples.splice(
        examples.findIndex((one) => one.page.id === id),
        1,
      );
      const { [id]: _, ...sessions } = useAppStore.getState().sessions;
      const listConnection =
        useAppStore.getState().listConnection === 'open' ? 'reconnecting' : 'open';
      const asked = whenAsked(fetch);
      await act(async () => {
        useAppStore.setState({ sessions, listConnection });
        await asked;
      });
    };
    const before = next();
    if (!before) throw new Error('no session stands behind it');
    await remove(page.id);
    expect(textOf(shown.html())).toContain(say.deleted());
    expect(next()).toBe(before);
    await remove(decodeURIComponent(before));
    expect(next()).toBeDefined();
    expect(next()).not.toBe(before);
    await shown.unmount();
  });
});

describe('the menu', () => {
  it('says what a press does now, and whether the keys are on', async () => {
    const shown = await openPages(address(examplePages.talk.page), [examplePages.talk]);
    /** What stands behind More, and what of it is on. */
    const behindMore = async (set: Partial<ReturnType<typeof useAppStore.getState>>) => {
      await act(async () => useAppStore.setState(set));
      await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
      const [menu = ''] = /<div class="sp-menu.*?<\/div>/s.exec(shown.html()) ?? [];
      await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
      return { menu: textOf(menu), on: /aria-checked="(\w+)"/.exec(menu)?.[1] };
    };
    const light = await behindMore({ theme: 'light', sidebarOpen: true, singleKeyShortcuts: true });
    expect(light.menu).toContain(LABELS.dark);
    expect(light.menu).toContain(LABELS.hideList);
    expect(light.on).toBe('true');
    const dark = await behindMore({ theme: 'dark', sidebarOpen: false, singleKeyShortcuts: false });
    expect(dark.menu).toContain(LABELS.light);
    expect(dark.menu).toContain(LABELS.showList);
    expect(dark.on).toBe('false');
    useAppStore.setState({ theme: 'system', sidebarOpen: true, singleKeyShortcuts: true });
    await shown.unmount();
  });

  it('follows the computer again when it is set to what the computer shows', async () => {
    const shown = await openPages(address(examplePages.talk.page), [examplePages.talk]);
    // Where the choice is written for the styles.
    Object.assign(document.documentElement, { dataset: {} });
    const choose = async (side: string) => {
      await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
      await act(async () => shown.findButtonByText(side)?.dispatchClick());
      return useAppStore.getState().theme;
    };
    // The computer shows light.
    expect(useAppStore.getState().theme).toBe('system');
    expect(await choose(LABELS.dark)).toBe('dark');
    expect(await choose(LABELS.light)).toBe('system');
    await shown.unmount();
  });
});

// The list holds the newest sessions only. The search finds the older ones, too.
describe('a session that the list does not hold', () => {
  it('leads to its newest record, and is deleted only after the question', async () => {
    const { page } = examplePages.passed;
    const answers: Record<string, unknown> = {
      [`/api/sessions/${encodeURIComponent(page.id)}/snapshot`]: { seq: 41, state: {} },
      [`/api/sessions/${encodeURIComponent(page.id)}/events`]: [{ id: 'newest' }],
      '/api/operations/storage/delete': {
        contractVersion: OPERATIONS_CONTRACT_VERSION,
        scope: { kind: 'session', sessionId: page.id },
        removedSessions: 1,
        removedEvents: 5,
        removedBytes: 100,
        oldestAt: null,
        newestAt: null,
      },
    };
    const shown = await openPages(address(page), [examplePages.passed], {
      other: (path) => (answers[path] ? Response.json(answers[path]) : undefined),
    });
    // The record itself is not looked at here.
    const openRaw = vi.fn();
    const before = useAppStore.getState().openRaw;
    await act(async () => useAppStore.setState({ openRaw, sessions: {}, sessionOrder: [] }));
    window.location.hash = address(page);
    const press = (name: string) => act(async () => shown.findButtonByText(name)?.dispatchClick());

    await press(LABELS.more);
    await press(LABELS.raw);
    await vi.waitFor(() => expect(openRaw).toHaveBeenCalledWith(page.id, 'newest'));

    await press(LABELS.more);
    await press(LABELS.delete);
    expect(shown.html()).toContain('Delete this session?');
    expect(window.location.hash).toBe(address(page));
    await press('Delete session');
    await vi.waitFor(() => expect(window.location.hash).not.toBe(address(page)));
    useAppStore.setState({ openRaw: before });
    await shown.unmount();
  });
});

describe('the bar', () => {
  it('names the project, and holds its whole folder for who points at it', async () => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [examplePages.passed]);
    expect(shown.findByAttr('title', page.cwd)?.textContent).toContain(page.project);
    await shown.unmount();
  });
});

describe('a session that is not there', () => {
  const opened = async (status: number) => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [], {
      other: () => new Response(null, { status }),
    });
    const text = textOf(shown.html());
    const back = shown.findButtonByText(LABELS.sessions);
    window.location.hash = address(page);
    await act(async () => back?.dispatchClick());
    const at = window.location.hash;
    await shown.unmount();
    return { text, at };
  };

  it('was deleted, or is not known, and leads to all sessions', async () => {
    const deleted = await opened(410);
    expect(deleted.text).toContain(say.deleted());
    expect(deleted.at).toBe('#/');
    const unknown = await opened(404);
    expect(unknown.text).not.toContain(say.deleted());
    expect(unknown.text).toContain('Salidium has no session at this address');
    expect(unknown.at).toBe('#/');
  });
});

describe('a page in a form that this window does not know', () => {
  it('asks to be loaded again', async () => {
    const { page } = examplePages.passed;
    const other = { ...examplePages.passed, page: { ...page, format: 2 as 1 } };
    const shown = await openPages(address(page), [other]);
    expect(textOf(shown.html())).toContain(say.outdated());
    expect(shown.findButtonByText(LABELS.reload)).toBeDefined();
    await shown.unmount();
  });
});

describe('the question to another agent', () => {
  const press = async (example: ExamplePage, name: string) => {
    const page = await openPages(address(example.page), [example]);
    const found = page.findButtonByText(name) !== undefined;
    await page.unmount();
    return found;
  };

  it('stands on the page once, and goes along whole when it is copied', async () => {
    const { page } = examplePages.openCode;
    const { text } = await print(examplePages.openCode);
    expect(text.split(say.apart(page) ?? '')).toHaveLength(2);
    expect(text.split(say.offer(page) ?? '')).toHaveLength(2);
    expect(say.prompt(page)).toContain(page.turns.at(-1)?.asked?.text);
  });

  it('is a press where an agent can be started, a copy where none can, and else is not there', async () => {
    const { passed, noCheck, atWork, askFailed, looking, heard } = examplePages;
    expect(await press(passed, LABELS.ask)).toBe(true);
    expect(await press(askFailed, LABELS.ask)).toBe(true);
    expect(await press(noCheck, LABELS.copyQuestion)).toBe(true);
    expect(await press(looking, LABELS.stop)).toBe(true);
    expect(await press(heard, LABELS.copyAnswer)).toBe(true);
    for (const example of [atWork, looking, heard])
      expect(await press(example, LABELS.ask)).toBe(false);
  });

  it('gives each reason why no other agent can be started', async () => {
    const { page } = examplePages.noCheck;
    const reasons = [
      'no-file',
      'no-program',
      'no-lock',
      'wide-folder',
      'no-folder',
      'no-calls',
      'local-only',
      'paired',
      'not-this-program',
      'not-here',
      'other-service',
    ] as const;
    const told = new Set<string>();
    for (const because of reasons) {
      const one = { ...page, ask: { can: 'copy' as const, because, file: '/log.jsonl' } };
      const { text } = await print({ ...examplePages.noCheck, page: one });
      expect(text, because).toContain(say.offer(one));
      expect(text, because).toContain(LABELS.copyQuestion);
      told.add(say.offer(one) ?? '');
    }
    // A paired device has no sentence of its own.
    expect(told.size).toBe(reasons.length);
  });

  it('says why no answer came, also for a reason that is not known, and can be asked again', async () => {
    const { page } = examplePages.askFailed;
    const told = new Set<string>();
    const reasons = ['time', 'ended', 'too-long', 'login', 'limit', 'stopped', undefined] as const;
    for (const failed of reasons) {
      const one = { ...page, ask: { can: 'start' as const, state: 'failed' as const, failed } };
      const { text } = await print({ ...examplePages.askFailed, page: one });
      expect(text, failed).toContain(say.failure(one));
      expect(text, failed).toContain(LABELS.ask);
      told.add(say.failure(one) ?? '');
    }
    expect(told.size).toBe(reasons.length);
  });

  it('waits while another one is answered, and names the files that nobody will read', async () => {
    const { page } = examplePages.passed;
    const outside = { files: 3, scratch: 0, paths: [] };
    const said = new Set<string>();
    for (const unseen of [{ outside }, { closed: 2 }, { outside, closed: 1 }]) {
      const free = { ...page, files: { ...page.files, ...unseen } };
      const { text } = await print({ ...examplePages.passed, page: free });
      expect(text).toContain(say.unseen(free));
      said.add(say.unseen(free) ?? '');
    }
    expect(said.size).toBe(3);
    const busy = { ...page, ask: { can: 'start' as const, because: 'busy' as const } };
    expect((await print({ ...examplePages.passed, page: busy })).text).toContain(say.busy(busy));
    expect(await press({ ...examplePages.passed, page: busy }, LABELS.ask)).toBe(false);
  });

  it('says when it did not get through, and the same for its stop', async () => {
    const { passed, looking } = examplePages;
    for (const [example, name, what] of [
      [passed, LABELS.ask, 'ask'],
      [looking, LABELS.stop, 'stop'],
    ] as const)
      for (const [status, why] of [
        [500, 'error'],
        [404, 'gone'],
      ] as const) {
        const shown = await openPages(address(example.page), [example], {
          other: (path) =>
            path.endsWith('/another-agent') ? new Response(null, { status }) : undefined,
        });
        await act(async () => shown.findButtonByText(name)?.dispatchClick());
        expect(textOf(shown.html())).toContain(say.notDone(what, why));
        // It can be pressed again.
        expect(shown.findButtonByText(name), name).toBeDefined();
        await shown.unmount();
      }
  });

  it('can be stopped as long as it is about this session, also at its next request', async () => {
    const { page } = examplePages.passed;
    const busy = { can: 'start' as const, because: 'busy' as const };
    const stops = (ask: SessionPage['ask']) =>
      press({ ...examplePages.passed, page: { ...page, ask } }, LABELS.stop);
    expect(await stops({ ...busy, since: page.last })).toBe(true);
    // The question of another session, also where an earlier one about this session failed.
    expect(await stops(busy)).toBe(false);
    const failed = { state: 'failed' as const, failed: 'time' as const, since: page.last };
    expect(await stops({ ...busy, ...failed })).toBe(false);
  });

  it('is told and can be stopped while the agent works on the next request', async () => {
    const { atWork } = examplePages;
    const looks = {
      ...atWork.page,
      ask: { can: 'none' as const, since: atWork.page.last, request: 3 },
    };
    expect((await print({ ...atWork, page: looks })).text).toContain(say.stillLooking(looks));
    expect(await press({ ...atWork, page: looks }, LABELS.stop)).toBe(true);
    expect(await press(atWork, LABELS.stop)).toBe(false);
  });
});

describe('a long name', () => {
  it('breaks behind its joints, and a short one stays whole', () => {
    const lines = (text: string) =>
      renderToStaticMarkup(<Soft text={text} />)
        .split('<wbr/>')
        .map(textOf);
    expect(lines('src/billing/currency/convertMoney.ts')).toEqual([
      'src/',
      'billing/',
      'currency/',
      'convertMoney.ts',
    ]);
    expect(lines('src/mail.ts')).toEqual(['src/mail.ts']);
  });

  it('is the only thing that cuts running text, because some readers of the screen stop at each piece', () => {
    const words = 'please look at the mail that goes out after an order '.repeat(6).trim();
    // The printer sets a mark between two texts that stand side by side.
    const printed = (text: string) => renderToString(<Soft text={text} />);
    expect(printed(words)).toBe(words);
    expect(printed('it is in getDayOfMail and in mail_day now')).toBe(
      'it is in getDayOfMail and in mail_day now',
    );
    expect(printed('run node --test on src/mail.ts')).toBe(
      'run node <span class="sp-whole">--test</span> on <span class="sp-whole">src/mail.ts</span>',
    );
  });
});

describe('the beginning of an answer', () => {
  const start = (text: string, page = examplePages.talk.page) => {
    const answer = read({ text }, page);
    return [startOf(answer), answer.parts.length];
  };

  it('holds one more part only while it is a few words', () => {
    expect(start('Done.\n\nThe mail shows the right day now.')).toEqual([2, 2]);
    expect(start(`${'word '.repeat(50)}\n\nThe rest.`)).toEqual([1, 2]);
  });

  it('ends before a title', () => {
    expect(start('Done.\n\n## Why\n\nThe mail was wrong.')[0]).toBe(1);
  });
});

describe('asking for the page again', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('asks at once, then at most once a second, and once more after the last sign', async () => {
    const asked: number[] = [];
    const begun = Date.now();
    const paced = pace(async () => void asked.push(Date.now() - begun));
    paced.sign(0);
    await vi.advanceTimersByTimeAsync(0);
    for (let at = 0; at < 20; at += 1) {
      paced.sign(1_000);
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toEqual([0, 1_000, 2_000, 6_000]);
    paced.stop();
  });

  it('goes on asking when the clock of the computer is set back', async () => {
    let asked = 0;
    const paced = pace(async () => {
      asked += 1;
    });
    paced.sign(0);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() - 2 * 3_600_000);
    paced.sign(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toBe(2);
    paced.stop();
  });

  it('never asks twice at the same time, and not after the page is closed', async () => {
    let answer = () => {};
    let asked = 0;
    const paced = pace(() => {
      asked += 1;
      return new Promise<void>((done) => {
        answer = done;
      });
    });
    paced.sign(0);
    await vi.advanceTimersByTimeAsync(0);
    paced.sign(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked).toBe(1);
    answer();
    await vi.advanceTimersByTimeAsync(100);
    expect(asked).toBe(2);
    paced.stop();
    answer();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toBe(2);
  });
});

describe('an open page', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** The page of an agent at work, with a clock that only the test moves, and what was asked for it. */
  async function opened() {
    const { page } = examplePages.atWork;
    const have: Array<string | undefined> = [];
    const daemon = { fails: false };
    const client = {
      page: async (_: string, version?: string) => {
        have.push(version);
        if (daemon.fails) throw new ApiError('request failed: 500', 500);
        return version ? undefined : page;
      },
    } as unknown as PageClient;
    const around = { client, to: () => '', at: () => undefined, tell: () => undefined };
    let setNow: (now: number) => void = () => undefined;
    const Shown = () => {
      const [now, set] = useState(Date.parse(page.last ?? ''));
      setNow = set;
      const { page: seen, error } = useSessionPage(page.id, useRef(null), now);
      return `${seen?.state} ${error?.kind}`;
    };
    const shown = await mountWithMiniDom(
      <AroundPages value={around}>
        <Shown />
      </AroundPages>,
    );
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const later = (ms: number) => act(async () => setNow(Date.parse(page.last ?? '') + ms));
    return { page, have, daemon, shown, wait, later };
  }

  it('is asked for once more at once, because the daemon can have kept it for a moment', async () => {
    const { page, have, shown, wait } = await opened();
    await wait(100);
    expect(have).toEqual([undefined, page.version]);
    await shown.unmount();
  });

  it('is asked for again when the daemon failed, and keeps what it knew', async () => {
    const { have, daemon, shown, wait } = await opened();
    daemon.fails = true;
    await wait(100);
    expect(shown.html()).toContain('works failed');
    await wait(60_000);
    expect(shown.html()).toContain('works failed');
    // After four and after ten seconds in turn: not more often than the daemon can bear.
    expect(have.length).toBeLessThanOrEqual(12);
    daemon.fails = false;
    await wait(10_000);
    expect(shown.html()).toContain('works undefined');
    const before = have.length;
    await wait(60_000);
    expect(have.length).toBeLessThanOrEqual(before + 1);
    await shown.unmount();
  });

  it('is asked for when the agent is at work no more, because the daemon knows more', async () => {
    const { have, shown, wait, later } = await opened();
    await wait(60_000);
    const before = have.length;
    await later(14 * 60_000);
    await wait(60_000);
    expect(have).toHaveLength(before);
    expect(shown.html()).toContain('works');
    await later(16 * 60_000);
    await wait(100);
    expect(have).toHaveLength(before + 1);
    expect(shown.html()).toContain('ended');
    await shown.unmount();
  });
});

describe('an agent at work', () => {
  const { page } = examplePages.atWork;
  const last = Date.parse(page.last ?? '');

  it('is no longer at work when no entry has come for a quarter of an hour', () => {
    expect(atNow(page, last + 14 * 60_000)).toBe(page);
    const later = atNow(page, last + 16 * 60_000);
    expect(later.state).toBe('ended');
    expect(later.turns.at(-1)?.end).toEqual({ how: 'silent' });
  });
});

describe('an agent that went on after its answer', () => {
  const { page } = examplePages.error;
  const [turn] = page.turns.slice(-1);
  const spoke = examplePages.stopped.page.turns.at(-1)?.spoke;
  if (!turn?.end || !spoke) throw new Error('the examples have no end and no last words');
  const answer = { at: page.from ?? '', text: 'Everything is in place now.' };

  it('shows how that ended over the answer, and its last words below', async () => {
    const both = { ...turn, answer, spoke };
    const { text } = await print({ ...examplePages.error, page: { ...page, turns: [both] } });
    const places = [
      say.ended(page, both),
      say.answered(both),
      answer.text,
      say.spoke(both),
      spoke.text,
    ].map((words) => text.indexOf(words ?? 'missing'));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(text).toContain(turn.end?.error?.slice(0, 30));
  });
});

describe('copy by hand fallback in More', () => {
  const stubSelect = (node: unknown) => {
    const proto = Object.getPrototypeOf(node) as {
      select?: () => void;
      contains?: (target: { parentNode?: unknown } | null) => boolean;
    };
    const hadSelect = 'select' in proto;
    const hadContains = 'contains' in proto;
    proto.select = () => {};
    proto.contains = function (this: unknown, target: { parentNode?: unknown } | null) {
      let at: unknown = target;
      while (at) {
        if (at === this) return true;
        at = (at as { parentNode?: unknown }).parentNode;
      }
      return false;
    };
    return () => {
      if (!hadSelect) delete proto.select;
      if (!hadContains) delete proto.contains;
    };
  };

  it('offers a Close button that dismisses it', async () => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [examplePages.passed]);
    const more = shown.findButtonByText(LABELS.more);
    const restore = stubSelect(more);
    try {
      const press = (name: string) =>
        act(async () => shown.findButtonByText(name)?.dispatchClick());

      await press(LABELS.more);
      await press(LABELS.copyRecord);
      expect(shown.html()).toContain('sp-byhand');
      const close = shown.findButtonByText('Close');
      expect(close).toBeDefined();
      await act(async () => close?.dispatchClick());
      expect(shown.html()).not.toContain('sp-byhand');
    } finally {
      restore();
      await shown.unmount();
    }
  });

  it('closes on a pointerdown outside More', async () => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [examplePages.passed]);
    const more = shown.findButtonByText(LABELS.more);
    const restore = stubSelect(more);
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const origAdd = document.addEventListener;
    const origRemove = document.removeEventListener;
    document.addEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn !== 'function') return;
      const set = listeners.get(type) ?? new Set();
      set.add(fn as (event: unknown) => void);
      listeners.set(type, set);
    };
    document.removeEventListener = (type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn !== 'function') return;
      listeners.get(type)?.delete(fn as (event: unknown) => void);
    };
    try {
      const press = (name: string) =>
        act(async () => shown.findButtonByText(name)?.dispatchClick());
      await press(LABELS.more);
      await press(LABELS.copyRecord);
      expect(shown.html()).toContain('sp-byhand');
      const main = shown.findByAttr('class', 'sp-main sp-session session-content');
      await act(async () => {
        for (const fn of listeners.get('pointerdown') ?? []) fn({ target: main });
      });
      expect(shown.html()).not.toContain('sp-byhand');
    } finally {
      document.addEventListener = origAdd;
      document.removeEventListener = origRemove;
      restore();
      await shown.unmount();
    }
  });
});

describe('the notice toast', () => {
  it('offers a Close button before the action button so Shift+Tab still hits the action', async () => {
    const close = vi.fn();
    const run = vi.fn();
    const shown = await mountWithMiniDom(
      <Noticed
        value={{
          notice: { text: 'Archived.', act: { label: LABELS.takeBack, run } },
          close,
        }}
      >
        <NoticeLine />
      </Noticed>,
    );
    const buttons =
      shown.findByAttr('class', 'sp-notice')?.findAll((n) => n.tagName === 'BUTTON') ?? [];
    expect(buttons.length).toBe(2);
    expect(buttons[0]?.getAttribute('aria-label')).toBe('Close');
    expect(buttons[1]?.textContent).toBe(LABELS.takeBack);
    await act(async () => buttons[0]?.dispatchClick());
    expect(close).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
    await shown.unmount();
  });
});

describe('More raw record when events are empty', () => {
  it('shows a notice instead of silently doing nothing', async () => {
    const { page } = examplePages.passed;
    const answers: Record<string, unknown> = {
      [`/api/sessions/${encodeURIComponent(page.id)}/snapshot`]: { seq: 0, state: {} },
      [`/api/sessions/${encodeURIComponent(page.id)}/events`]: [],
    };
    const shown = await openPages(address(page), [examplePages.passed], {
      other: (path) => (answers[path] ? Response.json(answers[path]) : undefined),
    });
    const openRaw = vi.fn();
    const before = useAppStore.getState().openRaw;
    await act(async () => useAppStore.setState({ openRaw, sessions: {}, sessionOrder: [] }));
    try {
      await act(async () => shown.findButtonByText(LABELS.more)?.dispatchClick());
      await act(async () => shown.findButtonByText(LABELS.raw)?.dispatchClick());
      await vi.waitFor(() =>
        expect(shown.html()).toContain('No raw record is available for this session.'),
      );
      expect(openRaw).not.toHaveBeenCalled();
    } finally {
      useAppStore.setState({ openRaw: before });
      await shown.unmount();
    }
  });
});

describe('copy button accessible names and live announcements', () => {
  it('announces Copied in a separate aria-live region without renaming CopyPress', async () => {
    const writeText = vi.fn(async () => {});
    const shown = await mountWithMiniDom(
      <AroundPages value={{ client: {}, to: () => '', at: () => '', tell: () => {} } as never}>
        <CopyPress text="hello">{LABELS.copyAnswer}</CopyPress>
      </AroundPages>,
    );
    Object.assign(navigator, { clipboard: { writeText } });
    try {
      const btn = shown.findButtonByText(LABELS.copyAnswer);
      expect(btn?.findAll((n) => n.getAttribute('aria-live') === 'polite')).toHaveLength(0);
      await act(async () => btn?.dispatchClick());
      expect(writeText).toHaveBeenCalledWith('hello');
      const live = shown.findByAttr('aria-live', 'polite');
      expect(live?.textContent).toBe(LABELS.copied);
      expect(btn?.textContent).toContain(LABELS.copyAnswer);
      expect(
        btn?.findAll((n) => n.getAttribute('aria-hidden') === 'true').map((n) => n.textContent),
      ).toContain(LABELS.copied);
    } finally {
      await shown.unmount();
    }
  });

  it('announces Copied in a separate aria-live region without renaming More', async () => {
    const { page } = examplePages.passed;
    const shown = await openPages(address(page), [examplePages.passed]);
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    try {
      const more = shown.findButtonByText(LABELS.more);
      expect(more?.findAll((n) => n.getAttribute('aria-live') === 'polite')).toHaveLength(0);
      await act(async () => more?.dispatchClick());
      await act(async () => shown.findButtonByText(LABELS.copyRecord)?.dispatchClick());
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      const live = shown.findByAttr('aria-live', 'polite');
      expect(live?.textContent).toBe(LABELS.copied);
      expect(more?.textContent).toContain(LABELS.more);
      expect(
        more?.findAll((n) => n.getAttribute('aria-hidden') === 'true').map((n) => n.textContent),
      ).toContain(LABELS.copied);
    } finally {
      await shown.unmount();
    }
  });
});
