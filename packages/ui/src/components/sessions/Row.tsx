import { inOneLine, LABELS, type Mark, near, programName } from '@salidium/core/facts';
import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { Fragment, memo } from 'react';
import { Soft, say, Time, useAround } from '../session/parts.tsx';
import { written } from '../session/Quoted.tsx';
import { lastOf, type Placed, projectOf } from './useSessions.ts';

export type Hit = Found['hits'][number];

function placeIn(text: string, word: string): [from: number, to: number] {
  const low = text.toLowerCase();
  for (const one of [word, ...word.split(' ')]) {
    const from = low.indexOf(one.toLowerCase());
    if (from >= 0) return [from, from + one.length];
  }
  return [0, 0];
}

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

function isInTitle(hit: Hit, title: string, word: string): boolean {
  const same = inOneLine(hit.text).trim() === inOneLine(title).trim();
  return (hit.in === 'name' || same) && placeIn(title, word)[1] > 0;
}

function HitLine({
  hit,
  word,
  className = 'sp-row-sub',
}: {
  hit: Hit;
  word: string;
  className?: string;
}) {
  const text = inOneLine(hit.text).trim();
  const [at, end] = placeIn(text, word);
  const space = text.indexOf(' ', at - 50);
  const from = at < 50 ? 0 : space >= 0 && space < at ? space + 1 : at;
  const to = text.length < at + 110 ? text.length : Math.max(end, text.lastIndexOf(' ', at + 110));
  return (
    <p className={className} {...written(text)}>
      {from > 0 && '…'}
      {text.slice(from, at)}
      <mark>{text.slice(at, end)}</mark>
      {text.slice(end, to)}
      {to < text.length && '…'}
    </p>
  );
}

/** One text in pieces, because a number that a run printed as failed has color. */
export function Line({ of }: { of: readonly Mark[] }) {
  return of.map(({ text, bad }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a piece has no name but its place.
    <Fragment key={at}>{bad ? <b className="sp-bad">{text}</b> : <Soft text={text} />}</Fragment>
  ));
}

export const NEEDS_GROUPS: ReadonlySet<Placed['group']> = new Set([
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
]);

/** Leading indicator state matching v1's calm dot / hollow ring vocabulary. */
function indicatorOf(
  row: SessionRow | undefined,
  group: Placed['group'] | undefined,
): 'danger' | 'warn' | 'working' | 'idle' {
  if (!row) return 'idle';
  if (row.run?.end === 'failed' || (row.run?.counts?.failed ?? 0) > 0 || row.lostTests?.length) {
    return 'danger';
  }
  if (row.state === 'works' || group === 'atWork') return 'working';
  if (
    row.waits ||
    row.late ||
    row.end?.how === 'stopped' ||
    row.end?.how === 'error' ||
    row.questions?.list.length
  ) {
    return 'warn';
  }
  return 'idle';
}

/** Ultra-compact tag shown ONLY on Needs you rows so reason is obvious in 1 second. */
function needsTag(
  row: SessionRow | undefined,
): { label: string; tone: 'danger' | 'warn' } | undefined {
  if (!row) return undefined;
  if (row.run?.end === 'failed' || (row.run?.counts?.failed ?? 0) > 0) {
    const failed = row.run?.counts?.failed;
    return { label: failed ? `${failed} failed` : 'Failed', tone: 'danger' };
  }
  if (row.lostTests?.length) return { label: 'Tests', tone: 'danger' };
  if (row.waits)
    return { label: row.waits.for === 'permission' ? 'Approve' : 'Wait', tone: 'warn' };
  if (row.late) return { label: `${row.late.names.length + row.late.more} stale`, tone: 'warn' };
  if (row.end) return { label: row.end.how === 'stopped' ? 'Stopped' : 'Error', tone: 'warn' };
  if (row.questions?.list.length) return { label: 'Asked', tone: 'warn' };
  return undefined;
}

interface FactPiece {
  text: string;
  bad?: boolean;
}

/** Concise state summary for the full-page Sessions index table. */
function indexFact(
  row: SessionRow,
  last: string,
): { marks: readonly FactPiece[]; tone?: 'danger' | 'warn' | 'working' | 'ok' } {
  if (row.waits) {
    return {
      marks: [{ text: row.waits.for === 'permission' ? 'Waiting for approval' : 'Waiting' }],
      tone: 'warn',
    };
  }
  if (row.state === 'works') {
    return {
      marks: [{ text: row.started ? `Running ${row.started.label}` : 'Working' }],
      tone: 'working',
    };
  }
  if (row.late) {
    const count = row.late.names.length + row.late.more;
    return {
      marks: [
        { text: count === 1 ? '1 file changed after check' : `${count} files changed after check` },
      ],
      tone: 'warn',
    };
  }
  if (row.end) {
    return {
      marks: [
        {
          text:
            row.end.how === 'stopped'
              ? 'Stopped'
              : row.end.how === 'error'
                ? 'Error'
                : 'No final answer',
        },
      ],
      tone: 'warn',
    };
  }
  if (row.lostTests?.length) {
    return { marks: [{ text: 'Tests removed or skipped', bad: true }], tone: 'danger' };
  }
  if (row.run) {
    const results = say.results(row.run);
    if (results.length > 0) {
      const bad = row.run.end === 'failed' || (row.run.counts?.failed ?? 0) > 0;
      return { marks: results, tone: bad ? 'danger' : row.run.end === 'passed' ? 'ok' : undefined };
    }
  }
  if (row.questions?.list.length) {
    return { marks: [{ text: 'Question in answer' }], tone: 'warn' };
  }
  return { marks: say.marks(row, last) };
}

