/*
 * Reads a command as a shell does: once, from left to right, into a tree of steps. What is a text, a
 * comment, a step or a block is decided here and nowhere else.
 *
 * It never throws. Where a quote does not end, a word of the shell stands where it cannot, or the
 * brackets go too deep, the tree is `damaged`: it holds what could be read, and nobody may conclude
 * anything from what it leaves out.
 *
 * Its time grows with the length of the command, because the reader only goes forward: each pattern
 * is tried at one place and never searches behind it.
 */

/*
 * A word keeps a mark where the shell would still put something in, so a `*` in quotes stays a
 * letter and one outside of them does not. The marks are code points for private use.
 */
const mark = (n: number) => String.fromCharCode(0xe010 + n);
/** `*` and `?`: the names of files that fit. */
export const STAR = mark(0);
/** `[`: one of the letters behind it. */
export const SET = mark(1);
/** `{a,b}`: each of them. */
export const OPEN = mark(2);
export const COMMA = mark(3);
export const CLOSE = mark(4);
/**
 * A variable is VAR, its name and END. The status of the first part of a pipe is called `pipestatus 1`
 * where it is written as zsh knows it, and `PIPESTATUS 1` as bash does. In the other shell it is empty.
 */
export const VAR = mark(5);
export const END = mark(6);
/** A value that the command does not tell: `$(date)`, `${name:-x}`, a sum. */
export const LOST = mark(7);
const ANY_MARK = new RegExp(`[${STAR}-${LOST}]`, 'g');
const SIGNS: Readonly<Record<string, string | undefined>> = {
  '*': STAR,
  '?': STAR,
  '[': SET,
  '{': OPEN,
  ',': COMMA,
  '}': CLOSE,
};

const WRITTEN: Readonly<Record<string, string | undefined>> = {
  [STAR]: '*',
  [SET]: '[',
  [OPEN]: '{',
  [COMMA]: ',',
  [CLOSE]: '}',
};

/** What `mktemp` gives. */
export const TEMPORARY = '/tmp/_';

export interface Word {
  /** Without its quotes, and with marks for what the shell puts there. */
  text: string;
  /** As it was written. */
  raw: string;
  /** Where it begins in the command. */
  place: number;
}

/** A file into which a step prints. */
export interface Output extends Word {
  /** It keeps what stood in it: `>>`. */
  adds?: true;
  /** Only the complaints go there: `2>`. */
  isForErrors?: true;
}

/** What stands between a step and the next one. */
export type Joint = '&&' | '||' | ';' | '&' | '';

export interface Script {
  items: Array<{ node: Node; joint: Joint }>;
}

/** What each kind has in its `parts`. */
export type Kind =
  | 'step' // nothing
  | 'pipe' // each program of it
  | 'group' // the body of `{ }`
  | 'shell' // the body of `( )`
  | 'if' // a test and a body, as often as there are, and what stands behind `else`
  | 'while' // the test and the body
  | 'until'
  | 'for' // the body
  | 'case' // the body of each arm
  | 'function'; // the body

export interface Node {
  kind: Kind;
  place: number;
  /** A `!` stands before it. */
  not?: true;
  /** The words of a step, those behind `for`, the word and the patterns of `case`, a name. */
  words: Word[];
  /** A loop was written out and gave it words or files. In the command its variable stands there. */
  round?: true;
  /** Files into which it prints. */
  outputs: Output[];
  /** Where its words or its complaints go through: `> >(tee log)`. The programs stand in `inside` too. */
  passes?: Array<{ script: Script; isForErrors: boolean }>;
  /** The file that it reads as its input. */
  input?: Word;
  /** What it prints goes there and not on. */
  noWords?: true;
  /** What it complains of goes there and not on. */
  noErrors?: true;
  /** What it complains of goes where its words go: `2>&1`. */
  joined?: true;
  /** Its words go where it complains: `>&2`. */
  beside?: true;
  /**
   * Its here-documents, and what stands behind `<<<`. `isFilled`: the shell writes the values of
   * variables into it before the step reads it.
   */
  documents: Array<{ text: string; place: number; isFilled?: true }>;
  /** What runs in `$( )`, backquotes and `<( )` of its words. */
  inside: Script[];
  parts: Script[];
}

export interface Reading extends Script {
  damaged: boolean;
}

const MAX_DEPTH = 20;
/** A longer sum is read as brackets. */
const MAX_SUM = 1000;

