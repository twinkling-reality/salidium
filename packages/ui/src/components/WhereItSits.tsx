import type {
  ExecutionLinks,
  FileLink,
  ModuleLink,
  Neighbour,
  RepositoryLink,
} from '@salidium/project-map';
import { useState } from 'react';
import { basename, dirname, shortHome } from '../lib/format.ts';
import { isNoisePath } from '../lib/sessionHygiene.ts';
import { FileLangMark, FileNameLabel } from './FileLangMark.tsx';
import { Icon } from './Icon.tsx';
import { RepoAccessCard, shellWord } from './RepoAccessCard.tsx';

export { shellWord };

/*
 * The body of the Project Map sheet; `WhereItSitsPanel` fetches the document and opens it.
 * Kept free of the store so it renders the same for a test as for the daemon.
 */

/** A refetch waits this long after the change that prompted it, so a burst arrives as one. */
export const REFETCH_SETTLE_MS = 2_000;
/** And never follows the previous fetch sooner than this. */
export const REFETCH_INTERVAL_MS = 15_000;

/** How long to wait before refetching for a change, given when the last fetch started. */
export function refetchDelay(lastFetchAt: number, now: number): number {
  return Math.max(REFETCH_SETTLE_MS, lastFetchAt + REFETCH_INTERVAL_MS - now);
}

const SHORT = 7;
const PENDING_FILE_CAP = 8;

const CHOSEN: Record<NonNullable<RepositoryLink['commit']>['chosen'], string> = {
  'latest-turn-end': 'as of the latest turn end',
  'session-start': 'as of session start; no usable turn-end commit was seen',
};

/** Statuses of files that did not link, in plain words. */
export const FILE_WORDS: Record<
  Exclude<FileLink['status'], 'linked' | 'repository-not-mapped'>,
  string
> = {
  'not-in-map':
    'Added after the mapped commit or never committed. Salidium does not guess matches by filename.',
  'outside-repository': 'Edited outside a Git repository',
  'repository-unknown':
    'Repository was not recorded for these files (for example, imported history).',
};

export const UNLINKED_FILE_WORDS = FILE_WORDS;

export const UNAVAILABLE: Record<NonNullable<RepositoryLink['unavailable']>, string> = {
  'over-bound': 'This repository is larger than the experimental map reads.',
  busy: 'Another map is currently building. Try again in a moment.',
  'repository-unsupported':
    'Salidium cannot read this repository safely (for example, shared Git object directories).',
};

export const REPOSITORY_UNAVAILABLE_WORDS = UNAVAILABLE;

export const COMMIT_CHOSEN_WORDS: Record<NonNullable<RepositoryLink['commit']>['chosen'], string> =
  {
    'latest-turn-end': 'Latest Turn End',
    'session-start': 'Session Start',
  };

export const EDGE_KIND_WORDS: Partial<Record<Neighbour['kind'], string>> = {
  'imports-type': 'Type Import',
  're-exports': 'Re-Export',
  'imports-dynamic': 'Dynamic Import',
  requires: 'Require',
};

export function repositoryWords(repository: RepositoryLink): string {
  switch (repository.status) {
    case 'mapped':
      return '';
    case 'not-opted-in':
      return 'Mapping is not enabled for this repository yet.';
    case 'no-revision':
      return 'Salidium did not observe a Git commit during this session, so it cannot anchor a map.';
    case 'revision-gone':
      return 'The Git commits observed during this session no longer exist in this repository.';
    case 'map-unavailable':
      return repository.unavailable ? UNAVAILABLE[repository.unavailable] : '';
  }
}

export const describeRepositoryStatus = repositoryWords;

