import type { Found } from '@salidium/protocol';
import { Component, type ReactNode, type RefObject, type SyntheticEvent, useEffect } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import { openExplorer, useFolderIds } from '../explorer/place.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { Ending } from '../session/parts.tsx';
import { Row } from './Row.tsx';
import { type Section, type Shown, sectionsOf } from './sections.ts';
import { type Group, rowIn, scrolled, useList } from './useSessions.ts';

/**
 * Of a longer group so many rows stand there, and the others are one press away. An agent that waits
 * for the person and one at work always stand there.
 */
const MOST = 8;

function Others({
  id,
  summary,
  holds = false,
  children,
}: {
  id: string;
  summary: ReactNode;
  holds?: boolean;
  children(): ReactNode;
}) {
  const isOpen = useList((s) => s.open.includes(id)) || holds;
  return (
    <details
      className="sp-fold sp-others"
      open={isOpen}
      onToggle={(event) => setOpen(id, event.currentTarget.open)}
    >
      <summary>
        <span>{summary}</span>
        <Icon name="down" />
      </summary>
      {isOpen && children()}
    </details>
  );
}

function setOpen(id: string, isOpen: boolean): void {
  useList.setState(({ open }) =>
    open.includes(id) === isOpen
      ? {}
      : { open: isOpen ? [...open, id] : open.filter((one) => one !== id) },
  );
}

const rowAt = ({ target }: SyntheticEvent) =>
  (target as Element).closest<HTMLElement>('[data-session]')?.dataset.session;

const hold = (what: 'pointer' | 'keyboard', id: string | undefined, left?: string) => {
  const { held } = useList.getState();
  if (held[what] === id && held.left === left) return;
  useList.setState({ held: { ...held, [what]: id, left } });
};

interface StillProps {
  box: RefObject<HTMLElement | null>;
  of: string;
  pressed: Readonly<Record<string, boolean>>;
  children: ReactNode;
}

class Still extends Component<StillProps> {
  /** WebKit scrolls by whole pixels. What it leaves out must not add up from one change to the next. */
  private kept: { id: string; top: number; is: number } | undefined;

  override getSnapshotBeforeUpdate(before: StillProps): { id: string; top: number } | null {
    const box = this.props.box.current;
    if (!box || before.of !== this.props.of) return null;
    const { pressed } = this.props;
    const rows = Array.from(box.querySelectorAll<HTMLElement>('[data-session]')).filter(
      ({ dataset: { session = '' } }) => pressed[session] === before.pressed[session],
    );
    if (rows.length === 0) return null;
    const { pointer, keyboard } = useList.getState().held;
    const { top, bottom } = box.getBoundingClientRect();
    const inSight = (row: HTMLElement) => {
      const place = row.getBoundingClientRect();
      return place.bottom > top && place.top < bottom;
    };
    const held = rows.filter(({ dataset }) => [pointer, keyboard].includes(dataset.session));
    const row = held.find(inSight) ?? (box.scrollTop > 0 ? rows.find(inSight) : undefined);
    const id = row?.dataset.session;
    if (!row || !id) return null;
    const { top: is } = row.getBoundingClientRect();
    const kept = this.kept;
    return { id, top: kept?.id === id && Math.abs(kept.is - is) < 0.01 ? kept.top : is };
  }

  override componentDidUpdate(_: StillProps, __: unknown, was: { id: string; top: number } | null) {
    const box = this.props.box.current;
    if (!box) return;
    const { keyboard, left = keyboard } = useList.getState().held;
    if (left && document.activeElement === document.body)
      rowIn(box, left)?.querySelector('a')?.focus({ preventScroll: true });
    const now = was && rowIn(box, was.id)?.getBoundingClientRect().top;
    if (!was || now === undefined || now === null || now === was.top) return;
    box.scrollTop += now - was.top;
    scrolled.put = box.scrollTop;
    const is = rowIn(box, was.id)?.getBoundingClientRect().top;
    this.kept = is !== undefined && Math.abs(is - was.top) < 1 ? { ...was, is } : undefined;
  }

  override render() {
    return this.props.children;
  }
}

const NONE: readonly string[] = [];

/** The name of a group. That of a project opens its code. */
function Title({ of: { title, code }, repo }: { of: Section; repo?: string }) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const ids = useFolderIds(repo && code ? [code] : NONE);
  const name = <span className="sp-group-title">{title}</span>;
  if (!code || paired) return <h2>{name}</h2>;
  return (
    <h2>
      <button
        type="button"
        title={NAMES.openCode}
        aria-current={(repo && ids.get(code) === repo) || undefined}
        onClick={() => openExplorer(code)}
      >
        {name}
        <Ending>{NAMES.openCode}</Ending>
        <Icon name="map" />
      </button>
    </h2>
  );
}

export function Rows({
  box,
  groups,
  now,
  found,
  current,
  around = current,
  repo,
}: {
  box: RefObject<HTMLElement | null>;
  groups: readonly Group[];
  now: number;
  found?: Found;
  /** The session whose page is open. */
  current?: string;
  /** The session from which the person came. It is never folded away. */
  around?: string;
  /** The project whose code is open. */
  repo?: string;
}) {
  const held = useList((s) => s.held);
  const open = useList((s) => s.open);
  const pressed = useList((s) => s.pressed);
  useEffect(() => () => useList.setState({ held: {} }), []);
  const isHeld = ({ id }: Shown) => [held.pointer, held.keyboard, held.left, around].includes(id);

  const rows = (list: readonly Shown[]) => (
    <ul>
      {list.map(({ id, session, row, group, hit }) => (
        <Row
          key={id}
          id={id}
          session={session}
          row={row}
          group={group}
          hit={hit}
          word={found?.word}
          now={now}
          isCurrent={id === current}
        />
      ))}
    </ul>
  );

  const section = (one: Section) => {
    const { key, title, list, folded } = one;
    if (folded && !found)
      return (
        <section className="sp-group" key={key}>
          <Others
            id={key}
            summary={
              <>
                {title} <span className="sp-count">{list.length}</span>
              </>
            }
            holds={list.some(isHeld)}
          >
            {() => rows(list)}
          </Others>
        </section>
      );
    const firm = list.filter(({ group }) => group === 'atWork' || group === 'waiting');
    const least = Math.max(MOST, firm.length);
    const cut =
      found || list.length <= least + 1
        ? list.length
        : Math.max(least, open.includes(key) ? least : list.findLastIndex(isHeld) + 1);
    return (
      <section className="sp-group" key={key}>
        <Title of={one} repo={repo} />
        {rows(list.slice(0, cut))}
        {list.length > cut && (
          <Others id={key} summary={`${list.length - cut} More`}>
            {() => rows(list.slice(cut))}
          </Others>
        )}
      </section>
    );
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: tracks active row for stable sorting.
    <div
      className="sp-rows"
      onFocus={(event) => hold('keyboard', rowAt(event))}
      onBlur={(event) => {
        const isElsewhere = document.activeElement === event.target;
        hold('keyboard', undefined, isElsewhere ? rowAt(event) : undefined);
      }}
      onPointerOver={(event) => {
        if (event.pointerType === 'mouse') hold('pointer', rowAt(event), held.left);
      }}
      onPointerLeave={() => hold('pointer', undefined, held.left)}
    >
      <Still box={box} of={found?.word ?? ''} pressed={pressed}>
        {sectionsOf(groups, now, found).map(section)}
      </Still>
    </div>
  );
}