function FactLine({ of }: { of: readonly FactPiece[] }) {
  return of.map(({ text, bad }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: positional pieces.
    <Fragment key={at}>
      {at > 0 && ', '}
      {bad ? <b className="sp-bad">{text}</b> : <Soft text={text} />}
    </Fragment>
  ));
}

/** So much of a project's name fits into a line of its column, counted in small letters. */
const LINE = 14;
const roomOf = (sign: string) => {
  if (sign === 'W') return 1.9;
  if (sign > '\u1100' && sign !== '…') return 1.7;
  if (/[Mm@]/.test(sign)) return 1.6;
  return /[A-Zw\u0370-\u1100]/.test(sign) ? 1.4 : 1;
};

function fitting(signs: readonly string[]): number {
  let room = LINE;
  const at = signs.findIndex((sign) => {
    room -= roomOf(sign);
    return room < 0;
  });
  return at < 0 ? signs.length : at;
}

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

export const projectIn = ({
  session,
  hit,
}: {
  session?: SessionSummary;
  hit?: Hit;
}): ReturnType<typeof projectOf> =>
  session ? projectOf(session) : { name: hit?.project ?? '', root: hit?.root ?? '' };

/** Single crisp row: compact 1-line row in the sidebar, clean 4-column table row on the index page. */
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
  variant = 'rail',
}: {
  id: string;
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  hit?: Hit;
  word?: string;
  now: number;
  day?: string;
  project?: string;
  mixed: boolean;
  isCurrent: boolean;
  variant?: 'rail' | 'index';
}) {
  const { to } = useAround();
  const { name: folder, root } = projectIn({ session, hit });
  const short = (text: string) => near(text, { cwd: root, project: folder });
  const last = (session && lastOf(session)) ?? hit?.last;
  const title = row ? (row.name ?? row.first) : (session?.title ?? hit?.title);
  const named = title ? short(title) : (say.noRequest(title) ?? '');
  const inTitle = hit && isInTitle(hit, named, word);
  const indicator = indicatorOf(row, group);
  const isNeeds = Boolean(group && NEEDS_GROUPS.has(group));
  const tag = isNeeds ? needsTag(row) : undefined;
  const when = last ? say.listed(last, now, day) : '';

  if (variant === 'index') {
    const provider = session?.provider;
    const fact = row ? indexFact(row, last ?? '') : undefined;
    return (
      <li className={`sp-row ${isNeeds ? 'sp-needs' : ''}`.trim()} data-session={id}>
        <a href={to(id)} aria-current={isCurrent ? 'true' : undefined}>
          <div className="sp-row-col-main">
            <span className="sp-row-line1">
              <span className={`sp-status-dot is-${indicator}`} aria-hidden="true" />
              <span className="sp-row-title" {...written(named)}>
                {inTitle ? <Marked text={named} word={word} /> : <Soft text={named} />}
              </span>
            </span>
            {hit && !inTitle && <HitLine hit={hit} word={word} className="sp-hit sp-row-sub" />}
          </div>
          <div className="sp-row-col-proj">
            {provider && (
              <span className="sp-provider-dot" data-provider={provider} aria-hidden="true" />
            )}
            {project && <span>{project}</span>}
            {mixed && provider && <span className="sp-row-dot-sep">·</span>}
            {mixed && provider && <span>{programName(provider)}</span>}
          </div>
          <div className="sp-row-col-fact">
            {row && fact ? (
              <span
                className={
                  fact.tone === 'warn' ? 'sp-warn' : fact.tone === 'ok' ? 'sp-ok' : undefined
                }
              >
                <span className="sr-only">{LABELS.recorded}: </span>
                <FactLine of={fact.marks} />
              </span>
            ) : (
              session && (
                <span>
                  <Soft text={say.noRow(session)} />
                </span>
              )
            )}
          </div>
          <div className="sp-row-col-time">{last && <Time at={last}>{when}</Time>}</div>
        </a>
      </li>
    );
  }

  return (
    <li className={`sp-row ${isNeeds ? 'sp-needs' : ''}`.trim()} data-session={id}>
      <a href={to(id)} aria-current={isCurrent ? 'true' : undefined}>
        <span className={`sp-status-dot is-${indicator}`} aria-hidden="true" />
        <span className="sp-row-title" {...written(named)}>
          {inTitle ? <Marked text={named} word={word} /> : <Soft text={named} />}
        </span>
        {tag ? (
          <span className={`sp-row-tag is-${tag.tone}`}>{tag.label}</span>
        ) : (
          last && (
            <span className="sp-row-time">
              <Time at={last}>{when}</Time>
            </span>
          )
        )}
      </a>
    </li>
  );
});
