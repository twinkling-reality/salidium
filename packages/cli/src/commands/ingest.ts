import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatBytes, localTime, basename as pathBasename } from '@salidium/core';
import {
  chooseRetentionPolicy,
  codeCopiesSize,
  compactionShortage,
  configurationStamp,
  createFileOperationalConfigBackend,
  daemonPaths,
  eraseCodeCopies,
  eraseCopies,
  eraseOutsideStore,
  historyIsClaimed,
  inDatabaseUsedSince,
  insideRepository,
  inspectStoreLayout,
  readDaemonJson,
  reconcileRetention,
  removeStaleStoreCopies,
  retentionInForce,
  runRetentionCompactionMaintenance,
  SqliteStore,
  stoppedAfterCopies,
  storeDamage,
  storeFileSizes,
  withCopies,
} from '@salidium/daemon';
import {
  type DaemonInfo,
  OPERATIONS_CONTRACT_VERSION,
  RetentionDaysSchema,
  StorageDeletionPreviewSchema,
  type StorageDeletionResult,
  StorageDeletionResultSchema,
  type StorageDeletionScope,
} from '@salidium/protocol';
import { auditClaims, renderAudit } from '../auditClaims.ts';
import { askDaemon, notFound, RefusedError, refusal } from '../daemonAnswer.ts';
import { daemonPage } from '../daemonPage.ts';
import { pageText } from '../pageText.ts';
import { type BriefPayload, plainLine, renderBriefReport } from '../render.ts';
import {
  findStoredSession,
  pickSession,
  providerDisplayName,
  sessionLine,
  sessionNotPicked,
  sessionSearchQuery,
} from '../showSession.ts';
import {
  changeLiveConfig,
  liveStoreWriteBlocked,
  presenceOf,
  presenceSoon,
  salidiumHome,
  settingsFileProblem,
  silentDaemon,
  storeDamageAdvice,
  storeHasWriter,
} from './shared.ts';
import { maintenanceCommand } from './status.ts';

/** Why the daemon failed at an answer, and what to do. What it could not read is read here again. */
function whyItFailed({ message, sessionId }: RefusedError): string {
  const { db, logFile } = daemonPaths(salidiumHome);
  try {
    const store = new SqliteStore(db, { readOnly: true });
    try {
      if (sessionId) store.eventsAfter(sessionId, -1);
      else store.listSessions();
    } finally {
      store.close();
    }
  } catch (error) {
    if (storeDamage(error)) return storeDamageAdvice(true);
  }
  return `Salidium could not answer because of an error of its own (${message}). The reason is in ${logFile}.`;
}

export async function runShowCommand(arg: string | undefined, argv: string[]): Promise<number> {
  try {
    return await showSession(arg, argv);
  } catch (error) {
    if (!(error instanceof RefusedError) || error.status < 500) throw error;
    process.stderr.write(`${whyItFailed(error)}\n`);
    return 1;
  }
}

