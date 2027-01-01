import {
  type AnswerBlock,
  type AnswerPart,
  blocks,
  contents,
  inOneLine,
  LABELS,
  parts,
  plain,
} from '@salidium/core/facts';
import type { Said, Words } from '@salidium/protocol';
import { Fragment, type ReactNode, useState } from 'react';
import { flushSync } from 'react-dom';
import { Gap, Go, keyed, Printed, placeOf, say, useTitles } from './parts.tsx';
import { Quoted, written } from './Quoted.tsx';

/** An answer, read: its parts and the way through them. */
export interface Read {
  parts: AnswerPart[];
  titles: ReturnType<typeof contents>;
  gap: Words['gap'];
}

export function read(words: Words): Read {
  const all = parts(blocks(words));
  return { parts: all, titles: contents(all), gap: words.gap };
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
      // Safari takes a list without its own signs for none.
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
          <Printed className="sp-code" text={block.text} name={LABELS.code} />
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
          <Quoted text={block.text} isAnswer />
        </p>
      );
    case 'item': {
      const { done, mark, depth } = block;
      const sign = done === undefined ? (isNumbered(block) ? mark : '') : done ? '☑' : '☐';
      return (
        <div className={depth ? `sp-point is-${depth}` : 'sp-point'} {...written(block.text)}>
          <span className="sp-mark">{sign}</span>
          <p>
            <Quoted text={block.text} isAnswer />
          </p>
        </div>
      );
    }
  }
}

/** Parts of an answer, whole, one behind the other. `named`: the line of titles leads to them. */
export function Parts({
  of: { parts: all, gap },
  from = 0,
  to = all.length,
  named = false,
}: {
  of: Read;
  from?: number;
  to?: number;
  named?: boolean;
}) {
  const { inside: Title } = useTitles();
  const print = (block: AnswerBlock): ReactNode => <Block block={block} gap={gap} />;
  return all.slice(from, to).map((part, at) => {
    const n = from + at;
    return (
      <div className="sp-part" key={n} id={named ? placeOf.part(n) : undefined}>
        {part.head && (
          <Title {...written(part.head)}>
            <Quoted text={part.head} isAnswer />
          </Title>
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

/** Fewer titles are in sight anyway, and more of them would push the first words out of it. */
const [FEW, TITLES] = [3, 6];

/** The way through a long answer, in the agent's own titles. */
export function Titles({ of: { titles }, text }: { of: Read; text: string }) {
  const [all, setAll] = useState(false);
  if (titles.length < FEW) return null;
  const shown = all ? titles : titles.slice(0, TITLES);
  const more = say.andMore(titles.length - shown.length, 'title');
  return (
    <p className="sp-titles" dir={written(text).dir}>
      {keyed(shown, (title) => title.text).map(([key, title]) => (
        <Fragment key={key}>
          <Go to={placeOf.part(title.part)}>{inOneLine(plain(title.text))}</Go>{' '}
        </Fragment>
      ))}
      {more && (
        <button
          type="button"
          className="sp-press"
          onClick={({ currentTarget }) => {
            const line = currentTarget.parentElement;
            flushSync(() => setAll(true));
            // The press goes, and the keyboard goes on at the first title that came for it.
            line?.querySelectorAll<HTMLElement>('.sp-go')[TITLES]?.focus({ preventScroll: true });
          }}
        >
          {more}
        </button>
      )}
    </p>
  );
}

/** Words of an agent as they stand, for a text that nothing leads into. */
export function Told({ words }: { words: Said | Words }) {
  return <Parts of={read(words)} />;
}
