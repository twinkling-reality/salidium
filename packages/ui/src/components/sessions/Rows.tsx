import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { Component, type ReactNode, type RefObject, type SyntheticEvent, useEffect } from 'react';
import { Path, say } from '../session/parts.tsx';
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
  title?: ReactNode;
  day?: string;
  tone?: 'warn' | 'working' | 'recent';
  list: Shown[];
}

const shown = ({ session, row, group }: Placed): Shown => ({
  id: session.id,
  session,
  row,
  group,
});

const byNewest = (a: Shown, b: Shown) => {
  const ta = (a.session && lastOf(a.session)) ?? a.hit?.last ?? '';
  const tb = (b.session && lastOf(b.session)) ?? b.hit?.last ?? '';
  return tb.localeCompare(ta);
};

/**
 * Collapses the 7 verbose 0.10.0 group fragments into v1's clean, scannable 3-group taxonomy:
 * Needs you / Working / Recent (+ collapsible Archived when present).
 */
function buildSections(groups: readonly Group[], byProject: boolean, found?: Found): Section[] {
  const hitsById = new Map((found?.hits ?? []).map((h) => [h.id, h]));

  let items: Shown[] = groups.flatMap((g) =>
    g.list.map((one) => ({ ...shown(one), displayGroup: g.name })),
  );
  if (found) {
    const matched = items.flatMap((one) => {
      const hit = hitsById.get(one.id);
      hitsById.delete(one.id);
      return hit ? [{ ...one, hit }] : [];
    });
    const extra = [...hitsById.values()].map((hit): Shown => ({ id: hit.id, hit }));
    items = [...matched, ...extra];
  }

  const bucketOf = (one: Shown) => one.displayGroup ?? one.group;
  const activeItems = items.filter((one) => bucketOf(one) !== 'away' && bucketOf(one) !== 'blank');
  const blankItems = items.filter((one) => bucketOf(one) === 'blank');
  const awayItems = items.filter((one) => bucketOf(one) === 'away');

  if (byProject) {
    const projects = new Map<string, { name: string; root: string; list: Shown[] }>();
    for (const one of activeItems) {
      const { name, root } = projectIn(one);
      const here = projects.get(root);
      if (here) here.list.push(one);
      else projects.set(root, { name, root, list: [one] });
    }
    const all = [...projects];
    return [
      ...all.map(([key, { name, root, list }]) => ({
        key: `proj:${key}`,
        title:
          root && all.filter(([, other]) => other.name === name).length > 1 ? (
            <Path path={root} />
          ) : (
            name || 'Other'
          ),
        list: list.sort(byNewest),
      })),
      ...(blankItems.length ? [{ key: 'blank', title: 'Empty', list: blankItems }] : []),
      ...(awayItems.length ? [{ key: 'away', title: 'Archived', list: awayItems }] : []),
    ];
  }

  const needs = activeItems
    .filter((one) => {
      const g = bucketOf(one);
      return g !== undefined && NEEDS_GROUPS.has(g as Placed['group']);
    })
    .sort(byNewest);
  const working = activeItems.filter((one) => bucketOf(one) === 'atWork');
  const recent = activeItems
    .filter((one) => {
      const g = bucketOf(one);
      return !g || (!NEEDS_GROUPS.has(g as Placed['group']) && g !== 'atWork');
    })
    .sort(byNewest);

  const out: Section[] = [];
  if (needs.length) out.push({ key: 'needs', title: 'Needs you', tone: 'warn', list: needs });
  if (working.length)
    out.push({ key: 'working', title: 'Working', tone: 'working', list: working });
  if (recent.length) out.push({ key: 'recent', title: 'Recent', tone: 'recent', list: recent });
  if (blankItems.length) out.push({ key: 'blank', title: 'Empty', list: blankItems });
  if (awayItems.length) out.push({ key: 'away', title: 'Archived', list: awayItems });
  return out;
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

export function Rows({
  box,
  groups,
  now,
  byProject = false,
  found,
  current,
  around = current,
  variant = 'rail',
}: {
  box: RefObject<HTMLElement | null>;
  groups: readonly Group[];
  now: number;
  byProject?: boolean;
  found?: Found;
  current?: string;
  around?: string;
  variant?: 'rail' | 'index';
}) {
  const held = useList((s) => s.held);
  const open = useList((s) => s.open);
  const pressed = useList((s) => s.pressed);
  useEffect(() => () => useList.setState({ held: {} }), []);
  const mixed =
    new Set(groups.flatMap(({ list }) => list.map(({ session }) => session.provider))).size > 1;
  const isHeld = ({ id }: Shown) => [held.pointer, held.keyboard, held.left, around].includes(id);

  const sections = buildSections(groups, byProject, found);
  const everywhere = [
    ...groups.flatMap(({ list }) => list),
    ...(found?.hits ?? []).map((hit) => ({ hit })),
  ];
  const names = namesOf(new Set(everywhere.map((one) => projectIn(one).root)));
  const nameOf = (one: Shown, sectionKey: string) => {
    if (byProject && sectionKey !== 'blank' && sectionKey !== 'away') return undefined;
    const { name, root } = projectIn(one);
    return names.get(root) || name;
  };

  const renderRows = (list: readonly Shown[], section: Section) => (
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
          day={section.day}
          project={nameOf({ id, session, hit }, section.key)}
          mixed={mixed}
          isCurrent={id === current}
          variant={variant}
        />
      ))}
    </ul>
  );

  const renderSection = (section: Section) => {
    const { key, title, list, tone } = section;
    const limit = found ? list.length : key === 'recent' ? 20 : key === 'away' ? 0 : list.length;
    const cut = open.includes(key) ? limit : Math.max(limit, list.findLastIndex(isHeld) + 1);
    if (key === 'blank') {
      return (
        <section className="sp-group" key={key}>
          <Others id="blank" summary={say.blank(list.length)} holds={list.some(isHeld)}>
            {() => renderRows(list, section)}
          </Others>
        </section>
      );
    }
    if (key === 'away') {
      return (
        <section className="sp-group" key={key}>
          <Others id="away" summary={`Archived (${list.length})`} holds={list.some(isHeld)}>
            {() => renderRows(list, section)}
          </Others>
        </section>
      );
    }
    return (
      <section className="sp-group" key={key}>
        {title && (
          <h2>
            <span className="sp-group-title">
              {tone === 'working' && (
                <span className="sp-status-dot is-working" aria-hidden="true" />
              )}
              <span>{title}</span>
            </span>
            <span className="sp-group-count">{list.length}</span>
          </h2>
        )}
        {renderRows(list.slice(0, cut), section)}
        {list.length > cut && (
          <Others id={key} summary={say.andMore(list.length - cut, 'session')}>
            {() => renderRows(list.slice(cut), section)}
          </Others>
        )}
      </section>
    );
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: tracks active row for stable sorting.
    <div
      className={`sp-rows ${byProject ? 'sp-projects' : ''}`.trim()}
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
      <Still box={box} of={`${byProject} ${found?.word ?? ''}`} pressed={pressed}>
        {sections.map(renderSection)}
      </Still>
    </div>
  );
}
