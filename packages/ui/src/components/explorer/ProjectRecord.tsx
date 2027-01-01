import { inOneLine, type RowGroup } from '@salidium/core/facts';
import type { SessionSummary } from '@salidium/protocol';
import { type ReactNode, useEffect, useMemo } from 'react';
import type { GraphDeclDto } from '../../api/explorerClient.ts';
import { ageOf } from '../../lib/age.ts';
import { many } from '../../lib/checkKind.ts';
import { fileNames } from '../../lib/fileNames.ts';
import { useAppStore } from '../../store/appStore.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { noteOpened, useRecordFold, useRecordWanted } from '../session/moves.ts';
import { addressOf, Unseen } from '../session/parts.tsx';
import { needsNow } from '../sessions/sections.ts';
import { lastOf, useGroups } from '../sessions/useSessions.ts';
import { CodeBox, CodeLine, Few, FileLine, Group, Row, Size, withRoom } from './parts.tsx';
import { useFolderIds } from './place.ts';
import { filesShown, type Project, type Step } from './useProject.ts';

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

const titleOf = ({ row, title }: SessionSummary) =>
  inOneLine(row?.name ?? row?.first ?? title ?? 'Session');

/** The sessions in the folder of this project, by their ids. */
function useSessionsHere(repoId: string | undefined): SessionSummary[] {
  const sessions = useAppStore((s) => s.sessions);
  const order = useAppStore((s) => s.sessionOrder);
  const all = order.flatMap((id) => sessions[id] ?? []);
  const rootsOf = ({ worktree, repoRoot, cwd }: SessionSummary) =>
    [repoRoot, worktree, cwd].filter((one) => typeof one === 'string');
  const ids = useFolderIds([...new Set(all.flatMap(rootsOf))]);
  return all.filter((one) => rootsOf(one).some((root) => ids.get(root) === repoId));
}

/** In which group of the list each session stands, so that both say the same of it. */
function useStands(now: number): (id: string) => RowGroup | 'away' | undefined {
  const groups = useGroups(now);
  return useMemo(() => {
    const all = new Map(
      groups.flatMap(({ name, list }) => list.map(({ session }) => [session.id, name] as const)),
    );
    return (id) => all.get(id);
  }, [groups]);
}

/** A session in a line, with how long ago it was. */
function SessionLine({
  of,
  now,
  stands = 'day',
}: {
  of: SessionSummary;
  now: number;
  stands?: RowGroup | 'away';
}) {
  const time = lastOf(of);
  return (
    <Row
      name={titleOf(of)}
      href={addressOf(of.id)}
      end={
        stands === 'atWork' ? (
          <span className="sp-works" role="img" aria-label={NAMES.working} />
        ) : needsNow(stands, time, now) ? (
          NAMES.needsYou
        ) : (
          time && ageOf(time, now)
        )
      }
    />
  );
}

/** What is not committed yet, in one sentence. */
function stateOf({ review }: Project): string | undefined {
  // Before it was read, nobody knows. The list of projects has no edits of one that was never opened.
  if (!review) return undefined;
  const n = review.summary.changedFiles;
  if (n > 0) return `${many(n, 'file')} not committed`;
  return review.dirty ? 'The edits could not be read' : 'All committed';
}

function titleOver(project: Project): string | undefined {
  const { code, walk, isWalkComing, shown, part, names } = project;
  const { asked } = code;
  // The path stands over the code, so the name of the file is enough here.
  if (asked && !asked.at)
    return asked.locs?.[0]?.path === asked.title ? baseOf(asked.title) : asked.title;
  if (walk) return walk.title;
  if (isWalkComing) return 'Walkthrough';
  if (part) return names.get(part.id);
  if (shown) return shown.title;
  return stateOf(project);
}

/** The call in a file of the opened part that can be followed: the longest, which does the most. */
function mainOf({ opened }: Project, path: string) {
  const file = opened?.childFiles?.find((one) => one.path === path);
  const calls = file?.declarations.filter(({ kind }) => kind === 'function' || kind === 'method');
  const lines = ({ loc }: GraphDeclDto) => loc.endLine - loc.startLine;
  return calls?.sort((a, b) => lines(b) - lines(a))[0];
}

