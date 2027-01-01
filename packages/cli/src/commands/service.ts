import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { createInterface } from 'node:readline/promises';
import {
  daemonPaths,
  finishSetup,
  isOperationalConfigKey,
  OPERATIONAL_CONFIG_KEYS,
  type OperationalConfigKey,
  readDaemonJson,
  readSettings,
  resetOperationalConfig,
  setOperationalConfigValue,
  setupComesUp,
  writeSettings,
} from '@salidium/daemon';
import {
  type EffectiveOperationalConfig,
  ExplainerSettingsSchema,
  OperationalConfigPatchSchema,
} from '@salidium/protocol';
import { refusal } from '../daemonAnswer.ts';
import { explanationMode, parseExplanationMode } from '../explanationMode.ts';
import type { IntegrationContext, IntegrationValidation } from '../integrations.ts';
import { integrationById, providerIntegrations } from '../integrations.ts';
import { loginCopyIsOlder } from '../loginStart.ts';
import {
  activateMacOSService,
  describeMacOSService,
  disableMacOSService,
  inspectMacOSService,
  prepareMacOSService,
  serviceRuntimeAdvice,
  serviceStateProblem,
  uninstallMacOSService,
} from '../macosService.ts';
import { runFirstRunOnboarding } from '../onboarding.ts';
import { canOpenBrowser } from '../runtime.ts';
import {
  consentKeyResult,
  selectionKeyResult,
  supportsTerminalColor,
  TerminalUi,
} from '../terminalUi.ts';
import { type AgentGuardrailTarget, installAgentGuardrailHooks } from './hookInstall.ts';
import {
  agreeOfflineRetention,
  changeLiveConfig,
  changeNotAnswered,
  currentExplanationState,
  daemonLeft,
  type ExplanationState,
  ensureDaemon,
  essentialValidations,
  explanationStateFromApi,
  explanationStateLabel,
  gone,
  implicitlyResumeCollection,
  isTimeout,
  localExplanationState,
  openBrowser,
  presenceForChange,
  presenceOf,
  printedUrl,
  RUN_THIS_AGAIN,
  readEffectiveOperationalConfig,
  salidiumHome,
  sayPauseGoesOn,
  setCollectionState,
  settingsFileProblem,
  settleOfflineRetention,
  silentDaemon,
  stopDaemon,
  uiUrl,
  userHome,
  VERSION,
  validateDaemonEnvironment,
} from './shared.ts';

function configPatch(key: string, value: unknown): Record<string, Record<string, unknown>> {
  const [group, field] = key.split('.');
  if (!group || !field) throw new Error(`invalid configuration key: ${key}`);
  return { [group]: { [field]: value } };
}

/** What a person may type for each setting. The schema decides, and a test holds these to it. */
const TAKES: Record<OperationalConfigKey, string> = {
  'history.days': 'a whole number, 0 or more',
  'retention.days': 'forever, 30, 90, or 365',
  'git.enabled': 'true or false',
  'providers.enabled': 'agents with commas between them, such as claude-code,codex, or none',
  'explainer.cadence': 'off, session, or turn',
  'explainer.backend': 'auto, claude, codex, or ollama',
  'explainer.model': 'a model name of up to 120 characters, or default',
  'health.sampleIntervalSeconds': 'a whole number from 5 to 300',
  'health.historyMinutes': 'a whole number from 15 to 1440',
  'alerts.queueAgeMinutes': 'a whole number from 1 to 10080',
  'alerts.queueGrowthFiles': 'a whole number from 1 to 1000000',
  'alerts.databaseSizeBytes': 'a whole number, 1048576 or more',
  'alerts.cooldownMinutes': 'a whole number from 1 to 10080',
  'alerts.nativeNotifications': 'true or false',
};

