import { withinSteps } from '../shell/readingSteps.ts';
import type { Redactor } from './redactText.ts';
import { isCredentialDumpCommand, isSensitivePath, SUPPRESSED } from './sensitivePaths.ts';
import { touchesSensitiveText, withoutSensitiveWrites } from './sensitiveWrites.ts';
import { withoutWrittenValues } from './writtenValues.ts';

/*
 * Claude Code writes into its record, in the person's place, that a command in the background ended
 * and what a person typed after `!`, with its output. Versions up to 0.9.0 stored each as a request.
 */

const ESCAPED = { apos: "'", lt: '<', gt: '>', quot: '"', amp: '&' };
const unescaped = (text: string) =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: keyof typeof ESCAPED) => ESCAPED[name]);

const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const TYPED = /(<bash-input>)([\s\S]*?)(<\/bash-input>|$)/g;
const IN_BACKGROUND =
  /(<summary>Background command ")([\s\S]*?)(?=" (?:completed|failed|was)|<\/summary>|$)/g;
const PRINTED = /(<bash-std(?:out|err)>)([\s\S]*?)(?=<\/bash-std(?:out|err)>|$)/g;

/** Whether a text is only what the program wrote about a typed command, maybe without its end. */
function isTyped(text: string): boolean {
  if (!/^\s*<bash-(?:input|stdout|stderr)>/.test(text)) return false;
  const end = text.lastIndexOf('</bash-');
  return end < 0 || /^<\/bash-(?:input|stdout|stderr)>\s*$/.test(text.slice(end));
}

/** The command that was typed after `!`, if this text is the record of one. */
export function typedCommand(text: string): string | undefined {
  if (!isTyped(text)) return undefined;
  const [, , typed] = [...text.matchAll(TYPED)][0] ?? [];
  return typed === undefined ? undefined : unescaped(typed);
}

/** What hides the secrets of an output, and those of a command as it is stored. */
interface Hiding {
  redact: Redactor['redact'];
  stored: (command: string) => string;
}

function withoutTypedValues(text: string, before: string | undefined, hiding?: Hiding): string {
  const command = typedCommand(text) ?? before;
  return text
    .replace(TYPED, (whole, tag: string, typed: string, end: string) => {
      const left = withoutSensitiveWrites(typed);
      if (left !== typed) return `${tag}${left}${end}`;
      const plain = unescaped(typed);
      // One that was cut, as in a title, no longer says where it writes.
      if (end === '' || withoutSensitiveWrites(plain) !== plain) return `${tag}${SUPPRESSED}${end}`;
      const kept = hiding?.stored(plain) ?? plain;
      return kept === plain ? whole : `${tag}${escaped(kept)}${end}`;
    })
    .replace(PRINTED, (whole, tag: string, output: string) => {
      if (output.trim() === '') return whole;
      if (command === undefined || isCredentialDumpCommand(command)) return `${tag}${SUPPRESSED}`;
      // A program prints a value in its own way, and Claude Code escapes that once more.
      const plain = unescaped(output);
      const left = withoutWrittenValues(command, plain, hiding?.redact) ?? SUPPRESSED;
      return left === plain ? whole : `${tag}${escaped(left)}`;
    });
}

/**
 * A request without what the program wrote there about a sensitive file. `before` is the command
 * that was typed just before it. Where nobody knows which one printed an output, none of it stays.
 * What `hiding` finds goes too, since nothing would know it again behind this.
 */
export function withoutProgramValues(prompt: string, before?: string, hiding?: Hiding): string {
  try {
    return withinSteps(prompt.length, () => withoutValuesOf(prompt, before, hiding));
  } catch {
    // None of its commands can be read.
    return prompt
      .replace(TYPED, `$1${SUPPRESSED}$3`)
      .replace(PRINTED, `$1${SUPPRESSED}`)
      .replace(IN_BACKGROUND, `$1${SUPPRESSED}`);
  }
}

