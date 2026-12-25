const SYNTHETIC_OR_PLACEHOLDER_MODEL = /^(?:<[^>]+>|synthetic|unknown|none|null|undefined|n\/a)$/i;

/** The directories a system clears by itself, up to where one program's files begin. */
const TEMP_ROOT_PATTERNS: ReadonlyArray<RegExp> = [
  /^\/(?:private\/)?tmp(?:\/|$)/i,
  /^\/(?:private\/)?var\/folders(?:\/[^/]+\/[^/]+\/T)?(?:\/|$)/i,
  /^[A-Za-z]:\/(?:Users\/[^/]+\/AppData\/Local\/Temp|Windows\/Temp)(?:\/|$)/i,
];

const NOISE_PATH_PATTERNS: ReadonlyArray<RegExp> = [
  /\/\.claude\/projects\/[^/]+\/memory(?:\/|$)/i,
  /\/\.claude\/(?:plans|todos)(?:\/|$)/i,
  /\/\.claude\/projects\/[^/]+\/(?:subagents|tool-results)(?:\/|$)/i,
  /\/\.codex\/sessions(?:\/|$)/i,
  /\/\.gemini\/antigravity\/brain(?:\/|$)/i,
];

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}

/**
 * Filters raw sentinel model placeholders (for example `<synthetic>` or `unknown`)
 * so internal harness markers never leak into the masthead, sidebar, or overview.
 */
export function cleanModelLabel(model: string | null | undefined): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (SYNTHETIC_OR_PLACEHOLDER_MODEL.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Identifies ephemeral scratch paths (`/private/tmp`, `/tmp`, `/var/folders`) and agent
 * memory/plan directories (`~/.claude/projects/.../memory`) that should not pollute
 * repository coverage counts or masthead workspace identity.
 *
 * `root` is where the session worked. When that is itself a directory below a temporary one, such
 * as a clone in `/tmp/fix`, the files in it are the work and not scratch.
 */
export function isNoisePath(path: string | null | undefined, root?: string): boolean {
  if (!path) return false;
  const normalized = normalizePath(path.trim());
  if (!normalized) return false;
  if (NOISE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  return (
    TEMP_ROOT_PATTERNS.some((pattern) => pattern.test(normalized)) &&
    !isInsideTempRoot(normalized, root)
  );
}

function isInsideTempRoot(path: string, root: string | undefined): boolean {
  // macOS reaches one directory as both `/tmp` and `/private/tmp`.
  const plain = (value: string) =>
    normalizePath(value.trim())
      .replace(/^\/private(?=\/(?:tmp|var)\/)/i, '')
      .replace(/\/+$/, '');
  const base = plain(root ?? '');
  const below = TEMP_ROOT_PATTERNS.some((pattern) => {
    const prefix = pattern.exec(base)?.[0];
    return prefix !== undefined && base.length > prefix.length;
  });
  return below && plain(path).startsWith(`${base}/`);
}