/** The typed text as the value it names. What it does not name stays text, which the schema refuses. */
function configValue(key: OperationalConfigKey, raw: string): unknown {
  if (key === 'providers.enabled') {
    if (raw.trim() === 'none') return [];
    if (raw.trim().startsWith('['))
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    return raw
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  }
  if (key === 'explainer.model') return raw === 'null' || raw === 'default' ? null : raw;
  if (raw === 'true' || raw === 'false') return raw === 'true';
  return /^\d+$/.test(raw) ? Number(raw) : raw;
}

function effectiveRows(config: EffectiveOperationalConfig) {
  return [
    ['history.days', config.values.history.days],
    ['retention.days', config.values.retention.days],
    ['git.enabled', config.values.git.enabled],
    ['providers.enabled', config.values.providers.enabled],
    ['explainer.cadence', config.values.explainer.cadence],
    ['explainer.backend', config.values.explainer.backend],
    ['explainer.model', config.values.explainer.model],
    ['health.sampleIntervalSeconds', config.values.health.sampleIntervalSeconds],
    ['health.historyMinutes', config.values.health.historyMinutes],
    ['alerts.queueAgeMinutes', config.values.alerts.queueAgeMinutes],
    ['alerts.queueGrowthFiles', config.values.alerts.queueGrowthFiles],
    ['alerts.databaseSizeBytes', config.values.alerts.databaseSizeBytes],
    ['alerts.cooldownMinutes', config.values.alerts.cooldownMinutes],
    ['alerts.nativeNotifications', config.values.alerts.nativeNotifications],
  ] as const;
}

function renderEffectiveConfig(config: EffectiveOperationalConfig): void {
  process.stdout.write(
    `Configuration schema ${config.schemaVersion}, revision ${config.revision}\n`,
  );
  for (const [key, entry] of effectiveRows(config)) {
    const rendered = Array.isArray(entry.value)
      ? entry.value.join(',') || 'none'
      : entry.value === null
        ? 'default'
        : String(entry.value);
    const source =
      entry.source === 'environment' ? `environment (${entry.environment})` : entry.source;
    const restart = config.restartRequired.includes(key) ? '; restart required' : '';
    process.stdout.write(`${key.padEnd(30)} ${rendered}  [${source}${restart}]\n`);
  }
}

