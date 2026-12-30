/**
 * Which zones a repository has, from everything that was said about it: the folders of the catalog that
 * hold it, its entry in the Explorer, and its clones, worktrees and earlier places. The narrowest counts,
 * so a repository is shown only to somebody who may see all of its zones, and a lock hides it from all.
 */
import { sep } from 'node:path';
import { isClientTrustZone, type TrustZone } from '../trust-zones.ts';
import { commitsIn, type RepoIdentity, untold } from './identity.ts';
import type { RegisteredRepo } from './registered.ts';

export interface Folder {
  rootId: string;
  path: string;
  zone: TrustZone;
  locked: boolean;
}

/** A repository that something is known about: one of the lists, one that is gone, one of the Explorer. */
export interface Subject {
  id: string;
  realRoot: string;
  /** The state of its folder, so that git is asked only once about it. */
  state: string | null;
  /** Undefined when git was not asked yet, null when git cannot say it. */
  identity: RepoIdentity | null | undefined;
  /** What it had when a folder was removed that had given it. */
  kept: readonly TrustZone[];
  keptLock: boolean;
  /** Zones of others that the person said do not count for it. */
  opened: readonly TrustZone[];
}

/** Where the zone comes from that a repository has besides that of its own folder. */
export type ZoneSource = 'folder' | 'removed-folder' | 'copy' | 'explorer';

export interface Standing {
  /** All of these must be allowed. Empty when nobody said anything about it. */
  zones: ReadonlySet<TrustZone>;
  locked: boolean;
  source: ZoneSource;
  /** Git did not say yet whether it is a copy of one that has a narrower zone or a lock. */
  unsure: boolean;
}

export const holdingFolders = (realRoot: string, folders: readonly Folder[]): Folder[] =>
  folders
    .filter((f) => realRoot === f.path || realRoot.startsWith(f.path + sep))
    .sort((a, b) => b.path.length - a.path.length);

export const clientsOf = (zones: Iterable<TrustZone>): TrustZone[] =>
  [...zones].filter(isClientTrustZone);

/** The narrowest of its zones, for a person to read. */
export function zoneLabel(zones: ReadonlySet<TrustZone>): TrustZone {
  return clientsOf(zones)[0] ?? (zones.has('personal') ? 'personal' : 'oss-reference');
}

/** What the folders and the Explorer say about one repository itself. */
export function ownStanding(
  subject: Subject,
  folders: readonly Folder[],
  entry: RegisteredRepo | undefined,
): Standing {
  const zones = new Set(subject.kept);
  const holding = holdingFolders(subject.realRoot, folders);
  let source: ZoneSource = zones.size > 0 ? 'removed-folder' : 'folder';
  let open = false;
  if (clientsOf(zones).length === 0) {
    // The narrowest folder decides, except that a client's folder takes in everything in it.
    for (const [i, { zone }] of holding.entries()) {
      if (isClientTrustZone(zone)) {
        if (i > 0 && subject.opened.includes(zone)) continue;
        zones.add(zone);
        break;
      }
      if (zone === 'oss-reference') open = true;
      else if (!open) zones.add(zone);
    }
  }
  if (entry && isClientTrustZone(entry.trustZone)) {
    if (!zones.has(entry.trustZone)) source = 'explorer';
    zones.delete('personal');
    zones.add(entry.trustZone);
  } else if (entry?.zoneChosen && entry.trustZone === 'personal' && clientsOf(zones).length === 0) {
    if (!zones.has('personal')) source = 'explorer';
    zones.add('personal');
  }
  if (zones.size === 0 && (open || entry?.zoneChosen)) zones.add('oss-reference');
  return {
    zones,
    locked: subject.keptLock || entry?.ndaLock === true || holding.some((f) => f.locked),
    source,
    unsure: false,
  };
}

/** How narrow it is. Only a narrower one says something about its copies. */
export function level({ locked, zones }: Standing): number {
  if (locked) return 3;
  if (clientsOf(zones).length > 0) return 2;
  return zones.has('personal') ? 1 : 0;
}

