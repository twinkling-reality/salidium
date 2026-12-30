/**
 * What a framework hands to a function by its place or its signature, without a word in its body that
 * says so: the `searchParams` of a page in Next.js, and `@Query('q') q` in a controller of NestJS.
 */
import { extractCallArgs, findMatchingDelim } from './call-text.ts';
import type { DataflowSinkKind } from './dataflow.ts';

/** A name that holds what a request says from the first line of a function on. */
export interface Given {
  readonly name: string;
  /** The dangerous calls that it cannot harm. */
  readonly harmlessIn?: readonly DataflowSinkKind[];
  /** Its fields that are checked before the function runs. */
  readonly checked?: readonly string[];
}

const NEXT_ROUTE = /(?:^|\/)app\/(?:.*\/)?route\.[cm]?[jt]sx?$/;
const NEXT_PAGE = /(?:^|\/)app\/(?:.*\/)?(?:page|layout)\.[cm]?[jt]sx?$/;
const NEXT_METHOD = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const NEXT_SERVER_PROPS = 'getServerSideProps';
/** Next.js hands a part of the address to a page as it was sent, so that no `/` can be in it. */
const STILL_ENCODED: readonly DataflowSinkKind[] = ['fs-path'];

/** Whether a function of a file can be given something here. */
export function mayBeGiven(path: string, text: string): boolean {
  if (NEXT_ROUTE.test(path) || NEXT_PAGE.test(path)) return /params/i.test(text);
  return text.includes(NEXT_SERVER_PROPS) || isController(text);
}

