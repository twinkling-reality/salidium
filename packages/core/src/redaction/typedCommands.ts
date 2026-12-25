import { isCredentialDumpCommand, SUPPRESSED } from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';
import { withoutWrittenValues } from './writtenValues.ts';

/*
 * Claude Code writes into its record, in the person's place, that a command in the background ended
 * and what a person typed after `!`, with its output. Versions up to 0.9.0 stored each as a request.
 */

const ESCAPED = { apos: "'", lt: '<', gt: '>', quot: '"', amp: '&' };
const unescaped = (text: string) =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: keyof typeof ESCAPED) => ESCAPED[name]);

const TYPED = /(<bash-input>)([\s\S]*?)(<\/bash-input>|$)/g;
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

function withoutTypedValues(text: string, before: string | undefined): string {
  const command = typedCommand(text) ?? before;
  return text
    .replace(TYPED, (whole, tag: string, typed: string, end: string) => {
      const left = withoutSensitiveWrites(typed);
      if (left !== typed) return `${tag}${left}${end}`;
      const plain = unescaped(typed);
      // One that was cut, as in a title, no longer says where it writes.
      const isKnown = end !== '' && withoutSensitiveWrites(plain) === plain;
      return isKnown ? whole : `${tag}${SUPPRESSED}${end}`;
    })
    .replace(PRINTED, (whole, tag: string, output: string) => {
      if (output.trim() === '') return whole;
      if (command === undefined || isCredentialDumpCommand(command)) return `${tag}${SUPPRESSED}`;
      return `${tag}${withoutWrittenValues(command, output) ?? SUPPRESSED}`;
    });
}

/**
 * A request without what the program wrote there about a sensitive file. `before` is the command
 * that was typed just before it. Where nobody knows which one printed an output, none of it stays.
 */
export function withoutProgramValues(prompt: string, before?: string): string {
  if (isTyped(prompt)) return withoutTypedValues(prompt, before);
  return prompt.replace(
    /(<summary>Background command ")([\s\S]*?)(?=" (?:completed|failed|was)|<\/summary>|$)/g,
    (whole, start: string, said: string) => {
      const command = unescaped(said);
      return withoutSensitiveWrites(command) === command ? whole : `${start}${SUPPRESSED}`;
    },
  );
}

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: unknown } | null)?.text ?? '').join('\n')
      : '';

/** The text that a line of Claude Code's record holds in the person's place. */
function promptOfRecord(line: string | undefined): string {
  if (!line || !/<bash-|<summary>/.test(line)) return '';
  try {
    const record = JSON.parse(line) as {
      message?: { content?: unknown };
      attachment?: { prompt?: unknown };
      content?: unknown;
    };
    return (
      textOf(record.message?.content) || textOf(record.attachment?.prompt) || textOf(record.content)
    );
  } catch {
    return '';
  }
}

/**
 * Whether an original line holds such a text about a sensitive file. No event is stored for what a
 * person typed after `!`, so nothing else says it. `before` is the line before it.
 */
export function recordsSensitiveCommand(line: string, before?: string): boolean {
  const text = promptOfRecord(line);
  return text !== '' && withoutProgramValues(text, typedCommand(promptOfRecord(before))) !== text;
}