async function showSession(arg: string | undefined, argv: string[]): Promise<number> {
  const d = readDaemonJson(salidiumHome);
  const presence = await presenceSoon(d);
  if (!d || presence !== 'reachable') {
    process.stderr.write(
      d && presence === 'unresponsive'
        ? silentDaemon(d)
        : 'daemon is not running; start it with `npx salidium start`\n',
    );
    return 1;
  }
  const flag = (name: string) => {
    const prefix = `--${name}=`;
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit === undefined ? undefined : hit.slice(prefix.length);
  };
  const api = async <T>(path: string, sessionId?: string): Promise<T> => {
    const res = await askDaemon(d, path);
    if (!res.ok) throw new RefusedError(path, res.status, sessionId);
    return (await res.json()) as T;
  };
  type Summary = {
    id: string;
    cwd: string;
    provider: string;
    status: string;
    lastEventAt?: string;
  };
  /** `/api/sessions/search`: the newest matching rows, and what they are a window of. */
  type SessionList = { sessions: Summary[]; matched: number; total: number };
  const wanted = arg && !arg.startsWith('--') ? arg : undefined;
  /*
   * Matching is the daemon's job, not this process's. `/api/sessions` is one capped page, so a
   * filter applied here could only ever pick from that newest window and would miss an older
   * session that still exists in the store.
   *
   * The daemon matches every typed word against the row's title, repo root, cwd and provider
   * session id. A whole session id is `provider:providerSessionId` and appears in none of those
   * four, so the provider prefix is dropped from the query and put back by the exact-id
   * preference below: that is what keeps an id pasted out of the UI working.
   */
  const query = sessionSearchQuery(wanted);
  const search = async (): Promise<SessionList> => {
    try {
      return await api<SessionList>(`/api/sessions/search?q=${encodeURIComponent(query)}`);
    } catch (err) {
      // A daemon started before this route existed answers 404, and the tempting fallback, to
      // filter the capped page, is the bug this replaced: it would answer from the newest 500
      // rows again and not say it had. Name the cause instead.
      if (err instanceof Error && err.message.endsWith(': 404'))
        throw new Error('this daemon is older than the CLI; run `npx salidium restart`');
      throw err;
    }
  };
  const list = wanted ? await search() : undefined;
  const sessions = list ? list.sessions : await api<Summary[]>('/api/sessions');
  /*
   * An id wins wherever it sits in the result. Words take the newest match, the daemon having
   * ordered them by recency: the name of a repository means the last work in it. A part of an id
   * means one session, so when two have it a person has to say which.
   */
  const pick = wanted ? pickSession(sessions, wanted) : undefined;
  if (wanted && pick?.kind === 'several' && pick.by !== 'words') {
    process.stderr.write(sessionNotPicked(wanted, pick));
    return 1;
  }
  const picked =
    pick === undefined || pick.kind === 'several'
      ? (pick?.sessions ?? sessions)[0]
      : pick.kind === 'one'
        ? pick.session
        : undefined;
  if (!picked) {
    // `total` is counted over the store by the same predicate the query used, so this says how
    // much was actually looked at rather than how much happened to be on a page.
    process.stderr.write(
      wanted
        ? `no session matching ${plainLine(wanted)}; ${list?.total ?? 0} searched by name, repo, path and id\n`
        : 'no sessions yet\n',
    );
    return 1;
  }
  const rawWidth = flag('width');
  let width: number | undefined;
  if (rawWidth !== undefined) {
    if (!/^\d+$/.test(rawWidth) || Number(rawWidth) < 1) {
      process.stderr.write('--width must be a positive whole number\n');
      return 2;
    }
    width = Number(rawWidth);
  }
  const wantBrief =
    argv.includes('--brief') ||
    Boolean(flag('delta')) ||
    Boolean(flag('query')) ||
    Boolean(flag('steer'));
  if (!wantBrief && argv.includes('--json')) {
    process.stderr.write('--json requires --brief\n');
    return 2;
  }
  if (wantBrief) {
    const params = new URLSearchParams();
    const deltaFlag = flag('delta');
    const queryFlag = flag('query');
    if (deltaFlag) params.set('delta', deltaFlag);
    if (queryFlag) params.set('query', queryFlag);
    for (const a of argv) {
      if (a.startsWith('--steer=')) {
        params.append('steer', a.slice('--steer='.length));
      } else if (a === '--steer') {
        params.set('draftSteering', '1');
      }
    }
    const qs = params.toString();
    const response = await askDaemon(
      d,
      `/api/sessions/${encodeURIComponent(picked.id)}/brief${qs ? `?${qs}` : ''}`,
    );
    if (response.status === 400) {
      const { error } = (await response.json()) as { error: string };
      process.stderr.write(`${error}\n`);
      return 2;
    }
    if (response.status === 404) throw await notFound(response, picked.id);
    if (!response.ok)
      throw new RefusedError(`the brief of ${picked.id}`, response.status, picked.id);
    const briefPayload = (await response.json()) as BriefPayload;
    if (argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(briefPayload, null, 2)}\n`);
      return 0;
    }
    const view = await api<never>(`/api/sessions/${encodeURIComponent(picked.id)}/view`, picked.id);
    const daemonInfo = await api<DaemonInfo>('/api/info');
    process.stdout.write(
      renderBriefReport(view, briefPayload, {
        width,
        project: pathBasename(picked.cwd),
        agent: providerDisplayName(picked.provider, daemonInfo.providers),
        status: picked.status,
      }),
    );
    return 0;
  }
  const levels: Record<string, 0 | 1 | 2> = { summary: 0, detail: 1, source: 2 };
  const rawDetail = flag('detail');
  if (rawDetail !== undefined && !Object.hasOwn(levels, rawDetail)) {
    process.stderr.write('detail must be summary, detail, or source\n');
    return 2;
  }
  const detail = levels[rawDetail ?? 'detail'] ?? 1;
  process.stdout.write(pageText(await daemonPage(d, picked.id), { width, detail }));
  return 0;
}

export function runAuditClaimsCommand(argv: string[]): number {
  /*
   * Reads the store directly rather than through the API. The audit has to see everything:
   * the API's session list is capped and filtered for a reader, and an audit that silently
   * measures the newest few hundred sessions reports a number nobody can act on. Opened
   * read-only alongside a running daemon, which WAL makes safe.
   */
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db)) {
    process.stderr.write(`no store at ${db}; run salidium once to create one\n`);
    return 1;
  }
  const flag = (name: string) => {
    const prefix = `--${name}=`;
    const hit = argv.find((a) => a.startsWith(prefix));
    return hit === undefined ? undefined : hit.slice(prefix.length);
  };
  const num = (name: string, fallback: number) => {
    const v = flag(name);
    const n = v === undefined ? Number.NaN : Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  const opts = {
    sample: num('sample', 8),
    only: (flag('only') ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
    seed: num('seed', 1),
    limit: num('limit', Number.MAX_SAFE_INTEGER),
    json: argv.includes('--json'),
  };
  const store = new SqliteStore(db, { readOnly: true });
  try {
    const take = function* () {
      let n = 0;
      for (const s of store.agentMessagesBySession()) {
        if (n++ >= opts.limit) return;
        yield s;
      }
    };
    process.stdout.write(renderAudit(auditClaims(take(), opts), opts));
  } finally {
    store.close();
  }
  return 0;
}

export async function runReingestCommand(arg: string | undefined, argv: string[]): Promise<number> {
  /*
   * An adapter that learns to read something new helps nobody who already has a store.
   * A finished session's file is skipped on every start: its inode and size still match the
   * cursor, which is what makes a cold start of hundreds of transcripts take milliseconds, so
   * the session keeps the thinner reading the adapter of the day produced, permanently.
   *
   * This writes durable jobs rather than deleting recovery cursors. It also includes paths
   * preserved only in event provenance when an old cursor row is missing. The next daemon
   * start processes those exact paths before its age-limited discovery pass, and a crash leaves
   * the jobs retryable. Event ids still dedupe the canonical log while fingerprint sidecars can
   * be strengthened from the newly-read raw records.
   */
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db)) {
    process.stderr.write(`no store at ${db}\n`);
    return 1;
  }
  if (argv.includes('--status')) {
    const store = new SqliteStore(db, { readOnly: true });
    try {
      const jobs = store.reingestJobs();
      if (jobs.length === 0) {
        process.stdout.write('No re-ingestion jobs recorded.\n');
        return 0;
      }
      const statuses = ['queued', 'running', 'completed', 'missing', 'failed'] as const;
      const counts = new Map(statuses.map((status) => [status, 0]));
      for (const job of jobs) counts.set(job.status, (counts.get(job.status) ?? 0) + 1);
      process.stdout.write(
        `Re-ingestion: ${jobs.length} jobs, ${statuses.map((status) => `${counts.get(status) ?? 0} ${status}`).join(', ')}.\n`,
      );
      const visible = argv.includes('--verbose')
        ? jobs
        : jobs.filter((job) => job.status === 'missing' || job.status === 'failed');
      for (const job of visible)
        process.stdout.write(
          `${job.status.padEnd(9)} ${job.sessionId} ${job.path} (attempts ${job.attempts}, parser ${job.parserRevision})${job.error ? `: ${job.error}` : ''}\n`,
        );
      if (!argv.includes('--verbose') && visible.length < jobs.length)
        process.stdout.write('Use --status --verbose to list every job.\n');
    } finally {
      store.close();
    }
    return 0;
  }
  if (await liveStoreWriteBlocked('queue re-ingestion')) return 2;
  const target = arg && !arg.startsWith('--') ? arg : undefined;
  if (!target && !argv.includes('--all')) {
    process.stderr.write('name a session, or pass --all to re-read every session file\n');
    return 2;
  }
  const store = new SqliteStore(db);
  let queued = 0;
  let missing = 0;
  let named = '';
  try {
    const sources = store.reingestSources();
    // The files of a removed session are known, so that it stays removed. Reading them adds nothing.
    const removed = (id: string) => {
      const tombstone = store.sessionTombstone(id);
      return tombstone && !store.getSession(id) ? tombstone : undefined;
    };
    let matching = sources.filter((s) => !removed(s.sessionId));
    if (target) {
      let pick = findStoredSession(store, target);
      // A file can be known while its session has no record yet.
      if (pick.kind === 'none')
        pick = pickSession(
          [...new Set(sources.map((s) => s.sessionId))]
            .filter((id) => id.toLowerCase().includes(sessionSearchQuery(target).toLowerCase()))
            .map((id) => ({ id })),
          target,
        );
      if (pick.kind !== 'one') {
        process.stderr.write(sessionNotPicked(target, pick));
        return 1;
      }
      const { id } = pick.session;
      const tombstone = removed(id);
      if (tombstone) {
        process.stderr.write(
          `${id} is not read again: ${tombstone.expired ? 'the limit for old sessions removed it' : 'it was deleted from Salidium'}.\n`,
        );
        return 1;
      }
      named = ` of ${sessionLine(pick.session)}`;
      matching = sources.filter((s) => s.sessionId === id);
    }
    if (matching.length === 0) {
      process.stderr.write(
        target ? `no session files recorded for ${target}\n` : 'no session files recorded\n',
      );
      return 1;
    }
    for (const s of matching) {
      // A store-backed provider's cursor key is `<store path>#<session id>`, not a file.
      const hash = s.path.lastIndexOf('#');
      const file = hash > 0 && !existsSync(s.path) ? s.path.slice(0, hash) : s.path;
      if (!existsSync(file)) missing++;
      store.enqueueReingest(s);
      queued++;
    }
  } finally {
    store.close();
  }
  process.stdout.write(
    `${queued} session file${queued === 1 ? '' : 's'}${named} queued for durable re-ingestion on the next daemon start.\n`,
  );
  if (missing > 0)
    process.stdout.write(
      `${missing} file${missing === 1 ? ' is' : 's are'} currently missing; the job remains recorded with that outcome.\n`,
    );
  process.stdout.write('Restart the daemon to apply: npx salidium restart\n');
  return 0;
}

