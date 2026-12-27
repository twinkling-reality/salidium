/*
 * A command can give a program a password as a word of its own: `docker login -p`, or an `echo` for
 * `sudo`. The rules for secrets know a value by its form or by the setting in front of it. Here often
 * only the program knows which word it is, so the programs are named here, and nowhere else.
 */

const SECRET_NAME =
  /(?:^|[^a-z0-9])(?:(?:store|key)?pass(?:w(?:or)?d|phrase|code)?|pw|pwd|pin|otp|psk|jwt|credentials?|secret(?:-string)?|token|bearer|(?:api|auth|access|private|secret|encryption|signing|master|account|service|shared|licen[cs]e)[-_]?key)$/;
/** Whether a name says that its value is a secret, as `--apiToken` or `//registry.test/:_authToken`. */
export const isSecretName = (name: string): boolean =>
  SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());

/** Two signs that have to stand in the same part of a command. */
export type Forms = ReadonlyArray<readonly [program: RegExp, option: RegExp]>;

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

/**
 * A setting inside of a text, an address or a script: `password=`, `"password": "`, `password: '`.
 * With a blank and no quotes behind a colon it is a sentence, but in a header.
 */
const SETTING =
  /([A-Za-z_][\w.-]{0,80})\\?["']?(?:=\\?["']?|\s?(?:=>|:)\s?\\?["'])(?=([^\s"'\\$<{[(&,;|)]{1,200}))/g;
const HEADER = /(?:-H|--header)[ =]?["']?([\w-]{1,80}):\s?([^\s"'$<{[]+)/g;

/** What stands in quotes, or behind a backslash. */
const QUOTED = /\\([\s\S])|"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/g;
/** With one of these it says something else without its quotes, so a mark with its number stands there. */
const NEEDS_QUOTES = /[\s$`;|&()<>"']|^[-[]|^$/;
const MARK = /\uE000(\d+)\uE001/g;
/** No value: a variable, or one that the rules for secrets have found. */
const NO_VALUE = /^(?:\$(?:\w+|\{\w+\})|\[[A-Z_]+#\d+\])$/;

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
export function inSteps(command: string, read: InStep): string[] {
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

/**
 * The secrets that a command names as such, or gives to a program that takes one there. For a
 * command that a person typed: of it nothing but its program is kept, so a guess is enough.
 */
export function likelyGiven(command: string): string[] {
  const named = [...command.matchAll(SETTING), ...command.matchAll(HEADER)].flatMap(
    ([, name = '', value = '']) => (isSecretName(name) ? [value] : []),
  );
  const inSql = IN_SQL.exec(command)?.slice(1) ?? [];
  return [...named, ...inSql, ...inSteps(command, (parts, typed) => givenInStep(parts).map(typed))];
}