function withoutValuesOf(
  prompt: string,
  before: string | undefined,
  hiding: Hiding | undefined,
): string {
  if (isTyped(prompt)) return withoutTypedValues(prompt, before, hiding);
  return prompt.replace(IN_BACKGROUND, (whole, start: string, said: string) => {
    const command = unescaped(said);
    if (withoutSensitiveWrites(command) !== command) return `${start}${SUPPRESSED}`;
    const kept = hiding?.stored(command) ?? command;
    return kept === command ? whole : start + escaped(kept);
  });
}

/** A notice, whose text names a command that a person ran in OpenCode, with that as it is stored. */
export const withoutTypedCommand = (
  { notificationType, message }: { notificationType?: string; message: string },
  stored: Hiding['stored'],
): string =>
  notificationType === 'person-shell'
    ? message.replace(
        /^(The person ran a command: )([\s\S]*)(?= \([^()]*\)$)/,
        (_, start: string, command: string) => start + stored(command),
      )
    : message;

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: unknown } | null)?.text ?? '').join('\n')
      : '';

type Line = {
  payload?: { content?: unknown; parsed_cmd?: unknown };
  message?: { content?: unknown };
  attachment?: { prompt?: unknown };
  content?: unknown;
  toolUseResult?: { bashEditDiff?: unknown } | string;
};

function lineOf(line: string | undefined): Line {
  if (!line || !/<bash-|<summary>|"bashEditDiff"|<user_shell_command>|"parsed_cmd"/.test(line))
    return {};
  try {
    return (JSON.parse(line) as Line | null) ?? {};
  } catch {
    return {};
  }
}

/** The text that a line of Claude Code's record holds in the person's place. */
const promptOf = ({ message, attachment, content }: Line): string =>
  textOf(message?.content) || textOf(attachment?.prompt) || textOf(content);

/** The command that a person typed after `!` in Codex, which stands there with what it printed. */
const typedInCodex = ({ payload }: Line): string | undefined =>
  /^\s*<user_shell_command>\s*<command>([\s\S]*?)<\/command>/.exec(textOf(payload?.content))?.[1];

/** The commands that the text of an original line names, each as it is written there. */
export function commandsNamedIn(line: string): string[] {
  const record = lineOf(line);
  const text = promptOf(record);
  const named = [TYPED, IN_BACKGROUND].flatMap((form) =>
    [...text.matchAll(form)].map(([, , command = '']) => command),
  );
  const parsed = Array.isArray(record.payload?.parsed_cmd)
    ? record.payload.parsed_cmd.flatMap((entry) => {
        const cmd = (entry as { cmd?: unknown } | null)?.cmd;
        return typeof cmd === 'string' && cmd ? [cmd] : [];
      })
    : [];
  return [...named, typedInCodex(record) ?? '', ...parsed].filter(Boolean);
}

/** The files that a command changed, as Claude Code notes them with their lines. */
function changedBy({ toolUseResult }: Line): string[] {
  const { bashEditDiff } = Object(toolUseResult) as { bashEditDiff?: unknown };
  return Object.values(Object(bashEditDiff) as object)
    .flat()
    .map((file) => (file as { filePath?: unknown } | null)?.filePath ?? file)
    .filter((file) => typeof file === 'string');
}

/**
 * Whether an original line holds what a command did with a sensitive file and no stored event says it:
 * the lines that it changed there, the notice of its end, or what a person typed after `!` and what
 * that printed. `before` is the line before it, which names the command of such an output.
 */
export function recordsSensitiveCommand(line: string, before?: string): boolean {
  const record = lineOf(line);
  if (changedBy(record).some(isSensitivePath)) return true;
  const typed = typedInCodex(record);
  if (typed !== undefined && touchesSensitiveText(typed.trim())) return true;
  const text = promptOf(record);
  if (text === '') return false;
  return withoutProgramValues(text, typedCommand(promptOf(lineOf(before)))) !== text;
}
