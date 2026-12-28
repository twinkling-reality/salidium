import {
  blocks,
  copiedCommands,
  inOneLine,
  LABELS,
  type NotDone,
  near,
} from '@salidium/core/facts';
import type { SessionPage as Page, PageTurn, SessionSummary } from '@salidium/protocol';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import '../../styles/page.css';
import '../../styles/below.css';
import '../../styles/narrative.css';
import { programName } from '@salidium/core/facts';
import { usePageMemory } from '../../lib/pageMemory.ts';
import { keyboardIsIn } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { DeleteQuestion } from '../DeleteQuestion.tsx';
import { FileLangMark } from '../FileLangMark.tsx';
import { Icon } from '../Icon.tsx';
import { Loading } from '../Loading.tsx';
import { SessionError } from '../SessionError.tsx';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';
import { WhereItSitsPanel } from '../WhereItSitsPanel.tsx';
import { Aloud } from './Aloud.tsx';
import { Parts, type Read, read, Titles, Told } from './Answer.tsx';
import { Ask } from './Ask.tsx';
import { Bar } from './Bar.tsx';
import { ChangedFiles } from './ChangedFiles.tsx';
import { Earlier, useRequests } from './Earlier.tsx';
import { ExplainedWords } from './ExplainedWords.tsx';
import { Facts } from './Facts.tsx';
import { More } from './More.tsx';
import { NoticeLine } from './NoticeLine.tsx';
import { useAsOpenPage } from './openPage.ts';
import {
  Absent,
  CopyPress,
  Ending,
  goTo,
  keyed,
  Left,
  Marks,
  notDone,
  OfSession,
  Printed,
  placeOf,
  Recorded,
  say,
  useAround,
  useSought,
  Who,
} from './parts.tsx';
import { namesOne, Quoted, Quoting, quotesOf, written } from './Quoted.tsx';
import { Request } from './Request.tsx';
import { useKeyboardStays } from './useKeyboardStays.ts';
import { useNeighbours } from './useNeighbours.ts';
import { useOpenAll } from './useOpenAll.ts';
import { KEYS, usePageKeys } from './usePageKeys.ts';
import { useSessionPage } from './useSessionPage.ts';
import { useWanted, Way } from './Way.tsx';
import { NoneWritten, Written } from './Written.tsx';

type Tab = 'overview' | 'files' | 'checks' | 'activity' | 'turns';

const hasRoom = () => window.matchMedia('(min-width: 1100px)').matches;

const folderName = ({ repoRoot, cwd }: SessionSummary) =>
  (repoRoot ?? cwd).split('/').filter(Boolean).at(-1) ?? cwd;

const fileBase = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const fileDir = (path: string) => {
  const cut = path.lastIndexOf('/');
  return cut > 0 ? path.slice(0, cut) : '';
};

function headOf(page: Page | undefined, summary: SessionSummary | undefined) {
  if (page) {
    const name = page.name ?? page.first;
    return { project: page.project, name: name ? near(name, page) : say.noRequest(undefined) };
  }
  const name = summary?.row?.name ?? summary?.row?.first ?? summary?.title;
  return summary && name ? { project: folderName(summary), name: inOneLine(name) } : undefined;
}

