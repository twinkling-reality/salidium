/** Cycles between the parts of a repository, the shortest ones, so that a person can follow each. */

interface Edge {
  readonly from: string;
  readonly to: string;
}

const MAX_CYCLES = 24;

function targetsOf(edges: readonly Edge[]): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const { from, to } of edges) {
    if (from === to) continue;
    const list = out.get(from);
    if (list) list.add(to);
    else out.set(from, new Set([to]));
  }
  return new Map([...out].map(([from, to]) => [from, [...to].sort()]));
}

/** The shortest way from one part to another, both included. */
function shortestWay(targets: Map<string, string[]>, from: string, to: string): string[] | null {
  const cameFrom = new Map<string, string>();
  const queue = [from];
  for (let at = 0; at < queue.length; at++) {
    const here = queue[at] as string;
    for (const next of targets.get(here) ?? []) {
      if (next === to) {
        const way = [to];
        for (let p: string | undefined = here; p !== undefined; p = cameFrom.get(p)) way.push(p);
        return way.reverse();
      }
      if (next === from || cameFrom.has(next)) continue;
      cameFrom.set(next, here);
      queue.push(next);
    }
  }
  return null;
}

/** Beginning with the name that sorts first, so that a cycle reads the same from wherever it was found. */
function fromFirst(cycle: string[]): string[] {
  const at = cycle.indexOf([...cycle].sort()[0] as string);
  return [...cycle.slice(at), ...cycle.slice(0, at)];
}

function distinct(ways: Iterable<string[] | null>, limit: number): string[][] {
  const found = new Map<string, string[]>();
  for (const way of ways) {
    if (way === null) continue;
    const cycle = fromFirst(way);
    found.set(cycle.join('\0'), cycle);
    if (found.size >= limit) break;
  }
  return [...found.values()];
}

/** The shortest cycle through each part that is in one. */
export function moduleCycles(edges: readonly Edge[], limit = MAX_CYCLES): string[][] {
  const targets = targetsOf(edges);
  // A part that nothing leads to is in no cycle, and neither is what only such parts lead to.
  const ways = new Map<string, number>();
  for (const to of targets.values()) for (const t of to) ways.set(t, (ways.get(t) ?? 0) + 1);
  const free = [...targets.keys()].filter((name) => !ways.has(name));
  for (const name of free) {
    for (const t of targets.get(name) ?? []) {
      const left = (ways.get(t) as number) - 1;
      ways.set(t, left);
      if (left === 0) free.push(t);
    }
    targets.delete(name);
  }
  return distinct(
    (function* () {
      for (const name of [...targets.keys()].sort())
        yield shortestWay(targets, name, name)?.slice(1) ?? null;
    })(),
    limit,
  );
}

/** The cycles that are there now and were not before: each one goes over an edge that is new. */
export function newModuleCycles(before: readonly Edge[], after: readonly Edge[]): string[][] {
  const old = new Set(before.map((e) => `${e.from}\0${e.to}`));
  const targets = targetsOf(after);
  return distinct(
    (function* () {
      for (const { from, to } of after)
        if (from !== to && !old.has(`${from}\0${to}`)) yield shortestWay(targets, to, from);
    })(),
    MAX_CYCLES,
  );
}
