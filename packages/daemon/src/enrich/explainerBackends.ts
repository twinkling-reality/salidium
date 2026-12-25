import { type ChildProcess, type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveTrustedExecutable, trustedPathEntries } from '@salidium/adapter-kit';
import {
  type ExplainerBackend as ExplainerBackendSelection,
  ExplainerModelSchema,
  type ExplainerRoute,
  type ExplainerRouteBackend,
  type ProviderId,
} from '@salidium/protocol';
import {
  acquireExplainerSlot,
  MAX_EXPLAINER_OUTPUT_BYTES,
  MAX_EXPLAINER_PROCESSES,
} from './explainerCapacity.ts';
import { explainerFolder } from './explainerFolder.ts';
import {
  createOllamaExplainerBackend,
  ollamaGeneratorLabel,
  resolveOllamaEndpoint,
} from './ollamaBackend.ts';

export type ExplainerMode = 'auto' | 'claude' | 'codex' | 'ollama' | 'off';

export const DEFAULT_CLAUDE_EXPLAINER_MODEL = 'claude-haiku-4-5-20251001';
export const DEFAULT_CODEX_EXPLAINER_MODEL = 'Codex CLI default (not pinned)';

export interface ExplainerBackendRequest {
  prompt: string;
  evidence: string;
  schema: unknown;
  model?: string;
  timeoutMs: number;
  /** Cancels a provider process when the user disables explanations or stops Salidium. */
  signal?: AbortSignal;
}

export interface ExplainerBackendResult {
  output: string;
  /** Human-readable generator label carried into explanation provenance. */
  model: string;
}

export { MAX_EXPLAINER_OUTPUT_BYTES, MAX_EXPLAINER_PROCESSES };

/**
 * A generator turns bounded evidence into the shared explanation schema. It does not ingest agent
 * records, read the repository, or decide what is verified. New model providers implement only
 * this interface; the event parser and visual language stay unchanged.
 */
export interface ExplainerBackend {
  id: string;
  isAvailable(environment?: NodeJS.ProcessEnv): boolean;
  generate(request: ExplainerBackendRequest): Promise<ExplainerBackendResult>;
}

interface ProcessInvocation {
  command: string;
  args: string[];
  input?: string;
  model: string;
}

function explainerCwd(): string {
  const dir = explainerFolder();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Helper processes that run now. Each leads its own process group. */
const running = new Set<ChildProcess>();
/** How long a helper has to end by itself. Killed at once, Claude Code leaves a file behind. */
const GRACE_MS = 2_000;
/** How long its output may still come when it has ended, as from a wrapper that also logs it. */
const LAST_WORDS_MS = 1_000;

/** Whether the signal reached the group: a helper and everything it started. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false;
  try {
    return process.kill(-child.pid, signal);
  } catch {
    // Windows knows no groups. There the helper itself is ended.
    return signal === 0 ? false : child.kill(signal);
  }
}

/**
 * Ends a helper and everything it started. An npm install of Codex is a small wrapper around the
 * real program, and ending the wrapper alone leaves the program running with the prompt.
 */
async function endGroup(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    signalGroup(child, signal);
    const last = performance.now() + GRACE_MS;
    while (performance.now() < last) {
      const ended = child.exitCode !== null || child.signalCode !== null;
      if (ended && !signalGroup(child, 0)) return;
      await sleep(20);
    }
  }
}

// A group of its own no longer gets the interrupt of the terminal the daemon was started in.
process.once('exit', () => {
  for (const child of running) signalGroup(child, 'SIGKILL');
});

