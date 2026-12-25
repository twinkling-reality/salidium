export function relativeTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  return `${d}d ago`;
}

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

/**
 * Cleans raw session titles or prompts that begin with client XML/HTML wrapper tags
 * (for example Claude Desktop's `<pasted_content id="4c51">` or `<system-reminder>`).
 * Returns a readable human title or a quiet repository-based fallback when nothing
 * human-readable remains.
 */
export function cleanSessionTitle(
  raw: string | undefined,
  fallbackCwd?: string,
  fallbackId?: string,
): string {
  const cleaned = (raw ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length > 0) return cleaned;
  const repo = fallbackCwd ? basename(fallbackCwd) : '';
  if (repo) return `${repo} session`;
  if (fallbackId) return `Session ${fallbackId.slice(0, 8)}`;
  return 'Untitled session';
}
