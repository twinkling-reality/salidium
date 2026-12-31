import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { Component, type ReactNode, type RefObject, type SyntheticEvent, useEffect } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import { openExplorer, useFolderIds } from '../explorer/place.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { Ending } from '../session/parts.tsx';
import { type Hit, NEEDS_GROUPS, projectIn, Row } from './Row.tsx';
import {
  type Group,
  lastOf,
  namesOf,
  type Placed,
  rowIn,
  scrolled,
  useList,
} from './useSessions.ts';

interface Shown {
  id: string;
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  displayGroup?: Group['name'];
  hit?: Hit;
}

interface Section {
  key: string;
  title: string;
  /** The folder whose code the title opens. */
  code?: string;
  /** It stands folded, with its number. */
  folded?: true;
  list: Shown[];
}

const shown = ({ session, row, group }: Placed): Shown => ({
  id: session.id,
  session,
  row,
  group,
});

const timeOf = (one: Shown) => (one.session && lastOf(one.session)) ?? one.hit?.last ?? '';
const byNewest = (a: Shown, b: Shown) => timeOf(b).localeCompare(timeOf(a));

/** Of a longer group so many rows stand there. The others are one press away. */
const MOST = 8;
/** What rests for longer than this is quiet, unless it needs the person. */
const QUIET_AFTER = 48 * 60 * 60_000;

/**
 * What needs the person comes first, from all projects. Then each project with its sessions of the
 * last two days, those at work before the others. What is older, empty or archived is folded.
 *
 * The rows keep the order in which `useGroups` has them, because a session at work gets new entries
 * all the time, and two of them would change places again and again.
 */
function sectionsOf(groups: readonly Group[], now: number, found?: Found): Section[] {
  const hits = new Map((found?.hits ?? []).map((hit) => [hit.id, hit]));
  let all: Shown[] = groups.flatMap(({ name, list }) =>
    list.map((one) => ({ ...shown(one), displayGroup: name })),
  );
  if (found) {
    all = all.flatMap((one) => {
      const hit = hits.get(one.id);
      hits.delete(one.id);
      return hit ? [{ ...one, hit }] : [];
    });
    all.push(...[...hits.values()].map((hit): Shown => ({ id: hit.id, hit })));
  }
  const needs: Shown[] = [];
  const [quiet, blank, away] = [[], [], []] as [Shown[], Shown[], Shown[]];
  const projects = new Map<string, Shown[]>();
  for (const one of all) {
    const group = one.displayGroup ?? 'day';
    const rests = now - Date.parse(timeOf(one)) > QUIET_AFTER;
    if (group === 'away') away.push(one);
    else if (group === 'blank') blank.push(one);
    else if (NEEDS_GROUPS.has(group)) needs.push(one);
    // What was found stands under its project, however old it is.
    else if (rests && group !== 'atWork' && !found) quiet.push(one);
    else {
      const { root } = projectIn(one);
      projects.set(root, [...(projects.get(root) ?? []), one]);
    }
  }
  const names = namesOf(new Set(projects.keys()));
  return [
    { key: 'needs', title: NAMES.needsYou, list: needs.sort(byNewest) },
    ...[...projects].map(([root, list]): Section => {
      const isCode = list.some(({ session }) => session?.repoRoot || session?.worktree);
      const { name } = projectIn(list[0] as Shown);
      return {
        key: `project ${root}`,
        title: names.get(root) || name || 'Other',
        ...(isCode ? { code: root } : {}),
        list,
      };
    }),
    { key: 'quiet', title: NAMES.quiet, folded: true, list: quiet.sort(byNewest) },
    { key: 'blank', title: NAMES.empty, folded: true, list: blank },
    { key: 'away', title: NAMES.archived, folded: true, list: away },
  ].filter(({ list }) => list.length > 0) as Section[];
}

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
    const { keyboard, left = keyboard } = useList.getState().held;
    if (left && document.activeElement === document.body)
      rowIn(box, left)?.querySelector('a')?.focus({ preventScroll: true });
    const now = was && rowIn(box, was.id)?.getBoundingClientRect().top;
    if (!was || now === undefined || now === null || now === was.top) return;
    box.scrollTop += now - was.top;
    scrolled.put = box.scrollTop;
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
    const cut =
      found || list.length <= MOST + 1
        ? list.length
        : Math.max(MOST, open.includes(key) ? MOST : list.findLastIndex(isHeld) + 1);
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
