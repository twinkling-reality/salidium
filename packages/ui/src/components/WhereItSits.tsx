import type {
  ExecutionLinks,
  FileLink,
  ModuleLink,
  Neighbour,
  RepositoryLink,
} from '@salidium/project-map';
import { shortHome } from '../lib/format.ts';
import { isNoisePath } from '../lib/sessionHygiene.ts';
import { NAMES } from './names.ts';
import { Section } from './panelParts.tsx';
import { RepoAccessCard } from './RepoAccessCard.tsx';
import { Fold, Path, Recorded, Soft, Some, say } from './session/parts.tsx';

/** A refetch waits this long after the change that prompted it, so a burst arrives as one. */
export const REFETCH_SETTLE_MS = 2_000;
/** And never follows the previous fetch sooner than this. */
export const REFETCH_INTERVAL_MS = 15_000;

/** How long to wait before refetching for a change, given when the last fetch started. */
export function refetchDelay(lastFetchAt: number, now: number): number {
  return Math.max(REFETCH_SETTLE_MS, lastFetchAt + REFETCH_INTERVAL_MS - now);
}

/** So many files that have no place stand there at once, the rest is one press away. */
const MOST = 8;

const CHOSEN: Record<NonNullable<RepositoryLink['commit']>['chosen'], string> = {
  'latest-turn-end': 'where the last answer ended',
  'session-start': 'where the session began, because no later one was seen',
};

const UNAVAILABLE: Record<NonNullable<RepositoryLink['unavailable']>, string> = {
  'over-bound': 'This repository is too large for the map.',
  busy: 'Another map is being built. Try again in a moment.',
  'repository-unsupported':
    'Salidium cannot read this repository safely, for example because it shares its Git objects with another one.',
};

/** Why there is no map of a repository that may be read. */
function whyNot({ status, unavailable }: RepositoryLink): string | undefined {
  if (status === 'no-revision')
    return 'Salidium saw no Git commit during this session, so it does not know which files to read.';
  if (status === 'revision-gone')
    return 'The Git commits that Salidium saw during this session are no longer in this repository.';
  return unavailable ? UNAVAILABLE[unavailable] : undefined;
}

/** What the person decided about one repository, until the daemon has answered. */
export interface Allowing {
  root: string;
  error?: string;
}

/** Where the changed files of a session belong, what they import and what imports them. */
export function WhereItSits({
  links,
  again,
  allow,
  allowing,
}: {
  links: ExecutionLinks;
  again: () => void;
  allow?: (root: string) => void;
  allowing?: Allowing;
}) {
  if (links.files.length === 0)
    return (
      <section>
        <p>This session changed no files, so there is nothing to map.</p>
      </section>
    );
  const mapped = links.repositories.filter((one) => one.status === 'mapped');
  const others = links.repositories.filter((one) => one.status !== 'mapped');
  const filesOf = (status: FileLink['status'], root?: string) =>
    links.files.filter(
      (file) => file.status === status && (root === undefined || file.repository === root),
    );
  const outside = filesOf('outside-repository');
  const scratch = outside.filter(({ path }) => isNoisePath(path));
  const older = links.filesTotal - links.files.length - links.filesOmitted;
  return (
    <>
      {mapped.map((repository) => (
        <Mapped
          key={repository.root}
          repository={repository}
          modules={links.modules.filter((one) => one.repository === repository.root)}
          files={filesOf('linked', repository.root)}
        />
      ))}
      {others.map((repository) => {
        const { root, status } = repository;
        return (
          <section key={root} aria-label={`Repository ${root}`}>
            <h3 className="is-place">
              <Path path={shortHome(root)} />
            </h3>
            {status === 'not-opted-in' ? (
              <RepoAccessCard
                root={root}
                allow={allow}
                allowing={allowing?.root === root ? allowing : undefined}
              />
            ) : (
              <p>{whyNot(repository)}</p>
            )}
            {repository.unavailable === 'busy' && (
              <button type="button" className="sp-btn" onClick={again}>
                {NAMES.tryAgain}
              </button>
            )}
            <Files list={filesOf('repository-not-mapped', root)} title="Changed Files" />
          </section>
        );
      })}
      <Unplaced
        title="Not In Commit"
        note="Added after it, or never committed. Salidium does not guess by the name of a file."
        files={filesOf('not-in-map')}
      />
      <Unplaced
        title="Repository Not Known"
        note="It was not recorded for these files, as in sessions from before Salidium was connected."
        files={filesOf('repository-unknown')}
      />
      <Unplaced title="Outside Git" files={outside.filter(({ path }) => !isNoisePath(path))} />
      {scratch.length > 0 && (
        <section aria-label="Scratch and memory files">
          <Fold
            className="sp-others"
            summary={`${say.many(scratch.length, 'file')} for scratch or memory, outside a Git repository`}
          >
            <Files list={scratch} />
          </Fold>
        </section>
      )}
      <section aria-label="About this map" className="sp-notes">
        {links.mapElementsWithheld > 0 && (
          <p className="sp-note">Some names are left out, because they look like secrets.</p>
        )}
        {older > 0 && (
          <p className="sp-note">{say.many(older, 'file')} that changed earlier are not here.</p>
        )}
        {links.filesOmitted > 0 && (
          <p className="sp-note">
            {say.many(links.filesOmitted, 'file')} left out, because the path cannot be shown.
          </p>
        )}
        {mapped.length > 0 && (
          <p className="sp-note">
            Salidium reads the committed files, and of those not committed yet only the ones that
            this session changed. It follows imports in JavaScript, TypeScript, Python and Go, lists
            Rust and Swift files without following their imports, and places C# files by their
            assembly. That a file is a test is taken from its name or its folder.
          </p>
        )}
      </section>
    </>
  );
}