/** The Project Map body, kept store-free so tests and daemon render identically. */
export function WhereItSits({
  links,
  widened,
  onWiden,
  onRetry,
  onAllowRepository,
  allowingRepository,
  allowError,
}: {
  links: ExecutionLinks;
  widened: boolean;
  onWiden: () => void;
  onRetry?: () => void;
  onAllowRepository?: (root: string) => void;
  allowingRepository?: string;
  allowError?: string;
}) {
  const [showScratch, setShowScratch] = useState(false);

  const mapped = links.repositories.filter((r) => r.status === 'mapped');
  const unmapped = links.repositories.filter((r) => r.status !== 'mapped');
  const linked = links.files.filter((f) => f.status === 'linked');
  const unlinked = (status: keyof typeof FILE_WORDS) =>
    links.files.filter((f) => f.status === status);

  if (links.files.length === 0) {
    return (
      <div className="where-empty">
        <p className="sheet-empty">This session changed no files, so there is nothing to map.</p>
      </div>
    );
  }

  const outsideAll = unlinked('outside-repository');
  const outsideRepo = outsideAll.filter((f) => !isNoisePath(f.path));
  const outsideNoise = outsideAll.filter((f) => isNoisePath(f.path));

  const anyDependents = links.modules.some((m) => m.dependentsTotal > 0);
  return (
    <div className="where">
      {mapped.map((repository) => (
        <MappedRepository
          key={repository.root}
          repository={repository}
          modules={links.modules.filter((m) => m.repository === repository.root)}
          files={linked.filter((f) => f.repository === repository.root)}
          widened={widened}
        />
      ))}

      {links.modules.length > 0 && (
        <div className="where-widen">
          <button
            type="button"
            className={`btn ${widened ? 'is-on' : ''}`}
            aria-pressed={widened}
            onClick={onWiden}
            disabled={!anyDependents}
            title={
              anyDependents
                ? 'Show the modules that declare a dependency on the ones these files are in'
                : 'No module in this repository declares a dependency on these modules'
            }
          >
            {widened ? 'Hide dependent modules' : 'Show dependent modules'}
          </button>
          {!anyDependents && (
            <span className="rp-caveat">No other module depends on these modules.</span>
          )}
        </div>
      )}

      {unmapped.map((repository) => (
        <UnmappedRepository
          key={repository.root}
          repository={repository}
          files={links.files.filter(
            (f) => f.status === 'repository-not-mapped' && f.repository === repository.root,
          )}
          onRetry={onRetry}
          onAllowRepository={onAllowRepository}
          allowing={allowingRepository === repository.root}
          allowError={allowingRepository === repository.root ? allowError : undefined}
        />
      ))}

      {(['not-in-map', 'repository-unknown'] as const).map((status) => {
        const files = unlinked(status);
        if (files.length === 0) return null;
        return (
          <section key={status} className="where-section" aria-label={FILE_WORDS[status]}>
            <div className="where-section-head">
              <span className="where-section-title">
                {status === 'not-in-map' ? 'Not in mapped commit' : 'Repository unknown'}
              </span>
              <span className="where-section-count num">{files.length}</span>
            </div>
            <p className="where-why">{FILE_WORDS[status]}</p>
            <CompactFileList files={files} />
          </section>
        );
      })}

      {outsideRepo.length > 0 && (
        <section className="where-section" aria-label={FILE_WORDS['outside-repository']}>
          <div className="where-section-head">
            <span className="where-section-title">{FILE_WORDS['outside-repository']}</span>
            <span className="where-section-count num">{outsideRepo.length}</span>
          </div>
          <CompactFileList files={outsideRepo} />
        </section>
      )}

      {outsideNoise.length > 0 && (
        <section className="where-noise" aria-label="Scratch or memory files outside Git">
          <div className="where-noise-bar">
            <span>
              {outsideNoise.length} scratch or memory {outsideNoise.length === 1 ? 'file' : 'files'}{' '}
              outside Git
            </span>
            <button
              type="button"
              className="sheet-text-link"
              onClick={() => setShowScratch((open) => !open)}
              aria-expanded={showScratch}
            >
              {showScratch ? 'Hide' : 'Show'}
            </button>
          </div>
          {showScratch && <CompactFileList files={outsideNoise} />}
        </section>
      )}

      {links.mapElementsWithheld > 0 && (
        <p className="viz-foot">
          Some neighbours or modules are hidden because their names look like secrets.
        </p>
      )}

      {(links.filesTotal > links.files.length || links.filesOmitted > 0) && (
        <p className="viz-foot">
          {links.filesTotal - links.files.length > links.filesOmitted
            ? `${links.filesTotal - links.files.length - links.filesOmitted} older changed files not placed. `
            : ''}
          {links.filesOmitted > 0
            ? `${links.filesOmitted} changed ${links.filesOmitted === 1 ? 'path' : 'paths'} omitted.`
            : ''}
        </p>
      )}

      {mapped.length > 0 && (
        <footer className="where-foot">
          Observed from the committed Git tree above, never your working tree. Test roles are
          inferred from file names.
        </footer>
      )}
    </div>
  );
}

