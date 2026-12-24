/**
 * Agents end many reports with a list of what is left that holds nothing: "Remaining: none", or
 * items that the list itself calls done. Neither is an open item. What is left out here is never
 * shown, so in doubt an item stays.
 */

const STATE =
  '(?:left|open|remaining|needed|required|pending|outstanding|planned|known|blocking|urgent|critical|major|further|additional|other|new|else|more|here|to do|to be done|for now|at (?:the|this) (?:moment|time|point|stage)|right now|that i (?:know|am aware) of|so far|from my side)';
const THING =
  '(?:items?|tasks?|work|steps?|to[- ]?dos?|follow-?ups?|issues?|points?|blockers?|actions?|gaps?|problems?|questions?|changes?|limitations?)';
/** The whole sentence says so. "None of the tests cover it" and "No tests cover it" are open items. */
const NOTHING = new RegExp(
  `^(?:(?:there (?:is|are)|i have|we have) )?(?:(?:none|nothing|nil|n/?a|not applicable)(?: (?:is |are )?${STATE})*|no(?: ${STATE})* ${THING}(?: (?:is |are )?${STATE})*|no [\\w -]{1,30} (?:needed|required|necessary)|(?:all|everything)(?: is|'s)? (?:done|complete|completed|finished|in(?: place)?))\\s*(?:$|[.,;:!()]|- )`,
  'i',
);
const BUT = /\b(?:but|except|besides|apart from|other than|aside from|only|however|though)\b/i;

const TICKED = /^(?:✅|✔|☑|✓|:white_check_mark:|:heavy_check_mark:)|(?:✅|✔|☑|✓)\s*$/u;
const STRUCK = /^~~[^~]+~~[\s.]*$/;
const DONE = '(?:already )?(?:done|fixed|finished|completed|implemented|resolved|merged)';
const SAYS_DONE = new RegExp(
  `^${DONE}\\s*(?::|- )|\\(${DONE}(?: (?:in|with|as|on|here|above|now|today)\\b[^)]*)?\\)[\\s.!]*$|(?::|,| -)\\s*${DONE}[\\s.!]*$`,
  'i',
);

/** "None", "N/A", "Nothing, everything is in", "No open items". */
export const saysNothing = (item: string) => NOTHING.test(item) && !BUT.test(item);

/** Ticked, struck through, "(done)" or "DONE:". `item` still has its Markdown. */
export const saysDone = (item: string) =>
  TICKED.test(item) || STRUCK.test(item) || SAYS_DONE.test(item.replace(/[*_`]+/g, ''));
