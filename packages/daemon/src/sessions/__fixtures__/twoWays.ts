import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SyntheticOpenCodeStore } from '@salidium/adapter-opencode/testing';
import type { ProviderId, SessionPage } from '@salidium/protocol';
import { vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../../daemon.ts';
import { conversationText } from '../../enrich/conversationText.ts';

/*
 * For tests: made-up sessions as their programs tell them, by hooks and in the record, and a daemon
 * that gets both in any order, also while it was not running and after it started anew.
 */

export type Program = 'claude-code' | 'codex';

export type Step =
  | { asks: string; added?: true }
  | { says: string }
  | { ends: string }
  | { runs: string; prints?: string; code?: number }
  /** A helper of Claude Code that runs one command. */
  | { helper: string; does: string; prints: string }
  | { edits: string; from: string; to: string };

/** A piece of what one way tells. */
export interface Piece {
  way: 'hook' | 'record';
  /** Seconds since the begin of the story. */
  at: number;
  json: Record<string, unknown>;
  /** Where a record goes that is not of the agent itself. */
  file?: string;
}

const START = Date.parse('2026-10-02T12:00:00.000Z');
const timeOf = (at: number) => new Date(START + Math.round(at * 1000)).toISOString();

export class Story {
  readonly id: string;
  readonly file: string;
  readonly repo: string;
  readonly pieces: Piece[] = [];
  readonly program: Program;
  #at = 0;
  #turn = 0;
  #n = 0;

  constructor(program: Program, userHome: string, n: number) {
    this.program = program;
    this.id = `41111111-2222-4333-8444-${String(n).padStart(12, '0')}`;
    this.repo = join(userHome, `shop${n}`);
    this.file =
      program === 'claude-code'
        ? join(userHome, '.claude/projects', `-shop${n}`, `${this.id}.jsonl`)
        : join(
            userHome,
            '.codex/sessions/2026/10/02',
            `rollout-2026-10-02T12-00-00-${this.id}.jsonl`,
          );
  }

  /** Its own record, and those of its helpers. */
  get files(): string[] {
    return [...new Set([this.file, ...this.pieces.flatMap(({ file }) => file ?? [])])];
  }

  get name(): string {
    return `${this.program}:${this.id}`;
  }

  /** The records and the hooks of some steps, each pair next to each other. */
  tell(...steps: Step[]): Piece[] {
    const from = this.pieces.length;
    for (const step of steps) this.program === 'codex' ? this.#codex(step) : this.#claude(step);
    return this.pieces.slice(from);
  }

  #record(json: Record<string, unknown>, file?: string): void {
    this.#at += 1;
    this.pieces.push({
      way: 'record',
      at: this.#at,
      json: { timestamp: timeOf(this.#at), ...json },
      ...(file ? { file } : {}),
    });
  }

  /** A hook that arrives just after what it tells. */
  #hook(event: string, json: Record<string, unknown>): void {
    const turn = `${this.program === 'codex' ? 'turn' : 'p'}${this.#turn}`;
    this.pieces.push({
      way: 'hook',
      at: this.#at + 0.2,
      json: {
        session_id: this.id,
        transcript_path: this.file,
        cwd: this.repo,
        [this.program === 'codex' ? 'turn_id' : 'prompt_id']: turn,
        hook_event_name: event,
        ...json,
      },
    });
  }

  #claude(step: Step): void {
    this.#n += 1;
    const [n, promptId] = [this.#n, `p${this.#turn}`];
    // Of the helper that works, whose record is a file of its own.
    let who: { agent_id?: string; agent_type?: string } = {};
    const row = (json: Record<string, unknown>) =>
      this.#record(
        {
          cwd: this.repo,
          sessionId: this.id,
          version: '2.1.300',
          gitBranch: 'main',
          userType: 'external',
          entrypoint: 'cli',
          isSidechain: who.agent_id !== undefined,
          agentId: who.agent_id,
          uuid: `u${this.pieces.length}`,
          ...json,
        },
        who.agent_id && this.file.replace(/\.jsonl$/, `/subagents/agent-${who.agent_id}.jsonl`),
      );
    const agent = (content: object, stop_reason = 'tool_use') =>
      row({
        type: 'assistant',
        requestId: `r${n}`,
        message: {
          ...{ id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-opus-5' },
          ...{ content: [content], stop_reason, stop_sequence: null },
          usage: { input_tokens: 2, output_tokens: 10 },
        },
      });
    const call = (
      name: string,
      input: object,
      shown: string,
      result: object,
      code = 0,
      meanwhile?: () => void,
    ) => {
      const id = `toolu_${n}${who.agent_id ?? ''}`;
      const called = { ...who, tool_name: name, tool_use_id: id, tool_input: input };
      agent({ type: 'tool_use', id, name, input });
      this.#hook('PreToolUse', called);
      meanwhile?.();
      const text = code ? `Exit code ${code}\n${shown}` : shown;
      const content = [{ type: 'tool_result', tool_use_id: id, content: text, is_error: code > 0 }];
      const toolUseResult = code ? `Error: ${text}` : result;
      row({ type: 'user', message: { role: 'user', content }, toolUseResult });
      if (code) this.#hook('PostToolUseFailure', { ...called, error: text });
      else this.#hook('PostToolUse', { ...called, tool_response: result });
    };
    if ('asks' in step) {
      if (step.added)
        row({
          type: 'attachment',
          attachment: { type: 'queued_command', prompt: step.asks, commandMode: 'prompt' },
        });
      else {
        this.#turn += 1;
        const message = { role: 'user', content: step.asks };
        row({ type: 'user', promptId: `p${this.#turn}`, message });
      }
      this.#hook('UserPromptSubmit', { prompt: step.asks });
    } else if ('says' in step) agent({ type: 'text', text: step.says });
    else if ('ends' in step) {
      agent({ type: 'text', text: step.ends }, 'end_turn');
      row({ type: 'system', subtype: 'turn_duration', durationMs: 1000, promptId });
      this.#hook('Stop', { last_assistant_message: step.ends });
    } else if ('runs' in step) {
      const { runs: command, prints = '', code } = step;
      call('Bash', { command }, prints, { stdout: prints, stderr: '', interrupted: false }, code);
    } else if ('helper' in step) {
      const { helper: prompt, does: command, prints } = step;
      const report = 'I ran it.';
      const result = { status: 'completed', prompt, content: [{ type: 'text', text: report }] };
      const input = { description: 'Help', prompt, subagent_type: 'general-purpose' };
      call('Agent', input, report, { ...result, agentId: `a${n}` }, 0, () => {
        who = { agent_id: `a${n}`, agent_type: 'general-purpose' };
        this.#hook('SubagentStart', who);
        row({ type: 'user', promptId, message: { role: 'user', content: prompt } });
        call('Bash', { command }, prints, { stdout: prints, stderr: '', interrupted: false });
        agent({ type: 'text', text: report }, 'end_turn');
        this.#hook('SubagentStop', { ...who, last_assistant_message: report });
        who = {};
      });
    } else {
      const file_path = join(this.repo, step.edits);
      const lines = [`-${step.from}`, `+${step.to}`];
      const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines };
      call(
        'Edit',
        { file_path, old_string: step.from, new_string: step.to },
        `The file ${file_path} has been updated.`,
        { filePath: file_path, structuredPatch: [hunk], originalFile: step.from },
      );
    }
  }

  #codex(step: Step): void {
    this.#n += 1;
    const call_id = `call_${this.#n}`;
    const row = (type: string, payload: Record<string, unknown>) => this.#record({ type, payload });
    const message = (type: string, text: string) => row('event_msg', { type, message: text });
    if (this.#turn === 0 && !this.pieces.length)
      row('session_meta', { id: this.id, cwd: this.repo, cli_version: '0.150.0' });
    if ('asks' in step) {
      if (!step.added) {
        this.#turn += 1;
        row('event_msg', { type: 'task_started', turn_id: `turn${this.#turn}` });
      }
      message('user_message', step.asks);
      this.#hook('UserPromptSubmit', { prompt: step.asks });
    } else if ('says' in step) message('agent_message', step.says);
    else if ('ends' in step) {
      message('agent_message', step.ends);
      const turn_id = `turn${this.#turn}`;
      row('event_msg', { type: 'task_complete', turn_id, last_agent_message: step.ends });
      this.#hook('Stop', { last_assistant_message: step.ends });
    } else if ('runs' in step) {
      const { runs: command, prints = '', code = 0 } = step;
      const called = { tool_name: 'Bash', tool_use_id: call_id, tool_input: { command } };
      row('response_item', {
        ...{ type: 'function_call', name: 'exec_command', call_id },
        arguments: JSON.stringify({ cmd: command, workdir: this.repo }),
      });
      this.#hook('PreToolUse', called);
      row('response_item', {
        ...{ type: 'function_call_output', call_id },
        output: `Chunk ID: 0ee593\nWall time: 0.0123 seconds\nProcess exited with code ${code}\nOriginal token count: 13\nOutput:\n${prints}`,
      });
      this.#hook('PostToolUse', { ...called, tool_response: prints });
    } else if ('helper' in step) throw new Error('only Claude Code has a helper here');
    else {
      const input = `*** Begin Patch\n*** Update File: ${step.edits}\n@@\n-${step.from}\n+${step.to}\n*** End Patch`;
      const called = {
        tool_name: 'apply_patch',
        tool_use_id: call_id,
        tool_input: { command: input },
      };
      row('response_item', {
        ...{ type: 'custom_tool_call', status: 'completed', call_id, name: 'apply_patch', input },
      });
      this.#hook('PreToolUse', called);
      const unified_diff = `@@ -1 +1 @@\n-${step.from}\n+${step.to}`;
      row('event_msg', {
        ...{ type: 'patch_apply_end', call_id, turn_id: `turn${this.#turn}` },
        ...{ stdout: '', stderr: '', success: true, status: 'completed' },
        changes: { [join(this.repo, step.edits)]: { type: 'update', unified_diff } },
      });
      this.#hook('PostToolUse', {
        ...called,
        tool_response: 'Success. Updated the following files:',
      });
    }
  }
}

