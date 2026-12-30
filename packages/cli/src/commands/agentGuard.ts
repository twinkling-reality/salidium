/**
 * `salidium hook run claude-code|codex`: what the guardrail of `salidium hook install` starts before
 * a coding agent changes a file.
 *
 * It reads the edit that the agent is about to make from stdin, puts it over the files in the folder
 * in memory, and ends with `GATE_FIRED` when the edit itself breaks a rule, brings a serious data
 * flow, or has the risk that the guardrail was installed with. What was wrong before the edit does
 * not count, or the agent could not repair it one file after the other.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  analyzeBoundaryDataflow,
  analyzeChangeReview,
  evaluateProposedPatch,
  notReadText,
  REPO_INVARIANTS_PATH,
  workingTreeTop,
} from '@salidium/engine';
import { excludeReason, overlaySensitiveEntry, scrubText } from '@salidium/views';
import { collectScrubRoots, loadRepoContext } from './engineRuntime.ts';
import type { AgentGuardrailTarget } from './hookInstall.ts';
import { GATE_FIRED, type HookRunOptions, readStdin, rulesFor } from './hookRun.ts';
import { salidiumHome } from './shared.ts';

/** The agent goes on, and shows the person what is on stderr. */
const NOT_CHECKED = 1;
const MAX_EDIT_BYTES = 16 * 1024 * 1024;
/** The same limit as for a file in a patch. */
const MAX_FILE_BYTES = 1024 * 1024;

/** A file as it is after the edit, or `null` when the edit deletes it. */
type Proposed = ReadonlyMap<string, string | null>;

const text = (value: unknown): string => {
  if (typeof value !== 'string')
    throw new Error('the agent names the edit in a form it does not know');
  return value;
};

function onDisk(path: string): string {
  if (!existsSync(path)) throw new Error(`${path} is not there`);
  if (statSync(path).size > MAX_FILE_BYTES) throw new Error(`${path} is too large`);
  // Both agents give the edit with plain line ends, and keep the ones of the file.
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
}

/** Write, Edit and MultiEdit of Claude Code. */
function ofClaudeCode(input: Record<string, unknown>, cwd: string): Proposed {
  const path = resolve(cwd, text(input.file_path));
  if (typeof input.content === 'string') return new Map([[path, input.content]]);
  let now = existsSync(path) ? onDisk(path) : '';
  for (const edit of Array.isArray(input.edits) ? input.edits : [input]) {
    const from = text(edit?.old_string);
    const to = text(edit?.new_string);
    if (from === '' && now === '') now = to;
    else if (from === '' || !now.includes(from))
      throw new Error(`the text to replace is not in ${path}`);
    else now = edit.replace_all === true ? now.split(from).join(to) : now.replace(from, () => to);
  }
  return new Map([[path, now]]);
}

/** Where `lines` are in `all`, from `start` on. Codex also takes them with other spaces around. */
function find(all: readonly string[], lines: readonly string[], start: number): number {
  for (const same of [(s: string) => s, (s: string) => s.trimEnd(), (s: string) => s.trim()]) {
    for (let at = start; at + lines.length <= all.length; at++)
      if (lines.every((line, i) => same(all[at + i] as string) === same(line))) return at;
  }
  return -1;
}

/** `apply_patch` of Codex. */
function ofCodex(input: Record<string, unknown>, cwd: string): Proposed {
  const files = new Map<string, string | null>();
  const lines = text(input.command ?? input.patch)
    .replace(/\r\n/g, '\n')
    .split('\n');
  let i = lines.findIndex((line) => line.trim() === '*** Begin Patch') + 1;
  if (i === 0) throw new Error('the agent names the edit in a form it does not know');
  while (i < lines.length && lines[i]?.trim() !== '*** End Patch') {
    const [, verb, name = ''] =
      /^\*\*\* (Add|Delete|Update) File: (.*\S)/.exec(lines[i++] as string) ?? [];
    if (!verb) continue;
    const path = resolve(cwd, name);
    const body: string[] = [];
    const moved = /^\*\*\* Move to: (.*\S)/.exec(lines[i] ?? '')?.[1];
    if (moved) i++;
    for (; i < lines.length && !/^\*\*\* (?!End of File)/.test(lines[i] as string); i++)
      body.push(lines[i] as string);
    if (verb === 'Delete') files.set(path, null);
    else if (verb === 'Add')
      files.set(path, body.map((line) => `${line.replace(/^\+/, '')}\n`).join(''));
    else {
      const next = updated(files.get(path) ?? onDisk(path), body, path);
      if (moved) files.set(path, null);
      files.set(moved ? resolve(cwd, moved) : path, next);
    }
  }
  return files;
}

