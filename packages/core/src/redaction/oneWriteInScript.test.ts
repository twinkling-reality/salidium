import { describe, expect, it } from 'vitest';
import { oneWriteInScript } from '../testing/oneWriteInScript.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

const SCRIPTS = Number(process.env.COMMANDS ?? 1500);
const SEED = Number(process.env.SEED ?? 1) * 1_000_000;

describe('of a script that changes a sensitive file and three others', () => {
  it('what goes into the sensitive file goes, and hardly any other text', () => {
    const shown: string[] = [];
    let all = 0;
    let gone = 0;
    for (let seed = SEED; seed < SEED + SCRIPTS; seed += 1) {
      const { command, value, others } = oneWriteInScript(seed);
      const kept = withoutSensitiveWrites(command);
      if (kept.includes(value)) shown.push(command);
      all += others.length;
      gone += others.filter((text) => !kept.includes(text)).length;
    }
    expect(shown.slice(0, 3)).toEqual([]);
    // One name for several texts, in loops and under conditions, is not always told apart.
    expect(gone / all).toBeLessThan(0.04);
  }, 60_000);
});