export async function runConfigCommand(
  arg: string | undefined,
  args: string[],
  options: { json: boolean; quiet: boolean },
): Promise<number> {
  const action = arg ?? 'show';
  if (action === 'show') {
    if (args.length > 0) {
      process.stderr.write('usage: npx salidium config show\n');
      return 2;
    }
    const d = readDaemonJson(salidiumHome);
    const presence = await presenceOf(d);
    const effective = await readEffectiveOperationalConfig(d, presence);
    if (!options.quiet) {
      const unusable = settingsFileProblem();
      if (options.json) process.stdout.write(`${JSON.stringify(effective)}\n`);
      else renderEffectiveConfig(effective);
      if (unusable) process[options.json ? 'stderr' : 'stdout'].write(`${unusable}\n`);
    }
    return 0;
  }
  if (action !== 'set' && action !== 'reset') {
    process.stderr.write('config accepts show, set, or reset\n');
    return 2;
  }
  const key = args[0];
  if (
    action === 'set' &&
    (!key || !isOperationalConfigKey(key) || args[1] === undefined || args.length > 2)
  ) {
    process.stderr.write(
      `usage: npx salidium config set KEY VALUE\nSupported keys: ${OPERATIONAL_CONFIG_KEYS.join(', ')}\n`,
    );
    return 2;
  }
  if (action === 'reset' && args.length > 1) {
    process.stderr.write('usage: npx salidium config reset [KEY]\n');
    return 2;
  }
  if (action === 'reset' && key && !isOperationalConfigKey(key)) {
    process.stderr.write(`unknown configuration key: ${key}\n`);
    return 2;
  }
  const { daemon: d, presence } = await presenceForChange(readDaemonJson(salidiumHome));
  if (d && presence === 'unresponsive') {
    process.stderr.write(`${silentDaemon(d)}The configuration was not changed.\n`);
    return 1;
  }
  const configKey = key && isOperationalConfigKey(key) ? key : undefined;
  let effective: EffectiveOperationalConfig;
  try {
    if (action === 'set') {
      const rawValue = args[1];
      if (!configKey || rawValue === undefined)
        throw new Error('configuration set request did not contain a supported key and value');
      const value = configValue(configKey, rawValue);
      const patch = configPatch(configKey, value);
      if (!OperationalConfigPatchSchema.safeParse(patch).success) {
        process.stderr.write(`${configKey} takes ${TAKES[configKey]}. Nothing was changed.\n`);
        return 2;
      }
      if (d && presence === 'reachable') {
        effective = await changeLiveConfig(d, patch);
      } else {
        settleOfflineRetention();
        setOperationalConfigValue(salidiumHome, configKey, value);
        agreeOfflineRetention();
        effective = await readEffectiveOperationalConfig(d, presence);
      }
    } else if (d && presence === 'reachable') {
      const current = await readEffectiveOperationalConfig(d, presence);
      const query = key ? `?key=${encodeURIComponent(key)}` : '';
      const response = await fetch(`http://127.0.0.1:${d.port}/api/operations/config${query}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'If-Match': String(current.revision),
        },
        signal: AbortSignal.timeout(10_000),
      }).catch(changeNotAnswered);
      if (!response.ok) throw new Error(refusal('configuration', response.status));
      effective = (await response.json()) as EffectiveOperationalConfig;
    } else {
      settleOfflineRetention({ key: configKey });
      resetOperationalConfig(salidiumHome, configKey);
      agreeOfflineRetention();
      effective = await readEffectiveOperationalConfig(d, presence);
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  if (!options.quiet) {
    if (options.json) process.stdout.write(`${JSON.stringify(effective)}\n`);
    else {
      process.stdout.write('Configuration saved.\n');
      renderEffectiveConfig(effective);
    }
  }
  return effective.restartRequired.length > 0 ? 3 : 0;
}

export async function runExplanationsCommand(
  arg: string | undefined,
  answerWithinMs = 10_000,
): Promise<number> {
  if (!arg) {
    const d = readDaemonJson(salidiumHome);
    const presence = await presenceOf(d);
    const state = await currentExplanationState(d, presence);
    const mode = explanationMode(state.effective);
    process.stdout.write(
      `Explanations: ${explanationStateLabel(state)}\n${state.writer ? `Written by: ${state.writer}\n` : ''}${mode.detail}. The list and the page of each session are made on this machine.\nChange with: npx salidium explanations off|when-done|each-reply\n`,
    );
    return 0;
  }
  const cadence = parseExplanationMode(arg);
  if (!cadence) {
    process.stderr.write(
      'Choose off, when-done, or each-reply. Example: npx salidium explanations off\n',
    );
    return 2;
  }
  const { daemon: d, presence } = await presenceForChange(readDaemonJson(salidiumHome));
  if (d && presence === 'unresponsive') {
    process.stderr.write(`${silentDaemon(d)}The setting was not changed.\n`);
    return 1;
  }

  let state: ExplanationState;
  if (d && presence === 'reachable') {
    try {
      const response = await fetch(`http://127.0.0.1:${d.port}/api/settings/explainer`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ cadence }),
        signal: AbortSignal.timeout(answerWithinMs),
      });
      if (!response.ok) {
        process.stderr.write(`daemon refused the explanation setting (${response.status})\n`);
        return 1;
      }
      const settings = ExplainerSettingsSchema.parse(await response.json());
      state = explanationStateFromApi(settings);
    } catch (error) {
      process.stderr.write(
        isTimeout(error)
          ? 'Salidium is busy and has not answered yet, so the change may be made already. `npx salidium explanations` says what is set.\n'
          : 'daemon stopped answering; the explanation setting was not changed\n',
      );
      return 1;
    }
  } else {
    writeSettings(salidiumHome, {
      ...readSettings(salidiumHome),
      explainerCadence: cadence,
    });
    state = localExplanationState();
  }
  const chosen = explanationMode(cadence);
  process.stdout.write(`Saved: ${chosen.label} · ${chosen.detail}\n`);
  if (state.effective !== cadence)
    process.stdout.write(
      'Local only is active because the daemon environment prevents model calls.\n',
    );
  return 0;
}

