import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ExplorerSearchHitDto } from '../../api/explorerClient.ts';
import { buildSetupAgentPrompt } from '../../lib/agentPrompts.ts';
import { modalIsOpen, singleKeyMayAct } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { Behind } from '../session/Behind.tsx';
import { NoticeLine } from '../session/NoticeLine.tsx';
import { closeLast, Unseen } from '../session/parts.tsx';
import { AddProject } from './AddProject.tsx';
import { ChangeReviewPanel } from './ChangeReviewPanel.tsx';
import { CodeMap } from './CodeMap.tsx';
import { Compare } from './Compare.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import { History } from './History.tsx';
import { ProjectHead, VIEWS, viewId } from './ProjectHead.tsx';
import { ProjectMenu } from './ProjectMenu.tsx';
import { ProjectRecord } from './ProjectRecord.tsx';
import { Command, Copy, type OpenCode, withRoom } from './parts.tsx';
import { useFolderIds } from './place.ts';
import { Reading } from './Reading.tsx';
import { Search } from './Search.tsx';
import { filesShown, type Project, useProject } from './useProject.ts';

/** As someone who installed it runs it. A checkout has `pnpm salidium` for the same thing. */
const RESTART_COMMAND = 'salidium restart --no-open';

const NO_FILES: ReadonlyMap<string, readonly string[]> = new Map();

/** What stands in the sheet as long as there is no project: the mark, one sentence, one thing to do. */
const Begin = ({ title, text, children }: { title: string; text: string; children: ReactNode }) => (
  <>
    <header className="sp-hero">
      <BrandMark size={34} className="sp-hero-mark" decorative />
      <h1 className="sp-hero-title" id="session">
        {title}
      </h1>
      <p className="ex-begin">{text}</p>
    </header>
    <div className="ex-start">{children}</div>
  </>
);

/** The way to the first project, or to one that a session worked in and that is not known here yet. */
function First({ project }: { project: Project }) {
  const { missing } = project;
  const sessions = useAppStore((s) => s.sessions);
  const folders = useMemo(() => {
    const all = Object.values(sessions).flatMap((one) => [one.repoRoot, one.worktree, one.cwd]);
    return [...new Set(all)].filter((one) => typeof one === 'string');
  }, [sessions]);
  const ids = useFolderIds(folders);
  const folder = folders.find((one) => ids.get(one) === missing?.repoId);
  return (
    <Begin
      title={missing?.repo ?? 'Add A Project'}
      text={
        missing
          ? 'The Explorer does not know this project yet. Add its folder to see its code.'
          : 'Add a local git repository to explore how it works.'
      }
    >
      <AddProject project={project} folder={folder} key={folder} />
    </Begin>
  );
}

/** What stands there before a project can: that it is loading, or what is missing for one. */
function Start({ project }: { project: Project }) {
  const { isUnavailable, isListed, load, error } = project;
  if (isUnavailable)
    return (
      <Begin
        title="Restart Needed"
        text="The running Salidium is older than this page. Restart it, then try again."
      >
        <Command text={RESTART_COMMAND} />
        <div className="ex-acts">
          <button type="button" className="sp-act" onClick={() => void load()}>
            {NAMES.tryAgain}
          </button>
          <Copy
            className="sp-out"
            text={buildSetupAgentPrompt('explorer-restart', { command: RESTART_COMMAND })}
          >
            {NAMES.copyForAgent}
          </Copy>
        </div>
      </Begin>
    );
  if (!isListed)
    return (
      <div className="sp-says" role="status">
        <h1 className="sr-only" id="session">
          Project
        </h1>
        <span className="sp-works" aria-hidden="true" />
        <Unseen>Loading</Unseen>
      </div>
    );
  return error ? null : <First project={project} />;
}

/** The map of the project, or its parts as a list. */
function Parts({ project }: { project: Project }) {
  const { overview, names, partOf, review, shown, walk, step, part, prefs, flashing } = project;
  const { choose, code } = project;
  const stops = walk?.steps;
  const named = useMemo(() => {
    if (!stops && !shown && !review) return NO_FILES;
    // The files that an edit, a session or a way leads through, by the part they are in.
    const files: ReadonlyArray<readonly [path: string, name: string]> = stops
      ? stops.map(({ loc, name }) => [loc.path, name])
      : (shown ? filesShown(shown) : (review?.changedFiles.map(({ path }) => path) ?? [])).map(
          (path) => [path, path],
        );
    const all = new Map<string, string[]>();
    for (const [path, name] of files) {
      const id = partOf(path)?.id;
      const own = all.get(id ?? '') ?? [];
      if (id && !own.includes(name)) all.set(id, [...own, name]);
    }
    return all;
  }, [stops, shown, review, partOf]);
  const way = useMemo(() => new Set(stops ? named.keys() : []), [stops, named]);
  if (!overview) return null;
  if (prefs.learnMode === 'reading' && !walk && !part)
    return (
      <Reading
        project={project}
        overview={overview}
        open={(path) => withRoom(() => void project.openFile(path))}
      />
    );
  const now = stops?.[step];
  return (
    <CodeMap
      overview={overview}
      names={names}
      changed={named}
      touched={shown !== null}
      chosen={part?.id ?? (now && partOf(now.loc.path)?.id)}
      way={way}
      flashing={flashing}
      choose={(id) =>
        withRoom(() => {
          code.close();
          void choose(id === part?.id ? null : id);
        })
      }
    />
  );
}