/** Names the sessions older than the limit that stay, and how a person deletes one all the same. */
function writeKeptSessions(sessionIds: readonly string[]): void {
  if (sessionIds.length === 0) return;
  const [who, them] =
    sessionIds.length === 1
      ? ['1 session older than the limit stays, because it', 'it']
      : [`${sessionIds.length} sessions older than the limit stay, because they`, 'them'];
  const shown = sessionIds.slice(0, 5);
  const more = sessionIds.length - shown.length;
  const lines = [
    `${who} may hold work Salidium has not read: the agent used the file or database since, or its folder is not there now. The limit applies once Salidium has read ${them}. \`npx salidium forget <session> --yes\` deletes one now.`,
    ...shown.map((id) => `  ${id}`),
    ...(more > 0 ? [`  and ${more} more`] : []),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

export async function runRetentionCommand(
  arg: string | undefined,
  argv: readonly string[] = [],
): Promise<number> {
  if (argv.includes('--dry-run')) {
    process.stderr.write('--dry-run is not supported by retention\n');
    return 2;
  }
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db)) {
    process.stderr.write(`no store at ${db}\n`);
    return 1;
  }
  const setsLimit = arg !== undefined && arg !== 'apply' && arg !== 'compact';
  const limit = RetentionDaysSchema.safeParse(arg === 'forever' ? arg : Number(arg)).data;
  if (setsLimit && limit === undefined) {
    process.stderr.write('retention must be forever, 30, 90, or 365 days\n');
    return 2;
  }
  // A running daemon takes a new limit itself. The rest needs the store alone.
  const daemon = readDaemonJson(salidiumHome);
  const live = setsLimit && (await presenceOf(daemon)) === 'reachable';
  if (daemon && live) {
    try {
      await changeLiveConfig(daemon, { retention: { days: limit } });
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  } else if (arg !== undefined && (await liveStoreWriteBlocked('change or apply retention')))
    return 2;
  const store = new SqliteStore(db, { readOnly: arg === undefined || live });
  try {
    const unusable = arg === undefined || arg === 'apply' ? settingsFileProblem(store) : undefined;
    if (unusable) process.stdout.write(`${unusable}\n`);
    if (arg === 'apply') {
      const running = readDaemonJson(salidiumHome);
      if (await storeHasWriter(running)) {
        process.stderr.write(
          'stop Salidium before applying cleanup manually; the running daemon applies the configured policy safely\n',
        );
        return 2;
      }
      // As a daemon start does, so that a limit 0.9.0 wrote in one place alone deletes nothing.
      const conflict = reconcileRetention(createFileOperationalConfigBackend(salidiumHome), store);
      if (conflict) {
        const kept = store.retentionPolicy();
        const label = (v: typeof kept) => (v === 'forever' ? 'forever' : `${v} days`);
        process.stdout.write(
          `Warning: two retention limits were stored (config file: ${label(conflict.file)}, store: ${label(conflict.store)}); keeping the longer one (${label(kept)}).\n`,
        );
      }
      const eligible = store.retentionPreview();
      const { cutoff } = eligible;
      const unknown = new Set(
        store
          .allSources()
          .filter((source) => cutoff !== undefined && inDatabaseUsedSince(source, cutoff))
          .map((source) => source.sessionId),
      );
      const applied = store.applyRetention(undefined, undefined, undefined, [...unknown]);
      writeKeptSessions([
        ...eligible.kept,
        ...eligible.sessions.map(({ id }) => id).filter((id) => unknown.has(id)),
      ]);
      sayLeftBehind(
        eraseTraces(
          store,
          applied.sessions.map((session) => session.id),
        ),
      );
      process.stdout.write(
        `Forgot ${applied.sessions.length} complete session${applied.sessions.length === 1 ? '' : 's'} (${formatBytes(applied.bytes)}, ${applied.eventCount} events). SQLite can reuse the freed pages; run \`npx salidium retention compact\` offline to return them to the OS.\n`,
      );
      return 0;
    }
    if (arg === 'compact') {
      const dbBytes = statSync(db).size;
      const walPath = `${db}-wal`;
      const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
      const shortage = compactionShortage(db);
      if (shortage) {
        process.stderr.write(`${shortage}\n`);
        return 2;
      }
      removeStaleStoreCopies(db);
      runRetentionCompactionMaintenance(salidiumHome, () => store.compact());
      const compactedBytes = statSync(db).size;
      process.stdout.write(
        `Compacted the offline store from ${formatBytes(dbBytes + walBytes)} to ${formatBytes(compactedBytes)}.\n`,
      );
      return 0;
    }
    if (limit !== undefined) {
      if (!live) chooseRetentionPolicy(salidiumHome, store, limit);
      process.stdout.write(
        limit === 'forever'
          ? 'Session history is kept forever. Nothing was deleted.\n'
          : `Sessions older than ${limit} days will expire automatically in bounded batches. Working, waiting, and pinned sessions are never eligible.\n`,
      );
    }
    const backend = createFileOperationalConfigBackend(salidiumHome);
    if (arg === undefined) {
      const read = backend.read();
      const kept = store.retentionPolicy();
      const agreed = store.retentionStamp();
      const stamp = read.warning ? agreed : configurationStamp(read.stored);
      const file = read.stored.settings.retention?.days;
      const agreement = store.retentionAgreement();
      const alone = agreement === 'changed' || (agreement === 'agreed' && stamp !== agreed);
      const conflict =
        file === undefined
          ? !read.warning &&
            read.stored.revision > (read.stored.migratedFrom === undefined ? 0 : 1) &&
            alone &&
            kept !== 'forever'
            ? { file: 'forever' as const, store: kept }
            : undefined
          : file !== kept && alone
            ? { file, store: kept }
            : undefined;
      if (conflict) {
        const nextPolicy = retentionInForce(backend, store);
        const label = (v: typeof nextPolicy) => (v === 'forever' ? 'forever' : `${v} days`);
        process.stdout.write(
          `Warning: two retention limits were stored (config file: ${label(conflict.file)}, store: ${label(conflict.store)}); keeping the longer one (${label(nextPolicy)}).\n`,
        );
      }
    }
    const policy = retentionInForce(backend, store);
    const preview = store.retentionPreview(policy);
    const storeBytes = storeFileSizes(salidiumHome)?.totalBytes ?? 0;
    process.stdout.write(`Policy: ${policy === 'forever' ? 'forever' : `${policy} days`}\n`);
    process.stdout.write(`Store: ${formatBytes(storeBytes)}\n`);
    if (storeBytes >= 1000 * 1000 * 1000)
      process.stdout.write(
        inspectStoreLayout(db).optimized
          ? 'Storage warning: history is over 1 GB. Preview exactly what retention would delete before opting in.\n'
          : 'Lossless storage optimization is available before deleting history. Run `npx salidium storage`, then `npx salidium storage optimize`; it coordinates queue drain and daemon stop.\n',
      );
    process.stdout.write(`Pinned: ${store.pinnedSessionIds().length}\n`);
    process.stdout.write(
      policy === 'forever'
        ? 'Cleanup preview: no sessions are eligible.\n'
        : `Cleanup preview: ${preview.sessions.length} complete session${preview.sessions.length === 1 ? '' : 's'}, ${preview.eventCount} events, about ${formatBytes(preview.bytes)}.\n`,
    );
    writeKeptSessions(preview.kept);
    return 0;
  } finally {
    store.close();
  }
}

/**
 * The rest of a removal while Salidium is stopped: what is kept elsewhere, and the freed pages. Also
 * the rest of an earlier removal that was stopped. Returns what could not be removed.
 */
function eraseTraces(store: SqliteStore, removed: readonly string[], all = false): string[] {
  const stopped = store.sessionsNotErased().filter((id) => !removed.includes(id));
  const inPages = store.sessionsInOldPages().length;
  if (!all && removed.length + stopped.length + inPages === 0) return [];
  const erased = eraseOutsideStore(salidiumHome, all ? 'all' : [...removed, ...stopped]);
  if (!store.eraseRemoved())
    erased.problems.push(
      'the write-ahead log, which another program is reading (`npx salidium storage compact` removes it)',
    );
  if (stopped.length > 0)
    process.stderr.write(
      `Also erased the rest of ${stopped.length} session${stopped.length === 1 ? '' : 's'}, whose deletion had not come to its end.\n`,
    );
  if (erased.payloads > 0)
    process.stderr.write(
      `Also removed ${erased.payloads} hook payload${erased.payloads === 1 ? '' : 's'} that had been set aside.\n`,
    );
  return erased.problems;
}

function sayLeftBehind(what: readonly string[] = []): void {
  if (what.length > 0) process.stderr.write(`Not removed: ${what.join('; ')}.\n`);
}

/** Says what a deletion did. Gives back 1 when something stays that should have gone. */
function sayForgotten(
  result: StorageDeletionResult,
  options: { json: boolean; quiet: boolean },
): number {
  const code = result.leftBehind?.length ? 1 : 0;
  sayLeftBehind(result.leftBehind);
  if (options.quiet) return code;
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return code;
  }
  if (!existsSync(daemonPaths(salidiumHome).db))
    process.stdout.write('No sessions are recorded.\n');
  else
    process.stdout.write(
      `Forgot ${result.removedSessions} session${result.removedSessions === 1 ? '' : 's'} (${result.removedEvents.toLocaleString()} events, ${formatBytes(result.removedBytes)}). Run \`npx salidium storage compact\` to return reusable space to disk.\n`,
    );
  for (const note of result.notes ?? []) process.stdout.write(`${note}\n`);
  return code;
}