/** Whether an agent still starts the guardrail of `hook install`, which `uninstall-hooks` leaves. */
function hasGuardrail(target: AgentGuardrailTarget): boolean {
  const { entries } = installAgentGuardrailHooks({
    targets: [target],
    baseDir: userHome,
    env: process.env,
    uninstall: true,
    dryRun: true,
  });
  return entries.some(({ status }) => status === 'would-remove');
}

export async function runHooksCommand(
  cmd: 'install-hooks' | 'uninstall-hooks',
  arg: string | undefined,
): Promise<number> {
  const remove = cmd === 'uninstall-hooks';
  const context: IntegrationContext = { userHome, salidiumHome };
  const explicit = arg && arg !== 'all' ? integrationById(arg) : undefined;
  if (arg && arg !== 'all' && !explicit) {
    process.stderr.write(`unknown provider: ${arg}\n`);
    return 2;
  }
  let targets = explicit
    ? [explicit]
    : providerIntegrations.filter((provider) => provider.detect(context).detected);
  if (targets.length === 0) {
    process.stdout.write('no supported coding agents detected\n');
    return 1;
  }
  if (!remove) {
    const unavailable = targets.filter((provider) => !provider.liveHooksSupported(context));
    for (const provider of unavailable) {
      process.stdout.write(
        `${provider.name}: skipped. Native Windows uses transcript history only; POSIX live hooks were not installed\n`,
      );
    }
    targets = targets.filter((provider) => provider.liveHooksSupported(context));
    if (targets.length === 0) return 1;
  }
  let failed = false;
  for (const provider of targets) {
    let r: ReturnType<typeof provider.install>;
    try {
      r = remove ? provider.remove(context) : provider.install(context);
    } catch (error) {
      // The settings of one agent say nothing about those of the next.
      failed = true;
      process.stderr.write(
        `${provider.name}: not ${remove ? 'removed' : 'connected'}. ${error instanceof Error ? error.message : String(error)}\n`,
      );
      continue;
    }
    process.stdout.write(
      `${provider.name}: ${remove ? 'removed' : 'connected'}${r.changed ? '' : ' (no change)'} → ${r.settingsPath}\n`,
    );
    if (r.note) process.stdout.write(`  note: ${r.note}\n`);
    if (remove && hasGuardrail(provider.id))
      process.stdout.write(
        `  note: the guardrail that checks each edit is still there. \`npx salidium hook uninstall ${provider.id}\` removes it\n`,
      );
    if (!remove) {
      for (const validation of provider.validate(context)) {
        if (validation.level === 'attention')
          process.stdout.write(`  needs attention: ${validation.message}\n`);
        // Someone who typed `install-hooks codex` is asking about the hooks, so the standing
        // caveat belongs in the answer also when this run changed no file. A change has said it.
        else if (validation.level === 'info' && !r.note)
          process.stdout.write(`  note: ${validation.message}\n`);
      }
    }
  }
  return failed ? 1 : 0;
}

/** This copy of the program, its folder and whose login items they are. */
export const serviceOptions = {
  home: salidiumHome,
  userHome,
  currentScript: process.argv[1] ?? '',
  version: VERSION,
};

