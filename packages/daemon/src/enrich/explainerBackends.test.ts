import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildClaudeInvocation,
  buildCodexInvocation,
  chooseExplainerBackendId,
  configuredExplainerMode,
  DEFAULT_CODEX_EXPLAINER_MODEL,
  type ExplainerBackendRequest,
  effectiveExplainerMode,
  effectiveExplainerModel,
  endHelpers,
  hostedExplanationRefused,
  MAX_EXPLAINER_PROCESSES,
  resolveExplainerBackend,
  startHelper,
} from './explainerBackends.ts';

/** A program can take long to start while the suite runs. */
const WAIT = { timeout: 15_000 };

const request: ExplainerBackendRequest = {
  prompt: '[salidium-explainer] Explain this.',
  evidence: '{"ask":"Fix it"}',
  schema: { type: 'object' },
  timeoutMs: 60_000,
};

describe('explainer backend selection', () => {
  it('uses the source provider when both local CLIs are available', () => {
    const available = new Set(['claude', 'codex']);
    expect(chooseExplainerBackendId('claude-code', 'auto', available)).toBe('claude');
    expect(chooseExplainerBackendId('codex', 'auto', available)).toBe('codex');
  });

  it('falls back to the available local CLI in auto mode', () => {
    expect(chooseExplainerBackendId('claude-code', 'auto', new Set(['codex']))).toBe('codex');
    expect(chooseExplainerBackendId('codex', 'auto', new Set(['claude']))).toBe('claude');
  });

  it('never sends a session from another provider to an agent CLI, only to a chosen local model', () => {
    const available = new Set(['claude', 'codex', 'ollama']);
    for (const mode of ['auto', 'claude', 'codex'] as const)
      expect(chooseExplainerBackendId('salidium/opencode', mode, available)).toBeUndefined();
    expect(chooseExplainerBackendId('salidium/opencode', 'ollama', available)).toBe('ollama');
    expect(hostedExplanationRefused('salidium/opencode', { backend: 'codex', model: null })).toBe(
      true,
    );
    expect(
      hostedExplanationRefused('salidium/opencode', { backend: 'ollama', model: 'local:1b' }),
    ).toBe(false);
    expect(hostedExplanationRefused('claude-code', { backend: 'codex', model: null })).toBe(false);
  });

  it('does not substitute another provider when one is explicitly configured', () => {
    expect(chooseExplainerBackendId('codex', 'claude', new Set(['codex']))).toBeUndefined();
  });

  it('keeps the original opt-out and rejects unknown configuration', () => {
    expect(configuredExplainerMode({ SALIDIUM_EXPLAIN: '0' })).toBe('off');
    expect(configuredExplainerMode({ SALIDIUM_EXPLAINER: 'gemini' })).toBe('invalid');
  });

  it('uses stored helper and model choices unless the launch environment overrides them', () => {
    expect(effectiveExplainerMode('codex', {})).toBe('codex');
    expect(effectiveExplainerMode('codex', { SALIDIUM_EXPLAINER: 'claude' })).toBe('claude');
    expect(effectiveExplainerModel('gpt-5.6-luna', {})).toBe('gpt-5.6-luna');
    expect(effectiveExplainerModel('gpt-5.6-luna', { SALIDIUM_EXPLAIN_MODEL: 'gpt-5.6-sol' })).toBe(
      'gpt-5.6-sol',
    );
  });
});