/**
 * The daemon answers when nothing of the sessions is left, which takes a while in a large store,
 * and Node waits five minutes for it. Null when no answer came, which does not say that the daemon
 * did nothing.
 */
async function askToForget(
  daemon: { port: number; token: string },
  path: string,
  init: { method: string; body?: string },
): Promise<{ status: number; body?: unknown; why?: string } | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${daemon.token}`,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    const { status, ok } = response;
    if (ok) return { status, body: await response.json() };
    // Such as a full disk, which is when a person wants to delete something.
    const { error } = (await response.json().catch(() => ({}))) as { error?: string };
    return { status, ...(error ? { why: error } : {}) };
  } catch {
    return null;
  }
}

export async function runStorageCommand(
  arg: string | undefined,
  args: string[],
  options: { assumeYes: boolean; json: boolean; quiet: boolean },
): Promise<number> {
  if (arg !== 'optimize' && args.includes('--dry-run')) {
    process.stderr.write('--dry-run is only supported by storage optimize\n');
    return 2;
  }
  const { db } = daemonPaths(salidiumHome);
  const hasStore = existsSync(db);
  // Somebody who only used the engine has copies of code and no store, and can delete them too.
  const hasCopies = existsSync(join(salidiumHome, 'engine'));
  if (!hasStore && arg === undefined && hasCopies && !options.json && !options.quiet) {
    process.stdout.write(
      `No sessions are recorded.\nCopies of source code: ${formatBytes(codeCopiesSize(salidiumHome))}\n`,
    );
    return 0;
  }
  if (!hasStore && !(arg === 'forget' && hasCopies)) {
    process.stderr.write(`no store at ${db}\n`);
    return 1;
  }
  if (
    arg !== undefined &&
    arg !== 'optimize' &&
    arg !== 'composition' &&
    arg !== 'forget' &&
    arg !== 'compact'
  ) {
    process.stderr.write('storage accepts `composition`, `forget`, `compact`, or `optimize`\n');
    return 2;
  }
  if (arg === 'forget') {
    const forgetAll = args.includes('--all');
    let projectTarget: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      if (!token) continue;
      if (token.startsWith('--project=')) {
        projectTarget = token.slice('--project='.length);
        break;
      }
      if (token === '--project') {
        projectTarget = args[i + 1];
        break;
      }
    }
    if ((forgetAll && projectTarget !== undefined) || (!forgetAll && projectTarget === undefined)) {
      process.stderr.write('usage: npx salidium storage forget (--project PATH | --all) [--yes]\n');
      return 2;
    }
    const scope: StorageDeletionScope = forgetAll
      ? { kind: 'all' }
      : {
          kind: 'project',
          project: projectTarget === '' ? '' : resolve(projectTarget ?? ''),
        };
    const daemon = readDaemonJson(salidiumHome);
    const presence = await presenceOf(daemon);
    if (daemon && presence === 'unresponsive') {
      process.stderr.write(`${silentDaemon(daemon)}Nothing was deleted.\n`);
      return 2;
    }
    if (presence === 'absent' && historyIsClaimed(salidiumHome)) {
      process.stderr.write(
        'another Salidium process is using the history, such as storage work in another window; let it end before deleting history\n',
      );
      return 2;
    }
    if (!options.assumeYes) {
      let preview: ReturnType<SqliteStore['previewStorageDeletion']>;
      if (daemon && presence === 'reachable') {
        const response = await fetch(
          `http://127.0.0.1:${daemon.port}/api/operations/storage/preview`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${daemon.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(scope),
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!response.ok) {
          process.stderr.write(`${refusal('storage preview', response.status)}\n`);
          return 1;
        }
        preview = StorageDeletionPreviewSchema.parse(await response.json());
      } else if (!hasStore) {
        preview = {
          contractVersion: OPERATIONS_CONTRACT_VERSION,
          scope,
          sessions: 0,
          eventCount: 0,
          bytes: 0,
          oldestAt: null,
          newestAt: null,
        };
      } else {
        const store = new SqliteStore(db, { concurrentWriter: true });
        try {
          preview = store.previewStorageDeletion(scope);
        } finally {
          store.close();
        }
      }
      if (!options.quiet) {
        if (options.json) {
          process.stdout.write(`${JSON.stringify(preview)}\n`);
        } else {
          const range =
            preview.oldestAt && preview.newestAt
              ? ` (${localTime(preview.oldestAt).slice(0, 10)} to ${localTime(preview.newestAt).slice(0, 10)})`
              : '';
          const targetLabel =
            scope.kind === 'all'
              ? 'all recorded history'
              : scope.project || 'sessions with no recorded project';
          process.stdout.write(
            `Preview for ${targetLabel}: ${preview.sessions} session${preview.sessions === 1 ? '' : 's'}, ${preview.eventCount.toLocaleString()} events, ${formatBytes(preview.bytes)}${range}.\n`,
          );
          const inside = scope.kind === 'project' ? insideRepository(scope.project) : undefined;
          if (hasCopies && targetLabel !== 'sessions with no recorded project')
            process.stdout.write(
              scope.kind === 'all'
                ? 'The copies of source code are deleted too, and what the catalog read from repositories.\n'
                : inside
                  ? `${inside}\n`
                  : 'The copies of its code are deleted too, and its entry in the Explorer.\n',
            );
          if (inside && preview.sessions === 0) return 0;
          process.stdout.write(
            `Re-run with --yes to delete ${preview.sessions === 1 ? 'this session' : preview.sessions === 0 && hasCopies ? 'them' : `these ${preview.sessions} sessions`}.\n`,
          );
        }
      }
      return 0;
    }
    if (daemon && presence === 'reachable') {
      const answer = await askToForget(daemon, '/api/operations/storage/delete', {
        method: 'POST',
        body: JSON.stringify({ scope }),
      });
      if (!answer) {
        process.stderr.write(
          'Salidium did not confirm that it forgot the sessions, and may still be at work. `npx salidium storage` shows what is stored now.\n',
        );
        return 1;
      }
      if (!answer.body) {
        process.stderr.write(`${refusal('storage deletion', answer.status, answer.why)}\n`);
        return 1;
      }
      // Once more here, because a Salidium that still runs from before an update leaves the copies.
      return sayForgotten(
        withCopies(
          StorageDeletionResultSchema.parse(answer.body),
          eraseCopies(salidiumHome, scope, homedir()),
        ),
        options,
      );
    }
    if (!hasStore) {
      const nothing = {
        contractVersion: OPERATIONS_CONTRACT_VERSION,
        scope,
        removedSessions: 0,
        removedEvents: 0,
        removedBytes: 0,
        oldestAt: null,
        newestAt: null,
      };
      return sayForgotten(
        withCopies(nothing, eraseCopies(salidiumHome, scope, homedir())),
        options,
      );
    }
    const first = eraseCodeCopies(salidiumHome, scope);
    let store: SqliteStore | undefined;
    try {
      store = new SqliteStore(db);
      const applied = store.applyStorageDeletion(scope);
      if (applied.status !== 'deleted') return 1;
      const leftBehind = eraseTraces(store, applied.removedSessionIds, scope.kind === 'all');
      const result = { ...applied.result, ...(leftBehind.length > 0 ? { leftBehind } : {}) };
      const second = eraseCopies(salidiumHome, scope, homedir());
      return sayForgotten(withCopies(withCopies(result, first), second), options);
    } catch (error) {
      process.stderr.write(`${stoppedAfterCopies(error, first).message}\n`);
      return 1;
    } finally {
      store?.close();
    }
  }
  if (arg === 'compact') {
    return maintenanceCommand('compact', args, { json: options.json, quiet: options.quiet });
  }
  /*
   * Measured here rather than asked of the daemon. It is read-only, a typed command is allowed
   * to take the ten seconds it costs, and this way the answer is available with the daemon
   * stopped, which is exactly when someone is looking at a store that has grown too large.
   */
  if (arg === 'composition') {
    const store = new SqliteStore(db, { concurrentWriter: true });
    try {
      const measured = store.storageComposition();
      if (options.json) {
        process.stdout.write(`${JSON.stringify(measured)}\n`);
        return 0;
      }
      const label: Record<string, string> = {
        sessions: 'Recorded sessions',
        checkpoints: 'Saved states',
        provenance: 'Where each entry came from',
        structure: 'Indexes and metadata',
        reusable: 'Freed space',
      };
      const copies = codeCopiesSize(salidiumHome);
      process.stdout.write(
        `On this computer: ${formatBytes((measured.fileBytes ?? 0) + copies)}\n`,
      );
      const files = storeFileSizes(salidiumHome);
      if (files && files.totalBytes > (measured.fileBytes ?? 0))
        process.stdout.write(
          `The store takes ${formatBytes(files.totalBytes)} on disk: its write log, ${formatBytes(files.walBytes)} now, repeats recent changes.\n`,
        );
      for (const part of measured.parts)
        process.stdout.write(
          `  ${(label[part.key] ?? part.key).padEnd(30)} ${formatBytes(part.bytes)}\n`,
        );
      if (copies > 0)
        process.stdout.write(`  ${'Copies of source code'.padEnd(30)} ${formatBytes(copies)}\n`);
      process.stdout.write(
        `\n${measured.sessions ?? 0} sessions across ${measured.projects.length + measured.projectsOmitted} projects.\n`,
      );
      for (const project of measured.projects)
        process.stdout.write(
          `  ${formatBytes(project.bytes).padStart(9)}  ${String(project.sessions).padStart(4)} ${project.sessions === 1 ? 'session ' : 'sessions'}  ${plainLine(project.path) || 'No project recorded'}\n`,
        );
      if (measured.projectsOmitted > 0)
        process.stdout.write(`  ${measured.projectsOmitted} more not listed.\n`);
      process.stdout.write(
        '\nIndexes and metadata: what remains after the named parts, not a separate measurement.\n',
      );
      return 0;
    } finally {
      store.close();
    }
  }
  if (arg === undefined) {
    const layout = inspectStoreLayout(db);
    if (options.quiet) return layout.optimized ? 0 : 3;
    if (options.json) process.stdout.write(`${JSON.stringify(layout)}\n`);
    else {
      const store = new SqliteStore(db, { concurrentWriter: true });
      let measured: ReturnType<SqliteStore['storageComposition']> | undefined;
      try {
        measured = store.storageComposition();
      } finally {
        store.close();
      }
      const reusable = measured?.parts.find((part) => part.key === 'reusable')?.bytes ?? 0;
      const copies = codeCopiesSize(salidiumHome);
      const total = (storeFileSizes(salidiumHome)?.totalBytes ?? 0) + copies;
      process.stdout.write(
        `Total on disk: ${formatBytes(total)} · Freed space: ${formatBytes(reusable)}\n`,
      );
      if (copies > 0) process.stdout.write(`Copies of source code: ${formatBytes(copies)}\n`);
      process.stdout.write(`Layout: ${layout.optimized ? 'Optimized' : 'Legacy'}\n`);
      process.stdout.write(`Page size: ${formatBytes(layout.pageSize)}\n`);
      process.stdout.write(
        `Events: ${layout.eventsWithoutRowid ? 'WITHOUT ROWID' : 'rowid table'}, ${layout.eventJsonType ?? 'unknown'} payload\n`,
      );
      process.stdout.write(`Checkpoints: ${layout.checkpointType ?? 'unknown'} payload\n`);
      if (measured && measured.projects.length > 0) {
        process.stdout.write(
          `Projects (${measured.sessions ?? 0} sessions across ${measured.projects.length + measured.projectsOmitted} projects):\n`,
        );
        for (const project of measured.projects) {
          process.stdout.write(
            `  ${formatBytes(project.bytes).padStart(9)}  ${String(project.sessions).padStart(4)} ${project.sessions === 1 ? 'session ' : 'sessions'}  ${plainLine(project.path) || 'No project recorded'}\n`,
          );
        }
        if (measured.projectsOmitted > 0)
          process.stdout.write(`  ${measured.projectsOmitted} more not listed.\n`);
      }
      if (!layout.optimized)
        process.stdout.write(
          'Lossless optimization is available. Run `npx salidium storage optimize`; it coordinates queue drain and daemon stop.\n',
        );
    }
    return layout.optimized ? 0 : 3;
  }
  return maintenanceCommand('optimize', args, { json: options.json, quiet: options.quiet });
}