function CompactFileList({ files }: { files: FileLink[] }) {
  const [expanded, setExpanded] = useState(false);
  const shown =
    expanded || files.length <= PENDING_FILE_CAP ? files : files.slice(0, PENDING_FILE_CAP);
  const remaining = files.length - shown.length;

  return (
    <div className="where-file-list-wrap">
      <ul className="where-file-list">
        {shown.map((f) => {
          const display = f.relativePath ?? shortHome(f.path);
          const name = basename(display);
          const dir = dirname(display);
          return (
            <li key={f.path} className="where-file-item" title={f.path}>
              <FileLangMark path={f.path} />
              <span className="where-file-item-name mono">
                <FileNameLabel name={name} path={f.path} />
              </span>
              {dir && <span className="where-file-item-dir mono">{dir}</span>}
            </li>
          );
        })}
      </ul>
      {remaining > 0 && (
        <button
          type="button"
          className="sheet-text-link where-file-more"
          onClick={() => setExpanded(true)}
        >
          Show {remaining} more {remaining === 1 ? 'file' : 'files'}
        </button>
      )}
    </div>
  );
}

function MappedRepository({
  repository,
  modules,
  files,
  widened,
}: {
  repository: RepositoryLink;
  modules: ModuleLink[];
  files: FileLink[];
  widened: boolean;
}) {
  const commit = repository.commit;
  const inModule = new Set(modules.flatMap((m) => m.changedFiles));
  const loose = files.filter((f) => f.relativePath !== null && !inModule.has(f.relativePath));
  const byPath = new Map<string, FileLink>();
  for (const f of files) if (f.relativePath) byPath.set(f.relativePath, f);
  return (
    <section className="where-repo" aria-label={`Repository ${repository.root}`}>
      <div className="where-repo-banner">
        <div className="where-repo-banner-top">
          <Icon name="folder" />
          <bdi className="mono where-repo-root" title={repository.root}>
            {shortHome(repository.root)}
          </bdi>
          {commit && (
            <span className="where-commit-pill mono" title={commit.id}>
              {commit.id.slice(0, SHORT)}
            </span>
          )}
        </div>
        {commit && <p className="where-repo-banner-sub">{CHOSEN[commit.chosen]} · observed</p>}
      </div>
      {repository.mapComplete === false && (
        <p className="rp-caveat">
          The map stopped at a size bound, so a missing link here means unknown, not none.
        </p>
      )}
      {modules.map((module) => (
        <section key={module.module.id} className="where-module">
          <h3 className="where-module-head">
            <span className="where-module-name">
              {module.module.name ?? module.module.manifest}
            </span>
            <span className="mono where-quiet" title="The manifest that declares this module">
              {module.module.manifest}
            </span>
          </h3>
          <ul className="where-files">
            {module.changedFiles.map((path) => {
              const file = byPath.get(path);
              return file ? <ChangedFileRow key={path} file={file} /> : null;
            })}
          </ul>
          {widened && <Dependents module={module} />}
        </section>
      ))}
      {loose.length > 0 && (
        <section className="where-module">
          <h3 className="where-module-head">
            <span className="where-module-name">In no module</span>
            <span className="where-quiet">no manifest governs these files</span>
          </h3>
          <ul className="where-files">
            {loose.map((file) => (
              <ChangedFileRow key={file.path} file={file} />
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function Dependents({ module }: { module: ModuleLink }) {
  if (module.dependentsTotal === 0)
    return <p className="where-ring2 rp-none">No module in the map depends on this one.</p>;
  return (
    <div className="where-ring2">
      <p className="where-label">Depended on by</p>
      <ul className="where-plain">
        {module.dependents.map((d) => (
          <li key={d.edge}>
            <span>{d.module.name ?? d.module.manifest}</span>{' '}
            <span className="mono where-quiet">{d.module.manifest}</span>{' '}
            <span className="where-rule">{d.rule}</span>
          </li>
        ))}
      </ul>
      {module.dependentsTruncated && (
        <p className="viz-foot">
          {module.dependentsTotal - module.dependents.length} more not shown
        </p>
      )}
    </div>
  );
}

const KIND_WORDS: Partial<Record<Neighbour['kind'], string>> = {
  'imports-type': 'types only',
  're-exports': 're-exports',
  'imports-dynamic': 'dynamic import',
  requires: 'require',
};

function ChangedFileRow({ file }: { file: FileLink }) {
  const imports = file.neighbours.filter((n) => n.direction === 'imports');
  const importers = file.neighbours.filter((n) => n.direction === 'imported-by');
  const files = (list: Neighbour[]) => list.filter((n) => n.nodeKind === 'file');
  const others = imports.filter((n) => n.nodeKind !== 'file');
  return (
    <li className="where-file">
      <p className="where-file-head">
        <span className="where-mark" aria-hidden="true">
          ●
        </span>
        <FileLangMark path={file.path} />
        <bdi className="mono where-file-path" title={file.path}>
          {file.relativePath}
        </bdi>
        {file.role && (
          <span className="rp-derived" title={`Inferred: ${file.role.rule}`}>
            test, inferred
          </span>
        )}
        {file.worktree && file.worktree !== file.repository && (
          <span className="where-quiet" title={file.worktree}>
            in worktree {shortHome(file.worktree)}
          </span>
        )}
      </p>
      {file.neighboursTotal === 0 ? (
        <p className="where-none">
          No mapped imports or importers for this file. Only JavaScript and TypeScript imports are
          resolved; C# files are placed by assembly only.
        </p>
      ) : (
        <div className="where-ring1">
          <NeighbourList label="Imports" items={files(imports)} />
          <NeighbourList label="Imported by" items={files(importers)} />
          {others.length > 0 && (
            <p className="where-packages">
              <span className="where-label">Packages</span>{' '}
              {others.map((n, i) => (
                <span key={n.edge} title={n.rule}>
                  {i > 0 ? ', ' : ''}
                  <span className="mono">{n.name ?? n.node}</span>
                </span>
              ))}
            </p>
          )}
          {file.neighboursTruncated && (
            <p className="viz-foot">
              {file.neighboursTotal - file.neighbours.length} more neighbours not shown
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function NeighbourList({ label, items }: { label: string; items: Neighbour[] }) {
  if (items.length === 0) return null;
  return (
    <div className="where-neighbours">
      <p className="where-label">
        {label} <span className="num">{items.length}</span>
      </p>
      <ul className="where-plain">
        {items.map((n) => (
          <li key={n.edge}>
            <FileLangMark path={n.path ?? n.name ?? n.node} />
            <bdi className="mono" title={n.path ?? n.node}>
              {n.path ?? n.name ?? n.node}
            </bdi>
            {n.changed && <span className="where-changed">also changed</span>}
            {n.role && (
              <span className="rp-derived" title={`Inferred: ${n.role.rule}`}>
                test, inferred
              </span>
            )}
            {KIND_WORDS[n.kind] && <span className="where-quiet">{KIND_WORDS[n.kind]}</span>}
            <span className="where-rule" title="How the import was resolved">
              {n.rule}
              {n.evidence[0]?.line ? `, line ${n.evidence[0].line}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function UnmappedRepository({
  repository,
  files,
  onRetry,
  onAllowRepository,
  allowing,
  allowError,
}: {
  repository: RepositoryLink;
  files: FileLink[];
  onRetry?: () => void;
  onAllowRepository?: (root: string) => void;
  allowing?: boolean;
  allowError?: string;
}) {
  const root = repository.root;
  return (
    <section
      className={`where-repo where-unmapped is-${repository.status}`}
      aria-label={`Repository ${root}`}
    >
      {repository.status === 'not-opted-in' ? (
        <RepoAccessCard
          root={root}
          onAllowRepository={onAllowRepository}
          allowing={allowing}
          allowError={allowError}
        />
      ) : (
        <div className="where-status-card">
          <div className="where-status-top">
            <Icon name="folder" />
            <bdi className="mono where-repo-root" title={root}>
              {shortHome(root)}
            </bdi>
          </div>
          <p className="where-why">{repositoryWords(repository)}</p>
          {repository.status === 'map-unavailable' &&
            repository.unavailable === 'busy' &&
            onRetry && (
              <div className="where-status-actions">
                <button type="button" className="btn" onClick={onRetry}>
                  Try again
                </button>
              </div>
            )}
        </div>
      )}

      {files.length > 0 && (
        <div className="where-section">
          <div className="where-section-head">
            <span className="where-section-title">Files waiting to be mapped</span>
            <span className="where-section-count num">{files.length}</span>
          </div>
          <CompactFileList files={files} />
        </div>
      )}
    </section>
  );
}