export interface HelperCall {
  command: string;
  args: string[];
  cwd: string;
  environment: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs: number;
  /** Its output is refused above that, before it can grow memory or reach JSON parsing. */
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export type HelperEnd =
  | { how: 'exit'; code: number | null; out: string; err: string }
  | { how: 'time' }
  | { how: 'canceled' }
  | { how: 'too much' }
  | { how: 'not started'; error: Error };

export interface Helper {
  /** Known as soon as it is decided, also while the program is still being ended. */
  end: Promise<HelperEnd>;
  /** Nothing of it runs any more. */
  gone: Promise<void>;
}

/** Starts a program that reads one text and prints one, and leaves nothing of it behind. */
export function startHelper(call: HelperCall): Helper {
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(call.command, call.args, {
      cwd: call.cwd,
      env: call.environment,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
  } catch (error) {
    return {
      end: Promise.resolve({ how: 'not started', error: error as Error }),
      gone: Promise.resolve(),
    };
  }
  running.add(child);
  let ending: Promise<void> | undefined;
  const { promise: gone, resolve: allGone } = Promise.withResolvers<void>();
  const stop = () => {
    if (ending) return;
    ending = endGroup(child).finally(() => {
      running.delete(child);
      allGone();
    });
  };
  const end = new Promise<HelperEnd>((resolve) => {
    let out = '';
    let err = '';
    let outBytes = 0;
    const settle = (how: HelperEnd) => {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', cancel);
      stop();
      resolve(how);
    };
    const cancel = () => settle({ how: 'canceled' });
    const timer = setTimeout(() => settle({ how: 'time' }), call.timeoutMs);
    call.signal?.addEventListener('abort', cancel, { once: true });
    if (call.signal?.aborted) cancel();
    child.stdout.setEncoding('utf8').on('data', (data: string) => {
      outBytes += Buffer.byteLength(data);
      if (outBytes > call.maxOutputBytes) settle({ how: 'too much' });
      else out += data;
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      // The end says what went wrong; what comes before it can be the whole prompt.
      err = (err + data).slice(-MAX_FAILURE_TEXT);
    });
    child.on('error', (error) => settle({ how: 'not started', error }));
    // What it left in the background belongs to nobody, and can hold its output open. When it ended
    // well without a word, that is the program itself: this was only a wrapper that started it.
    child.on('exit', (code) => {
      const leave = () => {
        stop();
        // A child in a group of its own still holds the output open. With this it is closed here.
        void gone
          .then(() => sleep(100))
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
          });
      };
      // Its last words can lie in the pipe when it is known that it ended.
      setImmediate(() => {
        if (code !== 0 || outBytes > 0) setTimeout(leave, LAST_WORDS_MS).unref();
      });
    });
    child.on('close', (code) => settle({ how: 'exit', code, out, err }));
    // A helper that ends before it has read everything says why with its exit code.
    child.stdin.on('error', () => {});
    child.stdin.end(call.input);
  });
  return { end, gone };
}

/** Ends every helper that still runs. For a daemon that stops: it waits until they are gone. */
export async function endHelpers(): Promise<void> {
  await Promise.all([...running].map(endGroup));
}

/**
 * What a helper sees of the environment. Both Claude Code and Codex can fire their configured hooks:
 * the mark keeps this run out of the record. A package runner puts the bins of the project in front
 * of the path. The program and its children see only the path on which the program was found.
 */
export const helperEnvironment = (
  environment: NodeJS.ProcessEnv = process.env,
  untrustedRoots?: readonly string[],
): NodeJS.ProcessEnv => ({
  ...environment,
  PATH: trustedPathEntries({ environment, untrustedRoots }).join(delimiter),
  SALIDIUM_INTERNAL: '1',
});

/** Room for a prompt at its limit and what the helper says after it. */
const MAX_FAILURE_TEXT = 64 * 1024;

const FAILURE_REASONS: ReadonlyArray<readonly [reason: string, says: RegExp]> = [
  [
    'not signed in',
    /\b(?:401|unauthori[sz]ed|not logged in|log ?in|sign ?in|api key|authenticat)/i,
  ],
  ['limit reached', /\b(?:429|rate limit|usage limit|quota|too many requests|credit)/i],
  ['no connection', /\b(?:ENOTFOUND|ECONN\w+|ETIMEDOUT|network|offline|dns|connect(?:ion)?)\b/i],
  ['option refused', /\b(?:unexpected argument|unknown (?:option|feature|flag)|unrecognized)/i],
  ['model refused', /\bmodel\b/i],
];

/**
 * Why a helper failed, in fixed words only. `codex exec` prints the whole prompt on its error
 * stream, so none of that stream may reach an error, the log or the diagnostic bundle.
 */
function failureReason(stderr: string, sent: string): string {
  const own = stderr.split(sent.trim()).join(' ').slice(-1_000);
  return FAILURE_REASONS.find(([, says]) => says.test(own))?.[0] ?? 'reason not recognized';
}

/** Why there is no answer, in fixed words only. */
function helperFailure(end: HelperEnd, call: HelperCall): Error {
  if (end.how === 'not started') return end.error;
  if (end.how !== 'exit')
    return new Error(
      {
        time: `explainer timed out after ${call.timeoutMs}ms`,
        canceled: 'explainer canceled',
        'too much': `explainer output exceeded ${call.maxOutputBytes} bytes`,
      }[end.how],
    );
  const reason = failureReason(end.err, call.input ?? '');
  return new Error(`${basename(call.command)} exited ${end.code}: ${reason}`);
}

