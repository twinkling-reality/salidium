import {
  type AnswerBlock,
  type AnswerPart,
  blocks,
  change,
  contents,
  LABELS,
  pairs,
  parts,
  plain,
} from '@salidium/core/facts';
import type { ChangedFile, Hunk, Said, SessionPage, Words } from '@salidium/protocol';
import { Fragment, type ReactNode } from 'react';
import { Lines } from './FileLines.tsx';
import { Gap, Go, keyed, Path, Printed, placeOf, Recorded, Soft } from './parts.tsx';
import { Passage, Quoted, written } from './Quoted.tsx';

/** The changed lines that belong under a passage: it names what was and what is now. */
interface Under {
  file: ChangedFile;
  hunk: Hunk;
  from: number;
  to: number;
}

/** An answer, read: its parts, the way through them, and the lines that stand under a passage. */
export interface Read {
  parts: AnswerPart[];
  titles: ReturnType<typeof contents>;
  under: Map<AnswerBlock, Under>;
  gap: Words['gap'];
}

const isEmpty = (line = '') => !line.slice(1).trim();

/** Each file and each change stand under one passage only, and not once more when the facts show it. */
function linesUnder(list: readonly AnswerBlock[], page: SessionPage): Map<AnswerBlock, Under> {
  const under = new Map<AnswerBlock, Under>();
  const told = new Set(page.facts.numbers.map((one) => one.path));
  for (const block of list) {
    if (block.kind !== 'text' && block.kind !== 'item' && block.kind !== 'quote') continue;
    const hit = pairs(
      block.text,
      page.files.list.filter((file) => !told.has(file.path)),
    );
    const swaps = hit?.hits.map((one) => {
      const words = change(one.old, one.now).words[1];
      return `${words?.old} ${words?.now}`;
    });
    if (!hit || swaps?.every((swap) => told.has(swap))) continue;
    for (const one of [hit.file.path, ...(swaps ?? [])]) told.add(one);
    // The lines around stay in sight: they show what was not changed.
    const { lines } = hit.hunk;
    const at = hit.hits.flatMap((one) => [one.at, one.to]);
    let from = Math.max(0, Math.min(...at) - 1);
    let to = Math.min(lines.length, Math.max(...at) + 4);
    while (isEmpty(lines[from]) && from < to) from += 1;
    while (isEmpty(lines[to - 1]) && to > from) to -= 1;
    under.set(block, { file: hit.file, hunk: hit.hunk, from, to });
  }
  return under;
}

export function read(words: Words, page?: SessionPage): Read {
  const list = blocks(words);
  const all = parts(list);
  return {
    parts: all,
    titles: contents(all),
    under: page ? linesUnder(list, page) : new Map(),
    gap: words.gap,
  };
}

/**
 * So many parts stand over the recorded facts on a phone: the first, and more when that is only a
 * few words. A title or changed lines would push the facts off the first screen.
 */
export function startOf({ parts: all, under }: Read): number {
  let n = 1;
  let words = all[0]?.words ?? 0;
  for (const part of all.slice(1)) {
    words += part.words;
    if (part.head || words >= 45 || part.body.some((block) => under.has(block))) break;
    n += 1;
  }
  return n;
}