/** The zones of its copies added to its own. */
export function withCopies(
  own: Standing,
  copies: readonly Standing[],
  opened: readonly TrustZone[],
  unsure: boolean,
): Standing {
  const out = { ...own, locked: own.locked || copies.some((c) => c.locked), unsure };
  if (level({ ...own, locked: false }) === 2) return out;
  const theirs = copies.flatMap((c) => [...c.zones]).filter((z) => !opened.includes(z));
  const clients = clientsOf(theirs);
  if (clients.length > 0) return { ...out, zones: new Set(clients), source: 'copy' };
  if (theirs.includes('personal') && !own.zones.has('personal')) {
    return { ...out, zones: new Set<TrustZone>(['personal']), source: 'copy' };
  }
  return out;
}

/** What git said about commits, by folder, its state and the commits. Kept from one request to the next. */
export type CommitAnswers = Map<string, ReadonlySet<string> | null>;
const MAX_ANSWERS = 5_000;

/** A repository that may narrow its copies. */
export interface Claim {
  subject: Subject;
  own: Standing;
}

/** Finds the narrower copies of a repository, and asks git as little as possible. */
export class CopyFinder {
  private readonly claims: readonly Claim[];
  private readonly answers: CommitAnswers;
  private readonly until: number;
  private readonly byKey = new Map<string, Claim[]>();

  /** `until` is when git is not asked any more in this request. */
  constructor(claims: readonly Claim[], answers: CommitAnswers, until: number) {
    this.claims = claims;
    this.answers = answers;
    this.until = until;
    for (const claim of claims) {
      for (const key of keysOf(claim.subject.identity)) {
        const list = this.byKey.get(key);
        if (list) list.push(claim);
        else this.byKey.set(key, [claim]);
      }
    }
  }

  /** The standing of a repository with that of its copies. */
  settle(subject: Subject, own: Standing): Standing {
    const mine = subject.identity;
    const narrower = (claim: Claim) =>
      claim.subject.id !== subject.id && level(claim.own) > level(own);
    const same = new Set(
      keysOf(mine)
        .flatMap((key) => this.byKey.get(key) ?? [])
        .filter(narrower),
    );
    let unsure = false;
    for (const claim of this.claims) {
      if (same.has(claim) || !narrower(claim)) continue;
      const theirs = claim.subject.identity;
      // Git was not asked yet, or cannot read this one. Others that it cannot read are not known to be copies.
      if (!mine || theirs === undefined) unsure = true;
      if (!mine || !theirs || !(mine.shallow || theirs.shallow)) continue;
      // Where a history was cut, the other side may still have that commit.
      const there = mine.shallow ? this.has(claim.subject, mine) : false;
      const here = theirs.shallow ? this.has(subject, theirs) : false;
      if (there === true || here === true) same.add(claim);
      // Two addresses that differ stand for two repositories when git cannot say more.
      else if (there === undefined || here === undefined) {
        if (mine.origin === null || theirs.origin === null) unsure = true;
      }
    }
    return withCopies(
      own,
      [...same].map((c) => c.own),
      subject.opened,
      unsure,
    );
  }

  /** Whether the folder has a commit of a history that was cut; undefined when git did not say it. */
  private has(at: Subject, cut: RepoIdentity): boolean | undefined {
    if (untold(cut) || at.state === null) return undefined;
    const key = [at.realRoot, at.state, ...cut.roots].join('\0');
    let found = this.answers.get(key);
    if (found === undefined) {
      if (performance.now() > this.until) return undefined;
      found = commitsIn(at.realRoot, cut.roots);
      if (this.answers.size >= MAX_ANSWERS) this.answers.clear();
      this.answers.set(key, found);
    }
    return found === null ? undefined : found.size > 0;
  }
}

/** Two repositories that share one of these are the same. */
function keysOf(identity: RepoIdentity | null | undefined): string[] {
  if (!identity) return [];
  return [
    `git folder ${identity.common}`,
    `address ${identity.self}`,
    ...(identity.origin === null ? [] : [`address ${identity.origin}`]),
    ...identity.roots.map((commit) => `commit ${commit}`),
  ];
}
