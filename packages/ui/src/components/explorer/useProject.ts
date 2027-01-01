import type { Loc } from '@salidium/views';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type ChangeReviewDto,
  type DriftResponseDto,
  ExplorerApiError,
  ExplorerClient,
  type ExplorerRepoSummary,
  type GraphDeclDto,
  type GraphExpandDto,
  type GraphOverviewDto,
  type GraphTraceDto,
  type RepoDiagnosticsDto,
  type TourResponseDto,
} from '../../api/explorerClient.ts';
import { needsWalkthrough } from '../../lib/explorerWalkthrough.ts';
import {
  type ExplorerDrawerTab,
  type RegisterRepoInput,
  useExplorerNavStore,
} from '../../store/explorerNavStore.ts';
import { type ExplorerPreferences, loadExplorerPrefs, saveExplorerPrefs } from './explorerPrefs.ts';
import { type ProjectPlace, readPlace, writePlace } from './place.ts';
import { finderOf, partNames, placesIn, placesOf } from './projectParts.ts';
import { useCode } from './useCode.ts';

/** One stop of a walkthrough, or of the way that a call takes. */
export interface Step {
  key: string;
  name: string;
  loc: Loc;
}

/** What one session changed, shown on the map. */
export interface ShownSession {
  id: string;
  title: string;
  files: readonly string[];
  /** Its requests, with the files that each of them touched. */
  requests?: ReadonlyArray<{ at: number; title: string; files: readonly string[] }>;
  /** Only what this request touched is shown. */
  request?: number;
}

/** The files of a session, or of the one request that was chosen from it. */
export const filesShown = ({ files, requests, request }: ShownSession): readonly string[] =>
  requests?.find(({ at }) => at === request)?.files ?? files;

/** So long a part stays lit after an edit in it. */
const FLASH = 1_800;

/** The repository that an address names. */
const named = (repos: readonly ExplorerRepoSummary[], { repoId, repo }: ProjectPlace) =>
  repos.find((one) => one.repoId === repoId) ??
  repos.find((one) => one.displayName.toLowerCase() === repo?.toLowerCase());

const isSame = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>, key: string) =>
  (a.get(key) ?? '') === (b.get(key) ?? '');