function updated(before: string, body: readonly string[], path: string): string {
  const all = before.split('\n');
  if (all.at(-1) === '') all.pop();
  let at = 0;
  for (let i = 0; i < body.length; ) {
    const context = /^@@ (.+)/.exec(body[i] as string)?.[1];
    if (/^@@/.test(body[i] as string)) i++;
    if (context !== undefined) at = find(all, [context], at) + 1;
    if (context !== undefined && at === 0) throw new Error(`the patch does not fit ${path}`);
    const from: string[] = [];
    const to: string[] = [];
    for (; i < body.length && !/^@@/.test(body[i] as string); i++) {
      const line = body[i] as string;
      if (line.startsWith('***')) continue;
      if (!line.startsWith('+')) from.push(line.slice(1));
      if (!line.startsWith('-')) to.push(line.slice(1));
    }
    // Lines without anything around them go to the end.
    let found = from.length === 0 ? all.length : find(all, from, at);
    if (found < 0 && from.at(-1) === '') {
      from.pop();
      if (to.at(-1) === '') to.pop();
      found = find(all, from, at);
    }
    if (found < 0) throw new Error(`the patch does not fit ${path}`);
    all.splice(found, from.length, ...to);
    at = found + to.length;
  }
  return `${all.join('\n')}\n`;
}

/** The path without links in its folders, also when the last ones are not there yet. */
function real(path: string): string {
  let there = dirname(path);
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  return join(realpathSync(there), relative(there, dirname(path)), basename(path));
}

/** A unified diff that puts `after` in the place of all lines of `before`. */
function wholeFile(path: string, before: string | undefined, after: string | null): string {
  const rows = (value: string) => value.replace(/\n$/, '').split('\n');
  const old = before === undefined || before === '' ? [] : rows(before);
  const now = after === null || after === '' ? [] : rows(after);
  return [
    `--- ${before === undefined ? '/dev/null' : `a/${path}`}`,
    `+++ ${after === null ? '/dev/null' : `b/${path}`}`,
    `@@ -${old.length ? 1 : 0},${old.length} +${now.length ? 1 : 0},${now.length} @@`,
    ...old.map((line) => `-${line}`),
    ...now.map((line) => `+${line}`),
    '',
  ].join('\n');
}

/** What is in `after` more often than in `before`, by its words without the line numbers. */
function added<T>(before: readonly T[], after: readonly T[], words: (item: T) => string): T[] {
  const left = new Map<string, number>();
  const key = (item: T) => words(item).replace(/:\d+(-\d+)?/g, '');
  for (const item of before) left.set(key(item), (left.get(key(item)) ?? 0) + 1);
  return after.filter((item) => {
    const count = left.get(key(item)) ?? 0;
    left.set(key(item), count - 1);
    return count <= 0;
  });
}

