import { type Node, nodesOf, readShell } from '../shell/readShell.ts';
import { invocation } from './sensitivePaths.ts';

/*
 * A command can give a program a password as a word of its own: `docker login -p`, or an `echo` for
 * `sudo`. The rules for secrets know a value by its form or by the setting in front of it. Here often
 * only the program knows which word it is, so the programs are named here, and nowhere else.
 *
 * Of a command that a person typed nothing but its program is kept, so there a guess is enough
 * (`likelyGiven`). Of one that the agent ran only the value goes, and it has to be the right word
 * (`givenIn`).
 */

const SECRET_NAME =
  /(?:^|[^a-z0-9])(?:(?:src|dest|trust|new|old)?(?:store|key)?pass(?:w(?:or)?d|phrase|code)?|pw|pwd|pin|otp|psk|jwt|credentials?|secret(?:-string)?|token|bearer|(?:api|auth|access|private|secret|encryption|signing|master|account|service|shared|licen[cs]e)[-_]?key)$/;
/** `--apiToken` as `--api-token`. */
export const inParts = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
/** Whether a name says that its value is a secret, as `--apiToken` or `//registry.test/:_authToken`. */
export const isSecretName = (name: string): boolean => SECRET_NAME.test(inParts(name));

/** Two signs that have to stand in the same part of a command. */
export type Forms = ReadonlyArray<readonly [program: RegExp, option: RegExp]>;

/**
 * Which option, or which word, one program or one kind of program takes for a password. Each ends
 * with the first sign of it. A command of the agent has to begin with that program. `surely`: how it
 * has to begin where the first sign fits any program, or `false` where the form is only a guess.
 */