/** Everything that the page of a project knows and can do. How it looks is not decided here. */
export function useProject(token: string) {
  const client = useMemo(() => new ExplorerClient(token), [token]);
  const [prefs, setPrefs] = useState<ExplorerPreferences>(loadExplorerPrefs);
  const [repos, setRepos] = useState<ExplorerRepoSummary[]>([]);
  const [isListed, setIsListed] = useState(false);
  const [repoId, setRepoId] = useState('');
  const [place, setPlace] = useState<ProjectPlace>(readPlace);
  const [view, setView] = useState<ExplorerDrawerTab | null>(place.view);
  const [error, setError] = useState<string>();
  const [isUnavailable, setIsUnavailable] = useState(false);
  const [note, setNote] = useState<string>();
  const [said, setSaid] = useState('');
  const [edits, setEdits] = useState(0);
  const [linked, setLinked] = useState<string[]>([]);
  const [isIndexing, setIsIndexing] = useState(false);

  /** The map with the project that it shows. Right after a change it is still that of the one before. */
  const [map, setMap] = useState<{ of: string; overview: GraphOverviewDto }>();
  const overview = map?.of === repoId ? map.overview : null;
  /** The project that is open when a late answer comes. */
  const openNow = useRef(repoId);
  openNow.current = repoId;
  const [isLoading, setIsLoading] = useState(false);
  const [review, setReview] = useState<ChangeReviewDto | null>(null);
  const [health, setHealth] = useState<RepoDiagnosticsDto | null>(null);
  /** How often somebody asked for it, and whether the last answer was none. */
  const [healthAsks, setHealthAsks] = useState(0);
  const [isHealthLost, setIsHealthLost] = useState(false);
  const [history, setHistory] = useState<DriftResponseDto | null>(null);
  const [flashing, setFlashing] = useState<ReadonlySet<string>>(new Set());
  const [isFollowing, setIsFollowing] = useState(false);

  const [partId, setPartId] = useState<string | null>(null);
  const [opened, setOpened] = useState<GraphExpandDto | null>(null);
  const [tour, setTour] = useState<TourResponseDto | null>(null);
  /** `from`: the part from which the way was followed. It comes back when that is closed. */
  const [trace, setTrace] = useState<(GraphTraceDto & { of: string; from: string | null }) | null>(
    null,
  );
  const [step, setStep] = useState(0);
  const [shown, setShown] = useState<ShownSession | null>(null);

  const [isAdding, setIsAdding] = useState(false);
  /** What the person was asked about, because it opens a repository. The same input again means yes. */
  const askedAbout = useRef('');
  const known = useRef<ReadonlyMap<string, string>>(new Map());

  const fail = useCallback((what: string, cause: unknown) => {
    setError(cause instanceof Error && cause.message ? cause.message : what);
  }, []);
  const code = useCode(client, repoId, edits, fail);
  const { open: openCode, close: closeCode } = code;

  const prefer = useCallback((patch: Partial<ExplorerPreferences>) => {
    setPrefs((before) => {
      const next = { ...before, ...patch };
      saveExplorerPrefs(next);
      return next;
    });
  }, []);

  /** Nothing is chosen any more, and nothing is open. */
  const leave = useCallback(() => {
    closeCode();
    setPartId(null);
    setOpened(null);
    setTrace(null);
    setStep(0);
  }, [closeCode]);

  const load = useCallback(async () => {
    setError(undefined);
    setIsUnavailable(false);
    try {
      const { repos: all } = await client.listRepos();
      const list = Array.isArray(all) ? all : [];
      setRepos(list);
      setRepoId((before) => {
        if (list.some((one) => one.repoId === before)) return before;
        const asked = readPlace();
        // Whoever asked for one that is not there must not get another under its name.
        return (named(list, asked) ?? (asked.repo ? undefined : list[0]))?.repoId ?? '';
      });
    } catch (cause) {
      if (cause instanceof ExplorerApiError && cause.code === 'explorer-unavailable') {
        setIsUnavailable(true);
        setRepos([]);
      } else fail('The projects could not be loaded.', cause);
    } finally {
      setIsListed(true);
    }
  }, [client, fail]);
  useEffect(() => void load(), [load]);

  const others = useMemo(() => (linked.length > 0 ? { workspaceRepoIds: linked } : {}), [linked]);

  // The new one may take long to open, or not open at all, and what is shown then stands under its
  // name: nothing of the one before may stay.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another repository begins anew.
  useEffect(() => {
    setMap(undefined);
    setReview(null);
    setHealth(null);
    setHealthAsks(0);
    setIsHealthLost(false);
    setHistory(null);
    setTour(null);
    setShown(null);
    setError(undefined);
    setLinked([]);
    setIsFollowing(false);
    setFlashing(new Set());
    known.current = new Map();
    leave();
  }, [repoId, leave]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => {
    if (!repoId) return;
    let isLate = false;
    setIsLoading(true);
    client
      .graphOverview({ repoId, depth: 1, ...others })
      .then(
        (answer) => isLate || setMap({ of: repoId, overview: answer.overview }),
        (cause) => isLate || fail('The parts of the project could not be loaded.', cause),
      )
      .finally(() => isLate || setIsLoading(false));
    // Without the edits the map still shows the project.
    client.changeReview({ repoId, ...others }).then(
      (answer) => isLate || setReview(answer.review),
      () => undefined,
    );
    return () => {
      isLate = true;
    };
  }, [client, repoId, others, edits, fail]);

  // This takes seconds on a large project, so it comes only when somebody asks for it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => {
    if (!repoId || !healthAsks) return;
    let isLate = false;
    setIsHealthLost(false);
    client.diagnostics({ repoId, ...others }).then(
      (answer) => isLate || setHealth(answer.diagnostics),
      (cause) => {
        if (isLate) return;
        setIsHealthLost(true);
        fail('The findings could not be loaded.', cause);
      },
    );
    return () => {
      isLate = true;
    };
  }, [client, repoId, healthAsks, others, edits, fail]);

  /** Which sessions changed what. It is asked once, and again after an edit. */
  const wantsHistory = partId !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: an edit asks again.
  useEffect(() => {
    if (!repoId || !wantsHistory) return;
    let isLate = false;
    client.getDrift({ repoId, limit: 1 }).then(
      (answer) => isLate || setHistory(answer),
      // The part stands there without it.
      () => undefined,
    );
    return () => {
      isLate = true;
    };
  }, [client, repoId, wantsHistory, edits]);

  const parts = overview?.subsystems;
  const partOf = useMemo(() => finderOf(parts ?? []), [parts]);
  const isWholePath = prefs.framing !== 'plain';
  const names = useMemo(() => partNames(parts ?? [], isWholePath), [parts, isWholePath]);
  const part = parts?.find(({ id }) => id === partId);

  const choose = useCallback(
    async (id: string | null) => {
      leave();
      if (!id || !repoId) return;
      setView(null);
      setPartId(id);
      setError(undefined);
      if (prefs.learnMode === 'guided') prefer({ learnMode: 'diagram' });
      try {
        const { expanded } = await client.graphExpand({ repoId, nodeId: id });
        setOpened(expanded);
      } catch (cause) {
        fail('The part could not be opened.', cause);
      }
    },
    [client, repoId, leave, fail, prefer, prefs.learnMode],
  );

  const openView = useCallback(
    (to: ExplorerDrawerTab | null) => {
      leave();
      setShown(null);
      setView(to);
      if (to === 'health') setHealthAsks((n) => n || 1);
    },
    [leave],
  );

  const select = useCallback(
    (id: string) => {
      leave();
      setView(null);
      setRepoId(id);
    },
    [leave],
  );

  /** A file at its changed lines, or around the line in `near`, or from its beginning on. */
  const openFile = useCallback(
    (path: string, { at, near }: { at?: string; near?: number } = {}) => {
      const changed = near ? undefined : review?.changedFiles.find((one) => one.path === path);
      const locs = changed ? placesOf(changed) : placesIn(path, near);
      return openCode({ title: path, locs, at });
    },
    [openCode, review],
  );

  // An address can name a repository, a view of it, and a place in its code.
  useEffect(() => {
    const read = () => {
      const next = readPlace();
      if (!next.isHere) return;
      setPlace(next);
      const wanted = named(repos, next);
      if (wanted || next.repo) select(wanted?.repoId ?? '');
      openView(next.view);
    };
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [repos, select, openView]);
  const repo = repos.find((one) => one.repoId === repoId);
  useEffect(() => {
    if (repo) writePlace(repo);
  }, [repo]);
  useEffect(() => {
    if (view === 'health') setHealthAsks((n) => n || 1);
  }, [view]);
  const gone = useRef<ProjectPlace>(null);
  useEffect(() => {
    if (!parts || !place.path || gone.current === place) return;
    gone.current = place;
    const { path: wanted, line } = place;
    const file =
      parts.flatMap(({ filePaths }) => filePaths).find((one) => one === wanted) ??
      parts.flatMap(({ filePaths }) => filePaths).find((one) => one.endsWith(`/${wanted}`)) ??
      wanted;
    const target = partOf(file);
    if (!target) return;
    void choose(target.id).then(() => {
      if (file !== target.label && openNow.current === repoId)
        void openFile(file, { at: `file ${file}`, ...(line ? { near: line } : {}) });
    });
  }, [parts, place, partOf, choose, openFile, repoId]);

  // A part in which an edit was made is lit for a moment. Whoever follows the edits is led to it.
  useEffect(() => {
    if (!parts || !review) return;
    const now = new Map<string, string>();
    for (const { path, addedLines, removedLines } of review.changedFiles) {
      const id = partOf(path)?.id;
      if (id) now.set(id, `${now.get(id) ?? ''} ${path} ${addedLines} ${removedLines}`);
    }
    const before = known.current;
    const isFirst = before.size === 0 && !before.has('');
    known.current = new Map([...now, ['', '']]);
    const ids = [...new Set([...now.keys(), ...before.keys()])];
    const touched = ids.filter((id) => id && !isSame(before, now, id));
    if (isFirst || touched.length === 0) return;
    setFlashing(new Set(touched));
    if (isFollowing && touched[0]) void choose(touched[0]);
    const timer = setTimeout(() => setFlashing(new Set()), FLASH);
    return () => clearTimeout(timer);
  }, [parts, review, partOf, isFollowing, choose]);

  const isGuided = needsWalkthrough(prefs.learnMode, tour);
  useEffect(() => {
    if (!repoId || !isGuided) return;
    let isLate = false;
    client.buildTour({ repoId, maxSteps: 6 }).then(
      (answer) => {
        if (isLate) return;
        setTour(answer);
        setStep(0);
      },
      (cause) => {
        if (isLate) return;
        prefer({ learnMode: 'diagram' });
        fail('The walkthrough could not be made.', cause);
      },
    );
    return () => {
      isLate = true;
    };
  }, [client, repoId, isGuided, prefer, fail]);

  const traceFrom = useCallback(
    async ({ name, qualified, loc }: GraphDeclDto) => {
      if (!repoId) return;
      setError(undefined);
      try {
        const answer = await client.graphTrace({
          repoId,
          symbol: qualified || name,
          // Two of one name are told apart by where they stand.
          file: loc.path,
          line: loc.startLine,
          maxHops: 5,
          ...others,
        });
        if (openNow.current !== repoId) return;
        leave();
        setView(null);
        if (prefs.learnMode !== 'diagram') prefer({ learnMode: 'diagram' });
        setTrace({ ...answer.trace, of: name, from: partId });
        setSaid(`Traced ${name}`);
      } catch (cause) {
        if (openNow.current === repoId) fail('The way of the calls could not be found.', cause);
      }
    },
    [client, repoId, partId, others, leave, fail, prefer, prefs.learnMode],
  );

  const walk = useMemo(() => {
    if (trace)
      return {
        of: 'trace' as const,
        title: trace.of,
        notes: trace.notes ?? [],
        steps: trace.hops.map(
          (hop): Step => ({ key: `${hop.step}`, name: hop.symbolName || hop.label, loc: hop.loc }),
        ),
      };
    if (prefs.learnMode !== 'guided' || !tour || part) return undefined;
    return {
      of: 'tour' as const,
      title: 'Walkthrough',
      notes: [],
      steps: (tour.view.steps ?? []).map(({ id, loc }): Step => ({ key: id, name: loc.path, loc })),
    };
  }, [trace, tour, prefs.learnMode, part]);
  const endWalk = useCallback(() => {
    if (trace?.from) {
      void choose(trace.from);
      return;
    }
    leave();
    if (prefs.learnMode === 'guided') prefer({ learnMode: 'diagram' });
  }, [trace, choose, leave, prefer, prefs.learnMode]);

  useEffect(() => {
    if (!repoId) return;
    const update = (id: string, patch: Partial<ExplorerRepoSummary>) =>
      setRepos((list) => list.map((one) => (one.repoId === id ? { ...one, ...patch } : one)));
    return client.subscribeEvents(repoId, {
      onConnected: (now) => update(now.repo.repoId, now.repo),
      onWorkingTreeChanged: (now) => {
        update(now.repoId, { dirty: now.dirty, ...(now.commit ? { commit: now.commit } : {}) });
        setEdits((n) => n + 1);
      },
      onPreciseUpgraded: (now) => {
        update(now.repoId, {
          preciseStatus: 'ready',
          compilerBacked: true,
          compilerBuildComplete: now.buildComplete,
          compilerOpenSites: now.openSites,
          checkpointHit: now.checkpointHit,
          preciseNotes: now.notes ?? [],
        });
        setEdits((n) => n + 1);
      },
      onPreciseStatus: (now) =>
        update(now.repoId, {
          preciseStatus: now.preciseStatus,
          preciseNotes: now.notes,
          compilerBacked: false,
          compilerBuildComplete: null,
          compilerOpenSites: null,
        }),
    });
  }, [client, repoId]);

  const makeIndex = async () => {
    if (!repoId) return;
    setIsIndexing(true);
    try {
      const { repo: now } = await client.upgradePrecise({ repoId, wait: true, force: true });
      setRepos((list) => list.map((one) => (one.repoId === now.repoId ? now : one)));
      setEdits((n) => n + 1);
    } catch (cause) {
      fail('The index could not be made.', cause);
    } finally {
      setIsIndexing(false);
    }
  };

  const setRegisterError = useExplorerNavStore((s) => s.setRegisterError);
  const add = useCallback(
    async (input: RegisterRepoInput): Promise<boolean> => {
      const path = input.path.trim();
      if (!path) return false;
      setIsAdding(true);
      const asked = JSON.stringify(input);
      // Closing the form takes the question away, and with it the yes.
      const isConfirmed =
        askedAbout.current === asked && useExplorerNavStore.getState().registerError !== null;
      askedAbout.current = '';
      setError(undefined);
      setRegisterError(null);
      setNote(undefined);
      try {
        const answer = await client.registerRepo({
          path,
          ...(input.label ? { label: input.label } : {}),
          ...(input.trustZone ? { trustZone: input.trustZone } : {}),
          ...(input.client !== undefined ? { client: input.client } : {}),
          ndaLock: input.ndaLock,
          ...(isConfirmed ? { widen: true } : {}),
        });
        setNote(answer.notes?.join(' ') || undefined);
        await load();
        select(answer.repo.repoId);
        return true;
      } catch (cause) {
        let why = cause instanceof Error ? cause.message : 'The project could not be added.';
        if (cause instanceof ExplorerApiError && cause.status === 409) {
          askedAbout.current = asked;
          why += ' If you want that, press the button again.';
        }
        if (cause instanceof ExplorerApiError && cause.code === 'explorer-unavailable')
          setIsUnavailable(true);
        setRegisterError(why);
        return false;
      } finally {
        setIsAdding(false);
      }
    },
    [client, load, select, setRegisterError],
  );

  const syncSnapshot = useExplorerNavStore((s) => s.syncSnapshot);
  const bindHandlers = useExplorerNavStore((s) => s.bindHandlers);
  const unbindHandlers = useExplorerNavStore((s) => s.unbindHandlers);
  useEffect(() => syncSnapshot({ repos, selectedRepoId: repoId }), [syncSnapshot, repos, repoId]);
  useEffect(() => {
    bindHandlers({ onSelectRepo: select, onZoneOf: (path) => client.zoneOf(path) });
    return unbindHandlers;
  }, [bindHandlers, unbindHandlers, select, client]);

  /** Those that may be looked at together with this one: of its own zone, and none that is locked. */
  const siblings = useMemo(
    () =>
      !repo || repo.ndaLock
        ? []
        : repos.filter(
            (one) =>
              one.repoId !== repo.repoId &&
              !one.ndaLock &&
              (one.trustZone === repo.trustZone || one.trustZone === 'oss-reference'),
          ),
    [repos, repo],
  );

  return {
    client,
    prefs,
    prefer,
    repos,
    repo,
    /** The name of a project that was asked for and is not there. */
    /** The project of the address, when it is none of those that are known. */
    missing: isListed && !repo && place.repo ? place : undefined,
    isListed,
    isUnavailable,
    error,
    note,
    said,
    edits,
    linked,
    siblings,
    isIndexing,
    isAdding,
    overview,
    isLoading,
    review,
    health,
    wantsHealth: healthAsks > 0 && !isHealthLost,
    sessions: history?.sessionAttributions,
    flashing,
    isFollowing,
    view,
    part,
    opened: opened?.nodeId === partId ? opened : null,
    names,
    partOf,
    walk,
    isWalkComing: isGuided && !walk,
    step,
    shown,
    code,
    /** Asks for the list again and for all that stands on the page. */
    again: useCallback(() => {
      setEdits((n) => n + 1);
      void load();
    }, [load]),
    select,
    choose,
    openView,
    openFile,
    traceFrom,
    endWalk,
    goToStep: setStep,
    show: useCallback(
      (session: ShownSession | null) => {
        leave();
        setView(null);
        setShown(session);
        // It is seen on the map, and in no list.
        if (session && prefs.learnMode !== 'diagram') prefer({ learnMode: 'diagram' });
      },
      [leave, prefer, prefs.learnMode],
    ),
    follow: setIsFollowing,
    link: setLinked,
    askHealth: useCallback(() => setHealthAsks((n) => n + 1), []),
    makeIndex,
    add,
    fail,
    tell: setSaid,
    closeError: useCallback(() => setError(undefined), []),
    closeNote: useCallback(() => setNote(undefined), []),
  };
}

export type Project = ReturnType<typeof useProject>;
