/** Which trust zone a repository gets when it is added, and how the zone in force is written. */
import { useEffect, useState } from 'react';
import type { ExplorerRepoSummary, ZoneInForce } from '../../api/explorerClient.ts';
import { useExplorerNavStore } from '../../store/explorerNavStore.ts';

/** What the Explorer of 0.10.0 gave to every client. */
const UNNAMED_CLIENT = 'client:default';

/** For both forms that add a repository. The server says what the repository is now. */
export function useZoneChoice(path: string, className: string) {
  const onZoneOf = useExplorerNavStore((s) => s.onZoneOf);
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
  let asItIs = 'Zone: as it is, or personal if new';
  if (now) asItIs = now.zone ? `Zone now: ${now.zone}` : 'Zone: personal, because it is new';
  return {
    chosen: zone === 'client' ? { client } : zone ? { trustZone: zone } : {},
    reset: () => {
      setZone('');
      setTyped(null);
    },
    select: (
      <select
        className={className}
        aria-label="Trust zone"
        value={zone}
        onChange={(e) => setZone(e.target.value)}
      >
        <option value="">{asItIs}</option>
        <option value="personal">Personal</option>
        <option value="oss-reference">OSS reference</option>
        <option value="client">Client (isolated)</option>
      </select>
    ),
    clientName: zone === 'client' && (
      <label
        className="ex-client-name"
        title="Only repositories with the same name can see each other."
      >
        Name of the client
        <input
          type="text"
          className={className}
          value={client}
          onChange={(e) => setTyped(e.target.value)}
        />
      </label>
    ),
  };
}

/** The same for a narrow row. */
export const shortZone = ({ trustZone, claimedBy }: ExplorerRepoSummary): string =>
  claimedBy ? `${claimedBy.length} clients` : trustZone;

/** The zone that is really in force. */
export function zoneText({ trustZone, ndaLock, claimedBy }: ExplorerRepoSummary): string {
  if (claimedBy) return `${claimedBy.join(' and ')}, hidden from both`;
  return ndaLock ? `${trustZone} · NDA locked` : trustZone;
}

/** Said while repositories share the zone that every client got until 0.10.0. */
export function SharedClientNote({ repos }: { repos: readonly ExplorerRepoSummary[] }) {
  const shared = repos.filter((r) => r.trustZone === UNNAMED_CLIENT && !r.ndaLock);
  if (shared.length < 2) return null;
  const names = shared.slice(0, 3).map((r) => r.displayName);
  const more = shared.length - names.length;
  return (
    <p className="ex-rail-empty" role="note">
      {names.join(', ')}
      {more > 0 && ` and ${more} more`} can see each other, because all are in the zone{' '}
      {UNNAMED_CLIENT}: to separate them, add each again with its path, choose Client and name its
      client.
    </p>
  );
}
