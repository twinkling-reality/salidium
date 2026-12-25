import { inOneLine, LABELS, type Mark, near, programName } from '@salidium/core/facts';
import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { Fragment, memo, type ReactNode } from 'react';
import { Soft, say, Time, useAround } from '../session/parts.tsx';
import { written } from '../session/Quoted.tsx';
import { lastOf, type Placed, projectOf } from './useSessions.ts';

export type Hit = Found['hits'][number];

/** Quoted words of a session in one paragraph. */
function Words({
  text,
  className,
  before,
  after,
}: {
  text: string;
  className: string;
  /** Words of Salidium, or a mark, around them. */
  before?: ReactNode;
  after?: ReactNode;
}) {
  return (
    <p className={className} {...written(text)}>
      {before}
      <Soft text={text} />
      {after}
    </p>
  );
}

/** Where the word stands in a text, also when its parts stand apart. */
function placeIn(text: string, word: string): [from: number, to: number] {
  const low = text.toLowerCase();
  for (const one of [word, ...word.split(' ')]) {
    const from = low.indexOf(one.toLowerCase());
    if (from >= 0) return [from, from + one.length];
  }
  return [0, 0];
}

/** Quoted words, and in them the one that was searched. */
function Marked({ text, word }: { text: string; word: string }) {
  const [at, end] = placeIn(text, word);
  return (
    <>
      <Soft text={text.slice(0, at)} />
      <mark>
        <Soft text={text.slice(at, end)} />
      </mark>
      <Soft text={text.slice(end)} />
    </>
  );
}

/** Whether the search found its word in the title itself. Then the title shows it. */
function isInTitle(hit: Hit, title: string, word: string): boolean {
  const same = inOneLine(hit.text).trim() === inOneLine(title).trim();
  return (hit.in === 'name' || same) && placeIn(title, word)[1] > 0;
}

/** The place where the search found its word. The piece begins and ends between words. */
function HitLine({ hit, word }: { hit: Hit; word: string }) {
  const text = inOneLine(hit.text).trim();
  const [at, end] = placeIn(text, word);
  const space = text.indexOf(' ', at - 60);
  const from = at < 60 ? 0 : space >= 0 && space < at ? space + 1 : at;
  const to = text.length < at + 120 ? text.length : Math.max(end, text.lastIndexOf(' ', at + 120));
  return (
    <p className="sp-latest sp-hit" {...written(text)}>
      {from > 0 && '…'}
      {text.slice(from, at)}
      <mark>{text.slice(at, end)}</mark>
      {text.slice(end, to)}
      {to < text.length && '…'}
    </p>
  );
}

/** What waits for the person: a question, a permission, or how the session ended without an answer. */
function Needs({
  row,
  last,
  short,
}: {
  row: SessionRow;
  last: string;
  short(text: string): string;
}) {
  const { waits, questions, end } = row;
  if (waits) {
    const quoted = waits.for !== 'answer';
    return (
      <>
        <Words
          className="sp-question"
          text={short(waits.words ?? '')}
          before={
            <>
              {say.needs(row)} {quoted && waits.words && '“'}
            </>
          }
          after={quoted && waits.words && '”'}
        />
        {waits.more !== undefined && (
          <p className="sp-question">{say.andMore(waits.more, 'question')}</p>
        )}
      </>
    );
  }
  if (questions)
    return (
      <>
        {questions.list.map((one) => (
          <Words key={one} className="sp-question" text={short(one)} />
        ))}
        {questions.more > 0 && (
          <p className="sp-question">{say.andMore(questions.more, 'question')}</p>
        )}
      </>
    );
  return (
    end && (
      <Words
        className="sp-question"
        text={short(end.error ?? '')}
        before={<>{say.rowEnded(row, last)} </>}
      />
    )
  );
}

/** One text in pieces, because a number that a run printed as failed has a colour. */
export function Line({ of }: { of: readonly Mark[] }) {
  return of.map(({ text, bad }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a piece has no name but its place.
    <Fragment key={at}>{bad ? <b className="sp-bad">{text}</b> : <Soft text={text} />}</Fragment>
  ));
}

function Recorded({ row, last }: { row: SessionRow; last: string }) {
  const late = say.changedAfter(row);
  const more = say.andMore(row.more, 'check');
  const open = say.open(row);
  const marks = say.marks(row, last);
  const text = (of: readonly Mark[], between = '') => of.map((one) => one.text).join(between);
  const plain = row.run && text(say.results(row.run), ', ');
  // A result that counts only with what stands behind it is told as plainly as a late change.
  const isLimited = plain && text(marks) !== plain && text(marks).startsWith(plain);
  return (
    <div className="sp-fact">
      <span className="sr-only">{LABELS.recorded}: </span>
      {late && (
        <p className="sp-late">
          <Soft text={late} />
        </p>
      )}
      <p className={isLimited ? 'sp-late' : undefined}>
        <Line of={marks} />
      </p>
      {more && <p>{more}</p>}
      {open && (
        <p className="sp-told">
          <Soft text={open} />
        </p>
      )}
    </div>
  );
}