function Table({ block }: { block: Extract<AnswerBlock, { kind: 'table' }> }) {
  const row = (cells: readonly string[], Cell: 'th' | 'td') =>
    cells.map((cell, at) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: a cell has no name but its column.
      <Cell key={at} className={block.right[at] ? 'is-number' : undefined}>
        <Quoted text={cell} />
      </Cell>
    ));
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a table wider than the page is scrolled with the keyboard too.
    <section className="sp-wide" tabIndex={0} aria-label={LABELS.table}>
      <table>
        {block.head && (
          <thead>
            <tr>{row(block.head, 'th')}</tr>
          </thead>
        )}
        <tbody>
          {block.rows.map((cells, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a row has no name but its place.
            <tr key={at}>{row(cells, 'td')}</tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

type Point = Extract<AnswerBlock, { kind: 'item' }>;
const isNumbered = ({ mark }: Point) => /\d/.test(mark);

/** Points that stand side by side make a list. One that stands further out, or that begins to count, makes another one. */
function lists(points: readonly Point[]): Point[][] {
  const out: Point[][] = [];
  for (const one of points) {
    const last = out.at(-1);
    const [first] = last ?? [];
    const goesOn =
      first &&
      (one.depth > first.depth ||
        (one.depth === first.depth && isNumbered(one) === isNumbered(first)));
    if (last && goesOn) last.push(one);
    else out.push([one]);
  }
  return out;
}

/** The points of a part come together, and each other block stands alone. */
function rows(body: readonly AnswerBlock[]): Array<AnswerBlock | Point[]> {
  const out: Array<AnswerBlock | Point[]> = [];
  for (const block of body) {
    const last = out.at(-1);
    if (block.kind !== 'item') out.push(block);
    else if (Array.isArray(last)) last.push(block);
    else out.push([block]);
  }
  return out;
}

/** Points as lists. What stands further in than a point belongs to the last one before it. */
function Points({
  list,
  print,
}: {
  list: readonly Point[];
  print: (point: Point) => ReactNode;
}): ReactNode {
  // biome-ignore-start lint/suspicious/noArrayIndexKey: the points of one answer have no name but their place.
  return lists(list).map((points, nth) => {
    const [first] = points;
    if (!first) return null;
    const List = isNumbered(first) ? 'ol' : 'ul';
    const own: Point[][] = [];
    for (const one of points)
      if (one.depth > first.depth) own.at(-1)?.push(one);
      else own.push([one]);
    return (
      // biome-ignore lint/a11y/noRedundantRoles: Safari takes a list without its own signs for none.
      <List role="list" key={nth}>
        {own.map(([point, ...inside], at) => (
          <li key={at}>
            {point && print(point)}
            <Points list={inside} print={print} />
          </li>
        ))}
      </List>
    );
  });
  // biome-ignore-end lint/suspicious/noArrayIndexKey: as above.
}

function Block({ block, gap }: { block: AnswerBlock; gap: Words['gap'] }): ReactNode {
  switch (block.kind) {
    case 'heading':
      return null;
    case 'gap':
      return gap ? <Gap gap={gap} /> : null;
    case 'rule':
      return <hr />;
    case 'code':
      return (
        <>
          {block.name && <p className="sp-note">{block.name}</p>}
          <Printed className="sp-code" text={block.text} />
        </>
      );
    case 'table':
      return <Table block={block} />;
    case 'quote':
      return (
        <blockquote {...written(block.text)}>
          {keyed(block.text.split(/\n\s*\n/), (one) => one).map(([key, one]) => (
            <p key={key}>
              <Quoted text={one} />
            </p>
          ))}
        </blockquote>
      );
    case 'text':
      return (
        <p {...written(block.text)}>
          <Quoted text={block.text} />
        </p>
      );
    case 'item': {
      const { done, mark, depth } = block;
      const sign = done === undefined ? (isNumbered(block) ? mark : '') : done ? '☑' : '☐';
      return (
        <div className={depth ? `sp-point is-${depth}` : 'sp-point'} {...written(block.text)}>
          <span className="sp-mark">{sign}</span>
          <p>
            <Quoted text={block.text} />
          </p>
        </div>
      );
    }
  }
}

/** Parts of an answer, whole, one behind the other. `named`: the line of titles leads to them. */
export function Parts({
  of: { parts: all, under, gap },
  from = 0,
  to = all.length,
  named = false,
}: {
  of: Read;
  from?: number;
  to?: number;
  named?: boolean;
}) {
  const print = (block: AnswerBlock): ReactNode => {
    const lines = under.get(block);
    return (
      <>
        <Passage>
          <Block block={block} gap={gap} />
        </Passage>
        {lines && (
          <Recorded className="sp-piece" of={lines.file.path}>
            <p className="sp-piece-head">
              <Path path={lines.file.path} />
            </p>
            <Lines {...lines} />
          </Recorded>
        )}
      </>
    );
  };
  return all.slice(from, to).map((part, at) => {
    const n = from + at;
    return (
      <div className="sp-part" key={n} id={named ? placeOf.part(n) : undefined}>
        {part.head && (
          <h3 {...written(part.head)}>
            <Quoted text={part.head} />
          </h3>
        )}
        {rows(part.body).map((row, line) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the blocks of one answer have no name but their place.
          <Fragment key={line}>
            {Array.isArray(row) ? <Points list={row} print={print} /> : print(row)}
          </Fragment>
        ))}
      </div>
    );
  });
}

/** The way through an answer, in the agent's own titles. A short title is never broken. */
export function Titles({ of: { titles }, text }: { of: Read; text: string }) {
  if (!titles.length) return null;
  return (
    <p className="sp-titles" dir={written(text).dir}>
      {keyed(titles, (title) => title.text).map(([key, title], at) => (
        <Fragment key={key}>
          {at > 0 && (
            <>
              {' '}
              <i>·</i>{' '}
            </>
          )}
          <Go to={placeOf.part(title.part)} className={title.text.length < 40 ? 'sp-whole' : ''}>
            <Soft text={plain(title.text)} />
          </Go>
        </Fragment>
      ))}
    </p>
  );
}

/** Words of an agent as they stand, for a text that nothing leads into. */
export function Told({ words, page }: { words: Said | Words; page?: SessionPage }) {
  return <Parts of={read(words, page)} />;
}
