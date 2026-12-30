import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  idleData,
  stepData,
  T0,
  type ToolPart,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import { KnownValues } from '@salidium/core';
import type { CanonicalEvent, SessionPage } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type Piece,
  type Program,
  Recorder,
  type Step,
  type Story,
} from './__fixtures__/twoWays.ts';

/*
 * A value that was hidden once is hidden in all later entries of its session. A hook and the record
 * tell the same thing, and one of them can come before the value is known, so one shows it and the
 * other holds a placeholder. That is still one thing.
 */

/** No rule knows it alone. A command writes it into `.env`. */
const KEY = 'mango-Wq8821k';
const OTHER = 'heron-Zt5530p';
const LEARNS = { runs: `echo "SHOP_PASSWORD=${KEY}" >> .env` };

let recorder: Recorder;
beforeEach(() => {
  recorder = new Recorder();
});
afterEach(() => recorder.end());

const only = (way: 'hook' | 'record', pieces: ReturnType<Story['tell']>) =>
  pieces.filter((piece) => piece.way === way);

/** Hooks come at once, and the file with the record is read a moment later. */
async function giveHooksFirst(story: Story, ...steps: Step[]): Promise<void> {
  const told = story.tell(...steps);
  for (const way of ['hook', 'record'] as const) {
    recorder.give(story, only(way, told));
    await recorder.read();
  }
}

const programs: Program[] = ['claude-code', 'codex'];