export async function serviceCommand(
  action: string | undefined,
  options: { json: boolean; quiet: boolean },
): Promise<number> {
  const command = action ?? 'status';
  if (!['install', 'status', 'enable', 'disable', 'uninstall'].includes(command)) {
    process.stderr.write('service accepts install, status, enable, disable, or uninstall\n');
    return 2;
  }
  if (command === 'status') {
    const state = inspectMacOSService(serviceOptions);
    if (!options.quiet) {
      if (options.json) process.stdout.write(`${JSON.stringify(state)}\n`);
      else
        process.stdout.write(`${describeMacOSService(state, serviceOptions.version).join('\n')}\n`);
    }
    return state.installed &&
      state.enabled &&
      state.daemonLoaded &&
      state.menuLoaded &&
      !serviceStateProblem(state, serviceOptions.version)
      ? 0
      : 1;
  }
  if (platform() !== 'darwin') {
    process.stderr.write('always-on mode is currently available on macOS only\n');
    return 2;
  }

  if (command === 'install') {
    validateDaemonEnvironment();
    prepareMacOSService(serviceOptions);
    const stopped = await stopDaemon(RUN_THIS_AGAIN);
    const left = daemonLeft(stopped);
    if (left) {
      process.stderr.write(`The login service was prepared but not activated. ${left}\n`);
      return 1;
    }
    await implicitlyResumeCollection();
    const paths = activateMacOSService(serviceOptions);
    const running = await ensureDaemon();
    if (!options.quiet) sayPauseGoesOn();
    if (!options.quiet) {
      if (options.json)
        process.stdout.write(
          `${JSON.stringify({ installed: true, enabled: true, pid: running.pid, paths })}\n`,
        );
      else
        process.stdout.write(
          `Always-on mode installed. Salidium keeps running in the background (pid ${running.pid}); see it in the menu bar or with \`npx salidium status\`, and stop it any time with \`npx salidium stop\` or \`npx salidium service disable\`.\nData remains in ${salidiumHome}.\nDisable: npx salidium service disable\nRemove service files: npx salidium service uninstall\n`,
        );
    }
    return 0;
  }

  if (command === 'enable') {
    validateDaemonEnvironment();
    const before = inspectMacOSService(serviceOptions);
    if (before.manifestInvalid) {
      process.stderr.write(`${serviceStateProblem(before, serviceOptions.version)}\n`);
      return 1;
    }
    if (!before.installed) {
      process.stderr.write('always-on mode is not installed; run `npx salidium service install`\n');
      return 1;
    }
    const advice = serviceRuntimeAdvice(before, serviceOptions.version);
    if (advice) {
      process.stderr.write(`${advice}\n`);
      return 1;
    }
    const stopped = await stopDaemon(RUN_THIS_AGAIN);
    const left = daemonLeft(stopped);
    if (left) {
      process.stderr.write(`Always-on mode was not enabled. ${left}\n`);
      return 1;
    }
    await implicitlyResumeCollection();
    activateMacOSService(serviceOptions);
    const running = await ensureDaemon();
    if (!options.quiet) sayPauseGoesOn();
    if (!options.quiet)
      process.stdout.write(
        options.json
          ? `${JSON.stringify({ installed: true, enabled: true, pid: running.pid })}\n`
          : `Always-on mode enabled. Salidium is running (pid ${running.pid}).\n`,
      );
    return 0;
  }

  const before = inspectMacOSService(serviceOptions);
  if (before.manifestInvalid) {
    process.stderr.write(`${serviceStateProblem(before, serviceOptions.version)}\n`);
    return 1;
  }
  if (before.leftBehind && command === 'disable') {
    process.stderr.write(`${serviceStateProblem(before, serviceOptions.version)}\n`);
    return 1;
  }
  if (!before.installed && !(before.leftBehind && command === 'uninstall')) {
    if (!options.quiet)
      process.stdout.write(
        options.json
          ? `${JSON.stringify({ installed: false, enabled: false, removed: false })}\n`
          : 'Always-on mode is not installed.\n',
      );
    return 0;
  }
  if (existsSync(salidiumHome)) await setCollectionState('pause', 'stop');
  const stopped = await stopDaemon(RUN_THIS_AGAIN);
  if (command === 'disable') {
    disableMacOSService(serviceOptions);
    // Taking it out of the login service can have ended it too.
    const left = stopped && gone(stopped.pid) ? undefined : daemonLeft(stopped, '');
    if (!options.quiet && left) process.stderr.write(`${left}\n`);
    if (!options.quiet)
      process.stdout.write(
        options.json
          ? `${JSON.stringify({ installed: true, enabled: false, daemonStopped: !left })}\n`
          : `Always-on mode disabled. ${left ? 'The menu bar is' : 'Salidium and its menu bar are'} stopped; reports and settings remain in ${salidiumHome}.\nEnable again: npx salidium service enable\n`,
      );
    return left ? 1 : 0;
  }

  const paths = uninstallMacOSService(serviceOptions);
  const left = stopped && gone(stopped.pid) ? undefined : daemonLeft(stopped, '');
  if (!options.quiet && left) process.stderr.write(`${left}\n`);
  if (!options.quiet)
    process.stdout.write(
      options.json
        ? `${JSON.stringify({ installed: false, removed: true, dataHome: salidiumHome })}\n`
        : `Always-on service files removed from ${paths.root}. Reports and settings were kept in ${salidiumHome}.\n`,
    );
  return left ? 1 : 0;
}

