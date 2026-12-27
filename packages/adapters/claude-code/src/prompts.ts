import { asObject, asString, likelySecrets } from '@salidium/adapter-kit';
import { SUPPRESSED, typedCommand, withoutProgramValues } from '@salidium/core';
import { secretsGiven } from './typedSecrets.ts';

const NOTICE_OPENS =
  /^\s*(?:\[SYSTEM NOTIFICATION - NOT USER INPUT\]|<(?:task-notification|bash-input|bash-stdout|bash-stderr)>)/;
/** A notice without its end. No person writes these lines by hand. */
const CUT_NOTICE =
  /^\s*(?:\[SYSTEM NOTIFICATION - NOT USER INPUT\][^\S\n]*\n|<task-notification>\s*<task-id>)/;

/**
 * Whether a record in the person's place holds what the program wrote: the end of a background
 * task, or a shell command typed after `!` and its output. A record that says a person wrote it is
 * theirs, whatever it quotes. Where a record says nothing, the program's notice is a whole element
 * with nothing of a person behind it.
 */
export function isMachineNotice(text: string, origin: unknown): boolean {
  const kind = asString(asObject(origin)?.kind);
  if (kind === 'human') return false;
  if (kind === 'task-notification') return true;
  if (!NOTICE_OPENS.test(text)) return false;
  const ends = ['task-notification', 'bash-input', 'bash-stdout', 'bash-stderr'].map((name) => {
    const at = text.lastIndexOf(`</${name}>`);
    return at < 0 ? -1 : at + name.length + 3;
  });
  const end = Math.max(...ends);
  if (end < 0) return CUT_NOTICE.test(text);
  return /^\s*(?:Read the output file to retrieve [^\n]*\s*)?$/.test(text.slice(end));
}

/** Whether the program wrote that the person stopped the agent. A person can ask with these words too. */
export const isStopNotice = (text: string, origin: unknown): boolean =>
  asObject(origin)?.kind !== 'human' && /^\s*\[Request interrupted by user/.test(text);

/** The program escapes these three signs in what it puts between tags of its own. */
const unescaped = (text: string) =>
  text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

/**
 * A command that the person ran with `!`, or what it printed. The program writes them as two records
 * in the person's place, and in neither how the command ended. `words`: the command as the program
 * shows it, with a blank behind the `!`, where the name of a setting can begin. It is without a value
 * that it puts into a sensitive file, because a request stands on the page as it is. `secrets`: what
 * was left out of it, and then nothing of its output may be kept either.
 */
export function typedLine(
  text: string,
): { command: string; words: string; secrets?: string[] } | { printed: string } | undefined {
  const command = typedCommand(text);
  const secrets = command === undefined ? undefined : secretsGiven(command);
  if (command !== undefined && secrets) {
    const [program = ''] = /^[\w./+-]+(?=\s)/.exec(command.trim()) ?? [];
    const left = `${likelySecrets(program).length ? '' : program} ${SUPPRESSED}`.trim();
    return { command: left, words: `! ${left}`, secrets };
  }
  if (command !== undefined)
    return { command, words: `! ${typedCommand(withoutProgramValues(text))}` };
  // Without its end, a text would be tried once for each place where the first part can be over.
  if (!text.endsWith('</bash-stderr>')) return undefined;
  const [, out, err] =
    /^<bash-stdout>([\s\S]*)<\/bash-stdout><bash-stderr>([\s\S]*)<\/bash-stderr>$/.exec(text) ?? [];
  if (out === undefined || err === undefined) return undefined;
  const said = [out === '(Bash completed with no output)' ? '' : out, err];
  return { printed: unescaped(said.filter(Boolean).join('\n')) };
}

export function readTaskNotice(text: string): {
  callId?: string;
  taskId?: string;
  result?: string;
  exitCode?: number;
  over: boolean;
} {
  const from = text.indexOf('<task-notification>');
  const body = from < 0 ? '' : text.slice(from);
  const tag = (name: string) => {
    const start = body.indexOf(`<${name}>`);
    const end = start < 0 ? -1 : body.indexOf(`</${name}>`, start);
    return end < 0 ? undefined : body.slice(start + name.length + 2, end).trim();
  };
  const summary = tag('summary') ?? '';
  const status = tag('status');
  // The words after the command's own description, which may itself name an exit code.
  const code = /exit code:? (\d{1,3})\)?\.?$/.exec(summary)?.[1];
  return {
    callId: tag('tool-use-id'),
    taskId: tag('task-id'),
    result: tag('result') && unescaped(tag('result') ?? ''),
    exitCode: code === undefined ? undefined : Number(code),
    over: status !== undefined && status !== 'running',
  };
}

/** What Claude Code puts before and behind words that were pasted. Both marks have the same id. */
const PASTE_MARK = /<pasted_content id="(\w+)">\n?|\n?<\/pasted_content id="(\w+)">/g;

/** A prompt without these marks. Those that stand inside of a paste are words of it. */
function withoutPasteMarks(text: string): string {
  const marks = [...text.matchAll(PASTE_MARK)];
  /** How many ends of each id are still to come. */
  const ends = new Map<string, number>();
  for (const [, , end] of marks) if (end) ends.set(end, (ends.get(end) ?? 0) + 1);
  let [out, from] = ['', 0];
  let open: string | undefined;
  for (const { 0: mark, 1: start = '', 2: end, index } of marks) {
    if (end) ends.set(end, (ends.get(end) ?? 0) - 1);
    if (end ? end !== open : open || !ends.get(start)) continue;
    open = end ? undefined : start;
    out += text.slice(from, index);
    from = index + mark.length;
    // Words that only the mark kept apart would become one, and a key in them would not be seen.
    if (/\S$/.test(out) && /^\S/.test(text.slice(from, from + 1))) out += '\n';
  }
  return out + text.slice(from);
}

/** The person's words in a prompt record. For a slash command, its name and what follows it. */
export function promptIn(prompt: string): string {
  const stripped = stripPromptWrappers(prompt);
  const name = /^\s*<command-name>([^<]+)<\/command-name>\s*$/.exec(stripped)?.[1];
  if (!name) return stripPromptWrappers(withoutPasteMarks(prompt));
  const args = /<command-args>([\s\S]*?)<\/command-args>/
    .exec(withoutPasteMarks(prompt))?.[1]
    ?.trim();
  return `/${name.trim().replace(/^\//, '')}${args ? ` ${args}` : ''}`;
}

/** Removes system-injected wrappers from a prompt so the developer's own words remain. */
function stripPromptWrappers(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, '')
    .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g, '')
    .trim();
}