/** Whether a file holds a controller of NestJS. */
export const isController = (text: string): boolean =>
  text.includes('Controller(') && /@(?:Rest|Json)?Controller\(/.test(text);

/** The parameters of the function `name` as they are written, from the text of its signature. */
export function writtenParams(head: string, name: string): string[] {
  const at = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*(?:<[^()]{0,200}>)?\\s*\\(`);
  const m = at.exec(head);
  return extractCallArgs(head, m ? m.index + m[0].length - 1 : head.indexOf('('));
}

/** What Next.js gives to a function. `isDefault` says that it is what the file exports by default. */
export function givenByNext(
  path: string,
  name: string,
  params: readonly string[],
  isDefault: boolean,
): Given[] {
  if (name === NEXT_SERVER_PROPS) return fieldsOf(params[0], ['query', 'params']);
  if (NEXT_ROUTE.test(path) && NEXT_METHOD.test(name)) return fieldsOf(params[1], ['params']);
  if (!NEXT_PAGE.test(path) || (!isDefault && name !== 'generateMetadata')) return [];
  return [
    ...fieldsOf(params[0], ['params']).map((g) => ({ ...g, harmlessIn: STILL_ENCODED })),
    ...fieldsOf(params[0], ['searchParams']),
  ];
}

/** The name of what a file exports by default, when it stands in a line of its own. */
export function defaultExport(path: string, text: string): string | null {
  if (!NEXT_PAGE.test(path)) return null;
  return (
    /^export\s+default\s+(?!async\b|function\b)([A-Za-z_$][\w$]*)\s*;?\s*$/m.exec(text)?.[1] ?? null
  );
}

/**
 * The names that hold these fields of a parameter: `params` of `{ params }`, `id` of
 * `{ params: { id } }`, and `props.params` of `props`.
 */
function fieldsOf(param: string | undefined, fields: readonly string[]): Given[] {
  if (!param) return [];
  if (!param.startsWith('{')) {
    const name = /^[A-Za-z_$][\w$]*/.exec(param)?.[0];
    return name ? fields.map((field) => ({ name: `${name}.${field}` })) : [];
  }
  return takenApart(param)
    .filter(({ field }) => fields.includes(field))
    .flatMap(({ into }) =>
      into.startsWith('{') ? takenApart(into).map((inner) => inner.into) : [into],
    )
    .filter((name) => /^[A-Za-z_]\w*$/.test(name))
    .map((name) => ({ name }));
}

/** The fields that `{ a, b: c, ...rest }: Type` takes out of an object, and into what. */
function takenApart(pattern: string): { field: string; into: string }[] {
  const end = findMatchingDelim(pattern, 0, '{', '}');
  if (end < 0) return [];
  const out: { field: string; into: string }[] = [];
  for (const part of extractCallArgs(`(${pattern.slice(1, end)})`, 0)) {
    const [, field, into] = /^(\w+)\s*(?::\s*(\{.*\}|\w+))?/.exec(part.trim()) ?? [];
    if (field) out.push({ field, into: into ?? field });
  }
  return out;
}

const NEST_READS = /^(?:Param|Query|Body|Headers)$/;
/** What stands in the decorator besides the name of a field and leaves a text as it is. */
const NEST_LEAVES = /^(?:['"`]|(?:new\s+)?(?:DefaultValuePipe|ValidationPipe)\b)/;
const NO_TEXT = /^(?:number|boolean|bigint|Date)\b/;

/**
 * What a method of a controller of NestJS is given by `@Param`, `@Query`, `@Body` and `@Headers`. A
 * value with the type of a number, or behind a pipe that makes or checks it, is left out. `checkedIn`
 * names the fields of a class that are checked by their decorators.
 */
export function givenByNest(
  params: readonly string[],
  checkedIn: (type: string) => readonly string[],
): Given[] {
  const out: Given[] = [];
  for (const param of params) {
    let rest = param.trim();
    let reads = false;
    let leaves = true;
    for (let m = /^@([\w.]+)\s*(\()?/.exec(rest); m; m = /^@([\w.]+)\s*(\()?/.exec(rest)) {
      const open = m[2] ? m[0].length - 1 : -1;
      if (NEST_READS.test(m[1] ?? '')) {
        reads = true;
        leaves &&= extractCallArgs(rest, open).every((arg) => NEST_LEAVES.test(arg.trim()));
      }
      const close = open < 0 ? m[0].length - 1 : findMatchingDelim(rest, open, '(', ')');
      if (close < 0) break;
      rest = rest.slice(close + 1).trim();
    }
    if (!reads || !leaves) continue;
    const end = rest.startsWith('{') ? findMatchingDelim(rest, 0, '{', '}') + 1 : 0;
    const [, one, type = ''] = /^([\w$]*)\s*[?!]?\s*(?::\s*([^=]+))?/.exec(rest.slice(end)) ?? [];
    if (NO_TEXT.test(type)) continue;
    const checked = /^[A-Z]\w*$/.test(type.trim()) ? checkedIn(type.trim()) : [];
    if (end > 0) {
      for (const { field, into } of takenApart(rest))
        if (/^\w+$/.test(into) && !checked.includes(field)) out.push({ name: into });
    } else if (one) out.push({ name: one, checked });
  }
  return out;
}

const CHECKS_A_FIELD =
  /@(?:IsIn|IsEnum|IsInt|IsNumber|IsNumberString|IsBoolean|IsBooleanString|IsUUID|IsDate|IsDateString|IsISO\w+|IsPositive|IsAlpha|IsAlphanumeric|IsMongoId|IsHexadecimal|Matches|Min|Max)\(|@Type\(\(\)\s*=>\s*(?:Number|Boolean|Date)\)/;

/** The fields of a class that hold no free text: they are no text at all, or a decorator checks them. */
export function checkedFields(body: string): string[] {
  const out: string[] = [];
  let above = '';
  for (const line of body.split('\n').slice(1)) {
    const field =
      /^\s*(?:@.*\)\s+)?(?:(?:public|readonly)\s+)*([A-Za-z_]\w*)\s*[?!]?\s*:\s*([^=;]+)/.exec(
        line,
      );
    if (!field) {
      above = line.trim() ? `${above}\n${line}` : '';
      continue;
    }
    if (CHECKS_A_FIELD.test(`${above}\n${line}`) || NO_TEXT.test(field[2] ?? ''))
      out.push(field[1] ?? '');
    above = '';
  }
  return out;
}

const GO_CONTEXT =
  /(?<![\w.])([A-Za-z_]\w*)\s+(?:\*gin\.Context|echo\.Context|\*?fiber\.Ctx)(?!\w)/g;
/** Only a handler has both. A client has the request that it sends. */
const GO_HANDLER = /\bhttp\.ResponseWriter\s*,\s*([A-Za-z_]\w*)\s+\*http\.Request\b/g;
const GO_SAYS =
  '(?:URL\\.(?:Path|RawQuery)(?!\\w)|URL\\.Query\\(|(?:FormValue|PostFormValue|PathValue|Header\\.Get)\\()';
/** The name of a field stands in it. `c.Query("SELECT ...")` asks a database. */
const GO_FIELD =
  '(?:Query|DefaultQuery|QueryParam|Params?|PostForm|DefaultPostForm|FormValue|GetHeader)\\(\\s*"[^"\\s]*"\\s*[,)]';

/** How a Go file reads a request: by the names that its handlers give to the request or the context. */
export function goRequestReads(text: string): RegExp | null {
  const namesBy = (pattern: RegExp) =>
    [...new Set([...text.matchAll(pattern)].map((m) => m[1] ?? ''))].join('|');
  const requests = text.includes('http.ResponseWriter') ? namesBy(GO_HANDLER) : '';
  const contexts = /\b(?:gin|echo|fiber)\./.test(text) ? namesBy(GO_CONTEXT) : '';
  const ways = [
    requests && `(?:${requests})\\.${GO_SAYS}`,
    contexts && `(?:${contexts})\\.(?:${GO_FIELD}|Request(?:\\(\\))?\\.${GO_SAYS})`,
  ].filter((way) => way !== '');
  return ways.length > 0 ? new RegExp(`(?<![\\w.])(?:${ways.join('|')})`) : null;
}

/**
 * How a Go file reads one part of the address. gin, echo and fiber match the parts before they decode
 * a `/`, or never decode it, so no path leads out of its folder with one. A name behind a star holds
 * the rest of the address, and so does one that is called a path.
 */
export function goPathParts(text: string): RegExp | null {
  if (!/\b(?:gin|echo|fiber)\./.test(text)) return null;
  const contexts = [...new Set([...text.matchAll(GO_CONTEXT)].map((m) => m[1] ?? ''))].join('|');
  if (!contexts) return null;
  const rest = [...text.matchAll(/\/\*(\w+)["/]/g)].map((m) => `${m[1]}"|`).join('');
  return new RegExp(`(?<![\\w.])(?:${contexts})\\.Params?\\("(?!${rest}\\w*[Pp]ath")\\w+"\\)`, 'g');
}

const EXTRACTOR = /^(?:mut\s+)?(.*?)\s*:\s*(?:\w+::)*(?:Query|Path|Json|Form)<(.*)>$/s;
/** A part of the address that cannot be made into one of these ends the request. */
const RUST_NO_TEXT =
  /^(?:[iu](?:8|16|32|64|128|size)|f32|f64|bool|char|(?:\w+::)*Uuid|NonZero\w+)$/;

/** Whether a parameter in Rust is filled by axum or actix with what a request says. */
export const isExtractor = (param: string): boolean => EXTRACTOR.test(param);

/** The names in `q: Query<Q>`, `Query(q): Query<Q>`, `Path((a, b)): Path<(u32, String)>` and `Json(New { a, .. })`. */
export function givenByExtractors(params: readonly string[]): Given[] {
  const out: Given[] = [];
  for (const param of params) {
    const [, pattern = '', type = ''] = EXTRACTOR.exec(param.trim()) ?? [];
    let into = /^(?:\w+::)*\w+\((.*)\)$/s.exec(pattern)?.[1]?.trim() ?? pattern;
    const several = into.startsWith('(') && type.startsWith('(');
    const types = several ? extractCallArgs(type, 0) : [type];
    const names = several ? extractCallArgs(into, 0) : [into];
    for (const [i, name] of names.entries()) {
      if (RUST_NO_TEXT.test(types[i]?.trim() ?? '')) continue;
      into = name.replace(/^(?:mut|ref)\s+/, '').trim();
      const open = into.indexOf('{');
      if (open > 0) out.push(...takenApart(into.slice(open)).map((part) => ({ name: part.into })));
      else if (/^[A-Za-z_]\w*$/.test(into)) out.push({ name: into });
    }
  }
  return out;
}
