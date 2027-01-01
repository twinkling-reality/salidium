import { type KeyboardEvent, useCallback, useState } from 'react';
import type { ExplorerDrawerTab } from '../../store/explorerNavStore.ts';
import { BrandMark } from '../Brand.tsx';
import { useDismiss } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { AddProject } from './AddProject.tsx';
import type { Project } from './useProject.ts';
import { zoneText } from './zoneChoice.tsx';

export const VIEWS: ReadonlyArray<readonly [view: ExplorerDrawerTab | null, name: string]> = [
  [null, 'Map'],
  ['edits', 'Edits'],
  ['health', 'Health'],
  ['history', 'History'],
  ['compare', 'Compare'],
];
const idOf = (view: ExplorerDrawerTab | null) => `view-${view ?? 'map'}`;

/** The name of the project, and behind it all others with the form for one more. */
function Name({ project, name }: { project: Project; name: string }) {
  const { repos, repo, select } = project;
  const [open, setOpen] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    setIsAdding(false);
  }, []);
  const root = useDismiss(open, close);
  return (
    <div className="ex-name" ref={root}>
      <h1 className="sp-hero-title ex-hero-title" id="session">
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="explorer-repo-select"
          onClick={() => (open ? close() : setOpen(true))}
        >
          {name}
          <Icon name={open ? 'up' : 'down'} />
        </button>
      </h1>
      <div
        className="sp-pop ex-projects"
        role="dialog"
        aria-label="Projects"
        data-testid="explorer-repo-popover"
        hidden={!open}
      >
        {isAdding ? (
          <AddProject project={project} onAdded={close} />
        ) : (
          <div className="sp-pop-acts">
            {repos.map((one) => (
              <button
                key={one.repoId}
                type="button"
                data-testid={`explorer-repo-option-${one.repoId}`}
                title={zoneText(one)}
                aria-current={one.repoId === repo?.repoId || undefined}
                onClick={() => {
                  close();
                  select(one.repoId);
                }}
              >
                {one.displayName}
              </button>
            ))}
            <button
              type="button"
              className="ex-add-press"
              data-testid="explorer-toggle-register"
              onClick={() => setIsAdding(true)}
            >
              Add Project
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const STEPS: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowLeft: -1 };

/** The head in the middle, as on the page of a session: the mark, the name, and what can be seen of it. */
export function ProjectHead({ project, name }: { project: Project; name: string }) {
  const { repo, view, openView, isLoading, overview } = project;
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const by = STEPS[event.key];
    if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const at = VIEWS.findIndex(([one]) => one === view);
    const to = (at + by + VIEWS.length) % VIEWS.length;
    openView(VIEWS[to]?.[0] ?? null);
    event.currentTarget.querySelectorAll('button')[to]?.focus();
  };
  return (
    <header className={`sp-hero ex-hero ${isLoading && !overview ? 'is-working' : ''}`.trim()}>
      <BrandMark size={34} className="sp-hero-mark" decorative />
      <Name project={project} name={name} />
      {repo && (
        <div className="ex-views" role="tablist" aria-label="Views" onKeyDown={onKeyDown}>
          {VIEWS.map(([one, label]) => (
            <button
              key={label}
              type="button"
              role="tab"
              id={idOf(one)}
              aria-selected={one === view}
              aria-controls="view"
              tabIndex={one === view ? 0 : -1}
              data-testid={one ? `review-sub-${one}` : 'explorer-tab-overview'}
              onClick={() => openView(one)}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </header>
  );
}

export const viewId = idOf;
