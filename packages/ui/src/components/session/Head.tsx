import { programName } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { dateOf } from '../../lib/age.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { openExplorer } from '../explorer/place.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { ReadOnlyHere } from '../Unfold.tsx';
import { placeOf, Soft, say, Time } from './parts.tsx';

export const dayOf = (at: string) => new Date(at).toDateString();

/** From when to when. The day stands there when it is not today. */
function Span({ from, to, works, now }: { from: string; to: string; works: boolean; now: number }) {
  const today = say.shownAt({ at: new Date(now).toISOString() });
  if (works) return <Time at={from}>Since {say.moment(from, today)}</Time>;
  if (dayOf(from) !== dayOf(to))
    return (
      <span>
        <Time at={from}>{dateOf(from, now)}</Time> to <Time at={to}>{dateOf(to, now)}</Time>
      </span>
    );
  return (
    <span>
      <Time at={from}>{say.moment(from, today)}</Time>
      {say.clock(from) !== say.clock(to) && (
        <>
          {' to '}
          <Time at={to}>{say.clock(to)}</Time>
        </>
      )}
    </span>
  );
}

/**
 * The head of a session: the mark, the title and where it took place, in the middle. The two halves
 * of the mark move while the agent works.
 */
export function Head({
  page,
  title,
  folder,
  now,
}: {
  page?: SessionPage;
  title: string;
  folder?: string;
  now: number;
}) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const works = page?.state === 'works' && !page.paused;
  const from = page?.from ?? page?.last;
  return (
    <header className={`sp-hero ${works ? 'is-working' : ''}`.trim()}>
      <BrandMark size={34} className="sp-hero-mark" decorative />
      <h1 className="sp-hero-title" id={placeOf.session}>
        {title}
      </h1>
      {page && (
        <p className="sp-where">
          {paired ? (
            <span>
              <Soft text={page.project} />
            </span>
          ) : (
            <button type="button" title={page.cwd} onClick={() => openExplorer(folder ?? page.cwd)}>
              <Icon name="map" />
              <span className="sr-only">{NAMES.openCode}</span> <Soft text={page.project} />
            </button>
          )}
          <span>{programName(page.program)}</span>
          {from && <Span from={from} to={page.to ?? page.last ?? from} works={works} now={now} />}
          <ReadOnlyHere />
        </p>
      )}
    </header>
  );
}
