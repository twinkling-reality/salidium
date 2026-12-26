import { isRandom, likelySecrets } from '@salidium/adapter-kit';
import { createRedactor } from '@salidium/core';

/*
 * Behind `!` a person runs what they would not give to an agent: `docker login -p`, or a password for
 * `sudo` out of an `echo`. The rules for secrets know a value by its own form or by the setting in
 * front of it. Here often only the program knows which word it is, so nothing of such a command is
 * kept but the name of its program.
 */

/** What stands in quotes, or behind a backslash. */
const QUOTED = /\\([\s\S])|"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/g;
/** With one of these it says something else without its quotes, so a mark with its number stands there. */
const NEEDS_QUOTES = /[\s$`;|&()<>"']|^[-[]|^$/;
const MARK = /\uE000(\d+)\uE001/g;
/** No value: a variable, or one that the rules for secrets have found. */
const NO_VALUE = /^(?:\$(?:\w+|\{\w+\})|\[[A-Z_]+#\d+\])$/;

const SECRET_NAME =
  /(?:^|[^a-z0-9])(?:(?:store|key)?pass(?:w(?:or)?d|phrase|code)?|pw|pwd|pin|otp|psk|jwt|credentials?|secret(?:-string)?|token|bearer|(?:api|auth|access|private|secret|encryption|signing|master|account|service|shared|licen[cs]e)[-_]?key)$/;
/** Whether a name says that its value is a secret, as `--apiToken` or `//registry.test/:_authToken`. */
const isSecretName = (name: string) =>
  SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());

/**
 * A setting inside of a text, an address or a script: `password=`, `"password": "`, `password: '`.
 * With a blank and no quotes behind a colon it is a sentence, but in a header.
 */
