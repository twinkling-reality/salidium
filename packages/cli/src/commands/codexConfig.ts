import { isDeepStrictEqual } from 'node:util';

/*
 * The one table Salidium owns in Codex's `config.toml`, changed without rewriting anything else.
 * The file is a person's own, with comments and settings Salidium knows nothing about, so it is
 * read by where each part starts and ends, and only the characters of Salidium's own values change.
 */

interface Entry {
  /** The key below its table. */
  path: string[];
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
  /** A decoded string, or a list of what it holds. Anything else is `undefined`. */
  value: unknown;
}

interface Table {
  path: string[];
  array: boolean;
  start: number;
  /** Where the line after the header starts. */
  bodyStart: number;
  entries: Entry[];
}

const SERVERS = 'mcp_servers';
const NAME = 'salidium';
const ESCAPES: Record<string, string> = {
  b: '\b',
  t: '\t',
  n: '\n',
  f: '\f',
  r: '\r',
  e: '\x1b',
  '"': '"',
  '\\': '\\',
};
const LONG_ESCAPES: Record<string, number> = { x: 2, u: 4, U: 8 };
const SCALAR =
  /(?:true|false|[+-]?(?:inf|nan)|0x[\da-f](?:_?[\da-f])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:e[+-]?\d(?:_?\d)*)?)(?=[\s,\]}#]|$)/iy;

/** Reads a whole file, or throws with the line that is not TOML. */
function scan(text: string): Table[] {
  let pos = 0;
  const fail = (what: string): never => {
    throw new Error(`line ${text.slice(0, pos).split('\n').length} is not valid TOML: ${what}`);
  };
  const space = () => {
    while (text[pos] === ' ' || text[pos] === '\t') pos++;
  };
  const comment = () => {
    if (text[pos] === '#') while (pos < text.length && text[pos] !== '\n') pos++;
  };
  const newline = (): boolean => {
    const length = text[pos] === '\n' ? 1 : text.startsWith('\r\n', pos) ? 2 : 0;
    pos += length;
    return length > 0;
  };
  const blank = () => {
    do {
      space();
      comment();
    } while (newline());
  };
  const endLine = () => {
    space();
    comment();
    if (!newline() && pos < text.length) fail('more than one value on a line');
  };

  const string = (): string => {
    const quote = text[pos] as string;
    const long = text.startsWith(quote.repeat(3), pos);
    const close = long ? quote.repeat(3) : quote;
    pos += close.length;
    let out = '';
    while (!text.startsWith(close, pos)) {
      const char = text[pos];
      if (char === undefined || (!long && char === '\n')) return fail('a string is not closed');
      pos++;
      if (char !== '\\' || quote === "'") {
        out += char;
        continue;
      }
      const code = text[pos++] ?? '';
      const digits = LONG_ESCAPES[code];
      if (digits) {
        const hex = text.slice(pos, pos + digits);
        const point =
          /^[\da-f]+$/i.test(hex) && hex.length === digits ? Number.parseInt(hex, 16) : -1;
        if (point < 0 || point > 0x10ffff) return fail('an escape in a string');
        out += String.fromCodePoint(point);
        pos += digits;
      } else if (ESCAPES[code] !== undefined) {
        out += ESCAPES[code];
      } else if (long && /^[ \t]*\r?\n/.test(text.slice(pos - 1, pos + 200))) {
        while (/\s/.test(text[pos] ?? '')) pos++;
      } else {
        return fail('an escape in a string');
      }
    }
    pos += close.length;
    // Up to two quotes may stand right before the closing three.
    if (long) for (let extra = 0; extra < 2 && text[pos] === quote; extra++) pos++;
    return out;
  };

  const key = (): string[] => {
    const path: string[] = [];
    for (;;) {
      space();
      if (text[pos] === '"' || text[pos] === "'") {
        if (text.startsWith((text[pos] as string).repeat(3), pos)) return fail('a key');
        path.push(string());
      } else {
        const bare = /[\w-]+/y;
        bare.lastIndex = pos;
        const word = bare.exec(text)?.[0];
        if (!word) return fail('a key');
        path.push(word);
        pos += word.length;
      }
      space();
      if (text[pos] !== '.') return path;
      pos++;
    }
  };

  const value = (): unknown => {
    const char = text[pos];
    if (char === '"' || char === "'") return string();
    if (char === '[' || char === '{') {
      const close = char === '[' ? ']' : '}';
      const items: unknown[] = [];
      pos++;
      for (blank(); text[pos] !== close; blank()) {
        if (char === '{') {
          key();
          if (text[pos++] !== '=') return fail('a key without a value');
          space();
        }
        items.push(value());
        blank();
        if (text[pos] === ',') pos++;
        else if (text[pos] !== close) return fail(`a missing "${close}"`);
      }
      pos++;
      return char === '[' ? items : undefined;
    }
    SCALAR.lastIndex = pos;
    const scalar = SCALAR.exec(text)?.[0];
    if (!scalar) return fail('a value');
    pos += scalar.length;
    return undefined;
  };

  const tables: Table[] = [{ path: [], array: false, start: 0, bodyStart: 0, entries: [] }];
  for (;;) {
    blank();
    if (pos >= text.length) break;
    const start = text.lastIndexOf('\n', pos - 1) + 1;
    if (text[pos] === '[') {
      const array = text.startsWith('[[', pos);
      pos += array ? 2 : 1;
      const path = key();
      if (!text.startsWith(array ? ']]' : ']', pos)) fail('a table header');
      pos += array ? 2 : 1;
      endLine();
      tables.push({ path, array, start, bodyStart: pos, entries: [] });
      continue;
    }
    const path = key();
    if (text[pos++] !== '=') fail('a key without a value');
    space();
    const valueStart = pos;
    const decoded = value();
    const valueEnd = pos;
    endLine();
    tables.at(-1)?.entries.push({ path, start, end: pos, valueStart, valueEnd, value: decoded });
  }
  refuseRepeats(tables);
  return tables;
}

