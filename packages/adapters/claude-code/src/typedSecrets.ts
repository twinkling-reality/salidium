import { isRandom, likelySecrets } from '@salidium/adapter-kit';
import { createRedactor, type Forms, inSteps, isSecretName, likelyGiven } from '@salidium/core';

/*
 * Behind `!` a person runs what they would not give to an agent: `docker login -p`, or a password for
 * `sudo` out of an `echo`. The rules for secrets know a value by its own form or by the setting in
 * front of it. Here often only the program knows which word it is, so nothing of such a command is
 * kept but the name of its program.
 */

/** The user of an address, which is a key when it has the form of one. */
const USER = /:\/\/([^\s/:@$[]{8,200})@/g;

/** Programs that print a secret, beside those that the rules for secrets know. */
const SHOWS: Forms = [
  [/\b(?:sops|gpg2?|age|openssl|ansible-vault) /, / (?:-d|--decrypt|decrypt|view|rand)(?: |$)/],
  [/\b(?:bw|rbw|lpass|gopass|chamber|keyring|secret-tool) /, / (?:get|list|show|read|lookup) /],
  [/\bgit credential /, / fill\b/],
  [/\bgh auth status /, / (?:-t|--show-token)\b/],
  [/ config /, / (?:get|--get) \S*(?:auth|password|secret|token|key)\b/i],
  [/ /, / --show-secrets\b|\b(?:credentials:show|env:decrypt|config:get)\b/],
  [/\bpwgen\b/, /^/],
  // Settings with their values, and commands that were typed before.
  [/^(?:terraform output|vercel env (?:ls|list)|supabase status|declare -p|typeset -p)\b/, /^/],
  [/^(?:history|fc)\b/, /^/],
];

/** Programs that only name or count what their words stand for. A commit message can name anything. */
const ONLY_NAMES =
  /^(?:sudo )?(?:ls|fd(?!.* -[xX])|find(?!.* -exec)|stat|wc|du|file|test|\[|basename|dirname|git)(?: |$)/;
/** The folder, and no password. */
const FOLDER = /(?:^|[(`])pwd\b|\$\{?(?:OLD)?PWD\b/g;
/** Short numbers and answers. */
const NO_SECRET = /^(?:\d{1,3}|ok|true|false|null|none)$/i;

const isOneOf = (forms: Forms, part: string) =>
  forms.some(([program, option]) => program.test(part) && option.test(part));

/** `9fceb02d0ae598e95dc970b74767f19372d61af8`, `v1.2.3-4-g9fceb02` */
const NAMES_A_COMMIT = /^[\da-f]{40}$|-g[\da-f]{7,40}$/;
/** Words that look like a secret. Those of Git are mostly the names of commits and branches. */
const likelyIn = (text: string, byGit: boolean) =>
  likelySecrets(text).filter((word) => !byGit || (isRandom(word) && !NAMES_A_COMMIT.test(word)));

/**
 * The secrets that a command gives to a program, or that stand in it for another reason. Undefined:
 * none. An empty list: there is one, and nothing that could be found again elsewhere.
 */
export function secretsGiven(command: string): string[] | undefined {
  const { text } = createRedactor().redact(command);
  const users = [...text.matchAll(USER)].flatMap(([, user = '']) => likelySecrets(user));
  const sure = [...likelyGiven(text), ...users];
  const likely = inSteps(text, (parts, typed) =>
    parts.flatMap((part) => likelyIn(typed(part), /^(?:sudo )?git /.test(part))),
  );
  if (!sure.length && !likely.length) return undefined;
  // `me:password`, and a password that is asked for twice.
  const words = sure.flatMap((one) => [one, ...one.split(/\\n|[\s:%=]+/)]);
  return [...new Set([...words, ...likely.filter(isRandom)])].filter(Boolean);
}

/** `password=Mango7river`, `Token: Mango7river` */
const VALUE_BEHIND = /([A-Za-z_][\w.-]{0,80})["']?[\s=:]{1,3}["']?(?=([^\s"']{1,200}))/g;

/** The secrets in what a command printed. Undefined: none that anything tells of. */
export function secretsShown(command: string, printed: string): string[] | undefined {
  const text = printed.trim();
  if (!text || NO_SECRET.test(text)) return undefined;
  if (inSteps(command, (parts) => parts.filter((part) => isOneOf(SHOWS, part))).length)
    return [text];
  const isOneWord = !/\s/.test(text);
  const byGit = /(?:^|[;&|(\n])[^\S\n]*(?:sudo )?git /.test(command);
  // `jq .password` says it of all that it prints.
  const names = inSteps(command, (parts, typed) =>
    parts.flatMap((part, at) => {
      // What it names is read by the next program, and a variable stands for its value.
      const isOnlyNamed = ONLY_NAMES.test(part) && at === parts.length - 1;
      const name = isOnlyNamed ? /(?<=\$\{?)[A-Za-z_]\w*/g : /[A-Za-z_][\w-]*/g;
      return typed(part).replace(FOLDER, '').match(name) ?? [];
    }),
  );
  const isNamed = names.some((name) => isSecretName(name.replace(/s$/, '')));
  const behind = [...text.matchAll(VALUE_BEHIND)].flatMap(([, name = '', value = '']) =>
    isSecretName(name) ? likelySecrets(value) : [],
  );
  if (isNamed && isOneWord) return [text, ...likelySecrets(text)];
  const likely = isNamed || isOneWord ? likelyIn(text, byGit) : [];
  if (!behind.length && !likely.length) return undefined;
  return [...behind, ...(isNamed ? likely : likely.filter(isRandom))];
}