/** Paths alone. The first ones stand there, the rest is one press away. */
function Files({ list, title }: { list: FileLink[]; title?: string }) {
  if (list.length === 0) return null;
  return (
    <>
      {title && <p className="sp-label">{title}</p>}
      <Some list={list} most={MOST} more={(n) => say.andMore(n, 'file')}>
        {(some) => (
          <ul className="sp-links">
            {some.map(({ path, relativePath }) => (
              <li key={path}>
                <Path path={relativePath ?? shortHome(path)} />
              </li>
            ))}
          </ul>
        )}
      </Some>
    </>
  );
}

function Unplaced({ title, note, files }: { title: string; note?: string; files: FileLink[] }) {
  if (files.length === 0) return null;
  return (
    <Section title={title}>
      {note && <p className="sp-note">{note}</p>}
      <Files list={files} />
    </Section>
  );
}

function Mapped({
  repository: { root, commit, mapComplete },
  modules,
  files,
}: {
  repository: RepositoryLink;
  modules: ModuleLink[];
  files: FileLink[];
}) {
  const placed = new Set(modules.flatMap((one) => one.changedFiles));
  const isIn = (paths: readonly string[]) => (file: FileLink) =>
    file.relativePath !== null && paths.includes(file.relativePath);
  const loose = files.filter(
    ({ relativePath }) => relativePath !== null && !placed.has(relativePath),
  );
  return (
    <section aria-label={`Repository ${root}`}>
      <h3 className="is-place">
        <Path path={shortHome(root)} />
      </h3>
      {commit && (
        <p className="sp-note">
          Read at commit <code title={commit.id}>{commit.id.slice(0, 7)}</code>,{' '}
          {CHOSEN[commit.chosen]}.
        </p>
      )}
      {mapComplete === false && (
        <p className="sp-note">
          The map stopped at its size limit, so a link that is missing here may still exist.
        </p>
      )}
      {modules.map((one) => (
        <div key={one.module.id} className="sp-module">
          <h4>{one.module.name ?? one.module.manifest}</h4>
          {one.module.name && (
            <p className="sp-note">
              <code>
                <Soft text={one.module.manifest} />
              </code>
            </p>
          )}
          <Changed files={files.filter(isIn(one.changedFiles))} />
          <Dependents module={one} />
        </div>
      ))}
      {loose.length > 0 && (
        <div className="sp-module">
          <h4>No Module</h4>
          <p className="sp-note">No package.json or similar file covers these files.</p>
          <Changed files={loose} />
        </div>
      )}
    </section>
  );
}

/** Modules that declare a dependency on this one, so a change here can reach them. */
function Dependents({
  module: { dependents, dependentsTotal: total, dependentsTruncated },
}: {
  module: ModuleLink;
}) {
  if (total === 0) return <p className="sp-note">No other module depends on this one.</p>;
  return (
    <Fold
      className="sp-others"
      summary={total === 1 ? '1 module depends on this one' : `${total} modules depend on this one`}
    >
      <ul className="sp-links">
        {dependents.map(({ edge, module, rule }) => (
          <li key={edge}>
            {module.name ?? module.manifest}
            <span className="sp-note">
              <code>
                <Soft text={module.manifest} />
              </code>
              , by its {rule.replace(/ on an? \w+ in this tree$/, '')}
            </span>
          </li>
        ))}
      </ul>
      {dependentsTruncated && (
        <p className="sp-note">{total - dependents.length} more are not shown.</p>
      )}
    </Fold>
  );
}