/** So much of a project's name fits into a line of its column, counted in small letters. */
const LINE = 14;
const roomOf = (sign: string) => {
  if (sign === 'W') return 1.9;
  if (sign > '\u1100' && sign !== '…') return 1.7;
  if (/[Mm@]/.test(sign)) return 1.6;
  return /[A-Zw\u0370-\u1100]/.test(sign) ? 1.4 : 1;
};
/** So many of these signs fit into a line. */
function fitting(signs: readonly string[]): number {
  let room = LINE;
  const at = signs.findIndex((sign) => {
    room -= roomOf(sign);
    return room < 0;
  });
  return at < 0 ? signs.length : at;
}

/**
 * The name of a project in two lines at most. It breaks where a word of it ends, if both lines have
 * room then, and of a longer one the middle is left out.
 */
export function twoLines(name: string): [first: string, second: string] {
  const all = [...name];
  const part = (from: number, to?: number) => all.slice(from, to).join('');
  const end = fitting(all);
  if (end === all.length) return [name, ''];
  const start = all.length - fitting(all.toReversed());
  if (start > end) return [`${part(0, fitting(['…', ...all]) - 1)}…`, part(start)];
  for (let at = end; at >= start; at--)
    if (/[-_./ ]/.test(all[at - 1] ?? '')) return [part(0, at), part(at)];
  return [part(0, end), part(end)];
}

function Project({ name }: { name: string }) {
  const [first, second] = twoLines(inOneLine(name));
  return (
    <b title={first + second === name ? undefined : name}>
      {second ? (
        <>
          <span>{first}</span>
          <wbr />
          <span>{second}</span>
        </>
      ) : (
        first
      )}
    </b>
  );
}

/** The project, the time and the program, as far as nothing above the row says them already. */
function When({
  project,
  last,
  now,
  day,
  program,
}: {
  project?: string;
  last?: string;
  now: number;
  day?: string;
  program?: string;
}) {
  return (
    <p className="sp-meta">
      {project && (
        <>
          <Project name={project} />{' '}
        </>
      )}
      {last && <Time at={last}>{say.listed(last, now, day)}</Time>}
      {program && (
        <>
          {' '}
          <span className="sp-by">{programName(program)}</span>
        </>
      )}
    </p>
  );
}

/** The project of a session, also of one that only the search knows. */
export const projectIn = ({
  session,
  hit,
}: {
  session?: SessionSummary;
  hit?: Hit;
}): ReturnType<typeof projectOf> =>
  session ? projectOf(session) : { name: hit?.project ?? '', root: hit?.root ?? '' };

/** The groups whose sessions wait for the person. */
const NEEDS: ReadonlySet<Placed['group']> = new Set([
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
]);

/** One session. It is the head of its page and comes from the same facts and sentences. */
export const Row = memo(function Row({
  id,
  session,
  row,
  group,
  hit,
  word = '',
  now,
  day,
  project,
  mixed,
  isCurrent,
}: {
  id: string;
  /** Absent: the list leaves this session out, and only the search knows it. */
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  hit?: Hit;
  word?: string;
  now: number;
  /** The day that the title over the row names. */
  day?: string;
  /** How its project is called in this list. Absent: the title over the row names it. */
  project?: string;
  /** The list holds sessions of several programs. */
  mixed: boolean;
  isCurrent: boolean;
}) {
  const { to } = useAround();
  const { name: folder, root } = projectIn({ session, hit });
  const short = (text: string) => near(text, { cwd: root, project: folder });
  const last = (session && lastOf(session)) ?? hit?.last;
  const title = row ? (row.name ?? row.first) : (session?.title ?? hit?.title);
  const named = title ? short(title) : (say.noRequest(title) ?? '');
  const inTitle = hit && isInTitle(hit, named, word);
  const latest = row && say.latest(row);
  const ends = row && say.ends(row);
  return (
    <li
      className={`sp-row ${group && NEEDS.has(group) ? 'sp-needs' : ''}`.trim()}
      data-session={id}
    >
      {/* The delete window finds the open session by this mark, so it stays `true`. */}
      <a href={to(id)} aria-current={isCurrent ? 'true' : undefined}>
        <When
          project={project}
          last={last}
          now={now}
          day={day}
          program={mixed ? session?.provider : undefined}
        />
        <div className="sp-what">
          <p className="sp-title" {...written(named)}>
            {inTitle ? <Marked text={named} word={word} /> : <Soft text={named} />}
          </p>
          {row?.name && row.first && <Words className="sp-latest" text={short(row.first)} />}
          {latest && (
            <Words className="sp-latest" text={short(row.latest ?? '')} before={<>{latest} </>} />
          )}
          {row && <Needs row={row} last={last ?? ''} short={short} />}
          {ends && <Words className="sp-ends" text={ends} />}
          {hit && !inTitle && <HitLine hit={hit} word={word} />}
        </div>
        {row ? (
          <Recorded row={row} last={last ?? ''} />
        ) : (
          session && (
            <div className="sp-fact">
              <p>
                <Soft text={say.noRow(session)} />
              </p>
            </div>
          )
        )}
      </a>
    </li>
  );
});
