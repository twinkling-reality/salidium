/**
 * Secrets that are only digits: a PIN, a door code, a password of digits. The rules of `redact.ts` judge a value by
 * its letters and its shape, so a bare number passes them. Here a number of four or more digits is hidden when the
 * name it belongs to says that the number itself is the secret (`ADMIN_PIN = 4829`), and stays when the name is about
 * a secret (`PIN_TIMEOUT_MS = 30000`) or about a failure (`INVALID_PIN = 4001`).
 *
 * A line is read once, from left to right, one word, number or mark at a time. What is remembered on the way is what
 * the next number would belong to: the name it is given to, compared with or handed to, in the brackets it stands in.
 * A list, a key with nothing behind it and a `name:` above its `value:` go on to the lines below.
 */

type Span = [start: number, end: number, digits: number];

/** The least number of digits that is hidden under a name. `many`: the name holds several (`PINS`). */
interface Owner {
  least: number;
  many: boolean;
}

// ---------------------------------------------------------------------------------------------
// Names

const words = (text: string): Set<string> => new Set(text.split(' '));
/** What a code opens. A code of anything else is a number to be read: `statusCode`, `zipCode`. */
const OPENS = words(
  'door gate access unlock entry alarm safe vault lock locker backup recovery override bypass master admin security garage keypad disarm secret',
);
/** Codes that are sent to a person. Six digits, because `LOGIN_CODE = 1001` is the number of an event. */
const SENT = words('verification login auth mfa sms');
const PIN =
  /^(?:pin|pincode|passcode|passkey|password|passwd|pwd|passphrase|otp|totp|passwort|kennwort|(?:tür|zugangs)code|wachtwoord|contraseña|contrasena|senha|secret|пароль|.*(?:密码|密碼|パスワード|暗証番号|비밀번호))$/;
/** `DB_PASS` is a password, `renderPass` is not. */
const PASS_OF = words(
  'db database user admin root smtp mail mysql postgres pg redis wifi ftp ssh auth',
);
/** Behind the last word of a name when that word is the secret (`ADMIN_PIN_DEFAULT`, `PIN_NUMBER`), or whose it is (`PIN_ADMIN`). */
const SAME = words(
  'default value prod production dev development test testing staging fallback number no expected correct valid actual plain raw text str string code codes hash input for of the admin root owner user guest front back main',
);
/** Words that make the number something else: a limit, a time, the number of a failure or of an event. */
const OTHER = words(
  'invalid wrong missing expired incorrect bad error errors err errno status event events type kind state message msg length lengths len size sizes bytes bits min max minimum maximum count counts total limit limits attempts attempt retries tries timeout timeouts ttl ' +
    'age ms sec secs seconds minutes hours days interval delay iterations rounds cost reset change changed update updated forgot forgotten empty require required requires need needs request requested send sent resend clear remove yield ' +
    'expiry expires expiration lifetime duration rotation budget usage up port http id ids index version year pixel gpio column row line page ioc ioctl nr sys buflen',
);
/** In front of the name of a secret these say the same; what is done to it (`reset`, `send`) does not. */
const NOT_THE = words(
  'invalid wrong missing expired incorrect bad error max min maximum minimum no not without',
);
/** Calls that take the secret: `verifyPin(4829)`, `user.setPassword('482913')`. */
const TAKES = words(
  'on handle set verify check validate is has valid match matches compare enter input type fill submit try test with use login unlock open authenticate change update reset create save store encrypt hash',
);

function wordsOf(name: string): string[] {
  const parts = /\p{Lu}/u.test(name)
    ? name
        .replace(/(\p{Lu}{2})s(?!\p{Ll})/gu, '$1S')
        .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
        .toLowerCase()
    : name;
  return parts.split(/[^\p{L}\p{M}]+/u).filter((w) => w !== '');
}

const LONGEST_NAME = 120;
const isOther = (name: string): boolean =>
  wordsOf(name.slice(-LONGEST_NAME)).some((w) => OTHER.has(w));

/** What the words of a name say about a number that belongs to it. */
function ownerOfWords(all: string[]): Owner | null {
  // `pinByUser`, `codes_by_door`.
  const by = all.indexOf('by');
  const own = by > 0 ? all.slice(0, by) : all.slice();
  if (
    own.length === 0 ||
    own.some((w) => OTHER.has(w)) ||
    (own.length > 1 && NOT_THE.has(own[0] as string))
  )
    return null;
  const plural = /[^s]s$/.test(own.at(-1) as string);
  const many = plural || by > 0;
  const at = (i: number): string =>
    i === -1 && plural ? (own.at(-1) as string).slice(0, -1) : (own.at(i) ?? '');
  const code = (): number | null =>
    /^(?:code|combination)$/.test(at(-1))
      ? OPENS.has(at(-2))
        ? 4
        : SENT.has(at(-2))
          ? 6
          : null
      : null;
  let least = code();
  while (least === null && own.length > 1 && !PIN.test(at(-1)) && SAME.has(own.at(-1) as string)) {
    own.pop();
    least = code();
  }
  const last = at(-1);
  const before = at(-2);
  if (
    least === null &&
    (PIN.test(last) ||
      (last === 'pass' && PASS_OF.has(before)) ||
      (last === 'passe' && before === 'de'))
  )
    least = 4;
  if (
    least === null &&
    last === 'key' &&
    /^(?:secret|private|signing|encryption|master|hmac)$/.test(before)
  )
    least = 6;
  if (
    least === null &&
    (last === 'token' || (last === 'key' && /^(?:api|access|auth)$/.test(before)))
  )
    least = 8;
  return least === null ? null : { least, many };
}

const MAY_OWN =
  /pin|code|combination|otp|pass|pwd|secret|kennwort|contrase|senha|key|token|wachtwoord|пароль|密码|密碼|パスワード|暗証番号|비밀번호/i;
