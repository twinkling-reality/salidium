import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { Component, type ReactNode, type RefObject, type SyntheticEvent, useEffect } from 'react';
import { Path, say } from '../session/parts.tsx';
import { type Hit, Row } from './Row.tsx';
import { type Group, type Placed, projectOf, rowIn, useList } from './useSessions.ts';

/** So many rows of a group and so many days are in sight. The rest is one press away. */
const ROWS = 10;
const DAYS = 3;

/** A session in the list, or one that only the search knows. */
interface Shown {
  id: string;
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  hit?: Hit;
}

interface Section {
  key: string;
  title?: ReactNode;
  day?: string;
  list: Shown[];
}

const shown = ({ session, row, group }: Placed): Shown => ({ id: session.id, session, row, group });

const titleOf = ({ name, day }: Group): ReactNode => {
  if (name === 'day') return day && say.day(day);
  return name === 'blank' ? undefined : say.group(name);
};

/** The groups with what the search found in them, and behind the days what the list leaves out. */
function onlyFound(sections: Section[], { hits }: Found): Section[] {
  const left = new Map(hits.map((hit) => [hit.id, hit]));
  const out = sections.flatMap((section) => {
    const list = section.list.flatMap((one) => {
      const hit = left.get(one.id);
      left.delete(one.id);
      return hit ? { ...one, hit } : [];
    });
    return list.length ? { ...section, list } : [];
  });
  const at = out.findIndex(({ key }) => key === 'blank' || key === 'away');
  const others = new Map<string | undefined, Hit[]>();
  for (const hit of [...left.values()].sort((a, b) => (b.last ?? '').localeCompare(a.last ?? ''))) {
    const day = hit.last && say.day(hit.last);
    others.set(day, [...(others.get(day) ?? []), hit]);
  }
  out.splice(
    at < 0 ? out.length : at,
    0,
    ...[...others].map(([title, list]) => ({
      key: `found:${title}`,
      title,
      day: list[0]?.last,
      list: list.map((hit) => ({ id: hit.id, hit })),
    })),
  );
  return out;
}

/** The same sessions under the names of their projects. What has no activity, and what was put away, stays apart. */
function inProjects(sections: Section[]): Section[] {
  const apart = sections.filter(({ key }) => key === 'blank' || key === 'away');
  const projects = new Map<string, { name: string; root: string; list: Shown[] }>();
  for (const one of sections.filter((section) => !apart.includes(section)).flatMap((s) => s.list)) {
    const { name, root } = one.session
      ? projectOf(one.session)
      : { name: one.hit?.project ?? '', root: '' };
    const here = root
      ? projects.get(root)
      : [...projects.values()].find((project) => project.name === name);
    if (here) here.list.push(one);
    else projects.set(root || name, { name, root, list: [one] });
  }
  const all = [...projects];
  return [
    ...all.map(([key, { name, root, list }]) => ({
      key,
      // Two folders can have the same name. Then each says where it is.
      title:
        root && all.filter(([, other]) => other.name === name).length > 1 ? (
          <Path path={root} />
        ) : (
          name
        ),
      list,
    })),
    ...apart,
  ];
}