const Changed = ({ files }: { files: FileLink[] }) => (
  <Recorded className="sp-ledger">
    {files.map((file) => (
      <ChangedFile key={file.path} file={file} />
    ))}
  </Recorded>
);

const FROM: ReadonlyArray<[Neighbour['nodeKind'], string]> = [
  ['module', 'Modules'],
  ['external-package', 'Packages'],
  ['builtin', 'Built In'],
];

/** A changed file. Closed, it says how many files it is linked to. */
function ChangedFile({ file }: { file: FileLink }) {
  const { neighbours, neighboursTotal: total, worktree, role } = file;
  const filesOf = (direction: Neighbour['direction']) =>
    neighbours.filter((one) => one.direction === direction && one.nodeKind === 'file');
  const [imports, importers] = [filesOf('imports'), filesOf('imported-by')];
  const linked = file.neighboursTruncated
    ? `${total} links`
    : [
        imports.length > 0 && `imports ${say.many(imports.length, 'file')}`,
        importers.length > 0 && `imported by ${say.many(importers.length, 'file')}`,
      ]
        .filter(Boolean)
        .join(', ');
  return (
    <Fold
      className="sp-file"
      summary={
        <>
          <Path path={file.relativePath ?? file.path} />
          <span className="sp-note">
            {linked || 'no links to other files found'}
            {role && ', probably a test'}
          </span>
        </>
      }
    >
      {worktree && worktree !== file.repository && (
        <p className="sp-note">
          In the worktree{' '}
          <code>
            <Soft text={shortHome(worktree)} />
          </code>
        </p>
      )}
      {role && <p className="sp-note">Probably a test: {role.rule}</p>}
      <Neighbours title="Imports" list={imports} />
      <Neighbours title="Imported By" list={importers} />
      {FROM.map(([kind, title]) => {
        const names = neighbours.filter((one) => one.nodeKind === kind);
        return (
          names.length > 0 && (
            <p key={kind} className="sp-label">
              {title}: <Soft text={names.map((one) => one.name ?? one.node).join(', ')} />
            </p>
          )
        );
      })}
      {total === 0 && <p className="sp-note">No import that leads to or from it was found.</p>}
      {file.neighboursTruncated && (
        <p className="sp-note">{total - neighbours.length} more are not shown.</p>
      )}
    </Fold>
  );
}

const KIND: Partial<Record<Neighbour['kind'], string>> = {
  'imports-type': 'types only',
  're-exports': 're-exported',
  'imports-dynamic': 'dynamic import',
  requires: 'by require',
};

/** By what an import was followed to its file. Another rule is printed as the map names it. */
const BY: ReadonlyArray<[RegExp, string]> = [
  [/^exact$/, 'by its path'],
  [/^probe$/, 'by its shortened path'],
  [/^ts-extension$/, 'by its JavaScript path'],
  [/^exports:/, 'by the exports in package.json'],
  [/^imports:/, 'by the imports in package.json'],
  [/^main$/, 'by main in package.json'],
  [/^tsconfig-paths$/, 'by the paths in tsconfig.json'],
  [/^python-/, 'as a Python module'],
  [/^go-/, 'as part of a Go package'],
  [/^rust-/, 'as a Rust module'],
  [/^cargo-/, 'as a crate of this repository'],
  [/^swift-/, 'as part of a Swift module'],
];

function followed(rule: string): string {
  const [named = rule, isLive] = rule.split(' (working-tree)');
  const by = BY.find(([known]) => known.test(named))?.[1] ?? named;
  return isLive === undefined ? by : `${by}, not committed yet`;
}

function Neighbours({ title, list }: { title: string; list: Neighbour[] }) {
  if (list.length === 0) return null;
  return (
    <>
      <p className="sp-label">{title}</p>
      <ul className="sp-links">
        {list.map(({ edge, path, name, node, changed, role, kind, evidence, rule }) => (
          <li key={edge}>
            <Path path={path ?? name ?? node} />
            <span className="sp-note">
              {[
                changed && 'also changed',
                role && 'probably a test',
                KIND[kind],
                evidence[0]?.line && `line ${evidence[0].line}`,
                followed(rule),
              ]
                .filter(Boolean)
                .join(', ')}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
