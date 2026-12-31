import { near, type Piece, pieces } from '@salidium/core/facts';
import type { ChangedFile, SessionPage } from '@salidium/protocol';
import { createContext, type ReactNode, useContext } from 'react';
import { turn, useOpened } from './moves.ts';
import { lead, placeOf, Soft } from './parts.tsx';

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/') + 1);

/** What quoted words may turn into: the changed files that they can name, and links. */
export interface Quotes {
  page: SessionPage;
  names: Map<string, ChangedFile[]>;
  /** Finds these names in a text, the longest first. */
  find: RegExp;
  links: boolean;
}

/**
 * A changed file can be named by its path, by its bare name when no other has the same, and by its
 * folder. What another agent wrote about the page gets neither names nor links: `bare`.
 */
export function quotesOf(page: SessionPage, bare = false): Quotes {
  const names = new Map<string, ChangedFile[]>();
  const files = bare ? [] : page.files.list;
  const alike = new Map<string, number>();
  const bases = files.map(({ path }) => path.slice(folderOf(path).length));
  for (const base of bases) alike.set(base, (alike.get(base) ?? 0) + 1);
  for (const file of files) names.set(file.path, [file]);
  files.forEach((file, at) => {
    const base = bases[at] ?? '';
    // README stands for README.md, and names of this kind only.
    const short = /^([A-Z]{4,})\./.exec(base)?.[1];
    if (alike.get(base) === 1)
      for (const name of [base, short]) if (name && !names.has(name)) names.set(name, [file]);
    const folder = folderOf(file.path);
    if (folder) names.set(folder, [...(names.get(folder) ?? []), file]);
  });
  const known = [...names.keys()]
    .toSorted((a, b) => b.length - a.length)
    .map((name) => literal(name) + (name.endsWith('/') ? '(?:\\*[\\w.*]*)?' : ''));
  const find = new RegExp(
    `(?<![\\w@+-]|[\\w.]/)(?:${known.join('|') || '(?!)'})(?![\\w/*-]|\\.\\w)`,
    'gu',
  );
  return { page, names, find, links: !bare };
}

/** Whether a text names one of the changed files. */
export const namesOne = (quotes: Quotes, text: string): boolean =>
  near(text, quotes.page).search(quotes.find) >= 0;

const filesAt = ({ names }: Quotes, name: string) =>
  names.get(name) ?? names.get(name.replace(/\*[\w.*]*$/, ''));

const QuotesContext = createContext<Quotes | undefined>(undefined);
export const Quoting = QuotesContext.Provider;

/** Whether a name is that of a changed file, or of a folder with some of them. */
export function useNamed(name: string): boolean {
  const quotes = useContext(QuotesContext);
  return quotes !== undefined && filesAt(quotes, name) !== undefined;
}

/**
 * The name of a changed file inside of words. A press opens its lines in the record beside the words
 * and another one closes them. The name of a folder leads to its first file. `data-of`: what lights
 * up with it, there and here.
 */
export function Name({ name }: { name: string }) {
  const quotes = useContext(QuotesContext);
  const places = (quotes && filesAt(quotes, name))?.map(({ path }) => placeOf.file(path)) ?? [];
  const [first = '', ...others] = places;
  const isOpen = useOpened((s) => s.places.has(first));
  if (!first) return <Soft text={name} />;
  const isOne = others.length === 0;
  return (
    <button
      type="button"
      className="sp-name"
      aria-expanded={isOne ? isOpen : undefined}
      data-of={places.join(' ')}
      onClick={({ currentTarget: pressed, detail }) => {
        const open = isOne && isOpen ? document.getElementById(first) : null;
        if (open instanceof HTMLDetailsElement) turn(open, false, pressed);
        // A press of the keyboard has no place. It goes along, and Esc brings it back.
        else lead(first, { pressed, stay: detail > 0 });
      }}
    >
      <Soft text={name} />
    </button>
  );
}