const GIVEN: ReadonlyArray<readonly [program: RegExp, option: RegExp, surely?: RegExp | false]> = [
  [
    /^(?:\S+ )+(?:login|upload|create) /,
    / -p[ =]?[^ $[-]/,
    /^(?:docker|podman|nerdctl|buildah|skopeo|helm|oras|crane|az|oc|cf|ibmcloud) (?:(?:registry|auth|acr) |(?:--(?:context|config|host|tlscacert|tlscert|tlskey|log-level)|-[HcLl]) \S+ |-(?!(?:-(?:context|config|host|tlscacert|tlscert|tlskey|log-level)|[HcLl]) )\S+ )*login |^(?:python\S* -m )?twine upload |^az sql (?:server|vm|mi) create /,
  ],
  // Behind a user. `docker run -u me -p 3000:3000` gives a port.
  [/ (?:-u|--user(?:name)?)[ =]/, / -[pP][ =]?[^ $[\d-]/, false],
  [
    /\bcargo /,
    / login (?:--registry \S+ |(?!--registry )-\S+ )*[^ $[-]/,
    /^cargo (?:[+-](?!Z )\S+ |-Z \S+ )*login /,
  ],
  [
    /\bwandb /,
    / login (?:--(?:host|verify) \S+ |-(?!--(?:host|verify) )\S+ )*[^ $[-]/,
    /^wandb login /,
  ],
  [/\bngrok /, / (?:add-)?authtoken (?:-\S+ )*[^ $[-]/, /^ngrok (?:config )?(?:add-)?authtoken /],
  [
    /\bbw /,
    / unlock (?:--(?:passwordenv|passwordfile|session) \S+ |-(?!--(?:passwordenv|passwordfile|session) )\S+ )*[^ $[-]/,
    /^bw unlock /,
  ],
  [
    /\b(?:redis|valkey|keydb)-cli /,
    /^(?:redis|valkey|keydb)-cli (?:-(?:[hpnrius] \S+|-(?:user|pass) \S+|(?!(?:[hpnrius]|-(?:user|pass)) )\S+) )*auth(?: \S+(?= \S)|(?! \S+ \S)) [^ $[-]/i,
  ],
  [/\b(?:redis|valkey|keydb)-cli /, / --pass[ =][^ $[]/],
  [/\b(?:mysqladmin|mariadb-?admin|nmcli) /, / password [^ $[-]/],
  [
    /\b(?:mysql(?:dump|import|admin|show|check)?|mariadb(?:-?(?:dump|import|admin|show|check))?) /,
    / -p[^ $[-]/,
  ],
  [/\bssh-keygen /, / -[NP] [^ $[-]/],
  // What stands behind its options is another command: `sshpass -e ssh -p 2222 db.test`.
  [/\bsshpass /, /(?<=\bsshpass(?: -v| -d ?\d+| -P ?[^ -]\S*)*) -p ?[^ $[-]/],
  // `snowsql -p` and `mongod -p` give a port.
  [
    /\b(?:cqlsh|mongo\w*|snowsql|cypher-shell|rabbitmqadmin) /,
    / -p ?[^ $[-]/,
    /^(?:cqlsh|mongo(?![ds] )\w*|cypher-shell|rabbitmqadmin) /,
  ],
  [/\b(?:7z\w*|unrar|rar) /, / -h?p[^ $[-]/],
  [/\b(?:zip|unzip|sqlcmd|bcp|mosquitto_\w+) /, / -[a-zA-Z]*P ?[^ $[-]/],
  // The options of `security` mean something else in each of its commands.
  [/\bsecurity [a-z]+-/, / -[kpPw] ?[^ $[-]/, false],
  [/\bsecurity (?:unlock|create|set)-/, / -[kp] ?[^ $[-]/],
  [/\bsecurity add-/, / -w ?[^ $[-]/],
  [/\bsecurity import /, / -P ?[^ $[-]/],
  [/\b(?:redis|valkey|keydb)-cli /, / -a [^ $[]/],
  [/\bcurl /, / (?:-[a-zA-Z]*[uU]|--(?:proxy-)?user)[ =]?[^ :]+:[^ $[]/],
  [
    /\bopenssl /,
    / -(?:k|K|hmac|pass(?:in|out|word)?) (?:pass:|(?!pass:|file:|env:|fd:|stdin))[^ $[]/,
  ],
  // The last word, where `-b` stands somewhere before it.
  [/\bhtpasswd /, / [^ $[-](?=\S* ?$)(?<= -[a-zA-Z]*b\w* .*)/],
  [/\bapksigner /, / --(?:ks|key)-pass pass:[^ $[]/],
  [/\bldap\w+ /, / -w ?[^ $[]/],
  [
    /\bvault login /,
    / login (?:-(?:method|path|namespace|ns|mfa|address|ca-cert|ca-path|client-cert|client-key|tls-server-name|format|header|field) \S+ |-(?!(?:method|path|namespace|ns|mfa|address|ca-cert|ca-path|client-cert|client-key|tls-server-name|format|header|field) )\S+ )*(?:token=|(?!\w+=))[^ $[-]/,
  ],
  [/\bhttps? /, / -a (?:[^ :]+:|(?![^ ]*:))[^ $[]/],
  [/\bsmbclient /, / -U ?\S+%[^ $[]/],
  [/\brabbitmqctl /, / (?:add_user|change_password) \S+ [^ $[]/],
  [/\bput-parameter /, / --value[ =][^ $[]/, /^aws .* --type[ =]SecureString /],
  // A store of secrets.
  [
    /(?:^|[ :-])secrets?(?:[ :-](?:set|put|add|create|update|import|generic|opaque|tls)\b)|secretsmanager (?:create-secret|put-secret-value|update-secret)\b/,
    / (?:--(?:body|value|string-value|secret-string|from-literal[ =][^ =]+)|-b)[ =][^ $[]/,
    /^(?:[\w-]+ )(?:[\w:]+[ -]){0,3}?(?:secrets?(?:[ :-](?:set|put|add|create|update|import|generic|opaque|tls)\b)|secretsmanager (?:create-secret|put-secret-value|update-secret)\b)/,
  ],
  [
    /(?:^|[ :-])secrets?[ :-](?:set|put|import) /,
    / \w+=[^ $[]/,
    /^(?:fly|flyctl|doppler|infisical|chamber|heroku|railway|render|vercel|netlify|pulumi|gh|glab|vault|op|bw|bws) (?:[\w:]+[ -]){0,2}secrets?[ :](?:set|put|import) /,
  ],
  [/ /, / --?auth[ =][^ $:]+:[^ $[]/, false],
  [/ /, / --key[ =](?=[\w+-]{16,}(?: |$))\S/, false],
];
/** The same for a command that begins with its program, and every place in it. */
const SURE = GIVEN.flatMap(([program, option, surely]) => {
  if (surely === false) return [];
  const isMeant = (line: string) =>
    surely ? program.test(line) && surely.test(line) : program.exec(line)?.index === 0;
  return [{ isMeant, option: new RegExp(option.source, `${option.flags.replace('g', '')}g`) }];
});

/** Programs that read a password from what is given to them. */
const READS =
  /^(?!\w*grep |rg |sed |awk ).*(?:(?<![\w-])sudo (?:-\S+ )*-\w*S\b|[ -](?:stdin|with-token)\b|-fd [0-9]|(?<![\w-])login (?:-\S+ )*-(?: |$)|(?:^|[ /])(?:ch)?passwd\b|(?:^|[ /])kinit\b|\benv add |\bkeyring set |[ :-]secrets?[ :-])/;
/** The same, where nothing else can be meant, and which part of what they read is the password. */
const READ_SURELY: ReadonlyArray<readonly [program: RegExp, value: RegExp]> = [
  [
    /^(?:[^\s=]+=\S* )*sudo (?:-[ugCDRTUhprt] \S+ |--(?:user|group|prompt|host|chdir|chroot|role|type|other-user|close-from|command-timeout)(?:=\S+| \S+) |-[AbEeHikKlnPvVB]+ |--(?!stdin\b)[a-z-]+(?:=\S+)? )*(?:-[A-Za-z]*S[A-Za-z]*|--stdin)(?: |$)/,
    /^[^\n]+/g,
  ],
  [/^(?:passwd|kinit) /, /[^\n]+/g],
  [/^chpasswd /, /(?<=^[^:\n]+:)[^\n]+/gm],
  [/^[\w-]+ (?:[\w:]+ ){0,2}secrets?[ :]import /, /(?<=^(?:export )?\w+=)[^\n]+/gm],
  [
    /^[\w-]+ (?:.* )?(?:--?(?:password|passphrase|token|secret|api-key)-(?:stdin|fd[ =]0)|--with-(?:token|api-key)|-pass(?:in)? stdin|(?:vercel|netlify) env add|login (?:-\S+ )*-) |^(?:vercel|netlify) env add |^keyring set |^[\w-]+ (?:[\w:]+ ){0,2}secrets?[ :](?:set|put|create) /,
    /\S(?:[\s\S]*\S)?/g,
  ],
];
/** `printf %s "$TOKEN"` prints none, but the first word of `printf` can be one. */
const PRINTS = /^(?:echo|print|printf) (?:-\S+ )*(?:%\S* )?[^ $[%]/;

const IN_SQL =
  /\b(?:identified(?:\s+with\s+\w+)?\s+by\s|(?:create|alter)\s+(?:user|role|login)\s[^;]{1,200}?\spassword\s*(?:=\s*)?|(?:user|role)\s[^;]{1,200}?\spassword\s|(?:set\s+password|authentication_string)\b[^;=]{0,200}=)\s*(?:password\()?\s*N?(?:\\?['"]|\$\$)([^'"$\\]+)/i;
const ALL_IN_SQL = new RegExp(IN_SQL, 'gi');
const READS_SQL =
  /^(?:psql|pgcli|mysql|mycli|mariadb|sqlcmd|sqlplus|cockroach|clickhouse\S*|snowsql|cqlsh|duckdb|sqlite3?)$/;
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

/** A secret in a command, and where it stands there. */
export interface Given {
  start: number;
  end: number;
  secret: string;
}

/** Whether a word is a secret, behind this name or, without one, where a program takes a password. */
export type Judge = (value: string, name?: string) => boolean;

/** Stands for a blank in a word, and for a `$` or a `[` in quotes, which begin no variable there. */
const LETTER = '\uE000';

/** A text of a command as its program gets it, with a variable still written as one. */
interface Told {
  text: string;
  /** The same, letter for letter, to look for options in it. */
  shown: string;
  /** Where a letter of it stands in the whole command. */
  at: (letter: number) => number;
  /** Whether `printf` already printed `:` before this argument on the same line. */
  afterColon?: boolean;
}

/** One word without its quotes. */
function wordOf(raw: string, at: (place: number) => number): Told {
  const places: number[] = [];
  let text = '';
  let shown = '';
  let quote = '';
  const add = (place: number, isPlain: boolean) => {
    const sign = raw[place] ?? '';
    text += sign;
    if (sign === '`' && quote !== "'") shown += '$';
    else
      shown +=
        /\s/.test(sign) || (!isPlain && (/[$[]/.test(sign) || (sign === '-' && text.length === 1)))
          ? LETTER
          : sign;
    places.push(place);
  };
  for (let place = 0; place < raw.length; place++) {
    const sign = raw[place];
    const next = raw[place + 1] ?? '';
    if (sign === quote) quote = '';
    else if (!quote && (sign === '"' || sign === "'")) quote = sign;
    else if (!quote && sign === '$' && /["']/.test(next)) continue;
    else if (sign === '\\' && (quote === '"' ? /[$`"\\\n]/.test(next) : !quote)) {
      place++;
      if (next !== '\n') add(place, false);
    } else add(place, sign === '$' ? quote !== "'" : !quote);
  }
  return { text, shown, at: (letter) => at(places[letter] ?? 0) };
}

/** The raw shell word starting at `start` (for quoted herestrings). */
function rawWordFrom(text: string, start: number): string {
  let quote = '';
  let i = start;
  while (i < text.length) {
    const ch = text[i] ?? '';
    const next = text[i + 1] ?? '';
    if (ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else if (ch === '\\' && (quote === '"' ? /[$`"\\\n]/.test(next) : quote !== "'")) {
      i += 2;
      continue;
    } else if (!quote && /[\s|&;()<>\n]/.test(ch)) break;
    i++;
  }
  return text.slice(start, i);
}

/** A script in a script in a script is read, and no more of them. */
const MAX_NESTED = 4;
/** What they get in quotes is a command again. */
const RUNS_SCRIPT = /^(?:(?:ba|da|k|z|fi|a)?sh|eval|autossh|mosh|su|runuser|xargs|watch|env)$/;
const SHELL = /^(?:(?:ba|da|k|z|fi|a)?sh)$/;
const SU = /^(?:su|runuser)$/;
/** They forward `--` options to the program they run. */
const PASSES_ARGS =
  /^(?:npm|pnpm|yarn|bun|cargo|deno|npx|bunx|pnpx|dlx|docker|podman|nerdctl|kubectl|oc|uv|poetry|pipenv|dotnet|go|gradle|mvn|ruby|bundle|python\S*|node|tsx|ts-node|vitest|jest|playwright|cypress|mocha|make|just|task|turbo|nx) /;
/** They look for words, print them or write them down, and take no password. */
const SAYS =
  /^(?:\w*grep|rg|ag|ack|sed|sd|perl|\w*awk|jq|echo|print|printf|test|\[\[?|git (?!config )\S+) /;
/** Here `--password` alone asks the person, and the next word is a database. */
const ASKS =
  /^(?:mysql\w*|mariadb\S*|psql|pg_\w+|pgcli|pgbench|vacuumdb|reindexdb|clusterdb|(?:create|drop)(?:db|user)) /;
/** `TOKEN=x`, and what can stand beside it in front of the program. */
const SETS_VARIABLE =
  /^(?:[A-Za-z_]\w*\+?=.*|-.*|sudo|env|command|exec|export|declare|typeset|local|readonly)$/s;
/** What stands before these goes on to the next program. */
const PASSES_ON = /^(?:tr|cat|tee|base64|head|tail|cut|rev|sed)$/;
const ANSWERS = /^(?:y|yes|n|no)$/i;

/**
 * The secrets that a command of the agent gives to a program as a word of their own, or lets one read,
 * each with its place. Everything else of the command stays, so only what surely is one counts.
 */
export function givenIn(command: string, isSecret: Judge): Given[] {
  const given: Given[] = [];
  const give = ({ text, shown, at }: Told, from: number, to = text.length, name?: string) => {
    const secret = text.slice(from, to);
    // A variable, or a value that was hidden before.
    if (!secret || /[$[]/.test(shown[from] ?? '') || !isSecret(secret, name)) return;
    given.push({ start: at(from), end: at(to - 1) + 1, secret });
  };

  /** What the forms find. `line`: the words as one text, behind the bare name of their program. */
  const byForms = (words: Told[], line: string) => {
    const shown = line.split(' ');
    for (const { isMeant, option } of SURE) {
      if (!isMeant(line)) continue;
      let nth = 0;
      let begins = 0;
      for (const found of line.matchAll(option)) {
        const place = found.index + found[0].length - 1;
        while (place > begins + (shown[nth]?.length ?? 0)) {
          begins += (shown[nth]?.length ?? 0) + 1;
          nth++;
        }
        const word = words[nth];
        if (word) give(word, place - begins);
      }
    }
  };

  /** The values behind a name: `--password X`, `--password=X`, `config set shop.token X`. */
  const byNames = (words: Told[], own: number, asks: boolean, forwards: boolean) => {
    let isSet = false;
    let hasOptions = true;
    let isBefore = true;
    for (const [i, word] of words.entries()) {
      const { shown } = word;
      // Of a setting in front of the program the rules for secrets decide.
      isBefore &&= SETS_VARIABLE.test(shown);
      if (isBefore) continue;
      for (const form of [/^([\w.:/-]+)=/, /^--?[\w-]+=([\w.:/-]+)=/]) {
        const [all = '', name] = form.exec(shown) ?? [];
        if (all) give(word, all.length, undefined, name);
      }
      if (i === own) hasOptions = true;
      const isOption = hasOptions && !asks && /^--?\w[\w.-]*$/.test(shown);
      const isSetting = isSet && /^[^-=]*$/.test(shown) && /[^a-z]|pass/.test(shown);
      const next = words[i + 1];
      if (next && !next.shown.startsWith('-')) {
        // `--auth me:X`. Its name does not say it, so one word stays: `--auth oauth:github`.
        const [user = ''] =
          (!/^-+no-/.test(shown) &&
            /^--?(?:\w+-)?auth$/.test(shown) &&
            /^[^:]+:/.exec(next.shown)) ||
          [];
        if (isOption && user) give(next, user.length, undefined, 'auth-key');
        else if (isOption || isSetting) give(next, 0, undefined, shown);
      }
      if (shown === '--' && !forwards) hasOptions = false;
      isSet ||= /(?:^|:)(?:set|setx|setenv|put|config)$/.test(shown);
    }
  };

  /** One program with what it is given to read. */
  const readStep = (words: Told[], input: Told[], depth: number) => {
    const run = invocation(words.map(({ text }) => text));
    // Of `docker run -e PASSWORD=X postgres` nobody knows the program.
    const { executable = '', args = [], script } = run ?? {};
    const own = words.length - args.length - (run ? 1 : 0);
    const lineOf = (program: string, from: number) =>
      [program, ...words.slice(from + 1).map(({ shown }) => shown || LETTER), ''].join(' ');
    const line = lineOf(executable, own);
    const whole = words.map(({ shown }) => shown || LETTER).join(' ');
    if (!SAYS.test(line)) {
      byForms(words.slice(own), line);
      byNames(words, own, ASKS.test(line), PASSES_ARGS.test(line) || PASSES_ARGS.test(`${whole} `));
    }
    // It stands before the program that it helps.
    const helper = words.findIndex(({ text }) => /(?:^|\/)sshpass$/.test(text));
    if (helper >= 0 && helper < own) byForms(words.slice(helper), lineOf('sshpass', helper));

    const isChpasswd = /^chpasswd /.test(line);
    for (const [reads, value] of READ_SURELY)
      if (reads.test(line) || reads.test(whole))
        // `printf` and `echo -e` write the end of a line as two signs.
        for (const told of input) {
          if (isChpasswd && told.afterColon) {
            give(told, 0, told.text.length);
            continue;
          }
          for (const { index, 0: one } of told.text.replace(/\\[nr]/g, '\n\n').matchAll(value))
            if (!ANSWERS.test(one)) give(told, index, index + one.length);
        }
    if (READS_SQL.test(executable))
      for (const told of [...words.slice(own), ...input])
        for (const { index, 0: all, 1: value = '' } of told.text.matchAll(ALL_IN_SQL))
          give(told, index + all.length - value.length, index + all.length);

    if (depth === MAX_NESTED || (script === undefined && !RUNS_SCRIPT.test(executable))) return;
    const afterOwn = words.slice(own + 1);
    const { scripts, readsInput } = scriptTargets(executable, afterOwn);
    for (const { text, at } of [...scripts, ...(readsInput ? input : [])])
      readScript(text, at, depth + 1);
    // `ssh db.test mysqladmin password X`: its last words are what runs there.
    let left = (script ?? '').length + 1;
    let from = words.length;
    while (left > 0 && from > own + 1) left -= (words[--from]?.text.length ?? 0) + 1;
    if (left === 0 && script) readStep(words.slice(from), input, depth + 1);
  };

  const readScript = (text: string, at: (place: number) => number, depth: number) => {
    const read = (raw: string, place: number, to: (place: number) => Told): Told =>
      // In backquotes a place can be a little too small.
      text.startsWith(raw, place) ? to(place) : { text: '', shown: '', at };
    const wordsOf = ({ words }: Node) =>
      words.map(({ raw, place }) =>
        read(raw, place, () => wordOf(raw, (letter) => at(place + letter))),
      );
    /** What each program of a pipe gets from the ones before it. */
    const piped = new Map<Node, Told[]>();
    for (const node of nodesOf(readShell(text))) {
      if (node.kind === 'pipe') {
        let printed: Told[] = [];
        for (const { items } of node.parts)
          for (const { node: part } of items) {
            piped.set(part, printed);
            const words = part.kind === 'step' ? wordsOf(part) : [];
            if (!PASSES_ON.test(words[0]?.text ?? '')) printed = printedBy(words);
          }
      }
      if (node.kind !== 'step') continue;
      const documents = node.documents.map((one) => {
        if (
          text[one.place] === "'" ||
          text[one.place] === '"' ||
          !text.startsWith(one.text, one.place)
        ) {
          const raw = rawWordFrom(text, one.place);
          const word = wordOf(raw, (letter) => at(one.place + letter));
          if (word.text === one.text) return word;
        }
        const place = text.startsWith(one.text, one.place) ? one.place : one.place + 1;
        const shown = one.isFilled ? one.text : one.text.replace(/[$[]/g, LETTER);
        const all = { text: one.text, shown, at: (letter: number) => at(place + letter) };
        return read(one.text, place, () => all);
      });
      readStep(wordsOf(node), [...documents, ...(piped.get(node) ?? [])], depth);
    }
  };
  readScript(command, (place) => place, 0);
  return given;
}

/** Which arguments (and whether stdin) hold nested commands for a runner. */
function scriptTargets(executable: string, args: Told[]): { scripts: Told[]; readsInput: boolean } {
  if (SHELL.test(executable)) {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]?.text ?? '';
      if (flag === '--') return { scripts: [], readsInput: i + 1 >= args.length };
      if (flag === '-' || (!flag.startsWith('-') && !/^\+[a-zA-Z]+$/.test(flag)))
        return { scripts: [], readsInput: flag === '-' };
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag)) {
        const next = args[i + 1];
        return { scripts: next && /\s/.test(next.text) ? [next] : [], readsInput: false };
      }
      if (/^[-+][a-zA-Z]*[oO]$/.test(flag) || flag === '--rcfile' || flag === '--init-file') i++;
    }
    return { scripts: [], readsInput: true };
  }
  if (SU.test(executable)) {
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]?.text ?? '';
      if (flag === '--') break;
      if (flag === '-c' || flag === '--command') {
        const next = args[i + 1];
        return { scripts: next && /\s/.test(next.text) ? [next] : [], readsInput: false };
      }
      const cmd = args[i];
      if (cmd && flag.startsWith('--command=')) {
        return {
          scripts: [
            {
              text: cmd.text.slice('--command='.length),
              shown: cmd.shown.slice('--command='.length),
              at: (letter) => cmd.at('--command='.length + letter),
            },
          ],
          readsInput: false,
        };
      }
    }
    return { scripts: [], readsInput: false };
  }
  return { scripts: args.filter(({ text }) => /\s/.test(text)), readsInput: true };
}

/** The texts that `echo` or `printf` print. */
function printedBy([program, ...words]: Told[]): Told[] {
  if (!/^(?:echo|print|printf)$/.test(program?.text ?? '')) return [];
  const from = words.findIndex(({ text }) => !/^-[a-zA-Z-]+$/.test(text));
  const texts = from < 0 ? [] : words.slice(from);
  if (program?.text !== 'printf' || !texts[0]?.text.includes('%')) return texts;
  const format = texts[0].text.replace(/\\[nr]/g, '\n\n');
  const parts = format.split(/%[-#0 +\d.]*[a-zA-Z]/);
  const gaps = parts.length - 1;
  if (gaps === 0) return texts.slice(1);
  // Walk the format segments once so a format with thousands of specifiers stays linear.
  let hasColon = false;
  return texts.slice(1).map((told, index) => {
    const slot = index % gaps;
    if (slot === 0) hasColon = false;
    const seg = parts[slot] ?? '';
    const nl = seg.lastIndexOf('\n');
    hasColon = nl >= 0 ? seg.slice(nl + 1).includes(':') : hasColon || seg.includes(':');
    const afterColon = hasColon;
    const val = told.text;
    const valNl = val.lastIndexOf('\n');
    hasColon = valNl >= 0 ? val.slice(valNl + 1).includes(':') : hasColon || val.includes(':');
    return afterColon ? { ...told, afterColon: true } : told;
  });
}