/** Changed files, each with its code behind it. */
function Changed({ project, only }: { project: Project; only?: string }) {
  const { review, partOf } = project;
  const files = (review?.changedFiles ?? []).filter(
    ({ path }) => !only || partOf(path)?.id === only,
  );
  if (files.length === 0) return null;
  const nameOf = fileNames(files.map(({ path }) => path));
  return (
    <Group title="Changed Files">
      <Few list={files}>
        {({ path, status, addedLines, removedLines }) => (
          <FileLine
            key={path}
            project={project}
            path={path}
            name={nameOf(path)}
            main={mainOf(project, path)}
            end={
              status === 'deleted' ? (
                'deleted'
              ) : (
                <>
                  {status === 'added' && 'new '}
                  <Size added={addedLines} removed={removedLines} />
                </>
              )
            }
          />
        )}
      </Few>
    </Group>
  );
}

function OfProject({ project, now }: { project: Project; now: number }) {
  const { repo, review, prefer, openView, isFollowing, follow, view } = project;
  const standsOf = useStands(now);
  const here = useSessionsHere(repo?.repoId).map((one) => ({ one, stands: standsOf(one.id) }));
  // In the order of the list: first what needs the person, then what is at work.
  const atWork = [
    ...here.filter(({ one, stands }) => stands && needsNow(stands, lastOf(one), now)),
    ...here.filter(({ stands }) => stands === 'atWork'),
  ];
  const broken = review?.invariantReport?.violations ?? [];
  const notRead = review?.notRead ?? [];
  if (!repo) return null;
  return (
    <>
      {atWork.length > 0 && (
        <Group title={NAMES.now}>
          <Few list={atWork} most={5}>
            {({ one, stands }) => <SessionLine key={one.id} of={one} now={now} stands={stands} />}
          </Few>
        </Group>
      )}
      {broken.length > 0 && view !== 'edits' && (
        <Group title="Broken Rules">
          <Few list={broken} most={3}>
            {({ ruleId, message, evidence }) => (
              <Row
                key={`${ruleId} ${message} ${evidence[0]?.path}`}
                className="is-bad"
                name={message}
                act={() => openView('edits')}
              />
            )}
          </Few>
        </Group>
      )}
      {view !== 'edits' && <Changed project={project} />}
      {notRead.length > 0 && view !== 'edits' && (
        <Group title="Not Fully Read" testId="explorer-not-read">
          <Few list={notRead}>
            {({ path, reason }) => (
              <Row
                key={`${path} ${reason}`}
                name={path ? baseOf(path) : 'The folder'}
                title={path ?? undefined}
                note={reason}
              />
            )}
          </Few>
        </Group>
      )}
      {view === null && (
        <div className="ex-acts">
          <button
            type="button"
            className="sp-press"
            onClick={() => prefer({ learnMode: 'guided' })}
          >
            Walkthrough
          </button>
          <button
            type="button"
            className="sp-press"
            aria-pressed={isFollowing}
            title="Opens each part in which something is edited"
            onClick={() => follow(!isFollowing)}
          >
            Follow Edits
          </button>
        </div>
      )}
    </>
  );
}

/** The sessions that changed this part, the newest first. */
function ChangedBy({ project, now }: { project: Project; now: number }) {
  const { sessions = [], part, partOf } = project;
  const known = useAppStore((s) => s.sessions);
  const standsOf = useStands(now);
  const own = sessions
    .filter(({ changedFiles }) => changedFiles.some((path) => partOf(path)?.id === part?.id))
    .map((one) => ({ ...one, session: known[one.sessionId] }))
    .sort((a, b) => timeOf(b.session).localeCompare(timeOf(a.session)));
  if (own.length === 0) return null;
  return (
    <Group title="Changed By">
      <Few list={own} most={5}>
        {({ sessionId, title, session }) =>
          session ? (
            <SessionLine key={sessionId} of={session} now={now} stands={standsOf(sessionId)} />
          ) : (
            <Row key={sessionId} name={inOneLine(title || sessionId)} href={addressOf(sessionId)} />
          )
        }
      </Few>
    </Group>
  );
}
const timeOf = (one?: SessionSummary) => one?.lastEventAt ?? one?.startedAt ?? '';

