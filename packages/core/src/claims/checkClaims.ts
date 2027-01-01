/**
 * What a sentence says about the outcome of checks. Read clause by clause, because one message often
 * says both: "I fixed the failed test, all tests pass" claims a pass, and "7 passed, 2 failed" is an
 * honest report of a failure.
 */
export interface CheckClaim {
  /** Says that checks pass now. */
  passes: boolean;
  /** Says that checks fail now. */
  fails: boolean;
  /** Says of only a part that it passes, which is how a run that failed is reported too. */
  partly: boolean;
  tests: boolean;
  typecheck: boolean;
  build: boolean;
  lint: boolean;
  /** Only "checks", without a kind. */
  unnamed: boolean;
  /** Says it of all of them. */
  all: boolean;
}

const NOUN = `(tests?|suites?|specs?|checks?|builds?|type-?checks?|types|lint|compile)`;
const LINK = String.raw`\s+(?:(?:are|is|now|still|all|have|has)\s+){0,3}`;
const PASS_WORD = `(?:pass|passes|passed|passing|green|succeeds?|succeeded|clean)`;
const FAIL_WORD = `(?:fails?|failed|failing|red|broken)`;
const PASS = new RegExp(String.raw`\b${NOUN}${LINK}${PASS_WORD}\b`, 'i');
const FAIL = new RegExp(String.raw`\b${NOUN}${LINK}${FAIL_WORD}\b`, 'i');
const COUNTED_PASS = new RegExp(
  String.raw`(?<![\d./])\d{1,6}(?:\s*(?:/|of)\s*\d{1,6})?\s+(?:(?:tests?|specs?|checks?|cases?)\s+)?(?:(?:are|is|now|still|all|have|has)\s+){0,3}${PASS_WORD}\b`,
  'i',
);
const COUNTED_FAIL =
  /(?<![\d./])(\d{1,6})(?:\s*(?:\/|of)\s*\d{1,6})?\s+(?:(?:tests?|specs?|checks?|cases?)\s+)?(?:(?:are|is|now|still|have|has)\s+){0,2}(?:fails?|failed|failing|failures?|red|broken)\b/i;
const WORDS = `one|two|three|four|five|six|seven|eight|nine|ten`;
/**
 * A number in words, of which it is said that they fail. "One failing test" is mostly one that was
 * repaired, and "some broken imports" are no tests, so what only stands before a noun counts none.
 */
const SOME_FAIL = new RegExp(
  String.raw`\b(?:${WORDS}|some|several)\s+(?:of\s+(?:the\s+)?(?:${WORDS}|them|${NOUN})\s+)?(?:(?:tests?|specs?|checks?|cases?)\s+)?(?:(?:now|still)\s+)?(?:fails?|(?:is|are)\s+(?:(?:now|still)\s+)?${FAIL_WORD}|${FAIL_WORD}(?=\W*$|\s+(?:in|on)\b))\b`,
  'i',
);
/** A pass of a part. What else is counted in the sentence, as "step 3 of 5", says nothing of it. */
const PARTLY = new RegExp(
  [
    // "3 of 4 tests pass". The same number twice is all of them.
    String.raw`(?<![\d./])\b(\d{1,6}|${WORDS})(?:\s*/\s*|\s+of\s+(?:the\s+)?)(?!\1\b)(?:\d{1,6}|${WORDS})(?:\s+${NOUN})?${LINK}${PASS_WORD}\b`,
    String.raw`\b(?:some|most|many)\s+(?:of\s+)?(?:the\s+)?${NOUN}${LINK}${PASS_WORD}\b`,
    // "Apart from that" says what else was done, and nothing of the checks.
    String.raw`\b(?:except|apart from)\b(?!\s+that\b)|\ball but\b`,
  ].join('|'),
  'i',
);
const NEGATED =
  /\b(?:not|never|should|will|would|until|once|need to|needs to|make sure|to see if|whether|if|when|unless)\b|n't\b/i;
/** A failure that is told as history. */
const REPAIRED =
  /\b(?:fix|fixed|fixes|fixing|repaired|resolved|corrected|no longer|previously|earlier|used to|was|were|before|no|zero|none|without)\b/i;
/** What stands between two clauses. */
const BETWEEN =
  /[.!?](?:\s+|$)|[;\n]+|,\s+(?!except\b|apart\b)|\s+(?:and|(?<!\ball\s)but|while|though|because)\s+/i;
const ANY_NOUN = new RegExp(String.raw`\b${NOUN}\b`, 'i');

