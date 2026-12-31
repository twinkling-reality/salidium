/**
 * The version of the rules that decide what a stored copy of a repository holds: which files are
 * left out (`exclude.ts`, `sensitive.ts`) and what is hidden in the others (`redact.ts`,
 * `redact-numbers.ts`). Raise it with every change that makes one of them hide, show or leave out
 * something else. A copy, an index or a set of compiler facts made under another version is not
 * used and is made anew.
 */
export const SNAPSHOT_RULES_VERSION = '2026-12-30.1';
