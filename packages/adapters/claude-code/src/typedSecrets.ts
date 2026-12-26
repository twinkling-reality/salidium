import { createRedactor } from '@salidium/core';

/*
 * Behind `!` a person runs what they would not give to an agent: `docker login -p`, or a password for
 * `sudo` out of an `echo`. The rules for secrets know a value by its own form or by the setting in
 * front of it. Here only the program knows which word it is, so nothing of such a command is kept
 * but the name of its program.
 */

/** What stands in quotes is one word, `Q`. */
const QUOTED = /\\([\s\S])|"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/g;
/** No value: a variable, or one that the rules for secrets have found. */
const NO_VALUE = /^(?:\$(?:\w+|\{\w+\})|\[[A-Z_]+#\d+\])$/;

const SECRET_NAME =
  /(?:^|[^a-z0-9])(?:pass(?:w(?:or)?d|phrase|code)?|pw|pwd|pin|otp|psk|secret(?:-string)?|token|bearer|(?:api|access|private|secret|encryption|signing|master|account|service|shared|licen[cs]e)[-_]?key)$/;
/** Whether a name says that its value is a secret, as `--apiToken` or `//registry.test/:_authToken`. */
const isSecretName = (name: string) =>
  SECRET_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase());

/** Two signs that have to stand in the same part of a command. */
type Forms = ReadonlyArray<readonly [program: RegExp, option: RegExp]>;

/** Which option, or which word, one program or one kind of program takes for a password. */
const GIVEN: Forms = [
  [/^(?:\S+ ){1,3}login /, / -p[ =]?[^ $[-]/],
  [/\b(?:sshpass|cqlsh|mongo\w*) /, / -p ?[^ $[-]/],
  [/\b(?:7z\w*|unrar|rar) /, / -h?p[^ $[]/],
  [/\b(?:zip|unzip|sqlcmd|bcp) /, / -[a-zA-Z]*P ?[^ $[-]/],
  [/\bsecurity [a-z]+-/, / -[kpPw] ?[^ $[-]/],
  [/\b(?:redis|valkey|keydb)-cli /, / -a [^ $[]/],
  [/\bopenssl /, / -(?:k|K|pass(?:in|out|word)?) (?!file:|env:|fd:|stdin)[^ $[]/],
  [/\bhtpasswd /, / -\w*b/],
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
  [/ /, / --key[ =][\w+-]{16,}(?: |$)/],
];

/** Programs that read a password from what is given to them. */
const READS =
  /^(?!\w*grep |rg |sed |awk ).*(?:\bsudo (?:-\S+ )*-\w*S\b|[ -](?:stdin|with-token)\b|-fd [0-9]|\blogin (?:-\S+ )*-(?: |$)|(?:^|[ /])(?:ch)?passwd\b|\benv add |\bkeyring set |[ :-]secrets?[ :-])/;
const PRINTS = /^(?:echo|print|printf(?: -\S+)* \S+) (?:-\S+ )*[^ $[]/;
const TEXT_IN = /<<<? ?-?[^ $[]/;

const IN_SQL = /\b(?:identified\s+by|(?:user|role)\s[^;]{1,200}?\spassword)\s+(?:\\?['"]|\$\$)/i;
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
];

const isOneOf = (forms: Forms, part: string) =>
  forms.some(([program, option]) => program.test(part) && option.test(part));

function givesInStep(parts: readonly string[]): boolean {
  let isPrinted = false;
  return parts.some((part) => {
    if ((isPrinted || TEXT_IN.test(part)) && READS.test(part)) return true;
    isPrinted ||= PRINTS.test(part);
    if (isOneOf(GIVEN, part)) return true;
    let isSet = false;
    const words = part.split(' ');
    return words.some((word, at) => {
      const [, name = '', value = words[at + 1] ?? ''] = /^([^=]*)(?:=(.*))?$/s.exec(word) ?? [];
      // `npm token create` and `gh secret set` only say of what kind the thing is.
      const isSetting = isSet && !word.includes('=') && /[^a-z]|pass/.test(name);
      isSet ||= /(?:^|:)(?:set|setx|setenv|put|config)$/.test(word);
      return (name.startsWith('-') || isSetting) && /^[^$<>[-]/.test(value) && isSecretName(name);
    });
  });
}

/** The steps of a command, each with the parts between its pipes, and those in what it runs. */
function stepsOf(command: string): string[][] {
  const quoted: string[] = [];
  const plain = command.replace(QUOTED, (_, escaped?: string, two?: string, one?: string) => {
    if (escaped !== undefined) return escaped === '\n' ? ' ' : 'Q';
    const text = two ?? one ?? '';
    quoted.push(text);
    return NO_VALUE.test(text) ? '$' : 'Q';
  });
  const steps = plain.replace(/\d?[<>]&\d?|&>/g, ' ').split(/&&|\|\||[;&\n()`]/);
  return [
    ...steps.map((step) => step.split('|').map((part) => part.trim().replace(/\s+/g, ' '))),
    ...(RUNS_WORDS.test(plain) ? quoted.flatMap(stepsOf) : []),
  ];
}

/** Whether a command gives a program a secret in a way that only this program tells apart. */
export function givesSecret(command: string): boolean {
  const { text } = createRedactor().redact(command);
  return IN_SQL.test(text) || stepsOf(text).some(givesInStep);
}

/** Whether a command prints one. */
export const showsSecret = (command: string): boolean =>
  stepsOf(command).some((parts) => parts.some((part) => isOneOf(SHOWS, part)));