/** A closed line that says how much is behind it. What is inside is drawn once it is open. */
function Others({
  id,
  summary,
  children,
}: {
  id: string;
  summary: ReactNode;
  children(): ReactNode;
}) {
  const isOpen = useList((s) => s.open.includes(id));
  return (
    <details
      className="sp-fold sp-others"
      open={isOpen}
      onToggle={(event) => setOpen(id, event.currentTarget.open)}
    >
      <summary>{summary}</summary>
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

/** Opens what is folded around a session. */
export function openAround(groups: readonly Group[], id: string): void {
  const days = groups.filter(({ name }) => name === 'day');
  const group = groups.find(({ list }) => list.some(({ session }) => session.id === id));
  if (!group) return;
  if (group.name === 'blank') setOpen('blank', true);
  if (days.indexOf(group) >= DAYS) setOpen('older', true);
  if (group.list.findIndex(({ session }) => session.id === id) >= ROWS) setOpen(group.key, true);
}

/** The row that a press or a pointer is on. */
const rowAt = ({ target }: SyntheticEvent) =>
  (target as Element).closest<HTMLElement>('[data-session]')?.dataset.session;

const hold = (what: 'pointer' | 'keyboard', id: string | undefined) => {
  if (useList.getState().held[what] === id) return;
  useList.setState(({ held }) => ({ held: { ...held, [what]: id } }));
};

interface StillProps {
  /** What scrolls. */
  box: RefObject<HTMLElement | null>;
  /** What the rows are in: another view or another word begins anew. */
  of: string;
  /** What the person archived or restored. Such a row goes to its place, and the list stays. */
  pressed: Readonly<Record<string, boolean>>;
  children: ReactNode;
}

/**
 * Keeps the row under the pointer or the keyboard where it is on the screen, when others come and
 * go above it. Without one it is the first row in sight, once the list was scrolled.
 */
class Still extends Component<StillProps> {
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
    return row?.dataset.session
      ? { id: row.dataset.session, top: row.getBoundingClientRect().top }
      : null;
  }

  override componentDidUpdate(_: StillProps, __: unknown, was: { id: string; top: number } | null) {
    const box = this.props.box.current;
    if (!box) return;
    const { keyboard } = useList.getState().held;
    // A row that goes to another part of the list is made anew, and the keyboard stays on it.
    if (keyboard && document.activeElement === document.body)
      rowIn(box, keyboard)?.querySelector('a')?.focus({ preventScroll: true });
    const now = was && rowIn(box, was.id)?.getBoundingClientRect().top;
    if (was && now !== undefined && now !== null) box.scrollTop += now - was.top;
  }

  override render() {
    return this.props.children;
  }
}

/** The sessions in their groups, or by project. With `found` only those in which the search found its word. */
export function Rows({
  box,
  groups,
  byProject = false,
  found,
  current,
}: {
  box: RefObject<HTMLElement | null>;
  groups: readonly Group[];
  byProject?: boolean;
  found?: Found;
  current?: string;
}) {
  const held = useList((s) => s.held);
  const open = useList((s) => s.open);
  const pressed = useList((s) => s.pressed);
  // Whoever goes to another page is on no row of this one.
  useEffect(() => () => useList.setState({ held: {} }), []);
  const mixed =
    new Set(groups.flatMap(({ list }) => list.map(({ session }) => session.provider))).size > 1;
  const isHeld = ({ id }: Shown) => id === held.pointer || id === held.keyboard;
  /** So many stand before a fold. While it is closed, the row on which the person is never goes into it. */
  const most = <T,>(
    fold: string,
    list: readonly T[],
    least: number,
    holds: (one: T) => boolean,
  ) => {
    if (found) return list.length;
    return open.includes(fold) ? least : Math.max(least, list.findLastIndex(holds) + 1);
  };

  const rows = (list: readonly Shown[], { day, key }: Section) => (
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
          day={day}
          isNamed={byProject && key !== 'blank' && key !== 'away'}
          mixed={mixed}
          isCurrent={id === current}
        />
      ))}
    </ul>
  );
  const print = (section: Section) => {
    const { key, title, list } = section;
    const cut = most(key, list, ROWS, isHeld);
    return (
      <section className="sp-group" key={key}>
        {title && <h2>{title}</h2>}
        {rows(list.slice(0, cut), section)}
        {list.length > cut && (
          <Others id={key} summary={say.andMore(list.length - cut, 'session')}>
            {() => rows(list.slice(cut), section)}
          </Others>
        )}
      </section>
    );
  };

  const all = groups.map(
    (group): Section => ({
      key: group.key,
      title: titleOf(group),
      day: group.day,
      list: group.list.map(shown),
    }),
  );
  const some = found ? onlyFound(all, found) : all;
  const sections = byProject ? inProjects(some) : some;
  const isDay = ({ key }: Section) => /^(?:day|found):/.test(key);
  const days = sections.filter(isDay);
  const cut = most('older', days, DAYS, ({ list }) => list.some(isHeld));
  const older = days.slice(cut);
  const blank = sections.find(({ key }) => key === 'blank');
  const away = sections.find(({ key }) => key === 'away');
  const top = sections.filter((one) => one !== blank && one !== away && !isDay(one));
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: nothing is pressed here, it only knows which row the person is on.
    <div
      className={`sp-rows ${byProject ? 'sp-projects' : ''}`.trim()}
      onFocus={(event) => hold('keyboard', rowAt(event))}
      onBlur={() => hold('keyboard', undefined)}
      onPointerOver={(event) => {
        // A finger that went away again is on no row.
        if (event.pointerType === 'mouse') hold('pointer', rowAt(event));
      }}
      onPointerLeave={() => hold('pointer', undefined)}
    >
      <Still box={box} of={`${byProject} ${found?.word ?? ''}`} pressed={pressed}>
        {[...top, ...days.slice(0, cut)].map(print)}
        {older.length > 0 && (
          <Others
            id="older"
            summary={say.andMore(
              older.reduce((n, { list }) => n + list.length, 0),
              'session',
            )}
          >
            {() => older.map(print)}
          </Others>
        )}
        {blank &&
          (found ? (
            print(blank)
          ) : (
            <Others id="blank" summary={say.blank(blank.list.length)}>
              {() => rows(blank.list, blank)}
            </Others>
          ))}
        {away && print(away)}
      </Still>
    </div>
  );
}