/** A daemon with a home of its own, which can be stopped and started again. */
export class Recorder {
  readonly #folder = mkdtempSync(join(tmpdir(), 'salidium-two-ways-'));
  readonly userHome = join(this.#folder, 'home');
  readonly home = join(this.#folder, 'salidium');
  readonly #stories = new Set<Story>();
  readonly #providers: ProviderId[] = ['claude-code', 'codex'];
  #daemon: DaemonHandle | undefined;
  #runs = 0;

  get daemon(): DaemonHandle {
    if (!this.#daemon) throw new Error('not started');
    return this.#daemon;
  }

  story(program: Program): Story {
    const story = new Story(program, this.userHome, this.#stories.size + 1);
    this.#stories.add(story);
    return story;
  }

  /** Of OpenCode, which is read from then on too. */
  openCodeStore(): SyntheticOpenCodeStore {
    const data = join(this.userHome, '.local/share');
    mkdirSync(join(data, 'opencode'), { recursive: true });
    vi.stubEnv('XDG_DATA_HOME', data);
    this.#providers.push('salidium/opencode');
    return new SyntheticOpenCodeStore(join(data, 'opencode/opencode.db'));
  }

  async start(): Promise<void> {
    this.#daemon = await startDaemon({
      home: this.home,
      userHome: this.userHome,
      port: 0,
      providers: this.#providers,
      gitEnrichment: false,
      historyDays: 36_500,
      logLevel: 'silent',
    });
  }

  async stop(): Promise<void> {
    await this.#daemon?.stop();
    this.#daemon = undefined;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async end(): Promise<void> {
    await this.stop();
    vi.unstubAllEnvs();
    rmSync(this.#folder, { recursive: true, force: true });
  }

  /** A hook goes to the daemon, or to the spool while there is none. A record goes to its file. */
  give(story: Story, pieces: readonly Piece[]): void {
    for (const { way, at, json, file: own } of pieces) {
      this.#runs += 1;
      const run = `100-${this.#runs}`;
      if (way === 'record') {
        const record = own ?? story.file;
        mkdirSync(dirname(record), { recursive: true });
        appendFileSync(record, `${JSON.stringify(json)}\n`);
      } else if (this.#daemon) this.#daemon.hooks.handle(story.program, json, timeOf(at), run);
      else {
        const pending = join(this.home, 'spool/pending');
        mkdirSync(pending, { recursive: true, mode: 0o700 });
        const order = String(1_766_232_000 + this.#runs);
        const file = join(pending, `${story.program}_${order}-${run}.ready.json`);
        writeFileSync(file, JSON.stringify(json));
        utimesSync(file, new Date(timeOf(at)), new Date(timeOf(at)));
      }
    }
  }

  /** Codex writes the whole history of a session down again in its newer form. */
  writeAgain({ file, id, pieces }: Story): void {
    let turn_id = '';
    const lines = pieces.flatMap(({ way, json }, n) => {
      if (way === 'hook') return [];
      const payload = json.payload as Record<string, unknown>;
      if (payload.type === 'task_started') turn_id = String(payload.turn_id);
      const type = { user_message: 'UserMessage', agent_message: 'AgentMessage' }[
        String(payload.type)
      ];
      if (!type) return JSON.stringify(json);
      const content = [{ type: type === 'UserMessage' ? 'text' : 'Text', text: payload.message }];
      const at = Date.parse(String(json.timestamp));
      const item = {
        ...{
          type: 'item_completed',
          thread_id: id,
          turn_id,
          item: { type, id: `item-${n}`, content },
        },
        ...{ started_at_ms: at, completed_at_ms: at },
      };
      return JSON.stringify({ ...json, payload: item });
    });
    writeFileSync(`${file}.new`, `${lines.join('\n')}\n`);
    renameSync(`${file}.new`, file);
  }

  /** Waits until every hook and every file was read to its end. A busy machine can be slow with that. */
  async read(): Promise<void> {
    const store = new DatabaseSync(join(this.home, 'salidium.db'), { readOnly: true });
    const offsets = store.prepare('SELECT path, byte_offset AS at FROM sources');
    try {
      await vi.waitFor(
        () => {
          const read = new Map(offsets.all().map(({ path, at }) => [String(path), Number(at)]));
          const pending = join(this.home, 'spool/pending');
          const left = existsSync(pending) ? readdirSync(pending).length : 0;
          if (left > 0) throw new Error(`${left} hooks still wait`);
          for (const file of [...this.#stories].flatMap((story) => story.files)) {
            const { size = 0 } = statSync(file, { throwIfNoEntry: false }) ?? {};
            if ((read.get(file) ?? 0) === size) continue;
            this.daemon.tailer.track(file);
            throw new Error(`${file} was read to ${read.get(file) ?? 0} of ${size}`);
          }
        },
        { timeout: 60_000, interval: 20 },
      );
    } finally {
      store.close();
    }
  }

  async page({ name }: Pick<Story, 'name'>): Promise<SessionPage> {
    const response = await this.#ask(`/api/sessions/${encodeURIComponent(name)}/page`);
    return (await response.json()) as SessionPage;
  }

  /** What another agent would get to read. */
  async textFor({ name }: Story): Promise<string> {
    let text = '';
    const { registry } = this.daemon;
    await conversationText(
      (...which) => registry.eventsAfter(name, ...which),
      async (part) => {
        text += part;
      },
      { known: registry.knownValues(name) },
    );
    return text;
  }

  #ask(path: string): Promise<Response> {
    const { port, token } = this.daemon;
    return fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }
}
