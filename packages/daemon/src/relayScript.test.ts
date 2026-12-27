import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import { isolateProviders } from '@salidium/adapter-kit/testing';
import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it, vi } from 'vitest';
import { startDaemon, writeRelayScript } from './daemon.ts';
import { COLLECTION_GAP_LEDGER_FILE, readCollectionGapLedger } from './ingest/collectionGaps.ts';
import { HookIngress } from './ingest/hookIngress.ts';
import {
  HOOK_ABANDONED_AFTER_SECONDS,
  HOOK_BREAKER_FILE,
  HOOK_QUOTA_LOCK_FILE,
  HOOK_QUOTA_REAPING_DIR,
  HOOK_SHED_FIRST_FILE,
  HOOK_SHED_RETAIN_FILE,
  HOOK_SHED_SECOND_FILE,
  MAX_HOOK_ABSOLUTE_PENDING_FILES,
  MAX_HOOK_PENDING_FILES,
  MAX_HOOK_SHED_FIRST_PENDING_FILES,
  MAX_HOOK_SHED_SECOND_PENDING_FILES,
  MAX_INGEST_PAYLOAD_BYTES,
  STALE_HOOK_QUOTA_REAPING_MS,
  TRUNCATED_HOOK_PAYLOAD_KEY,
} from './ingest/limits.ts';
import type { TranscriptTailer } from './ingest/transcriptTailer.ts';
import { createLogger } from './logging/logger.ts';
import { writePrivateJsonAtomic } from './operations/files.ts';
import type { SessionRegistry } from './sessions/sessionRegistry.ts';

/** What /bin/sh is on one system or another. */
const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((path) => existsSync(path));

/** Takes the hooks where the script looks for a daemon, and keeps what came. */
async function takeHooks(home: string) {
  const seen: { url?: string; authorization?: string; run?: unknown; body: string }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { authorization, 'x-salidium-hook': run } = request.headers;
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ url: request.url, authorization, run, body });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const token = 'a1'.repeat(32);
  const { port } = server.address() as AddressInfo;
  writePrivateJsonAtomic(join(home, 'daemon.json'), { pid: process.pid, port, token });
  return { seen, token, stop: () => server.close() };
}

/** Runs one hook to its end while this process can still answer it. */
async function runHook(args: string[], input: string | Buffer) {
  const hook = spawn('/bin/sh', args, { env: { LC_ALL: 'en_US.UTF-8', HOOK: 'of the agent' } });
  const said = { out: '', err: '' };
  hook.stdout.on('data', (words) => (said.out += words));
  hook.stderr.on('data', (words) => (said.err += words));
  // It may end before it has read everything.
  hook.stdin.on('error', () => {});
  hook.stdin.end(input);
  const status = await new Promise((resolve) => hook.on('close', resolve));
  return { status, ...said };
}

