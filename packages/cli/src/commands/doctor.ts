import { existsSync } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { formatBytes } from '@salidium/core';
import {
  createDiagnosticBundle,
  diagnosticManifest,
  readDaemonJson,
  readSettings,
  roomAdvice,
  shortOfRoom,
} from '@salidium/daemon';
import { PROTOCOL_VERSION } from '@salidium/protocol';
import type { IntegrationContext, IntegrationValidation } from '../integrations.ts';
import { providerIntegrations, storeIntegrationLines, storeIntegrations } from '../integrations.ts';
import { inspectMacOSService, serviceStateProblem } from '../macosService.ts';
import {
  collectionStatus,
  collectionStatusLabel,
  configuredHookPresent,
  currentExplanationState,
  essentialValidations,
  explanationStateLabel,
  gapLines,
  HOOK_TRUST_NOT_ASKED,
  observeProviders,
  presenceSoon,
  queueLabel,
  readEffectiveOperationalConfig,
  readOperationsOverview,
  salidiumHome,
  silentDaemon,
  storeDamageAdvice,
  storeLabel,
  storeProblemNow,
  userHome,
  VERSION,
} from './shared.ts';

export async function doctorCommand(options: {
  json: boolean;
  quiet: boolean;
  bundle: boolean;
  dryRun: boolean;
  output?: string;
}): Promise<number> {
  if (options.dryRun && !options.bundle) {
    process.stderr.write('--dry-run requires --bundle\n');
    return 2;
  }
  const lines: string[] = [];
  let problems = 0;
  const validations = essentialValidations();
  for (const validation of validations) {
    lines.push(validation.message);
    if (validation.level === 'attention') problems++;
  }
  const d = readDaemonJson(salidiumHome);
  const presence = await presenceSoon(d, 'writer');
  lines.push(
    d && presence === 'reachable'
      ? `daemon running on ${d.port}`
      : d && presence === 'unresponsive'
        ? silentDaemon(d).trimEnd()
        : 'daemon not running',
  );
  const service = inspectMacOSService({ home: salidiumHome, userHome });
  const serviceProblem = serviceStateProblem(service, VERSION);
  if (serviceProblem) {
    lines.push(serviceProblem);
    problems++;
  }
  let settingsProblem: string | undefined;
  readSettings(salidiumHome, (reason) => {
    settingsProblem = reason;
  });
  if (settingsProblem) {
    lines.push(
      'operational configuration is invalid; safe defaults are in force until it is repaired',
    );
    problems++;
  }
  lines.push(`explanations ${explanationStateLabel(await currentExplanationState(d, presence))}`);
  const context: IntegrationContext = { userHome, salidiumHome };
  const providerResults: Array<{
    id: string;
    name: string;
    detected: boolean;
    validations: IntegrationValidation[];
    historyFound: boolean;
    hookStatus: string | null;
    hookTrust: string | null;
    hookTrustIssue: string | null;
  }> = [];
  for (const provider of providerIntegrations) {
    const detection = provider.detect(context);
    if (!detection.detected) {
      lines.push(`${provider.name} not detected`);
      providerResults.push({
        id: provider.id,
        name: provider.name,
        detected: false,
        validations: [],
        historyFound: false,
        hookStatus: null,
        hookTrust: null,
        hookTrustIssue: null,
      });
      continue;
    }
    if (!provider.liveHooksSupported(context)) {
      lines.push(
        `${provider.name} history-only on native Windows; live POSIX hooks are unavailable`,
      );
      lines.push(
        `${provider.name} history ${provider.historyDirectories(context).some(existsSync) ? 'found' : 'not found yet'}`,
      );
      providerResults.push({
        id: provider.id,
        name: provider.name,
        detected: true,
        validations: provider.validate(context),
        historyFound: provider.historyDirectories(context).some(existsSync),
        hookStatus: null,
        hookTrust: null,
        hookTrustIssue: null,
      });
      continue;
    }
    const inspection = provider.inspect(context);
    const providerValidations = provider.validate(context);
    for (const validation of providerValidations) {
      lines.push(validation.message);
      if (validation.level === 'attention') problems++;
    }
    const historyFound = provider.historyDirectories(context).some(existsSync);
    lines.push(`${provider.name} history ${historyFound ? 'found' : 'not found yet'}`);
    providerResults.push({
      id: provider.id,
      name: provider.name,
      detected: true,
      validations: providerValidations,
      historyFound,
      hookStatus: inspection.status,
      hookTrust: null,
      hookTrustIssue: null,
    });
  }
  const codexResult = providerResults.find((provider) => provider.id === 'codex');
  if (codexResult?.detected && codexResult.hookStatus !== 'not-configured') {
    codexResult.hookTrust = 'unknown';
    codexResult.hookTrustIssue = HOOK_TRUST_NOT_ASKED;
  }
  // Providers read from their own database have nothing to install; say whether each is found
  // and whether it is observed. A config that cannot be read leaves the shipped defaults.
  let enabledProviders: readonly string[] = ['claude-code', 'codex'];
  try {
    enabledProviders = (await readEffectiveOperationalConfig(d, presence)).values.providers.enabled
      .value;
  } catch {
    /* defaults */
  }
  lines.push(...storeIntegrationLines(context, enabledProviders));
  const storeResults = storeIntegrations.map((integration) => ({
    id: integration.id,
    name: integration.name,
    experimental: integration.experimental,
    detected: integration.detect(context),
    observed: enabledProviders.includes(integration.id),
  }));
  const collection = await collectionStatus(d, presence, configuredHookPresent());
  const label = collectionStatusLabel(collection);
  lines.push(`collection ${label.charAt(0).toLowerCase()}${label.slice(1)}`);
  if (collection.unwatched) lines.push(collection.unwatched);
  lines.push(`queue ${queueLabel(collection)}`);
  const store = storeLabel(collection.store);
  lines.push(`store ${store.charAt(0).toLowerCase()}${store.slice(1)}`);
  const storeProblem = storeProblemNow();
  if (storeProblem) lines.push(`${storeProblem}. ${storeDamageAdvice()}`);
  const room = shortOfRoom(salidiumHome);
  const diskProblem = room === undefined ? null : roomAdvice(room);
  if (diskProblem) lines.push(`the disk is almost full. ${diskProblem}`);
  lines.push(...gapLines(collection.gaps));
  if (collection.state === 'paused' && !collection.pause)
    lines.push(
      'the file of the pause cannot be read; `npx salidium resume` ends the pause, and so does the next command',
    );
  const exit =
    collection.health === 'runaway' || storeProblem
      ? 4
      : problems
        ? 1
        : diskProblem ||
            collection.health === 'attention' ||
            (collection.state === 'paused' && !collection.pause)
          ? 3
          : 0;
  let bundle:
    | { dryRun: true; manifest: ReturnType<typeof diagnosticManifest> }
    | { dryRun: false; result: ReturnType<typeof createDiagnosticBundle> }
    | undefined;
  if (options.bundle) {
    const now = new Date();
    const manifest = diagnosticManifest(now);
    if (options.dryRun) bundle = { dryRun: true, manifest };
    else {
      const providers = await observeProviders();
      const operations = await readOperationsOverview(d, presence, providers);
      const stamp = now
        .toISOString()
        .replaceAll(':', '')
        .replace(/\.\d{3}Z$/, 'Z');
      const outputPath = resolve(
        options.output ?? join(process.cwd(), `salidium-diagnostics-${stamp}.json`),
      );
      const result = createDiagnosticBundle({
        home: salidiumHome,
        outputPath,
        version: VERSION,
        protocolVersion: PROTOCOL_VERSION,
        storeSchemaVersion: operations.health.store.schemaVersion,
        config: operations.config,
        health: operations.health,
        alerts: operations.alerts,
        platform: {
          platform: platform(),
          release: release(),
          arch: arch(),
          node: process.versions.node,
        },
        now,
      });
      bundle = { dryRun: false, result };
    }
  }
  if (options.quiet) return exit;
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({
        ok: exit === 0,
        exitCode: exit,
        daemon: d && presence !== 'absent' ? { ...d, token: undefined, presence } : { presence },
        validations,
        settingsProblem: settingsProblem ?? null,
        serviceProblem: serviceProblem ?? null,
        diskProblem,
        providers: providerResults,
        stores: storeResults,
        collection,
        diagnosticBundle: bundle ?? null,
      })}\n`,
    );
  } else {
    if (bundle?.dryRun)
      lines.push(
        `diagnostic bundle preview: ${bundle.manifest.entries.map((entry) => entry.name).join(', ')}; excludes ${bundle.manifest.excludes.join(', ')}`,
      );
    else if (bundle)
      lines.push(
        `diagnostic bundle written to ${bundle.result.path} (${formatBytes(bundle.result.bytes)}, ${bundle.result.redactions} redactions)`,
      );
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return exit;
}
