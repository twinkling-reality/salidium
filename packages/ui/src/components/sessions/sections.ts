import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { namesOf } from '../../lib/fileNames.ts';
import { NAMES } from '../names.ts';
import { type Group, lastOf, type Placed, projectOf } from './useSessions.ts';

/** What the search found of a session. */
export type Hit = Found['hits'][number];

const NEEDS_GROUPS: ReadonlySet<Placed['group']> = new Set([
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
]);

/** What rests for longer than this is quiet. */
const QUIET_AFTER = 48 * 60 * 60_000;

/**
 * Whether a session in such a group needs the person now. An agent that waits for an answer always
 * does. What only ended badly does so for two days: after that nobody is waiting for it.
 */
export const needsNow = (group: Placed['group'], last: string | undefined, now: number): boolean =>
  group === 'waiting' || (NEEDS_GROUPS.has(group) && now - Date.parse(last ?? '') <= QUIET_AFTER);

export interface Shown {
  id: string;
  session?: SessionSummary;
  row?: SessionRow;
  group?: Placed['group'];
  displayGroup?: Group['name'];
  hit?: Hit;
}

export interface Section {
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
const waitsFirst = (a: Shown, b: Shown) =>
  Number(b.displayGroup === 'waiting') - Number(a.displayGroup === 'waiting');
const byNewest = (a: Shown, b: Shown) => timeOf(b).localeCompare(timeOf(a));

export const projectIn = ({
  session,
  hit,
}: {
  session?: SessionSummary;
  hit?: Hit;
}): ReturnType<typeof projectOf> =>
  session ? projectOf(session) : { name: hit?.project ?? '', root: hit?.root ?? '' };

/** The newest of the others are never quiet, or nothing would stand here after a few days off. */
const NEWEST = 8;

/**
 * The projects with one at work come first, in the order in which they stood. The others follow by
 * their newest session. That can also be one that stands elsewhere, so that no project moves when
 * its newest session is archived.
 */
function inOrder(projects: ReadonlyMap<string, Shown[]>, all: readonly Shown[]) {
  const last = new Map<string, string>();
  for (const one of all) {
    const { root } = projectIn(one);
    if (timeOf(one) > (last.get(root) ?? '')) last.set(root, timeOf(one));
  }
  const works = (list: readonly Shown[]) => list.some(({ group }) => group === 'atWork');
  return [...projects].sort(
    ([a, one], [b, other]) =>
      Number(works(other)) - Number(works(one)) ||
      (works(one) ? 0 : (last.get(b) ?? '').localeCompare(last.get(a) ?? '')),
  );
}

/**
 * What needs the person comes first, from all projects, and of it an agent that waits. Then each project with its sessions of the
 * last two days and the newest before them, those at work before the others. What is older, empty or
 * archived is folded.
 *
 * The rows keep the order in which `useGroups` has them, because a session at work gets new entries
 * all the time, and two of them would change places again and again.
 */
export function sectionsOf(groups: readonly Group[], now: number, found?: Found): Section[] {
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
  const [others, blank, away] = [[], [], []] as [Shown[], Shown[], Shown[]];
  for (const one of all) {
    const group = one.displayGroup ?? 'day';
    if (group === 'away') away.push(one);
    else if (group === 'blank') blank.push(one);
    else if (needsNow(group, timeOf(one), now)) needs.push(one);
    else others.push(one);
  }
  const rests = (one: Shown) =>
    one.displayGroup !== 'atWork' && now - Date.parse(timeOf(one)) > QUIET_AFTER;
  // What was found stands under its project, however old it is.
  const quiet = new Set(found ? [] : [...others].sort(byNewest).slice(NEWEST).filter(rests));
  const projects = new Map<string, Shown[]>();
  for (const one of others) {
    if (quiet.has(one)) continue;
    const { root } = projectIn(one);
    projects.set(root, [...(projects.get(root) ?? []), one]);
  }
  const names = namesOf(new Set(projects.keys()));
  return [
    {
      key: 'needs',
      title: NAMES.needsYou,
      list: needs.sort((a, b) => waitsFirst(a, b) || byNewest(a, b)),
    },
    ...inOrder(projects, all).map(([root, list]): Section => {
      const isCode = list.some(({ session }) => session?.repoRoot || session?.worktree);
      const { name } = projectIn(list[0] as Shown);
      return {
        key: `project ${root}`,
        title: names.get(root) || name || 'Other',
        ...(isCode ? { code: root } : {}),
        list,
      };
    }),
    { key: 'quiet', title: NAMES.quiet, folded: true, list: [...quiet] },
    { key: 'blank', title: NAMES.empty, folded: true, list: blank },
    { key: 'away', title: NAMES.archived, folded: true, list: away },
  ].filter(({ list }) => list.length > 0) as Section[];
}
