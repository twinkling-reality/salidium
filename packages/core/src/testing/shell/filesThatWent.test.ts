import { readFileSync } from 'node:fs';
import type { SessionPage, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { pageOf } from '../../facts/pageOf.ts';
import { toldIn } from '../../facts/told.ts';
import { holdToCeilings } from '../ceilings.ts';
import { EventBuilder } from '../eventBuilders.ts';
import { stateOf } from '../examplePagesBuilder.ts';
import { PROJECT } from './shellRuns.ts';
import { recorded, toldByClaude } from './shellTruth.ts';

/*
 * `filesThatWent.txt` tells which files of a project each command removed or moved, and
 * `filesCeilings.json` where the page of such a session is wrong about them. A repair lowers it:
 *
 *   LOWER=1 npx vitest run packages/core/src/testing/shell/filesThatWent.test.ts
 */

/** All files of the project. The agent has changed each of them, and a check has passed. */
const FILES = `src/index.ts src/cart.ts src/tax.ts src/price.ts src/added.ts src/draft.ts
  src/utils/format.ts src/utils/date.ts src/legacy/old.ts src/legacy/older.ts src/gen/client.ts
  src/components/Button.tsx src/components/Card.tsx
  tests/cart.test.ts tests/__snapshots__/cart.test.ts.snap
  packages/api/src/server.ts packages/api/src/routes.ts packages/api/src/db.ts
  packages/web/src/App.tsx packages/web/src/theme.css
  docs/old.md docs/setup.md config.yaml package-lock.json notes.txt`.split(/\s+/);
const PASSED = ' Test Files  1 passed (1)\n      Tests  12 passed (12)';

const AGENTS = ['claude code', 'codex'] as const;
type Agent = (typeof AGENTS)[number];

interface Step {
  /** The agent writes this file. Without it the step is a command. */
  writes?: string;
  folder: string;
  command: string;
  output: string[];
  end: number;
  times: number;
}

interface Case {
  group: string;
  agents: readonly Agent[];
  steps: Step[];
  /** The files that are not there at the end, and where each is instead when it was moved. */
  went: Map<string, string | undefined>;
}

/** The first lines of the file say what each line of a case is. */
function read(block: string, group: string): Case {
  const steps: Step[] = [];
  const one: Case = { group, agents: AGENTS, steps, went: new Map() };
  let times = 1;
  for (const line of block.trimEnd().split('\n')) {
    const last = steps.at(-1);
    const [, folder, command] = /^([\w/]*)\$ (.*)$/.exec(line) ?? [];
    const [, word, rest = ''] = /^(only|the agent writes|exit|=|>|\|) ?(.*)$/.exec(line) ?? [];
    if (folder !== undefined && command !== undefined) {
      steps.push({ folder, command, output: [], end: 0, times });
      times = 1;
    } else if (word === '>' && last) last.command += `\n${rest}`;
    else if (word === '|' && last) last.output.push(rest);
    else if (word === 'exit' && last) last.end = Number(rest);
    else if (word === 'only') one.agents = AGENTS.filter((agent) => agent === rest);
    else if (word === 'the agent writes')
      steps.push({ writes: rest, folder: '', command: '', output: [], end: 0, times });
    else if (word === '=') {
      const ends = rest === 'all are there' ? [] : rest.split(', ');
      for (const [file = '', place] of ends.map((end) => end.split(' is ')))
        one.went.set(file, place === 'gone' ? undefined : place);
    } else if (/^\d+ times:$/.test(line)) times = Number.parseInt(line, 10);
    else if (line === 'a check passes')
      steps.push({ folder: '', command: 'npx vitest run', output: [PASSED], end: 0, times });
    else throw new Error(`Not understood: ${line}`);
  }
  return one;
}

function readAll(): Case[] {
  const [, ...blocks] = readFileSync(new URL('./filesThatWent.txt', import.meta.url), 'utf8').split(
    /\n{2,}(?=\S)/,
  );
  const cases: Case[] = [];
  let group = '';
  for (const block of blocks)
    if (block.startsWith('# ')) group = block.slice(2);
    else if (group) cases.push(read(block, group));
  return cases;
}

/** The page of a session in which these steps were done. */
function pageAfter({ steps }: Case, agent: Agent): SessionPage {
  const program = agent === 'codex' ? 'codex' : 'claude-code';
  const b = new EventBuilder(`${program}:shell`);
  const events: StoredEvent[] = [b.sessionStarted(PROJECT), b.turnStarted('Work on the shop')];
  const run = (id: string, { folder, command, output, end }: Step) => {
    const exit = agent === 'codex' ? end : toldByClaude(command, end);
    const input = { command, cwd: folder ? `${PROJECT}/${folder}` : PROJECT };
    events.push(...recorded(b, id, input, agent, { exit, output: output.join('\n'), names: [] }));
  };
  const check = { folder: '', command: 'npx vitest run', output: [PASSED], end: 0, times: 1 };
  for (const [at, file] of FILES.entries())
    events.push(...b.edit(`file ${at}`, `${PROJECT}/${file}`, 3, 1));
  run('before', check);
  for (const [at, step] of steps.entries())
    for (let round = 0; round < step.times; round += 1) {
      const id = `step ${at}, ${round}`;
      if (step.writes) events.push(...b.edit(id, `${PROJECT}/${step.writes}`, 3, 1));
      else run(id, { ...step, command: step.command.replace('<round>', String(round)) });
    }
  run('last', check);
  events.push(b.turnEnded('Done.'));
  const state = stateOf(events, { id: b.sessionId, program, cwd: PROJECT });
  return pageOf(state, Date.parse(state.lastEventAt ?? '') + 1000, toldIn(events));
}

/** Whether the page is wrong about a file, or says nothing although the file went. */
function wrongAbout(
  { files, facts }: SessionPage,
  file: string,
  went: Case['went'],
): 'wrong' | 'silent' | undefined {
  const row = files.list.find(({ path }) => path === file);
  const perhaps = [...files.perhaps, ...facts.after.flatMap((after) => after.perhaps)];
  const isNamed = perhaps.includes(file);
  // Each file was changed, so one without a row is said to be somewhere else.
  if (!went.has(file)) return row?.gone || !(row || isNamed) ? 'wrong' : undefined;
  if (row?.gone) return undefined;
  const place = went.get(file);
  if (!row) return place && !files.list.some(({ path }) => path === place) ? 'wrong' : undefined;
  return isNamed || files.wrote.length > 0 || files.wroteMore ? undefined : 'silent';
}

describe('what the page says about files that a command removed or moved', () => {
  it('says of no other file that it went, and is not silent more often than it was', () => {
    const counts = new Map<string, number>();
    const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
    for (const one of readAll())
      for (const agent of one.agents) {
        const page = pageAfter(one, agent);
        const written = one.steps.flatMap(({ writes = [] }) => writes);
        for (const file of new Set([...FILES, ...written])) {
          const verdict = wrongAbout(page, file, one.went);
          const steps = one.steps.map(({ writes, command }) => command || `writes ${writes}`);
          if (verdict === 'wrong')
            count(`${one.group}: wrong about ${file} after ${steps.join(', then ')}`);
          if (verdict === 'silent') count(`${one.group}: says nothing of a file that went`);
        }
      }
    const { above, below } = holdToCeilings(
      new URL('./filesCeilings.json', import.meta.url),
      counts,
    );
    expect(
      above.map((name) => `${name}: ${counts.get(name)}`),
      'new or more often',
    ).toEqual([]);
    expect(below, 'less often: write that down with LOWER=1').toEqual([]);
  });
});