/** Words with the folder of the project left out, line breaks as written, and names that open. */
function Plain({ text, quotes }: { text: string; quotes: Quotes }) {
  const out: ReactNode[] = [];
  const add = (part: string) =>
    part.split(/\n|<br ?\/?>/).forEach((line, at) => {
      if (at > 0) out.push(<br key={out.length} />);
      if (line) out.push(<Soft key={out.length} text={line} />);
    });
  const short = near(text, quotes.page);
  let from = 0;
  for (const match of short.matchAll(quotes.find)) {
    add(short.slice(from, match.index));
    out.push(<Name key={out.length} name={match[0]} />);
    from = match.index + match[0].length;
  }
  add(short.slice(from));
  return out;
}

const ELEMENTS = { bold: 'b', slanted: 'em', struck: 's' } as const;

function Pieces({ list, quotes }: { list: readonly Piece[]; quotes: Quotes }) {
  return list.map((piece, at) => {
    // biome-ignore-start lint/suspicious/noArrayIndexKey: the pieces of one text have no name but their place.
    if ('inside' in piece) {
      const Element = ELEMENTS[piece.kind];
      return (
        <Element key={at}>
          <Pieces list={piece.inside} quotes={quotes} />
        </Element>
      );
    }
    if (piece.kind === 'link') return <Link key={at} piece={piece} quotes={quotes} />;
    if (piece.kind === 'text') return <Plain key={at} text={piece.text} quotes={quotes} />;
    const name = near(piece.text, quotes.page);
    if (filesAt(quotes, name)) return <Name key={at} name={name} />;
    return (
      <code key={at}>
        <Plain text={piece.text} quotes={quotes} />
      </code>
    );
    // biome-ignore-end lint/suspicious/noArrayIndexKey: as above.
  });
}

/** Words that are an address themselves have to be of the place that is opened. */
function namesAnother(words: string, href: string): boolean {
  const [address, scheme] =
    /^(https?:\/\/)?(?:[\w-]+\.)+[a-z]{2,}(?=[/:?#]|$)/i.exec(words.trim()) ?? [];
  if (!address) return false;
  const host = (url: string) => new URL(url).hostname.replace(/^www\./, '');
  return host(scheme ? address : `https://${address}`) !== host(href);
}

/** A link of the web opens. One to a changed file opens its lines. Any other shows where it leads. */
function Link({ piece, quotes }: { piece: Extract<Piece, { kind: 'link' }>; quotes: Quotes }) {
  const { text, href, to } = piece;
  if (href && quotes.links)
    return (
      <a className="sp-out" href={href} target="_blank" rel="noreferrer">
        <Soft text={text} />
        {namesAnother(text, href) && ` (${to})`}
      </a>
    );
  const name = near(to, quotes.page).replace(/(?::\d+)+$|#L\d.*$/, '');
  if (filesAt(quotes, name)) return <Name name={name} />;
  return (
    <>
      <Soft text={text} />
      {to !== text && ` (${to})`}
    </>
  );
}

/** Quoted words, word for word, with code, bold words and links set as such. */
export function Quoted({ text }: { text: string }) {
  const quotes = useContext(QuotesContext);
  if (!quotes) throw new Error('quoted words stand outside of a page');
  return <Pieces list={pieces(text)} quotes={quotes} />;
}

/**
 * Hebrew and Arabic run from right to left. Japanese, Korean and Chinese need their own letters,
 * also where the signs look alike.
 */
export function written(text: string): { dir?: 'rtl'; lang?: 'ja' | 'ko' | 'zh' } {
  const bare = text.replace(/`[^`]*`/g, '');
  const turned = bare.match(/[\u0590-\u08ff]/g)?.length ?? 0;
  const lang = /[\u3040-\u30ff]/.test(text)
    ? 'ja'
    : /[\uac00-\ud7af]/.test(text)
      ? 'ko'
      : /[\u4e00-\u9fff]/.test(text)
        ? 'zh'
        : undefined;
  return {
    ...(turned > (bare.match(/[a-z]/gi)?.length ?? 0) ? { dir: 'rtl' as const } : {}),
    ...(lang ? { lang } : {}),
  };
}