async function runProcess(
  { command, args, input }: ProcessInvocation,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const release = acquireExplainerSlot();
  // A canceled call was replaced, or nobody wants it. The next one does not wait until it is gone.
  signal?.addEventListener('abort', release, { once: true });
  try {
    const call: HelperCall = {
      command,
      args,
      cwd: explainerCwd(),
      environment: helperEnvironment(),
      input,
      timeoutMs,
      maxOutputBytes: MAX_EXPLAINER_OUTPUT_BYTES,
      signal,
    };
    const helper = startHelper(call);
    const end = await helper.end;
    // Its place is free only when nothing of it runs any more, except after a cancel.
    await helper.gone;
    if (end.how === 'exit' && end.code === 0) return end.out;
    throw helperFailure(end, call);
  } finally {
    signal?.removeEventListener('abort', release);
    release();
  }
}

export function buildClaudeInvocation(
  request: ExplainerBackendRequest,
  command = 'claude',
): ProcessInvocation {
  const model = request.model ?? DEFAULT_CLAUDE_EXPLAINER_MODEL;
  return {
    command,
    args: [
      '-p',
      // Remove project/user customization before any untrusted evidence reaches Claude.
      '--safe-mode',
      '--no-session-persistence',
      '--model',
      model,
      '--json-schema',
      JSON.stringify(request.schema),
      // Claude's print mode can otherwise use every built-in tool without an approval prompt.
      '--tools',
      '',
    ],
    input: `${request.prompt} ${request.evidence}`,
    model,
  };
}

export function buildCodexInvocation(
  request: ExplainerBackendRequest,
  schemaPath: string,
  command = 'codex',
): ProcessInvocation {
  const disabledFeatures = [
    'shell_tool',
    'unified_exec',
    'hooks',
    'apps',
    'plugins',
    'remote_plugin',
    'plugin_sharing',
    'multi_agent',
    'multi_agent_v2',
    'browser_use',
    'browser_use_external',
    'browser_use_full_cdp_access',
    'in_app_browser',
    'computer_use',
    'image_generation',
    'code_mode_host',
    'workspace_dependencies',
    'skill_search',
    'skill_mcp_dependency_install',
    'tool_call_mcp_elicitation',
    'tool_suggest',
    'auth_elicitation',
    'goals',
    'memories',
    'shell_snapshot',
  ] as const;
  const args = [
    'exec',
    '--ephemeral',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    // Web search and image reads, each as older and as newer versions name it. A version ignores a
    // setting whose name it does not know, but ends at a feature flag that it does not know.
    '-c',
    'tools.web_search=false',
    '-c',
    'web_search="disabled"',
    '-c',
    'tools.view_image=false',
    '-c',
    'features.view_image=false',
    // What Codex would send or ask for beside the request itself.
    '-c',
    'analytics.enabled=false',
    '-c',
    'feedback.enabled=false',
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    'otel.exporter="none"',
    '--output-schema',
    schemaPath,
  ];
  // Remove every current built-in capability that can read, transmit, delegate, customize or act
  // on evidence. Older Codex versions reject unknown flags and fail closed to the deterministic
  // report rather than silently running with a wider tool surface.
  for (const feature of disabledFeatures) args.push('--disable', feature);
  if (request.model) args.push('--model', request.model);
  args.push('-');
  return {
    command,
    args,
    input: `${request.prompt} ${request.evidence}`,
    model: request.model ?? DEFAULT_CODEX_EXPLAINER_MODEL,
  };
}

function createClaudeExplainerBackend(resolvedCommand?: string): ExplainerBackend {
  return {
    id: 'claude',
    isAvailable: (environment) => resolveTrustedExecutable('claude', { environment }) !== undefined,
    async generate(request) {
      const command = resolvedCommand ?? resolveTrustedExecutable('claude');
      if (!command) throw new Error('trusted claude command is unavailable');
      const invocation = buildClaudeInvocation(request, command);
      return {
        output: await runProcess(invocation, request.timeoutMs, request.signal),
        model: invocation.model,
      };
    },
  };
}

