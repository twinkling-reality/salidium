import type { Loc } from '@salidium/views';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import type { GraphDeclDto } from '../../api/explorerClient.ts';
import { copyText } from '../../lib/copy.ts';
import { useScrolls } from '../../lib/useScrolls.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { steady } from '../session/moves.ts';
import { Soft } from '../session/parts.tsx';
import type { CodeFile } from './useCode.ts';
import type { Project } from './useProject.ts';

/** So many lines of a kind stand there at first. */
const MOST = 8;

/** Lines of one kind, under what they are. */
export function Group({
  title,
  testId,
  children,
}: {
  title: ReactNode;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="ex-group" data-testid={testId}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

/** The first of many. The others come on a press, which says how many they are. */
export function Few<T>({
  list,
  most = MOST,
  all = list.length,
  children,
}: {
  list: readonly T[];
  most?: number;
  /** So many were found, when `list` holds only the first of them. */
  all?: number;
  children: (one: T, at: number) => ReactNode;
}) {
  const [isAll, setIsAll] = useState(false);
  // A press for one line more would take as much room as the line.
  const isCut = !isAll && list.length > most + 1;
  const absent = all - list.length;
  return (
    <>
      {(isCut ? list.slice(0, most) : list).map(children)}
      {isCut && (
        <button type="button" className="sp-press ex-more" onClick={() => setIsAll(true)}>
          {all - most} More
        </button>
      )}
      {!isCut && absent > 0 && (
        <p className="sp-note">
          {absent} {list.length > 0 && 'more '}
          {absent === 1 ? 'is' : 'are'} not listed.
        </p>
      )}
    </>
  );
}

/** One line: what it is, and at its end how much or of what kind. A press leads on. */
export function Row({
  name,
  end,
  note,
  act,
  href,
  title,
  className = '',
  testId,
  isOpen,
}: {
  name: ReactNode;
  end?: ReactNode;
  /** Why it stands here, where its name does not say it. */
  note?: ReactNode;
  act?: () => void;
  href?: string;
  title?: string;
  className?: string;
  testId?: string;
  /** What it opens beside it is open. */
  isOpen?: boolean;
}) {
  const own = `sp-ln ex-ln ${isOpen ? 'is-lit' : ''} ${className}`.trim();
  const inside = (
    <>
      <span className="sp-ln-name">{name}</span>
      {end !== undefined && end !== false && end !== '' && (
        <>
          {' '}
          <span className="sp-ln-size">{end}</span>
        </>
      )}
      {note && (
        <>
          {' '}
          <span className="ex-why">{note}</span>
        </>
      )}
    </>
  );
  if (href)
    return (
      <a className={own} href={href} title={title} data-testid={testId}>
        {inside}
      </a>
    );
  if (!act)
    return (
      <div className={own} title={title} data-testid={testId}>
        {inside}
      </div>
    );
  return (
    <button type="button" className={own} title={title} data-testid={testId} onClick={act}>
      {inside}
    </button>
  );
}

/** A line that opens where it stands. */
export function OpenRow({
  name,
  end,
  className = '',
  testId,
  children,
}: {
  name: ReactNode;
  end?: ReactNode;
  className?: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <details className="sp-ln-of" data-testid={testId}>
      <summary className={`sp-ln ex-ln ${className}`.trim()}>
        <span className="sp-ln-name">{name}</span>{' '}
        {end !== undefined && <span className="sp-ln-size">{end}</span>}
        <Icon name="close" />
      </summary>
      <div className="sp-inside ex-inside">{children}</div>
    </details>
  );
}

/** How much of a file changed. */
export function Size({ added, removed }: { added: number; removed: number }) {
  const all = [added > 0 && `+${added}`, removed > 0 && `\u2212${removed}`].filter(Boolean);
  return all.join(' ') || undefined;
}

/**
 * Findings that read the same, as two in one file. Then the line has to tell them apart. `words`: what
 * stands in the row of one.
 */
export function readAlike<T>(list: readonly T[], words: (one: T) => string): (one: T) => boolean {
  const all = list.map(words);
  const twice = new Set(all.filter((one, at) => all.indexOf(one) !== at));
  return (one) => twice.has(words(one));
}

/** A file: its name first, then its folder. */
export function File({ path }: { path: string }) {
  const cut = path.lastIndexOf('/');
  return (
    <>
      {path.slice(cut + 1)}
      {cut > 0 && (
        <>
          {' '}
          <span className="ex-folder">{path.slice(0, cut)}</span>
        </>
      )}
    </>
  );
}

const textOf = (files: readonly CodeFile[]) =>
  files
    .map(({ path, lines }) => `${path}\n${lines.map(([at, text]) => `${at}: ${text}`).join('\n')}`)
    .join('\n\n');

/** The lines of one file. A long one scrolls, with the keyboard too. `fresh`: those that are new. */
function CodeLines({
  lines,
  fresh,
  name,
}: {
  lines: CodeFile['lines'];
  fresh?: ReadonlySet<number>;
  name: string;
}) {
  const [box, scrolls] = useScrolls<HTMLPreElement>(`${lines.length}`);
  return (
    <pre
      className="sp-lines"
      data-testid="explorer-pack-code"
      ref={box}
      {...(scrolls && { tabIndex: 0, role: 'group', 'aria-label': name })}
    >
      {lines.map(([at, text], i) => {
        const isNew = fresh?.has(at) ?? false;
        const before = lines[i - 1]?.[0];
        const isAfterGap = before !== undefined && at > before + 1;
        return (
          <span
            key={at}
            data-at={at}
            className={`${isNew ? 'is-new' : ''} ${isAfterGap ? 'is-apart' : ''}`.trim()}
          >
            <i>{isNew ? '+' : ' '}</i>
            <code>{text || ' '}</code>
          </span>
        );
      })}
    </pre>
  );
}

/** The code that is open. Lines that are not committed yet are marked. */
export function CodeBox({ project, main }: { project: Project; main?: GraphDeclDto }) {
  const { code, review, traceFrom } = project;
  const { files, isLoading, isWhole, changed, more } = code;
  const fresh = useMemo(
    () =>
      new Map(
        review?.changedFiles.map(({ path, hunks }) => [
          path,
          new Set(
            hunks.flatMap(({ afterStart, afterCount }) =>
              Array.from({ length: afterCount }, (_, at) => afterStart + at),
            ),
          ),
        ]),
      ),
    [review],
  );
  return (
    <div className="sp-box ex-code" aria-busy={isLoading}>
      {files.map(({ path, lines }) => (
        <div key={path}>
          <p className="sp-box-head">
            <code>
              <Soft text={path} />
            </code>
          </p>
          <CodeLines lines={lines} fresh={fresh.get(path)} name={path} />
        </div>
      ))}
      {isLoading && files.length === 0 && (
        <p>
          <span className="sp-works" role="img" aria-label="Loading" />
        </p>
      )}
      {changed ? (
        <p className="sp-note" role="status">
          {changed}
        </p>
      ) : (
        !isLoading && files.length === 0 && <p className="sp-note">No code of it was found.</p>
      )}
      {files.length > 0 && (
        <div className="sp-box-acts">
          {!isWhole && (
            <button
              type="button"
              className="sp-press"
              data-testid="explorer-pack-more"
              aria-disabled={isLoading || undefined}
              onClick={() => !isLoading && void more()}
            >
              More Lines
            </button>
          )}
          <Copy text={() => textOf(files)} testId="explorer-pack-copy">
            Copy Code
          </Copy>
          {main && (
            <button
              type="button"
              className="sp-press"
              data-testid="trace-symbol-btn"
              title={`Where a call of ${main.qualified || main.name} leads`}
              onClick={() => void traceFrom(main)}
            >
              Trace {main.name}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Opens or closes code so that nothing jumps although the record gets wider for it. */
export const withRoom = (change: () => void, pressed?: Element | null) =>
  steady(() => flushSync(change), pressed);

/** The line of a file, or of a step. Its code opens where it stands. */
export function CodeLine({
  project,
  at,
  name,
  end,
  title,
  main,
  open,
  className = '',
}: {
  project: Project;
  /** The name of the line, by which it knows that the open code is its own. */
  at: string;
  name: ReactNode;
  end?: ReactNode;
  title?: string;
  /** The call in it that can be followed. */
  main?: GraphDeclDto;
  open: () => unknown;
  className?: string;
}) {
  const { code } = project;
  const isOpen = code.asked?.at === at;
  return (
    <details className="sp-ln-of is-wide" open={isOpen}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a press with its keys. */}
      <summary
        className={`sp-ln ex-ln ${className}`.trim()}
        title={title}
        onClick={(event) => {
          event.preventDefault();
          withRoom(() => void (isOpen ? code.close() : open()), event.currentTarget);
        }}
      >
        <span className="sp-ln-name">{name}</span>{' '}
        {end && <span className="sp-ln-size">{end}</span>}
        <Icon name="close" />
      </summary>
      {isOpen && (
        <div className="sp-inside">
          <CodeBox project={project} main={main} />
        </div>
      )}
    </details>
  );
}

/** A file of the project. */
export function FileLine({
  project,
  path,
  name,
  end,
  main,
}: {
  project: Project;
  path: string;
  name: string;
  end?: ReactNode;
  main?: GraphDeclDto;
}) {
  const at = `file ${path}`;
  return (
    <CodeLine
      project={project}
      at={at}
      name={name}
      title={path}
      end={end}
      main={main}
      open={() => project.openFile(path, { at })}
    />
  );
}

/** Copies, and says for a moment whether it did. */
export function Copy({
  text,
  className = 'sp-press',
  testId,
  children,
}: {
  text: string | (() => string);
  className?: string;
  testId?: string;
  children: ReactNode;
}) {
  const [said, setSaid] = useState<string>();
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(() => setSaid(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [said]);
  return (
    <>
      <button
        type="button"
        className={className}
        data-testid={testId}
        onClick={async () => {
          const done = await copyText(typeof text === 'string' ? text : text());
          setSaid(done === 'copied' ? 'Copied' : 'Not Copied');
        }}
      >
        <span className={said ? 'sr-only' : undefined}>{children}</span>
        {said && <span aria-hidden="true">{said}</span>}
      </button>
      <span className="sr-only" aria-live="polite">
        {said ?? ''}
      </span>
    </>
  );
}

/** A command for a terminal, with the press that copies it. */
export function Command({
  text,
  testId,
  copyId,
}: {
  text: string;
  testId?: string;
  copyId?: string;
}) {
  return (
    <div className="ex-cmd">
      <code data-testid={testId}>
        <Soft text={text} />
      </code>
      <Copy text={text} testId={copyId}>
        {NAMES.copyCommand}
      </Copy>
    </div>
  );
}

/** What a view opens in the record: code under a name, with what was found there. */
export type OpenCode = (ask: {
  title: string;
  locs?: Loc[];
  query?: string;
  note?: string;
}) => void;

/** Stands there until the first answer came. */
export const Loading = () => (
  <p className="sp-says" role="status">
    <span className="sp-works" aria-hidden="true" />
    <span className="sr-only">Loading</span>
  </p>
);

/** Why something is not there, with what may help. */
export function Trouble({ text, again }: { text: string; again: () => unknown }) {
  return (
    <div className="ex-bad" role="alert">
      <p>{text}</p>
      <button type="button" className="sp-press" onClick={() => void again()}>
        {NAMES.tryAgain}
      </button>
    </div>
  );
}