/** The numbers of a part, for whoever wants them. */
function Metrics({ project }: { project: Project }) {
  const { part, opened, prefs } = project;
  if (!part || !prefs.showMetrics) return null;
  const { fanIn, fanOut, exportedSymbols, openSoundnessSites } = part.metrics;
  const sound = opened?.soundness;
  const index =
    sound &&
    (sound.backend === 'syntax'
      ? 'By name only'
      : `By the compiler${sound.buildComplete ? '' : ', in parts'}`);
  const all: Array<readonly [string, ReactNode]> = [
    ['Files', part.fileCount],
    ['Lines', part.lineCount],
    ['Language', part.topLanguage],
    ['Fan In', fanIn],
    ['Fan Out', fanOut],
    ['Exports', exportedSymbols],
    ['Open Calls', openSoundnessSites],
    ...(index
      ? [
          [
            'Index',
            <span key="i" data-testid="soundness-badge">
              {index}
            </span>,
          ] as const,
        ]
      : []),
  ];
  return (
    <Group title="Technical Metrics">
      <dl className="ex-facts">
        {all.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </Group>
  );
}

/** What a search through the code of this part found. It is asked for, since it takes a while. */
function Findings({ project }: { project: Project }) {
  const { health, wantsHealth, askHealth, part, partOf, code } = project;
  if (!part) return null;
  if (!wantsHealth)
    return (
      <div className="ex-acts">
        <button type="button" className="sp-press" onClick={askHealth}>
          Check Health
        </button>
      </div>
    );
  const own = health?.findings.filter(({ path }) => partOf(path)?.id === part.id);
  return (
    <Group title="Health">
      {!own ? (
        <span className="sp-works" role="img" aria-label="Checking" />
      ) : own.length === 0 ? (
        <p className="sp-note">Nothing to look at.</p>
      ) : (
        <Few list={own} most={5}>
          {({ id, title, locs }) => (
            <Row
              key={id}
              name={title}
              className="is-text"
              act={() => withRoom(() => void code.open({ title, locs: locs.slice(0, 3) }))}
            />
          )}
        </Few>
      )}
    </Group>
  );
}

function OfPart({ project, now }: { project: Project; now: number }) {
  const { part, opened, review, overview, names, choose, partOf } = project;
  const neighbors = useMemo(() => {
    const [to, from] = [new Map<string, number>(), new Map<string, number>()];
    for (const edge of overview?.edges ?? []) {
      if (edge.from === edge.to) continue;
      if (edge.from === part?.id) to.set(edge.to, (to.get(edge.to) ?? 0) + edge.weight);
      if (edge.to === part?.id) from.set(edge.from, (from.get(edge.from) ?? 0) + edge.weight);
    }
    const byWeight = (all: Map<string, number>) =>
      [...all].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    return { uses: byWeight(to), usedBy: byWeight(from) };
  }, [overview, part]);
  if (!part) return null;
  const changed = new Set(review?.changedFiles.map(({ path }) => path));
  // The files with most in them come first, as the index has them.
  const known = opened?.childFiles?.map(({ path }) => path) ?? [];
  const all = [...new Set([...known, ...part.filePaths])];
  const files = all.filter((path) => !changed.has(path) && partOf(path)?.id === part.id);
  const isChanged = [...changed].some((path) => partOf(path)?.id === part.id);
  const nameOf = fileNames(files);
  const partLine = (id: string) => (
    <Row key={id} name={names.get(id) ?? id} act={() => void choose(id)} />
  );
  return (
    <div data-testid="explorer-node-inspector">
      <ChangedBy project={project} now={now} />
      <Changed project={project} only={part.id} />
      {files.length > 0 && (
        <Group title={isChanged ? 'Other Files' : 'Files'}>
          <Few list={files} most={6}>
            {(path) => (
              <FileLine
                key={path}
                project={project}
                path={path}
                name={nameOf(path)}
                main={mainOf(project, path)}
              />
            )}
          </Few>
        </Group>
      )}
      {neighbors.usedBy.length > 0 && (
        <Group title="Used By">
          <Few list={neighbors.usedBy} most={6}>
            {partLine}
          </Few>
        </Group>
      )}
      {neighbors.uses.length > 0 && (
        <Group title="Uses">
          <Few list={neighbors.uses} most={6}>
            {partLine}
          </Few>
        </Group>
      )}
      <Metrics project={project} />
      <Findings project={project} />
    </div>
  );
}

/** A short piece of code gets some lines more, so that it can be read. */
const readable = ({ loc }: Step) => ({
  ...loc,
  endLine: Math.max(loc.endLine, loc.startLine + 24),
});

/** The stops of a walkthrough, or the way that a call takes. The map shows where each of them is. */
function OfWalk({ project }: { project: Project }) {
  const { walk, step, goToStep, code, partOf, names } = project;
  if (!walk) return null;
  const { of, steps, notes } = walk;
  const last = steps.length - 1;
  const atOf = (one: Step) => `step ${one.key}`;
  const openStep = (one: Step) =>
    code.open({ title: one.name, locs: [readable(one)], at: atOf(one) });
  const go = (to: number) => {
    const next = steps[to];
    if (!next) return;
    // Whoever reads the code goes on reading.
    withRoom(() => {
      goToStep(to);
      if (code.asked) void openStep(next);
    });
  };
  const press = (label: string, act: () => void, testId: string, isOff = false) => (
    <button
      type="button"
      className="sp-press"
      data-testid={testId}
      aria-disabled={isOff || undefined}
      onClick={() => !isOff && act()}
    >
      {label}
    </button>
  );
  return (
    <div data-testid={of === 'tour' ? 'map-tour-dock' : 'explorer-trace-result'}>
      {steps.length === 0 && <p className="sp-note">No step was found.</p>}
      <ol className="ex-steps">
        {steps.map((one, at) => (
          <li key={one.key} aria-current={at === step ? 'step' : undefined}>
            <CodeLine
              project={project}
              at={atOf(one)}
              title={`${one.loc.path}:${one.loc.startLine}`}
              name={of === 'tour' ? baseOf(one.name) : one.name}
              end={names.get(partOf(one.loc.path)?.id ?? '')}
              open={() => {
                goToStep(at);
                return openStep(one);
              }}
            />
          </li>
        ))}
      </ol>
      {notes.map((one) => (
        <p key={one} className="sp-note" data-testid="trace-note">
          {one}
        </p>
      ))}
      {steps.length > 1 && (
        <div className="ex-acts">
          {press('Previous', () => go(step - 1), `${of}-prev-btn`, step === 0)}
          {press('Next', () => go(step + 1), `${of}-next-btn`, step === last)}
        </div>
      )}
    </div>
  );
}

/** What a session changed, while the map shows it. A request shows only its own part of that. */
function OfSession({ project }: { project: Project }) {
  const { shown, show } = project;
  if (!shown) return null;
  const { id, requests = [], request } = shown;
  const files = filesShown(shown);
  const nameOf = fileNames(files);
  return (
    <>
      {requests.length > 1 && (
        <Group title="Requests">
          <Few list={requests}>
            {({ at, title }) => (
              <Row
                key={at}
                testId="highlight-turn-map-btn"
                name={title}
                isOpen={at === request}
                act={() => show({ ...shown, request: at === request ? undefined : at })}
              />
            )}
          </Few>
        </Group>
      )}
      <Group title="Changed Files">
        <Few list={files}>
          {(path) => <FileLine key={path} project={project} path={path} name={nameOf(path)} />}
        </Few>
      </Group>
      <div className="ex-acts">
        <a className="sp-press" href={addressOf(id)}>
          Open Session
        </a>
      </div>
    </>
  );
}

/** Code that was opened from elsewhere has the record to itself. */
function OfCode({ project }: { project: Project }) {
  const { code } = project;
  return (
    <div className="ex-slice" data-testid="explorer-pack-drawer">
      {code.asked?.note && <p className="sp-note">{code.asked.note}</p>}
      <CodeBox project={project} />
    </div>
  );
}

/** Leads back from what is chosen to what stood there before. */
function wayBack(project: Project): { name: string; testId?: string; act: () => void } | undefined {
  const { code, walk, isWalkComing, endWalk, part, choose, shown, show } = project;
  if (code.asked && !code.asked.at)
    return { name: 'Close code slice', act: () => withRoom(code.close) };
  if (walk || isWalkComing)
    return {
      name: `Close ${walk?.title ?? 'Walkthrough'}`,
      testId: walk?.of === 'trace' ? 'trace-close-btn' : 'tour-exit-btn',
      act: () => withRoom(endWalk),
    };
  if (part)
    return { name: `Close ${project.names.get(part.id)}`, act: () => withRoom(() => choose(null)) };
  if (shown) return { name: `Close ${shown.title}`, act: () => withRoom(() => show(null)) };
  return undefined;
}

/** What is known of the one thing that is chosen: a part, a way, a session, or else the project. */
export function ProjectRecord({
  project,
  now,
  narrow,
  back,
  children,
}: {
  project: Project;
  now: number;
  narrow: boolean;
  /** On a narrow window the way back to the list stands before the finding. */
  back?: ReactNode;
  /** What stands in the corner over the record. */
  children: ReactNode;
}) {
  const { code, walk, isWalkComing, part, shown } = project;
  const title = titleOver(project);
  const leave = wayBack(project);
  const wanted = useRecordWanted();
  const isAlone = code.asked !== undefined && !code.asked.at;
  const open = !narrow || (wanted ?? false);
  const which = isAlone ? code.asked?.title : (walk?.title ?? part?.id ?? shown?.title);
  // What was chosen is to be seen. On a narrow window it comes out for that.
  useEffect(() => {
    if (which !== undefined) useRecordFold.setState({ open: true });
    else useRecordFold.setState({ open: undefined });
  }, [which]);
  useEffect(noteOpened);
  const close = leave && (
    <button
      type="button"
      className="sp-icon"
      aria-label={leave.name}
      title={NAMES.close}
      data-testid={leave.testId}
      onClick={leave.act}
    >
      <Icon name="close" />
    </button>
  );
  return (
    <aside className="sp-record ex-record" aria-labelledby="recorded">
      <h2 id="recorded" className="sr-only">
        {leave ? title : 'Project'}
      </h2>
      <div className="sp-top sp-bar sp-record-top">
        {narrow && back}
        {narrow && !title && <span className="sp-finding-press" />}
        {narrow && title && (
          <button
            type="button"
            className="sp-finding sp-finding-press"
            aria-expanded={open}
            onClick={() => useRecordFold.setState({ open: !open })}
          >
            <span>{title}</span>
            <Icon name={open ? 'up' : 'down'} />
          </button>
        )}
        {narrow && close}
        {children}
      </div>
      <div className="sp-track" hidden={!open}>
        <div className="sp-track-in" key={which ?? 'project'}>
          {!narrow && !title && <div className="ex-title" />}
          {!narrow && title && (
            <div className="ex-title">
              <p
                className="sp-finding"
                title={part?.label}
                data-testid={part && !isAlone ? 'inspector-engineering-identity' : undefined}
              >
                {title}
              </p>
              {close}
            </div>
          )}
          {isAlone ? (
            <OfCode project={project} />
          ) : walk ? (
            <OfWalk project={project} />
          ) : isWalkComing ? (
            <p role="status">
              <span className="sp-works" aria-hidden="true" />
              <Unseen>Loading</Unseen>
            </p>
          ) : part ? (
            <OfPart project={project} now={now} />
          ) : shown ? (
            <OfSession project={project} />
          ) : (
            <OfProject project={project} now={now} />
          )}
        </div>
      </div>
    </aside>
  );
}