function createCodexExplainerBackend(resolvedCommand?: string): ExplainerBackend {
  return {
    id: 'codex',
    isAvailable: (environment) => resolveTrustedExecutable('codex', { environment }) !== undefined,
    async generate(request) {
      const command = resolvedCommand ?? resolveTrustedExecutable('codex');
      if (!command) throw new Error('trusted codex command is unavailable');
      const schemaPath = join(explainerCwd(), 'explanation-schema.json');
      writeFileSync(schemaPath, JSON.stringify(request.schema), { mode: 0o600 });
      const invocation = buildCodexInvocation(request, schemaPath, command);
      return {
        output: await runProcess(invocation, request.timeoutMs, request.signal),
        model: invocation.model,
      };
    },
  };
}

export const claudeExplainerBackend = createClaudeExplainerBackend();
export const codexExplainerBackend = createCodexExplainerBackend();

/**
 * The writers `auto` may choose between. `ollama` is deliberately absent: a local model is used
 * only when it is selected by name, never as a fallback for a missing CLI.
 */
const AUTO_BACKEND_IDS = ['claude', 'codex'] as const;

/**
 * The writers that can run now. The Ollama route is present only when its address is loopback and
 * a model is named, because it has no default model to fall back to.
 */
function resolvedBuiltInBackends(
  environment: NodeJS.ProcessEnv,
  model?: string,
): ExplainerBackend[] {
  const claude = resolveTrustedExecutable('claude', { environment });
  const codex = resolveTrustedExecutable('codex', { environment });
  const ollama = model !== undefined && resolveOllamaEndpoint(environment).ok;
  return [
    ...(claude ? [createClaudeExplainerBackend(claude)] : []),
    ...(codex ? [createCodexExplainerBackend(codex)] : []),
    ...(ollama ? [createOllamaExplainerBackend(environment)] : []),
  ];
}

export function configuredExplainerMode(environment = process.env): ExplainerMode | 'invalid' {
  return environmentExplainerMode(environment) ?? 'auto';
}

/** An explicit process-level override, kept separate from the stored browser choice. */
export function environmentExplainerMode(
  environment: NodeJS.ProcessEnv = process.env,
): ExplainerMode | 'invalid' | undefined {
  // Preserve the original opt-out even after adding provider selection.
  if (environment.SALIDIUM_EXPLAIN === '0') return 'off';
  if (environment.SALIDIUM_EXPLAINER === undefined) return undefined;
  const value = environment.SALIDIUM_EXPLAINER.trim().toLowerCase();
  return value === 'auto' ||
    value === 'claude' ||
    value === 'codex' ||
    value === 'ollama' ||
    value === 'off'
    ? value
    : 'invalid';
}

/** The selected backend after the daemon's launch environment has had the final say. */
export function effectiveExplainerMode(
  stored: ExplainerBackendSelection,
  environment: NodeJS.ProcessEnv = process.env,
): ExplainerMode | 'invalid' {
  return environmentExplainerMode(environment) ?? stored;
}

