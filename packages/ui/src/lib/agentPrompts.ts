import {
  type FileRow,
  hasBlockingStructuralFindings,
  hasStructuralFindings,
  isUnchecked,
  lineDelta,
  type ReviewGroup,
  type SessionStructuralSummary,
  type SessionView,
  sourceOf,
  type VerificationRow,
} from '@salidium/core';
import { CLI } from './cli.ts';
import { cleanSessionTitle, shortHome, shortPath } from './format.ts';
import {
  partitionFiles,
  resolveWorkspaceDisplay,
  summarizeVerificationTruth,
} from './sessionHygiene.ts';

export interface SessionPromptInput {
  sessionId: string;
  title?: string;
  cwd?: string;
  gitBranch?: string;
  provider?: string;
  view: SessionView;
  structural?: SessionStructuralSummary | null;
}

export type SetupPromptKind =
  | 'explorer-restart'
  | 'repo-map-allow'
  | 'connect-gate'
  | 'setup-first-run'
  | 'service-install'
  | 'storage-cleanup';

const MAX_PROMPT_FILES = 15;
const MAX_PROMPT_WARNINGS = 10;
const MAX_PROMPT_RUNS = 8;

function formatFileLine(file: FileRow, cwd?: string): string {
  const rel = shortHome(shortPath(file.path, cwd));
  const facts = [
    lineDelta(file),
    sourceOf(file),
    file.verifiedAfter ? 'verified' : isUnchecked(file) && 'unverified',
  ];
  return `- \`${rel}\` (${facts.filter(Boolean).join(', ')})`;
}

function formatRunLine(run: VerificationRow): string {
  const status =
    run.outcome === 'pass'
      ? 'passed'
      : run.outcome === 'fail'
        ? 'failed'
        : run.outcome === 'partial'
          ? 'partial'
          : 'unknown';
  const label = run.label || run.method;
  const counts =
    run.counts?.total !== undefined ? ` (${run.counts.passed ?? 0}/${run.counts.total})` : '';
  return `- ${label}: ${status}${counts}`;
}

/** What still fails first, then the newest, so that no old failure pushes a later pass out. */
function formatRunLines(runs: VerificationRow[], failing: VerificationRow[]): string[] {
  const ordered = [...new Set([...failing, ...runs])];
  const more = ordered.length - MAX_PROMPT_RUNS;
  return [
    ...ordered.slice(0, MAX_PROMPT_RUNS).map(formatRunLine),
    ...(more > 0 ? [`- ...and ${more} more check${more === 1 ? '' : 's'}`] : []),
  ];
}

function actionableReviewGroups(view: SessionView): ReviewGroup[] {
  return view.review.groups.filter((group) => group.severity !== 'info');
}

function formatWarningLine(group: ReviewGroup): string {
  const first = group.items[0];
  const detail = first?.instance
    ? ` (\`${first.instance}\`)`
    : first?.summary && first.summary !== group.label
      ? `: ${first.summary.startsWith(`${group.label}: `) ? first.summary.slice(group.label.length + 2) : first.summary}`
      : '';
  const count = group.occurrences > 1 ? ` [${group.occurrences}x]` : '';
  return `- ${group.label}${detail}${count}`;
}