/** Single crisp centered Verdict Bar matching v1's signature visual anchor. */
function VerdictBar({
  page,
  turn,
  openTab,
}: {
  page: Page;
  turn: PageTurn;
  openTab(tab: Tab): void;
}) {
  const { facts, files, waits } = page;
  const topRun = facts.runs[0];
  const after = topRun ? facts.after[topRun.after] : undefined;
  const staleCount = (after?.changed.filter((one) => !one.gone).length ?? 0) + (after?.more ?? 0);
  const repeat = copiedCommands(say, facts);
  const isFailed =
    !topRun?.among && (topRun?.end === 'failed' || (topRun?.counts?.failed ?? 0) > 0);
  const hasLost = (facts.lostTests?.length ?? 0) > 0;
  const isPassed = !topRun?.among && topRun?.end === 'passed' && !isFailed && !hasLost;

  if (waits) {
    return (
      <div className="sp-verdict is-warn">
        <span className="sp-verdict-lead">{say.waits(page)}</span>
        {waits.words && (
          <span className="sp-verdict-detail" {...written(waits.words)}>
            <Quoted text={waits.words} />
          </span>
        )}
      </div>
    );
  }

  if (turn.end && !page.waits) {
    const silent = say.silent(turn);
    return (
      <div className="sp-verdict is-warn">
        <span className="sp-verdict-lead">{silent ?? say.ended(page, turn)}</span>
        {turn.end.error && (
          <span className="sp-verdict-detail mono">{near(turn.end.error, page)}</span>
        )}
      </div>
    );
  }

  if (isFailed || hasLost) {
    const failCount = topRun?.counts?.failed;
    const lead = isFailed
      ? failCount
        ? `${failCount} failed`
        : 'Check failed'
      : 'Tests removed or skipped';
    return (
      <div className="sp-verdict is-danger">
        <span className="sp-verdict-lead">{lead}</span>
        {topRun && (
          <span className="sp-verdict-detail">
            <Marks list={say.results(topRun)} /> ({topRun.check})
          </span>
        )}
        <button type="button" className="sp-verdict-act" onClick={() => openTab('checks')}>
          Checks
        </button>
      </div>
    );
  }

  if (staleCount > 0 && topRun) {
    const fileLabel = files.sum.files === 1 ? '1 file changed' : `${files.sum.files} files changed`;
    return (
      <div className="sp-verdict is-warn">
        <span className="sp-verdict-lead">{fileLabel}, unverified</span>
        <span className="sp-verdict-detail">
          {staleCount} changed after last {topRun.check}
          {topRun.counts ? (
            <>
              {' '}
              (<Marks list={say.results(topRun)} />)
            </>
          ) : null}
        </span>
        {repeat && (
          <CopyPress className="sp-verdict-act" text={repeat.text}>
            {repeat.label}
          </CopyPress>
        )}
      </div>
    );
  }

  if (isPassed && topRun) {
    return (
      <div className="sp-verdict is-ok">
        <span className="sp-verdict-lead">Verified</span>
        <span className="sp-verdict-detail">
          <Marks list={say.results(topRun)} /> ({topRun.check})
          {files.sum.files > 0 && ` · ${files.sum.files} files`}
        </span>
      </div>
    );
  }

  if (files.sum.files > 0) {
    return (
      <div className="sp-verdict is-muted">
        <span className="sp-verdict-lead">
          {files.sum.files === 1 ? '1 file changed' : `${files.sum.files} files changed`}
        </span>
        <span className="sp-verdict-detail">{say.none(facts) ?? 'No checks recorded'}</span>
      </div>
    );
  }

  return null;
}