const id = (path: readonly string[]) => JSON.stringify(path);
const within = (path: readonly string[], parent: readonly string[]) =>
  parent.every((part, index) => path[index] === part);

/** A file that sets one thing twice stops Codex from starting, so it is as broken as a bad line. */
function refuseRepeats(tables: readonly Table[]): void {
  const values = new Set<string>();
  const headers = new Set<string>();
  const twice = (path: readonly string[]): never => {
    throw new Error(`it sets ${path.join('.')} twice, which is not valid TOML`);
  };
  for (const table of tables) {
    if (table.array) {
      // Each [[name]] starts afresh.
      for (const seen of [values, headers])
        for (const path of seen)
          if (within(JSON.parse(path) as string[], table.path)) seen.delete(path);
    } else if (table.path.length > 0) {
      if (headers.has(id(table.path))) twice(table.path);
      headers.add(id(table.path));
    }
    for (let length = 1; length <= table.path.length; length++)
      if (values.has(id(table.path.slice(0, length)))) twice(table.path);
    for (const entry of table.entries) {
      const path = [...table.path, ...entry.path];
      if (headers.has(id(path))) twice(path);
      for (let length = table.path.length + 1; length <= path.length; length++)
        if (values.has(id(path.slice(0, length)))) twice(path);
      values.add(id(path));
    }
  }
}

interface Found {
  tables: Table[];
  /** `[mcp_servers.salidium]`, however it is spelled. */
  own: Table | undefined;
}

function find(text: string): Found {
  const tables = scan(text);
  const path = [SERVERS, NAME];
  for (const table of tables) {
    if (within(table.path, path)) {
      if (table.array) throw new Error(`it has ${SERVERS}.${NAME} as a list of tables`);
      continue;
    }
    if (table.array && within(path, table.path) && table.path.length > 0)
      throw new Error(`it has ${table.path.join('.')} as a list of tables`);
    for (const entry of table.entries) {
      const full = [...table.path, ...entry.path];
      if (within(full, path) || (full.length < path.length && within(path, full)))
        throw new Error(
          `it sets ${full.join('.')} on a line of its own, outside a [${SERVERS}.${NAME}] table, which Salidium does not edit`,
        );
    }
  }
  return { tables, own: tables.find((table) => id(table.path) === id(path)) };
}

