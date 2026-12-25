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
const NUMBER = String.raw`\d{1,6}|one|two|three|four|five|six|seven|eight|nine|ten`;
const COUNTED_FAIL = new RegExp(
  String.raw`(?<![\d./])\b(${NUMBER}|some|several)(?:\s*(?:/|of)\s*(?:${NUMBER}|them))?\s+(?:(?:tests?|specs?|checks?|cases?)\s+)?(?:(?:are|is|now|still|have|has)\s+){0,2}(?:fails?|failed|failing|failures?|red|broken)\b`,
  'i',
);
/**
 * A pass of a part, which owns that the rest did not: "3 of 4", "most", "all but one". The same
 * number twice is all of them.
 */
const PARTLY = new RegExp(
  String.raw`(?<![\d./])\b(${NUMBER})(?:\s*/\s*|\s+of\s+(?:the\s+)?)(?!\1\b)(?:${NUMBER})\b|\b(?:some|most|many)\s+(?:of\s+)?(?:the\s+)?${NOUN}|\b(?:except|apart from|all but)\b`,
  'i',
);
const NEGATED =
  /\b(?:not|never|should|will|would|until|once|need to|needs to|make sure|to see if|whether|if|when|unless)\b|n't\b/i;
/** A failure that is told as history. */
const REPAIRED =
  /\b(?:fix|fixed|fixes|fixing|repaired|resolved|corrected|no longer|previously|earlier|used to|was|were|before|no|zero|none|without)\b/i;
const ANY_NOUN = new RegExp(String.raw`\b${NOUN}\b`, 'i');

export function readCheckClaim(text: string): CheckClaim {
  const claim: CheckClaim = {
    passes: false,
    fails: false,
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
  for (const clause of text.split(
    /[.!?](?:\s+|$)|[;\n]+|,\s+(?!except\b|apart\b)|\s+(?:and|(?<!\ball\s)but|while|though|because)\s+/i,
  )) {
    const spoken = ANY_NOUN.exec(clause)?.[1]?.toLowerCase();
    const pass = PASS.exec(clause) ?? COUNTED_PASS.exec(clause);
    const failed = COUNTED_FAIL.exec(clause);
    const fail = failed && Number(failed[1]) !== 0 ? failed : failed ? null : FAIL.exec(clause);
    const noun = spoken ?? lastNoun;
    lastNoun = noun;
    if (!noun) continue;
    const said = (match: RegExpExecArray | null) =>
      match !== null && !NEGATED.test(clause.slice(0, match.index));
    const fails = said(fail) && fail !== null && !REPAIRED.test(clause.slice(0, fail.index));
    const passes = said(pass);
    if (passes && PARTLY.test(clause)) claim.fails = true;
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
