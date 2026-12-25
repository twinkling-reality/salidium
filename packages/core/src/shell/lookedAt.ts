import type { Token } from './scriptWrites.ts';

/** Calls that only look at the name of a file, or at the file. */
const LOOKS =
  /(?:^|\.)(?:exists(?:Sync)?|is_?(?:file|dir)|l?stat(?:Sync)?|access(?:Sync)?|getsize|readFile(?:Sync)?|createReadStream|file_get_contents|load_dotenv|dotenv_values|loadEnvFile|config|starts_?with|ends_?with|includes|has|index_?of|fnmatch|ignore_patterns|match|test|print|log|len|any|all)$/i;
/** Calls that give the same names back. */
const SAME =
  /(?:^|\.)(?:(?:Pure|Posix)?Path|join|joinpath|resolve|normalize|abspath|str|String|set|Set|frozenset|list|tuple|sorted|reversed|enumerate|entries|keys|values|items|from|split|strip|trim)$/;
/** What stands behind a value that is only asked something. */
const ASKED =
  /^(?:read_text|read_bytes|exists|is_file|is_dir|stat|name|stem|suffix|has|includes|indexOf|index|count|startswith|endswith|startsWith|endsWith|length|size)$/;
const ADDS = /^(?:append|push|add|extend|insert|unshift)$/;
/** Calls that put their value into a file as its text. */
const WRITES_TEXT = /\.(?:write|writelines|write_text)$/;
const WRITES_SECOND = /(?:^|\.)(?:write|append|output)File(?:Sync)?$|^(?:Bun|File)\.write$/;
const MAX_DEPTH = 8;
/** Longest expression followed. */
const MAX_TOKENS = 60;

/**
 * Tells of a place in a script whether the value there is never the name of a file that is written:
 * it is only compared, looked up or read, also by way of a variable, a list or a loop. What cannot
 * be followed may be written.
 */
