import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useDismiss } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import type { ExplorerFraming, ExplorerLearnMode } from './explorerPrefs.ts';
import type { Project } from './useProject.ts';
import { zoneText } from './zoneChoice.tsx';

const MODES: ReadonlyArray<readonly [ExplorerLearnMode, string]> = [
  ['diagram', 'Map'],
  ['reading', 'Reading'],
  ['guided', 'Walkthrough'],
];
const FRAMINGS: ReadonlyArray<readonly [ExplorerFraming, string]> = [
  ['plain', 'Short'],
  ['code', 'Whole Path'],
];

/** One of a few, side by side. */
function Choice<T extends string>({
  name,
  value,
  options,
  testId,
  choose,
}: {
  name: string;
  value: T;
  options: ReadonlyArray<readonly [value: T, label: string]>;
  testId: string;
  choose: (value: T) => void;
}) {
  return (
    <fieldset className="ex-choice">
      <legend>{name}</legend>
      <div>
        {options.map(([one, label]) => (
          <button
            key={one}
            type="button"
            aria-pressed={one === value}
            data-testid={`${testId}-${one}`}
            onClick={() => choose(one)}
          >
            {label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

/** How well the index knows the code. */
export function indexText({
  preciseStatus,
  compilerBacked,
  compilerBuildComplete,
  compilerOpenSites,
}: NonNullable<Project['repo']>): string {
  if (preciseStatus === 'building') return 'Being made';
  if (!compilerBacked) return 'By name only';
  const open = compilerOpenSites ?? 0;
  const known = compilerBuildComplete ? 'By the compiler' : 'By the compiler, in parts';
  return open > 0 ? `${known}, ${open} calls unsure` : known;
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** What is needed now and then: how the project is shown, and what is known of it as a whole. */
export function ProjectMenu({ project }: { project: Project }) {
  const { repo, prefs, prefer, openView, siblings, linked, link, isIndexing, makeIndex } = project;
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const root = useDismiss(open, close);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) box.current?.focus({ preventScroll: true });
  }, [open]);
  if (!repo) return null;
  const { preciseStatus: status, preciseNotes: notes = [], compilerBacked } = repo;
  const mayIndex = !compilerBacked && status !== 'building' && status !== 'unavailable';
  return (
    <div className="sp-details" ref={root}>
      <button
        type="button"
        className="sp-icon"
        aria-label={NAMES.details}
        title={NAMES.details}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="explorer-personalize-btn"
        onClick={() => setOpen((was) => !was)}
      >
        <Icon name="more" />
      </button>
      <div
        className="sp-pop ex-pop"
        role="dialog"
        aria-label={NAMES.details}
        tabIndex={-1}
        ref={box}
        hidden={!open}
        data-testid="explorer-personalize-popover"
      >
        <Choice
          name="Show As"
          value={prefs.learnMode}
          options={MODES}
          testId="customize-mode"
          choose={(learnMode) => {
            openView(null);
            prefer({ learnMode });
          }}
        />
        <Choice
          name="Names"
          value={prefs.framing === 'plain' ? 'plain' : 'code'}
          options={FRAMINGS}
          testId="customize-lang"
          choose={(framing) => prefer({ framing, referenceTech: '' })}
        />
        <label className="ex-check">
          <input
            type="checkbox"
            checked={prefs.showMetrics}
            data-testid="customize-metrics-toggle"
            onChange={(event) => prefer({ showMetrics: event.target.checked })}
          />
          Technical Metrics
        </label>
        <dl>
          <Fact name="Commit">
            <code>{repo.commit ? repo.commit.slice(0, 7) : 'none'}</code>
          </Fact>
          <Fact name="Zone">{zoneText(repo)}</Fact>
          <Fact name="Index">
            {indexText(repo)}
            {status !== 'building' &&
              notes.map((one) => (
                <p key={one} className="sp-note" data-testid="explorer-index-note">
                  {one}
                </p>
              ))}
          </Fact>
        </dl>
        {mayIndex && (
          <button
            type="button"
            className="sp-press"
            aria-disabled={isIndexing || undefined}
            data-testid="explorer-upgrade-precise-btn"
            onClick={() => !isIndexing && void makeIndex()}
          >
            {isIndexing ? 'Indexing…' : status === 'failed' ? 'Index Again' : 'Index With Compiler'}
          </button>
        )}
        {siblings.length > 0 && (
          <fieldset className="ex-linked">
            <legend>Shown Together With</legend>
            {siblings.map(({ repoId, displayName }) => (
              <label key={repoId} className="ex-check">
                <input
                  type="checkbox"
                  checked={linked.includes(repoId)}
                  onChange={(event) =>
                    link(
                      event.target.checked
                        ? [...linked, repoId]
                        : linked.filter((one) => one !== repoId),
                    )
                  }
                />
                {displayName}
              </label>
            ))}
          </fieldset>
        )}
      </div>
    </div>
  );
}
