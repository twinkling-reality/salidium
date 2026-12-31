/**
 * Home-relative every path *inside* a line of shell, not just one at its head.
 *
 * A home prefix repeated in a 300 px column is most of the column: `rm -rf /Users/someone/dev/sample-app/.cache-tool` wraps
 * over three lines and breaks mid-word, while the `~` form fits on one. It is the same
 * substitution the pages and the file lists already make, so `~` means the same thing
 * everywhere it appears.
 */
export function shortHome(text: string): string {
  return text
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s'"]+/g, '~')
    .replace(/\/(?:Users|home)\/[^/\s'"]+/g, '~');
}

export function basename(path: string): string {
  const normalized = normalizePath(path);
  const i = normalized.lastIndexOf('/');
  return i >= 0 ? normalized.slice(i + 1) : normalized;
}

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}