async function confirmSetup(question: string, color: boolean): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await prompt.question(`${question} [y/N] `);
      return /^(y|yes)$/i.test(answer.trim());
    } finally {
      prompt.close();
    }
  }

  const ui = new TerminalUi(color);
  const input = process.stdin;
  const output = process.stdout;
  const wasRaw = Boolean(input.isRaw);
  let selected = false;

  const render = () => output.write(`\u001b[?25l\r\u001b[2K${ui.choice(question, selected)}`);

  return new Promise<boolean>((resolve, reject) => {
    const finish = (decision: boolean) => {
      input.off('data', onData);
      input.setRawMode(wasRaw);
      if (!wasRaw) input.pause();
      render();
      output.write('\u001b[?25h\n');
      resolve(decision);
    };
    const onData = (data: Buffer | string) => {
      const result = consentKeyResult(String(data), selected);
      selected = result.selected;
      if (result.aborted) {
        input.off('data', onData);
        input.setRawMode(wasRaw);
        if (!wasRaw) input.pause();
        output.write('\u001b[?25h\n');
        reject(new Error('Aborted with Ctrl+C'));
        return;
      }
      if (result.decision !== undefined) {
        finish(result.decision);
        return;
      }
      render();
    };

    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    render();
  });
}

async function selectTerminalOption(
  question: string,
  options: readonly string[],
  initialIndex: number,
  color: boolean,
): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return initialIndex;

  const ui = new TerminalUi(color);
  const input = process.stdin;
  const output = process.stdout;
  const wasRaw = Boolean(input.isRaw);
  let selectedIndex = initialIndex;

  const render = () =>
    output.write(`\u001b[?25l\r\u001b[2K${ui.choices(question, options, selectedIndex)}`);

  return new Promise<number>((resolve, reject) => {
    const finish = (decision: number) => {
      input.off('data', onData);
      input.setRawMode(wasRaw);
      if (!wasRaw) input.pause();
      selectedIndex = decision;
      render();
      output.write('\u001b[?25h\n');
      resolve(decision);
    };
    const onData = (data: Buffer | string) => {
      const result = selectionKeyResult(String(data), selectedIndex, options.length);
      selectedIndex = result.selectedIndex;
      if (result.aborted) {
        input.off('data', onData);
        input.setRawMode(wasRaw);
        if (!wasRaw) input.pause();
        output.write('\u001b[?25h\n');
        reject(new Error('Aborted with Ctrl+C'));
        return;
      }
      if (result.decision !== undefined) {
        finish(result.decision);
        return;
      }
      render();
    };

    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
    render();
  });
}