/** What stands in the sheet: the map, or the view in its place. */
function View({ project, now }: { project: Project; now: number }) {
  const { client, repo, view, code, edits, linked, tell, show } = project;
  const openCode: OpenCode = useCallback((ask) => withRoom(() => void code.open(ask)), [code.open]);
  if (!repo) return null;
  const same = { client, repoId: repo.repoId, edits };
  if (view === 'edits')
    return <ChangeReviewPanel {...same} linked={linked} onOpenPack={openCode} onAnnounce={tell} />;
  if (view === 'health')
    return <DiagnosticsPanel {...same} linked={linked} onOpenPack={openCode} />;
  if (view === 'history') return <History {...same} now={now} show={show} openCode={openCode} />;
  if (view === 'compare')
    return <Compare client={client} repo={repo} openCode={openCode} tell={tell} />;
  return <Parts project={project} />;
}

/**
 * One project: its map on the sheet, and on the glass beside it what is known of what is chosen
 * there. On a narrow window the record is one line over the map.
 */
export function ExplorerPage({
  token,
  now = Date.now(),
  narrow = false,
  back,
  onProject,
}: {
  token: string;
  now?: number;
  narrow?: boolean;
  /** The way back to the list, which stands in the bar of the record on a narrow window. */
  back?: ReactNode;
  /** The list beside it marks the project that is open. */
  onProject?: (repoId: string) => void;
}) {
  const project = useProject(token);
  const { repo, view, openView, code, walk, endWalk, part, choose, shown, show, prefer } = project;
  const { error, note, said, overview, isLoading, isUnavailable } = project;
  const [isSearching, setIsSearching] = useState(false);
  const main = useRef<HTMLElement>(null);
  const repoId = repo?.repoId ?? '';
  useEffect(() => onProject?.(repoId), [onProject, repoId]);
  useEffect(() => main.current?.focus({ preventScroll: true }), []);
  const name = repo?.displayName;
  useEffect(() => {
    if (!name) return;
    document.title = name;
    return () => {
      document.title = 'Salidium';
    };
  }, [name]);

  /** Closes what is open, the nearest first. */
  const closeNearest = () => {
    if (closeLast()) return;
    if (code.asked) withRoom(code.close);
    else if (walk) endWalk();
    else if (part) void choose(null);
    else if (shown) show(null);
    else if (view) openView(null);
  };
  const latest = useRef({ closeNearest, openView, repoId });
  latest.current = { closeNearest, openView, repoId };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { closeNearest, openView, repoId } = latest.current;
      if (event.key === 'Escape') {
        if (event.defaultPrevented || modalIsOpen() || document.querySelector('.sp-panel')) return;
        closeNearest();
        return;
      }
      if (!repoId || event.repeat) return;
      const isOther = event.altKey || event.shiftKey || useAppStore.getState().settingsOpen;
      if ((event.metaKey || event.ctrlKey) && !isOther && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setIsSearching((was) => !was);
        return;
      }
      if (!singleKeyMayAct(event)) return;
      const to = VIEWS[Number(event.key) - 1];
      if (!to && event.key !== '/') return;
      event.preventDefault();
      if (to) openView(to[0]);
      else setIsSearching(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const take = (hit: ExplorerSearchHitDto) => {
    if (hit.kind === 'subsystem' && hit.nodeId) {
      if (project.prefs.learnMode === 'reading') prefer({ learnMode: 'diagram' });
      void choose(hit.nodeId);
      return;
    }
    if (hit.kind === 'diagnostic') openView('health');
    if (hit.loc) withRoom(() => void code.open({ title: hit.label, locs: hit.loc && [hit.loc] }));
  };

  const record = repo ? (
    <ProjectRecord key="record" project={project} now={now} narrow={narrow} back={back}>
      <button
        type="button"
        className="sp-icon"
        aria-label={NAMES.search}
        title={NAMES.search}
        data-testid="explorer-jump-btn"
        onClick={() => setIsSearching(true)}
      >
        <Icon name="search" />
      </button>
      <ProjectMenu project={project} />
    </ProjectRecord>
  ) : (
    <div className="sp-top sp-bar sp-alone" key="record">
      {narrow && back}
    </div>
  );
  const sheet = (
    <div className="sp-pane" key="sheet">
      <Behind />
      <NoticeLine />
      <main
        className="sp-main sp-session ex-main"
        tabIndex={-1}
        ref={main}
        aria-labelledby="session"
        data-testid="explorer-page"
      >
        <div className={`sp-read ${repo && !view ? 'ex-wide' : ''}`.trim()}>
          {repo && <ProjectHead project={project} name={repo.displayName} />}
          {error && !isUnavailable && (
            <div className="ex-bad" role="alert">
              <p>{error}</p>
              <button type="button" className="sp-press" onClick={() => void project.load()}>
                {NAMES.tryAgain}
              </button>
              <button type="button" className="sp-press" onClick={project.closeError}>
                {NAMES.close}
              </button>
            </div>
          )}
          {note && (
            <div className="ex-note" role="status">
              <p>{note}</p>
              <button type="button" className="sp-press" onClick={project.closeNote}>
                {NAMES.close}
              </button>
            </div>
          )}
          {repo ? (
            <div
              className="ex-view"
              id="view"
              role="tabpanel"
              aria-labelledby={viewId(view)}
              data-testid="explorer-understand-panel"
              key={`${repoId} ${view ?? 'map'}`}
            >
              {!view && !overview && isLoading ? (
                <p className="sp-says" role="status">
                  <span className="sp-works" aria-hidden="true" />
                  <Unseen>Loading</Unseen>
                </p>
              ) : (
                <View project={project} now={now} />
              )}
            </div>
          ) : (
            <Start project={project} />
          )}
        </div>
      </main>
    </div>
  );
  return (
    <>
      <p className="sr-only" role="status">
        {said}
      </p>
      {narrow ? [record, sheet] : [sheet, record]}
      {isSearching && repo && (
        <Search
          client={project.client}
          repoId={repoId}
          close={() => setIsSearching(false)}
          choose={take}
        />
      )}
    </>
  );
}
