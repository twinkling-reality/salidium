/** Which trust zone a repository gets when it is added, and how the zone in force is written. */
import { useEffect, useId, useState } from 'react';
import type { ExplorerRepoSummary, ZoneInForce } from '../../api/explorerClient.ts';
import { useExplorerNavStore } from '../../store/explorerNavStore.ts';

/** What the Explorer of 0.10.0 gave to every client. */
const UNNAMED_CLIENT = 'client:default';

/** A zone by the name that the form gives it. */
export function zoneName(zone: string): string {
  if (zone === 'oss-reference') return 'Open Source';
  if (zone === 'personal') return 'Personal';
  return zone.replace(/^client:/, 'Client ');
}

/** For the form that adds a repository. The server says what the repository is now. */
export function useZoneChoice(path: string) {
  const onZoneOf = useExplorerNavStore((s) => s.onZoneOf);
  const own = useId();
  const [zone, setZone] = useState('');
  const [typed, setTyped] = useState<string | null>(null);
  const [found, setFound] = useState<{ of: string; is: ZoneInForce } | null>(null);
  const of = path.trim();
  const now = found?.of === of ? found.is : null;

  useEffect(() => {
    if (!of || !onZoneOf) return;
    let stale = false;
    const timer = setTimeout(() => {
      onZoneOf(of).then(
        (is) => stale || setFound({ of, is }),
        // Not a repository yet, or none: adding it says why.
        () => undefined,
      );
    }, 250);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [of, onZoneOf]);

  const client = typed ?? now?.client ?? '';
  let asItIs = 'As it is, or Personal if new';
  if (now) asItIs = now.zone ? `Now: ${zoneName(now.zone)}` : 'Personal, because it is new';
  return {
    chosen: zone === 'client' ? { client } : zone ? { trustZone: zone } : {},
    reset: () => {
      setZone('');
      setTyped(null);
    },
    select: (
      <>
        <label htmlFor={`${own}-zone`}>Trust Zone</label>
        <select
          id={`${own}-zone`}
          className="ex-field"
          value={zone}
          onChange={(event) => setZone(event.target.value)}
        >
          <option value="">{asItIs}</option>
          <option value="personal">Personal</option>
          <option value="oss-reference">{zoneName('oss-reference')}</option>
          <option value="client">Client</option>
        </select>
      </>
    ),
    clientName: zone === 'client' && (
      <>
        <label
          htmlFor={`${own}-client`}
          title="Only repositories with the same name can see each other."
        >
          Client Name
        </label>
        <input
          id={`${own}-client`}
          type="text"
          className="ex-field"
          value={client}
          onChange={(event) => setTyped(event.target.value)}
        />
      </>
    ),
  };
}

/** The zone that is really in force. */
export function zoneText({ trustZone, ndaLock, claimedBy }: ExplorerRepoSummary): string {
  if (claimedBy) return `${claimedBy.map(zoneName).join(' and ')}, hidden from both`;
  return ndaLock ? `${zoneName(trustZone)}, NDA Lock` : zoneName(trustZone);
}

/** Said while repositories share the zone that every client got until 0.10.0. */
export function SharedClientNote({ repos }: { repos: readonly ExplorerRepoSummary[] }) {
  const shared = repos.filter((r) => r.trustZone === UNNAMED_CLIENT && !r.ndaLock);
  if (shared.length < 2) return null;
  const names = shared.slice(0, 3).map((r) => r.displayName);
  const more = shared.length - names.length;
  return (
    <p className="sp-note" role="note">
      {names.join(', ')}
      {more > 0 && ` and ${more} more`} can see each other, because their client has no name: to
      separate them, add each again with its path, choose Client and name its client.
    </p>
  );
}
