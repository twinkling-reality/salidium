import { copiedCommands, cut, inOneLine, LABELS, near } from '@salidium/core/facts';
import type {
  ChangedFile,
  OtherChange,
  OtherSum,
  PageCommit,
  Run,
  SessionPage,
} from '@salidium/protocol';
import {
  Fragment,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { kindOf, many } from '../../lib/checkKind.ts';
import { type Finding, findingOf } from '../../lib/finding.ts';
import { useAppStore } from '../../store/appStore.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import type { Requests } from './Earlier.tsx';
import { Line } from './Line.tsx';
import { isFold, noteOpened, turn, useRecordFold, useRecordWanted } from './moves.ts';
import {
  Absent,
  CopyPress,
  Go,
  keyed,
  Printed,
  placeOf,
  Recorded,
  Soft,
  Some,
  say,
  Unseen,
  useAround,
} from './parts.tsx';
import {
  CheckLine,
  isSure,
  limitsAsOne,
  limitsOfAll,
  StartedLine,
  Unsures,
  unsureBetween,
} from './RecordChecks.tsx';
import { FileEntry, type FileRow, fileRows, namesOf } from './RecordFiles.tsx';
import { isOpen } from './Step.tsx';
import { useFiles } from './useFiles.ts';
import { Way } from './Way.tsx';

/** So many changed files stand between two checks. The older ones are one press away. */
const FILES = 12;
/** So many checks that passed one after the other stand there, and one more when it is the last. */
const PASSED = 3;

/** What stands in the record, at its time. Of one moment a change comes before the check that saw it. */
interface Entry {
  key: string;
  at: string;
  rank: 0 | 1 | 2;
  file?: FileRow;
  /** A check that passed, and what limits it in words that can be said of several at once. */
  passed?: { run: Run; limits: string };
  /** `isSaid`: what limits it stands below several of them. */
  draw: (isSaid?: boolean) => ReactNode;
}

/** What has no time of its own stands last. */
const timeOf = (at: string) => Date.parse(at) || Number.POSITIVE_INFINITY;
const inTime = (one: Entry, other: Entry) =>
  timeOf(one.at) - timeOf(other.at) || one.rank - other.rank;

/** What came after the checks, for each time at which one of them ran last, the earliest first. */
function laterOf({ facts: { runs, after } }: SessionPage) {
  const from = new Map<number, string>();
  for (const { after: n, at } of runs)
    if (timeOf(at) > timeOf(from.get(n) ?? at) || !from.has(n)) from.set(n, at);
  return [...from]
    .flatMap(([n, at]) => {
      const one = after[n];
      return one ? [{ n, from: at, ...one }] : [];
    })
    .toSorted((a, b) => timeOf(a.from) - timeOf(b.from));
}

function commitsOf({ turns, facts }: SessionPage): PageCommit[] {
  const known = new Map<string, PageCommit>();
  for (const one of [...turns.flatMap(({ did }) => did.commits), facts.git.last])
    if (one && !known.has(one.at)) known.set(one.at, one);
  return [...known.values()];
}

interface OtherSet {
  list: readonly OtherChange[];
  /** So many more files, which nobody named. */
  less: number;
  sum?: OtherSum;
  at: string;
}

const newest = (list: readonly OtherChange[]) =>
  list
    .map(({ at }) => at)
    .toSorted()
    .at(-1);

/**
 * The changes of other sessions, between the checks that did not see them. What came after an earlier
 * check holds all that came after a later one too, so of it only the rest stands before that one.
 */
function othersOf(page: SessionPage): OtherSet[] {
  const { others, otherSum, less } = page.facts;
  const later = laterOf(page);
  const between = later.flatMap((one, at): OtherSet[] => {
    const next = later[at + 1];
    const all = one.others.length + (one.less?.others ?? 0);
    const n = all - (next ? next.others.length + (next.less?.others ?? 0) : 0);
    if (n <= 0) return [];
    if (!next)
      return [
        {
          list: one.others,
          less: n - one.others.length,
          sum: one.otherSum,
          at: one.otherSum?.at ?? newest(one.others) ?? one.from,
        },
      ];
    const list = one.others.filter((other) => timeOf(other.at) < timeOf(next.from)).slice(0, n);
    return [{ list, less: n - list.length, at: newest(list) ?? next.from }];
  });
  if (others.length)
    between.push({
      list: others,
      less: less?.others ?? 0,
      sum: otherSum,
      at: otherSum?.at ?? newest(others) ?? '',
    });
  return between;
}

/** What other sessions changed, under the title of each. A title leads to its session. */
function Others({ page, of: { list, less, sum } }: { page: SessionPage; of: OtherSet }) {
  const { to } = useAround();
  const sessions = useAppStore((s) => s.sessions);
  const groups = new Map<string, OtherChange[]>();
  for (const one of list) groups.set(one.session, [...(groups.get(one.session) ?? []), one]);
  return (
    <div className="sp-box">
      {[...groups].map(([id, changes]) => {
        const row = sessions[id]?.row;
        const title = changes[0]?.name ?? row?.name ?? row?.first ?? sessions[id]?.title;
        return (
          <Fragment key={id}>
            <a className="sp-soft" href={to(id)}>
              {title ? inOneLine(title) : 'Another session'}
            </a>
            <ul className="sp-names">
              {keyed(changes, ({ path }) => path).map(([key, { path }]) => (
                <li key={key}>
                  <code>
                    <Soft text={path} />
                  </code>
                </li>
              ))}
            </ul>
          </Fragment>
        );
      })}
      <Absent n={less} what="file" />
      {list.length > 0 && <p className="sp-note">{say.other(list, say.shown(page), sum)}</p>}
    </div>
  );
}

const NUMBER = /([\d.]+)/;

/** A line in which a number was changed, whole, with the number marked. */
function Swapped({ line, other }: { line: string; other: string }) {
  const beside = other.split(NUMBER);
  return (
    <code>
      {line.split(NUMBER).map((part, at) =>
        part === beside[at] ? (
          part
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line have no name but their place.
          <mark key={at}>{part}</mark>
        ),
      )}
    </code>
  );
}

/** Numbers that were changed in test files: the line as it was and the line as it is. */
function Numbers({ page }: { page: SessionPage }) {
  const { facts } = page;
  const title = say.numbers(facts);
  if (!title) return null;
  return (
    <Line className="is-late" name={title} wide>
      <div className="sp-box">
        <Some
          list={facts.numbers}
          most={3}
          less={facts.less?.numbers}
          more={(n) => say.andMore(n, 'number')}
        >
          {(list) =>
            keyed(list, (one) => `${one.path} ${one.before} ${one.now}`).map(([key, one]) => (
              <div className="sp-swap" key={key}>
                <p>
                  <Go to={placeOf.file(one.path)}>{one.test ?? <Soft text={one.path} />}</Go>
                </p>
                {one.test && (
                  <p className="sp-note">
                    <Soft text={one.path} />
                  </p>
                )}
                <dl>
                  <dt>{say.line('before')}</dt>
                  <dd>
                    <Swapped line={one.before} other={one.now} />
                  </dd>
                  <dt>{say.line('after')}</dt>
                  <dd>
                    <Swapped line={one.now} other={one.before} />
                  </dd>
                </dl>
              </div>
            ))
          }
        </Some>
      </div>
    </Line>
  );
}

/** What the agent asks for. Of a command all is there that was recorded. */
function Asks({ page }: { page: SessionPage }) {
  const { waits, state } = page;
  if (!waits || waits.for === 'person') return null;
  const isOver = state === 'ended';
  if (!waits.command) {
    const name = isOver ? 'Asked you' : 'Asks you';
    return (
      <Line
        at={waits.since}
        className="is-late"
        name={waits.words ? <Go to={placeOf.asked}>{name}</Go> : name}
        of="asked"
      />
    );
  }
  return (
    <div className="sp-ln-with">
      <Line at={waits.since} className="is-late" name={isOver ? 'Asked to run' : 'Asks to run'} />
      <div className="sp-box is-asked" data-of="asked">
        <Printed className="sp-out-text" text={near(waits.command, page)} name={LABELS.command} />
        {waits.left !== undefined && <p className="sp-note">{say.notAll(waits)}</p>}
      </div>
    </div>
  );
}

/**
 * The files that changed after a check and did not come with the page: those that it names, and how
 * many more there are. Nothing of what a check did not see is left out without a word.
 */
function absentOf(page: SessionPage, files: readonly ChangedFile[]) {
  const here = new Set(files.map(({ path }) => path));
  const named = new Map<string, { path: string; at: string }>();
  let [more, from] = [0, ''];
  for (const { changed, more: rest = 0, from: ran } of laterOf(page)) {
    for (const { path, at } of changed) if (!here.has(path)) named.set(path, { path, at });
    const known = new Set(changed.map(({ path }) => path));
    const others = files.filter(({ path, late }) => late !== undefined && !known.has(path)).length;
    if (rest - others > more) [more, from] = [rest - others, ran];
  }
  return { named: [...named.values()], more, from };
}

/** All that has a time, and what may have changed after a check right behind it. */
function entriesOf(
  page: SessionPage,
  rows: readonly FileRow[],
  nameOf: (path: string) => string,
  absent: ReturnType<typeof absentOf>,
  load: () => void,
): Entry[] {
  const { facts, turns } = page;
  const shown = say.shown(page);
  const runs = facts.runs.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const lateFor = (row: FileRow) => {
    const late = row.files[0]?.late;
    const run = late === undefined ? undefined : runs.findLast(({ check }) => check === late);
    return run && Date.parse(run.at) > Date.parse(row.at) ? run.at : undefined;
  };
  const lastOf = new Map<number, Run>(runs.map((run) => [run.after, run]));
  const later = laterOf(page);
  const unsures = new Map(later.map((one, at) => [one.n, unsureBetween(one, later[at + 1])]));
  const end = turns.at(-1)?.end;
  return [
    ...rows.map((row): Entry => {
      const after = lateFor(row);
      return {
        key: row.key,
        at: after ?? row.at,
        rank: after ? 2 : 0,
        file: row,
        draw: () => <FileEntry page={page} row={row} nameOf={nameOf} />,
      };
    }),
    ...absent.named.map(
      ({ path, at }): Entry => ({
        key: `absent ${path}`,
        at,
        rank: 2,
        draw: () => (
          <Line
            at={at}
            className="is-late"
            name={<Go to={placeOf.file(path)}>{nameOf(path)}</Go>}
          />
        ),
      }),
    ),
    ...(absent.more
      ? [
          {
            key: 'absent',
            at: absent.from,
            rank: 2,
            draw: () => (
              <Line
                className="is-late"
                name={
                  <button type="button" className="sp-press" onClick={load}>
                    {say.andMore(absent.more, 'file')}
                  </button>
                }
              />
            ),
          } satisfies Entry,
        ]
      : []),
    ...keyed(runs, ({ command, where }) => `${command} ${where?.name ?? ''}`).map(
      ([key, run]): Entry => {
        const own = lastOf.get(run.after) === run ? unsures.get(run.after) : undefined;
        const unsure = own && !isSure(own) ? own : undefined;
        const limits = unsure ? undefined : limitsAsOne(page, run);
        return {
          key: `check ${key}`,
          at: run.at,
          rank: 1,
          passed: limits === undefined ? undefined : { run, limits },
          draw: (isSaid) => (
            <>
              <CheckLine page={page} run={run} after={facts.after[run.after]} isSaid={isSaid} />
              {unsure && <UnsureLines page={page} of={unsure} later />}
            </>
          ),
        };
      },
    ),
    ...keyed(facts.started, ({ label }) => label).map(
      ([key, one]): Entry => ({
        key: `started ${key}`,
        at: one.at,
        rank: 1,
        draw: () => <StartedLine page={page} one={one} />,
      }),
    ),
    ...facts.apart.map(
      (one): Entry => ({
        key: `apart ${one.run.at}`,
        at: one.run.at,
        rank: 0,
        draw: () => <Line at={one.run.at} className="is-text" name={say.tried(one, shown)} />,
      }),
    ),
    ...facts.pauses.map(
      (pause): Entry => ({
        key: `pause ${pause.from}`,
        at: pause.from,
        rank: 0,
        draw: () => <Line at={pause.from} className="is-text" name={say.hole(page, pause)} />,
      }),
    ),
    ...commitsOf(page).map(
      ({ at, sha, where, branch }): Entry => ({
        key: `commit ${at}`,
        at,
        rank: 2,
        draw: () => (
          <Line
            at={at}
            of={sha && `commit-${sha}`}
            name={
              <Soft
                text={['Committed', where?.name && `in ${where.name}`, branch && `on ${branch}`]
                  .filter(Boolean)
                  .join(' ')}
              />
            }
          />
        ),
      }),
    ),
    ...(facts.git.pushed
      ? [
          {
            key: 'pushed',
            at: facts.git.pushed,
            rank: 2,
            draw: () => <Line at={facts.git.pushed} name="Pushed" />,
          } satisfies Entry,
        ]
      : []),
    ...othersOf(page).map((one) => otherEntry(page, one)),
    ...(page.waits
      ? [
          {
            key: 'waits',
            at: page.waits.since,
            rank: 2,
            draw: () => <Asks page={page} />,
          } satisfies Entry,
        ]
      : []),
    ...(end && (end.how !== 'silent' || end.error)
      ? [
          {
            key: 'end',
            at: end.at ?? '',
            rank: 2,
            draw: () => (
              <div className="sp-ln-with">
                <Line
                  at={end.at}
                  className="is-late"
                  name={end.how === 'error' ? 'Ended with an error' : 'Stopped'}
                />
                {end.error && (
                  <div className="sp-box is-asked">
                    <Printed className="sp-out-text" text={near(end.error, page)} />
                  </div>
                )}
              </div>
            ),
          } satisfies Entry,
        ]
      : []),
  ].toSorted(inTime);
}

function otherEntry(page: SessionPage, of: OtherSet): Entry {
  const { list, less, sum, at } = of;
  const known = sum?.sessions ?? (less ? undefined : new Set(list.map((one) => one.session)).size);
  const isHelper = !less && list.every(({ helper }) => helper);
  const one = isHelper ? 'a subagent' : 'another session';
  const some = isHelper ? 'subagent' : 'other session';
  const by = known === 1 ? one : known ? many(known, some) : 'other sessions';
  return {
    key: `others ${at}`,
    at,
    rank: 2,
    draw: () => (
      <Line at={at} name={`${many(list.length + less, 'file')} changed by ${by}`}>
        <Others page={page} of={of} />
      </Line>
    ),
  };
}

/** What a command may have changed. It has no time, so it stands behind the check that came before. */
function UnsureLines({
  page,
  of,
  later,
}: {
  page: SessionPage;
  of: Parameters<typeof Unsures>[0]['of'];
  later: boolean;
}) {
  const { wrote, perhaps, shared = [], less } = of;
  const files = [perhaps.length, shared.length, less?.perhaps ?? 0, less?.shared ?? 0].reduce(
    (sum, n) => sum + n,
  );
  const commands = wrote.length + (less?.wrote ?? 0);
  const name = files
    ? `${many(files, 'file')} may have changed`
    : `${many(commands, 'command')} may have changed files`;
  return (
    <Line name={name} className="is-text">
      <div className="sp-box">
        <Unsures page={page} of={of} later={later} />
      </div>
    </Line>
  );
}

/** The entries with the day between them where it changes, and folds where too many stand together. */
function Entries({
  entries,
  more,
  isLoaded,
  load,
}: {
  entries: readonly Entry[];
  /** So many further files are not on the page yet. They changed before all others. */
  more: number;
  /** Some of them were asked for already. The next ones come on a press. */
  isLoaded: boolean;
  load: () => void;
}) {
  const days = new Set(entries.flatMap(({ at }) => (at ? say.day(at) : [])));
  const out: ReactNode[] = [];
  let [day, isFirst] = ['', true];
  /** The check behind which a fold stands. Its first file is another one once earlier ones are loaded. */
  let behind = '';
  const put = ({ key, at, draw }: Entry, isSaid?: boolean) => {
    const next = at ? say.day(at) : day;
    if (days.size > 1 && next !== day)
      out.push(
        <p className="sp-day" key={`day ${next}`}>
          {next}
        </p>,
      );
    day = next;
    out.push(<Fragment key={key}>{draw(isSaid)}</Fragment>);
  };
  const flush = (files: readonly Entry[]) => {
    const isKept = ({ file }: Entry, at: number) =>
      files.length <= FILES + 1 ||
      at >= files.length - FILES ||
      file?.files.some(({ path }) => {
        const place = placeOf.file(path);
        return isOpen(place) && !document.getElementById(place)?.closest('.sp-further');
      });
    const hidden = files.filter((one, at) => one.file && !isKept(one, at));
    const further = isFirst ? more : 0;
    isFirst = false;
    const n = hidden.reduce((sum, { file }) => sum + (file?.files.length ?? 0), further);
    if (n)
      out.push(
        <div className="sp-further" key={`further ${behind}`}>
          <Line
            className="is-text"
            name={say.andMore(n, 'file')}
            onOpen={further > 0 && !isLoaded ? load : undefined}
          >
            {further > 0 && (
              <button type="button" className="sp-press" onClick={load}>
                {say.andMore(further, 'file')}
              </button>
            )}
            {hidden.map(({ key, draw }) => (
              <Fragment key={key}>{draw()}</Fragment>
            ))}
          </Line>
        </div>,
      );
    for (const one of files) if (!hidden.includes(one)) put(one);
  };
  const flushPassed = (checks: readonly Entry[]) => {
    const shown = checks.length > PASSED + 1 ? checks.slice(0, PASSED) : checks;
    const rest = checks.slice(shown.length);
    const isSaid = checks.length > 1;
    const limits = isSaid ? limitsOfAll(checks.flatMap(({ passed }) => passed?.run ?? [])) : [];
    for (const one of shown) put(one, isSaid);
    behind = shown[0]?.key ?? '';
    if (rest.length)
      out.push(
        <Line key={`checks ${behind}`} className="is-text" name={say.andMore(rest.length, 'check')}>
          {rest.map(({ key, draw }) => (
            <Fragment key={key}>{draw(isSaid)}</Fragment>
          ))}
        </Line>,
      );
    if (limits.length)
      out.push(
        <div className="sp-ln-below" key={`limits ${behind}`}>
          {limits.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>,
      );
  };
  // What stands together: changes up to the next check, or checks that passed without a change
  // between them and with the same limits.
  let together: Entry[] = [];
  let same: string | undefined;
  const end = () => {
    if (same === undefined) flush(together);
    else flushPassed(together);
    together = [];
  };
  for (const entry of entries) {
    const limits = entry.passed?.limits;
    if (limits !== same || (entry.rank === 1 && limits === undefined)) end();
    same = limits;
    if (entry.rank === 1 && limits === undefined) {
      behind = entry.key;
      put(entry);
    } else together.push(entry);
  }
  end();
  if (isFirst && more) flush([]);
  return out;
}

/** What limits the finding, or stands in the way of one. It is never behind a press. */
function Limits({ page }: { page: SessionPage }) {
  const { facts } = page;
  const isKept = ['waits', 'unanswered', 'refused', 'blocked'].includes(facts.known);
  return [say.claim(facts), isKept && say.none(facts), say.lostTests(facts.lostTests)].map(
    (note) =>
      note && (
        <p className="sp-limit" key={note}>
          {note}
        </p>
      ),
  );
}

/** What is known only in part, or changed elsewhere. */
function Notes({ page }: { page: SessionPage }) {
  const { facts, files } = page;
  const { outside, wrote, perhaps, shared, less } = files;
  const sentences = [
    say.uncompared(facts),
    say.cutOff(facts),
    say.background(facts),
    say.passed(files),
    say.maybe(files),
    say.andMore(facts.more, 'check'),
    say.andMore(facts.less?.started ?? 0, 'check'),
    say.andMore(facts.less?.apart ?? 0, 'check'),
    say.andMore(facts.less?.pauses ?? 0, 'pause'),
  ].filter((one) => one !== undefined);
  const unsure = { wrote, perhaps, shared, less };
  const isUnsure = facts.runs.length > 0 && !isSure(unsure);
  const n = sentences.length + (outside ? 1 : 0) + (isUnsure && !say.maybe(files) ? 1 : 0);
  if (!n) return null;
  return (
    <Line className="is-text" name={many(n, 'note')}>
      <div className="sp-box">
        {keyed(sentences, (one) => one).map(([key, one]) => (
          <p key={key}>
            <Soft text={one} />
          </p>
        ))}
        {isUnsure && <Unsures page={page} of={unsure} later={false} />}
        {outside && (
          <>
            <p>{say.outside(files)}</p>
            <ul className="sp-names">
              {outside.paths.map((path) => (
                <li key={path}>
                  <code>
                    <Soft text={near(path, page)} />
                  </code>
                </li>
              ))}
            </ul>
            <Absent n={outside.files + (outside.perhaps ?? 0) - outside.paths.length} what="file" />
          </>
        )}
      </div>
    </Line>
  );
}

/** What runs the checks again that did not see the last changes. */
function CopyAgain({ page }: { page: SessionPage }) {
  const repeat = copiedCommands(say, page.facts);
  if (!repeat) return null;
  const isOne = !/\bcommands\b/.test(repeat.label);
  const late = page.facts.runs.filter(({ after }) => page.facts.after[after]?.changed.length);
  const isTests = isOne && late.length === 1 && kindOf(late[0]?.check ?? '') === 'Tests';
  return (
    <CopyPress className="sp-act" text={repeat.text}>
      {isTests ? NAMES.copyTestCommand : isOne ? NAMES.copyCommand : NAMES.copyCommands}
      <Unseen>{`, ${repeat.label}`}</Unseen>
    </CopyPress>
  );
}

const Found = ({ of: { text, bad } }: { of: Finding }) =>
  bad ? <b className="sp-bad">{text}</b> : text;

/** What the finding means for what comes now. It is one text with it, and speaks lower. */
const Meaning = ({ of: { more } }: { of: Finding }) =>
  more && <span className="sp-limit"> {more}</span>;

/**
 * What Salidium recorded, in the order in which it happened, with what it comes to on top. A line
 * opens where it stands. On a narrow window only the finding stands there until it is pressed.
 */
export function Record({
  page,
  requests,
  narrow,
  back,
  children,
}: {
  page: SessionPage;
  requests: Requests;
  narrow: boolean;
  /** On a narrow window the way back to the list stands before the finding. */
  back?: ReactNode;
  /** What stands in the corner over the record. */
  children: ReactNode;
}) {
  const { facts, state } = page;
  const { files, more, isLoaded, load } = useFiles(page);
  const joined = useRef<ReadonlySet<string>>(new Set());
  const all = fileRows(files, joined.current);
  useLayoutEffect(() => {
    joined.current = new Set(
      all.filter((row) => row.files.length > 1).flatMap((row) => row.files.map(({ path }) => path)),
    );
  });
  const shown = say.shown(page);
  const finding = findingOf(page, (at) => say.moment(at, shown), say.paused(page, shown));
  const absent = absentOf(page, files);
  const works = state === 'works' && !page.paused;
  const wanted = useRecordWanted();
  // A command that waits for a yes is seen without a press.
  const open = !narrow || (wanted ?? page.waits?.command !== undefined);
  // A new page can bring a line that is open, or take one away.
  useEffect(noteOpened);

  // A line opens and closes by this, and not by the browser, so that nothing around it jumps.
  const onClick = (event: MouseEvent) => {
    const target = event.target as Element;
    const fold = target.closest('a, button') ? null : target.closest('summary')?.parentElement;
    if (!isFold(fold)) return;
    event.preventDefault();
    turn(fold, !fold.open);
  };
  const stashes = say.stashes(facts, shown);
  const unsure = { ...page.files };
  return (
    <Recorded as="aside" className="sp-record sp-facts" by={placeOf.facts}>
      <h2 id={placeOf.facts} className="sr-only">
        {say.recorded(page)}
      </h2>
      <div className="sp-top sp-bar sp-record-top">
        {narrow && back}
        {narrow && (
          <button
            type="button"
            className="sp-finding sp-finding-press"
            aria-expanded={open}
            onClick={() => useRecordFold.setState({ open: !open })}
          >
            <span>
              <Found of={finding} />
            </span>
            <Icon name={open ? 'up' : 'down'} />
          </button>
        )}
        {children}
      </div>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: a key on a line comes here as a click too. */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: as above, the lines in it are pressed. */}
      <div className="sp-track" hidden={!open} onClick={onClick}>
        <div className="sp-track-in" id={placeOf.changed}>
          {narrow ? (
            finding.more && <p className="sp-limit">{finding.more}</p>
          ) : (
            <p className="sp-finding">
              <Found of={finding} />
              <Meaning of={finding} />
            </p>
          )}
          <Limits page={page} />
          {facts.runs.length > 0 && <Unseen>{`${say.lastRun(facts)}: `}</Unseen>}
          <Numbers page={page} />
          <Entries
            entries={entriesOf(page, all, namesOf(files), absent, load)}
            more={Math.max(0, more - absent.named.length - absent.more)}
            isLoaded={isLoaded}
            load={load}
          />
          {stashes && <Line className="is-text" name={stashes} />}
          {!facts.runs.length && !isSure(unsure) && (
            <UnsureLines page={page} of={unsure} later={false} />
          )}
          {works && page.now && (
            <Line
              className="is-now"
              name={
                <>
                  <span className="sp-works" role="img" aria-label={NAMES.working} />
                  <Soft text={cut(near(page.now.command, page), 80)} />
                </>
              }
            />
          )}
          <CopyAgain page={page} />
          <div className="sp-rest">
            <Way page={page} requests={requests} />
            <Notes page={page} />
          </div>
        </div>
      </div>
    </Recorded>
  );
}