export async function runPinCommand(
  cmd: 'pin' | 'unpin',
  arg: string | undefined,
): Promise<number> {
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db) || !arg) {
    process.stderr.write(!arg ? `name a session to ${cmd}\n` : `no store at ${db}\n`);
    return 2;
  }
  const running = (await presenceOf(readDaemonJson(salidiumHome))) === 'reachable';
  if (!running && (await liveStoreWriteBlocked(`${cmd} a session`))) return 2;
  // One short write, which a running Salidium sees the next time it applies the limit.
  const store = new SqliteStore(db, running ? { concurrentWriter: true } : {});
  try {
    const pick = findStoredSession(store, arg);
    if (pick.kind !== 'one') {
      process.stderr.write(sessionNotPicked(arg, pick));
      return 1;
    }
    store.pinSession(pick.session.id, cmd === 'pin');
    process.stdout.write(
      `${cmd === 'pin' ? 'Pinned' : 'No longer pinned'}: ${sessionLine(pick.session)}\n`,
    );
  } finally {
    store.close();
  }
  return 0;
}

export async function runForgetCommand(
  arg: string | undefined,
  assumeYes: boolean,
  argv: readonly string[] = [],
): Promise<number> {
  if (argv.includes('--dry-run')) {
    process.stderr.write('--dry-run is not supported by forget\n');
    return 2;
  }
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db) || !arg) {
    process.stderr.write(!arg ? 'name one session to forget\n' : `no store at ${db}\n`);
    return 2;
  }
  if (!assumeYes) {
    const store = new SqliteStore(db, { readOnly: true });
    try {
      const pick = findStoredSession(store, arg);
      if (pick.kind !== 'one') {
        process.stderr.write(sessionNotPicked(arg, pick));
        return 1;
      }
      process.stderr.write(
        `Forgetting removes the whole session and cannot be undone from Salidium:\n  ${sessionLine(pick.session)}\nTo forget it: npx salidium forget ${pick.session.id} --yes\n`,
      );
    } finally {
      store.close();
    }
    return 2;
  }
  const daemon = readDaemonJson(salidiumHome);
  const presence = await presenceOf(daemon);
  if (daemon && presence === 'unresponsive') {
    process.stderr.write(`${silentDaemon(daemon)}Nothing was deleted.\n`);
    return 2;
  }
  const running = presence === 'reachable' ? daemon : undefined;
  if (!running && (await storeHasWriter(daemon))) {
    process.stderr.write(
      'stop Salidium, or let the storage work in another window end, before forgetting a session\n',
    );
    return 2;
  }
  const store = new SqliteStore(db, { readOnly: running !== undefined });
  let id: string;
  /** What is left of a session that is gone already: records, or only words in the file. */
  let rest: 'records' | 'words' | undefined;
  /** What could not be removed. */
  let stays: string[] = [];
  try {
    const pick = findStoredSession(store, arg);
    // A running Salidium writes the file anew by itself.
    const notErased = store.sessionsNotErased();
    const left = [...notErased, ...(running ? [] : store.sessionsInOldPages())];
    const stopped = pickSession(
      [...new Set(left)].map((id) => ({ id })),
      arg,
    );
    if (pick.kind === 'none' && stopped.kind === 'one') {
      id = stopped.session.id;
      rest = notErased.includes(id) ? 'records' : 'words';
    } else if (pick.kind !== 'one') {
      process.stderr.write(sessionNotPicked(arg, pick));
      return 1;
    } else {
      id = pick.session.id;
      // Words or a part of an id can fit a session a person did not think of, and this is for good.
      if (pick.by !== 'id') {
        process.stderr.write(
          `This matches ${plainLine(arg)}:\n  ${sessionLine(pick.session)}\nForgetting cannot be undone, so name it by its whole id: npx salidium forget ${id} --yes\n`,
        );
        return 2;
      }
    }
    if (!running) {
      if (!rest) store.forgetSession(id);
      stays = eraseTraces(store, [id]);
    }
  } finally {
    store.close();
  }
  if (running) {
    const answer = await askToForget(running, `/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (!answer) {
      process.stderr.write(
        `Salidium did not confirm that it forgot ${id}, and may still be at work. Run the same command again: when it finds no such session, the session is gone.\n`,
      );
      return 1;
    }
    if (!answer.body) {
      process.stderr.write(
        `daemon refused to forget the session (${answer.status})${answer.why ? `: ${answer.why}` : ''}\n`,
      );
      return 1;
    }
    stays = (answer.body as { leftBehind?: string[] }).leftBehind ?? [];
  }
  sayLeftBehind(stays);
  process.stdout.write(
    rest === 'records'
      ? `Forgot the rest of ${id}, whose deletion had been stopped.\n`
      : rest === 'words'
        ? `Removed what was left of ${id} in the file.\n`
        : `Forgot ${id}. If the session is continued, Salidium does not record the new work either.\n`,
  );
  return stays.length > 0 ? 1 : 0;
}
