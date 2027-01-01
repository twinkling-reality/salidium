/**
 * What a person asked for, out of the text that the record keeps for it. The programs of the agents
 * put words of their own around it, and older versions of Salidium stored them as they came.
 */

/** What the program tells the agent in the place of the person: a whole element, or its known first line. */
const NOTICE =
  /^(?:<(task-notification|side-sessions-event|ci-monitor-event|cross-session-message|bash-input)[\s>]|\[SYSTEM NOTIFICATION - NOT USER INPUT\]|\[Cross-session idle notice\])/;

/** What a program puts before or behind the person's words, as an element of its own. */
const BESIDE = [
  'in-app-browser-context',
  'artifact-view-context',
  'widget_context_hint',
  'system-reminder',
];

/** The marks around words that were pasted. */
const PASTED = /<pasted_content id="\w+">\n?|\n?<\/pasted_content id="\w+">/g;

/** What Codex writes before a request that came with files, a page or an older conversation. */
const BEFORE =
  /^#{1,2} (?:Files (?:mentioned|pasted) by the user|In app browser|Referenced ChatGPT conversation):\s*\n/;
const MY_REQUEST = /^## My request(?: for Codex)?:[^\S\n]*\n?/m;
const ONE_FILE = /^## ([^\n]+?): (?:\/|~|[A-Za-z]:\\)[^\n]*$/gm;

/** A session that another one started has its background first, and then what it is to do. */
const SENT = /^(?:Background|Task) \(from the session that started this one\):\s*/;
const TASK = /\n\s*Task:[^\S\n]*\n?/;

/** Whether this is the beginning of what one session told another one. It says why, not what. */
export const isSent = (text: string): boolean => SENT.test(text.trim());

/** Pictures and files stand as names in brackets before the words. */
const ATTACHED = /^(?:\[(?:image|Image #\d+|[^\]\n]+\.\w{1,5})\]\s*)+/;

/** Behind some notices the program says where to read more. */
const READ_THE_FILE = /^Read the output file to retrieve [^\n]*$/;

/** What stands in the element of a notice, where nothing of a person stands behind it. */
function noticeOf(prompt: string): { name?: string; inside: string } | undefined {
  const text = besideOf(prompt);
  const found = NOTICE.exec(text);
  if (!found) return undefined;
  const [, name] = found;
  if (!name || name === 'bash-input') return { inside: '' };
  const end = text.lastIndexOf(`</${name}>`);
  if (end < 0) return { name, inside: '' };
  const behind = text.slice(end + name.length + 3).trim();
  if (behind.replace(READ_THE_FILE, '')) return undefined;
  return { name, inside: text.slice(text.indexOf('>') + 1, end).trim() };
}

/** Whether the program of the agent said this, or another agent, so that no person asked for it. */
export const isNotice = (prompt: string): boolean => noticeOf(prompt) !== undefined;

/** A text without the elements that the program put before and behind it. */
function besideOf(whole: string): string {
  let text = whole.trim();
  for (let isDone = false; !isDone; ) {
    isDone = true;
    for (const name of BESIDE) {
      const close = `</${name}>`;
      if (text.startsWith(`<${name}`) && /^[\s>]/.test(text.slice(name.length + 1))) {
        const end = text.indexOf(close);
        if (end < 0) continue;
        text = text.slice(end + close.length).trim();
        isDone = false;
      } else if (text.endsWith(close)) {
        const start = text.lastIndexOf(`<${name}`);
        if (start < 0) continue;
        text = text.slice(0, start).trim();
        isDone = false;
      }
    }
  }
  return text;
}

/**
 * The words of the person, whole. What came with them stands before them by its name. Of a notice
 * only the words of another agent are left, which can be all that a session was asked for.
 */
export function askedIn(prompt: string): string {
  const notice = noticeOf(prompt);
  if (notice) return notice.name === 'cross-session-message' ? notice.inside : '';
  const text = besideOf(prompt).replace(PASTED, '').trim();
  const mine = MY_REQUEST.exec(text);
  const isBehind = mine && (BEFORE.test(text) || prompt.trimStart().startsWith(`<${BESIDE[0]}`));
  if (!isBehind) return text || prompt.trim();
  const files = Array.from(text.slice(0, mine.index).matchAll(ONE_FILE), ([, name]) => `[${name}]`);
  const words = text.slice(mine.index + mine[0].length).trim();
  return [files.join(' '), words].filter(Boolean).join('\n') || text;
}

/** The part of a request that says what to do. A session that another one started begins with why. */
export function taskIn(asked: string): string {
  let text = asked.trim();
  for (let found = SENT.exec(text); found; found = SENT.exec(text)) {
    const rest = text.slice(found[0].length);
    const task = found[0].startsWith('Background') ? TASK.exec(rest) : undefined;
    text = (task ? rest.slice(task.index + task[0].length) : rest).trim();
  }
  return text || asked;
}

/** What stands behind this command is what the person wants. */
const GOAL = /^\/goal\s+(?=\S)/;

/** The words that can name a request: without what came with it, and a heading without its text. */
export function namedBy(asked: string): string {
  const task = taskIn(asked);
  const words = task.replace(ATTACHED, '').trim().replace(GOAL, '') || task;
  return /^#{1,6}\s+(\S[^\n]*)/.exec(words)?.[1] ?? words;
}

/** A command of the program alone. What was asked with it is not in it. */
const BARE_COMMAND = /^\/[\w:-]+$/;
/** Only a picture or a recording. */
const NO_WORDS = /^(?:\[(?:image|audio)(?: ?#?\d+)?\]\s*)+$/i;

/** The first request that can name a session. Where none can, the first of all. */
export function firstAsked(prompts: readonly string[]): string | undefined {
  const asked = prompts.flatMap((prompt) => askedIn(prompt) || []);
  return asked.find((one) => !BARE_COMMAND.test(one) && !NO_WORDS.test(one)) ?? asked[0];
}