function formatStructuralLines(structural?: SessionStructuralSummary | null): string[] {
  if (!structural || !hasStructuralFindings(structural)) return [];
  const out: string[] = [];
  for (const inv of structural.invariants.slice(0, 4)) {
    const loc = inv.path ? ` (\`${inv.path}${inv.line ? `:${inv.line}` : ''}\`)` : '';
    out.push(`- Invariant broken [${inv.ruleId}] (${inv.severity}): ${inv.message}${loc}`);
  }
  for (const df of structural.dataflow.slice(0, 4)) {
    out.push(
      `- Boundary dataflow (${df.severity}, ${df.sourceKind} -> ${df.sinkKind}) at \`${df.path}${df.line ? `:${df.line}` : ''}\`: ${df.detail}`,
    );
  }
  for (const sd of structural.soundness.slice(0, 4)) {
    out.push(
      `- Soundness ${sd.kind} on \`${sd.name}\` in \`${sd.path}${sd.line ? `:${sd.line}` : ''}\` (open sites ${sd.beforeOpen} -> ${sd.afterOpen})`,
    );
  }
  for (const cd of structural.contracts.slice(0, 4)) {
    const loc = cd.path ? ` (\`${cd.path}${cd.line ? `:${cd.line}` : ''}\`)` : '';
    out.push(`- Contract ${cd.change} (${cd.kind} ${cd.role}): \`${cd.key}\`${loc}`);
  }
  for (const cycle of structural.newCycles.slice(0, 2)) {
    out.push(`- New dependency cycle: \`${cycle.join(' -> ')} -> ${cycle[0] ?? ''}\``);
  }
  return out;
}

/**
 * Checks whether the session has open verification, review, or structural items worth a targeted fix prompt.
 */
export function hasSessionOpenIssues(
  view: SessionView,
  structural?: SessionStructuralSummary | null,
  cwd?: string,
): boolean {
  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const truth = summarizeVerificationTruth(view, repoFiles);
  const warnings = actionableReviewGroups(view);
  return (
    truth.failingRuns.length > 0 ||
    truth.repoUnverified > 0 ||
    warnings.length > 0 ||
    view.left.items.length > 0 ||
    hasBlockingStructuralFindings(structural)
  );
}

/**
 * Builds a concise, grounded Markdown handoff prompt for pasting into Claude Code, Codex, or Cursor.
 * Filters out scratch/memory paths so the agent receives clean repository context.
 */