const SETTING =
  /([A-Za-z_][\w.-]{0,80})\\?["']?(?:=\\?["']?|\s?(?:=>|:)\s?\\?["'])(?=([^\s"'\\$<{[(&,;|)]{1,200}))/g;
const HEADER = /(?:-H|--header)[ =]?["']?([\w-]{1,80}):\s?([^\s"'$<{[]+)/g;
/** The user of an address, which is a key when it has the form of one. */
const USER = /:\/\/([^\s/:@$[]{8,200})@/g;

/** Two signs that have to stand in the same part of a command. */
type Forms = ReadonlyArray<readonly [program: RegExp, option: RegExp]>;

/**
 * Which option, or which word, one program or one kind of program takes for a password. Each ends
 * with the first sign of it.
 */
const GIVEN: Forms = [
  [/^(?:\S+ ){1,3}(?:login|upload) /, / -p[ =]?[^ $[-]/],
  // Behind a user. `docker run -u me -p 3000:3000` gives a port.
  [/ (?:-u|--user(?:name)?)[ =]/, / -[pP][ =]?[^ $[\d-]/],
  [
    /\b(?:cargo|wandb|ngrok|bw|(?:redis|valkey|keydb)-cli) /,
    / (?:login(?: [^\s@]+@\S+)?|unlock|(?:add-)?authtoken|AUTH) [^ $[-]/,
  ],
  [/\b(?:mysqladmin|nmcli) /, / password [^ $[-]/],
  [/\bssh-keygen /, / -[NP] [^ $[-]/],
  [/\b(?:sshpass|cqlsh|mongo\w*) /, / -p ?[^ $[-]/],
  [/\b(?:7z\w*|unrar|rar) /, / -h?p[^ $[]/],
  [/\b(?:zip|unzip|sqlcmd|bcp) /, / -[a-zA-Z]*P ?[^ $[-]/],
  [/\bsecurity [a-z]+-/, / -[kpPw] ?[^ $[-]/],
  [/\b(?:redis|valkey|keydb)-cli /, / -a [^ $[]/],
  [/\bopenssl /, / -(?:k|K|pass(?:in|out|word)?) (?!file:|env:|fd:|stdin)[^ $[]/],
  [/\bhtpasswd /, / -\w*b\w*(?: \S+)* [^ $[]/],
  [/\bldap\w+ /, / -w ?[^ $[]/],
  [/\bvault login /, / login (?:-\S+ )*[^ $[-]/],
  [/\bhttps? /, / -a [^ $[]/],
  [/\bsmbclient /, / -U ?\S+%[^ $[]/],
  [/\brabbitmqctl /, / (?:add_user|change_password) \S+ [^ $[]/],
  [/\bput-parameter /, / --value[ =][^ $[]/],
  // A store of secrets.
  [/(?:^|[ :-])secrets?[ :-]/, / (?:--(?:body|value|string-value|from-literal)|-b)[ =][^ $[]/],
  [/(?:^|[ :-])secrets?[ :-](?:set|put|import) /, / \w+=[^ $[]/],
  [/ /, / --?auth[ =][^ $:]+:[^ $[]/],
  [/ /, / --key[ =](?=[\w+-]{16,}(?: |$))\S/],
];

/** Programs that read a password from what is given to them. */
const READS =
  /^(?!\w*grep |rg |sed |awk ).*(?:(?<![\w-])sudo (?:-\S+ )*-\w*S\b|[ -](?:stdin|with-token)\b|-fd [0-9]|(?<![\w-])login (?:-\S+ )*-(?: |$)|(?:^|[ /])(?:ch)?passwd\b|(?:^|[ /])kinit\b|\benv add |\bkeyring set |[ :-]secrets?[ :-])/;
/** `printf %s "$TOKEN"` prints none, but the first word of `printf` can be one. */
const PRINTS = /^(?:echo|print|printf) (?:-\S+ )*(?:%\S* )?[^ $[%]/;

const IN_SQL =
  /\b(?:identified\s+by\s|(?:user|role)\s[^;]{1,200}?\spassword\s|set\s+password\b[^;=]{0,200}=)\s*(?:password\()?(?:\\?['"]|\$\$)([^'"$\\]+)/i;
/** What stands in quotes behind one of these is a command again. */
const RUNS_WORDS = /(?:^|[ /;|&(])(?:(?:ba|da|k|z|fi)?sh|eval|ssh|su|xargs|watch) /;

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

/** What a step gives to its programs where a rule names the place. `parts`: between its pipes. */
function givenInStep(parts: readonly string[]): string[] {
  let printed = '';
  return parts.flatMap((part) => {
    const given: string[] = [];
    const [, textIn = printed] = /<<<? ?-?([^ $[].*)/.exec(part) ?? [];
    if (textIn && READS.test(part)) given.push(textIn);
    if (PRINTS.test(part)) printed = part.replace(/^\S+ (?:-\S+ )*/, '');
    for (const [program, option] of GIVEN) {
      const found = program.test(part) && option.exec(part);
      if (found) given.push(part.slice(found.index + found[0].length - 1).split(' ')[0] ?? '');
    }
    let isSet = false;
    const words = part.split(' ');
    for (const [at, word] of words.entries()) {
      const [, name = '', value = words[at + 1] ?? ''] = /^([^=]*)(?:=(.*))?$/s.exec(word) ?? [];
      // `npm token create` and `gh secret set` only say of what kind the thing is.
      const isSetting = isSet && !word.includes('=') && /[^a-z]|pass/.test(name);
      isSet ||= /(?:^|:)(?:set|setx|setenv|put|config)$/.test(word);
      if ((name.startsWith('-') || isSetting) && /^[^$<>[-]/.test(value) && isSecretName(name))
        given.push(value);
    }
    return given;
  });
}

type InStep = (parts: string[], typed: (part: string) => string) => string[];

/**
 * What `read` finds in the steps of a command, and in those of a command that it runs. Each step
 * comes as the parts between its pipes, and `typed` puts the texts in quotes back into one of them.
 */
function inSteps(command: string, read: InStep): string[] {
  const texts: string[] = [];
  const plain = command.replace(QUOTED, (_, escaped?: string, two?: string, one?: string) => {
    if (escaped === '\n') return ' ';
    const text = escaped ?? two ?? one ?? '';
    if (NO_VALUE.test(text)) return '$';
    if (!NEEDS_QUOTES.test(text)) return text;
    texts.push(text);
    return `\uE000${texts.length - 1}\uE001`;
  });
  const typed = (part: string) => part.replace(MARK, (_, at) => texts[Number(at)] ?? '');
  const steps = plain.replace(/\d?[<>]&\d?|&>/g, ' ').split(/&&|\|\||[;&\n()`]/);
  return [
    ...steps.flatMap((step) =>
      read(
        step.split('|').map((part) => part.trim().replace(/\s+/g, ' ')),
        typed,
      ),
    ),
    ...(RUNS_WORDS.test(plain) ? texts.flatMap((text) => inSteps(text, read)) : []),
  ];
}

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
  const named = [...text.matchAll(SETTING), ...text.matchAll(HEADER)].flatMap(
    ([, name = '', value = '']) => (isSecretName(name) ? [value] : []),
  );
  const users = [...text.matchAll(USER)].flatMap(([, user = '']) => likelySecrets(user));
  const inSql = IN_SQL.exec(text)?.slice(1) ?? [];
  const inPlace = inSteps(text, (parts, typed) => givenInStep(parts).map(typed));
  const sure = [...named, ...users, ...inSql, ...inPlace];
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
