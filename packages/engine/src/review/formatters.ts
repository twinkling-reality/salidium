/**
 * CI and PR output formatters for `ChangeReviewReport` and `InvariantCheckReport`:
 * - Clean GitHub-flavored Markdown (`formatChangeReviewMarkdown`)
 * - Valid SARIF 2.1.0 (`formatChangeReviewSarif`, `formatInvariantsSarif`)
 *
 * Security invariants:
 * - Every emitted message passes through `redact` + `scrubText` so secrets and absolute host
 *   paths never leak into PR comments or CI SARIF uploads.
 * - Control characters, HTML injection tags in Markdown cells, and em/en dashes are sanitized.
 * - Every SARIF physicalLocation URI is verified via `safeRelPath` with clamped positive lines.
 */
import { type Loc, redact, safeRelPath, scrubText } from '@salidium/views';
import { type InvariantCheckReport, MAX_VIOLATIONS_PER_RULE } from '../invariants/registry.ts';
import type { ChangeReviewReport, UncertainTests } from './change-review.ts';
import { mayHoldCode, type NotRead, notReadText } from './notRead.ts';

export interface ReviewFormatOptions {
  readonly repoLabel?: string;
  readonly scrubRoots?: readonly string[];
  readonly toolVersion?: string;
}

function sanitizeMessage(raw: string, roots: readonly string[], maxLen = 600): string {
  const { text: redacted } = redact(raw);
  return (
    scrubText(redacted, roots, maxLen)
      .replace(/[\u2014\u2013]/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function escapeMdCell(raw: string, roots: readonly string[], maxLen = 200): string {
  return sanitizeMessage(raw, roots, maxLen)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'");
}

function formatLocShort(loc: Loc): string {
  const safePath = safeRelPath(loc.path) ?? 'unknown';
  return loc.startLine === loc.endLine
    ? `${safePath}:${loc.startLine}`
    : `${safePath}:${loc.startLine}-${loc.endLine}`;
}

export interface SarifRegion {
  readonly startLine: number;
  readonly endLine: number;
}

export interface SarifLocation {
  readonly physicalLocation: {
    readonly artifactLocation: { readonly uri: string };
    readonly region: SarifRegion;
  };
}

export interface SarifRule {
  readonly id: string;
  readonly name: string;
  readonly shortDescription: { readonly text: string };
  readonly defaultConfiguration: { readonly level: 'error' | 'warning' | 'note' };
}

export interface SarifResult {
  readonly ruleId: string;
  readonly level: 'error' | 'warning' | 'note';
  readonly message: { readonly text: string };
  readonly locations: readonly SarifLocation[];
}

export interface SarifLog {
  readonly $schema: string;
  readonly version: '2.1.0';
  readonly runs: readonly [
    {
      readonly tool: {
        readonly driver: {
          readonly name: string;
          readonly version: string;
          readonly informationUri: string;
          readonly rules: readonly SarifRule[];
        };
      };
      /** Present when something was not looked at. No result then does not mean that all is well. */
      readonly invocations?: readonly SarifInvocation[];
      readonly results: readonly SarifResult[];
    },
  ];
}

export interface SarifInvocation {
  readonly executionSuccessful: boolean;
  readonly toolExecutionNotifications: readonly {
    readonly level: 'error' | 'note';
    readonly message: { readonly text: string };
  }[];
}

/** What was not looked at, where SARIF keeps the troubles of a run. A picture is none. */
function sarifNotRead(
  notRead: readonly NotRead[],
  roots: readonly string[],
): { invocations?: SarifInvocation[] } {
  if (notRead.length === 0) return {};
  return {
    invocations: [
      {
        executionSuccessful: !notRead.some(mayHoldCode),
        toolExecutionNotifications: notRead.map((n) => ({
          level: mayHoldCode(n) ? 'error' : 'note',
          message: { text: sanitizeMessage(`Not checked: ${notReadText(n)}`, roots, 500) },
        })),
      },
    ],
  };
}

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function toSarifLocation(loc: Loc | undefined): SarifLocation | null {
  if (!loc) return null;
  const safeUri = safeRelPath(loc.path);
  if (!safeUri) return null;
  const startLine = Math.max(1, Math.floor(loc.startLine));
  const endLine = Math.max(startLine, Math.floor(loc.endLine));
  return {
    physicalLocation: {
      artifactLocation: { uri: safeUri },
      region: { startLine, endLine },
    },
  };
}

/** Behind the number of affected files: how many of them do not count in the score. */
export function byNameOnly({ summary }: ChangeReviewReport): string {
  const n = summary.impactedFilesCount - summary.surelyImpactedFilesCount;
  return n > 0 ? ` (${n} by name only)` : '';
}

/** What stands under a list that names the first entries only. */
export const moreText = (all: number, shown: number): string =>
  all > shown ? `${all - shown} more ${all - shown === 1 ? 'is' : 'are'} not named here.` : '';
const notNamed = (all: number, shown: number): string[] =>
  all > shown ? ['', moreText(all, shown)] : [];

/** Said of rules that were broken so often that the rest was not looked for. */
export function manyBreaches({ invariantReport }: ChangeReviewReport): string {
  const rules = (invariantReport?.results ?? [])
    .filter((r) => r.violations.length >= MAX_VIOLATIONS_PER_RULE)
    .map((r) => r.ruleId);
  return rules.length > 0
    ? `Of a rule, the first ${MAX_VIOLATIONS_PER_RULE} breaches are looked for. There can be more of ${rules.join(', ')}.`
    : '';
}

/** The first tests that only a name points to, and how many there are besides. */
export const uncertainTestsText = ({ path, tests, testCount }: UncertainTests): string =>
  `${path}: ${tests.slice(0, 3).join(', ')}${testCount > 3 ? `, and ${testCount - 3} more` : ''}`;

/**
 * Formats a `ChangeReviewReport` into clean, secret-redacted, injection-safe Markdown suitable
 * for GitHub PR comments and CI summaries.
 */
export function formatChangeReviewMarkdown(
  report: ChangeReviewReport,
  options: ReviewFormatOptions = {},
): string {
  const roots = options.scrubRoots ?? [];
  const repoLabel = escapeMdCell(options.repoLabel ?? report.sourceId, roots, 120);
  const s = report.summary;
  const rangeLabel =
    report.diffKind === 'commit-range'
      ? `${report.baseRef ?? report.baseCommit.slice(0, 8)}..${report.headRef ?? report.afterCommit.slice(0, 8)}`
      : `${report.baseCommit.slice(0, 8)}${report.dirty ? ' + working tree' : ' (clean)'}`;

  const lines: string[] = [];
  lines.push(`## Salidium Change Review: ${repoLabel}`);
  lines.push('');
  lines.push(`- **Range:** \`${escapeMdCell(rangeLabel, roots, 120)}\` (${report.diffKind})`);
  lines.push(
    `- **Risk:** \`${s.riskLevel.toUpperCase()}\` (blast score \`${s.blastRadiusScore}\`)${s.riskReasons.length > 0 ? `: ${s.riskReasons.join(', ')}` : ''}`,
  );
  lines.push(
    `- **Changes:** \`${s.changedFiles}\` files (+\`${s.totalAddedLines}\` / -\`${s.totalRemovedLines}\`), \`${report.blastRadius.impactedFiles.length}\` impacted files${byNameOnly(report)}, \`${report.blastRadius.impactedSubsystems.length}\` subsystems, \`${s.affectedEntrypointsCount}\` entrypoints`,
  );
  for (const note of report.blastRadius.notes ?? [])
    lines.push(`- ${escapeMdCell(note, roots, 400)}`);
  lines.push(
    `- **Structural Signals:** \`${s.invariantViolationsCount}\` invariant violations, \`${s.dataflowFindingsCount ?? 0}\` boundary dataflow findings, \`${s.soundnessRegressionsCount}\` soundness regressions, \`${s.contractDiffsCount}\` contract diffs, \`${s.newCyclesCount}\` new cycles, \`${s.testGapsCount}\` boundary test gaps`,
  );

  if (report.invariantReport?.rulesChange) {
    lines.push(`- **Rules:** ${escapeMdCell(report.invariantReport.rulesChange.text, roots, 500)}`);
  }
  for (const note of report.rulesNotes)
    lines.push(`- **Rules:** ${escapeMdCell(note, roots, 500)}`);

  if (report.notRead.length > 0) {
    lines.push('');
    lines.push('### Not Read to the End');
    lines.push('');
    lines.push('This review can miss what is in these files or depends on them.');
    lines.push('');
    for (const edit of report.notRead)
      lines.push(`- ${escapeMdCell(notReadText(edit), roots, 400)}`);
  }

  if (report.invariantReport && report.invariantReport.violations.length > 0) {
    lines.push('');
    lines.push('### Invariant Violations');
    lines.push('');
    lines.push('| Severity | Rule | Message | Location |');
    lines.push('| --- | --- | --- | --- |');
    for (const v of report.invariantReport.violations.slice(0, 25)) {
      const loc = v.evidence[0] ? `\`${formatLocShort(v.evidence[0])}\`` : 'n/a';
      lines.push(
        `| \`${v.severity.toUpperCase()}\` | \`${escapeMdCell(v.ruleId, roots, 64)}\` | ${escapeMdCell(v.message, roots, 240)} | ${loc} |`,
      );
    }
    lines.push(...notNamed(report.invariantReport.violations.length, 25));
    const many = manyBreaches(report);
    if (many) lines.push('', escapeMdCell(many, roots, 500));
  }

  if (report.blastRadius.stillUsed.length > 0) {
    lines.push('');
    lines.push('### Gone But Still Used');
    lines.push('');
    for (const gone of report.blastRadius.stillUsed.slice(0, 25)) {
      const uses = gone.uses.slice(0, 5).map((l) => `\`${formatLocShort(l)}\``);
      const more = gone.uses.length - uses.length;
      const what = gone.name === gone.path ? '' : `\`${escapeMdCell(gone.name, roots, 80)}\` of `;
      lines.push(
        `- ${what}\`${escapeMdCell(gone.path, roots, 240)}\` is used in ${uses.join(', ')}${more > 0 ? `, and ${more} more` : ''}`,
      );
    }
    lines.push(...notNamed(report.blastRadius.stillUsed.length, 25));
  }

  if (report.soundnessDeltas.length > 0) {
    lines.push('');
    lines.push('### Compiler Soundness Deltas');
    lines.push('');
    lines.push('| Kind | Symbol | Complete | Open Sites | Location |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const sd of report.soundnessDeltas.slice(0, 25)) {
      lines.push(
        `| \`${sd.kind}\` | \`${escapeMdCell(sd.name, roots, 80)}\` | \`${String(sd.beforeComplete)} -> ${String(sd.afterComplete)}\` | \`${sd.beforeOpen} -> ${sd.afterOpen}\` | \`${formatLocShort(sd.loc)}\` |`,
      );
    }
    lines.push(...notNamed(s.soundnessDeltasCount, 25));
  }

  if (report.contractDiffs.length > 0) {
    lines.push('');
    lines.push('### Contract Boundary Diffs');
    lines.push('');
    lines.push('| Change | Kind | Role | Contract | Location |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const cd of report.contractDiffs.slice(0, 25)) {
      const loc = cd.afterLoc ?? cd.beforeLoc;
      lines.push(
        `| \`${cd.change}\` | \`${cd.kind}\` | \`${cd.role}\` | \`${escapeMdCell(cd.key, roots, 120)}\` | ${loc ? `\`${formatLocShort(loc)}\`` : 'removed'} |`,
      );
    }
    lines.push(...notNamed(s.contractDiffsCount, 25));
  }

  if (report.blastRadius.affectedEntrypoints.length > 0) {
    lines.push('');
    lines.push('### Affected Entrypoints & Shortest Impact Paths');
    lines.push('');
    for (const ep of report.blastRadius.affectedEntrypoints.slice(0, 12)) {
      const hopChain = ep.shortestPath
        .map((h) => escapeMdCell(h.symbolName, roots, 64))
        .join(' -> ');
      const soundnessLabel = ep.pathComplete ? 'compiler-complete' : `open=${ep.openSites}`;
      lines.push(
        `- \`${escapeMdCell(ep.label, roots, 80)}\` (\`${formatLocShort(ep.loc)}\`, ${soundnessLabel}): \`${hopChain}\``,
      );
    }
    lines.push(...notNamed(s.affectedEntrypointsCount, 12));
  }

  if (report.dataflowFindings && report.dataflowFindings.length > 0) {
    lines.push('');
    lines.push('### Boundary Dataflow Findings');
    lines.push('');
    lines.push('| Severity | Flow | Hops | Source | Sink |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const df of report.dataflowFindings.slice(0, 25)) {
      lines.push(
        `| \`${df.severity.toUpperCase()}\` | \`${df.sourceKind} -> ${df.sinkKind}\` | \`${df.hopCount}\` | \`${formatLocShort(df.sourceLoc)}\` | \`${formatLocShort(df.sinkLoc)}\` |`,
      );
    }
    const more = (s.dataflowFindingsCount ?? 0) - Math.min(report.dataflowFindings.length, 25);
    if (more > 0) {
      lines.push('');
      lines.push(`${more} more data ${more === 1 ? 'flow is' : 'flows are'} not listed.`);
    }
  } else if (s.dataflowScope) {
    lines.push('');
    lines.push(`No data flow was found. ${s.dataflowScope}`);
  }
  if (report.dataflowNotRead.length > 0) {
    lines.push('');
    lines.push('Not searched for data flows:');
    lines.push('');
    for (const edit of report.dataflowNotRead.slice(0, 12))
      lines.push(`- ${escapeMdCell(notReadText(edit), roots, 400)}`);
    lines.push(...notNamed(report.dataflowNotRead.length, 12));
  }

  if (report.boundaryTestGaps.length > 0) {
    lines.push('');
    lines.push('### Boundary Test Gaps');
    lines.push('');
    for (const gap of report.boundaryTestGaps.slice(0, 12)) {
      lines.push(`- \`${formatLocShort(gap.loc)}\`: ${escapeMdCell(gap.reason, roots, 200)}`);
    }
    lines.push(...notNamed(s.testGapsCount, 12));
  }

  if (report.uncertainTests.length > 0) {
    lines.push('');
    lines.push('Tests that only a name points to, so whether they cover the file is not known:');
    lines.push('');
    for (const u of report.uncertainTests.slice(0, 12))
      lines.push(`- ${escapeMdCell(uncertainTestsText(u), roots, 400)}`);
    lines.push(...notNamed(report.uncertainTests.length, 12));
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Formats a `ChangeReviewReport` as a strictly valid SARIF 2.1.0 document with verified
 * file/line regions and secret-redacted messages.
 */
export function formatChangeReviewSarif(
  report: ChangeReviewReport,
  options: ReviewFormatOptions = {},
): SarifLog {
  const roots = options.scrubRoots ?? [];
  const rulesMap = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

  const ensureRule = (rule: SarifRule): void => {
    if (!rulesMap.has(rule.id)) rulesMap.set(rule.id, rule);
  };

  for (const edit of report.notRead.filter(mayHoldCode)) {
    const ruleId = 'salidium/edit-not-read';
    ensureRule({
      id: ruleId,
      name: 'EditNotRead',
      shortDescription: { text: 'A file that this review does not cover to the end' },
      defaultConfiguration: { level: 'warning' },
    });
    const uri = edit.path === null ? null : safeRelPath(edit.path);
    results.push({
      ruleId,
      level: 'warning',
      message: { text: sanitizeMessage(`Not reviewed: ${notReadText(edit)}.`, roots, 500) },
      locations: uri
        ? [
            {
              physicalLocation: { artifactLocation: { uri }, region: { startLine: 1, endLine: 1 } },
            },
          ]
        : [],
    });
  }

  for (const v of report.invariantReport?.violations ?? []) {
    const ruleId = `salidium/invariant/${v.ruleId}`;
    const level: 'error' | 'warning' = v.severity === 'must' ? 'error' : 'warning';
    ensureRule({
      id: ruleId,
      name: `Invariant:${v.ruleId}`,
      shortDescription: {
        text: sanitizeMessage(`Architectural invariant (${v.kind}): ${v.ruleId}`, roots, 160),
      },
      defaultConfiguration: { level },
    });
    const loc = toSarifLocation(v.evidence[0] ?? report.changedFiles[0]?.loc);
    results.push({
      ruleId,
      level,
      message: { text: sanitizeMessage(v.message, roots, 500) },
      locations: loc ? [loc] : [],
    });
  }

  for (const sd of report.soundnessDeltas) {
    if (sd.kind === 'improved') continue;
    const ruleId = `salidium/soundness/${sd.kind}`;
    const level: 'error' | 'warning' = sd.kind === 'regression' ? 'error' : 'warning';
    ensureRule({
      id: ruleId,
      name: `Soundness:${sd.kind}`,
      shortDescription: { text: `Compiler soundness ${sd.kind} detected in changed declaration` },
      defaultConfiguration: { level },
    });
    const loc = toSarifLocation(sd.loc);
    results.push({
      ruleId,
      level,
      message: {
        text: sanitizeMessage(
          `Compiler soundness ${sd.kind} on ${sd.name}: complete ${String(sd.beforeComplete)} -> ${String(sd.afterComplete)}, open sites ${sd.beforeOpen} -> ${sd.afterOpen}.`,
          roots,
          500,
        ),
      },
      locations: loc ? [loc] : [],
    });
  }

  for (const cd of report.contractDiffs) {
    const ruleId = `salidium/contract/${cd.change}`;
    const level: 'error' | 'warning' | 'note' =
      cd.change === 'removed' ? 'error' : cd.change === 'moved' ? 'warning' : 'note';
    ensureRule({
      id: ruleId,
      name: `Contract:${cd.change}`,
      shortDescription: { text: `Cross-service or API contract ${cd.change}` },
      defaultConfiguration: { level },
    });
    const loc = toSarifLocation(cd.afterLoc ?? cd.beforeLoc);
    const crossNote =
      cd.impactedCrossRepoTargets.length > 0
        ? ` Impacts ${cd.impactedCrossRepoTargets.length} cross-repo target(s).`
        : '';
    results.push({
      ruleId,
      level,
      message: {
        text: sanitizeMessage(
          `Contract ${cd.change}: ${cd.kind} (${cd.role}) ${cd.key}.${crossNote}`,
          roots,
          500,
        ),
      },
      locations: loc ? [loc] : [],
    });
  }

  for (const impact of report.highFanInImpacts) {
    const ruleId = 'salidium/impact/high-fan-in';
    ensureRule({
      id: ruleId,
      name: 'HighFanInImpact',
      shortDescription: { text: 'Changed declaration has high caller fan-in across repository' },
      defaultConfiguration: { level: 'warning' },
    });
    const loc = toSarifLocation(impact.loc);
    results.push({
      ruleId,
      level: 'warning',
      message: {
        text: sanitizeMessage(
          `Changed high-fan-in symbol ${impact.qualified} (${impact.fanIn} callers across ${impact.distinctCallerFiles} files; backend=${impact.backend}, complete=${impact.complete}, open=${impact.openSites}).`,
          roots,
          500,
        ),
      },
      locations: loc ? [loc] : [],
    });
  }

  for (const df of report.dataflowFindings ?? []) {
    const ruleId = `salidium/dataflow/${df.sinkKind}`;
    const level: 'error' | 'warning' = df.severity === 'high' ? 'error' : 'warning';
    ensureRule({
      id: ruleId,
      name: `BoundaryDataflow:${df.sinkKind}`,
      shortDescription: {
        text: `Untrusted boundary input flows to ${df.sinkKind} sink without recognized sanitizer`,
      },
      defaultConfiguration: { level },
    });
    const sinkLoc = toSarifLocation(df.sinkLoc);
    const srcLoc = toSarifLocation(df.sourceLoc);
    const locs = sinkLoc ? [sinkLoc] : srcLoc ? [srcLoc] : [];
    results.push({
      ruleId,
      level,
      message: {
        text: sanitizeMessage(
          `${df.title}: ${df.detail} (hops=${df.hopCount}, backend=${df.backend}).`,
          roots,
          500,
        ),
      },
      locations: locs,
    });
  }

  for (const gap of report.boundaryTestGaps) {
    const ruleId = 'salidium/testing/boundary-test-gap';
    ensureRule({
      id: ruleId,
      name: 'BoundaryTestGap',
      shortDescription: {
        text: 'Changed boundary or exported API lacks corresponding test update',
      },
      defaultConfiguration: { level: 'warning' },
    });
    const loc = toSarifLocation(gap.loc);
    results.push({
      ruleId,
      level: 'warning',
      message: { text: sanitizeMessage(`${gap.reason} (${gap.suggestedTestScope})`, roots, 500) },
      locations: loc ? [loc] : [],
    });
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Salidium',
            version: options.toolVersion ?? '0.8.3',
            informationUri: 'https://github.com/twinkling-reality/salidium',
            rules: [...rulesMap.values()],
          },
        },
        ...sarifNotRead(report.notRead, roots),
        results,
      },
    ],
  };
}