function validModel(value: string | null | undefined): string | undefined {
  if (value == null) return undefined;
  const parsed = ExplainerModelSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** The optional model override after the launch environment has had the final say. */
export function effectiveExplainerModel(
  stored: string | null,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return environment.SALIDIUM_EXPLAIN_MODEL === undefined
    ? validModel(stored)
    : validModel(environment.SALIDIUM_EXPLAIN_MODEL);
}

/** Providers whose sessions an agent CLI may explain: the agents those CLIs belong to. */
const HOSTED_EXPLAINABLE_PROVIDERS: ReadonlySet<ProviderId> = new Set(['claude-code', 'codex']);

/**
 * A hosted writer never explains a session it does not belong to. OpenCode is the usual case:
 * it is often run on a local model, so Claude and Codex are refused before any attempt. The local
 * Ollama writer, when that is the stored choice, is not a refusal.
 */
export function hostedExplanationRefused(
  provider: ProviderId,
  choice: { backend: ExplainerBackendSelection; model: string | null },
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const mode = effectiveExplainerMode(choice.backend, environment);
  if (mode === 'off' || mode === 'invalid' || mode === 'ollama') return false;
  return !HOSTED_EXPLAINABLE_PROVIDERS.has(provider);
}

export function chooseExplainerBackendId(
  sourceProvider: ProviderId,
  mode: ExplainerMode | 'invalid',
  available: ReadonlySet<string>,
): string | undefined {
  if (mode === 'off' || mode === 'invalid') return undefined;
  // An explicit choice is that writer or nothing. Selecting `ollama` and finding it unavailable
  // must never fall through to a CLI that could contact a hosted service.
  if (mode === 'ollama') return available.has(mode) ? mode : undefined;
  // A CLI writer may call a hosted model. Sessions from any other provider (OpenCode is often run
  // on local models so that nothing leaves the machine) are never routed to one; the local
  // Ollama writer, when the person selected it, is their only explainer.
  if (!HOSTED_EXPLAINABLE_PROVIDERS.has(sourceProvider)) return undefined;
  if (mode !== 'auto') return available.has(mode) ? mode : undefined;

  const matching = sourceProvider === 'codex' ? 'codex' : 'claude';
  if (available.has(matching)) return matching;
  return AUTO_BACKEND_IDS.find((id) => available.has(id));
}

export function resolveExplainerBackend(
  sourceProvider: ProviderId,
  environment = process.env,
  mode: ExplainerMode | 'invalid' = configuredExplainerMode(environment),
): ExplainerBackend | undefined {
  // When the local route is selected it is always the backend that runs, even without a model or
  // with a refused address: its own refusal is then recorded as a failed attempt, as a CLI failure
  // is, and nothing else is ever tried in its place.
  if (mode === 'ollama') return createOllamaExplainerBackend(environment);
  const backends = resolvedBuiltInBackends(environment);
  const available = new Set(backends.map((backend) => backend.id));
  const id = chooseExplainerBackendId(sourceProvider, mode, available);
  return backends.find((backend) => backend.id === id);
}

export interface ExplainedConfiguration {
  mode: ExplainerMode | 'invalid';
  model: string | undefined;
  backendLocked: boolean;
  modelLocked: boolean;
  availableBackends: ExplainerRouteBackend[];
  routes: { claudeCode: ExplainerRoute; codex: ExplainerRoute };
  /** Present when the Ollama route is in force, so a refused address can say why. */
  ollama?: { endpoint: string | null; refused: string | null };
}

/**
 * One account of what the next explanation will use, shared by the runtime and the settings UI.
 * A route is absent rather than guessed when the selected CLI is not installed.
 */
export function explainedConfiguration(
  storedBackend: ExplainerBackendSelection,
  storedModel: string | null,
  environment: NodeJS.ProcessEnv = process.env,
): ExplainedConfiguration {
  const mode = effectiveExplainerMode(storedBackend, environment);
  const model = effectiveExplainerModel(storedModel, environment);
  const availableBackends = resolvedBuiltInBackends(
    environment,
    mode === 'ollama' ? model : undefined,
  ).map((backend) => backend.id) as ExplainerRouteBackend[];
  const available = new Set<string>(availableBackends);
  const route = (provider: ProviderId): ExplainerRoute => {
    const backend = chooseExplainerBackendId(provider, mode, available);
    if (backend === 'ollama' && model) return { backend, model: ollamaGeneratorLabel(model) };
    if (backend !== 'claude' && backend !== 'codex') return { backend: null, model: null };
    return {
      backend,
      model:
        model ??
        (backend === 'claude' ? DEFAULT_CLAUDE_EXPLAINER_MODEL : DEFAULT_CODEX_EXPLAINER_MODEL),
    };
  };
  const endpoint = mode === 'ollama' ? resolveOllamaEndpoint(environment) : undefined;
  return {
    mode,
    model,
    backendLocked: environmentExplainerMode(environment) !== undefined,
    modelLocked: environment.SALIDIUM_EXPLAIN_MODEL !== undefined,
    availableBackends,
    routes: { claudeCode: route('claude-code'), codex: route('codex') },
    ...(endpoint
      ? {
          ollama: endpoint.ok
            ? { endpoint: endpoint.label, refused: null }
            : { endpoint: null, refused: endpoint.reason },
        }
      : {}),
  };
}

export interface ExplainerStatus {
  mode: ExplainerMode | 'invalid';
  available: string[];
  claudeCode: string | null;
  codex: string | null;
}

/** A side-effect-free diagnostic; executable presence does not imply that the CLI is authenticated. */
export function getExplainerStatus(environment = process.env): ExplainerStatus {
  const model = effectiveExplainerModel(null, environment);
  const available = resolvedBuiltInBackends(environment, model).map((backend) => backend.id);
  const set = new Set(available);
  const mode = configuredExplainerMode(environment);
  return {
    mode,
    available,
    claudeCode: chooseExplainerBackendId('claude-code', mode, set) ?? null,
    codex: chooseExplainerBackendId('codex', mode, set) ?? null,
  };
}
