/**
 * Holds what Salidium says of many commands against real shells, for as long as one likes:
 *
 *   node --conditions=development packages/core/src/testing/shell/longRun.ts --seed 7 --count 500
 *
 * --from <file>    commands from a JSON list instead of made ones, run in a sandbox of macOS
 * --core <folder>  a checkout of another commit, whose core is asked instead of this one
 * --limit <n>      at most so many runs of one command in one shell (24)
 * --shrink <n>     find the shortest form of so many commands whose fault is not known (20)
 * --out <file>     every finding as JSON
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { KNOWN_FAULTS, knownFaultOf } from './knownFaults.ts';
import { makeCommands, shrink } from './shellCommands.ts';
import { Machine, waysHere } from './shellRuns.ts';
import { CORE, type Core, type Finding, GROUPS, judge } from './shellTruth.ts';

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: '1' },
    count: { type: 'string', default: '300' },
    from: { type: 'string' },
    core: { type: 'string' },
    limit: { type: 'string', default: '24' },
    shrink: { type: 'string', default: '20' },
    out: { type: 'string' },
  },
});
const core: Core = values.core
  ? await import(pathToFileURL(resolve(values.core, 'packages/core/src/index.ts')).href)
  : CORE;
const commands: string[] = values.from
  ? JSON.parse(readFileSync(values.from, 'utf8'))
  : makeCommands(Number(values.seed), Number(values.count), true);

const machine = new Machine(values.from !== undefined);
const limit = Number(values.limit);
const sum = { commands: 0, notRun: 0, sessions: 0 };
const sessions = { falseGood: 0, falseBad: 0, lucky: 0, tooCareful: 0 };
const worst = { ...sessions };
/** Commands after which the whole session is called verified, and should not be. */
let verified = 0;
const known = new Map<string, number>();
const open: Array<{ command: string; finding: Finding }> = [];
const all: Array<{ command: string } & Record<string, unknown>> = [];

for (const command of commands) {
  const explored = waysHere.map((way) => machine.explore(command, way, limit));
  const runs = explored.flatMap((one) => one.runs);
  if (runs.length === 0) {
    sum.notRun += 1;
    continue;
  }
  const judged = judge(
    command,
    runs,
    explored.every(({ complete }) => complete),
    core,
  );
  sum.commands += 1;
  sum.sessions += judged.sessions;
  for (const group of GROUPS) sessions[group] += judged.counts[group];
  const group = GROUPS.find((one) => judged.counts[one] > 0);
  if (group) worst[group] += 1;
  if (judged.findings.some((one) => one.group === 'falseGood' && one.session === 'verified'))
    verified += 1;
  const names = new Set<string>();
  const told = new Set<string>();
  const written = new Set<string>();
  for (const finding of judged.findings) {
    const { group: kind, about, what, says, session, form, run } = finding;
    const fault = knownFaultOf(command, finding)?.name;
    if (fault) names.add(fault);
    const calls = run.calls.map(({ text, ending }) => `${text}: ${ending}`);
    const { way, exit } = run;
    const words = { command, fault, group: kind, about, what, says, session, form };
    if (!written.has(JSON.stringify(words))) all.push({ ...words, way, exit, calls });
    written.add(JSON.stringify(words));
    if (kind === 'lucky' || fault || told.has(`${kind} ${about}`)) continue;
    told.add(`${kind} ${about}`);
    open.push({ command, finding });
  }
  for (const name of names) known.set(name, (known.get(name) ?? 0) + 1);
}

console.log({ ...sum, runs: machine.runs });
console.log('sessions by the worst thing said:', sessions);
console.log('commands by the worst thing said:', worst, { verified });
for (const { name, group } of KNOWN_FAULTS)
  console.log(`${String(known.get(name) ?? 0).padStart(5)}  ${group}: ${name}`);
console.log(`${open.length} findings of no known kind`);
for (const { command, finding } of open.slice(0, Number(values.shrink))) {
  const { way, orders } = finding.run;
  // One run is enough to show that a word is wrong, but not that it is too careful.
  const isOne = finding.about !== 'mark' && finding.group !== 'tooCareful';
  const again = (text: string) =>
    isOne
      ? { runs: [machine.run(text, way, orders)].flatMap((run) => run ?? []), complete: false }
      : machine.explore(text, way, limit);
  const isSame = (text: string) => {
    const { runs, complete } = again(text);
    return judge(text, runs, complete, core).findings.some(
      ({ group, about, says, form }) =>
        group === finding.group &&
        about === finding.about &&
        says === finding.says &&
        form === finding.form,
    );
  };
  const shortest = isSame(command) ? shrink(command, isSame) : command;
  const { group, about, what, says, form, run } = finding;
  const calls = run.calls.map(({ text, ending }) => `${text}: ${ending}`).join(', ');
  console.log(`\n${group}, ${about} ${what}: says ${says} (${form}, ${run.way}, exit ${run.exit})`);
  console.log(`  ${JSON.stringify(shortest)}\n  from ${JSON.stringify(command)}\n  ${calls}`);
}
if (values.out) writeFileSync(values.out, `${JSON.stringify(all, null, 1)}\n`);
machine.close();