const BLANK = /(?:[^\S\n]|\\\r?\n)+/y;
const COMMENT = /#[^\n]*/y;
/** They stand before a pipe and change nothing of how it runs. `!` turns its end round. */
const PREFIX = /(?:!|coproc|time(?:[^\S\n]+-p)?)(?=\s|$)/y;
const PIPE = /\|&?(?!\|)/y;
const OPENER = /if|while|until|for|select|case|\[\[|\{|\(/y;
const CLOSER = /then|done|do|else|elif|fi|esac|\}|\)|;;&?|;&/y;
/** `if` begins a block, and `iffy` does not. */
const WORD_OF_SHELL_ENDS = /[\s;&|()<>]|$/y;
const STEP_ENDS = /[\n;|)]|&(?!>)/y;
const WORD_ENDS = /[\s;&|)<>]/y;
/** `name() {`, `function name {`. */
const DEFINITION = /function[^\S\n]+([\w.:-]+)(?:[^\S\n]*\(\s*\))?|([\w.:-]+)[^\S\n]*\(\s*\)/y;
/** Which stream, and how: `2>`, `&>>`, `<<-`. */
const REDIRECTION = /(\d|&(?=>))?(<<<|<<-?|<[&>]?|>[>|&]?)/y;

const LETTERS = /[\w./:=@%+~^!-]+/y;
const QUOTE = /\$?["']/y;
const SINGLE = /[^']*/y;
/** In `$'...'` and in backquotes a backslash keeps the quote behind it from being the end. */
const ESCAPED_SINGLE = /[^'\\]*(?:\\[\s\S][^'\\]*)*/y;
const BACKQUOTED = /[^`\\]*(?:\\[\s\S][^`\\]*)*/y;
const DOUBLE = /[^"\\$`]+/y;
const QUOTED = /"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g;
const VARIABLE = /\$(?:([A-Za-z_]\w*|[0-9@*#?!$-])|\{([A-Za-z_]\w*|\?)\})/y;
/** The status of one part of a pipe. Zsh counts them from 1 and bash from 0. */
const PIPESTATUS = /\$(?:(pipestatus)\[(\d)\]|\{(pipestatus|PIPESTATUS)\[(\d)\]\})/y;

/** `place`: where the text begins, for one that stands inside of another. */
export const readShell = (text: string, place = 0): Reading => new Reader(text, place, 0).read();

class Reader {
  private readonly text: string;
  private readonly base: number;
  private depth: number;
  private at = 0;
  private damaged = false;
  /** Where the scripts go that stand in the words which are read now. */
  private inside: Script[] = [];
  /** Here-documents. Their texts begin behind the end of the line. */
  private waiting: Array<{ end: string; tabs: boolean; isText: boolean; node: Node }> = [];

  constructor(text: string, base: number, depth: number) {
    this.text = text.replace(ANY_MARK, '_');
    this.base = base;
    this.depth = depth;
  }

  read(): Reading {
    const { items } = this.script([]);
    return { items, damaged: this.damaged || this.waiting.length > 0 };
  }

  private match(form: RegExp): RegExpExecArray | null {
    form.lastIndex = this.at;
    return form.exec(this.text);
  }

  /** Goes past what fits here, and gives it. */
  private take(form: RegExp): string {
    const found = this.match(form)?.[0] ?? '';
    this.at += found.length;
    return found;
  }

  private skip(letters: number): void {
    this.at = Math.min(this.at + letters, this.text.length);
  }

  /** Whether the text goes on, and with something else than these signs. */
  private goesOn(ends: RegExp): boolean {
    return this.at < this.text.length && !this.match(ends);
  }

  /** A word of the shell, if it stands here alone. */
  private keyword(form: RegExp): string {
    const word = this.match(form)?.[0] ?? '';
    if (/^[();]|^$/.test(word)) return word;
    WORD_OF_SHELL_ENDS.lastIndex = this.at + word.length;
    return WORD_OF_SHELL_ENDS.test(this.text) ? word : '';
  }

  private node(kind: Kind): Node {
    return emptyNode(kind, this.base + this.at);
  }

  /** The steps up to one of these words, or to the end. */
  private script(closers: readonly string[]): Script {
    const items: Script['items'] = [];
    /** Where the chain of `&&` and `||` begins that is read now. */
    let chain = 0;
    for (this.blanks(); this.at < this.text.length; this.blanks()) {
      const from = this.at;
      const closer = this.keyword(CLOSER);
      if (closers.includes(closer)) break;
      const node = closer ? undefined : this.pipeline();
      const joint = this.joint();
      const waits = joint === '&&' || joint === '||';
      if (node) items.push({ node, joint });
      else if (waits || this.at === from) {
        // An `&&` behind nothing, or a `done` that nothing began.
        this.damaged = true;
        if (!waits) this.skip(closer.length || 1);
      }
      if (waits) continue;
      if (joint === '&' && items.length - chain > 1) items.push(together(items.splice(chain)));
      chain = items.length;
    }
    // Something has to stand behind `a &&`.
    if (chain < items.length) this.damaged = true;
    return { items };
  }

  /** Goes past blanks and comments, and past the ends of lines with the documents behind them. */
  private blanks(lines = true): void {
    for (;;) {
      if (this.take(BLANK) || this.take(COMMENT)) continue;
      if (!lines || this.text[this.at] !== '\n') return;
      this.at += 1;
      this.readDocuments();
    }
  }

  private joint(): Joint {
    this.blanks(false);
    // The end of a line stays, because of the documents behind it. An arm of `case` looks for its
    // `;;` itself.
    if (this.match(/\n|;;|;&/y)) return ';';
    return this.take(/&&|\|\||[;&]/y) as Joint;
  }

  private readDocuments(): void {
    for (const { end, tabs, isText, node } of this.waiting.splice(0)) {
      const last = this.match(new RegExp(`^${tabs ? '\\t*' : ''}${literally(end)}\\r?$`, 'gm'));
      const place = this.base + this.at;
      const text = this.text.slice(this.at, last?.index);
      node.documents.push({ text, place, ...(isText ? {} : { isFilled: true }) });
      if (!isText) node.inside.push(...this.scriptsIn(text, place));
      if (last) {
        this.at = last.index + last[0].length;
        this.skip(1);
      } else this.giveUp();
    }
  }

  /** What runs in `$( )` and backquotes of a text whose quotes are only letters. */
  private scriptsIn(text: string, place: number): Script[] {
    if (!/\$\(|`/.test(text)) return [];
    const reader = new Reader(text, place, this.depth + 1);
    reader.filled('');
    this.damaged ||= reader.damaged;
    return reader.inside;
  }

  private giveUp(): void {
    this.damaged = true;
    this.at = this.text.length;
  }

  private pipeline(): Node | undefined {
    let not = false;
    for (let word = this.take(PREFIX); word; word = this.take(PREFIX)) {
      if (word === '!') not = !not;
      this.blanks(false);
    }
    const nodes: Node[] = [];
    let pipe = '';
    do {
      this.blanks(pipe !== '');
      const node = this.command();
      this.blanks(false);
      pipe = this.take(PIPE);
      if (node) nodes.push(node);
      else if (pipe || nodes.length > 0) this.damaged = true;
      if (node && pipe === '|&') node.joined = true;
    } while (pipe);
    const [first, second] = nodes;
    if (!first) return undefined;
    const node = second ? { ...emptyNode('pipe', first.place), parts: nodes.map(alone) } : first;
    if (not) node.not = true;
    return node;
  }

  /** A step, or a block with the redirections behind it, as in `done > log`. */
  private command(): Node | undefined {
    const node = this.node('step');
    const { inside } = this;
    this.inside = node.inside;
    const isBlock = this.block(node);
    for (this.blanks(false); this.goesOn(STEP_ENDS); this.blanks(false)) {
      if (this.match(REDIRECTION)) this.redirect(node);
      else if (isBlock || this.match(/\(/y)) {
        // No word stands behind a block, and no shell behind a word. Whatever it is begins a new step.
        this.damaged = true;
        break;
      } else node.words.push(this.word());
    }
    this.inside = inside;
    const isEmpty = node.words.length + node.outputs.length + node.documents.length === 0;
    return isEmpty && !isBlock ? undefined : node;
  }

  /** Reads whatever begins here with a word of the shell, and tells whether anything did. */
  private block(node: Node): boolean {
    const definition = this.match(DEFINITION);
    if (definition) {
      this.define(node, definition);
      return true;
    }
    if (this.sum()) {
      // `(( n > 2 ))` ends as `test` does.
      const raw = this.text.slice(node.place - this.base, this.at);
      node.words.push({ text: 'test', raw, place: node.place });
      return true;
    }
    const word = this.keyword(OPENER);
    this.at += word.length;
    switch (word) {
      case '':
        return false;
      case '(':
        node.kind = 'shell';
        this.part(node.parts, ')');
        break;
      case '{':
        node.kind = 'group';
        this.part(node.parts, '}');
        break;
      case 'if': {
        node.kind = 'if';
        let closer = 'elif';
        while (closer === 'elif') {
          this.part(node.parts, 'then');
          closer = this.part(node.parts, 'elif', 'else', 'fi');
        }
        if (closer === 'else') this.part(node.parts, 'fi');
        break;
      }
      case 'while':
      case 'until':
        node.kind = word;
        this.part(node.parts, 'do');
        this.part(node.parts, 'done');
        break;
      case 'case':
        this.cases(node);
        break;
      case '[[':
        this.comparison(node);
        break;
      default:
        this.loop(node);
    }
    return true;
  }

  /** Reads a part of a block up to the word that ends it, and gives that word. */
  private part(parts: Script[], ...closers: string[]): string {
    parts.push(this.deeper(() => this.script(closers)));
    const word = this.keyword(CLOSER);
    if (word === '') this.damaged = true;
    this.at += word.length;
    return word;
  }

  /** Whatever can stand in itself is read through here, so no command is too deep for the reader. */
  private deeper<T>(read: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) this.giveUp();
    const result = read();
    this.depth -= 1;
    return result;
  }

  private define(node: Node, [all, named, name = named ?? '']: RegExpExecArray): void {
    node.kind = 'function';
    node.words.push({ text: name, raw: name, place: node.place + all.lastIndexOf(name) });
    this.skip(all.length);
    this.blanks();
    const body = this.deeper(() => this.command());
    if (body) node.parts.push(alone(body));
    else this.damaged = true;
  }

  /** `for name in a b; do ... done`, and `for ((i = 0; i < 3; i++))`, which has no words. */
  private loop(node: Node): void {
    node.kind = 'for';
    this.blanks(false);
    if (!this.sum())
      for (; this.goesOn(/[\n;&|()<>]/y); this.blanks(false)) node.words.push(this.word());
    this.joint();
    this.blanks();
    if (this.take(/\{/y)) this.part(node.parts, '}');
    else {
      if (!this.take(/do(?=\s)/y)) this.damaged = true;
      this.part(node.parts, 'done');
    }
  }

  /** `case word in`, and each arm: `a | b) ... ;;`. */
  private cases(node: Node): void {
    node.kind = 'case';
    this.blanks(false);
    node.words.push(this.word());
    this.blanks();
    if (!this.take(/in(?=\s)/y)) this.damaged = true;
    for (this.blanks(); this.goesOn(/esac/y); this.blanks()) {
      this.take(/\(/y);
      for (this.blanks(); this.goesOn(/\)/y); this.blanks())
        if (!this.take(/[;&|<>]/y)) node.words.push(this.word());
      this.skip(1);
      // The last arm may end without `;;`.
      if (this.part(node.parts, ';;', ';;&', ';&', 'esac') === 'esac') return;
    }
    if (!this.take(/esac/y)) this.damaged = true;
  }

  /** `[[ a > b && c ]]`: its signs compare, and nothing in it is a file, a pipe or a step. */
  private comparison(node: Node): void {
    node.words.push({ text: '[[', raw: '[[', place: node.place });
    for (this.blanks(); this.goesOn(/\]\]/y); this.blanks())
      if (!this.take(/[;&|()<>]/y)) node.words.push(this.word());
    if (!this.take(/\]\]/y)) this.damaged = true;
  }

  /** Goes past `(( ... ))`, which computes. `((cd a; make); ls)` is a shell in a shell, and stays. */
  private sum(): boolean {
    if (!this.match(/\(\(/y)) return false;
    const text = this.text.slice(this.at, this.at + MAX_SUM);
    const end = closing(text, 0);
    if (end < 0 || closing(text, 1) !== end - 1) return false;
    this.inside.push(...this.scriptsIn(text.slice(0, end), this.base + this.at));
    this.at += end + 1;
    return true;
  }

  private redirect(node: Node): void {
    const [all = '', stream, sign = ''] = this.match(REDIRECTION) ?? [];
    this.at += all.length;
    if (this.take(/\(/y)) {
      // `<( )` and `>( )` stand for a file.
      this.part(this.inside, ')');
      return;
    }
    this.blanks(false);
    if (sign.startsWith('>') && this.take(/>\(/y)) {
      this.part(this.inside, ')');
      const script = this.inside.at(-1) ?? { items: [] };
      node.passes = [...(node.passes ?? []), { script, isForErrors: stream === '2' }];
      goesTo(node, { text: '', raw: '', place: this.at }, stream, '>');
      return;
    }
    const word = this.word();
    const { text, raw, place } = word;
    if (sign === '<') node.input = word;
    else if (sign === '<<<') node.documents.push({ text: plain(text), place });
    else if (sign.startsWith('<<'))
      this.waiting.push({
        end: plain(text),
        tabs: sign === '<<-',
        isText: /["'\\]/.test(raw),
        node,
      });
    else if (sign.startsWith('>')) goesTo(node, word, stream, sign);
  }

  /** One word, with everything that the shell puts in it. */
  private word(): Word {
    const from = this.at;
    let text = '';
    while (this.goesOn(WORD_ENDS)) {
      const char = this.text[this.at] ?? '';
      const quote = this.take(QUOTE);
      if (quote) {
        text += quote.endsWith('"')
          ? this.filled('"')
          : this.take(quote === "'" ? SINGLE : ESCAPED_SINGLE);
        this.endQuote();
      } else if (char === '$' || char === '`') text += this.value();
      else if (char === '(') {
        // `list=()` is a list, and `name()` stands where no function can begin.
        if (this.match(/\(\s*\)/y) && !text.endsWith('=')) this.damaged = true;
        text += this.list();
      } else if (char === '\\') text += this.escaped(/[^\n]/);
      else text += this.take(LETTERS) || this.sign(char);
    }
    return { text, raw: this.text.slice(from, this.at), place: this.base + from };
  }

  private endQuote(): void {
    if (!this.take(/["'`]/y)) this.giveUp();
  }

  private sign(char: string): string {
    this.at += 1;
    return SIGNS[char] ?? char;
  }

  /** What a backslash leaves. At the end of a line it goes with the line end. */
  private escaped(kept: RegExp): string {
    const next = this.text[this.at + 1] ?? '';
    this.skip(2);
    return next === '\n' ? '' : kept.test(next) ? next : `\\${next}`;
  }

  /** The text up to this sign, or to the end: in `"..."` and in a here-document. */
  private filled(end: string): string {
    let text = '';
    while (this.at < this.text.length && this.text[this.at] !== end) {
      const char = this.text[this.at] ?? '';
      if (char === '\\') text += this.escaped(/[$`"\\]/);
      else if (char === '$' || char === '`') text += this.value();
      else {
        text += this.take(DOUBLE) || char;
        if (char === '"') this.at += 1;
      }
    }
    return text;
  }

  /** `list=(a b)` and `*(N)`. What it gives is not known, but what runs in it is. */
  private list(): string {
    this.at += 1;
    this.deeper(() => {
      for (this.blanks(); this.goesOn(/\)/y); this.blanks())
        if (!this.take(/[;&|<>]/y)) this.word();
    });
    if (!this.take(/\)/y)) this.damaged = true;
    return LOST;
  }

  /** `$name`, `${name}`, `$( )`, backquotes, or a plain `$`. */
  private value(): string {
    if (this.take(/`/y)) return this.backquoted();
    if (this.take(/\$(?=\()/y)) {
      if (this.sum()) return LOST;
      this.at += 1;
      const from = this.at;
      this.part(this.inside, ')');
      return substituted(this.text.slice(from, this.at - 1));
    }
    const name = this.name();
    if (name) return `${VAR}${name}${END}`;
    if (!this.take(/\$\{/y)) return this.take(/\$/y);
    // `${name:-other}`: what it gives is not known.
    for (let depth = 1; depth > 0 && this.at < this.text.length; ) {
      const char = this.text[this.at];
      this.skip(char === '\\' ? 2 : 1);
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
    }
    return LOST;
  }

  /** The name of a variable, or of the status of one part of a pipe. */
  private name(): string {
    const [status, zsh, first, own = zsh, digit = first] = this.match(PIPESTATUS) ?? [];
    const [variable, bare, inBraces = ''] = this.match(VARIABLE) ?? [];
    this.at += (status ?? variable ?? '').length;
    if (status === undefined) return bare ?? inBraces;
    return `${own} ${Number(digit) + (own === 'PIPESTATUS' ? 1 : 0)}`;
  }

  private backquoted(): string {
    const place = this.base + this.at;
    const raw = this.take(BACKQUOTED);
    this.endQuote();
    // A backslash keeps only these from the shell. Behind one the places are a little too small.
    const script = raw.replace(/\\([$`\\])/g, '$1');
    this.deeper(() => {
      if (this.depth > MAX_DEPTH) return;
      const { items, damaged } = new Reader(script, place, this.depth).read();
      this.inside.push({ items });
      this.damaged ||= damaged;
    });
    return substituted(script);
  }
}

const emptyNode = (kind: Kind, place: number): Node => ({
  kind,
  place,
  words: [],
  outputs: [],
  documents: [],
  inside: [],
  parts: [],
});

const alone = (node: Node): Script => ({ items: [{ node, joint: '' }] });

/** `a && b &`: both of them go on behind the shell, as one. */
function together(items: Script['items']): Script['items'][number] {
  const last = items.at(-1);
  if (last) last.joint = '';
  const node = { ...emptyNode('shell', items[0]?.node.place ?? 0), parts: [{ items }] };
  return { node, joint: '&' };
}

/** Notes where the words of a step and its complaints go. `sign`: `>`, `>>`, `>|` or `>&`. */
function goesTo(node: Node, target: Word, stream: string | undefined, sign: string): void {
  const { text } = target;
  const isShared = sign === '>&';
  const isErrors = stream === '2';
  const isWords = stream === undefined || stream === '1';
  if (isShared && /^\d$/.test(text)) {
    if (isWords && text === '2') node.beside = true;
    // `2>&1`: the complaints go where the words go now.
    if (!isErrors || text !== '1') return;
    if (node.noWords) node.noErrors = true;
    else node.joined = true;
    return;
  }
  // `2>&-` closes the stream, and what is printed there is gone.
  const isClosed = isShared && text === '-';
  if (text && !isClosed)
    node.outputs.push({
      ...target,
      ...(sign === '>>' ? { adds: true } : {}),
      ...(isErrors ? { isForErrors: true } : {}),
    });
  if (/^\/dev\/(?:tty|stdout|stderr|fd\/\d)$/.test(text)) return;
  const isBoth = stream === '&' || (isShared && !isClosed);
  if (isBoth || isWords) node.noWords = true;
  if (isBoth || isErrors) node.noErrors = true;
}

/** The place of the bracket that closes the one at `open`, past quotes. -1: none does. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const char = text[at];
    if (char === '\\') at += 1;
    else if (char === "'") {
      at = text.indexOf("'", at + 1);
      if (at < 0) return -1;
    } else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
}

/** What `$( )` gives, as a word, where that is plain. */
function substituted(script: string): string {
  const text = script.trim();
  if (/^mktemp\b/.test(text)) return TEMPORARY;
  if (text === 'pwd') return `${VAR}PWD${END}`;
  const [, from = 1, to = 0] = /^seq (?:(\d{1,6}) )?(\d{1,6})$/.exec(text) ?? [];
  if (Number(from) <= Number(to)) return `${OPEN}${from}..${to}${CLOSE}`;
  return LOST;
}

/** A pattern that fits this text and no other. */
export const literally = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Puts the signs of the shell back as they were written. */
export const plain = (text: string): string =>
  text.replace(ANY_MARK, (found) => WRITTEN[found] ?? found);

/** Whether all of a word stands in the command: it holds no variable and no value of `$( )`. */
export const isToldWhole = (text: string): boolean => !text.includes(VAR) && !text.includes(LOST);

const VALUES = new RegExp(`${VAR}[^${END}]*${END}|${LOST}`, 'g');
/** Whether nothing of a text stands in the command: it is one value, or several. */
export const isOnlyValues = (text: string): boolean => text.replace(VALUES, '').trim() === '';

/** All steps and blocks of a command, also those in functions and in `$( )`. */
export function* nodesOf({ items }: Script): Generator<Node> {
  for (const { node } of items) {
    for (const inside of node.inside) yield* nodesOf(inside);
    yield node;
    for (const part of node.parts) yield* nodesOf(part);
  }
}

export function* stepsOf(script: Script): Generator<Node> {
  for (const node of nodesOf(script)) if (node.kind === 'step') yield node;
}

/** Words with what stands in quotes blank, for rules that look for words. */
export const blanked = (words: readonly Word[]): string =>
  words.map(({ raw }) => raw.replace(QUOTED, (text) => ' '.repeat(text.length))).join(' ');