function entryOf(table: Table | undefined, key: string): Entry | undefined {
  return table?.entries.find((entry) => id(entry.path) === id([key]));
}

/** Everything in the file that is not Salidium's to change, to compare before with after. */
function others(text: string, tables: readonly Table[], isOwn: (path: string[]) => boolean) {
  return tables.flatMap((table) => {
    const entries = table.entries
      .filter((entry) => !isOwn([...table.path, ...entry.path]))
      .map((entry) => [entry.path, text.slice(entry.valueStart, entry.valueEnd)]);
    return isOwn(table.path) ? entries : [[table.path, table.array], ...entries];
  });
}

export interface ServerCommand {
  command: string;
  args: string[];
}

/** What Codex is told to run for Salidium now, or `undefined` when it has no entry. */
export function readCodexServer(text: string): Record<string, unknown> | undefined {
  const { own } = find(text);
  if (!own) return undefined;
  const url = entryOf(own, 'url');
  return {
    command: entryOf(own, 'command')?.value,
    args: entryOf(own, 'args')?.value,
    ...(url ? { url: url.value } : {}),
  };
}

/** The file with Salidium's command and arguments set, and every other character as it was. */
export function setCodexServer(text: string, server: ServerCommand): string {
  const { tables, own } = find(text);
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const wanted = [
    ['command', JSON.stringify(server.command)],
    ['args', `[${server.args.map((arg) => JSON.stringify(arg)).join(', ')}]`],
  ] as const;
  let next: string;
  if (own) {
    if (entryOf(own, 'url'))
      throw new Error(`its ${SERVERS}.${NAME} is a server at a url, which is not Salidium's own`);
    const missing = wanted.filter(([key]) => !entryOf(own, key));
    const edits = wanted.flatMap(([key, value]) => {
      const entry = entryOf(own, key);
      return entry ? [{ start: entry.valueStart, end: entry.valueEnd, value }] : [];
    });
    if (missing.length > 0) {
      const lines = missing.map(([key, value]) => `${key} = ${value}${newline}`).join('');
      const joined = text[own.bodyStart - 1] === '\n' ? lines : `${newline}${lines}`;
      edits.push({ start: own.bodyStart, end: own.bodyStart, value: joined });
    }
    next = text;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      next = next.slice(0, edit.start) + edit.value + next.slice(edit.end);
  } else {
    const gap = text === '' ? '' : text.endsWith('\n') ? newline : newline.repeat(2);
    const lines = [`[${SERVERS}.${NAME}]`, ...wanted.map(([key, value]) => `${key} = ${value}`)];
    next = `${text}${gap}${lines.map((line) => line + newline).join('')}`;
  }
  const isOwn = (path: string[]) =>
    id(path) === id([SERVERS, NAME]) ||
    wanted.some(([key]) => id(path) === id([SERVERS, NAME, key]));
  const after = find(next);
  if (
    !isDeepStrictEqual(readCodexServer(next), { command: server.command, args: server.args }) ||
    !isDeepStrictEqual(others(text, tables, isOwn), others(next, after.tables, isOwn))
  )
    throw new Error('Salidium could not change it without changing something else');
  return next;
}

/** The file without Salidium's table and what is below it, and every other character as it was. */
export function removeCodexServer(text: string): string {
  const { tables } = find(text);
  const isOwn = (path: string[]) => within(path, [SERVERS, NAME]);
  let next = text;
  for (const table of tables.filter((candidate) => isOwn(candidate.path)).reverse()) {
    // A comment after the last value most likely introduces the table that follows.
    const end = table.entries.at(-1)?.end ?? table.bodyStart;
    const before = next.slice(0, table.start);
    const after = next.slice(end);
    const gap = /(?:^|\n)(\r?\n)$/.exec(before)?.[1];
    next =
      gap && /^(?:\r?\n|$)/.test(after) ? before.slice(0, -gap.length) + after : before + after;
  }
  if (!isDeepStrictEqual(others(text, tables, isOwn), others(next, find(next).tables, isOwn)))
    throw new Error('Salidium could not change it without changing something else');
  return next;
}
