import { readFileSync, writeFileSync } from 'node:fs';

/**
 * Holds how often each false sentence shows in a test against the ceilings of that test, a JSON file
 * of names and numbers. A number above its ceiling, or a name without one, is a new fault. A number
 * below it is a repair, and the lower number has to be written down: `LOWER=1` in front of the test
 * does that. It never writes a higher one, so only a person raises a ceiling.
 */
export function holdToCeilings(
  file: URL,
  counts: ReadonlyMap<string, number>,
): { above: string[]; below: string[] } {
  const ceilings = readCeilings(file);
  const count = (name: string) => counts.get(name) ?? 0;
  const ceiling = (name: string) => ceilings.get(name) ?? 0;
  const names = [...new Set([...ceilings.keys(), ...counts.keys()])].sort();
  const above = names.filter((name) => count(name) > ceiling(name));
  const below = names.filter((name) => count(name) < ceiling(name));
  if (process.env.LOWER && below.length > 0) {
    const lower = names
      .map((name) => [name, Math.min(count(name), ceiling(name))] as const)
      .filter(([, number]) => number > 0);
    writeFileSync(file, `${JSON.stringify(Object.fromEntries(lower), null, 2)}\n`);
    return { above, below: [] };
  }
  return { above, below: below.map((name) => `${name}: ${ceiling(name)}, now ${count(name)}`) };
}

export const readCeilings = (file: URL): ReadonlyMap<string, number> =>
  new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8')) as Record<string, number>));