/** The reasons to stop the edit in this repository, a line each. */
async function judge(
  repoRoot: string,
  files: Proposed,
  home: string,
  failOnRisk: 'medium' | 'high' | null,
  notes: string[],
): Promise<string[]> {
  const ctx = await loadRepoContext(repoRoot, home, { includeWorkingTree: true });
  try {
    const now = ctx.activeSnapshot;
    const patch = [...files]
      .filter(([path, after]) => after !== null || now.read(path))
      .map(([path, after]) => wholeFile(path, now.read(path)?.text, after))
      .join('');
    if (patch === '') return [];
    const rules = rulesFor(repoRoot, now);
    if (rules.why) notes.push(rules.why);
    const invariants = rules.extra ? { invariants: rules.extra } : {};
    const { review, reasons } = evaluateProposedPatch({
      sourceId: ctx.sourceId,
      patch,
      baseSnapshot: ctx.baseSnapshot,
      workingTree: ctx.overlay,
      baseSymbols: ctx.symbols,
      ...invariants,
    });
    if (!review) throw new Error(reasons.join(' '));
    if (files.has(REPO_INVARIANTS_PATH)) {
      const { rulesChange } = review.invariantReport ?? {};
      if (rulesChange) notes.push(rulesChange.text);
      for (const edit of review.notRead)
        if (edit.path === REPO_INVARIANTS_PATH) notes.push(`${notReadText(edit)}.`);
    }

    const broken = review.invariantReport?.violations ?? [];
    const before =
      broken.length === 0
        ? []
        : (analyzeChangeReview({
            sourceId: ctx.sourceId,
            baseSnapshot: now,
            afterSnapshot: now,
            baseSymbols: ctx.symbols,
            afterSymbols: ctx.symbols,
            baseLinks: ctx.sourceLinks,
            afterLinks: ctx.sourceLinks,
            ...invariants,
          }).invariantReport?.violations ?? []);
    const flows = (review.dataflowFindings ?? []).filter((flow) => flow.severity === 'high');
    const flowsBefore =
      flows.length === 0
        ? []
        : analyzeBoundaryDataflow({
            sourceId: ctx.sourceId,
            snapshot: now,
            symbols: ctx.symbols,
            targetPaths: [...files.keys()],
            maxFindings: 500,
          }).findings;
    const { riskLevel, riskReasons } = review.summary;
    return [
      ...added(before, broken, (v) => `${v.ruleId} ${v.message} ${v.evidence[0]?.path}`).map(
        (v) => `[${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}`,
      ),
      ...added(flowsBefore, flows, (f) => `${f.sinkKind} ${f.sourceKind} ${f.path}`).map(
        (f) => `${f.title} (${f.path}:${f.sinkLoc.startLine})`,
      ),
      ...(failOnRisk !== null && (riskLevel === 'high' || riskLevel === failOnRisk)
        ? [
            `The risk of this edit is ${riskLevel}${riskReasons.map((r, i) => `${i === 0 ? ': ' : ', '}${r}`).join('')}.`,
          ]
        : []),
    ];
  } finally {
    ctx.dispose();
  }
}

export async function runAgentGuard(
  target: AgentGuardrailTarget,
  failOnRisk: 'medium' | 'high' | null,
  options: HookRunOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const roots = collectScrubRoots(home, options.cwd ?? process.cwd());
  const err = options.io?.err ?? ((words: string) => process.stderr.write(words));
  const say = (words: string) => err(`${scrubText(words, roots, 2_000)}\n`);
  try {
    const stdin =
      options.stdin ??
      (await readStdin(MAX_EDIT_BYTES, 'the agent gives it the edit, and it got none'));
    const payload = JSON.parse(stdin) as Record<string, unknown> | null;
    const input = payload?.tool_input;
    if (!payload || !input || typeof input !== 'object') throw new Error('it got no edit');
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : process.cwd();
    roots.push(cwd);
    const proposed = (target === 'codex' ? ofCodex : ofClaudeCode)(
      input as Record<string, unknown>,
      cwd,
    );

    const repos = new Map<string, Map<string, string | null>>();
    for (const [path, after] of proposed) {
      const file = real(path);
      let folder = dirname(file);
      while (!existsSync(folder)) folder = dirname(folder);
      const top = workingTreeTop(folder);
      // Files outside a repository have no rules, and some are never read because of their name.
      if (top === null) continue;
      const name = relative(realpathSync(top), file).split(sep).join('/');
      if (isAbsolute(name) || excludeReason(name) !== null || overlaySensitiveEntry(name)) continue;
      const files = repos.get(top) ?? new Map<string, string | null>();
      repos.set(top, files.set(name, after));
    }
    const notes: string[] = [];
    const reasons: string[] = [];
    for (const [top, files] of repos)
      reasons.push(...(await judge(top, files, home, failOnRisk, notes)));
    if (reasons.length > 0) {
      say('Salidium stopped this edit, because of what it would bring in:');
      for (const reason of reasons.slice(0, 12)) say(`  ${reason}`);
      if (reasons.length > 12) say(`  ... and ${reasons.length - 12} more`);
      return GATE_FIRED;
    }
    for (const note of notes) say(note);
    return notes.length > 0 ? NOT_CHECKED : 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    say(`Salidium did not check this edit: ${reason.replace(/\.$/, '')}.`);
    return NOT_CHECKED;
  }
}