/**
 * Formats an `InvariantCheckReport` as a strictly valid SARIF 2.1.0 document.
 */
export function formatInvariantsSarif(
  report: InvariantCheckReport,
  options: ReviewFormatOptions = {},
): SarifLog {
  const roots = options.scrubRoots ?? [];
  const rulesMap = new Map<string, SarifRule>();
  const results: SarifResult[] = [];

  for (const r of report.results) {
    const ruleId = `salidium/invariant/${r.ruleId}`;
    const level: 'error' | 'warning' = r.severity === 'must' ? 'error' : 'warning';
    rulesMap.set(ruleId, {
      id: ruleId,
      name: `Invariant:${r.ruleId}`,
      shortDescription: { text: sanitizeMessage(r.description || r.ruleId, roots, 160) },
      defaultConfiguration: { level },
    });
    for (const v of r.violations) {
      const loc = toSarifLocation(v.evidence[0]);
      results.push({
        ruleId,
        level,
        message: { text: sanitizeMessage(v.message, roots, 500) },
        locations: loc ? [loc] : [],
      });
    }
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Salidium',
            version: options.toolVersion ?? '0.8.3',
            informationUri: 'https://github.com/twinkling-reality/salidium',
            rules: [...rulesMap.values()],
          },
        },
        ...sarifNotRead(report.notRead, roots),
        results,
      },
    ],
  };
}