export function lookedAt(tokens: readonly Token[]): (at: number) => boolean {
  const mark = (i: number) => {
    const token = tokens[i];
    return token?.kind === 'mark' ? token.text : undefined;
  };
  const name = (i: number) => {
    const token = tokens[i];
    return token?.kind === 'name' ? token.text : undefined;
  };

  /** The bracket around each place, the one that belongs to each bracket, and where names stand. */
  const around: number[] = [];
  const other = new Map<number, number>();
  const places = new Map<string, number[]>();
  const open: number[] = [];
  const stands = (text: string, i: number) => {
    const list = places.get(text);
    if (list) list.push(i);
    else places.set(text, [i]);
  };
  for (const [i, token] of tokens.entries()) {
    if (token.kind === 'mark' && /^[)\]}]$/.test(token.text)) {
      const from = open.pop();
      if (from !== undefined) {
        other.set(from, i);
        other.set(i, from);
      }
    }
    around[i] = open.at(-1) ?? -1;
    if (token.kind === 'mark' && /^[([{]$/.test(token.text)) open.push(i);
    if (token.kind === 'name') stands(token.text, i);
    if (token.kind === 'string')
      for (const part of token.parts)
        if ('hole' in part)
          for (const [text] of part.hole.matchAll(/[A-Za-z_$][\w$]*/g)) stands(text, i);
  }

  /** Where the name of a call begins whose bracket opens at `i`, as at `os` in `os.path.join(`. */
  const calleeFrom = (i: number): number => {
    let from = i;
    while (from > 0 && i - from < MAX_TOKENS && (name(from - 1) ?? mark(from - 1)) !== undefined) {
      const before = mark(from - 1);
      if (before === '.') from -= 1;
      else if (name(from - 1) !== undefined && (from === i || mark(from) === '.')) from -= 1;
      else if ((before === ')' || before === ']') && mark(from) === '.')
        from = other.get(from - 1) ?? from - 1;
      else break;
    }
    return from;
  };
  const calleeOf = (i: number): string => {
    let text = '';
    for (let k = i - 1; k >= 0 && (name(k) !== undefined || mark(k) === '.'); k -= 1) {
      if (name(k) !== undefined && text !== '' && !text.startsWith('.')) break;
      text = `${name(k) ?? '.'}${text}`;
    }
    return text;
  };
  const isCall = (bracket: number): boolean =>
    mark(bracket) === '(' &&
    /^(?!(?:in|of|return|and|or|not|if|else)$)/.test(name(bracket - 1) ?? 'in');
  const nth = (at: number, bracket: number): number => {
    let count = 0;
    for (let i = at - 1; i > bracket && at - i < 1000; i -= 1)
      if (mark(i) === ',' && around[i] === bracket) count += 1;
    return count;
  };

  const known = new Map<string, boolean>();
  const isNameLooked = (text: string, depth: number): boolean => {
    const before = known.get(text);
    if (before !== undefined) return before;
    // A name that is made of itself, as in `text = text + line`, adds nothing.
    known.set(text, true);
    const uses = places.get(text) ?? [];
    const looked =
      uses.length <= 1000 &&
      uses.every((i) => {
        if (mark(i - 1) === '.') return true;
        let sets = i + 1;
        if (mark(sets) === ':') while (sets < i + 12 && mark(sets) !== '=') sets += 1;
        const isSet =
          mark(sets) === '=' && !/^[=>]$/.test(mark(sets + 1) ?? '') && nameThatIsSet(sets) === i;
        const isAdded = mark(i + 1) === '+' && mark(i + 2) === '=';
        const isItem = /^(?:const|let|var|for)$/.test(name(i - 1) ?? '');
        if (tokens[i]?.kind === 'name' && (isSet || isAdded || isItem || isLoopItem(i)))
          return true;
        return isLooked(i, depth + 1);
      });
    known.set(text, looked);
    return looked;
  };
  /** The `for` of a loop whose `in` or `of` stands at `i`. */
  const loopOf = (i: number): number => {
    for (let k = i - 1; k >= 0 && i - k < 14; k -= 1) {
      if (name(k) === 'for') return k;
      const isTarget =
        name(k) !== undefined && !/^(?:not|if|and|or|in|while|return)$/.test(name(k) ?? '');
      if (!isTarget && !/^[,()[\]]$/.test(mark(k) ?? '')) return -1;
    }
    return -1;
  };
  const isLoopItem = (i: number): boolean => {
    let k = i + 1;
    while (k < i + 12 && (/^[,)\]]$/.test(mark(k) ?? '') || !/^(?:in|of)$/.test(name(k) ?? 'in')))
      k += 1;
    return /^(?:in|of)$/.test(name(k) ?? '') && loopOf(k) >= 0 && loopOf(k) < i;
  };
  const areItemsLooked = (from: number, to: number, depth: number): boolean => {
    for (let i = from; i < to; i += 1) {
      const text = name(i);
      if (text !== undefined && !/^(?:const|let|var)$/.test(text) && !isNameLooked(text, depth))
        return false;
    }
    return true;
  };

  function isLooked(at: number, depth: number): boolean {
    let from = at;
    let to = at;
    for (let round = 0; round < MAX_TOKENS; round += 1) {
      if (depth > MAX_DEPTH) return false;
      const next = name(to + 2);
      if (mark(to + 1) === '.' && next !== undefined) {
        if (ASKED.test(next)) return true;
        if (ADDS.test(next)) return from === at && to === at && name(at) !== undefined;
        if (SAME.test(next) && mark(to + 3) === '(') {
          to = other.get(to + 3) ?? tokens.length;
          continue;
        }
        const item = /^(?:forEach|some|every)$/.test(next)
          ? mark(to + 4) === '('
            ? to + 5
            : to + 4
          : -1;
        return item > 0 && name(item) !== undefined && areItemsLooked(item, item + 1, depth);
      }
      if (/^[+/]$/.test(mark(to + 1) ?? '') && mark(to + 2) !== '=') {
        to = endOfValue(to + 2);
        if (to - from > MAX_TOKENS) return false;
        continue;
      }
      if (/^(?:in|not)$/.test(name(to + 1) ?? '')) return true;
      if (/^[=!]$/.test(mark(to + 1) ?? '') && mark(to + 2) === '=') return true;

      // The names that a function takes, as in `(name) =>`.
      if (mark(to + 1) === '=' && mark(to + 2) === '>') return true;

      const before = mark(from - 1);
      const word = name(from - 1);
      if (word === 'case') return true;
      if (word === 'new' || word === 'await') {
        from -= 1;
        continue;
      }
      if (word === 'in' || word === 'of') {
        const loop = loopOf(from - 1);
        return loop < 0 ? word === 'in' : areItemsLooked(loop + 1, from - 1, depth);
      }
      if (before === '=' && /^[=!]$/.test(mark(from - 2) ?? '')) return true;
      if (before === '=' && !/^[<>*-]$/.test(mark(from - 2) ?? '')) {
        const set = nameThatIsSet(mark(from - 2) === '+' ? from - 2 : from - 1);
        const isArgument = /^[(,]$/.test(mark(set - 1) ?? '') && isCall(around[set] ?? -1);
        if (!isArgument) return set >= 0 && isNameLooked(name(set) ?? '', depth);
      }
      if (/^[+/]$/.test(before ?? '')) {
        from = startOfValue(from - 2);
        if (to - from > MAX_TOKENS) return false;
        continue;
      }
      const bracket = around[from] ?? -1;
      if (bracket < 0 || !/^(?:[([{,:=]|undefined)$/.test(String(before))) return false;
      if (isCall(bracket)) {
        const callee = calleeOf(bracket);
        const place = nth(from, bracket);
        if (WRITES_SECOND.test(callee)) return place > 0;
        if (LOOKS.test(callee) || WRITES_TEXT.test(callee)) return true;
        if (/(?:^|\.)open(?:Sync)?$/.test(callee)) return place === 0 && !opensToWrite(to + 1);
        const list = bracket - 3;
        if (
          ADDS.test(name(bracket - 1) ?? '') &&
          mark(bracket - 2) === '.' &&
          name(list) !== undefined
        )
          return mark(list - 1) !== '.' && isNameLooked(name(list) ?? '', depth);
        if (!SAME.test(callee)) return false;
        from = calleeFrom(bracket);
      } else from = bracket;
      to = other.get(bracket) ?? tokens.length;
    }
    return false;
  }

  /** The end of the value at `i`, as of `a.b(c)`, and the start of the one that ends there. */
  function endOfValue(i: number): number {
    let to = other.get(i) ?? i;
    for (;;) {
      if (mark(to + 1) === '.' && name(to + 2) !== undefined) to += 2;
      else if (/^[([]$/.test(mark(to + 1) ?? ''))
        to = Math.max(to + 1, other.get(to + 1) ?? tokens.length);
      else return to;
    }
  }
  function startOfValue(i: number): number {
    const from = other.get(i);
    if (from !== undefined && from < i) return calleeFrom(from);
    return mark(i - 1) === '.' ? calleeFrom(i + 1) : i;
  }
  /** The name in `name =` and `name: type =`, with the `=` at `i`. */
  function nameThatIsSet(i: number): number {
    if (name(i - 1) !== undefined && !/^[.:]$/.test(mark(i - 2) ?? '')) return i - 1;
    for (let k = i - 1; k > 0 && i - k < 12; k -= 1)
      if (mark(k) === ':' && around[k] === around[i]) return name(k - 1) !== undefined ? k - 1 : -1;
    return -1;
  }
  /** Whether the mode behind a name in `open(name, mode)` is one that writes. */
  function opensToWrite(i: number): boolean {
    if (mark(i) !== ',') return false;
    const mode = tokens[i + (name(i + 1) === 'mode' ? 3 : 1)];
    if (name(i + 1) === 'encoding') return false;
    const [first] = mode?.kind === 'string' ? mode.parts : [];
    return !(first && 'text' in first) || /[wax+]/.test(first.text);
  }

  return (at) => isLooked(at, 0);
}