describe('built-in backend invocations', () => {
  it('keeps the Claude CLI on the same bounded structured-output contract', () => {
    const invocation = buildClaudeInvocation(request, '/trusted/bin/claude');
    expect(invocation.command).toBe('/trusted/bin/claude');
    expect(invocation.args).toContain('--json-schema');
    expect(invocation.args).toContain('--safe-mode');
    expect(invocation.args).toContain('--no-session-persistence');
    expect(invocation.args).toContain('--tools');
    expect(invocation.args[invocation.args.indexOf('--tools') + 1]).toBe('');
    expect(invocation.args.join(' ')).not.toContain(request.prompt);
    expect(invocation.args.join(' ')).not.toContain(request.evidence);
    expect(invocation.input).toContain(request.prompt);
    expect(invocation.input).toContain(request.evidence);
  });

  it('executes the same trusted absolute command that provider detection resolved', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-explainer-command-'));
    const command = join(root, 'claude');
    const previousHome = process.env.SALIDIUM_HOME;
    try {
      writeFileSync(command, '#!/bin/sh\ncat >/dev/null\nprintf %s "$0"\n');
      chmodSync(command, 0o700);
      process.env.SALIDIUM_HOME = join(root, 'state');
      const backend = resolveExplainerBackend('claude-code', {
        PATH: root,
        SALIDIUM_EXPLAINER: 'claude',
      });
      expect(backend).toBeDefined();
      await expect(backend?.generate(request)).resolves.toMatchObject({
        output: realpathSync(command),
      });
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('kills a provider process when the explanation is canceled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-explainer-abort-'));
    const command = join(root, 'claude');
    const previousHome = process.env.SALIDIUM_HOME;
    try {
      writeFileSync(command, '#!/bin/sh\nexec /bin/sleep 30\n');
      chmodSync(command, 0o700);
      process.env.SALIDIUM_HOME = join(root, 'state');
      const backend = resolveExplainerBackend('claude-code', {
        PATH: root,
        SALIDIUM_EXPLAINER: 'claude',
      });
      expect(backend).toBeDefined();
      const controller = new AbortController();
      const startedAt = Date.now();
      const pending = backend?.generate({ ...request, signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await expect(pending).rejects.toThrow('explainer canceled');
      expect(Date.now() - startedAt).toBeLessThan(2_000);
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A stand-in for the Codex CLI, for as long as `use` runs. */
  async function withCodex(script: string, use: (root: string) => Promise<void>): Promise<void> {
    const root = mkdtempSync(join(tmpdir(), 'salidium-explainer-codex-'));
    const previousHome = process.env.SALIDIUM_HOME;
    try {
      writeFileSync(join(root, 'codex'), script);
      chmodSync(join(root, 'codex'), 0o700);
      process.env.SALIDIUM_HOME = join(root, 'state');
      await use(root);
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  }
  const state = (pid: number) => {
    try {
      process.kill(pid, 0);
      return 'running';
    } catch {
      return 'gone';
    }
  };
  const codexIn = (root: string) =>
    resolveExplainerBackend('codex', { PATH: root, SALIDIUM_EXPLAINER: 'codex' });

  it.each([
    ['short', 'usage limit reached, try again', 'limit reached'],
    ['long', 'you are not logged in', 'not signed in'],
    ['long', 'something new', 'reason not recognized'],
  ])(
    'says why a call failed without the %s prompt the CLI printed (%s)',
    async (size, says, reason) => {
      // What `codex exec` does: the whole input on the error stream, then its own words.
      const script = `#!/bin/sh\n/bin/cat >&2\nprintf '\\n%s\\n' '${says}' >&2\nexit 1\n`;
      const secret =
        'Marguerite asked for the merger file; see the api key note and the rate limit.';
      await withCodex(script, async (root) => {
        const evidence = size === 'long' ? `${secret} `.repeat(300) : secret;
        const failure = await codexIn(root)
          ?.generate({ ...request, evidence })
          .then(
            () => 'no failure',
            (error) => String(error),
          );
        expect(failure).toBe(`Error: codex exited 1: ${reason}`);
      });
    },
  );

  it.each(['canceled', 'timed out'])('stops the program behind a wrapper when %s', async (how) => {
    const script = '#!/bin/sh\n/bin/sleep 30 &\nprintf %s "$!" > "$SALIDIUM_HOME/child"\nwait\n';
    await withCodex(script, async (root) => {
      const controller = new AbortController();
      const pending = codexIn(root)?.generate({
        ...request,
        timeoutMs: how === 'timed out' ? 1_000 : 60_000,
        signal: controller.signal,
      });
      const failed = expect(pending).rejects.toThrow(`explainer ${how}`);
      const file = join(root, 'state', 'child');
      await expect
        .poll(() => existsSync(file) && readFileSync(file, 'utf8') !== '', WAIT)
        .toBe(true);
      const child = Number(readFileSync(file, 'utf8'));
      if (how === 'canceled') controller.abort();
      await failed;
      await expect.poll(() => state(child), WAIT).toBe('gone');
    });
  });

  it('ends a helper also where the system knows no groups of programs', async () => {
    const kill = process.kill.bind(process);
    const windows = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid < 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return kill(pid, signal);
    });
    const script = '#!/bin/sh\nprintf %s "$$" > "$SALIDIUM_HOME/program"\nexec /bin/sleep 30\n';
    try {
      await withCodex(script, async (root) => {
        const controller = new AbortController();
        const pending = codexIn(root)?.generate({ ...request, signal: controller.signal });
        const failed = expect(pending).rejects.toThrow('explainer canceled');
        const file = join(root, 'state', 'program');
        await expect
          .poll(() => existsSync(file) && readFileSync(file, 'utf8') !== '', WAIT)
          .toBe(true);
        controller.abort();
        await failed;
        const program = Number(readFileSync(file, 'utf8'));
        const left = state(program);
        if (left === 'running') kill(program, 'SIGKILL');
        expect(left).toBe('gone');
      });
    } finally {
      windows.mockRestore();
    }
  });

  it('says why a call failed when the CLI ends before it has read a long prompt', async () => {
    const script = "#!/bin/sh\necho 'error: unexpected argument' >&2\nexit 2\n";
    const uncaught: unknown[] = [];
    const note = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', note);
    try {
      await withCodex(script, async (root) => {
        // More than a pipe holds, so the rest is still to be written when the program is gone.
        const evidence = 'x'.repeat(1024 * 1024);
        await expect(codexIn(root)?.generate({ ...request, evidence })).rejects.toThrow(
          'codex exited 2: option refused',
        );
        await new Promise((done) => setTimeout(done, 100));
      });
    } finally {
      process.off('uncaughtException', note);
    }
    // The daemon has no handler for these, so it would end here.
    expect(uncaught.map(String)).toEqual([]);
  });

  it('says that a helper did not start when there is no free file descriptor', () => {
    // Its own process, because everything else in this one needs file descriptors too.
    const code = `
      import { openSync } from 'node:fs';
      import { startHelper } from ${JSON.stringify(new URL('./explainerBackends.ts', import.meta.url).href)};
      try { for (;;) openSync('/dev/null'); } catch {}
      const call = { command: '/bin/cat', args: [], cwd: '/', environment: {}, input: 'a', timeoutMs: 9000, maxOutputBytes: 99 };
      const end = await startHelper(call).end;
      process._rawDebug(end.how, end.error.code);`;
    const { stderr } = spawnSync(
      '/bin/sh',
      [
        '-c',
        'ulimit -n 128; exec "$0" --no-warnings --input-type=module -e "$1"',
        process.execPath,
        code,
      ],
      { encoding: 'utf8' },
    );
    expect(stderr).toBe('not started EMFILE\n');
  });

  it('leaves nothing running after a call that answered', async () => {
    const script =
      '#!/bin/sh\n/bin/sleep 30 >/dev/null 2>&1 </dev/null &\nprintf %s "$!" > "$SALIDIUM_HOME/child"\necho ok\n';
    await withCodex(script, async (root) => {
      await expect(codexIn(root)?.generate(request)).resolves.toMatchObject({ output: 'ok\n' });
      const child = Number(readFileSync(join(root, 'state', 'child'), 'utf8'));
      await expect.poll(() => state(child), WAIT).toBe('gone');
    });
  });

  it('waits for the output that comes a little after the program, as through a log', async () => {
    const script =
      '#!/bin/sh\n(while kill -0 "$$"; do /bin/sleep 0.05; done 2>/dev/null; printf " and all") &\nprintf some\n';
    await withCodex(script, async (root) => {
      await expect(codexIn(root)?.generate(request)).resolves.toMatchObject({
        output: 'some and all',
      });
    });
  });

  it('waits for the program that a wrapper started behind itself', async () => {
    // It says its first word later than the last words of an ended program are waited for.
    const script = '#!/bin/sh\n(/bin/sleep 1.5; printf "the answer") &\n';
    await withCodex(script, async (root) => {
      await expect(codexIn(root)?.generate(request)).resolves.toMatchObject({
        output: 'the answer',
      });
    });
  });

  it('gives the answer when a child in a group of its own holds the output open', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-helper-'));
    const pid = join(root, 'child');
    try {
      const helper = startHelper({
        command: process.execPath,
        args: [
          '-e',
          `const child = require('node:child_process').spawn('/bin/sleep', ['600'], { detached: true, stdio: 'inherit' });
          require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(child.pid));
          child.unref();
          process.stdout.write('the answer', () => process.exit(0));`,
        ],
        cwd: root,
        environment: {},
        timeoutMs: 60_000,
        maxOutputBytes: 100,
      });
      await expect(helper.end).resolves.toMatchObject({ how: 'exit', code: 0, out: 'the answer' });
      await helper.gone;
    } finally {
      process.kill(Number(readFileSync(pid, 'utf8')), 'SIGKILL');
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not wait for what a program that failed left in the background', async () => {
    const script =
      '#!/bin/sh\n/bin/sleep 30 &\nprintf %s "$!" > "$SALIDIUM_HOME/child"\necho "usage limit reached" >&2\nexit 1\n';
    await withCodex(script, async (root) => {
      await expect(codexIn(root)?.generate(request)).rejects.toThrow('limit reached');
      const child = Number(readFileSync(join(root, 'state', 'child'), 'utf8'));
      await expect.poll(() => state(child), WAIT).toBe('gone');
    });
  });

  it('asks a helper to end, and takes no letter apart that comes in two pieces', async () => {
    const script =
      '#!/bin/sh\ntrap \'printf "\\254"; exit 0\' TERM\nprintf "\\342\\202"\n: > "ready.$$"\nwhile :; do /bin/sleep 0.05; done\n';
    const root = mkdtempSync(join(tmpdir(), 'salidium-helper-'));
    try {
      const command = join(root, 'helper');
      writeFileSync(command, script, { mode: 0o700 });
      const call = {
        command,
        args: [],
        cwd: root,
        environment: {},
        timeoutMs: 60_000,
        maxOutputBytes: 100,
      };
      const [first, second] = [startHelper(call), startHelper(call)];
      // Each one has printed the beginning of its letter by then.
      await expect
        .poll(() => readdirSync(root).filter((name) => name.startsWith('ready.')).length, WAIT)
        .toBe(2);
      await endHelpers();
      for (const helper of [first, second])
        await expect(helper.end).resolves.toMatchObject({ how: 'exit', code: 0, out: '\u20ac' });
      await Promise.all([first.gone, second.gone]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never starts more than two explainer processes globally', async () => {
    expect(MAX_EXPLAINER_PROCESSES).toBe(2);
    const root = mkdtempSync(join(tmpdir(), 'salidium-explainer-cap-'));
    const command = join(root, 'claude');
    const previousHome = process.env.SALIDIUM_HOME;
    try {
      writeFileSync(command, '#!/bin/sh\nexec /bin/sleep 30\n');
      chmodSync(command, 0o700);
      process.env.SALIDIUM_HOME = join(root, 'state');
      const backend = resolveExplainerBackend('claude-code', {
        PATH: root,
        SALIDIUM_EXPLAINER: 'claude',
      });
      expect(backend).toBeDefined();
      const controllers = [new AbortController(), new AbortController()];
      const running = controllers.map((controller) =>
        backend?.generate({ ...request, signal: controller.signal }),
      );
      await expect(backend?.generate(request)).rejects.toThrow('explainer process limit reached');
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(running);
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('begins a call at once in the place of the one that it replaces', async () => {
    // Claude Code needs a moment to end. This one ends only when the next call has its answer.
    const script = `#!/bin/sh
if /usr/bin/grep -q wait; then
  trap 'while [ ! -e "$SALIDIUM_HOME/answered" ]; do /bin/sleep 0.05; done; exit' TERM
  : > "$SALIDIUM_HOME/waits.$$"
  while :; do /bin/sleep 0.05; done
fi
printf ok
`;
    await withCodex(script, async (root) => {
      const controllers = [new AbortController(), new AbortController()];
      const running = controllers.map(({ signal }) =>
        codexIn(root)?.generate({ ...request, evidence: 'wait', signal }),
      );
      const ended = Promise.allSettled(running);
      await expect
        .poll(
          () => readdirSync(join(root, 'state')).filter((name) => name.startsWith('waits.')),
          WAIT,
        )
        .toHaveLength(2);
      try {
        controllers[0]?.abort();
        await expect(codexIn(root)?.generate(request)).resolves.toMatchObject({ output: 'ok' });
      } finally {
        controllers[1]?.abort();
        writeFileSync(join(root, 'state', 'answered'), '');
        await ended;
      }
    });
  });

  it('releases process capacity when local helper setup fails before spawn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-explainer-setup-'));
    const command = join(root, 'claude');
    const blockedHome = join(root, 'blocked-home');
    const previousHome = process.env.SALIDIUM_HOME;
    try {
      writeFileSync(command, '#!/bin/sh\ncat >/dev/null\nprintf ok\n');
      chmodSync(command, 0o700);
      writeFileSync(blockedHome, 'not a directory');
      process.env.SALIDIUM_HOME = blockedHome;
      const backend = resolveExplainerBackend('claude-code', {
        PATH: root,
        SALIDIUM_EXPLAINER: 'claude',
      });
      expect(backend).toBeDefined();
      await expect(backend?.generate(request)).rejects.toThrow();
      await expect(backend?.generate(request)).rejects.toThrow();

      process.env.SALIDIUM_HOME = join(root, 'state');
      await expect(backend?.generate(request)).resolves.toMatchObject({ output: 'ok' });
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs Codex ephemerally and tool-free, and reads the prompt from stdin', () => {
    const invocation = buildCodexInvocation(
      request,
      '/tmp/explanation-schema.json',
      '/trusted/bin/codex',
    );
    expect(invocation.command).toBe('/trusted/bin/codex');
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        'exec',
        '--ephemeral',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-c',
        'tools.web_search=false',
        'tools.view_image=false',
        '--disable',
        'shell_tool',
        'unified_exec',
        'hooks',
        'apps',
        'plugins',
        'multi_agent',
        'multi_agent_v2',
        'browser_use',
        'computer_use',
        'image_generation',
        'code_mode_host',
        'workspace_dependencies',
        '--output-schema',
      ]),
    );
    const settings = invocation.args.filter((_, i) => invocation.args[i - 1] === '-c');
    expect(settings).toEqual([
      'tools.web_search=false',
      'web_search="disabled"',
      'tools.view_image=false',
      'features.view_image=false',
      'analytics.enabled=false',
      'feedback.enabled=false',
      'check_for_update_on_startup=false',
      'otel.exporter="none"',
    ]);
    expect(invocation.args.filter((arg) => arg === '--disable').length).toBeGreaterThan(10);
    expect(invocation.args.at(-1)).toBe('-');
    expect(invocation.input).toContain(request.evidence);
    expect(invocation.model).toBe(DEFAULT_CODEX_EXPLAINER_MODEL);
  });
});
