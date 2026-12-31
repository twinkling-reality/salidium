const CODEX_AUTOMATIC = 'Codex CLI default (not pinned)';

/** Translate the daemon's exact routing label into language meant for the interface. */
export function modelName(model: string | null | undefined): string {
  return model === CODEX_AUTOMATIC ? 'Automatic' : (model ?? 'Unavailable');
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** The name that a model is known by. An id of another form stands as it is. */
export function knownAs(id: string): string {
  const [, claude = '', major = '', minor] =
    /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id) ?? [];
  if (claude) return `Claude ${capital(claude)} ${minor ? `${major}.${minor}` : major}`;
  const [, version = '', gpt] = /^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?$/.exec(id) ?? [];
  if (version) return `GPT-${version}${gpt ? ` ${capital(gpt)}` : ''}`;
  return id;
}
