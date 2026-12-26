/** Paths as text, because the session may come from another machine: nothing here asks a disk. */

const ABSOLUTE = /^(?:\/|[A-Za-z]:[\\/])/;

/** A session asks about the same few paths again and again, for every file against every run. */
const cleaned = new Map<string, string>();

function clean(path: string): string {
  let out = cleaned.get(path);
  if (out === undefined) {
    if (cleaned.size >= 5000) cleaned.clear();
    out = cleanPath(path);
    cleaned.set(path, out);
  }
  return out;
}

function cleanPath(path: string): string {
  const parts: string[] = [];
  const text = fromAddress(path)
    .replaceAll('\\', '/')
    .replace(/^[a-z](?=:\/)/, (drive) => drive.toUpperCase())
    .replace(/^\/private(?=\/(?:tmp|var)(?:\/|$))/, '');
  const root = /^(?:[A-Za-z]:)?\//.exec(text)?.[0] ?? '';
  for (const part of text.slice(root.length).split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !root) parts.push(part);
  }
  return root + parts.join('/');
}

/** Codex names some folders as an address: `file:///Users/me/my%20shop`. */
function fromAddress(path: string): string {
  if (!path.startsWith('file://')) return path;
  const text = path.replace(/^file:\/\/[^/]*/, '').replace(/^\/(?=[A-Za-z]:)/, '');
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * Whether something took place outside of the project of a session, as far as is known. A folder above
 * that of the session holds the same project. Null: in a folder that nobody can know.
 */
export function isElsewhere(
  { cwd, repoRoot }: { cwd: string; repoRoot?: string },
  folder: string | null | undefined,
): boolean {
  if (!cwd || !folder) return folder === null;
  // On a Mac and on Windows two names that differ only in upper and lower case are one folder.
  const at = folder.toLowerCase();
  const isApart = (place: string) => !isWithinFolder(place, at) && !isWithinFolder(at, place);
  return isApart(cwd.toLowerCase()) && (!repoRoot || isApart(repoRoot.toLowerCase()));
}

/** `target` seen from `base`, or null when that depends on something the text does not say. */
export function resolveFolder(base: string | null | undefined, target: string): string | null {
  const from = base ? clean(base) : '';
  const home = /^(?:[A-Z]:)?\/(?:Users|home)\/[^/]+/.exec(from)?.[0];
  const to = fromAddress(target);
  const named = home ? to.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : to;
  // The shell of Git for Windows calls the drive C: `/c`.
  const text = /^[A-Z]:/.test(from) ? named.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/') : named;
  if (/[$`*?]|^~/.test(text)) return null;
  if (ABSOLUTE.test(text)) return clean(text);
  if (!ABSOLUTE.test(from)) return null;
  return clean(`${from}/${text}`);
}

/** The way from `folder` down to `path`, empty when they are the same, or `path` when it is elsewhere. */
export function pathBelow(folder: string, path: string): string {
  const outer = clean(folder);
  const inner = clean(path);
  if (inner === outer) return '';
  return inner.startsWith(`${outer}/`) ? inner.slice(outer.length + 1) : inner;
}

/**
 * Whether `path` is `folder` or below it. Another checkout that lies below the folder, as an agent's
 * worktrees do, holds its own copy of the code and is not part of it.
 */
export function isWithinFolder(folder: string, path: string): boolean {
  const outer = clean(folder);
  const inner = clean(path);
  if (inner === outer) return true;
  const prefix = outer.endsWith('/') ? outer : `${outer}/`;
  if (!inner.startsWith(prefix)) return false;
  return !/(?:^|\/)(?:\.claude\/worktrees|\.worktrees)\/[^/]+(?:\/|$)/.test(
    inner.slice(prefix.length),
  );
}