/** What the person asked and what the agent answered, with a sign for each hidden value. */
const talkOf = ({ turns }: SessionPage) =>
  turns.map(({ asked, added, answer, later }) =>
    [asked, ...added, answer, ...later].map((said) => said?.text.replace(/\[SECRET#\d+\]/g, '***')),
  );
/** The same of the text for another agent. */
const linesOf = (text: string, who: string) =>
  text.split('\n').filter((line, i, all) => line.trim() && all[i - 1]?.includes(who)).length;

describe('a session that Codex wrote again in its newer form', () => {
  const steps: Step[] = [
    { asks: `The password is ${KEY}, set the shop up` },
    { says: `I put ${KEY} into the file.` },
    LEARNS,
    { ends: `It is set up with ${KEY}.` },
    { asks: `Is ${KEY} safe there?` },
    { says: 'It is.' },
    { asks: `And ${KEY} in the shell?`, added: true },
    { ends: 'No.' },
  ];
  const isThereOnce = async (story: Story) => {
    const text = await recorder.textFor(story);
    expect([linesOf(text, 'person says'), linesOf(text, 'agent says')]).toEqual([3, 4]);
    expect(talkOf(await recorder.page(story)).map((said) => said.length)).toEqual([2, 3]);
  };

  it('is there once when it is read again in the same run', async () => {
    const story = recorder.story('codex');
    await recorder.start();
    const told = only('record', story.tell(...steps));
    // The first reading ends before the value is known.
    recorder.give(story, told.slice(0, 4));
    await recorder.read();
    recorder.give(story, told.slice(4));
    await recorder.read();
    await isThereOnce(story);
    recorder.writeAgain(story);
    await recorder.read();
    await isThereOnce(story);
  });

  it('is there once after an update of a version that remembered no values', async () => {
    const story = recorder.story('codex');
    const learn = vi.spyOn(KnownValues.prototype, 'learn').mockReturnValue();
    await recorder.start();
    recorder.give(story, only('record', story.tell(...steps)));
    await recorder.read();
    await recorder.stop();
    learn.mockRestore();
    recorder.writeAgain(story);
    await recorder.start();
    await recorder.read();
    await isThereOnce(story);
  });
});

describe.each(programs)('a request and an answer of %s that name a known password', (program) => {
  it('are there once when Salidium has just started and the hook comes first', async () => {
    const story = recorder.story(program);
    await recorder.start();
    recorder.give(
      story,
      story.tell({ asks: 'Set the shop up' }, LEARNS, { ends: 'It is set up.' }),
    );
    await recorder.read();
    await recorder.restart();

    const next = story.tell(
      { asks: `Why does ${KEY} not work?` },
      { ends: `It has to be ${KEY} without a blank.` },
    );
    recorder.give(story, only('hook', next));
    recorder.give(story, only('record', next));
    await recorder.read();

    expect(talkOf(await recorder.page(story))).toEqual([
      ['Set the shop up', 'It is set up.'],
      ['Why does *** not work?', 'It has to be *** without a blank.'],
    ]);
    const text = await recorder.textFor(story);
    expect(linesOf(text, 'person says')).toBe(2);
    expect(text.match(/It has to be/g)).toHaveLength(1);
    expect(text).not.toContain(KEY);
  });

  it('are there once when Salidium was not running and the hooks waited for it', async () => {
    const story = recorder.story(program);
    recorder.give(
      story,
      story.tell(
        { asks: `The password is ${KEY}, set the shop up` },
        { says: `I put ${KEY} into the file.` },
        { ends: `The password ${KEY} is not written down yet.` },
        { asks: 'Then do it' },
        LEARNS,
        { ends: 'Done.' },
      ),
    );
    await recorder.start();
    await recorder.read();

    expect(talkOf(await recorder.page(story))).toEqual([
      ['The password is ***, set the shop up', 'The password *** is not written down yet.'],
      ['Then do it', 'Done.'],
    ]);
    const text = await recorder.textFor(story);
    expect(linesOf(text, 'person says')).toBe(2);
    expect(text.match(/is not written down yet/g)).toHaveLength(1);
    expect(text).not.toContain(KEY);
  });
});

describe.each(programs)('two answers of %s to one request', (program) => {
  // A stop hook of the person sent the agent back to work after the first one.
  it.each([
    ['It is build 4f9c21ab.', `It is ${KEY}.`],
    [`I use ${OTHER} now.`, `I use ${KEY} now.`],
  ])('stay two, also when the second one hides what stands in the first: %s', async (...said) => {
    const story = recorder.story(program);
    const steps = [{ asks: 'Which one?' }, { ends: said[0] }, LEARNS, { ends: said[1] }];
    recorder.give(story, story.tell(...steps));
    await recorder.start();
    await recorder.read();
    const both = [said[0], said[1].replace(KEY, '***')];
    const [talk = []] = talkOf(await recorder.page(story));
    expect(talk.slice(1).sort()).toEqual([...both].sort());
    const text = (await recorder.textFor(story)).replace(/\[SECRET#\d+\]/g, '***');
    for (const one of both) expect(text.split(one)).toHaveLength(2);
  });
});

describe.each(programs)('two passwords of a session of %s', (program) => {
  it('stay two after a start, which forgets which placeholder stands for which', async () => {
    const story = recorder.story(program);
    await recorder.start();
    await giveHooksFirst(
      story,
      { asks: `Use ${OTHER} here and ${KEY} there` },
      { runs: `echo "SHOP_PASSWORD=${OTHER}" >> .env` },
      { edits: `src/${OTHER}.ts`, from: 'a', to: 'b' },
      { runs: `npm test -- ${OTHER}`, prints: 'Tests  1 failed (1)', code: 1 },
      { ends: 'It fails.' },
    );
    await recorder.restart();
    await giveHooksFirst(
      story,
      { asks: 'Now the other one' },
      { runs: `echo "ADMIN_PASSWORD=${KEY}" >> .env` },
      { edits: `src/${KEY}.ts`, from: 'a', to: 'b' },
      { runs: `npm test -- ${KEY}`, prints: 'Tests  1 passed (1)' },
      { ends: `One is ${OTHER} and one is ${KEY}.` },
    );
    const { files, facts, turns } = await recorder.page(story);
    expect(files.list.filter(({ path }) => path.startsWith('src/'))).toHaveLength(2);
    expect(facts.runs.map(({ end }) => end)).toEqual(['failed', 'passed']);
    const numbers = turns.at(-1)?.answer?.text.match(/\[SECRET#\d+\]/g);
    expect(new Set(numbers).size).toBe(2);
  });
});

describe.each(programs)('a check of %s with a known password in its command', (program) => {
  const check = `npm test -- ${KEY}`;
  const failed = { runs: check, prints: 'Tests  1 failed (1)', code: 1 };
  const passed = { runs: check, prints: 'Tests  1 passed (1)' };

  it.each([
    [check, `${check} 2>&1 | tail -20`],
    [`npm run build && ${check}`, check],
    [`npm --prefix ${KEY} test`, `npm --prefix ${KEY} test`],
    [`cd infra/${KEY} && npm test`, `cd infra/${KEY} && npm test`],
  ])('does not stay failed beside its own pass: %s, then %s', async (first, second) => {
    const story = recorder.story(program);
    await recorder.start();
    const parts: Step[][] = [
      [{ asks: 'Set the shop up' }, { ...failed, runs: first }],
      [LEARNS],
      [{ ...passed, runs: second }, { ends: 'It passes.' }],
    ];
    for (const part of parts) {
      recorder.give(story, story.tell(...part));
      await recorder.read();
    }
    const { facts } = await recorder.page(story);
    expect(facts.runs.map(({ end }) => end)).not.toContain('failed');
    expect(JSON.stringify(facts)).not.toContain(KEY);
  });

  it('does not stay failed beside its own pass when it ended after the value was known', async () => {
    const story = recorder.story(program);
    await recorder.start();
    const [asks, first] = [story.tell({ asks: 'Set the shop up' }), story.tell(failed)];
    const learns = story.tell(LEARNS);
    // Both ways told its begin before.
    const [begin, end] = [first.slice(0, 2), first.slice(2)];
    expect(new Set(begin.map(({ way }) => way)).size).toBe(2);
    const last = story.tell(passed, { ends: 'It passes.' });
    for (const pieces of [[...asks, ...begin], learns, end, last]) {
      recorder.give(story, pieces);
      await recorder.read();
    }
    const { facts } = await recorder.page(story);
    expect(facts.runs.map(({ end }) => end)).toEqual(['passed']);
    expect(JSON.stringify(facts)).not.toContain(KEY);
  });

  it.each(['one run', 'two runs with a start between them'])(
    'does not stay failed beside its own pass in %s',
    async (when) => {
      const story = recorder.story(program);
      await recorder.start();
      recorder.give(story, story.tell({ asks: 'Set the shop up' }, failed, LEARNS));
      await recorder.read();
      if (when !== 'one run') await recorder.restart();
      const next = story.tell(passed, { ends: 'It passes.' });
      recorder.give(story, only('hook', next));
      recorder.give(story, only('record', next));
      await recorder.read();
      const { facts } = await recorder.page(story);
      expect(facts.runs).toMatchObject([
        { command: expect.stringMatching(/^npm test -- \[SECRET#\d+\]$/), end: 'passed' },
      ]);
      expect(JSON.stringify(facts)).not.toContain(KEY);
    },
  );

  it('is another one when it ran with another password', async () => {
    const story = recorder.story(program);
    await recorder.start();
    recorder.give(
      story,
      story.tell(
        { asks: 'Set the shop up' },
        { ...failed, runs: `npm test -- ${OTHER}` },
        LEARNS,
        passed,
        { ends: 'It passes.' },
      ),
    );
    await recorder.read();
    const { facts } = await recorder.page(story);
    expect(facts.runs.map(({ end }) => end)).toEqual(['failed', 'passed']);
  });
});

describe.each(programs)('a file of %s whose name is a known password', (program) => {
  const changed = (story: Story, page: SessionPage) =>
    page.files.list.map(({ path }) => path.replace(`${story.repo}/`, '')).sort();

  it('is one file when it changed before the password was known and after', async () => {
    const story = recorder.story(program);
    await recorder.start();
    const [before, after] = [
      [
        { asks: 'Set the shop up' },
        { edits: `src/${KEY}.ts`, from: 'a', to: 'b' },
        { edits: `${KEY}/shop.ts`, from: 'a', to: 'b' },
        LEARNS,
      ],
      [
        { edits: `src/${KEY}.ts`, from: 'b', to: 'c' },
        { edits: `${KEY}/shop.ts`, from: 'b', to: 'c' },
        { runs: `sed -i '' s/c/d/ src/${KEY}.ts` },
        { ends: `I changed ${KEY}.ts and did not say ${KEY}.` },
      ],
    ] as Step[][];
    recorder.give(story, story.tell(...(before ?? [])));
    await recorder.read();
    recorder.give(story, story.tell(...(after ?? [])));
    await recorder.read();

    const page = await recorder.page(story);
    expect(changed(story, page)).toEqual([`${KEY}/shop.ts`, `src/${KEY}.ts`]);
    expect(page.turns.at(-1)?.answer?.text).toMatch(
      /^I changed \[SECRET#\d+\]\.ts and did not say \[SECRET#\d+\]\.$/,
    );
    await recorder.restart();
    recorder.give(story, story.tell({ edits: `src/${KEY}.ts`, from: 'd', to: 'e' }));
    await recorder.read();
    expect(changed(story, await recorder.page(story))).toEqual([`${KEY}/shop.ts`, `src/${KEY}.ts`]);
  });

  it('is one file when another password was known before it changed', async () => {
    const story = recorder.story(program);
    await recorder.start();
    const [edit, other] = [KEY, OTHER].map((name) => {
      return { edits: `src/${name}.ts`, from: 'a', to: 'b' };
    }) as [Step, Step];
    const known = { runs: `echo "ADMIN_PASSWORD=${OTHER}" >> .env` };
    for (const step of [{ asks: 'Set the shop up' }, known, other, edit, LEARNS, edit]) {
      recorder.give(story, story.tell(step));
      await recorder.read();
    }
    const files = changed(story, await recorder.page(story));
    expect(files).toEqual([expect.stringMatching(/^src\/\[SECRET#\d+\]\.ts$/), `src/${KEY}.ts`]);
  });

  it('is one file for a command that goes into its folder, also just after a start', async () => {
    const story = recorder.story(program);
    await recorder.start();
    await giveHooksFirst(
      story,
      { asks: 'Set the shop up' },
      { edits: `${KEY}/shop.ts`, from: 'a', to: 'b' },
      { edits: `src/${KEY}.ts`, from: 'a', to: 'b' },
      LEARNS,
    );
    await recorder.restart();
    await giveHooksFirst(
      story,
      { runs: `cd ${KEY} && sed -i '' s/b/c/ shop.ts` },
      { runs: `for f in ${KEY}; do sed -i '' s/b/c/ src/$f.ts; done` },
      { edits: `${KEY}/shop.ts`, from: 'c', to: 'd' },
      { ends: 'Done.' },
    );
    const page = await recorder.page(story);
    expect(changed(story, page)).toEqual([`${KEY}/shop.ts`, `src/${KEY}.ts`]);
    expect(page.files.perhaps ?? []).not.toContain(expect.stringContaining('.ts'));
  });

  it.each(['two starts', 'a start between its two records'])(
    'is one file when only hooks told of it after %s',
    async (when) => {
      const story = recorder.story(program);
      await recorder.start();
      const [edit, other] = [`src/${KEY}.ts`, `${KEY}/shop.ts`].map((edits) => {
        return { edits, from: 'a', to: 'b' };
      }) as [Step, Step];
      await giveHooksFirst(story, { asks: 'Set the shop up' }, LEARNS, edit, other);
      await recorder.restart();
      const next = story.tell(edit, other);
      recorder.give(story, only('hook', next));
      await recorder.read();
      const records = only('record', next);
      if (when !== 'two starts') recorder.give(story, records.splice(0, 1));
      await recorder.read();
      await recorder.restart();
      recorder.give(story, [...records, ...story.tell({ ends: 'Done.' })]);
      await recorder.read();
      const { files } = await recorder.page(story);
      const changes = files.list.map(({ path, changes }) => [
        path.replace(/\[SECRET#\d+\]/, '***'),
        changes,
      ]);
      expect(changes.sort()).toEqual([
        ['***/shop.ts', 2],
        ['src/***.ts', 2],
      ]);
    },
  );

  it('is one file after an update of a version that remembered no values', async () => {
    const story = recorder.story(program);
    const learn = vi.spyOn(KnownValues.prototype, 'learn').mockReturnValue();
    await recorder.start();
    const edit = { edits: `src/${KEY}.ts`, from: 'a', to: 'b' };
    await giveHooksFirst(story, { asks: 'Set the shop up' }, LEARNS, edit, { ends: 'Done.' });
    await recorder.stop();
    learn.mockRestore();
    await recorder.start();
    await giveHooksFirst(story, { asks: 'Go on' }, edit, { ends: `I changed ${KEY}.` });
    const page = await recorder.page(story);
    expect(changed(story, page)).toEqual([`src/${KEY}.ts`]);
    expect(page.turns.at(-1)?.answer?.text).toMatch(/^I changed \[SECRET#\d+\]\.$/);
  });

  it('is another file than a new one of the same name in another folder', async () => {
    const story = recorder.story(program);
    await recorder.start();
    const [old, other] = [`src/${KEY}.ts`, `docs/${KEY}.ts`].map((edits) => {
      return { edits, from: 'a', to: 'b' };
    }) as [Step, Step];
    await giveHooksFirst(story, { asks: 'Set the shop up' }, old, LEARNS, other, old);
    await recorder.restart();
    await giveHooksFirst(story, other, old, { ends: 'Done.' });
    expect(changed(story, await recorder.page(story))).toEqual([
      expect.stringMatching(/^docs\/\[SECRET#\d+\]\.ts$/),
      `src/${KEY}.ts`,
    ]);
  });

  it('is one file when its hook comes just after a start', async () => {
    const story = recorder.story(program);
    await recorder.start();
    recorder.give(
      story,
      story.tell({ asks: 'Set the shop up' }, LEARNS, {
        edits: `src/${KEY}.ts`,
        from: 'a',
        to: 'b',
      }),
    );
    await recorder.read();
    await recorder.restart();
    const next = story.tell(
      { edits: `src/${KEY}.ts`, from: 'b', to: 'c' },
      { edits: `src/raven.${KEY}.ts`, from: 'b', to: 'c' },
      { ends: 'Done.' },
    );
    recorder.give(story, only('hook', next));
    recorder.give(story, only('record', next));
    await recorder.read();
    expect(changed(story, await recorder.page(story))).toEqual([
      expect.stringMatching(/^src\/\[SECRET#\d+\]\.ts$/),
      expect.stringMatching(/^src\/raven\.\[SECRET#\d+\]\.ts$/),
    ]);
  });

  it('keeps its name when nobody calls it a secret', async () => {
    const story = recorder.story(program);
    await recorder.start();
    recorder.give(
      story,
      story.tell(
        { asks: 'Set the shop up' },
        { edits: `src/${KEY}.ts`, from: 'a', to: 'b' },
        { runs: `echo "SHOP_THEME=${KEY}" >> .env` },
        { edits: `src/${KEY}.ts`, from: 'b', to: 'c' },
        { ends: `I changed ${KEY}.ts.` },
      ),
    );
    await recorder.read();
    const page = await recorder.page(story);
    expect(changed(story, page)).toEqual([`src/${KEY}.ts`]);
    expect(page.turns.at(-1)?.answer?.text).toBe(`I changed ${KEY}.ts.`);
  });
});

describe.each(programs)('a value of %s that nobody calls a secret', (program) => {
  it('is hidden again after a start, also when a hook names a file with it first', async () => {
    const story = recorder.story(program);
    await recorder.start();
    const writes = { runs: `echo "SHOP_THEME=${KEY}" >> .env` };
    await giveHooksFirst(story, { asks: 'Set the shop up' }, writes, { ends: `It is ${KEY}.` });
    await recorder.restart();
    const edit = { edits: `src/${KEY}.ts`, from: 'a', to: 'b' };
    await giveHooksFirst(story, { asks: 'Go on' }, edit, writes, { ends: `It is ${KEY} still.` });
    expect(talkOf(await recorder.page(story))).toEqual([
      ['Set the shop up', 'It is ***.'],
      ['Go on', 'It is *** still.'],
    ]);
    expect(await recorder.textFor(story)).not.toContain(`It is ${KEY}`);
  });
});

describe.each(programs)('the original record of a request of %s', (program) => {
  it('hides what the entry of the hook hides, also when nobody remembers it', async () => {
    const story = recorder.story(program);
    await recorder.start();
    // The record is read before the password is known, and the hook comes after that.
    const asked = story.tell({ asks: `Use ${KEY} for the shop` });
    recorder.give(story, only('record', [...asked, ...story.tell(LEARNS)]));
    await recorder.read();
    recorder.give(story, only('hook', asked));
    await recorder.read();
    const hook = recorder.daemon.registry
      .eventsAfter(story.name, -1)
      .find(({ kind, source }) => kind === 'turn.started' && source.channel === 'hook');
    expect(hook).toMatchObject({ prompt: 'Use [SECRET#1] for the shop' });

    await recorder.restart();
    const { port, token } = recorder.daemon;
    const response = await fetch(
      `http://127.0.0.1:${port}/api/sessions/${encodeURIComponent(story.name)}/raw/${encodeURIComponent(hook?.id ?? '')}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const answer = await response.text();
    expect(answer).toMatch(/"raw":.*Use \[SECRET#1\] for the shop/);
    expect(answer).not.toContain(KEY);
  });
});

describe('what a session of OpenCode hides', () => {
  /** OpenCode has no hooks, and after a start its store is read on from where it was. */
  it('is known after a start as soon as the session goes on', async () => {
    const store = recorder.openCodeStore();
    const native = store.session({ directory: recorder.userHome, title: 'Shop', timeCreated: T0 });
    const name = `salidium/opencode:${native}`;
    const path = `src/${KEY}.ts`;
    const works = (n: number, ...parts: ToolPart[]) => {
      const at = T0 + n * 10_000;
      store.message(native, 'user', userData(n > 1 ? `Why ${KEY}?` : 'Set the shop up', at));
      store.message(native, 'assistant', stepData(at + 100, parts, { finish: 'tool-calls' }));
      store.message(native, 'assistant', stepData(at + 200, [{ type: 'text', text: 'Done.' }]));
      store.message(native, 'idle', idleData('succeeded', at + 2_000));
    };
    const edit = (id: string, n: number) =>
      tools.edit(id, T0 + n * 10_000 + 110, join(recorder.userHome, path), path);
    const readTo = (turns: number) =>
      vi.waitFor(
        async () => {
          const page = await recorder.page({ name });
          expect(page.turns.filter(({ answer }) => answer)).toHaveLength(turns);
          return page;
        },
        { timeout: 15_000, interval: 50 },
      );
    works(1, tools.shell('w1', T0 + 10_100, LEARNS.runs, 0, ''), edit('e1', 1));
    await recorder.start();
    await readTo(1);
    await recorder.restart();
    works(2, edit('e2', 2));
    const page = await readTo(2);
    expect(page.files.list.map((file) => file.path)).toEqual([
      expect.stringMatching(/^src\/\[SECRET#\d+\]\.ts$/),
    ]);
    expect(page.turns.at(-1)?.asked?.text).toMatch(/^Why \[SECRET#\d+\]\?$/);
    store.close();
  });
});

describe('a code cell of an older Codex that puts its command together', () => {
  it('teaches what it printed of an .env, and stores none of it', async () => {
    const story = recorder.story('codex');
    await recorder.start();
    const cell = { call_id: 'cell_1', name: 'exec' };
    const input =
      'for (const f of [".env"]) {\n  const r = await tools.exec_command({cmd: "cat " + f});\n  text(r);\n}';
    const output = `Script completed\nWall time 0.1 seconds\nOutput:\nSHOP_PASSWORD=${KEY}\n`;
    const steps = [
      { type: 'custom_tool_call', ...cell, input },
      { type: 'custom_tool_call_output', call_id: cell.call_id, output },
    ].map((payload): Piece => {
      const json = { type: 'response_item', payload, timestamp: '2026-10-02T12:00:01.500Z' };
      return { way: 'record', at: 1.5, json };
    });
    const asked = only('record', story.tell({ asks: 'Look into it' }));
    // A newer one also records each command that such a cell ran.
    Object.assign(asked[0]?.json.payload ?? {}, { cli_version: '0.140.0' });
    recorder.give(story, [...asked, ...steps]);
    recorder.give(story, only('record', story.tell({ ends: `It is ${KEY}.` })));
    await recorder.read();
    const page = await recorder.page(story);
    expect(page.turns.at(-1)?.answer?.text).toBe('It is [SECRET#1].');
    const stored = JSON.stringify(recorder.daemon.registry.eventsAfter(story.name, -1));
    expect(stored).toContain('cell_1');
    expect(stored).not.toContain(KEY);
  });
});

describe('a check that an agent and its helper run, with a start between them', () => {
  const forms = [
    ['its hooks and its record', `npm test -- ${KEY}`],
    ['its record alone', `npm test -- ${KEY}`],
    ['its record alone', `npx vitest run --token ${KEY}`],
    ['its record alone', `SHOP_PASSWORD=${KEY} npm test`],
    // Such a name is hidden only where it is given to a setting.
    ['its record alone', 'SHOP_PASSWORD=quiet-heron-7 npm test'],
    ['its record alone', 'DATABASE_URL=postgres://shop:quiet-heron-7@localhost/shop npm test'],
  ] as const;
  // Another secret comes first, so that a count that begins anew gives another number.
  const reads = { runs: 'cat .env', prints: `ADMIN_PASSWORD=${OTHER}\nSHOP_PASSWORD=${KEY}` };
  const failed = { prints: 'Tests  1 failed (1)', code: 1 };
  const passed = { prints: 'Tests  1 passed (1)' };
  const asks = `Make ${OTHER} pass`;

  /** How the check ended for the page, with a start between two parts of the session. */
  const ran = async (told: string, tell: (story: Story) => [before: Piece[], after: Piece[]]) => {
    const story = recorder.story('claude-code');
    await recorder.start();
    for (const [i, part] of tell(story).entries()) {
      if (i > 0) await recorder.restart();
      for (const piece of told === 'its record alone' ? only('record', part) : part) {
        recorder.give(story, [piece]);
        await recorder.read();
      }
    }
    const { facts } = await recorder.page(story);
    expect(JSON.stringify(facts)).not.toContain(KEY);
    return facts.runs.map(({ end }) => end);
  };

  it.each(forms)(
    'is not failed beside the pass of the helper, told by %s: %s',
    async (told, runs) => {
      const ends = await ran(told, (story) => {
        const failing = story.tell({ asks }, reads, { runs, ...failed });
        const helper = { helper: 'Repair it and test it', does: runs, ...passed };
        const helped = story.tell(helper, { ends: 'It passes.' });
        // Its file is begun, and it did nothing yet.
        const begun = helped.findIndex(({ file }) => file) + 1;
        return [[...failing, ...helped.slice(0, begun)], helped.slice(begun)];
      });
      expect(ends).toEqual(['passed']);
    },
  );

  it.each(forms)(
    'is not passed beside the failure of the agent, told by %s: %s',
    async (told, runs) => {
      const helper = { helper: 'Test it', does: runs, ...passed };
      const ends = await ran(told, (story) => [
        story.tell({ asks }, reads, helper),
        story.tell({ runs, ...failed }, { ends: 'It fails.' }),
      ]);
      expect(ends).toEqual(['failed']);
    },
  );
});

describe('the folder of a session', () => {
  it('is known when the state is made again before the entry that names it', async () => {
    const story = recorder.story('codex');
    await recorder.start();
    // The hook of a command does not say where it ran, and that of an edit gives the whole path.
    const shell = { runs: 'echo "SIZE=4" >> .env' };
    const edit = { edits: '.env', from: 'A=1', to: 'SIZE=5' };
    const told = story.tell({ asks: 'Set the shop up' }, shell, shell, edit, { ends: 'Done.' });
    recorder.give(story, only('hook', told));
    // As after the stored text of a session was cleaned, which drops what was derived from it.
    expect(recorder.daemon.registry.release(story.name)).toBe(true);
    const store = new DatabaseSync(join(recorder.home, 'salidium.db'));
    store.exec('DELETE FROM checkpoints');
    store.close();
    // The record is read before the warm-up of the history has made the state again.
    recorder.daemon.registry.get(story.name);
    recorder.give(story, only('record', told));
    await recorder.read();
    const { files } = await recorder.page(story);
    expect(files.list.map(({ path }) => path)).toEqual(['.env']);
    expect(files.perhaps).toEqual([]);
  });
});

describe('the placeholder of a value', () => {
  const TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

  it('is the same after a restart that reads the entries in another order', async () => {
    const story = recorder.story('claude-code');
    await recorder.start();
    // The command says only that it is a secret, and the request what for a secret it is.
    const asked = story.tell({ asks: `Use ${TOKEN} for the shop` });
    const others = story.tell(
      { runs: `echo "SHOP_KEY=${TOKEN}" >> .env` },
      { edits: `src/${TOKEN}.ts`, from: 'a', to: 'b' },
      { ends: 'Done.' },
    );
    recorder.give(story, only('hook', others));
    recorder.give(story, only('record', [...asked, ...others]));
    await recorder.read();
    await recorder.restart();
    recorder.give(story, story.tell({ edits: `src/${TOKEN}.ts`, from: 'b', to: 'c' }));
    await recorder.read();
    const { files } = await recorder.page(story);
    expect(files.list.filter((file) => file.path.startsWith('src/'))).toHaveLength(1);
  });

  it('is given to no other value after two restarts', async () => {
    const story = recorder.story('claude-code');
    await recorder.start();
    const says = (n: number, text: string) => {
      const entry = {
        kind: 'agent.message',
        id: `${story.name}#${n}`,
        sessionId: story.name,
        text,
      };
      const source = { provider: 'claude-code', channel: 'transcript' };
      const ts = `2026-10-02T12:00:0${n}.000Z`;
      recorder.daemon.registry.ingest(story.name, [
        { ...entry, ts, tsSource: 'provider', source } as CanonicalEvent,
      ]);
    };
    says(1, `TOKEN=${KEY}`);
    await recorder.restart();
    says(1, `TOKEN=${KEY}`);
    says(2, 'TOKEN=heron-Zt5530p');
    await recorder.restart();
    says(3, 'TOKEN=raven-Kx7741m');
    const told = recorder.daemon.registry.eventsAfter(story.name, -1);
    const all = told.flatMap((event) => ('text' in event ? [event.text] : []));
    expect(new Set(all).size).toBe(3);
  });
});