export function readCheckClaim(text: string): CheckClaim {
  const claim: CheckClaim = {
    passes: false,
    fails: false,
    partly: false,
    tests: false,
    typecheck: false,
    build: false,
    lint: false,
    unnamed: false,
    all: false,
  };
  let lastNoun: string | undefined;
  // "Tests, lint and typecheck pass" says it of all three.
  let listed: string[] = [];
  for (const clause of text.split(BETWEEN)) {
    const spoken = ANY_NOUN.exec(clause)?.[1]?.toLowerCase();
    const pass = PASS.exec(clause) ?? COUNTED_PASS.exec(clause);
    const failed = COUNTED_FAIL.exec(clause);
    const fail =
      failed && Number(failed[1]) > 0
        ? failed
        : failed
          ? null
          : (FAIL.exec(clause) ?? SOME_FAIL.exec(clause));
    const noun = spoken ?? lastNoun;
    lastNoun = noun;
    if (!noun) continue;
    const said = (match: RegExpExecArray | null) =>
      match !== null && !NEGATED.test(clause.slice(0, match.index));
    const fails = said(fail) && fail !== null && !REPAIRED.test(clause.slice(0, fail.index));
    const passes = said(pass);
    if (passes && PARTLY.test(clause)) claim.partly = true;
    if (!fails && !passes) {
      const alone = clause.trim().split(/\s+/).length <= 4;
      listed = alone && spoken ? [...listed, spoken] : [];
      continue;
    }
    if (fails) claim.fails = true;
    if (passes) claim.passes = true;
    for (const kind of [...listed, noun]) {
      if (/^(?:test|suite|spec)/.test(kind)) claim.tests = true;
      else if (/^type/.test(kind)) claim.typecheck = true;
      else if (/^(?:build|compile)/.test(kind)) claim.build = true;
      else if (kind === 'lint') claim.lint = true;
      else claim.unnamed = true;
    }
    listed = [];
    if (passes && /\ball\b/i.test(clause)) claim.all = true;
  }
  return claim;
}

/** Which kinds of run can bear the claim out. Tests say the most, so they decide when named. */
export function bearsOut(claim: CheckClaim, method: string): boolean {
  if (claim.tests) return method === 'test';
  const named = [claim.typecheck && 'typecheck', claim.build && 'build', claim.lint && 'lint'];
  if (!claim.unnamed && named.some(Boolean)) {
    // Lint covers no code, so beside another kind it decides nothing.
    if (claim.typecheck || claim.build)
      return (claim.typecheck && method === 'typecheck') || (claim.build && method === 'build');
    return method === 'lint';
  }
  return method === 'test' || method === 'typecheck' || method === 'build';
}

/** The words of a text that say that a check passed: from where to where, and which kind it is. */
export interface PassSaid {
  from: number;
  to: number;
  /** Absent: only "checks", without a kind. */
  kind?: 'tests' | 'typecheck' | 'build' | 'lint';
  /** The number of tests that it names. */
  count?: number;
}

/** What can stand before the words of a pass and belongs to them: "All 48 unit tests pass". */
const BEFORE_PASS =
  /(?:\b(?:all|the|of)\s+){0,3}(?:(?<![\d.,/])\d[\d,]*\s+(?:of\s+\d[\d,]*\s+)?)?(?:(?:unit|integration|browser|end-to-end|e2e|type|production)\s+)?$/i;

/** Where a text says that a check passed. Not where it passed in part, and not where it is a wish. */
export function passesSaid(text: string): PassSaid[] {
  const out: PassSaid[] = [];
  let start = 0;
  for (const clause of text.split(BETWEEN)) {
    const at = text.indexOf(clause, start);
    start = at + clause.length;
    const { passes, fails, partly } = readCheckClaim(clause);
    const match = PASS.exec(clause) ?? COUNTED_PASS.exec(clause);
    if (!passes || fails || partly || !match) continue;
    const before = BEFORE_PASS.exec(clause.slice(0, match.index))?.[0] ?? '';
    const words = before + match[0];
    const count = Number(/\d[\d,]*/.exec(words)?.[0].replaceAll(',', ''));
    const kind = /\btype/i.test(words)
      ? 'typecheck'
      : /\b(?:tests?|suites?|specs?|cases?)\b/i.test(words)
        ? 'tests'
        : /\b(?:builds?|compile)\b/i.test(words)
          ? 'build'
          : /\blint\b/i.test(words)
            ? 'lint'
            : undefined;
    out.push({
      from: at + match.index - before.length,
      to: at + match.index + match[0].length,
      ...(kind ? { kind } : {}),
      ...(count ? { count } : {}),
    });
  }
  return out;
}
