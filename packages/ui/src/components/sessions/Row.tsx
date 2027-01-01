import { inOneLine, LABELS, type Mark, near } from '@salidium/core/facts';
import type { SessionRow, SessionSummary } from '@salidium/protocol';
import { Fragment, memo } from 'react';
import { ageOf } from '../../lib/age.ts';
import { hasFailed, isUnsure, kindOf, many } from '../../lib/checkKind.ts';
import { NAMES } from '../names.ts';
import { Soft, say, Time, Unseen, useAround } from '../session/parts.tsx';
import { written } from '../session/Quoted.tsx';
import { type Hit, projectIn } from './sections.ts';
import { lastOf, type Placed } from './useSessions.ts';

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

/** The place where the word stands, with so much around it as the row has room for. */
function HitLine({ hit, word }: { hit: Hit; word: string }) {
  const text = inOneLine(hit.text).trim();
  const [at, end] = placeIn(text, word);
  const space = text.indexOf(' ', at - 30);
  const from = at < 30 ? 0 : space >= 0 && space < at ? space + 1 : at;
  const to = text.length < at + 110 ? text.length : Math.max(end, text.lastIndexOf(' ', at + 110));
  return (
    <span className="sp-hit" {...written(text)}>
      {from > 0 && '…'}
      {text.slice(from, at)}
      <mark>{text.slice(at, end)}</mark>
      {text.slice(end, to)}
      {to < text.length && '…'}
    </span>
  );
}

/** One text in pieces, because a number that a run printed as failed has color. */
export function Line({ of }: { of: readonly Mark[] }) {
  return of.map(({ text, bad }, at) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a piece has no name but its place.
    <Fragment key={at}>{bad ? <b className="sp-bad">{text}</b> : <Soft text={text} />}</Fragment>
  ));
}

/** Why a session needs the person, by the group it stands in. The question of an agent is quoted. */
export function needOf(
  row: SessionRow,
  group: Placed['group'],
): { text: string; bad?: true; isAsked?: true } | undefined {
  if (group === 'waiting')
    return { text: row.waits?.for === 'permission' ? 'Asks for permission' : 'Waiting for you' };
  if (group === 'holds') {
    const question = row.questions?.list[0];
    return question
      ? { text: `“${inOneLine(question)}”`, isAsked: true }
      : { text: 'Asks a question' };
  }
  if (group === 'unanswered') {
    const { how, error } = row.end ?? {};
    if (how === 'error') return { text: 'Ended with an error' };
    if (how === 'stopped') return { text: error ? 'It was stopped' : 'You stopped it' };
    return { text: 'Stopped without an answer' };
  }
  if (group === 'red' && row.run) {
    const { run } = row;
    const [kind, failed] = [kindOf(run.check), run.counts?.failed];
    if (isUnsure(run)) return { text: 'One of the checks failed' };
    // What it printed passed, and the command itself ended with an error.
    if (!hasFailed(run)) return { text: `${kind} ended with an error` };
    return { text: failed ? `${many(failed, 'test')} failed` : `${kind} failed`, bad: true };
  }
  if (group === 'behindRun' && row.late) {
    const { names, more, check, gone } = row.late;
    const after = kindOf(check) === 'Tests' ? 'tests' : 'check';
    const did = gone === 'all' ? 'deleted' : 'changed';
    return { text: `${many(names.length + more, 'file')} ${did} after the ${after}` };
  }
  return undefined;
}

/**
 * One session: its title and its age, or a ring while the agent works. Where it needs the person,
 * the reason stands below it, and the title may take a second line, because nobody can answer a
 * question that is cut off.
 */
export const Row = memo(function Row({
  id,
  session,
  row,
  group,
  hit,
  word = '',
  now,
  isCurrent,
}: {
  id: string;
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  hit?: Hit;
  word?: string;
  now: number;
  isCurrent: boolean;
}) {
  const { to } = useAround();
  const { name: folder, root } = projectIn({ session, hit });
  const last = (session && lastOf(session)) ?? hit?.last;
  const title = row ? (row.name ?? row.first) : (session?.title ?? hit?.title);
  const named = title ? near(title, { cwd: root, project: folder }) : (say.noRequest(title) ?? '');
  const inTitle = hit && isInTitle(hit, named, word);
  const need = row && group ? needOf(row, group) : undefined;
  return (
    <li className={`sp-row ${need ? 'sp-needs' : ''}`.trim()} data-session={id}>
      <a href={to(id)} aria-current={isCurrent ? 'true' : undefined}>
        <span className="sp-row-title" {...written(named)}>
          {inTitle ? <Marked text={named} word={word} /> : <Soft text={named} />}
        </span>
        {group === 'atWork' ? (
          <span className="sp-works" role="img" aria-label={NAMES.working} />
        ) : (
          last && (
            <span className="sp-row-time" title={say.moment(last)}>
              <Time at={last}>{ageOf(last, now)}</Time>
            </span>
          )
        )}
        {need && (
          <span className={`sp-row-why ${need.bad ? 'is-bad' : ''}`.trim()} {...written(need.text)}>
            {/* The ear cannot see where the title ends, nor whose words these are. */}
            <Unseen>{need.isAsked ? 'Asks: ' : `${LABELS.recorded}: `}</Unseen>
            {need.text}
          </span>
        )}
        {session && !row && (
          <span className="sp-row-why">
            <Soft text={say.noRow(session)} />
          </span>
        )}
        {hit && !inTitle && <HitLine hit={hit} word={word} />}
      </a>
    </li>
  );
});