const attentionIn = (validations: readonly IntegrationValidation[]) =>
  validations.filter(({ level }) => level === 'attention');

function sayAttention(validations: readonly IntegrationValidation[]): void {
  for (const { message } of attentionIn(validations))
    process.stdout.write(`Needs attention: ${message}.\n`);
}

export async function runUpCommand(options: {
  assumeYes: boolean;
  noOpen: boolean;
}): Promise<number> {
  const context: IntegrationContext = { userHome, salidiumHome };
  const color = supportsTerminalColor(Boolean(process.stdout.isTTY));
  const firstRun = !existsSync(daemonPaths(salidiumHome).db);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const opensBrowser = !options.noOpen && Boolean(process.stdout.isTTY);
  const hasWindow = interactive && opensBrowser && canOpenBrowser();
  // The window asks the same with a picture of what each choice does, so nothing is asked twice.
  const asksThere = hasWindow && !options.assumeYes && setupComesUp(salidiumHome);
  if (asksThere) {
    sayAttention(essentialValidations());
    const running = await ensureDaemon();
    openBrowser(uiUrl(running));
    process.stdout.write(new TerminalUi(color).setup(printedUrl(running)));
    return 0;
  }
  const onboarding = await runFirstRunOnboarding(
    context,
    {
      interactive,
      color,
      confirm: (question) => confirmSetup(question, color),
      select: (question, optionsList, selectedIndex) =>
        selectTerminalOption(question, optionsList, selectedIndex, color),
      write: (text) => process.stdout.write(text),
    },
    {
      assumeYes: options.assumeYes,
      firstRun,
      repairOnly: hasWindow && !firstRun && !options.assumeYes,
    },
  );
  // Where nobody was asked nothing is stored, so the setup comes up once somebody opens the page.
  if (onboarding.explainerCadence && (interactive || options.assumeYes)) {
    writeSettings(salidiumHome, {
      ...readSettings(salidiumHome),
      explainerCadence: onboarding.explainerCadence,
    });
  }
  // `--yes` answers it also where an earlier start left it waiting for somebody.
  if (options.assumeYes && setupComesUp(salidiumHome)) finishSetup(salidiumHome);
  const systemAttention = attentionIn(essentialValidations());
  if (systemAttention.length > 0 && onboarding.presented) {
    const ui = new TerminalUi(color);
    process.stdout.write(ui.section('System'));
    for (const validation of systemAttention.slice(0, -1))
      process.stdout.write(ui.item('!', validation.message, 'warn'));
    const last = systemAttention.at(-1);
    if (last) process.stdout.write(ui.close('!', last.message, 'warn'));
  } else {
    sayAttention(systemAttention);
  }
  // An update takes along what starts at login. Until the new copy is built the old one goes on.
  if (loginCopyIsOlder(serviceOptions)) {
    process.stdout.write(`updating what starts at login to ${VERSION}\n`);
    const code = await serviceCommand('install', { json: false, quiet: true });
    if (code !== 0) return code;
  }
  const running = await ensureDaemon();
  if (opensBrowser) openBrowser(uiUrl(running));
  const url = uiUrl(running);
  const ui = new TerminalUi(color);
  const state = await currentExplanationState(running, 'reachable');
  if (onboarding.presented) {
    process.stdout.write(ui.open(printedUrl(running), opensBrowser, firstRun));
  } else if (process.stdout.isTTY) {
    const mode = explanationMode(state.effective);
    process.stdout.write(ui.running(mode.label, mode.detail));
    process.stdout.write(ui.open(url, !options.noOpen));
  } else {
    process.stdout.write(`${printedUrl(running)}\n`);
  }
  return 0;
}
