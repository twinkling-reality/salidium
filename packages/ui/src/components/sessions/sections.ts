import type { Found, SessionRow, SessionSummary } from '@salidium/protocol';
import { NAMES } from '../names.ts';
import { type Group, lastOf, namesOf, type Placed, projectOf } from './useSessions.ts';

/** What the search found of a session. */
export type Hit = Found['hits'][number];

export const NEEDS_GROUPS: ReadonlySet<Placed['group']> = new Set([
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
]);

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
const byNewest = (a: Shown, b: Shown) => timeOf(b).localeCompare(timeOf(a));

export const projectIn = ({
  session,
  hit,
}: {
  session?: SessionSummary;
  hit?: Hit;
}): ReturnType<typeof projectOf> =>
  session ? projectOf(session) : { name: hit?.project ?? '', root: hit?.root ?? '' };

/** What rests for longer than this is quiet, unless it needs the person. */
const QUIET_AFTER = 48 * 60 * 60_000;

/**
 * What needs the person comes first, from all projects. Then each project with its sessions of the
 * last two days, those at work before the others. What is older, empty or archived is folded.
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