describe('the installed hook relay', () => {
  it.each([
    ['stops saving prompts when nobody collected any for a week', 60, undefined, false],
    ['still saves them before that', -60, undefined, true],
    ['still saves them while Salidium is there and only busy', 60, process.pid, true],
  ])('%s', (_, late, pid, saved) => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-relay-abandoned-'));
    try {
      const relay = writeRelayScript(join(home, 'hooks'), home);
      const pending = join(home, 'spool', 'pending');
      mkdirSync(pending, { recursive: true });
      const now = Math.floor(Date.now() / 1000);
      const waiting = `codex_${now - HOOK_ABANDONED_AFTER_SECONDS - late}-1-aa.ready.json`;
      writeFileSync(join(pending, waiting), '{}');
      writeFileSync(join(pending, `codex_${now - 5}-1-bb.ready.json`), '{}');
      // Nothing listens on this port, as with a daemon that is too busy to answer.
      if (pid) writeFileSync(join(home, 'daemon.json'), `{"pid": ${pid}, "port": 1, "token": "a"}`);
      const file = join(pending, `codex_${now}-2-cc.json`);
      writeFileSync(file, '{"hook_event_name":"UserPromptSubmit","prompt":"private"}');
      const send = spawnSync('/bin/sh', [relay, '--send', 'codex', 'Unknown', 'lifecycle', file]);
      expect(send.status).toBe(0);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(file.replace('.json', '.ready.json'))).toBe(saved);
      expect(existsSync(join(pending, waiting))).toBe(true);
      expect(existsSync(join(home, HOOK_BREAKER_FILE))).toBe(!saved);
      if (!saved)
        expect(JSON.parse(readFileSync(join(home, HOOK_BREAKER_FILE), 'utf8'))).toMatchObject({
          reason: 'not-running',
          provider: 'codex',
        });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('takes the place of the script of an older version when Salidium starts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-update-'));
    try {
      const home = join(root, 'state');
      const relay = join(home, 'hooks', 'relay.sh');
      mkdirSync(join(home, 'hooks'), { recursive: true });
      writeFileSync(relay, '#!/bin/sh\n# an older version\n');
      const daemon = await startDaemon({
        home,
        userHome: root,
        port: 0,
        providers: [],
        gitEnrichment: false,
        historyDays: 0,
        logLevel: 'silent',
      });
      await daemon.stop();
      const written = readFileSync(relay, 'utf8');
      writeRelayScript(join(root, 'hooks'), home);
      expect(written).toBe(readFileSync(join(root, 'hooks', 'relay.sh'), 'utf8'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('honours pause before reading stdin or starting a sender', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-pause-'));
    try {
      const home = join(root, 'state');
      const relay = writeRelayScript(join(home, 'hooks'), home);
      writeFileSync(join(home, 'hooks-paused'), '{"reason":"manual"}\n');
      const result = spawnSync('/bin/sh', [relay, 'claude-code', 'Stop', 'lifecycle'], {
        input: '{"hook_event_name":"Stop"}',
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(existsSync(join(home, 'spool', 'pending'))).toBe(false);
      const source = readFileSync(relay, 'utf8');
      expect(source.indexOf('[ -e "$HOME_DIR/hooks-paused" ]')).toBeGreaterThan(0);
      expect(source.indexOf('[ -e "$HOME_DIR/hooks-paused" ]')).toBeLessThan(
        source.indexOf('head -c'),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('safely spools and recovers a namespaced provider hook while the daemon is offline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-namespaced-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
      });
      const payload = { hook: 'offline extension delivery' };

      const result = spawnSync('/bin/sh', [relay, 'example/agent'], {
        env: {},
        encoding: 'utf8',
        input: JSON.stringify(payload),
      });
      expect(result.status).toBe(0);

      // Publishing the envelope is not the sender's last act: its exit trap then drops the quota
      // lock. Wait for both, or the empty-spool assertion below races that trap.
      let ready: string | undefined;
      for (let attempt = 0; attempt < 100; attempt++) {
        ready = existsSync(pendingDir)
          ? readdirSync(pendingDir).find((name) => name.endsWith('.ready.json'))
          : undefined;
        if (ready && !existsSync(join(pendingDir, '.quota-lock'))) break;
        await sleep(10);
      }
      expect(ready).toMatch(/^example~agent_.*\.ready\.json$/);
      expect(existsSync(join(pendingDir, 'example'))).toBe(false);

      const seen: unknown[] = [];
      const sessionId = 'example/agent:relay-offline';
      const adapter: ProviderAdapter = {
        id: 'example/agent',
        sessionRoots: () => [],
        matchSessionFile: () => undefined,
        createRecordParser: () => ({ parseRecord: () => [] }),
        parseHookPayload: (hookPayload): CanonicalEvent[] => {
          seen.push(hookPayload);
          return [
            {
              id: `${sessionId}#hook:1`,
              sessionId,
              ts: '2026-08-16T10:30:00.000Z',
              tsSource: 'ingest',
              source: { provider: 'example/agent', channel: 'hook' },
              kind: 'notification',
              message: 'done',
            },
          ];
        },
        transcriptPathFromHook: () => undefined,
      };
      const ingress = new HookIngress({
        adapters: [adapter],
        registry: { ingest: () => 1, flush: () => true } as unknown as SessionRegistry,
        tailer: { track() {} } as unknown as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: createLogger('silent'),
      });

      ingress.drainSpool();

      expect(seen).toEqual([payload]);
      expect(readdirSync(pendingDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * On 2026-09-09 a full process table left envelopes named `_<time>-<pid>-<random>.json`, and one
   * `_<time>-<pid>-.json`. macOS /bin/sh reproduces both under a tight `ulimit -u`: when the fork
   * inside a `$(... | tr ...)` substitution fails, the substitution expands to nothing and the
   * script carries on. Programs that print nothing stand in for that failed fork here. Neither the
   * provider nor the last part, which keeps two senders with one process number apart, needs one.
   */
  it.skipIf(process.getuid?.() === 0)(
    'sets the rights right again when it may not write into the folder of waiting records',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'salidium-relay-rights-'));
      const spool = join(home, 'spool');
      const pending = join(spool, 'pending');
      try {
        const relay = writeRelayScript(join(home, 'hooks'), home);
        mkdirSync(pending, { recursive: true });
        const lost: [string, number][] = [
          [pending, 0o500],
          [pending, 0o600],
          [spool, 0o600],
          [spool, 0o400],
          [spool, 0],
        ];
        for (const [folder, mode] of lost) {
          chmodSync(folder, mode);
          const input = JSON.stringify({ hook_event_name: 'Stop', folder, mode });
          expect(spawnSync('/bin/sh', [relay, 'codex'], { input }).status).toBe(0);
          await vi.waitFor(
            () => {
              const kept = readdirSync(pending).filter((name) => name.endsWith('.ready.json'));
              expect(
                kept.map((name) => readFileSync(join(pending, name), 'utf8')).join(),
              ).toContain(`${JSON.stringify(folder)},"mode":${mode}}`);
              expect(existsSync(join(pending, '.quota-lock'))).toBe(false);
            },
            { timeout: 5_000 },
          );
          expect(statSync(folder).mode & 0o777).toBe(0o700);
        }
      } finally {
        chmodSync(spool, 0o700);
        chmodSync(pending, 0o700);
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('names the provider in a spooled envelope even when a subprocess produces nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-nofork-'));
    const isolation = isolateProviders();
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const failingBin = join(root, 'installed', 'bin');
      mkdirSync(failingBin, { recursive: true });
      for (const program of ['tr', 'od', 'sed'])
        writeFileSync(join(failingBin, program), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [failingBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
      });

      for (const provider of ['claude-code', 'salidium/opencode', 'a/b/c']) {
        const result = spawnSync('/bin/sh', [relay, provider, 'Stop', 'lifecycle'], {
          env: isolation.environment({}, {}),
          encoding: 'utf8',
          input: JSON.stringify({ synthetic: provider }),
        });
        expect(result.status).toBe(0);
      }

      let ready: string[] = [];
      for (let attempt = 0; attempt < 200; attempt++) {
        ready = existsSync(pendingDir)
          ? readdirSync(pendingDir).filter((name) => name.endsWith('.ready.json'))
          : [];
        if (ready.length === 2 && !existsSync(join(pendingDir, '.quota-lock'))) break;
        await sleep(10);
      }
      expect(ready.sort()).toEqual([
        expect.stringMatching(/^claude-code_\d+-\d+-[0-9a-f]+\.ready\.json$/),
        expect.stringMatching(/^salidium~opencode_\d+-\d+-[0-9a-f]+\.ready\.json$/),
      ]);
      // Two slashes is no provider id. The relay refuses it rather than write a name holding a slash.
      expect(readdirSync(pendingDir).some((name) => name.startsWith('a~'))).toBe(false);
      expect(existsSync(join(pendingDir, 'a~b'))).toBe(false);
      // The drain must read the relay's encoding back as a provider id, even for a provider it does
      // not have: those envelopes are retained for a later enable, never quarantined.
      new HookIngress({
        adapters: [],
        registry: { ingest: () => 1, flush: () => true } as unknown as SessionRegistry,
        tailer: { track() {} } as unknown as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: createLogger('silent'),
      }).drainSpool();
      expect(readdirSync(pendingDir).sort()).toEqual(ready);
      const script = readFileSync(relay, 'utf8');
      const naming = script.slice(script.lastIndexOf('\nPROVIDER='));
      expect(naming.slice(0, naming.indexOf('\nNAME='))).not.toContain('$(');
    } finally {
      isolation.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * An agent runs the relay for every tool call, a few thousand times on a working day, and nearly
   * all of its cost is the start of other programs. This names the ones a delivered hook may start.
   */
  it('starts each program that a delivered hook needs once, and no other', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-programs-'));
    const isolation = isolateProviders();
    const seen: { url?: string; authorization?: string; body: string }[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ url: request.url, authorization: request.headers.authorization, body });
        response.end('{}');
      });
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      const started = join(root, 'started');
      mkdirSync(bin, { recursive: true });
      const standard = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
      const programs =
        'cat chmod cut curl date expr grep awk head mkdir mktemp mv nohup od perl rm rmdir sed setsid sh sleep stat tail tr wc';
      for (const program of programs.split(' ')) {
        const real = standard.map((dir) => join(dir, program)).find((path) => existsSync(path));
        if (!real) continue;
        const counted = `#!/bin/sh\nprintf '%s\\n' ${program} >> '${started}'\nexec ${real} "$@"\n`;
        writeFileSync(join(bin, program), counted, { mode: 0o700 });
      }
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: bin });
      const token = 'a1'.repeat(32);
      const { port } = server.address() as AddressInfo;
      writePrivateJsonAtomic(join(home, 'daemon.json'), { pid: process.pid, port, token });

      const deliver = async (body: string) => {
        const before = seen.length;
        writeFileSync(started, '');
        const hook = spawn('/bin/sh', [relay, 'claude-code', 'PostToolUse', 'shed-second'], {
          env: isolation.environment({}, {}),
          stdio: ['pipe', 'ignore', 'ignore'],
        });
        hook.stdin.end(body);
        for (let attempt = 0; attempt < 500; attempt++) {
          if (seen.length > before && readdirSync(pendingDir).length === 0) break;
          await sleep(10);
        }
        expect(seen.slice(before)).toEqual([
          { url: '/hooks/claude-code', authorization: `Bearer ${token}`, body },
        ]);
        expect(readdirSync(pendingDir)).toEqual([]);
        return readFileSync(started, 'utf8').trim().split('\n').sort();
      };

      expect(await deliver('{"first":"makes the folder"}')).toContain('mkdir');
      const detach = existsSync(join(bin, 'setsid')) ? 'setsid' : 'perl';
      expect(await deliver('{"second":"finds it"}')).toEqual(
        ['curl', 'date', detach, 'head', 'rm', 'sh'].sort(),
      );
    } finally {
      server.close();
      isolation.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const token = '0f'.repeat(32);
  it.each([
    ['as the daemon writes it', JSON.stringify({ pid: 7, port: 4321, token }, null, 2), true],
    ['on one line', JSON.stringify({ pid: 7, port: 4321, token, version: '1' }), true],
    ['with the token first', `{ "token":  "${token}",\n"port":  4321}`, true],
    [
      'with other ports further down',
      `{"port": 4321, "token": "${token}", "a": {"port": 1}}\n{"port": 2, "token": "ff"}`,
      true,
    ],
    ['without a token', '{"port": 4321}', false],
    ['without a port', `{"token": "${token}"}`, false],
    ['with a port that is no number', `{"port": "4321", "token": "${token}"}`, false],
    ['with a token that is not ours', '{"port": 4321, "token": "a\\"\\nurl = \\"http://x"}', false],
    ['with a token that never ends', `{"port": 4321, "token": "${token}`, false],
    ['with nothing in it', '', false],
  ])('finds the daemon from its file %s', (_, file, sent) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-address-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      const called = join(root, 'called');
      mkdirSync(bin, { recursive: true });
      mkdirSync(pendingDir, { recursive: true });
      const curl = `#!/bin/sh\n{ printf '%s\\n' "$@"; cat; } > '${called}'\n`;
      writeFileSync(join(bin, 'curl'), curl, { mode: 0o700 });
      writeFileSync(join(home, 'daemon.json'), file);
      const hook = join(pendingDir, 'codex_1-2-cc.json');
      writeFileSync(hook, '{"hook_event_name":"Stop"}');
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });

      const args = [relay, '--send', 'codex', 'Stop', 'lifecycle', hook];
      expect(spawnSync('/bin/sh', args, { env: {} }).status).toBe(0);

      expect(existsSync(called)).toBe(sent);
      if (sent) {
        const words = readFileSync(called, 'utf8');
        expect(words).toContain('\nhttp://127.0.0.1:4321/hooks/codex\n');
        expect(words).toContain(`\nheader = "Authorization: Bearer ${token}"\n`);
        // The name of the file, by which the daemon knows the hook again when the drain brings it too.
        expect(words).toContain('\nX-Salidium-Hook: 1-2-cc\n');
      }
      expect(readdirSync(pendingDir)).toEqual(sent ? [] : ['codex_1-2-cc.ready.json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * Containers that share the folder count their processes on their own, so two hooks can have one
   * number in one second. The last part of the name is the same here too, as in a shell without
   * random numbers.
   */
  it.each(SHELLS)(
    'takes no name that another hook has or had a moment ago, in %s',
    async (shell) => {
      const root = mkdtempSync(join(tmpdir(), 'salidium-relay-names-'));
      try {
        const home = join(root, 'state');
        const pendingDir = join(home, 'spool', 'pending');
        const bin = join(root, 'installed', 'bin');
        mkdirSync(bin, { recursive: true });
        mkdirSync(pendingDir, { recursive: true });
        writeFileSync(join(bin, 'date'), '#!/bin/sh\necho 1700000000\n', { mode: 0o700 });
        writeFileSync(join(root, 'uuid'), '0-0-0-0-beef\n');
        const relay = writeRelayScript(join(home, 'hooks'), home, {
          PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
        });
        const script = readFileSync(relay, 'utf8');
        expect(script).toContain('/proc/sys/kernel/random/uuid');
        writeFileSync(relay, script.replaceAll('/proc/sys/kernel/random/uuid', join(root, 'uuid')));
        // It keeps its process number when it becomes the relay.
        const others = join(root, 'others.sh');
        writeFileSync(
          others,
          `NAME='${pendingDir}'/codex_1700000000-$$-beef
          printf sending > "$NAME.json"
          printf waiting > "$NAME-1.ready.json"
          printf read > "$NAME-2.ready.json.processing"
          exec ${shell} '${relay}' codex Stop lifecycle`,
        );
        const result = spawnSync('/bin/sh', [others], { env: {}, input: '{"own":1}' });
        expect(result.status).toBe(0);
        expect(result.stderr.toString()).toBe('');
        const held = () =>
          readdirSync(pendingDir)
            .filter((name) => name.startsWith('codex'))
            .map((name) => [
              name.replace(/-\d+-beef/, ''),
              readFileSync(join(pendingDir, name), 'utf8'),
            ]);
        await expect.poll(held, { timeout: 10_000 }).toEqual([
          ['codex_1700000000-1.ready.json', 'waiting'],
          ['codex_1700000000-2.ready.json.processing', 'read'],
          ['codex_1700000000-3.ready.json', '{"own":1}'],
          ['codex_1700000000.json', 'sending'],
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // To an agent the 2 of dash means that its step must not run.
  it.each(SHELLS)('ends with 0 when no process can be started, in %s', (shell) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-full-'));
    try {
      const relay = writeRelayScript(join(root, 'hooks'), root);
      const limited = join(root, 'limited.sh');
      writeFileSync(limited, `ulimit -u 1\nexec ${shell} '${relay}' codex PreToolUse retain`);
      const result = spawnSync('/bin/bash', [limited], { env: {}, input: '{"own":1}' });
      expect(result.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * On a full disk the file of a hook cannot be made, or it is made and cannot be filled. A file in
   * the place of its folder and a limit for the size of files do the same. A small hook fits into
   * the memory that a shell collects its output in, and a large one into no environment.
   */
  it.each(
    SHELLS.flatMap((shell) => [
      ['a small hook', 'filled', shell],
      ['a large hook', 'filled', shell],
      ['a large hook', 'filled to its end', shell],
      ['a large hook', 'made', shell],
      ['an oversized hook', 'made', shell],
    ]),
  )('gives %s to the daemon when its file cannot be %s, in %s', async (size, what, shell) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-no-room-'));
    const home = join(root, 'state');
    const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/usr/bin:/bin' });
    const daemon = await takeHooks(home);
    try {
      const limited = join(root, 'limited.sh');
      // The last one is a quarter or half a megabyte, less than the large hook has.
      const blocks = size === 'a small hook' ? 0 : what === 'filled' ? 1 : 512;
      const limit = what === 'made' ? ':' : `trap '' XFSZ; ulimit -f ${blocks}`;
      writeFileSync(limited, `${limit}\nexec ${shell} '${relay}' codex PostToolUse retain`);
      const pendingDir = join(home, 'spool', 'pending');
      if (what === 'made') writeFileSync(join(home, 'spool'), '');
      const left = () =>
        what === 'made'
          ? []
          : readdirSync(pendingDir).map((f) => statSync(join(pendingDir, f)).size);
      const words = `\u00fc \\ %s \u007f ${'x'.repeat(size === 'a small hook' ? 100 : 1_200_000)}`;
      const hook = JSON.stringify({ hook_event_name: 'PostToolUse', words });
      // More bytes than the limit, and fewer characters.
      const tooLarge = '\u00fc'.repeat(MAX_INGEST_PAYLOAD_BYTES / 2 + 1);
      const input = size === 'an oversized hook' ? tooLarge : `${hook}\n`;

      const result = await runHook([limited], input);

      expect(result).toEqual({ status: 0, out: '', err: '' });
      const limitBytes = MAX_INGEST_PAYLOAD_BYTES;
      expect(daemon.seen).toEqual([
        {
          url: '/hooks/codex',
          authorization: `Bearer ${daemon.token}`,
          run: expect.stringMatching(/^\d+-\d+-[0-9a-z]+$/),
          body:
            input === tooLarge
              ? JSON.stringify({ [TRUNCATED_HOOK_PAYLOAD_KEY]: true, limitBytes })
              : hook,
        },
      ]);
      expect(left()).toEqual([]);

      // Nobody can take it, and then it is lost without a word to the agent. Its empty file is left.
      rmSync(join(home, 'daemon.json'));
      expect(await runHook([limited], input)).toEqual({ status: 0, out: '', err: '' });
      expect(left()).toEqual(what === 'made' ? [] : [0]);
    } finally {
      daemon.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(SHELLS)('needs no more room than its hook, in %s', async (shell) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-little-room-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/usr/bin:/bin' });
      const limited = join(root, 'limited.sh');
      const run = `exec ${shell} '${relay}' codex Stop lifecycle`;
      writeFileSync(limited, `trap '' XFSZ; ulimit -f 1\n${run}`);

      expect(await runHook([limited], '{"own":1}')).toEqual({ status: 0, out: '', err: '' });

      const waiting = () =>
        readdirSync(pendingDir)
          .filter((name) => name.endsWith('.ready.json'))
          .map((name) => readFileSync(join(pendingDir, name), 'utf8'));
      await expect.poll(waiting, { timeout: 10_000 }).toEqual(['{"own":1}']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['cannot be read', 'exit 1'],
    // On a full APFS volume a file with something in it cannot be emptied, only taken away.
    [
      'left a part that cannot be emptied',
      'for F in "$PARTS"/*.json; do echo part > "$F"; chmod 400 "$F"; done; exec /usr/bin/head "$@"',
    ],
  ])('leaves an empty file of a hook that %s', async (_, head) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-empty-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      mkdirSync(bin, { recursive: true });
      const script = `#!/bin/sh\nPARTS='${pendingDir}'\n${head}\n`;
      writeFileSync(join(bin, 'head'), script, { mode: 0o700 });
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });

      const result = await runHook([relay, 'codex', 'Stop', 'lifecycle'], '{"own":1}');

      expect(result).toEqual({ status: 0, out: '', err: '' });
      expect(readdirSync(pendingDir).map((f) => statSync(join(pendingDir, f)).size)).toEqual([0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves nothing of an empty hook', async () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-relay-nothing-'));
    try {
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/usr/bin:/bin' });
      const result = await runHook([relay, 'codex', 'Stop', 'lifecycle'], '');
      expect(result).toEqual({ status: 0, out: '', err: '' });
      expect(readdirSync(join(home, 'spool', 'pending'))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    ['tells the drain of a hook without room that nobody took', 7, ['hook-payload-malformed']],
    ['tells of no gap when the daemon may have a hook without room', 28, []],
  ])('%s', async (_, ended, gaps) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-lost-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      mkdirSync(bin, { recursive: true });
      mkdirSync(home);
      writeFileSync(join(bin, 'curl'), `#!/bin/sh\nexit ${ended}\n`, { mode: 0o700 });
      writeFileSync(join(home, 'daemon.json'), '{"port": 1, "token": "a"}');
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });
      const limited = join(root, 'limited.sh');
      const run = `exec /bin/sh '${relay}' codex Stop lifecycle`;
      writeFileSync(limited, `trap '' XFSZ; ulimit -f 0\n${run}`);

      expect(await runHook([limited], '{"own":1}')).toEqual({ status: 0, out: '', err: '' });

      // The drain leaves a file alone that may still be written.
      for (const name of readdirSync(pendingDir)) utimesSync(join(pendingDir, name), 1, 1);
      new HookIngress({
        adapters: [{ id: 'codex' } as ProviderAdapter],
        registry: {} as SessionRegistry,
        tailer: {} as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: createLogger('silent'),
      }).drainSpool();
      const { episodes } = readCollectionGapLedger(join(home, COLLECTION_GAP_LEDGER_FILE));
      expect(episodes.map((gap) => gap.reason)).toEqual(gaps);
      expect(readdirSync(pendingDir)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * Without a daemon a sender takes the lock of the queue. When there is no room for that lock, an
   * empty one may not stay behind: nobody would own it, and each sender would wait for it.
   */
  it.each(
    SHELLS.flatMap((shell) => [
      ['the lock cannot be filled', shell],
      ['nothing can be made', shell],
    ]),
  )('leaves a hook to the drain without waiting when %s, in %s', (what, shell) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-no-lock-'));
    try {
      const home = join(root, 'state');
      const bin = join(root, 'installed', 'bin');
      const slept = join(root, 'slept');
      mkdirSync(bin, { recursive: true });
      mkdirSync(home);
      const canFill = what === 'nothing can be made';
      if (canFill) writeFileSync(join(home, 'spool'), '');
      // Under the limit an empty file can still be made. In the end it gives up like a real one.
      writeFileSync(join(bin, 'sleep'), `#!/bin/sh\n: > '${slept}'\n`, { mode: 0o700 });
      const PATH = [bin, '/usr/bin', '/bin'].join(delimiter);
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH });
      const script = readFileSync(relay, 'utf8');
      expect(script).toContain('"$QUOTA_ATTEMPTS" -lt 5000');
      writeFileSync(relay, script.replace('-lt 5000', '-lt 5'));
      const hook = join(root, 'codex_1700000000-2-cc.json');
      writeFileSync(hook, '{"own":1}');
      const limited = join(root, 'limited.sh');
      const limit = canFill ? ':' : "trap '' XFSZ; ulimit -f 0";
      const send = `exec ${shell} '${relay}' --send codex Stop lifecycle '${hook}'`;
      writeFileSync(limited, `${limit}\n${send}`);

      expect(spawnSync('/bin/sh', [limited], { env: {}, stdio: 'ignore' }).status).toBe(0);

      expect(existsSync(slept)).toBe(false);
      expect(readFileSync(hook, 'utf8')).toBe('{"own":1}');
      if (!canFill) expect(readdirSync(join(home, 'spool', 'pending'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('takes away an empty lock that nobody owns, so that only one sender waits for it', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-empty-lock-'));
    try {
      const pendingDir = join(root, 'spool', 'pending');
      mkdirSync(pendingDir, { recursive: true });
      writeFileSync(join(pendingDir, HOOK_QUOTA_LOCK_FILE), '');
      const relay = writeRelayScript(join(root, 'hooks'), root, { PATH: '/usr/bin:/bin' });
      writeFileSync(relay, readFileSync(relay, 'utf8').replace('-lt 5000', '-lt 5'));
      const send = (name: string) => {
        const hook = join(pendingDir, name);
        writeFileSync(hook, '{"own":1}');
        const args = [relay, '--send', 'codex', 'Stop', 'lifecycle', hook];
        expect(spawnSync('/bin/sh', args, { env: {} }).status).toBe(0);
        return readdirSync(pendingDir).sort();
      };
      expect(send('codex_1700000000-2-cc.json')).toEqual(['codex_1700000000-2-cc.json']);
      expect(send('codex_1700000001-3-dd.json')).toEqual([
        'codex_1700000000-2-cc.json',
        'codex_1700000001-3-dd.ready.json',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cuts an oversized hook short before it hands it to the sender', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-oversized-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/usr/bin:/bin' });
      const result = spawnSync('/bin/sh', [relay, 'codex', 'Stop', 'lifecycle'], {
        env: {},
        input: Buffer.alloc(MAX_INGEST_PAYLOAD_BYTES + 1, 0x78),
      });
      expect(result.status).toBe(0);
      let ready: string | undefined;
      for (let attempt = 0; attempt < 500 && !ready; attempt++) {
        ready = readdirSync(pendingDir).find((name) => name.endsWith('.ready.json'));
        if (!ready) await sleep(10);
      }
      expect(JSON.parse(readFileSync(join(pendingDir, ready ?? ''), 'utf8'))).toEqual({
        [TRUNCATED_HOOK_PAYLOAD_KEY]: true,
        limitBytes: MAX_INGEST_PAYLOAD_BYTES,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('pins a project-free PATH and spools the payload when HTTP delivery is not successful', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-'));
    try {
      const home = join(root, 'state');
      const hooks = join(home, 'hooks');
      const pendingDir = join(home, 'spool', 'pending');
      const pending = join(pendingDir, 'claude-code-test.json');
      const projectBin = join(root, 'project', 'node_modules', '.bin');
      const trustedBin = join(root, 'installed', 'bin');
      mkdirSync(projectBin, { recursive: true });
      mkdirSync(trustedBin, { recursive: true });
      mkdirSync(pendingDir, { recursive: true });
      // curl --fail returns non-zero for a non-2xx response. This stand-in exercises that branch.
      const curl = join(trustedBin, 'curl');
      writeFileSync(curl, '#!/bin/sh\nexit 22\n');
      chmodSync(curl, 0o700);
      writeFileSync(
        join(home, 'daemon.json'),
        JSON.stringify({ port: 1234, token: 'a'.repeat(64) }),
      );
      writeFileSync(pending, '{"hook_event_name":"Stop"}');

      const relay = writeRelayScript(hooks, home, {
        PATH: [projectBin, trustedBin, '/usr/bin', '/bin'].join(delimiter),
      });
      const script = readFileSync(relay, 'utf8');
      expect(script).not.toContain(projectBin);
      expect(script).toContain(trustedBin);
      expect(script).toContain('curl -fsS');
      expect(script).toContain(`head -c ${MAX_INGEST_PAYLOAD_BYTES + 1}`);

      const result = spawnSync('/bin/sh', [relay, '--send', 'claude-code', pending], {
        env: {},
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(existsSync(pending)).toBe(false);
      const spool = readdirSync(pendingDir).find((name) => name.endsWith('.ready.json'));
      expect(spool).toBe('claude-code-test.ready.json');
      expect(readFileSync(join(pendingDir, spool ?? ''), 'utf8')).toContain(
        '"hook_event_name":"Stop"',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('replaces an oversized pending payload with a bounded, explicit truncation marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-limit-'));
    try {
      const home = join(root, 'state');
      const hooks = join(home, 'hooks');
      const pendingDir = join(home, 'spool', 'pending');
      const pending = join(pendingDir, 'claude-code-oversized.json');
      const trustedBin = join(root, 'installed', 'bin');
      mkdirSync(trustedBin, { recursive: true });
      mkdirSync(pendingDir, { recursive: true });
      const curl = join(trustedBin, 'curl');
      writeFileSync(curl, '#!/bin/sh\nexit 22\n');
      chmodSync(curl, 0o700);
      writeFileSync(
        join(home, 'daemon.json'),
        JSON.stringify({ port: 1234, token: 'a'.repeat(64) }),
      );
      writeFileSync(pending, Buffer.alloc(MAX_INGEST_PAYLOAD_BYTES + 1, 0x78));
      const relay = writeRelayScript(hooks, home, {
        PATH: [trustedBin, '/usr/bin', '/bin'].join(delimiter),
      });

      const result = spawnSync('/bin/sh', [relay, '--send', 'claude-code', pending], {
        env: {},
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(existsSync(pending)).toBe(false);
      const spool = readdirSync(pendingDir).find((name) => name.endsWith('.ready.json'));
      const content = readFileSync(join(pendingDir, spool ?? ''), 'utf8');
      expect(content.length).toBeLessThan(1024);
      expect(content).toContain(`"${TRUNCATED_HOOK_PAYLOAD_KEY}":true`);
      expect(content).not.toContain('x'.repeat(100));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('publishes concurrent failures as intact envelopes while a drain is running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-concurrent-'));
    try {
      const home = join(root, 'state');
      const hooksDir = join(home, 'hooks');
      const pendingDir = join(home, 'spool', 'pending');
      const trustedBin = join(root, 'installed', 'bin');
      mkdirSync(pendingDir, { recursive: true });
      mkdirSync(trustedBin, { recursive: true });
      const curl = join(trustedBin, 'curl');
      writeFileSync(curl, '#!/bin/sh\nexit 22\n');
      chmodSync(curl, 0o700);
      writeFileSync(
        join(home, 'daemon.json'),
        JSON.stringify({ port: 1234, token: 'a'.repeat(64) }),
      );
      const relay = writeRelayScript(hooksDir, home, {
        PATH: [trustedBin, '/usr/bin', '/bin'].join(delimiter),
      });

      const seen: number[] = [];
      const sessionId = 'claude-code:relay-concurrency';
      const adapter: ProviderAdapter = {
        id: 'claude-code',
        sessionRoots: () => [],
        matchSessionFile: () => undefined,
        createRecordParser: () => ({ parseRecord: () => [] }),
        parseHookPayload: (payload): CanonicalEvent[] => {
          seen.push((payload as { index: number }).index);
          return [
            {
              id: `${sessionId}#hook:${(payload as { index: number }).index}`,
              sessionId,
              ts: '2026-08-16T10:30:00.000Z',
              tsSource: 'ingest',
              source: { provider: 'claude-code', channel: 'hook' },
              kind: 'notification',
              message: 'done',
            },
          ];
        },
        transcriptPathFromHook: () => undefined,
      };
      const ingress = new HookIngress({
        adapters: [adapter],
        registry: {
          ingest: () => 1,
          flush: () => true,
        } as unknown as SessionRegistry,
        tailer: { track() {} } as unknown as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: createLogger('silent'),
      });

      const children = Array.from({ length: 48 }, (_, index) => {
        const file = join(pendingDir, `claude-code-${index}.json`);
        writeFileSync(file, JSON.stringify({ index, body: 'x'.repeat(8192) }));
        return new Promise<void>((resolve, reject) => {
          const child = spawn('/bin/sh', [relay, '--send', 'claude-code', file], { env: {} });
          child.once('error', reject);
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`exit ${code}`)),
          );
        });
      });
      const drain = setInterval(() => ingress.drainSpool(), 1);
      await Promise.all(children);
      clearInterval(drain);
      ingress.drainSpool();

      expect(readdirSync(pendingDir)).toEqual([]);
      expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 48 }, (_, i) => i));
      expect(readdirSync(pendingDir).filter((name) => name.includes('.ready.json'))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serializes concurrent quota checks so ready envelopes cannot overrun the hard ceiling', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-quota-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/bin:/usr/bin' });
      mkdirSync(pendingDir, { recursive: true });
      for (let index = 0; index < MAX_HOOK_PENDING_FILES - 1; index++)
        writeFileSync(join(pendingDir, `claude-code-seed-${index}.ready.json`), '{}');

      const senders = Array.from({ length: 48 }, (_, index) => {
        const file = join(pendingDir, `claude-code-race-${index}.json`);
        writeFileSync(file, JSON.stringify({ index }));
        return new Promise<void>((resolve, reject) => {
          const child = spawn(
            '/bin/sh',
            [relay, '--send', 'claude-code', 'Notification', 'retain', file],
            { env: {} },
          );
          child.once('error', reject);
          child.once('exit', (code) =>
            code === 0 ? resolve() : reject(new Error(`exit ${code}`)),
          );
        });
      });
      await Promise.all(senders);

      const entries = readdirSync(pendingDir);
      expect(entries.filter((name) => name.endsWith('.ready.json'))).toHaveLength(
        MAX_HOOK_PENDING_FILES,
      );
      expect(entries.some((name) => name === '.quota-lock')).toBe(false);
      expect(existsSync(join(home, HOOK_SHED_RETAIN_FILE))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not reclaim a replacement lock after the observed owner exits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-replaced-lock-'));
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const home = join(root, 'state');
      const pending = join(home, 'spool', 'pending');
      mkdirSync(pending, { recursive: true });
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/bin:/usr/bin' });
      const lock = join(pending, '.quota-lock');
      const deadOwner = spawnSync('/bin/sh', ['-c', 'exit 0']).pid;
      writeFileSync(lock, `${deadOwner}\n`);
      const input = join(pending, 'claude-code-replacement.json');
      writeFileSync(input, '{}');
      // Pause after reading the owner, then resume only after a new live owner has
      // replaced the lock. These barriers expose the race without relying on timing.
      const generated = readFileSync(relay, 'utf8');
      const barrier = 'if ! kill -0 "$LOCK_OWNER" 2>/dev/null; then';
      expect(generated).toContain(barrier);
      writeFileSync(
        relay,
        generated
          .replace(
            barrier,
            `: > "$HOME_DIR/observed"\nwhile [ ! -e "$HOME_DIR/continue" ]; do sleep 0.01; done\n${barrier}`,
          )
          .replace(
            '[ "$QUOTA_ATTEMPTS" -lt 5000 ]',
            ': > "$HOME_DIR/examined"\n    [ "$QUOTA_ATTEMPTS" -lt 5000 ]',
          ),
      );
      child = spawn('/bin/sh', [relay, '--send', 'claude-code', input], { env: {} });
      const exited = new Promise((resolve) => child?.once('exit', resolve));
      const waitFor = async (name: string) => {
        for (let i = 0; i < 300 && !existsSync(join(home, name)); i++) await sleep(10);
        expect(existsSync(join(home, name))).toBe(true);
      };
      await waitFor('observed');
      writeFileSync(lock, `${process.pid}\n`);
      writeFileSync(join(home, 'continue'), '');
      await waitFor('examined');
      expect(readFileSync(lock, 'utf8')).toBe(`${process.pid}\n`);
      expect(existsSync(input.replace('.json', '.ready.json'))).toBe(false);
      rmSync(lock);
      expect(await exited).toBe(0);
      expect(existsSync(input.replace('.json', '.ready.json'))).toBe(true);
    } finally {
      child?.kill('SIGTERM');
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * Found on a real machine: a reaping guard left since 2026-09-09, the minute the process table was
   * full. The shell exits at once when it cannot fork, so a reaper that cannot start `rmdir` leaves
   * its guard for good, and every later sender that meets a dead owner's lock spins out its whole
   * attempt budget. An `rmdir` that fails stands in for that fork here.
   *
   * Every wait is on observable state with a generous deadline, never on elapsed time, because this
   * runs sender processes that a loaded machine can delay by many seconds.
   */
  it('recovers lock reclaiming after a reaper leaves its guard behind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-reaping-'));
    const isolation = isolateProviders();
    const senders: ReturnType<typeof spawn>[] = [];
    try {
      const home = join(root, 'state');
      const pending = join(home, 'spool', 'pending');
      mkdirSync(pending, { recursive: true });
      const lock = join(pending, HOOK_QUOTA_LOCK_FILE);
      const guard = join(pending, HOOK_QUOTA_REAPING_DIR);
      const deadOwner = () => `${spawnSync('/bin/sh', ['-c', 'exit 0']).pid}\n`;
      const waitUntil = async (what: string, ready: () => boolean) => {
        const deadline = Date.now() + 90_000;
        while (!ready()) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
          await sleep(20);
        }
      };
      const start = (relay: string, name: string) => {
        const input = join(pending, name);
        writeFileSync(input, JSON.stringify({ synthetic: name }));
        const child = spawn(
          '/bin/sh',
          [relay, '--send', 'claude-code', 'Stop', 'lifecycle', input],
          { env: isolation.environment({}, {}), stdio: 'ignore' },
        );
        senders.push(child);
        let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        child.once('exit', (code, signal) => {
          exit = { code, signal };
        });
        return { exit: () => exit };
      };
      const installedBin = (name: string, files: Record<string, string>) => {
        const bin = join(root, name, 'bin');
        mkdirSync(bin, { recursive: true });
        for (const [file, text] of Object.entries(files)) {
          writeFileSync(join(bin, file), text);
          chmodSync(join(bin, file), 0o700);
        }
        return bin;
      };

      const broken = writeRelayScript(join(root, 'broken-hooks'), home, {
        PATH: [installedBin('broken', { rmdir: '#!/bin/sh\nexit 1\n' }), '/usr/bin', '/bin'].join(
          delimiter,
        ),
      });
      writeFileSync(lock, deadOwner());
      const first = start(broken, 'claude-code_1-1-a.json');
      await waitUntil('the first sender to exit', () => first.exit() !== undefined);
      expect(first.exit()).toEqual({ code: 0, signal: null });
      expect(existsSync(join(pending, 'claude-code_1-1-a.ready.json'))).toBe(true);
      expect(existsSync(guard)).toBe(true);

      // Another owner dies holding the lock. The lock loop is the relay's only `sleep`, so a sender
      // that has slept has failed to take the lock and failed to take the guard. From then on it may
      // not publish while the guard is there; it spins on its attempt budget instead.
      const spun = join(root, 'spun');
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [
          installedBin('observed', { sleep: `#!/bin/sh\n: > '${spun}'\nexec /bin/sleep "$@"\n` }),
          '/usr/bin',
          '/bin',
        ].join(delimiter),
      });
      const deadLock = deadOwner();
      writeFileSync(lock, deadLock);
      const spinner = start(relay, 'claude-code_2-1-spin.json');
      await waitUntil('the sender to meet the guard', () => existsSync(spun));
      expect(spinner.exit()).toBeUndefined();
      expect(existsSync(join(pending, 'claude-code_2-1-spin.ready.json'))).toBe(false);
      expect(readFileSync(lock, 'utf8')).toBe(deadLock);
      expect(existsSync(guard)).toBe(true);

      const abandoned = new Date(Date.now() - STALE_HOOK_QUOTA_REAPING_MS - 1_000);
      utimesSync(guard, abandoned, abandoned);
      const warnings: string[] = [];
      new HookIngress({
        adapters: [],
        registry: { ingest: () => 1, flush: () => true } as unknown as SessionRegistry,
        tailer: { track() {} } as unknown as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: { info() {}, debug() {}, warn: (message) => warnings.push(message) },
      }).drainSpool();
      // Not asserted on the filesystem: the live sender may take a fresh guard the moment it is gone.
      expect(warnings).toContain('abandoned relay reaping guard removed');

      // The same sender, still within its budget, now reclaims the dead owner's lock and publishes.
      await waitUntil('the spinning sender to exit', () => spinner.exit() !== undefined);
      expect(spinner.exit()).toEqual({ code: 0, signal: null });
      expect(existsSync(join(pending, 'claude-code_2-1-spin.ready.json'))).toBe(true);
      expect(existsSync(lock)).toBe(false);
      expect(existsSync(guard)).toBe(false);
    } finally {
      for (const sender of senders) if (sender.exitCode === null) sender.kill('SIGKILL');
      isolation.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);

  /**
   * The regression that matters most, and the cheapest one to state: an earlier relay measured the
   * offline spool by running `wc -c` on every file in it, which made one hook's cost proportional
   * to the queue depth it was joining. Nothing about the delivered payload was wrong, so no
   * behavioural test caught it. This one reads the generated text instead.
   */
  it('measures the offline spool without spawning a process per pending file', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-cost-'));
    try {
      const home = join(root, 'state');
      const script = readFileSync(
        writeRelayScript(join(home, 'hooks'), home, { PATH: '/bin' }),
        'utf8',
      );
      const sendBranch = script.slice(script.indexOf('if [ "$1" = "--send" ]'));

      const loopOverPending = /\bfor\b[^\n]*\$(?:\{)?PENDING/.test(sendBranch);
      expect(loopOverPending).toBe(false);
      expect(sendBranch).not.toMatch(/wc -c < "\$ITEM"/);
      expect(sendBranch).toContain('set -- "$PENDING"/*.ready.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits without reading stdin while the breaker is tripped', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-breaker-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/bin:/usr/bin' });
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'hooks-off'), '{"reason":"pending-files"}\n');

      const result = spawnSync('/bin/sh', [relay, 'claude-code'], {
        env: {},
        encoding: 'utf8',
        input: JSON.stringify({ hook: 'dropped while tripped' }),
      });

      expect(result.status).toBe(0);
      expect(existsSync(pendingDir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /*
   * The daemon takes a file that has been there for ten seconds. A sender that was halted for so long,
   * as when the lid is closed, finds its own gone. Then nothing is lost, and a marker for a full queue
   * would throw away every hook until the next drain.
   */
  it.each([
    ['before it begins', 'lifecycle', 'an empty'],
    ['before it begins', 'retain', 'an empty'],
    ['while it asks the daemon', 'lifecycle', 'an empty'],
    ['while it asks the daemon', 'retain', 'an empty'],
    ['while it asks the daemon', 'shed-first', 'a full'],
    ['while it asks the daemon', 'lifecycle', 'an abandoned'],
  ])('ends well when its file is taken %s (%s, %s queue)', (when, pressure, queue) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-taken-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      const asked = join(root, 'asked');
      mkdirSync(bin, { recursive: true });
      mkdirSync(pendingDir, { recursive: true });
      const now = Math.floor(Date.now() / 1000);
      const waits = queue === 'a full' ? MAX_HOOK_SHED_FIRST_PENDING_FILES : 1;
      const since = queue === 'an abandoned' ? now - HOOK_ABANDONED_AFTER_SECONDS - 60 : now;
      for (let i = 0; i < waits; i++)
        writeFileSync(join(pendingDir, `codex_${since}-1-${i}.ready.json`), '{}');
      const waiting = readdirSync(pendingDir);
      const hook = join(pendingDir, `codex_${now}-2-cc.json`);
      if (when !== 'before it begins') writeFileSync(hook, '{"own":1}');
      // The daemon takes the file while curl waits for its answer.
      const take = `#!/bin/sh\n: > '${asked}'\nmv '${hook}' '${root}/taken'\nexit 28\n`;
      writeFileSync(join(bin, 'curl'), take, { mode: 0o700 });
      writeFileSync(join(home, 'daemon.json'), '{"port": 1, "token": "a"}');
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });

      const args = [relay, '--send', 'codex', 'Unknown', pressure, hook];
      expect(spawnSync('/bin/sh', args, { env: {} }).status).toBe(0);

      expect(existsSync(asked)).toBe(when !== 'before it begins');
      expect(readdirSync(home).sort()).toEqual(['daemon.json', 'hooks', 'spool']);
      expect(readdirSync(pendingDir).sort()).toEqual(waiting.sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(SHELLS)('keeps a hook whose file is taken while it is read, in %s', async (shell) => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-taken-early-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      mkdirSync(bin, { recursive: true });
      // As when the agent needs more than ten seconds for its hook.
      const take = `#!/bin/sh\nrm '${pendingDir}/'*.json\nexec /usr/bin/head "$@"\n`;
      writeFileSync(join(bin, 'head'), take, { mode: 0o700 });
      const relay = writeRelayScript(join(home, 'hooks'), home, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });
      const inShell = join(root, 'in-shell.sh');
      writeFileSync(inShell, `exec ${shell} '${relay}' codex Stop lifecycle`);

      expect(await runHook([inShell], '{"own":1}')).toEqual({ status: 0, out: '', err: '' });

      const waiting = () =>
        readdirSync(pendingDir)
          .filter((name) => name.endsWith('.ready.json'))
          .map((name) => readFileSync(join(pendingDir, name), 'utf8'));
      await expect.poll(waiting, { timeout: 10_000 }).toEqual(['{"own":1}']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(SHELLS)(
    'says nothing when the folder of Salidium is deleted while a hook runs, in %s',
    async (shell) => {
      const root = mkdtempSync(join(tmpdir(), 'salidium-relay-deleted-'));
      try {
        const home = join(root, 'state');
        const bin = join(root, 'installed', 'bin');
        mkdirSync(bin, { recursive: true });
        const remove = `#!/bin/sh\nrm -r '${join(home, 'spool')}'\nexec /usr/bin/head "$@"\n`;
        writeFileSync(join(bin, 'head'), remove, { mode: 0o700 });
        const relay = writeRelayScript(join(home, 'hooks'), home, {
          PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
        });
        const inShell = join(root, 'in-shell.sh');
        writeFileSync(inShell, `exec ${shell} '${relay}' codex Stop lifecycle`);

        const result = await runHook([inShell], '{"own":1}');

        expect(result).toEqual({ status: 0, out: '', err: '' });
        expect(readdirSync(home)).toEqual(['hooks']);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('silences the shell before it opens a file, because the shell itself tells why it cannot', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-silent-'));
    try {
      const script = readFileSync(writeRelayScript(join(root, 'hooks'), root), 'utf8');

      const tooLate = script.split('\n').filter((line) => /[<>] *"\$\w+" 2>/.test(line));

      expect(tooLate).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('leaves a file that cannot be moved to the drain, and tells of no full queue', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-unmoved-'));
    try {
      const pendingDir = join(root, 'spool', 'pending');
      const bin = join(root, 'installed', 'bin');
      mkdirSync(bin, { recursive: true });
      mkdirSync(pendingDir, { recursive: true });
      writeFileSync(join(bin, 'mv'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      const hook = join(pendingDir, 'codex_1700000000-2-cc.json');
      writeFileSync(hook, '{"own":1}');
      const relay = writeRelayScript(join(root, 'hooks'), root, {
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      });
      const args = [relay, '--send', 'codex', 'Stop', 'lifecycle', hook];
      expect(spawnSync('/bin/sh', args, { env: {} }).status).toBe(0);
      expect(readdirSync(pendingDir)).toEqual(['codex_1700000000-2-cc.json']);
      expect(readdirSync(root).sort()).toEqual(['hooks', 'installed', 'spool']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('sheds tool observations in order while preserving lifecycle capacity', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-ceiling-'));
    try {
      const home = join(root, 'state');
      const pendingDir = join(home, 'spool', 'pending');
      const relay = writeRelayScript(join(home, 'hooks'), home, { PATH: '/bin:/usr/bin' });
      mkdirSync(pendingDir, { recursive: true });
      for (let i = 0; i < MAX_HOOK_SHED_FIRST_PENDING_FILES; i++)
        writeFileSync(join(pendingDir, `claude-code-${i}.ready.json`), '{}');

      const pre = join(pendingDir, 'claude-code-pre.json');
      writeFileSync(pre, JSON.stringify({ hook_event_name: 'PreToolUse' }));
      const preResult = spawnSync(
        '/bin/sh',
        [relay, '--send', 'claude-code', 'PreToolUse', 'shed-first', pre],
        { env: {}, encoding: 'utf8' },
      );
      expect(preResult.status).toBe(0);
      expect(existsSync(pre)).toBe(false);
      expect(JSON.parse(readFileSync(join(home, HOOK_SHED_FIRST_FILE), 'utf8'))).toMatchObject({
        event: 'PreToolUse',
        exactCount: null,
      });

      for (let i = MAX_HOOK_SHED_FIRST_PENDING_FILES; i < MAX_HOOK_SHED_SECOND_PENDING_FILES; i++)
        writeFileSync(join(pendingDir, `claude-code-${i}.ready.json`), '{}');
      const post = join(pendingDir, 'claude-code-post.json');
      writeFileSync(post, JSON.stringify({ hook_event_name: 'PostToolUse' }));
      const postResult = spawnSync(
        '/bin/sh',
        [relay, '--send', 'claude-code', 'PostToolUse', 'shed-second', post],
        { env: {}, encoding: 'utf8' },
      );
      expect(postResult.status).toBe(0);
      expect(existsSync(post)).toBe(false);
      expect(JSON.parse(readFileSync(join(home, HOOK_SHED_SECOND_FILE), 'utf8'))).toMatchObject({
        event: 'PostToolUse',
        exactCount: null,
      });

      for (let i = MAX_HOOK_SHED_SECOND_PENDING_FILES; i < MAX_HOOK_PENDING_FILES; i++)
        writeFileSync(join(pendingDir, `claude-code-${i}.ready.json`), '{}');
      const ordinary = join(pendingDir, 'claude-code-ordinary.json');
      writeFileSync(ordinary, JSON.stringify({ hook_event_name: 'Notification' }));
      const ordinaryResult = spawnSync(
        '/bin/sh',
        [relay, '--send', 'claude-code', 'Notification', 'retain', ordinary],
        { env: {}, encoding: 'utf8' },
      );
      expect(ordinaryResult.status).toBe(0);
      expect(existsSync(ordinary)).toBe(false);
      expect(JSON.parse(readFileSync(join(home, HOOK_SHED_RETAIN_FILE), 'utf8'))).toMatchObject({
        reason: 'ordinary-capacity-full',
        exactCount: null,
      });

      const lifecycle = join(pendingDir, 'claude-code-lifecycle.json');
      writeFileSync(lifecycle, JSON.stringify({ hook_event_name: 'Stop' }));
      const lifecycleResult = spawnSync(
        '/bin/sh',
        [relay, '--send', 'claude-code', 'Stop', 'lifecycle', lifecycle],
        { env: {}, encoding: 'utf8' },
      );
      expect(lifecycleResult.status).toBe(0);
      expect(existsSync(lifecycle)).toBe(false);
      expect(existsSync(join(pendingDir, 'claude-code-lifecycle.ready.json'))).toBe(true);

      for (let i = MAX_HOOK_PENDING_FILES + 1; i < MAX_HOOK_ABSOLUTE_PENDING_FILES; i++)
        writeFileSync(join(pendingDir, `claude-code-${i}.ready.json`), '{}');
      const terminal = join(pendingDir, 'claude-code-terminal.json');
      writeFileSync(terminal, JSON.stringify({ hook_event_name: 'SessionEnd' }));
      const terminalResult = spawnSync(
        '/bin/sh',
        [relay, '--send', 'claude-code', 'SessionEnd', 'lifecycle', terminal],
        { env: {}, encoding: 'utf8' },
      );

      expect(terminalResult.status).toBe(0);
      expect(existsSync(terminal)).toBe(false);
      expect(readdirSync(pendingDir)).toHaveLength(MAX_HOOK_ABSOLUTE_PENDING_FILES);
      const breaker = JSON.parse(readFileSync(join(home, 'hooks-off'), 'utf8'));
      expect(breaker).toMatchObject({
        reason: 'lifecycle-reserve-full',
        event: 'SessionEnd',
        exactCount: null,
      });

      const result = spawnSync('/bin/sh', [relay, 'claude-code', 'SessionEnd', 'lifecycle'], {
        env: {},
        encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: 'SessionEnd' }),
      });
      expect(result.status).toBe(0);
      expect(readdirSync(pendingDir)).toHaveLength(MAX_HOOK_ABSOLUTE_PENDING_FILES);

      // The hard breaker stays until ordinary capacity is available again.
      const ingress = new HookIngress({
        adapters: [],
        registry: { ingest: () => 1, flush: () => true } as unknown as SessionRegistry,
        tailer: { track() {} } as unknown as TranscriptTailer,
        spoolDir: join(home, 'spool'),
        breakerFile: join(home, 'hooks-off'),
        userHome: root,
        log: createLogger('silent'),
      });
      ingress.drainSpool();
      expect(existsSync(join(home, 'hooks-off'))).toBe(true);
      rmSync(pendingDir, { recursive: true, force: true });
      mkdirSync(pendingDir);
      ingress.drainSpool();
      expect(existsSync(join(home, 'hooks-off'))).toBe(false);
      expect(existsSync(join(home, HOOK_SHED_RETAIN_FILE))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('always includes system PATH directories even when another trusted directory exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-relay-path-'));
    try {
      const extraBin = join(root, 'only-bin');
      mkdirSync(extraBin, { mode: 0o700 });
      const relay = writeRelayScript(join(root, 'hooks'), root, { PATH: extraBin });
      const text = readFileSync(relay, 'utf8');
      const pathLine = text.split('\n').find((line) => line.startsWith("PATH='")) ?? '';
      for (const dir of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
        expect(pathLine).toContain(dir);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