/** The same for a name with parts: `config.pin`, `door.code`, `limits.password`. */
function ownerOf(name: string): Owner | null {
  if (!MAY_OWN.test(name)) return null;
  const parts = name.slice(-LONGEST_NAME).split(/(?:[?!]?\.|->|::)#?/);
  const last = parts.pop() as string;
  if (parts.some((p) => /limit|length|error|max|min/i.test(p) && isOther(p))) return null;
  const own = wordsOf(last);
  return (
    ownerOfWords(own) ??
    (parts.length > 0 && own.length > 0
      ? ownerOfWords([...wordsOf(parts.at(-1) as string), ...own])
      : null)
  );
}

/** A line with none of these holds no such name: `pinValue` and `ADMIN_PIN` have one, `pinned` and `opinion` do not. */
const eitherCase = (w: string): string =>
  `[${w[0]}${(w[0] as string).toUpperCase()}]${w.slice(1)}|${w.toUpperCase()}`;
const KEYS = [
  'api',
  'access',
  'auth',
  'secret',
  'private',
  'signing',
  'encryption',
  'master',
  'hmac',
];
const CODE = String.raw`(?:[cC]ode|CODE|[cC]ombination|COMBINATION)`;
const HINT = String.raw`[pP]in(?![a-bd-rt-z])|PIN|O[tT][pP]|otp|[pP]ass|PASS|[pP]wd|PWD|[kK]ennwort|KENNWORT|[cC]ontrase|[sS]enha|[wW]achtwoord|[tT]ürcode|[zZ]ugangscode|[пП]ароль|ПАРОЛЬ|WACHTWOORD|密码|密碼|パスワード|暗証番号|비밀번호|[sS]ecret|SECRET|[tT]okens?(?![a-z])|TOKENS?(?![A-Z])|(?:[kK]ey|KEY)(?<=(?:${KEYS.map(eitherCase).join('|')})[ _.-]?(?:[kK]ey|KEY))|${CODE}(?<=(?:${[...OPENS, ...SENT].map(eitherCase).join('|')})[ _.-]?${CODE})`;
export const NUMBER_HINT = new RegExp(HINT, 'g');
const HINTED = new RegExp(HINT);
const NUMBERS = /\d{4}|\d[_ -]\d/g;
/** How far below a name its number is looked for. A line with no number in it or in reach says nothing. */
const REACH = 600;

// ---------------------------------------------------------------------------------------------
// Values

/** Calls and types that hold what they are given: `new Set([...])`, `listOf(...)`, `Some(4829)`, `useState(4829)`. */
const HOLDS =
  /^(?:set|hashset|frozenset|list|arraylist|\w*(?:list|set|map|array)of|aslist|map|hashmap|dict|dictionary|array|tuple|vec|some|ok|of|from|number|parseint|valueof|int|integer|long|bigint|int64|usestate|useref|ref|field|unwrap_or\w*|orelse|or_else|withdefault|default)$/i;
const SIZED = /^(?:array|arraylist|list|hashset|set|hashmap|map|dict\w*|vec)$/i;
/** Calls that write a text in another form. `String(1024)` is also a column of a table, so only a quoted number counts. */
const TURNS =
  /^(?:string|str|bytes?|buffer|char|hash\w*|encode|encrypt|sha\d+|md5|bcrypt|trim|secret\w*|new)$/i;
/** Calls that look something up by its name. What follows the name is given when there is none. */
const LOOKS_UP =
  /^(?:get\w*|env|var|fetch|config|formvalue|param\w*|input|prompt|header|query|expect|assert_?that|ofnullable|property|column|spyon|let|sequence)$/i;
/** Calls that compare what they are given, in any order. */
const COMPARES =
  /^(?:assert\w*|expect_eq|\w*equals?|equalsignorecase|eql?|same|is|strn?(?:case)?cmp|memcmp|strn?cpy|compare\w*|\w*timing\w*equal\w*|constant_?time\w*|coalesce|nvl|ifnull|matches|includes?|contains|indexof|has)$/i;
/** Methods that hand a number to what stands before them: `expect(pin).toBe(4829)`, `getByLabel('PIN').fill('4829')`. */
const HANDS =
  /^(?:to(?:be|\w*equal|contain|match|havevalue|havetext)|equal|isequalto|fill|type|sendkeys|send_keys|setvalue|entertext|typetext|unwrap_or\w*|orelse|or_else|add|push|append|put|set|insert|startswith|\w*default\w*|\w*returns?|\w*value)$/i;
/** `pin VARCHAR(6) DEFAULT '4829'`. */
const COLUMN =
  /^(?:n?(?:var)?char\d?|character|varying|numeric|number|decimal|int\w*|(?:var)?binary)$/i;
/** Calls whose number is how long a text may be, or how long it is kept. */
const SIZES = /^(?:\w*string|\w*text|\w*char\w*|column|binary|\w*expire\w*|p?setex)$/i;
/** Properties and methods that leave what stands before them as it is. */
const STAYS =
  /^(?:to|not|be|should|resolves|value|text|trim|strip|tostring|to_string|to_s|to_i|toint|unwrap|as_str|clone|get|val)$/i;
/** `{ name: 'pin', value: 4829 }`, `<property name="pin" value="4829"/>`, `<key>Pin</key><string>4829</string>`. */
const NAME_KEY = /^(?:name|key|id|variable|parameter_?key)$/i;
const VALUE_KEY = /^(?:(?:default_?|parameter_?)?value|\w*default|with)$/i;
const VALUE_TAG = /^(?:value|string|integer|item|default)$/i;
/** `if pin: x = 5000`: here a colon gives nothing. */
const CONTROL =
  /^(?:if|elif|elsif|else|while|for|foreach|with|case|when|unless|until|except|def|class|match|switch)$/;
/** `the PIN is 4829`, `set the PIN to 4829`, `die PIN lautet 4829`, `pin in (4829, 1177)`. */
const GIVES = /^(?:is|are|was|to|shouldbe|ist|lautet|est|es|in|eq)$/i;
/** `switch (pin) {`, `match pin {`: its cases are the values. */
const CHOOSES = /\b(?:switch|when|match)\s?\(?[^{}();]{0,60}(?:\(\))?\)?\s?$/;
const FILLER = /^(?:now|currently|the|a|an|your|my|our)$/i;

/** Behind digits that are not a number of their own (a version, a time, a sum, a range), or that are an amount. */
const NOT_ALONE =
  /[.:/](?:\d|\[r)|\.\.|%|\s{0,2}[*/+](?![*/])|\s(?:to|-)\s\d{4}|-\w|\s?[<>]=?\s|[\p{L}\d_]|\s(?:ms|millis\w*|s|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?|bytes?|bits?|[kmg]i?b|characters?|chars?|digits?|times|attempts?|tries|iterations?|rounds?)(?![\p{L}\d])/iuy;
const SUFFIX = /(?:n|[uUlL]{1,3}|[iu](?:8|16|32|64|128|size))(?!\w)/y;
/** `482-913`, `48 29 13`, `4829 1177`, and no date. */
const GROUPS =
  /(?!\d{4}-\d\d)(?:\d(?: \d(?!\d)){3,7}|\d{2,6}(?:(?:-\d{2,3}(?!\d)){1,4}|(?: \d{2,6}(?!\d)){1,8}))(?![\w-]|[.:/]\d)/y;

const WORD = String.raw`[\p{L}_$][\p{L}\p{M}\p{N}_$]*`;
const NAME = String.raw`(?:[?!]?\.|->|::)?#?${WORD}(?:(?:[?!]?\.|->|::|-(?=\p{L}))#?${WORD})*`;
const TYPES = String.raw`[\w\s,.?&|[\]:*$]{0,60}(?:<[\w\s,.?&|[\]:*$]{0,60}>)?[\w\s,]{0,20}`;
/** What is passed over as if it were a space: a short comment, `%w` before a list, an escape in a text, the types of `Map<string, number>`. */
const SKIPPED = String.raw`/\*[^*\d]{0,60}\*/|%[wWiI](?=[[({])|\|_\||\\[a-zA-Z](?:\{[^{}]{0,8}\})?|(?<=[\p{L}\d_])<${TYPES}>`;
/** The words, numbers and marks of a line, longest first. Everything else is passed over too. */
const TOKEN = new RegExp(
  String.raw`\[redacted: [\w-]{1,20}\]|${SKIPPED}|\d[\d_]*|\$\{|${NAME}|//|/\*|\*/|<!--|-->|(?:#|--)(?=\s)|===?|!==?|-(?:eq|ne)\b|<>|\?\?=?|\|\|=?|=>|->|→|:=|:-|<-(?=\s)|\?:|[=:：]|</[\p{L}\w:.-]{0,80}\s?>?|<(?=\p{L})|/>|&&|[-+%^~./#]=?|[<?>(){}[\],;]`,
  'gu',
);
type Kind =
  | 'hidden'
  | 'skipped'
  | 'open'
  | 'close'
  | 'stop'
  | 'note'
  | 'equal'
  | 'gives'
  | 'or'
  | 'tag'
  | 'untag'
  | 'other';
const KINDS = new Map<string, Kind>();
for (const [kind, marks] of Object.entries({
  open: '( [ { ${',
  close: ') ] }',
  stop: ', ;',
  note: '// /* */ <!-- --> # --',
  equal: '== === != !== <> -eq -ne',
  gives: '??= ||= = => -> → := :- <- ?: : ：',
  or: '?? ||',
  tag: '< /> >',
}))
  for (const mark of marks.split(' ')) KINDS.set(mark, kind as Kind);
/** What kind of mark this is. `#` begins a comment before a space, `<` a tag before a letter. */
function kindOf(mark: string, before: string, next: string): Kind {
  if (mark.startsWith('[redacted: ')) return 'hidden';
  if ((mark === '#' && !/\s/.test(next)) || (mark === '<' && !/\p{L}/u.test(next))) return 'other';
  if (mark === '<>' && before !== ' ') return 'skipped';
  return (
    KINDS.get(mark) ??
    (mark.startsWith('</')
      ? 'untag'
      : mark.length > 2 || /^[\\|%][_a-zA-Z]/.test(mark)
        ? 'skipped'
        : 'other')
  );
}

/** What was read last: a `mark` that a value follows, a name, a value, a closed bracket or anything else. */
type Last = 'mark' | 'name' | 'value' | 'close' | 'other';

/** What stands in one pair of brackets. */
interface Level {
  kind: string;
  /** To whom every number in these brackets belongs, and whether only a quoted one does. */
  all: Owner | null;
  quoted: boolean;
  /** To whom the next number belongs, and whom the statement gives its value to (`pin = a == b ? 4829 : 1177`). */
  next: Owner | null;
  given: Owner | null;
  last: Last;
  /** The last name, whether another word stands right before it, and the key before the last mark. */
  name: string;
  beside: boolean;
  /** Where the brackets begin that belong to that name, or -1. */
  callAt: number;
  key: string;
  /** The secret that was read last, how many plain words stand behind it, and whether it was in quotes or a flag. */
  read: Owner | null;
  far: number;
  told: boolean;
  /** That name is the first word. */
  opens: boolean;
  /** Nothing was read yet between these commas. */
  fresh: boolean;
  /** `pin: number`, `a ? b`, `if`, `limits = `: so far. */
  typed: boolean;
  choice: boolean;
  control: boolean;
  rule: boolean;
  /** `name: ADMIN_PIN`: whose the `value:` beside it is. `byKey`: the key that says so, and then the lines below may have it. */
  named: Owner | null;
  byKey: string;
  /** The first secret in these brackets, and the numbers that belong to nobody. */
  secret: Owner | null;
  numbers: Span[];
  /** `getPin = `: whose the result of the function is that may follow. */
  giver: Owner | null;
  /** Numbers that wait for a name: `value="4829" name="pin"`, `4829 === pin`. */
  early: Span[];
  left: Span[];
  /** `user, pin = 'ann', 4829`: the names, and then whose each value is. */
  names: (Owner | null)[];
  each: (Owner | null)[] | null;
  at: number;
  /** The numbers in the brackets that closed last, or the number read last, when a method is called on them. */
  before: Span[];
  /** What is called with these brackets, what it is called on (`expect(pin).toBe(`, `[4829].includes(`), and what gets a value that is missing. */
  called: string | null;
  of: Owner | null;
  on: Span[];
  later: Owner | null;
  /** `function adminPin() {`: whose the number is that it returns. */
  returns: Owner | null;
  /** The name of a tag, and what was called with the brackets that closed last. */
  tag: string;
  closed: string;
}

const levelOf = (kind: string, all: Owner | null = null): Level => ({
  kind,
  all,
  quoted: false,
  next: all,
  given: null,
  last: 'mark',
  name: '',
  beside: false,
  callAt: -1,
  key: '',
  read: null,
  far: 0,
  told: false,
  opens: false,
  fresh: true,
  typed: false,
  choice: false,
  control: false,
  rule: false,
  named: null,
  byKey: '',
  secret: null,
  numbers: [],
  giver: null,
  early: [],
  left: [],
  names: [],
  each: null,
  at: 0,
  before: [],
  called: null,
  of: null,
  on: [],
  later: null,
  returns: null,
  tag: '',
  closed: '',
});

const one = (owner: Owner | null): Owner | null =>
  owner?.many ? { least: owner.least, many: false } : owner;
const lastPart = (name: string): string =>
  /[\p{L}\p{M}\p{N}_$]*$/u.exec(name.slice(-LONGEST_NAME))?.[0] ?? '';
/** `pins = [{ x: 1000, y: 2000 }]`: these are pins on a map. */
const PLACES = words('x y z lat lng left top right bottom');
const RULE = words(
  'limit limits length lengths size sizes max min maximum minimum error errors err port ports timeout timeouts ttl count counts priority weight',
);
const isRule = (name: string): boolean =>
  wordsOf(name.slice(-LONGEST_NAME)).some((w) => RULE.has(w));

/**
 * `verifyPin(4829)`: whose the arguments of a call are. Of `generatePin(1000, 9999)` only a quoted one is a secret, and
 * of `rawToken('12345678')` none, because that is a word of a parser.
 */
function takenBy(call: string): { owner: Owner; quoted: boolean } | null {
  if (!MAY_OWN.test(call)) return null;
  const all = wordsOf(call.slice(-LONGEST_NAME));
  const count = all.length;
  while (all.length > 1 && TAKES.has(all[0] as string)) all.shift();
  const owner = ownerOfWords(all);
  const verb = all.length < count;
  if (!owner || (!verb && owner.least > 6)) return null;
  return { owner, quoted: !verb && (count > 1 || !/^\p{Ll}/u.test(call)) };
}

/** `getPin() === 4829`, and not `verifyPin(x) === 4001`: whose the result of a call is. `getToken()` is a parser reading on. */
const resultOf = (call: string): Owner | null =>
  !MAY_OWN.test(call) ||
  /(?:^|\W)(?:get_?)?token$/i.test(call) ||
  TAKES.has(wordsOf(lastPart(call))[0] ?? '')
    ? null
    : ownerOf(call);

/** Deeper brackets are read as if they were not there. */
const MAX_DEPTH = 40;
const MAX_NAMES = 64;
/** How many lines a `value:` may stand below its `name:`. */
const MAX_BELOW = 12;
/** A key with nothing behind it, or with a YAML block: the value stands on the lines below. */
const EMPTY_KEY =
  /^\s*(?:-\s+)?["']?([\p{L}_$][\p{L}\p{M}\p{N}_.$-]{0,80})["']?\s{0,8}:\s*(?:[|>][-+\d]{0,2}|[&!][\w!:/.-]{1,40})?\s*(?:#.*)?$/u;
/** A line that goes on with the value of the line before it, and one that begins with a number. */
const GOES_ON = /^\s*(?:\?\?|\|\||or\b|[?:.])/;
const NUMBER_FIRST = /^\s*["'`]?(?:\d|\[redacted: )/;
/** `PIN 4829`, `--pin "4829"`: nothing else stands between the name and the number. */
const BESIDE = /^["'`*]{0,4}\s[\s"'`*]*$/;
const IS_NAME = new RegExp(`^${NAME}`, 'u');
/** The brackets that belong to a name: `verify(`, `vec![`, `useState<string>(`. */
const CALLED = new RegExp(String.raw`(?:!|<${TYPES}>)?(?=[([{])`, 'uy');
const LINE_START = /^\s*(?:-\s+)?/;
const CELL_NUMBER = /^([\s*_`"']*)(\d[\d_ -]{2,40}\d)[\s*_`"']*$/;

/** Whose the numbers in a column of this name are: `door_code`. */
export const holdsSecretNumbers = (column: string): boolean => ownerOf(column) !== null;

/** Reads the lines of one file in order, and says where the numbers stand that are secrets. */
export class NumberReader {
  /** Whether a line before this one left something open. */
  open = false;
  #stack: Level[] = [levelOf('')];
  #deep = 0;
  /** The line in which a list of secrets began that is still open, by its indentation. */
  #indent = 0;
  /** `pins:` in YAML: the lines below it that are further in. */
  #block: { owner: Owner; indent: number } | null = null;
  /** `pin =` at the end of a line, and `pin = process.env.PIN` when the next line begins with `??`. */
  #due: Owner | null = null;
  /** The function that began above, whose result is a secret. */
  #body: Owner | null = null;
  #returns: { owner: Owner; indent: number; left: number } | null = null;
  #soft: Owner | null = null;
  #named: { owner: Owner; key: string; indent: number; left: number } | null = null;
  /** The columns of a Markdown table that hold secrets. `ruled`: the line below its heading was seen. */
  #columns: { owners: (Owner | null)[]; ruled: boolean } | null = null;
  readonly #input: string;
  /** Where the next number stands in the file. */
  #next = -1;
  #out = new Set<Span>();
  /** Whether a comment began, and what was due before it. */
  #noted: { due: Owner | null } | null = null;

  constructor(input: string) {
    this.#input = input;
  }

  /** `from` and `to`: where the line stands in the file. */
  read(line: string, from: number, to: number): Span[] {
    if (!this.open && !HINTED.test(line)) return [];
    if (this.#next < from) {
      NUMBERS.lastIndex = from;
      this.#next = NUMBERS.exec(this.#input)?.index ?? Infinity;
    }
    if (this.#next > to + REACH) {
      this.#forget();
      return [];
    }
    if (line.trim() === '') {
      this.#columns = null;
      return [];
    }
    this.#out = new Set();
    this.#noted = null;
    this.#begin(line);
    this.#scan(line);
    this.#row(line);
    this.#finish(line);
    return [...this.#out]
      .sort((a, b) => a[0] - b[0])
      .filter((s, i, all) => i === 0 || s[0] >= (all[i - 1] as Span)[1]);
  }

  #forget(): void {
    this.#stack = [levelOf('')];
    this.#due = this.#soft = this.#block = this.#named = this.#returns = this.#columns = null;
    this.open = false;
  }

  /** What the lines before say about this one. */
  #begin(line: string): void {
    const indent = LINE_START.exec(line)?.[0].length ?? 0;
    const item = /^\s*-\s/.test(line);
    this.#deep = 0;
    if (
      this.#stack.length > 1 &&
      (indent > this.#indent || NUMBER_FIRST.test(line) || /^\s*(?:[)\]}({[<]|case\b)/.test(line))
    ) {
      const top = this.#stack.at(-1) as Level;
      top.next = this.#due ?? top.all;
      return;
    }
    const outer = item ? line.indexOf('-') : indent;
    if (
      this.#block &&
      !(this.#block.indent < 0
        ? !line.startsWith('[')
        : outer > this.#block.indent || (item && outer === this.#block.indent))
    )
      this.#block = null;
    if (
      this.#named &&
      (item ||
        /^\s*(?:[}\])]|<\/)/.test(line) ||
        indent < this.#named.indent ||
        --this.#named.left < 0)
    )
      this.#named = null;
    if (this.#returns && (indent <= this.#returns.indent || --this.#returns.left < 0))
      this.#returns = null;
    const base = levelOf('', this.#block?.owner ?? null);
    const goesOn = this.#soft !== null && GOES_ON.test(line);
    base.next = this.#due ?? (goesOn ? this.#soft : base.all);
    if (goesOn) {
      base.given = base.read = this.#soft;
      if (/^\s*\./.test(line)) base.last = 'close';
    }
    base.named = this.#named?.owner ?? null;
    base.returns = this.#returns?.owner ?? null;
    this.#stack = [base];
  }

  /** What this line leaves open for the next one. */
  #finish(line: string): void {
    const indent = LINE_START.exec(line)?.[0].length ?? 0;
    const top = this.#stack.at(-1) as Level;
    const flag =
      top.read !== null &&
      top.far === 0 &&
      top.last === 'name' &&
      /^\s*(?:-\s+)?["']?--?[\w-]+["']?,?\s*$/.test(line)
        ? top.read
        : null;
    this.#soft = this.#stack.length === 1 && !this.#noted ? (top.next ?? top.read) : null;
    const body = this.#body ?? this.#stack.findLast((l, i) => i > 0 && l.returns)?.returns;
    if (body) this.#returns = { owner: body, indent, left: MAX_BELOW };
    this.#body = null;
    for (const l of this.#stack) this.#settle(l);
    this.#due =
      flag ??
      (this.#noted ? this.#noted.due : top.last === 'mark' && top.kind !== '<' ? top.next : null);
    const key = this.#stack.findLast((l) => l.byKey !== '');
    if (key?.named) this.#named = { owner: key.named, key: key.byKey, indent, left: MAX_BELOW };
    const empty = EMPTY_KEY.exec(line)?.[1];
    const section = /^\[["']?([\w.-]{1,80})["']?\]\s*$/.exec(line)?.[1];
    const holder = section === undefined ? null : ownerOf(section);
    const below =
      empty !== undefined && !CONTROL.test(empty)
        ? ownerOf(empty)
        : top.next?.many && /<(?!\/)[^<>]*>\s*$/.test(line)
          ? top.next
          : null;
    if (holder?.many) this.#block = { owner: holder, indent: -1 };
    else if (below) {
      this.#block = { owner: below, indent: /^\s*/.exec(line)?.[0].length ?? 0 };
      if (below.many) this.#due = null;
    }
    // `assert.equal(pin,` with the value on the next line.
    for (const l of this.#stack)
      if (l.called !== null && l.secret && COMPARES.test(lastPart(l.called)))
        l.all ??= one(l.secret);
    if (
      this.#stack.length <= MAX_DEPTH &&
      this.#stack.some((l, i) => i > 0 && l.all !== null && l.kind !== '<')
    ) {
      if (this.#stack.every((l) => l.tag !== 'kept')) this.#indent = indent;
      this.#stack = this.#stack
        .filter((l) => l.kind !== '<')
        .map((l) => ({
          ...levelOf(l.kind, l.all),
          quoted: l.quoted,
          called: l.called,
          returns: l.returns,
          tag: 'kept',
        }));
    } else this.#stack = [levelOf('')];
    this.open =
      this.#stack.length > 1 ||
      this.#due !== null ||
      this.#soft !== null ||
      this.#block !== null ||
      this.#named !== null ||
      this.#returns !== null ||
      this.#columns !== null;
  }

  #hide(spans: readonly Span[], owner: Owner): void {
    for (const s of spans) if (s[2] >= owner.least) this.#out.add(s);
  }

  /** A comma, a bracket or the end of the line: what was read last stands for itself. */
  #settle(l: Level): void {
    if (l.read) this.#hide(l.left, l.read);
    if (l.read && l.far === 0) {
      l.secret ??= l.read;
      l.named = l.read;
      if (NAME_KEY.test(l.key)) {
        l.byKey = l.key;
        this.#hide(l.early, l.read);
      }
    } else if (l.key !== '' && l.key === this.#named?.key && l.last === 'name') this.#named = null;
    l.left = [];
    l.read = null;
  }

  #scan(line: string): void {
    let end = 0;
    TOKEN.lastIndex = LINE_START.exec(line)?.[0].length ?? 0;
    for (let m = TOKEN.exec(line); m !== null; m = TOKEN.exec(line)) {
      const token = m[0];
      const start = m.index;
      const l = this.#stack.at(-1) as Level;
      if (/^\d/.test(token)) {
        end = TOKEN.lastIndex = this.#number(
          l,
          line,
          start,
          TOKEN.lastIndex,
          Math.max(end, start - 40),
        );
        l.fresh = false;
        continue;
      }
      if (token !== '${' && IS_NAME.test(token)) {
        const gap = start > end && start - end <= 6 ? line.slice(end, start) : 'x';
        // `case "$PIN" in 4829)`: the quote ends there, and the sentence goes on.
        const near = /^[\s*_`]+$/.test(gap) || (/^["'][\s*_`]+$/.test(gap) && GIVES.test(token));
        if (!this.#name(l, token, line, start, near)) continue;
        end = TOKEN.lastIndex;
        l.fresh = false;
        continue;
      }
      const kind = kindOf(token, line[start - 1] ?? '', line[TOKEN.lastIndex] ?? '');
      if (kind === 'skipped') {
        if (start === end) end = TOKEN.lastIndex;
        continue;
      }
      if (kind === 'open') this.#openBracket(l, token.slice(-1), line, start);
      else if (kind === 'stop') this.#stop(l, token, line, start);
      else {
        if (kind === 'close') this.#closeBracket();
        else if (kind === 'gives') this.#gives(l, token);
        else if (kind === 'equal') this.#compared(l);
        else if (kind === 'tag') this.#tag(l, token);
        else this.#mark(l, kind, token);
        l.fresh = false;
      }
      end = TOKEN.lastIndex;
    }
  }

  #mark(l: Level, kind: Kind, mark: string): void {
    if (kind === 'or') l.next = one(l.read) ?? l.given ?? l.next;
    else if (kind === 'untag') l.next = l.all;
    else if (mark === '?') {
      l.choice = true;
      l.next = l.given;
    } else if (mark === '&&') l.next = null;
    else if (kind === 'note') {
      this.#noted ??= { due: l.last === 'mark' ? l.next : null };
      l.next = l.given = null;
      l.typed = false;
    }
    if (kind === 'hidden') {
      // It stands where a number stood, so that a second reading finds the same.
      l.read = null;
      l.numbers.push([0, 0, 0]);
    } else this.#settle(l);
    l.last = kind === 'hidden' ? 'value' : kind === 'or' || mark === '?' ? 'mark' : 'other';
  }

  /** Reads a name. False: it says nothing, and what was read before it still counts. */
  #name(l: Level, name: string, line: string, start: number, near: boolean): boolean {
    const end = start + name.length;
    const before = line[start - 1] ?? '';
    const after = line[end] ?? '';
    // `b'4829'`, `!!str 4829`, `&pin 4829`, `the PIN is now 4829`.
    if (/^[rbfuRBFUL@$]{1,2}$/.test(name) && /["'`]/.test(after) && !/["'`]/.test(before))
      return false;
    if (
      l.last === 'mark' &&
      ((/[!&]/.test(before) && /[\s!]/.test(line[start - 2] ?? '') && after === ' ') ||
        (!l.fresh && FILLER.test(name)))
    )
      return false;
    if (l.kind === '<' && l.tag === '') {
      l.tag = name;
      l.last = 'other';
      return true;
    }
    if (GIVES.test(name) && after !== '(' && after !== '.') {
      // `the PIN was changed to 4829`.
      if (l.read && near && /^\s(?:changed|reset|updated|set) to\s/.test(line.slice(end, end + 16)))
        return true;
      // `Pin eslint to 9001` is something to do.
      if (l.read && near && !(l.far > 0 && l.opens && name === 'to')) {
        l.next = name === 'are' ? l.read : one(l.read);
        l.read = null;
        l.last = 'mark';
        return true;
      }
      if (/^to$/.test(name) && /["'`]/.test(before === ' ' ? (line[start - 2] ?? '') : '')) {
        this.#gives(l, ':');
        return true;
      }
    }
    if (/^(?:is|as|in)$/.test(name) && l.last === 'value') {
      this.#compared(l);
      return true;
    }
    // `pin As Integer = 4829`, `the PINs are 4829 and 1177`.
    if (
      (l.read && near && /^as$/i.test(name)) ||
      (l.last === 'value' && l.next?.many && /^(?:and|or)$/.test(name))
    ) {
      if (l.last === 'value') l.last = 'mark';
      return true;
    }
    if (/^(?:or|and|else|return|yield|throw|raise)$/.test(name)) {
      const from = name === 'return' ? this.#stack.findLast((o) => o.returns) : undefined;
      l.next =
        name === 'or'
          ? (one(l.read) ?? l.given ?? l.next)
          : name === 'else'
            ? l.given
            : (from?.returns ?? null);
      this.#settle(l);
      l.last = name === 'or' || name === 'else' || from ? 'mark' : 'name';
      return true;
    }
    if (/^values$/i.test(name) && l.names.length > 0) {
      l.each = l.names;
      l.at = 0;
      l.last = 'mark';
      return true;
    }
    if (
      /^default$/i.test(name) &&
      l.read &&
      /^\s{1,4}["'(]{0,2}\d/.test(line.slice(end, end + 8))
    ) {
      l.next = one(l.read);
      l.read = null;
      l.last = 'mark';
      return true;
    }
    if (name === 'case' && l.all) {
      l.next = l.all;
      l.last = 'mark';
      return true;
    }
    if (before === '-' && after === ' ' && VALUE_KEY.test(name)) {
      l.next = l.named;
      l.last = 'mark';
      return true;
    }
    const lead = l.fresh || l.kind === '<';
    if (l.fresh && CONTROL.test(name) && !/[:=]/.test(after)) l.control = true;
    const method = /^[?!]?\.|^->/.test(name) && (l.last === 'close' || l.last === 'value');
    CALLED.lastIndex = end;
    l.callAt = CALLED.test(line) ? CALLED.lastIndex : -1;
    if (l.callAt >= 0 && line[l.callAt] !== '[' && line[l.callAt] !== '{') {
      l.closed = '';
      l.before = method ? (l.last === 'value' ? l.numbers.slice(-1) : l.before) : [];
      l.of = method || near ? l.read : null;
      if (!method && !near) this.#settle(l);
      l.read = null;
    } else if (method) {
      if (!STAYS.test(lastPart(name))) l.read = l.last === 'close' ? ownerOf(name) : null;
    } else {
      const word = near ? l.name.trim() : '';
      // `a 44pin 82078`: how many pins it has.
      let own =
        /\d/.test(before) || (word !== 'not' && NOT_THE.has(word.toLowerCase()))
          ? null
          : ownerOf(name);
      if (!own && word !== '' && /^(?:codes?|combinations?|keys?)$/i.test(name))
        own = ownerOf(`${lastPart(word)}_${name}`);
      if (own) {
        const left = l.left;
        if (!near) this.#settle(l);
        l.left = left;
        l.read = own;
        l.far = 0;
        l.told = /["'`-]/.test(before);
        l.opens = lead;
      } else if (
        near &&
        (l.read || l.left.length > 0) &&
        isOther(name) &&
        !/^(?:changed|reset|updated)$/.test(name)
      ) {
        l.read = null;
        l.left = [];
      } else if (near && l.read && l.far < 6) l.far++;
      else {
        const left = near || l.last === 'mark' ? l.left : [];
        if (!near) this.#settle(l);
        l.read = null;
        l.left = left;
      }
    }
    if (/^variable$/.test(name) && /^\s{1,4}["']/.test(line.slice(end, end + 6))) l.key = name;
    l.name = lead ? name : ` ${name}`;
    l.beside = near;
    l.last = 'name';
    return true;
  }

  /** Reads a number, and returns where to go on. `before`: where the last word or mark ended. */
  #number(l: Level, line: string, start: number, stop: number, before: number): number {
    const quoted = /["'`]/.test(line[start - 1] ?? '');
    let end = stop;
    const owner =
      l.last === 'mark'
        ? l.next
        : l.last === 'name' && l.far === 0 && BESIDE.test(line.slice(before, start))
          ? l.read
          : null;
    if (owner) {
      GROUPS.lastIndex = start;
      // The pins of a chip are listed one by one: `pins = 4 8 2 9`.
      if (!(owner.many && /^\d /.test(line.slice(start, start + 2))) && GROUPS.test(line))
        end = GROUPS.lastIndex;
    }
    SUFFIX.lastIndex = end;
    const next = SUFFIX.test(line) ? SUFFIX.lastIndex : end;
    NOT_ALONE.lastIndex = next;
    const alone = !NOT_ALONE.test(line) && !/[$%#+/.]/.test(line[start - 1] ?? '');
    const digits = line.slice(start, end).replace(/\D/g, '').length;
    const span: Span = [start, end, digits];
    if (alone && digits >= 4) {
      // `PINS = 1200` and `pins = new Array(1200)` count them.
      const listed =
        quoted ||
        end !== stop ||
        /^(?:\s{0,4},|\s(?:and|or)\s)\s{0,4}["']?\d/.test(line.slice(end, end + 14)) ||
        /(?:,|\s(?:and|or))\s{0,4}$/.test(line.slice(Math.max(0, start - 8), start));
      const counts =
        owner?.many === true &&
        !listed &&
        l.each === null &&
        (owner !== l.all || (l.called !== null && l.key === '' && SIZED.test(lastPart(l.called))));
      if (owner && digits >= owner.least && (quoted || !l.quoted) && !counts) this.#out.add(span);
      else if (l.last === 'mark') {
        l.numbers.push(span);
        if (VALUE_KEY.test(l.key)) l.early.push(span);
      } else l.numbers.push(span);
    }
    l.read = null;
    l.last = 'value';
    return next;
  }

  /** `=`, `:`, `=>`: what follows belongs to what stands before. */
  #gives(l: Level, mark: string): void {
    const name = l.name.trim();
    const colon = mark === ':' || mark === '：' || mark === '?:';
    const arrow = mark === '=>' || mark === '->';
    // `getPin(): number {`, `fn pin() -> u32 {` and `getPin = () => 4829` say whose the result is.
    const result = l.last === 'close' && l.closed !== '' && l.closed !== '[]';
    let own =
      l.read &&
      (l.far === 0 ||
        (l.far === 1 && mark === '=') ||
        (colon && l.last === 'name') ||
        mark === '->' ||
        mark === '→')
        ? l.read
        : null;
    if (mark === ':-') own ??= l.all;
    if (
      l.rule ||
      (colon && l.choice) ||
      (arrow && ((l.last === 'close' && !(mark === '->' && result)) || name.includes('::')))
    )
      own = null;
    if (l.control && colon && this.#stack.length === 1) {
      this.#body = result ? own : l.given;
      l.next = l.given = own = null;
      l.control = false;
    } else if (
      l.names.length > 0 &&
      l.each === null &&
      (mark === '=' || mark === ':=') &&
      this.#stack.length === 1 &&
      !l.given
    ) {
      if (l.last === 'name') l.names.push(own);
      l.each = l.names;
      l.at = 0;
      l.next = l.each[0] ?? own;
    } else if (
      l.giver &&
      ((arrow && (l.last === 'close' || l.typed)) || (mark === ':' && result))
    ) {
      // `getPin = (): number => 4829`.
      l.next = arrow ? l.giver : null;
      l.typed = colon;
    } else if (own) {
      l.next = own;
      l.typed = colon || (arrow && result);
      if (mark === '=') l.giver = resultOf(name);
    } else if (mark === '=' && l.typed) {
      if (isOther(name)) l.next = null;
      l.typed = false;
    } else if (!(colon && (l.choice || l.last === 'mark'))) {
      l.next = VALUE_KEY.test(name)
        ? (l.all ?? l.named)
        : l.all?.many && !isOther(name) && !PLACES.has(name) && !l.rule
          ? l.all
          : null;
      l.typed = false;
    }
    l.secret ??= own;
    if (l.names.length > 0 && l.each === null) l.names = [];
    if (!arrow) l.closed = '';
    l.given = l.next ?? (l.each ? { least: 99, many: false } : null);
    l.key = /^\s/.test(l.name) ? '' : name;
    if (!own && isRule(name)) l.key = `${l.key} rule`;
    l.read = null;
    l.left = [];
    l.last = 'mark';
    if (arrow && !own) l.closed = '=>';
    if (!own && !arrow && !l.typed) l.giver = null;
  }

  #compared(l: Level): void {
    l.next = l.rule ? null : one(l.read);
    if (l.last === 'value') l.left = l.numbers.slice(-1);
    l.read = null;
    l.last = 'mark';
  }

  #stop(l: Level, mark: string, line: string, start: number): void {
    // `the PIN, which is 4829`.
    if (l.read && mark === ',' && line.startsWith(' which ', start + 1)) return;
    // `log('pin:', 4829)`, `headers.set('X-Pin', 4829)`, and not `varchar('password', 1024)`.
    const text = /["'`]/.test(line[start - 1] ?? '');
    const told =
      l.read &&
      l.told &&
      l.far === 0 &&
      !(
        l.called !== null &&
        SIZES.test(lastPart(l.called)) &&
        !/^\s{0,4}["'`]/.test(line.slice(start + 1, start + 6))
      )
        ? one(l.read)
        : l.last === 'mark' && text
          ? l.next
          : null;
    if (l.names.length < MAX_NAMES) l.names.push(l.far === 0 ? l.read : null);
    this.#settle(l);
    l.at++;
    l.typed = l.choice = l.control = false;
    l.fresh = true;
    l.key = '';
    if (mark === ';') {
      l.next = l.given = l.each = l.named = null;
      l.names = [];
      l.byKey = '';
      l.last = 'other';
      return;
    }
    const kept = l.next?.many ? l.next : null;
    l.next = l.each ? (l.each[l.at] ?? told) : (told ?? l.all ?? (text ? l.later : null) ?? kept);
    if (l.last !== 'name' || !told) l.given = l.next;
    l.last = 'mark';
  }

  #openBracket(l: Level, kind: string, line: string, start: number): void {
    if (this.#stack.length > MAX_DEPTH) {
      this.#deep++;
      return;
    }
    const name = l.last === 'name' && l.callAt === start ? l.name.trim() : null;
    const macro = line[start - 1] === '!';
    const n = levelOf(kind);
    n.rule = l.rule || / rule$/.test(l.key);
    if (name !== null && kind === '[' && !macro) n.kind = 'index';
    else if (name !== null && kind !== '{') {
      const method = lastPart(name);
      const object =
        l.of ?? ownerOf(name.slice(0, -method.length).replace(/[^\p{L}\p{N}_$]+$/u, ''));
      const taken = takenBy(method);
      n.called = name;
      n.of = object;
      n.on = l.before;
      if (taken) {
        n.all = taken.owner;
        n.quoted = taken.quoted;
      } else if (object && (HANDS.test(method) || COMPARES.test(method))) n.all = object;
      else if (HOLDS.test(method)) {
        n.all = l.next;
        n.quoted = l.quoted;
      } else if (TURNS.test(method)) {
        n.all = l.next;
        n.quoted = true;
      } else if (LOOKS_UP.test(method)) n.later = l.next;
    } else if (l.each && l.last === 'mark' && name === null) {
      n.each = l.each;
      n.next = n.each[0] ?? null;
    } else if (kind === '{') {
      if (CHOOSES.test(line.slice(Math.max(0, start - 80), start))) n.all = one(l.read);
      else if (name !== null) n.all = (l.beside ? ownerOf(name) : null) ?? l.next;
      else if (l.last === 'close')
        n.all =
          l.closed === '[]' || HOLDS.test(lastPart(l.closed))
            ? l.given
            : LOOKS_UP.test(lastPart(l.closed))
              ? l.read
              : null;
      else if (l.last === 'mark') n.all = l.closed === '=>' ? null : l.next;
      else if (l.last === 'name' && l.read && l.far === 0 && l.key !== 'variable') {
        n.all = l.read;
        n.quoted = true;
      } else if (l.last === 'name' && !l.control) n.all = l.given;
    } else if (l.last === 'mark') n.all = l.next;
    if (n.rule) n.all = null;
    if (kind === '{' && (l.typed || (l.closed !== '' && !CONTROL.test(l.closed))))
      n.returns = l.closed === '=>' ? l.giver : (l.read ?? (l.typed ? l.given : null));
    // `the PIN (4829)`: only the first.
    if (!n.each)
      n.next =
        n.all ??
        (kind !== '{' &&
        name === null &&
        l.last === 'name' &&
        l.far === 0 &&
        !n.rule &&
        n.kind !== 'index'
          ? l.read
          : null);
    n.given = n.next;
    if (kind === '{') {
      n.of = l.far === 0 ? l.read : null;
      const variable = l.key === 'variable';
      this.#settle(l);
      if (variable) n.named = l.named;
    }
    l.closed = '';
    this.#stack.push(n);
  }

  #closeBracket(): void {
    if (this.#deep > 0) {
      this.#deep--;
      return;
    }
    while (this.#stack.length > 1 && (this.#stack.at(-1) as Level).kind === '<') this.#stack.pop();
    const n = this.#stack.at(-1) as Level;
    if (n.names.length > 0 && n.names.length < MAX_NAMES) n.names.push(n.far === 0 ? n.read : null);
    this.#settle(n);
    if (this.#stack.length === 1) {
      n.next = n.given = n.named = null;
      n.byKey = '';
      n.last = 'close';
      n.closed = '';
      return;
    }
    this.#stack.pop();
    const l = this.#stack.at(-1) as Level;
    l.last = 'close';
    if (n.kind === 'index') {
      l.read = n.secret ?? (isOther(n.name) ? null : one(l.read));
      if (n.name !== '') l.name = n.name;
      l.closed = '[]';
      return;
    }
    const method = n.called === null ? '' : lastPart(n.called);
    if (n.secret && COMPARES.test(method)) {
      this.#hide(n.numbers, n.secret);
      this.#hide(n.on, n.secret);
    }
    const inner = one(n.secret);
    l.far = 0;
    if (n.called === null) l.read = inner ?? (n.kind === '{' ? n.of : null);
    else if (n.of && STAYS.test(method)) l.read = n.of;
    else if (n.of && COLUMN.test(method)) {
      l.read = n.of;
      l.far = 1;
    } else
      l.read =
        resultOf(n.called) ??
        (HOLDS.test(method) || TURNS.test(method) || LOOKS_UP.test(method) || CONTROL.test(method)
          ? inner
          : null);
    l.told = false;
    l.before =
      n.called === null || HOLDS.test(method) ? (n.numbers.length > 0 ? n.numbers : n.before) : [];
    if (n.names.length > 1 && l.each === null) l.names = n.names;
    l.closed = n.called ?? n.kind;
  }

  /** `<pin>`, `<string name="pin">`, `<input name="pin" value="4829">`. */
  #tag(l: Level, mark: string): void {
    if (mark === '<') {
      if (this.#stack.length <= MAX_DEPTH) this.#stack.push({ ...levelOf('<'), last: 'other' });
      return;
    }
    this.#settle(l);
    l.last = 'other';
    if (l.kind !== '<') return;
    this.#stack.pop();
    const p = this.#stack.at(-1) as Level;
    p.next =
      mark === '/>'
        ? null
        : (ownerOf(l.tag) ??
          (l.byKey ? l.named : null) ??
          (VALUE_TAG.test(l.tag) ? (p.next ?? p.all ?? p.named) : null));
    p.given = p.next;
    p.key = NAME_KEY.test(l.tag) ? 'name' : '';
    p.last = 'mark';
  }

  /** A row of a Markdown table: a number beside or below the name of a secret. */
  #row(line: string): void {
    if (!/^\s*\|/.test(line)) {
      this.#columns = null;
      return;
    }
    const cells = line.split('|');
    const owners = cells.map((c) =>
      c.length < 60 && /^[\s*_`"']*[\p{L}_$][\p{L}\p{M}\p{N}_$. -]*[\s*_`"']*$/u.test(c)
        ? one(ownerOf(c.replace(/[\s*`"']+/g, '_')))
        : null,
    );
    const columns = this.#columns;
    if (columns === null)
      this.#columns = owners.some((o) => o !== null) ? { owners, ruled: false } : null;
    else if (!columns.ruled)
      this.#columns = /^[\s|:-]*-[\s|:-]*$/.test(line) ? { ...columns, ruled: true } : null;
    let at = 0;
    let row: Owner | null = null;
    cells.forEach((c, k) => {
      const m = CELL_NUMBER.exec(c);
      const owner = row ?? this.#columns?.owners[k] ?? null;
      if (
        m &&
        owner &&
        (m[2] as string).replace(/\D/g, '').length >= owner.least &&
        !/^\d{4}-\d\d/.test(m[2] as string)
      )
        this.#out.add([
          at + (m[1] as string).length,
          at + (m[1] as string).length + (m[2] as string).length,
          owner.least,
        ]);
      row ??= owners[k] ?? null;
      at += c.length + 1;
    });
  }
}