/** v1-style compact changed-files summary strip with proportional churn bars. */
function FileChurnSummary({
  page,
  openFile,
  openAll,
}: {
  page: Page;
  openFile(path: string): void;
  openAll(): void;
}) {
  const { list, sum } = page.files;
  if (!list.length) return null;
  const ranked = [...list].sort((a, b) => b.added + b.removed - (a.added + a.removed)).slice(0, 8);
  const peak = Math.max(1, ...ranked.map((f) => f.added + f.removed));
  return (
    <section className="sp-churn-section" aria-label="Changed files">
      <div className="sp-churn-head">
        <h2>
          Changed <span className="sp-tab-count">{sum.files}</span>
        </h2>
        <span className="sp-churn-totals mono">
          <span className="sp-diff-add">+{sum.added}</span>{' '}
          <span className="sp-diff-del">&minus;{sum.removed}</span>
        </span>
      </div>
      <ul className="sp-churn">
        {ranked.map((f) => (
          <li key={f.path}>
            <button type="button" className="sp-churn-row" onClick={() => openFile(f.path)}>
              <FileLangMark path={f.path} />
              <span className="sp-churn-name mono">
                {fileBase(f.path)}
                {fileDir(f.path) && <span className="sp-churn-dir"> {fileDir(f.path)}</span>}
              </span>
              <span className="sp-churn-stale-slot">
                {f.late && <span className="sp-churn-stale">stale</span>}
              </span>
              <span className="sp-churn-bar" aria-hidden="true">
                <span className="is-add" style={{ width: `${(f.added / peak) * 100}%` }} />
                <span className="is-del" style={{ width: `${(f.removed / peak) * 100}%` }} />
              </span>
              <span className="sp-churn-num mono">
                <span className="sp-diff-add">+{f.added}</span>
                <span className="sp-diff-del">&minus;{f.removed}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {sum.files > ranked.length && (
        <button type="button" className="sp-press" style={{ marginTop: 8 }} onClick={openAll}>
          View all {sum.files} files
        </button>
      )}
    </section>
  );
}

function Status({ page }: { page: Page }) {
  const works = say.paused(page, say.shown(page)) ?? say.works(page);
  if (!works) return null;
  return (
    <p className="sp-note" style={{ marginBottom: 12 }}>
      <span className="sp-status-dot is-working" aria-hidden="true" style={{ marginRight: 6 }} />
      {works}
    </p>
  );
}

function Help({ names }: { names: boolean }) {
  const { helpClosed, closeHelp } = usePageMemory();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  if (helpClosed) return null;
  return (
    <p className="sp-help">
      {say.help(names, !paired).join(' ')}{' '}
      <button type="button" className="sp-press" onClick={closeHelp} data-once>
        {LABELS.close}
        <Ending>{LABELS.ofHelp}</Ending>
      </button>
    </p>
  );
}

function useLastTurn(page: Page): [turn: PageTurn | undefined, load: () => void] {
  const { client, tell } = useAround();
  const [wanted, setWanted] = useState(false);
  const [whole, setWhole] = useState<PageTurn>();
  const last = page.turns.at(-1);
  const { id, version } = page;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch on page version change.
  useEffect(() => {
    if (!wanted || !last) return;
    let late = false;
    client.turn(id, last.id).then(
      (turn) => {
        if (!late) setWhole(turn);
      },
      (error) => {
        if (late) return;
        tell({ text: notDone('part', error) });
        setWhole(undefined);
        setWanted(false);
      },
    );
    return () => {
      late = true;
    };
  }, [client, tell, wanted, id, last?.id, version]);
  const turn = whole && whole.id === last?.id ? { ...whole, end: last.end } : last;
  return [turn, useCallback(() => setWanted(true), [])];
}

function AnswerBody({
  page,
  turn,
  answer,
  load,
}: {
  page: Page;
  turn: PageTurn;
  answer?: Read;
  load: () => void;
}) {
  const left = [turn.answer, ...turn.later, turn.spoke].find((one) => one?.left);
  const less = turn.less?.later;
  const spoke = turn.answer && turn.spoke;
  const primaryWords = turn.answer ?? turn.spoke;
  return (
    <div className="sp-review-answer" lang={primaryWords && written(primaryWords.text).lang}>
      <Status page={page} />
      {turn.answer && answer && (
        <>
          <Who title>{say.answered(turn)}</Who>
          <Titles of={answer} text={turn.answer.text} key={turn.id} />
          <Parts of={answer} named />
        </>
      )}
      {!turn.answer && turn.spoke && (
        <>
          <Who title>{say.spoke(turn)}</Who>
          <Told words={turn.spoke} page={page} />
        </>
      )}
      {keyed(turn.later, (one) => one.at).map(([key, one]) => (
        <div className="sp-added" key={key}>
          <Who>{say.addedLater(turn, one)}</Who>
          <Told words={one} page={page} />
        </div>
      ))}
      <Absent n={less} what="message" />
      {spoke && (
        <div className="sp-added">
          <Who>{say.spoke(turn)}</Who>
          <Told words={spoke} page={page} />
        </div>
      )}
      <Left words={left} load={load} />
    </div>
  );
}

function SessionWorkspace({
  page,
  title,
  again,
  paired,
}: {
  page: Page;
  title: string;
  again: () => void;
  paired: boolean;
}) {
  const [tab, setTab] = useState<Tab>('overview');
  const [turn, load] = useLastTurn(page);
  const requests = useRequests(page);
  const answer = useMemo(() => turn?.answer && read(turn.answer, page), [turn, page]);
  const quotes = useMemo(() => quotesOf(page), [page]);
  const names = useMemo(
    () =>
      page.turns.some((one) =>
        [one.asked, ...one.added, one.answer, ...one.later, one.spoke].some(
          (words) => words && blocks(words).some((b) => 'text' in b && namesOne(quotes, b.text)),
        ),
      ),
    [page, quotes],
  );

  const openFile = useCallback((path: string) => {
    flushSync(() => setTab('files'));
    const place = placeOf.file(path);
    if (!goTo(place)) useSought.setState({ place });
  }, []);

  const soughtFile = useSought((s) => s.place);
  const wantedStep = useWanted((s) => s.step);
  useEffect(() => {
    if (!soughtFile) return;
    if (tab !== 'files') setTab('files');
    else if (!goTo(soughtFile)) goTo(placeOf.changed);
  }, [soughtFile, tab]);
  useEffect(() => {
    if (wantedStep && tab !== 'activity') setTab('activity');
  }, [wantedStep, tab]);

  const topRun = page.facts.runs[0];
  const after = topRun ? page.facts.after[topRun.after] : undefined;
  const hasFailed =
    !topRun?.among && (topRun?.end === 'failed' || (topRun?.counts?.failed ?? 0) > 0);
  const hasStale = after?.changed.some((one) => !one.gone) ?? false;
  const hasAskActive = Boolean(
    turn?.heard || page.ask.state === 'looking' || say.stillLooking(page),
  );
  const hasExplanation =
    page.written.state === 'ready' &&
    Boolean(page.written.what || page.written.why || page.written.how);
  const shown = say.shown(page);
  const timeRange =
    page.from && page.to
      ? `${say.moment(page.from, shown)} to ${say.moment(page.to, shown)}`
      : page.last
        ? say.moment(page.last, shown)
        : undefined;
  const commit = page.facts.git.last?.sha?.slice(0, 7);

  const tabs: Array<{ id: Tab; label: string; count?: number; dot?: 'danger' | 'warn' }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'files', label: 'Files', count: page.files.sum.files },
    {
      id: 'checks',
      label: 'Checks',
      count: page.facts.runs.length + page.facts.more,
      dot: hasFailed ? 'danger' : hasStale ? 'warn' : undefined,
    },
    { id: 'activity', label: 'Activity', count: page.way.steps },
    ...(page.requests > 1 ? [{ id: 'turns' as const, label: 'Turns', count: page.requests }] : []),
  ];

  if (!turn) return null;
  return (
    <Quoting value={quotes}>
      <div className="sp-sheet-wrap">
        <header className="sp-hero">
          <BrandMark size={26} className="sp-hero-mark" decorative />
          <h1 className="sp-hero-title" id={placeOf.session}>
            {title}
          </h1>
          <div className="sp-hero-chips">
            {timeRange && (
              <span className="sp-chip">
                <span
                  className={`sp-status-dot ${page.state === 'works' ? 'is-working' : 'is-idle'}`}
                  aria-hidden="true"
                />
                {timeRange}
              </span>
            )}
            <span className="sp-chip mono" title={page.cwd}>
              {page.project}
              {page.branch ? ` / ${page.branch}` : ''}
              {commit ? ` · ${commit}` : ''}
            </span>
            <span className="sp-chip is-provider" data-provider={page.program}>
              <span className="sp-chip-key">Agent</span>
              <span className="sp-chip-val">{programName(page.program)}</span>
            </span>
            {page.model && (
              <span className="sp-chip">
                <span className="sp-chip-key">Model</span>
                <span className="mono">{page.model}</span>
              </span>
            )}
          </div>
          <VerdictBar page={page} turn={turn} openTab={setTab} />
        </header>

        <div className="sp-tabs-wrap">
          <div className="sp-tabs" role="tablist" aria-label="Session views">
            {tabs.map((one) => (
              <button
                key={one.id}
                type="button"
                role="tab"
                data-tab={one.id}
                className="sp-tab"
                aria-selected={tab === one.id}
                onClick={() => setTab(one.id)}
              >
                {one.dot && <span className={`sp-status-dot is-${one.dot}`} aria-hidden="true" />}
                <span>{one.label}</span>
                {one.count !== undefined && one.count > 0 && (
                  <span className="sp-tab-count">{one.count}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="sp-canvas">
          {tab === 'overview' && (
            <>
              {(page.waits || turn.end) && (
                <div className="sp-ask-active">
                  {page.waits && (
                    <>
                      <p className="sp-note">{say.waits(page)}</p>
                      {page.waits.command && (
                        <Recorded className="sp-piece" of={LABELS.command}>
                          <Printed text={near(page.waits.command, page)} name={LABELS.command} />
                        </Recorded>
                      )}
                      {page.waits.left !== undefined && (
                        <p className="sp-note">{say.notAll(page.waits)}</p>
                      )}
                      {page.waits.more !== undefined && (
                        <p className="sp-note">{say.andMore(page.waits.more, 'question')}</p>
                      )}
                      {say.there(page) && <p className="sp-note">{say.there(page)}</p>}
                    </>
                  )}
                  {turn.end && (
                    <>
                      {!page.waits && say.silent(turn) && (
                        <p className="sp-note">{say.silent(turn)}</p>
                      )}
                      {(!page.waits || turn.end.how !== 'silent') && (
                        <p className="sp-note">{say.ended(page, turn)}</p>
                      )}
                      {turn.end.error && (
                        <Recorded className="sp-piece">
                          <Printed text={near(turn.end.error, page)} />
                        </Recorded>
                      )}
                    </>
                  )}
                </div>
              )}
              {hasAskActive && <Ask page={page} again={again} mode="inline" />}
              {hasExplanation && <Written page={page} />}
              <div className="sp-qa">
                <div className="sp-review-request">
                  <Request page={page} turn={turn} load={load} key={turn.id} />
                </div>
                <AnswerBody page={page} turn={turn} answer={answer} load={load} />
                {!hasAskActive && (
                  <div className="sp-ask-footer">
                    <Ask page={page} again={again} mode="compact" />
                  </div>
                )}
              </div>
              <FileChurnSummary page={page} openFile={openFile} openAll={() => setTab('files')} />
              <div className="sp-below">
                <ExplainedWords page={page} />
                {!hasExplanation && <NoneWritten page={page} />}
              </div>
              <Help names={names} />
            </>
          )}

          {tab === 'files' && (
            <div className="sp-below">
              <ChangedFiles page={page} />
              {page.files.sum.files === 0 && (
                <p className="sp-note">No file changes recorded in this session.</p>
              )}
            </div>
          )}

          {tab === 'checks' && (
            <div className="sp-below">
              <Facts page={page} />
            </div>
          )}

          {tab === 'activity' && (
            <div className="sp-below">
              <Way page={page} requests={requests} autoOpen />
            </div>
          )}

          {tab === 'turns' && (
            <div className="sp-below">
              <Earlier page={page} requests={requests} />
            </div>
          )}
          <Keys paired={paired} />
        </div>
      </div>
    </Quoting>
  );
}

function Keys({ paired }: { paired: boolean }) {
  const on = useAppStore((s) => s.singleKeyShortcuts);
  if (!on) return null;
  return (
    <p className="sp-keys">
      {KEYS.filter(([, what]) => !paired || what !== LABELS.keyAway).map(
        ([keys, what]): ReactNode => (
          <span key={keys}>
            {keys.split(' ').map((key) => (
              <kbd key={key}>{key}</kbd>
            ))}{' '}
            {what}
          </span>
        ),
      )}
    </p>
  );
}

/**
 * Full-height 2-pane Salidium v1 shell: left sidebar runs y=0 to bottom with BrandMark + 3-group
 * list; main content pane owns its own right-aligned utility bar, centered editorial hero,
 * verdict bar, tabs, architectural diagrams, and diffs.
 */
export function SessionPage({ id, now }: { id: string; now: number }) {
  const { client, to, at, tell } = useAround();
  const main = useRef<HTMLElement>(null);
  const { page, fresh, error, show, again } = useSessionPage(id, main, now);
  const [asked, setAsked] = useState<string>();
  useLayoutEffect(() => () => setAsked(undefined), []);
  const summary = useAppStore((s) => s.sessions[id]);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const toggleList = useAppStore((s) => s.toggleSidebar);
  const openPanel = useAppStore((s) => s.openPanel);
  const mapOpen = useAppStore((s) => s.panel === 'where');
  const closePanel = useAppStore((s) => s.closePanel);
  const neighboursOf = useNeighbours(id);
  const { next } = neighboursOf(id);
  const head = headOf(page, summary);
  const title = head?.name ?? 'Session';
  const away = summary?.away ?? page?.away;
  const isGone = error?.kind === 'not-found' || error?.kind === 'deleted';
  const canPutAway = !paired && !isGone;
  const hasChangedFiles = page !== undefined && page.files.sum.files > 0;

  useEffect(() => {
    if (page && !hasChangedFiles && mapOpen) closePanel();
  }, [page, hasChangedFiles, mapOpen, closePanel]);

  useAsOpenPage(page);
  useKeyboardStays(main);
  useEffect(() => {
    if (!keyboardIsIn('.sp-bar')) main.current?.focus({ preventScroll: true });
  }, []);
  const tabTitle = head && `${head.name} · ${head.project}`;
  useEffect(() => {
    if (!tabTitle) return;
    document.title = tabTitle;
    return () => {
      document.title = 'Salidium';
    };
  }, [tabTitle]);

  const goToSession = (one: SessionSummary | undefined) => {
    window.location.hash = to(one?.id);
  };
  const failed = (what: NotDone) => (err: unknown) => tell({ text: notDone(what, err) });
  const putAway = async () => {
    if (!canPutAway) return;
    await client.putAway(id, !away);
    if (away) return;
    if (next && at() === id) goToSession(next);
    tell({
      text: say.putAway((head?.name ?? '').replace(/\.$/, '')),
      act: {
        label: LABELS.takeBack,
        run: () => void client.putAway(id, false).catch(failed('restore')),
      },
    });
  };
  const press = () => void putAway().catch(failed(away ? 'restore' : 'archive'));
  const openAll = useOpenAll(main, page?.turns.at(-1)?.id);
  usePageKeys({
    openAll,
    step: (by) => {
      const around = neighboursOf(at() ?? id);
      const one = by === 1 ? around.next : around.previous;
      if (one) goToSession(one);
    },
    list: () => (hasRoom() ? toggleList() : goToSession(undefined)),
    putAway: () => {
      if (at() === id) press();
    },
    find: () => {
      flushSync(() => {
        if (hasRoom()) {
          if (!useAppStore.getState().sidebarOpen) toggleList();
          return;
        }
        goToSession(undefined);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      const field = document.querySelector<HTMLInputElement>('.sp-find input');
      field?.focus();
      field?.select();
    },
  });

  return (
    <OfSession value={id}>
      <div className="sp sp-shell">
        <button
          type="button"
          className="sp-skip"
          onClick={() => main.current?.focus({ preventScroll: true })}
        >
          {LABELS.skip}
        </button>
        <SessionsBeside current={id} now={now} />
        <div className="sp-pane">
          <Bar
            folder={summary?.repoRoot ?? page?.cwd ?? summary?.cwd}
            failed={page || error?.kind === 'format' ? error?.kind : undefined}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={toggleList}
          >
            {page && hasChangedFiles && (
              <button type="button" className="sp-top-btn" onClick={() => openPanel('where')}>
                <Icon name="flow" />
                <span>Map</span>
              </button>
            )}
            {canPutAway && (
              <button type="button" className="sp-top-btn" onClick={press}>
                <Icon name="save" />
                <span>{away ? LABELS.takeBack : LABELS.putAway}</span>
              </button>
            )}
            <More id={id} page={page} title={head?.name} remove={() => setAsked(id)} />
          </Bar>
          <NoticeLine />
          <main
            className="sp-main sp-session session-content"
            tabIndex={-1}
            ref={main}
            aria-labelledby={placeOf.session}
          >
            {fresh && (
              <button type="button" className="sp-btn sp-fresh" onClick={show}>
                {say.asksNow(fresh.turns.at(-1)?.at ?? fresh.last ?? '')}
              </button>
            )}
            {page ? (
              <SessionWorkspace page={page} title={title} again={again} paired={paired} />
            ) : error?.kind === 'deleted' ? (
              <div className="sp-canvas">
                <p className="sp-request">{say.deleted()}</p>
                <button
                  type="button"
                  className="sp-btn"
                  style={{ marginTop: 12 }}
                  onClick={() => goToSession(undefined)}
                >
                  {LABELS.sessions}
                </button>
              </div>
            ) : error && error.kind !== 'format' ? (
              <div className="sp-canvas">
                <SessionError
                  error={{ message: error.message, kind: error.kind }}
                  onRetry={again}
                  onBack={() => goToSession(undefined)}
                />
              </div>
            ) : (
              <div className="sp-canvas">
                {head && <p className="sp-request">{head.name}</p>}
                {!error && <Loading label={LABELS.loading} />}
              </div>
            )}
          </main>
        </div>
        <Aloud page={fresh ?? page} deleted={error?.kind === 'deleted'} />
        {page && hasChangedFiles && (
          <WhereItSitsPanel
            sessionId={id}
            changedKey={`${page.files.sum.files} ${page.files.sum.added} ${page.files.sum.removed}`}
          />
        )}
        <DeleteQuestion
          open={asked === id && !isGone}
          sessionId={id}
          title={head?.name}
          onClose={() => setAsked(undefined)}
          onDeleted={() => {
            setAsked(undefined);
            goToSession(next);
          }}
        />
      </div>
    </OfSession>
  );
}