export function buildSessionHandoffPrompt(input: SessionPromptInput): string {
  const { view, cwd, gitBranch, sessionId } = input;
  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const workspace = resolveWorkspaceDisplay(cwd, repoFiles);
  const title = cleanSessionTitle(input.title, workspace.fullPath, sessionId);
  const truth = summarizeVerificationTruth(view, repoFiles);
  const warnings = actionableReviewGroups(view);

  const lines: string[] = [];
  lines.push(`Continue work from the Salidium session "${title}".`);
  lines.push('');

  const metaParts: string[] = [];
  if (workspace.shortFull) metaParts.push(`Workspace: \`${workspace.shortFull}\``);
  if (gitBranch) metaParts.push(`Branch: \`${gitBranch}\``);
  if (metaParts.length > 0) {
    lines.push(metaParts.join(' | '));
    lines.push('');
  }

  lines.push('## Current state');
  const explainedSummary = view.explained?.what?.summary?.trim();
  if (explainedSummary) {
    lines.push(explainedSummary);
  } else {
    lines.push(`${truth.headline}. ${truth.sentence}`);
  }

  if (repoFiles.length > 0) {
    lines.push('');
    lines.push(`## Edited files (${view.changes.atLeast ? 'at least ' : ''}${repoFiles.length})`);
    for (const file of repoFiles.slice(0, MAX_PROMPT_FILES)) {
      lines.push(formatFileLine(file, cwd));
    }
    if (repoFiles.length > MAX_PROMPT_FILES) {
      lines.push(`- ...and ${repoFiles.length - MAX_PROMPT_FILES} more edited files`);
    }
  }

  if (view.verified.runs.length > 0) {
    lines.push('');
    lines.push('## Checks run');
    lines.push(...formatRunLines(view.verified.runs, truth.failingRuns));
  }

  if (warnings.length > 0) {
    lines.push('');
    lines.push(`## Open warnings (${warnings.length})`);
    for (const group of warnings.slice(0, MAX_PROMPT_WARNINGS)) {
      lines.push(formatWarningLine(group));
    }
  }

  const structLines = formatStructuralLines(input.structural);
  if (structLines.length > 0) {
    lines.push('');
    lines.push(`## Structural impact (${input.structural?.riskLevel ?? 'observed'} risk)`);
    for (const line of structLines) {
      lines.push(line);
    }
  }

  if (view.left.items.length > 0) {
    lines.push('');
    lines.push('## Remaining items');
    for (const item of view.left.items.slice(0, 8)) {
      lines.push(`- ${item.text}`);
    }
  }

  lines.push('');
  lines.push('## Next step');
  if (truth.failingRuns.length > 0) {
    lines.push(
      'Inspect the failing checks above, fix the root cause in the edited files, and re-run the checks until they pass.',
    );
  } else if (hasBlockingStructuralFindings(input.structural)) {
    lines.push(
      'Resolve the structural invariant, contract, soundness, or dataflow findings above and re-run the relevant tests or build checks.',
    );
  } else if (truth.repoUnverified > 0 || warnings.length > 0) {
    lines.push(
      'Review the unverified files and open warnings above, run the relevant tests or build checks, and confirm everything is clean.',
    );
  } else if (view.left.items.length > 0) {
    lines.push('Finish the remaining items above and run checks to verify the final result.');
  } else {
    lines.push('Review the summary above and tell me what we should tackle next.');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Builds a focused prompt targeting only failing checks, unverified edits, warnings, and remaining items.
 */
export function buildFixIssuesPrompt(input: SessionPromptInput): string {
  const { view, cwd, gitBranch, sessionId } = input;
  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const workspace = resolveWorkspaceDisplay(cwd, repoFiles);
  const title = cleanSessionTitle(input.title, workspace.fullPath, sessionId);
  const truth = summarizeVerificationTruth(view, repoFiles);
  const unverifiedFiles = repoFiles.filter(isUnchecked);
  const warnings = actionableReviewGroups(view);

  const lines: string[] = [];
  const scope = workspace.shortFull ? ` in \`${workspace.shortFull}\`` : '';
  const branchNote = gitBranch ? ` on branch \`${gitBranch}\`` : '';
  lines.push(
    `Please resolve the open items from the Salidium session "${title}"${scope}${branchNote}:`,
  );

  if (truth.failingRuns.length > 0) {
    lines.push('');
    lines.push(`## Failing checks (${truth.failingRuns.length})`);
    for (const run of truth.failingRuns) {
      lines.push(formatRunLine(run));
    }
  }

  if (unverifiedFiles.length > 0) {
    lines.push('');
    lines.push(`## Unverified edited files (${unverifiedFiles.length})`);
    for (const file of unverifiedFiles.slice(0, MAX_PROMPT_FILES)) {
      const rel = shortHome(shortPath(file.path, cwd));
      const facts = [lineDelta(file), sourceOf(file)].filter(Boolean);
      lines.push(`- \`${rel}\`${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`);
    }
    if (unverifiedFiles.length > MAX_PROMPT_FILES) {
      lines.push(`- ...and ${unverifiedFiles.length - MAX_PROMPT_FILES} more unverified files`);
    }
  }

  if (warnings.length > 0) {
    lines.push('');
    lines.push(`## Warnings (${warnings.length})`);
    for (const group of warnings.slice(0, MAX_PROMPT_WARNINGS)) {
      lines.push(formatWarningLine(group));
    }
  }

  const structLines = formatStructuralLines(input.structural);
  if (structLines.length > 0) {
    lines.push('');
    lines.push(`## Structural findings (${structLines.length})`);
    for (const line of structLines) {
      lines.push(line);
    }
  }

  if (view.left.items.length > 0) {
    lines.push('');
    lines.push(`## Remaining items (${view.left.items.length})`);
    for (const item of view.left.items.slice(0, 8)) {
      lines.push(`- ${item.text}`);
    }
  }

  lines.push('');
  lines.push(
    'Fix any failures or warnings, run the appropriate tests or build checks covering the edited files, and summarize what passed.',
  );

  return `${lines.join('\n')}\n`;
}

/**
 * Builds a clean Markdown brief suitable for PR descriptions, team updates, or issue comments.
 */
export function buildSessionMarkdownSummary(input: SessionPromptInput): string {
  const { view, cwd, gitBranch, sessionId } = input;
  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const workspace = resolveWorkspaceDisplay(cwd, repoFiles);
  const title = cleanSessionTitle(input.title, workspace.fullPath, sessionId);
  const truth = summarizeVerificationTruth(view, repoFiles);
  const warnings = actionableReviewGroups(view);

  const lines: string[] = [];
  lines.push(`# ${title}`);
  const meta: string[] = [];
  if (workspace.shortFull) meta.push(`Workspace: \`${workspace.shortFull}\``);
  if (gitBranch) meta.push(`Branch: \`${gitBranch}\``);
  meta.push(`Status: ${truth.headline}`);
  lines.push(meta.join(' | '));
  lines.push('');

  const explainedSummary = view.explained?.what?.summary?.trim();
  if (explainedSummary) {
    lines.push(explainedSummary);
    lines.push('');
  } else {
    lines.push(truth.sentence);
    lines.push('');
  }

  if (repoFiles.length > 0) {
    lines.push(`## Changed files (${view.changes.atLeast ? 'at least ' : ''}${repoFiles.length})`);
    for (const file of repoFiles.slice(0, MAX_PROMPT_FILES)) {
      lines.push(formatFileLine(file, cwd));
    }
    if (repoFiles.length > MAX_PROMPT_FILES) {
      lines.push(`- ...and ${repoFiles.length - MAX_PROMPT_FILES} more files`);
    }
    lines.push('');
  }

  if (view.verified.runs.length > 0) {
    lines.push('## Verification');
    lines.push(...formatRunLines(view.verified.runs, truth.failingRuns));
    lines.push('');
  }

  if (warnings.length > 0) {
    lines.push('## Warnings');
    for (const group of warnings.slice(0, MAX_PROMPT_WARNINGS)) {
      lines.push(formatWarningLine(group));
    }
    lines.push('');
  }

  const structLines = formatStructuralLines(input.structural);
  if (structLines.length > 0) {
    lines.push('## Structural impact');
    for (const line of structLines) {
      lines.push(line);
    }
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

export interface AskFollowUpPromptInput extends SessionPromptInput {
  question: string;
  deterministicSummary?: string;
  citations?: ReadonlyArray<{
    kind: string;
    label: string;
    detail?: string;
    path?: string;
  }>;
  modelAnswer?: string;
  suggestedFollowUp?: string | null;
}

/**
 * Builds a concise, evidence-grounded follow-up prompt from a Session Q&A inspection so the
 * developer can paste actionable direction directly into Claude Code, Codex, OpenCode, or Cursor.
 */
export function buildAskFollowUpPrompt(input: AskFollowUpPromptInput): string {
  const { view, cwd, gitBranch, sessionId } = input;
  const { repoFiles } = partitionFiles(view.changes.files, cwd);
  const workspace = resolveWorkspaceDisplay(cwd, repoFiles);
  const title = cleanSessionTitle(input.title, workspace.fullPath, sessionId);
  const truth = summarizeVerificationTruth(view, repoFiles);
  const clean = (s: string) => s.replace(/[\u2014\u2013]/g, ', ').trim();

  const lines: string[] = [];
  lines.push(`Follow up on the Salidium session "${title}".`);
  lines.push('');

  const meta: string[] = [];
  if (workspace.shortFull) meta.push(`Workspace: \`${workspace.shortFull}\``);
  if (gitBranch) meta.push(`Branch: \`${gitBranch}\``);
  meta.push(`Status: ${truth.headline}`);
  lines.push(meta.join(' | '));
  lines.push('');

  lines.push('## Question inspected');
  lines.push(clean(input.question));

  if (input.deterministicSummary?.trim()) {
    lines.push('');
    lines.push('## Observed findings');
    lines.push(clean(input.deterministicSummary));
  }

  const citations = (input.citations ?? []).slice(0, 8);
  if (citations.length > 0) {
    lines.push('');
    lines.push('## Cited records');
    for (const cite of citations) {
      const target = cite.path
        ? `\`${shortHome(shortPath(cite.path, cwd))}\``
        : `\`${clean(cite.label)}\``;
      const detail = cite.detail ? `: ${clean(cite.detail)}` : '';
      lines.push(`- (${cite.kind}) ${target}${detail}`);
    }
  }

  if (input.modelAnswer?.trim()) {
    lines.push('');
    lines.push('## Synthesis context (generated from session evidence)');
    lines.push(clean(input.modelAnswer));
  }

  const structLines = formatStructuralLines(input.structural);
  if (structLines.length > 0) {
    lines.push('');
    lines.push('## Structural impact');
    for (const line of structLines.slice(0, 6)) {
      lines.push(line);
    }
  }

  lines.push('');
  lines.push('## Requested next step');
  if (input.suggestedFollowUp?.trim()) {
    lines.push(clean(input.suggestedFollowUp));
  } else if (truth.failingRuns.length > 0) {
    lines.push(
      'Investigate the failing checks and cited files above, fix the root cause, and re-run the checks until they pass.',
    );
  } else if (truth.repoUnverified > 0) {
    lines.push(
      'Review the cited unverified edits above, make any needed fixes, and run the relevant tests or build checks.',
    );
  } else {
    lines.push(
      'Verify the cited records above, explain or address any edge cases, and run checks to confirm everything stays green.',
    );
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * Builds short, paste-ready prompts so users can ask their coding agent to run local Salidium setup,
 * permission, restart, or storage maintenance commands instead of typing them manually.
 */
export function buildSetupAgentPrompt(
  kind: SetupPromptKind,
  context?: { command?: string; repoPath?: string; storageSize?: string },
): string {
  switch (kind) {
    case 'explorer-restart': {
      const cmd = context?.command ?? `${CLI} restart --no-open`;
      return [
        'Restart the local Salidium daemon from this workspace so the Explorer API routes are loaded:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'Confirm the daemon restarts cleanly and report its local URL.',
      ].join('\n');
    }
    case 'repo-map-allow': {
      const cmd = context?.command ?? `${CLI} map allow ${context?.repoPath ?? '.'}`;
      return [
        'Allow Salidium to map committed Git history (read-only) for this repository:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'Confirm the repository was allowed and report any errors.',
      ].join('\n');
    }
    case 'connect-gate': {
      const cmd = context?.command ?? `${CLI} open`;
      return [
        'Open or reconnect my local Salidium workspace by running:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'If the browser does not open, tell me so. Do not print or read the access token.',
      ].join('\n');
    }
    case 'setup-first-run': {
      return [
        'Check my local Salidium setup and connect hooks for installed coding agents:',
        '',
        '```bash',
        `${CLI} doctor`,
        `${CLI} install-hooks`,
        '```',
        '',
        'Report which agents are connected and confirm local collection is active.',
      ].join('\n');
    }
    case 'service-install': {
      return [
        'Install Salidium as a background login service on this Mac:',
        '',
        '```bash',
        `${CLI} service install`,
        '```',
        '',
        'Confirm the login service and menu-bar control are active.',
      ].join('\n');
    }
    case 'storage-cleanup': {
      const sizeNote = context?.storageSize ? ` (currently ${context.storageSize})` : '';
      return [
        `Inspect and compact Salidium's local storage${sizeNote}:`,
        '',
        '```bash',
        `${CLI} storage composition`,
        `${CLI} storage compact`,
        '```',
        '',
        'Summarize what is using the most space and how much disk space was reclaimed.',
      ].join('\n');
    }
  }
}
