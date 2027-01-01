import { type FormEvent, useEffect, useId, useState } from 'react';
import { useExplorerNavStore } from '../../store/explorerNavStore.ts';
import type { Project } from './useProject.ts';
import { SharedClientNote, useZoneChoice } from './zoneChoice.tsx';

/** The form that adds a repository from this computer, in the zone that the person chooses. */
export function AddProject({
  project,
  folder = '',
  onAdded,
}: {
  project: Project;
  /** Stands in the field at first. */
  folder?: string;
  onAdded?: () => void;
}) {
  const { add, isAdding, repos } = project;
  const [path, setPath] = useState(folder);
  const [isLocked, setIsLocked] = useState(false);
  const zone = useZoneChoice(path);
  const why = useExplorerNavStore((s) => s.registerError);
  const setWhy = useExplorerNavStore((s) => s.setRegisterError);
  const own = useId();
  // Closing the form takes back what was asked in it.
  useEffect(() => () => setWhy(null), [setWhy]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (isAdding || !(await add({ path, ...zone.chosen, ndaLock: isLocked }))) return;
    setPath('');
    setIsLocked(false);
    zone.reset();
    onAdded?.();
  };
  return (
    <form className="ex-add" data-testid="explorer-register-form" onSubmit={submit}>
      <label htmlFor={`${own}-path`}>Folder</label>
      <input
        id={`${own}-path`}
        type="text"
        className="ex-field is-code"
        value={path}
        placeholder="/path/to/git/repo"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        data-testid="explorer-register-path"
        aria-describedby={why ? `${own}-why` : undefined}
        onChange={(event) => setPath(event.target.value)}
      />
      {zone.select}
      {zone.clientName}
      <label className="ex-check">
        <input
          type="checkbox"
          checked={isLocked}
          onChange={(event) => setIsLocked(event.target.checked)}
        />
        NDA Lock
      </label>
      {why && (
        <p className="ex-bad" role="alert" id={`${own}-why`}>
          {why}
        </p>
      )}
      <SharedClientNote repos={repos} />
      <button
        type="submit"
        className="sp-act"
        data-testid="explorer-register-submit"
        aria-disabled={isAdding || !path.trim() || undefined}
      >
        {isAdding ? 'Reading…' : 'Add Project'}
      </button>
    </form>
  );
}
