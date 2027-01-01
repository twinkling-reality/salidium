/*
 * Walks through always-on mode on macOS the way a person does: from the last release to this
 * version, through a crash, a login, turning it off and taking it out, through the setup of the first
 * start and through the window. The unit tests play launchctl and the Swift compiler; here both are
 * real, and so are npx and the hook script.
 *
 *   node scripts/walk-macos-service.mjs --to salidium-X.Y.Z.tgz [--from salidium@latest] [--out DIR]
 *
 * It installs login items, kills processes and removes Salidium again, so it runs only on a machine
 * that GitHub throws away afterwards. Anywhere else it needs a home of its own and replacements for
 * launchctl and the compiler, and refuses packages that would reach for the real ones.
 *
 * Every step prints what the person sees. A line that starts with WRONG says what a person would
 * lose, not find or misread, and makes the walk fail at the end; a line that starts with SEEN is
 * worth knowing and fails nothing.
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const DAEMON = 'com.salidium.daemon';
const MENU = 'com.salidium.menubar';
const REAL_LAUNCHCTL = '/bin/launchctl';
const REAL_TOOLS = [REAL_LAUNCHCTL, '/usr/bin/swiftc'];
const REAL_OSASCRIPT = '/usr/bin/osascript';

const { values: options } = parseArgs({
  options: {
    from: { type: 'string', default: 'salidium@latest' },
    to: { type: 'string' },
    out: { type: 'string' },
    home: { type: 'string', default: homedir() },
    launchctl: { type: 'string', default: REAL_LAUNCHCTL },
    osascript: { type: 'string', default: REAL_OSASCRIPT },
    // For a machine where the usual port is taken.
    port: { type: 'string' },
    walks: { type: 'string', default: 'person,name,node,setup,window' },
    // Leaves out the last step, `salidium uninstall`.
    'keep-hooks': { type: 'boolean', default: false },
  },
});
if (!options.to) throw new Error('usage: node scripts/walk-macos-service.mjs --to PACKAGE.tgz');

const thrownAway =
  process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
const uid = userInfo().uid;
const lab = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-walk-')));
const out = resolve(options.out ?? join(lab, 'out'));
mkdirSync(out, { recursive: true });

const wrong = [];
const seen = [];
let step = '';

const say = (text) => console.log(text);
/** What must hold for a person. The sentence says what is wrong when it does not. */
function must(holds, sentence) {
  if (holds) return true;
  wrong.push({ step, sentence });
  say(`WRONG  ${sentence}`);
  return false;
}
function noticed(sentence) {
  seen.push({ step, sentence });
  say(`SEEN   ${sentence}`);
}
async function until(seconds, ask) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (Date.now() > end) return undefined;
    await sleep(250);
  }
}

function sh(command, args, more = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 300_000, ...more });
  if (result.error) throw result.error;
  return { code: result.status, text: `${result.stdout}${result.stderr}`, stdout: result.stdout };
}

/**
 * A package that can be told from the last release. While a branch still carries the version of the
 * release, an update to it would be none, so its copy gets the next number.
 */
function unpack(spec, name, above) {
  const folder = join(lab, name);
  mkdirSync(folder);
  let archive = resolve(spec);
  if (!existsSync(archive)) {
    if (!thrownAway) throw new Error(`${spec} is not a file, and only a runner may fetch it`);
    const packed = sh('npm', ['pack', spec, '--silent', '--pack-destination', folder]);
    if (packed.code !== 0) throw new Error(`npm did not deliver ${spec}:\n${packed.text}`);
    archive = join(folder, packed.stdout.trim().split('\n').at(-1));
  }
  sh('/usr/bin/tar', ['-xzf', archive, '-C', folder]);
  const root = join(folder, 'package');
  if (!thrownAway) {
    const program = readFileSync(join(root, 'bundle/salidium.mjs'), 'utf8');
    for (const tool of REAL_TOOLS)
      if (program.includes(tool)) throw new Error(`refused: ${spec} would call ${tool}`);
  }
  const path = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (manifest.version === above) {
    const [major, minor, patch] = above.split('-')[0].split('.').map(Number);
    manifest.version = `${major}.${minor}.${patch + 1}`;
    writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
    say(`The packed version is ${above} like the release. Its copy here is ${manifest.version}.`);
  }
  const again = sh('npm', ['pack', '--silent', '--ignore-scripts', '--pack-destination', lab], {
    cwd: root,
  });
  if (again.code !== 0) throw new Error(`npm could not pack ${name}:\n${again.text}`);
  return { version: manifest.version, spec: join(lab, again.stdout.trim().split('\n').at(-1)) };
}

/** The entry of launchd for one of the two login items. */
function item(label) {
  const { code, text } = sh(options.launchctl, ['print', `gui/${uid}/${label}`]);
  if (code !== 0) return { loaded: false };
  const field = (name) => new RegExp(`^\\s*${name} = (.+)$`, 'm').exec(text)?.[1];
  const number = (name) => (field(name) === undefined ? undefined : Number(field(name)));
  return {
    loaded: true,
    state: field('state'),
    pid: number('pid'),
    runs: number('runs'),
    lastExit: field('last exit code'),
  };
}
/** All processes of this account whose command line holds the text, as "PID COMMAND". */
const processesWith = (text) =>
  sh('/usr/bin/pgrep', ['-fl', '-u', String(uid), '.'])
    .stdout.split('\n')
    .filter((line) => line.includes(text));
function running(pid) {
  try {
    return pid !== undefined && process.kill(pid, 0);
  } catch {
    return false;
  }
}

/** One person: a home folder, a project in it, both agents, and a terminal to type npx into. */
class Person {
  constructor(home, node = dirname(process.execPath)) {
    this.home = home;
    this.node = node;
    this.salidium = join(home, '.salidium');
    this.agentsFolder = join(home, 'Library/LaunchAgents');
    this.project = join(home, 'shop');
    this.claudeSettings = join(home, '.claude/settings.json');
    this.codexHooks = join(home, '.codex/hooks.json');
    this.sessions = [];
    for (const leftover of [this.salidium, ...this.plists()])
      if (existsSync(leftover)) throw new Error(`refused: ${leftover} exists already`);
    for (const folder of ['.claude', '.codex', 'shop/src'])
      mkdirSync(join(home, folder), { recursive: true });
    // Somebody else's hook and setting, which have to survive everything below.
    this.own = {
      cleanupPeriodDays: 90,
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/true' }] }] },
    };
    writeFileSync(this.claudeSettings, `${JSON.stringify(this.own, null, 2)}\n`);
  }

  plists() {
    return [DAEMON, MENU].map((label) => join(this.agentsFolder, `${label}.plist`));
  }

  /** What a terminal of this person has. Nothing of the runner, which would change what npm says. */
  env() {
    const { USER, LOGNAME, TMPDIR } = process.env;
    const known = Object.entries({ USER, LOGNAME, TMPDIR }).filter(([, value]) => value);
    return {
      ...Object.fromEntries(known),
      HOME: this.home,
      SHELL: '/bin/zsh',
      LANG: 'en_US.UTF-8',
      PATH: [this.node, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
      npm_config_update_notifier: 'false',
      ...(options.port ? { SALIDIUM_PORT: options.port } : {}),
    };
  }

  /** Types `npx salidium ...` and shows the answer. */
  type(version, ...args) {
    say(`$ npx salidium@${version.version} ${args.join(' ')}`);
    const answer = sh('npx', ['--yes', '--package', version.spec, '--', 'salidium', ...args], {
      cwd: this.project,
      env: this.env(),
    });
    // Release 0.9.0 prints the token here, and the log of a public repository is public.
    const lines = answer.text
      .replace(/token=\w+/g, 'token=...')
      .trimEnd()
      .split('\n');
    say(lines.map((line) => `  ${line}`).join('\n'));
    if (answer.code !== 0) say(`  (exit ${answer.code})`);
    return answer;
  }

  daemonFile() {
    try {
      return JSON.parse(readFileSync(join(this.salidium, 'daemon.json'), 'utf8'));
    } catch {
      return undefined;
    }
  }

  async ask(path) {
    const daemon = this.daemonFile();
    if (!daemon) return undefined;
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: AbortSignal.timeout(5_000),
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      return undefined;
    }
  }

  /** What a press in the page sends. The compiler of Apple may have to work before the answer. */
  async tell(path, body) {
    const { port, token } = this.daemonFile() ?? {};
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(180_000),
    });
    return { isDone: response.ok, ...(await response.json()) };
  }

  /** The process that answers, or nothing. One that is there and silent is asked again. */
  async answering() {
    for (let tries = 0; tries < 4; tries++) {
      const info = await this.ask('/api/info');
      if (info) return { pid: info.pid, version: this.daemonFile()?.version };
      if (!running(this.daemonFile()?.pid)) return undefined;
      await sleep(500);
    }
    return undefined;
  }

  /**
   * One turn of both agents: a prompt, a changed file, a passing test run and an answer. Each record
   * is written as the agent writes it and each hook runs as the agent runs it, one after the other.
   */
  work(prompt) {
    if (this.sessions.length === 0)
      this.sessions = [new ClaudeSession(this), new CodexSession(this)];
    for (const session of this.sessions) session.turn(prompt);
    say(`Both agents worked: "${prompt}"`);
  }

  /** Whether all that the agents did is there, once each. Waits, because reading takes a moment. */
  async whole(when) {
    for (const session of this.sessions) {
      let last;
      const complete = await until(45, async () => {
        const list = await this.ask('/api/sessions');
        last = list?.find((row) => row.id === session.id);
        const state =
          last && (await this.ask(`/api/sessions/${encodeURIComponent(session.id)}/state`));
        session.found = state?.state;
        return (
          last?.counts.turns === session.turns.length &&
          last.counts.filesChanged === session.turns.length &&
          session.turns.every((prompt) => JSON.stringify(state).includes(prompt))
        );
      });
      const what = last
        ? `requests ${last.counts.turns}, files ${last.counts.filesChanged}`
        : 'nothing at all';
      if (
        must(
          complete,
          `${when}, the page shows ${what} of the ${session.name} session, but there were ${session.turns.length} of each`,
        )
      )
        say(`${when}, the ${session.name} session is whole: ${what}.`);
    }
  }

  /** Whether the hooks reach Salidium too, and not only what it reads in the files of the agents. */
  async heard(when) {
    for (const session of this.sessions) {
      const heard = await until(20, async () => {
        const path = `/api/sessions/${encodeURIComponent(session.id)}/events?limit=20000`;
        return (await this.ask(path))?.some((event) => {
          const text = JSON.stringify(event);
          return text.includes('"channel":"hook"') && text.includes(`"${session.lastCall}"`);
        });
      });
      must(heard, `${when}, nothing arrived from the hooks of ${session.name}`);
    }
  }

  waiting() {
    const folder = join(this.salidium, 'spool/pending');
    return existsSync(folder)
      ? readdirSync(folder).filter((name) => name.endsWith('.json')).length
      : 0;
  }

  /** Waits until launchd holds both items and the daemon it holds is the one that answers. */
  async up(when, version, seconds = 45) {
    const daemon = await until(seconds, async () => {
      const now = await this.answering();
      return now && now.pid === item(DAEMON).pid ? now : undefined;
    });
    if (!daemon) {
      this.logs();
      throw new Error(
        `${when}, Salidium does not answer as the login service within ${seconds} seconds (launchd says: ${JSON.stringify(item(DAEMON))})`,
      );
    }
    must(
      daemon.version === version.version,
      `${when}, version ${daemon.version} runs and not ${version.version}`,
    );
    const menu = await until(15, () => (running(item(MENU).pid) ? item(MENU) : undefined));
    must(
      menu,
      `${when}, the menu bar program does not run (launchd says: ${JSON.stringify(item(MENU))})`,
    );
    say(`${when}, launchd keeps ${daemon.version} (pid ${daemon.pid}) and the menu bar program.`);
    return { daemon: daemon.pid, menu: menu?.pid };
  }

  /** Whether the menu bar program is still the same process after a while, and nothing crashed. */
  async stays(menu, seconds = 40) {
    await sleep(seconds * 1000);
    const now = item(MENU);
    must(
      now.pid === menu && running(menu),
      `the menu bar program ended within ${seconds} seconds (launchd says: ${JSON.stringify(now)})`,
    );
    const log = join(this.salidium, 'menu-bar.log');
    const text = existsSync(log) ? readFileSync(log, 'utf8').trim() : '';
    if (text) noticed(`the menu bar program wrote to its log: ${text.slice(0, 400)}`);
    const reports = join(homedir(), 'Library/Logs/DiagnosticReports');
    const crashes =
      thrownAway && existsSync(reports)
        ? readdirSync(reports).filter((name) => name.startsWith('salidium'))
        : [];
    must(crashes.length === 0, `macOS wrote a crash report: ${crashes.join(', ')}`);
  }

  logs() {
    for (const label of [DAEMON, MENU])
      say(sh(options.launchctl, ['print', `gui/${uid}/${label}`]).text.trim());
    for (const name of ['daemon-startup.log', 'daemon.log', 'menu-bar.log']) {
      const path = join(this.salidium, name);
      if (!existsSync(path)) continue;
      say(`--- the end of ${name}`);
      say(readFileSync(path, 'utf8').trimEnd().split('\n').slice(-12).join('\n').slice(-3000));
    }
  }

  /** Log out and in again, as far as it can be played: both items leave launchd and come back. */
  logout() {
    for (const label of [MENU, DAEMON])
      if (item(label).loaded) sh(options.launchctl, ['bootout', `gui/${uid}/${label}`]);
  }
  login() {
    return this.plists()
      .filter((plist) => existsSync(plist))
      .map((plist) => sh(options.launchctl, ['bootstrap', `gui/${uid}`, plist]));
  }

  /** What still runs out of this home: the copy of the service, or the program that npx keeps. */
  processes() {
    return [this.salidium, join(this.home, '.npm/_npx')].flatMap((path) =>
      processesWith(`${path}/`),
    );
  }

  ownSettingsStay(when) {
    const now = JSON.parse(readFileSync(this.claudeSettings, 'utf8'));
    must(
      now.cleanupPeriodDays === 90 &&
        JSON.stringify(now.hooks?.Stop ?? []).includes('/usr/bin/true'),
      `${when}, the person's own hook or setting is gone from ${this.claudeSettings}`,
    );
  }
}

class Session {
  constructor(person, name, id, file) {
    Object.assign(this, { person, name, file, turns: [], id, call: 0 });
    mkdirSync(dirname(file), { recursive: true });
    // An agent reads its settings when a session begins, and keeps them.
    const path = this.settings();
    this.hooks = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).hooks : {};
  }
  write(...records) {
    appendFileSync(this.file, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  }
  /** What the hooks of this agent say about the turn they belong to. */
  turnFields() {
    return { turn_id: `turn-${this.turns.length}` };
  }
  /** Runs the hooks that the settings name for this event, through a shell, as both agents do. */
  hook(event, more = {}) {
    const input = JSON.stringify({
      session_id: this.id.split(':')[1],
      transcript_path: this.file,
      cwd: this.person.project,
      hook_event_name: event,
      ...(this.turns.length > 0 ? this.turnFields() : {}),
      ...more,
    });
    for (const { command } of (this.hooks[event] ?? []).flatMap((group) => group.hooks)) {
      const { code, text } = sh('/bin/sh', ['-c', command], {
        cwd: this.person.project,
        env: this.person.env(),
        input,
      });
      must(
        code === 0 && text === '',
        `the hook of ${this.name} for ${event} ended with ${code} and said "${text.trim()}", which the agent shows to the person`,
      );
    }
  }
}

class ClaudeSession extends Session {
  constructor(person) {
    const id = '5a11d1a0-0000-4000-8000-000000000001';
    const folder = person.project.replace(/[^A-Za-z0-9]/g, '-');
    super(
      person,
      'Claude Code',
      `claude-code:${id}`,
      join(person.home, '.claude/projects', folder, `${id}.jsonl`),
    );
    this.count = 0;
  }
  settings() {
    return this.person.claudeSettings;
  }
  turnFields() {
    return { prompt_id: `prompt-${this.turns.length}` };
  }
  record(record) {
    const uuid = `5a11d1a0-0000-4000-8000-${String(++this.count).padStart(12, '1')}`;
    const parentUuid = this.parent ?? null;
    this.parent = uuid;
    this.write({
      parentUuid,
      isSidechain: false,
      userType: 'external',
      cwd: this.person.project,
      sessionId: this.id.split(':')[1],
      version: '2.1.233',
      gitBranch: 'main',
      uuid,
      timestamp: new Date().toISOString(),
      ...record,
    });
  }
  says(content, stop_reason) {
    this.record({
      type: 'assistant',
      requestId: `req_${this.count}`,
      message: {
        id: `msg_${this.count}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [content],
        stop_reason,
        usage: { input_tokens: 40, output_tokens: 21 },
      },
    });
  }
  tool(name, input, content, toolUseResult) {
    const id = `toolu_walk_${++this.call}`;
    this.lastCall = id;
    const about = { tool_name: name, tool_input: input, tool_use_id: id };
    this.says({ type: 'tool_use', id, name, input }, 'tool_use');
    this.hook('PreToolUse', about);
    this.record({
      type: 'user',
      promptId: `prompt-${this.turns.length}`,
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content, is_error: false }],
      },
      toolUseResult,
    });
    this.hook('PostToolUse', { ...about, tool_response: toolUseResult });
  }
  turn(prompt) {
    if (this.turns.length === 0) this.hook('SessionStart', { source: 'startup' });
    this.turns.push(prompt);
    this.hook('UserPromptSubmit', { prompt });
    this.record({
      type: 'user',
      promptId: `prompt-${this.turns.length}`,
      message: { role: 'user', content: prompt },
    });
    const path = join(this.person.project, `src/claude-${this.turns.length}.ts`);
    const text = `export const step = ${this.turns.length};\n`;
    writeFileSync(path, text);
    this.tool('Write', { file_path: path, content: text }, `File created: ${path}`, {
      type: 'create',
      filePath: path,
      content: text,
      structuredPatch: [],
      originalFile: null,
    });
    const passed = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
    this.tool('Bash', { command: 'pnpm vitest run', description: 'Run the tests' }, passed, {
      stdout: passed,
      stderr: '',
      interrupted: false,
      isImage: false,
    });
    const answer = `Done: ${prompt}. All 12 tests pass.`;
    this.says({ type: 'text', text: answer }, 'end_turn');
    this.hook('Stop', { last_assistant_message: answer, stop_hook_active: false });
  }
}

class CodexSession extends Session {
  constructor(person) {
    const id = '019b5a11-0000-7000-8000-000000000001';
    const start = new Date().toISOString();
    const [year, month, day] = start.slice(0, 10).split('-');
    super(
      person,
      'Codex',
      `codex:${id}`,
      join(
        person.home,
        '.codex/sessions',
        year,
        month,
        day,
        `rollout-${start.slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`,
      ),
    );
    this.push('session_meta', {
      id,
      timestamp: start,
      cwd: person.project,
      originator: 'codex_cli_rs',
      cli_version: '0.148.0',
      source: 'cli',
      model_provider: 'openai',
      git: { branch: 'main' },
    });
  }
  settings() {
    return this.person.codexHooks;
  }
  push(type, payload) {
    this.write({ timestamp: new Date().toISOString(), type, payload });
  }
  turn(prompt) {
    if (this.turns.length === 0) this.hook('SessionStart', { source: 'startup', model: 'gpt-5.6' });
    this.turns.push(prompt);
    const turn_id = `turn-${this.turns.length}`;
    this.push('event_msg', { type: 'task_started', turn_id, model_context_window: 258400 });
    this.push('turn_context', {
      turn_id,
      cwd: this.person.project,
      model: 'gpt-5.6',
      approval_policy: 'on-request',
      sandbox_policy: { type: 'workspace-write' },
    });
    this.hook('UserPromptSubmit', { prompt });
    this.push('event_msg', { type: 'user_message', message: prompt, images: [] });
    const path = join(this.person.project, `src/codex-${this.turns.length}.ts`);
    const content = `export const step = ${this.turns.length};\n`;
    writeFileSync(path, content);
    this.push('event_msg', {
      type: 'patch_apply_end',
      call_id: `call_${++this.call}`,
      turn_id,
      stdout: '',
      stderr: '',
      success: true,
      status: 'completed',
      changes: { [path]: { type: 'add', content } },
    });
    const call_id = `call_${++this.call}`;
    this.lastCall = call_id;
    const cmd = 'pnpm vitest run';
    const about = { tool_name: 'Bash', tool_use_id: call_id, tool_input: { command: cmd } };
    const passed = ' Test Files  1 passed (1)\n      Tests  8 passed (8)\n';
    this.push('response_item', {
      type: 'function_call',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd, workdir: this.person.project }),
      call_id,
    });
    this.hook('PreToolUse', about);
    this.push('response_item', {
      type: 'function_call_output',
      call_id,
      output: `Chunk ID: 1\nWall time: 0.4 seconds\nProcess exited with code 0\nOutput:\n${passed}`,
    });
    this.hook('PostToolUse', { ...about, tool_response: passed });
    const answer = `Done: ${prompt}. 8 tests pass.`;
    this.push('event_msg', { type: 'agent_message', message: answer, phase: 'final_answer' });
    this.push('event_msg', { type: 'task_complete', turn_id, last_agent_message: answer });
    this.hook('Stop', { last_assistant_message: answer });
  }
}

async function take(title, work) {
  step = title;
  say(`\n== ${title}`);
  try {
    await work();
    return true;
  } catch (error) {
    must(false, `${error instanceof Error ? error.message : error} (this walk ends here)`);
    return false;
  }
}

/** A picture of the screen with the menu bar. Only a runner's screen, and nothing depends on it. */
function picture(name) {
  if (!thrownAway) return;
  const path = join(out, `${name}.png`);
  const { code } = sh('/usr/sbin/screencapture', ['-x', path]);
  if (code !== 0 || !existsSync(path)) say('(no picture of the screen here)');
}

/*
 * One look at the menu bar or one click there, as a person who uses it with a screen reader does it.
 *
 * It runs inside osascript and gets its order as JSON, so it must not use anything of this file. A
 * click on something that opens a menu or a dialog comes back late or with an error, because the
 * program is busy with what it opened. Whether it worked is therefore seen afterwards.
 */
function inSystemEvents(argv) {
  const order = JSON.parse(argv[0]);
  const events = Application('System Events');
  const program = events.processes.whose({ unixId: order.pid })()[0];
  if (!program) throw new Error(`System Events does not see process ${order.pid}`);
  const attempt = (ask) => {
    try {
      return ask();
    } catch {
      return null;
    }
  };
  const within = (seconds, ask) => {
    for (let tries = 0; tries < seconds * 4; tries++) {
      const answer = attempt(ask);
      if (answer) return answer;
      delay(0.25);
    }
    return null;
  };
  const bars = program.menuBars().map((bar) =>
    bar.menuBarItems().map((item) => ({
      item,
      name: attempt(() => item.name()),
      kind: attempt(() => item.subrole()),
    })),
  );
  const all = bars.flat();
  const mark = all.find(({ kind }) => kind === 'AXMenuExtra') ?? bars.at(-1)?.[0];
  const elements = (parent, depth) =>
    depth === 0
      ? []
      : (attempt(() => parent.uiElements()) ?? []).flatMap((element) => [
          element,
          ...elements(element, depth - 1),
        ]);
  const dialog = () => {
    const found = (attempt(() => program.windows()) ?? []).flatMap((window) => elements(window, 6));
    const role = (element) => attempt(() => element.role());
    const buttons = found.filter((element) => role(element) === 'AXButton');
    return {
      texts: found
        .filter((element) => role(element) === 'AXStaticText')
        .map((element) => attempt(() => element.value())),
      buttons: buttons.map((button) => attempt(() => button.name())),
      press: (name) => buttons.find((button) => attempt(() => button.name()) === name)?.click(),
    };
  };

  if (order.do === 'find')
    return JSON.stringify(bars.map((bar) => bar.map(({ name, kind }) => [name, kind])));
  if (order.do === 'dialog') return JSON.stringify(dialog());
  if (order.do === 'press') {
    attempt(() => dialog().press(order.name));
    return 'null';
  }
  const window = attempt(() => program.windows()[0]);
  if (order.do === 'window') {
    if (!window) return 'null';
    ObjC.import('AppKit');
    const screen = $.NSScreen.mainScreen.frame.size;
    return JSON.stringify({
      count: attempt(() => program.windows().length),
      name: attempt(() => window.name()),
      place: attempt(() => window.position()),
      size: attempt(() => window.size()),
      screen: [screen.width, screen.height],
      isFull: attempt(() => window.attributes.byName('AXFullScreen').value()),
      // Where the red button is, from the upper left corner of the window.
      close: attempt(() => {
        const [x, y] = window.buttons.whose({ subrole: 'AXCloseButton' })[0].position();
        const [left, top] = window.position();
        return [x - left, y - top];
      }),
    });
  }
  if (order.do === 'full')
    attempt(() => {
      window.attributes.byName('AXFullScreen').value = order.on;
    });
  if (order.do === 'dark') events.appearancePreferences.darkMode = order.on;
  if (order.do === 'type') {
    program.frontmost = true;
    delay(0.3);
    events.keystroke(order.text, { using: order.using });
  }
  if (order.do === 'key') {
    program.frontmost = true;
    delay(0.3);
    events.keyCode(order.code);
  }
  if (order.do === 'page') {
    // What can be pressed in the page, as VoiceOver names it. The first one with the name is pressed,
    // or words go into the first field, with Return behind them.
    const kinds = [
      'AXButton',
      'AXLink',
      'AXDisclosureTriangle',
      'AXPopUpButton',
      'AXMenuItem',
      'AXRadioButton',
    ];
    const names = [];
    const look = (parent, depth) => {
      for (const element of attempt(() => parent.uiElements()) ?? []) {
        const role = attempt(() => element.role());
        if (kinds.includes(role)) {
          const name = [element.title, element.description, element.name]
            .map((ask) => attempt(() => ask()))
            .filter((words, at, all) => words && all.indexOf(words) === at)
            .join(' ');
          names.push(name);
          if (order.press && name.includes(order.press)) {
            attempt(() => element.actions.byName('AXPress').perform());
            return true;
          }
        } else if (role === 'AXTextField' && order.write) {
          program.frontmost = true;
          element.focused = true;
          delay(0.5);
          events.keystroke(order.write);
          delay(0.5);
          events.keyCode(36);
          return true;
        } else if (depth > 0 && look(element, depth - 1)) return true;
      }
      return false;
    };
    const pressed = look(window, 40);
    return JSON.stringify({ pressed, names });
  }
  if (['full', 'dark', 'type', 'key'].includes(order.do)) return 'null';
  if (!mark) throw new Error('System Events sees no menu bar item of this process');
  const rows = () => {
    const names = mark.item.menus[0].menuItems.name();
    return names.length > 0 ? names : null;
  };
  if (order.do === 'open') {
    if (!attempt(rows)) attempt(() => mark.item.click());
    return JSON.stringify(within(10, rows));
  }
  if (order.do === 'close') attempt(() => events.keyCode(53));
  if (order.do === 'choose') attempt(() => mark.item.menus[0].menuItems.byName(order.name).click());
  return 'null';
}

/** The menu of Salidium, or nothing where a script may not look at it. */
class Menu {
  static of() {
    if (!thrownAway && options.osascript === REAL_OSASCRIPT) {
      say('(No look at the menu here: that is for a Mac that is thrown away.)');
      return undefined;
    }
    const menu = new Menu();
    try {
      say(`The menu bar as System Events sees it: ${JSON.stringify(menu.ask({ do: 'find' }))}`);
      return menu;
    } catch (error) {
      noticed(
        `this Mac does not let a script into the menu, so no click was tried: ${error.message}`,
      );
      return undefined;
    }
  }
  constructor() {
    this.script = join(lab, 'menu.js');
    // osascript calls the function of this name.
    writeFileSync(
      this.script,
      `${inSystemEvents}\nfunction run(argv) {\n  return inSystemEvents(argv);\n}\n`,
    );
  }
  ask(order) {
    const { pid } = item(MENU);
    const args = ['-l', 'JavaScript', this.script, JSON.stringify({ ...order, pid })];
    const { code, text, stdout } = sh(options.osascript, args, { timeout: 120_000 });
    if (code !== 0) throw new Error(text.trim());
    return JSON.parse(stdout);
  }
  /** Opens the menu, reads its rows and closes it again. */
  read(name) {
    const rows = this.ask({ do: 'open' });
    if (name) picture(name);
    this.ask({ do: 'close' });
    return (rows ?? []).filter(Boolean);
  }
  /** Asks again and again. A menu that is built anew at that moment has no rows for a blink. */
  patiently(seconds, look) {
    return until(seconds, () => {
      try {
        return look();
      } catch (error) {
        this.trouble = error.message;
        return undefined;
      }
    });
  }
  /** Waits for words in the menu. The rows of a long sentence belong together. */
  async says(seconds, words, name) {
    let rows = [];
    this.trouble = '';
    const found = await this.patiently(seconds, () => {
      rows = this.read();
      return rows.join(' ').includes(words);
    });
    if (found && name) this.read(name);
    say(`The menu:\n${[...rows, this.trouble].map((row) => `  | ${row}`).join('\n')}`);
    return found === true;
  }
  choose(name) {
    say(`Click on "${name}".`);
    this.ask({ do: 'open' });
    this.ask({ do: 'choose', name });
  }
  /** Waits for a dialog, shows it and answers it with OK. */
  async dialog(seconds, name) {
    const dialog = await this.patiently(seconds, () => {
      const now = this.ask({ do: 'dialog' });
      return now.buttons.includes('OK') ? now : undefined;
    });
    if (!dialog) return undefined;
    if (name) picture(name);
    say(`A dialog:\n${dialog.texts.map((text) => `  | ${text}`).join('\n')}`);
    this.ask({ do: 'press', name: 'OK' });
    return dialog.texts.join(' ');
  }
}

/** The first start without an answer to anything: the setup, and its button for the login. */
async function firstStart(home, version) {
  const person = new Person(home);
  const pressed = (on) => person.tell('/api/setup/login', { on });
  const menuRuns = () => until(20, () => running(item(MENU).pid));
  const isSame = async (old) => (await person.answering())?.pid === old.pid;

  const isOn = await take('Setup 1 of 3: Start At Login is pressed', async () => {
    must(person.type(version).code === 0, 'the first start failed');
    const old = await until(20, () => person.answering());
    if (!old) throw new Error('Salidium does not run after the first start');
    must((await person.ask('/api/setup'))?.pending === true, 'the setup does not come up');
    must(!item(MENU).loaded && !item(DAEMON).loaded, 'a login item is there before the press');

    const since = Date.now();
    const on = await pressed(true);
    must(on.isDone && on.state === 'on', `Start At Login answers ${JSON.stringify(on)}`);
    say(`Start At Login took ${((Date.now() - since) / 1000).toFixed(1)} seconds.`);
    must(await menuRuns(), 'the icon does not come into the menu bar');
    must(await isSame(old), 'Start At Login ended the Salidium whose page is open');

    const off = await pressed(false);
    must(off.isDone && off.state === 'off', `turning it off answers ${JSON.stringify(off)}`);
    must(await until(15, () => !item(MENU).loaded), 'the icon stays after it was turned off');
    must(await isSame(old), 'turning it off ended the Salidium whose page is open');
    person.login();
    await sleep(3_000);
    must(!item(DAEMON).loaded && !item(MENU).loaded, 'a login starts it although it is off');

    must((await pressed(true)).state === 'on', 'Start At Login cannot be pressed again');
    must(await menuRuns(), 'the icon does not come back');
    must(await isSame(old), 'the second press ended the Salidium whose page is open');
  });
  if (!isOn) return;

  await take('Setup 2 of 3: through the setup in the window, with Return', async () => {
    const menu = Menu.of();
    if (!menu) return;
    must(await menu.says(15, 'Stop Salidium'), 'the menu does not see the Salidium that runs');
    menu.choose('Open Salidium');
    let offered = [];
    const offers = (name) =>
      menu.patiently(20, () => {
        offered = menu.ask({ do: 'page' }).names;
        return offered.some((one) => one.includes(name)) || undefined;
      });
    for (const [picked, name] of [
      ['Skip Setup', 'title'],
      ['System', 'look'],
      ['Connect Both', 'agents'],
      ['Start By Hand', 'background'],
      ['Forever', 'history'],
      ['Each Reply', 'explanations'],
    ]) {
      const isThere = await offers(picked);
      say(`The ${name} screen offers: ${offered.join(' | ')}`);
      await sleep(2_500);
      picture(`setup-${name}`);
      if (!isThere) throw new Error(`the setup does not come to the ${name} screen`);
      menu.ask({ do: 'key', code: 36 });
    }
    must(
      await until(20, async () => (await person.ask('/api/setup'))?.pending === false),
      'the setup is not over after its last screen',
    );
    await sleep(2_500);
    picture('setup-done');
    for (const path of [person.claudeSettings, person.codexHooks])
      must(
        existsSync(path) && readFileSync(path, 'utf8').includes('salidium'),
        `Connect Both did not write to ${path}`,
      );
    person.ownSettingsStay('After the setup');
    person.work('Add the tax to the total');
    await person.whole('After the setup');
    await person.heard('After the setup');
    await sleep(1_500);
    picture('setup-first-session');
  });

  await take('Setup 3 of 3: the next login', async () => {
    const old = await person.answering();
    person.logout();
    person.login();
    await sleep(15_000);
    const second = item(DAEMON);
    must(await isSame(old), 'a login ended the Salidium that still ran');
    must(
      !running(second.pid) && second.lastExit === '0' && second.runs === 1,
      `launchd starts a second Salidium again and again: ${JSON.stringify(second)}`,
    );

    person.logout();
    process.kill(old.pid, 'SIGTERM');
    must(
      await until(15, () => person.processes().length === 0),
      `after logging out, these still run: ${person.processes().join(' | ')}`,
    );
    for (const { code, text } of person.login())
      must(code === 0, `launchd did not take a login item: ${text.trim()}`);
    await person.up('After the login', version);
    await person.whole('After the login');
    must(
      (await person.ask('/api/setup'))?.pending === false,
      'the setup comes a second time after the login',
    );
    must(person.type(version, 'service', 'uninstall').code === 0, 'service uninstall failed');
  });
}

/** The window on this Mac: opened from the menu, used, in full screen and closed again. */
async function useTheWindow(home, version) {
  const person = new Person(home);
  await take('The window: open, use, full screen, close', async () => {
    const project = (folder) => {
      const git = (...args) => sh('/usr/bin/git', args, { cwd: folder, env: person.env() });
      const me = ['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com'];
      git('init', '-q', '-b', 'main');
      git('add', '.');
      git(...me, 'commit', '-q', '-m', 'Begin');
    };
    writeFileSync(join(person.project, 'src/total.ts'), 'export const total = 0;\n');
    writeFileSync(
      join(person.project, 'src/cart.ts'),
      "import { total } from './total';\nexport const cart = total;\n",
    );
    project(person.project);
    const other = join(home, 'till');
    mkdirSync(other);
    writeFileSync(join(other, 'open.ts'), 'export const open = true;\n');
    project(other);
    must(person.type(version, '--yes', '--no-open').code === 0, 'the first start failed');
    must(person.type(version, 'service', 'install').code === 0, 'service install failed');
    await person.up('After service install', version);
    const requests = ['Add the tax to the total', 'Round once at the end', 'Show the total twice'];
    for (const request of requests) person.work(request);
    await person.whole('Before the window opens');
    const menu = Menu.of();
    if (!menu) return;

    const window = () => menu.ask({ do: 'window' });
    const named = (words) =>
      menu.patiently(20, () => {
        const now = window();
        return now?.name?.includes(words) ? now : undefined;
      });
    const press = (words) =>
      menu.patiently(20, () => menu.ask({ do: 'page', press: words }).pressed || undefined);
    const seePage = (when) =>
      say(`${when}, the page offers: ${menu.ask({ do: 'page' }).names.join(' | ')}`);

    menu.choose('Open Salidium');
    must(await named('Salidium'), 'Open Salidium in the menu opens no window');
    await sleep(2_000);
    must(
      JSON.stringify(menu.ask({ do: 'find' })).includes('"Salidium"'),
      'the menu bar does not call the program Salidium',
    );
    seePage('After Open Salidium');
    picture('window-1-list');

    must(await press(requests[0]), 'the window does not show the session of the agent');
    must(
      await named(requests[0]),
      `the window is called ${window()?.name} and not after the session it shows`,
    );
    await sleep(1_500);
    seePage('In the session');
    picture('window-2-session');

    const before = window();
    say(`The window: ${JSON.stringify(before)}`);
    menu.ask({ do: 'full', on: true });
    const full = await menu.patiently(20, () => {
      const now = window();
      const fills = now?.size?.every((side, at) => side >= now.screen[at] - 40);
      return now?.isFull && fills ? now : undefined;
    });
    must(full, `the window does not fill the screen: ${JSON.stringify(window())}`);
    await sleep(2_000);
    picture('window-3-full-screen');
    menu.ask({ do: 'full', on: false });
    must(
      await menu.patiently(20, () => window()?.isFull === false || undefined),
      'the window does not come back from full screen',
    );
    await sleep(2_000);
    picture('window-4-back');
    const back = window();
    must(
      JSON.stringify(back) === JSON.stringify(before),
      `after full screen the window is not as it was: ${JSON.stringify(back)}`,
    );

    must(await press('shop'), 'the page of the session does not lead to the code of its project');
    await sleep(6_000);
    seePage('In the project');
    picture('window-5-project');
    menu.ask({ do: 'dark', on: true });
    await sleep(2_000);
    picture('window-6-dark');
    menu.ask({ do: 'dark', on: false });

    must(
      (await press('shop')) && (await press('Add Project')),
      'the name of the project does not lead to Add Project',
    );
    await sleep(500);
    picture('window-7-add');
    menu.ask({ do: 'page', write: other });
    must(await named('till'), 'Add Project does not open the project that was added');
    await sleep(3_000);
    picture('window-8-added');

    menu.choose('Open Salidium');
    await sleep(2_000);
    must(window()?.count === 1, `Open Salidium twice leaves ${window()?.count} windows`);
    menu.ask({ do: 'type', text: 'w', using: 'command down' });
    must(
      await menu.patiently(10, () => window() === null || undefined),
      'Cmd W does not close the window',
    );
    must(running(item(MENU).pid), 'the menu bar program ended with its window');
    menu.choose('Open Salidium');
    must(await named('Salidium'), 'the window does not open a second time');
    await person.stays(item(MENU).pid, 5);
    must(person.type(version, 'service', 'uninstall').code === 0, 'service uninstall failed');
  });
}

/** Start from the menu, once as it should be and once with a command that hangs. */
async function startFromTheMenu(person, version, menu) {
  must(await menu.says(15, 'Stop Salidium'), 'the menu does not see that Salidium runs');
  must(person.type(version, 'stop').code === 0, 'stop failed');
  must(await menu.says(15, 'Not running'), 'the menu does not see that Salidium was stopped');
  menu.choose('Start Salidium');
  await person.up('After Start Salidium in the menu', version);
  must(await menu.says(20, 'Stop Salidium'), 'the menu does not see that Salidium runs again');

  must(person.type(version, 'stop').code === 0, 'stop failed');
  const node = join(person.node, 'node');
  renameSync(node, `${node}.away`);
  writeFileSync(node, '#!/bin/sh\nexec /bin/sleep 86399\n', { mode: 0o755 });
  say('The Node of the service now hangs, whatever it is asked to do.');
  menu.choose('Start Salidium');
  must(await menu.says(15, 'Starting…'), 'the menu does not say that Salidium is starting');
  const dialog = await menu.dialog(110, 'node-1-hangs');
  must(
    dialog?.includes('Run `npx salidium start` in a terminal to see why.'),
    'a start that hangs does not end with a sentence about what to do',
  );
  must(
    (await menu.says(15, 'Run `npx salidium start` in a terminal to see why.')) &&
      !menu.read().join(' ').includes('Starting…'),
    'the menu does not say afterwards why Salidium did not start',
  );
  must(processesWith('sleep 86399').length === 0, 'the command that hangs was left running');
  rmSync(node);
  renameSync(`${node}.away`, node);
  menu.choose('Start Salidium');
  await person.up('After a second Start Salidium', version);
}

async function dayByDay(person, label, before, after) {
  let now;
  const done1 = await take(
    `${label}: 1 of 5, ${before.version} is set up and becomes a login service`,
    async () => {
      const setup = person.type(before, '--yes', '--no-open');
      must(setup.code === 0, `the first start of ${before.version} ended with ${setup.code}`);
      const install = person.type(before, 'service', 'install');
      must(install.code === 0, `service install of ${before.version} ended with ${install.code}`);
      now = await person.up('After service install', before);
      person.work('Add the tax to the total');
      await person.whole('With the login service');
      must((await until(20, () => person.waiting() === 0)) === true, 'hook records keep waiting');
      await person.heard('With the login service');
      for (const plist of person.plists()) {
        const mode = (statSync(plist).mode & 0o777).toString(8);
        must(mode === '600', `${plist} can be read by others (mode ${mode})`);
        must(
          !readFileSync(plist, 'utf8').includes(person.daemonFile()?.token ?? 'no token at all'),
          `${plist} holds the token that opens everything`,
        );
      }
      picture(`${label}-1-installed`);
    },
  );
  if (!done1) return;

  const done2 = await take(`${label}: 2 of 5, the update to ${after.version}`, async () => {
    // Release 0.9.0 does not write down which Node its service has. Not known is not gone.
    const old = person.type(after, 'service', 'status');
    must(!/\bgone\b/.test(old.text), 'the new version calls the Node of the old service gone');
    const first = person.type(after, '--yes', '--no-open');
    must(
      first.code === 0 && first.text.includes(`updating what starts at login to ${after.version}`),
      `the first call of the new version ended with ${first.code} and does not take the login service along`,
    );
    now = await person.up('After the update', after);
    await person.whole('After the update');
    const copy = join(person.salidium, 'service/current/salidium.mjs');
    must(
      processesWith(copy).some((line) => line.startsWith(`${now?.daemon} `)),
      `the service does not run its copy ${copy}`,
    );
    person.type(after, 'service', 'status');
    const doctor = person.type(after, 'doctor');
    must(
      !/needs attention|incomplete|outdated/i.test(doctor.text),
      'after an update as the documents describe it, doctor still asks for something',
    );
    person.work('Round once at the end');
    await person.whole('With the new version');
    await person.heard('With the new version');
    if (now) await person.stays(now.menu);
    person.ownSettingsStay('After the update');
    picture(`${label}-2-updated`);
  });
  if (!done2) return;

  const done3 = await take(
    `${label}: 3 of 5, Salidium is killed while the agents work`,
    async () => {
      const before9 = await person.answering();
      process.kill(before9.pid, 'SIGKILL');
      const since = Date.now();
      person.work('Fix the rounding in the export');
      const back = await until(40, async () => {
        const daemon = await person.answering();
        return daemon && daemon.pid !== before9.pid ? daemon : undefined;
      });
      must(back, 'Salidium did not come back within 40 seconds after it was killed');
      if (back) say(`Salidium was back after ${((Date.now() - since) / 1000).toFixed(1)} seconds.`);
      else person.logs();
      now = await person.up('After the crash', after);
      await person.whole('After the crash');
      await person.heard('After the crash');
      must((await until(20, () => person.waiting() === 0)) === true, 'hook records keep waiting');
      const status = person.type(after, 'status');
      must(status.code === 0, `status ends with ${status.code} after Salidium came back`);

      if (now?.menu) {
        process.kill(now.menu, 'SIGKILL');
        const menu = await until(40, () => {
          const { pid } = item(MENU);
          return pid !== now.menu && running(pid) ? pid : undefined;
        });
        must(menu, 'the menu bar program did not come back within 40 seconds after it was killed');
      }
    },
  );
  if (!done3) return;

  const done4 = await take(`${label}: 4 of 5, stop, start, and the next login`, async () => {
    const stop = person.type(after, 'stop');
    must(stop.code === 0, `stop ended with ${stop.code}`);
    await sleep(15_000);
    must(!(await person.answering()), 'Salidium started again by itself after a stop');
    must(
      running(item(MENU).pid),
      'the menu bar program ended with the stop, so nothing offers a start',
    );
    person.work('Write while Salidium is stopped');
    const start = person.type(after, 'start');
    must(start.code === 0, `start ended with ${start.code}`);
    await person.up('After stop and start', after);
    await person.whole('After stop and start');

    person.logout();
    must(
      await until(15, () => person.processes().length === 0),
      `after logging out, these still run: ${person.processes().join(' | ')}`,
    );
    person.work('Write before the login');
    for (const { code, text } of person.login())
      must(code === 0, `launchd did not take a login item back: ${text.trim()}`);
    now = await person.up('After the login', after);
    await person.whole('After the login');
  });
  if (!done4) return;

  const done5 = await take(`${label}: 5 of 5, off, on again, and out`, async () => {
    const off = person.type(after, 'service', 'disable');
    must(off.code === 0, `service disable ended with ${off.code}`);
    must(
      await until(15, () => person.processes().length === 0),
      `after service disable, these still run: ${person.processes().join(' | ')}`,
    );
    person.login();
    await sleep(3_000);
    must(!(await person.answering()), 'a login starts Salidium although always-on mode is off');
    person.logout();
    const status = person.type(after, 'service', 'status');
    must(/disabled/i.test(status.text), 'service status does not say that always-on mode is off');
    person.work('Work while it is off');
    const on = person.type(after, 'service', 'enable');
    must(on.code === 0, `service enable ended with ${on.code}`);
    await person.up('After service enable', after);
    await person.whole('After service enable');

    const gone = person.type(after, 'service', 'uninstall');
    must(gone.code === 0, `service uninstall ended with ${gone.code}`);
    must(
      await until(15, () => person.processes().length === 0),
      `after service uninstall, these still run: ${person.processes().join(' | ')}`,
    );
    const left = person.plists().filter((path) => existsSync(path));
    must(left.length === 0, `after service uninstall, login items are left: ${left.join(', ')}`);
    must(!existsSync(join(person.salidium, 'service')), 'the copied program is still there');
    must(!item(DAEMON).loaded && !item(MENU).loaded, 'launchd still knows a login item');
    must(existsSync(join(person.salidium, 'salidium.db')), 'the history is gone');
    const disabled = sh(options.launchctl, ['print-disabled', `gui/${uid}`])
      .text.split('\n')
      .filter((line) => line.includes('com.salidium'));
    if (disabled.length > 0)
      noticed(
        `launchd keeps a note about the removed items: ${disabled.map((line) => line.trim()).join(', ')}`,
      );

    // The hooks are not part of the service, so the agents still call them.
    person.work('Work after the service is gone');
    if (person.waiting() > 0)
      noticed(`${person.waiting()} hook records wait in the spool of a Salidium that does not run`);
    const plain = person.type(after, '--yes', '--no-open');
    must(plain.code === 0, `Salidium without the service ended with ${plain.code}`);
    await person.whole('Without the service');
    say(`Left in ${person.salidium}: ${readdirSync(person.salidium).sort().join(', ')}`);
  });
  if (!done5) return;

  if (options['keep-hooks']) {
    person.type(after, 'stop');
    must(
      await until(15, () => person.processes().length === 0),
      `after stop, these still run: ${person.processes().join(' | ')}`,
    );
    return;
  }
  await take(`${label}: Salidium is removed from everything`, async () => {
    const removed = person.type(after, 'uninstall', '--yes');
    must(removed.code === 0, `uninstall ended with ${removed.code}`);
    must(
      await until(15, () => person.processes().length === 0),
      `after uninstall, these still run: ${person.processes().join(' | ')}`,
    );
    for (const path of [person.claudeSettings, person.codexHooks])
      must(
        !existsSync(path) || !/salidium/i.test(readFileSync(path, 'utf8')),
        `${path} still names Salidium`,
      );
    person.ownSettingsStay('After uninstall');
    must(existsSync(join(person.salidium, 'salidium.db')), 'uninstall deleted the history');
  });
}

/** A copy of the Node that runs this, as nvm or Homebrew keeps one per version. */
function copyNode(prefix) {
  const from = dirname(dirname(realpathSync(process.execPath)));
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  cpSync(realpathSync(process.execPath), join(prefix, 'bin/node'));
  for (const name of existsSync(join(from, 'lib')) ? readdirSync(join(from, 'lib')) : [])
    if (name.startsWith('libnode')) cpSync(join(from, 'lib', name), join(prefix, 'lib', name));
  const npx = realpathSync(sh('/usr/bin/which', ['npx']).stdout.trim());
  cpSync(dirname(dirname(npx)), join(prefix, 'lib/node_modules/npm'), { recursive: true });
  symlinkSync('../lib/node_modules/npm/bin/npx-cli.js', join(prefix, 'bin/npx'));
  symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(prefix, 'bin/npm'));
}

async function nodeGoesAway(home, version) {
  const versions = join(home, '.nvm/versions/node');
  const person = new Person(home, join(versions, 'v24.0.1/bin'));
  await take('Node 1 of 2: nvm removes the Node that the service was installed with', async () => {
    copyNode(join(versions, 'v24.0.1'));
    must(person.type(version, '--yes', '--no-open').code === 0, 'the first start failed');
    must(person.type(version, 'service', 'install').code === 0, 'service install failed');
    await person.up('After service install', version);
    person.work('Work with the old Node');
    await person.whole('With the old Node');
    const menu = Menu.of();
    if (menu) await startFromTheMenu(person, version, menu);

    renameSync(join(versions, 'v24.0.1'), join(versions, 'v24.0.2'));
    person.node = join(versions, 'v24.0.2/bin');
    say('nvm removed Node 24.0.1. The terminal has 24.0.2.');
    const still = await person.answering();
    must(still, 'Salidium ended at the moment that Node was removed');
    const told = ({ text }) =>
      /service install/.test(text) && /node/i.test(text.replaceAll(person.home, ''));
    const status = person.type(version, 'status');
    must(
      told(status),
      'status does not warn, while Salidium still runs, that it cannot start again',
    );
    const sentence = /Always-on mode cannot start.*repairs it\./.exec(status.text)?.[0];
    if (menu)
      must(
        await menu.says(20, sentence, 'node-1-warned'),
        'the menu does not warn, in the words of status, that Salidium cannot start again',
      );
    const restart = person.type(version, 'restart', '--no-open');
    must(
      restart.code !== 0 && told(restart) && (await person.answering())?.pid === still?.pid,
      'a restart stopped the running Salidium, although it cannot start again',
    );
    person.logout();
    person.login();
    await sleep(12_000);
    must(
      !(await person.answering()),
      'Salidium runs although its Node is gone: this step proves nothing',
    );
    say('After the next login Salidium does not run. What a person finds:');
    for (const words of [
      ['status'],
      ['service', 'status'],
      ['doctor'],
      ['--yes', '--no-open'],
      ['start'],
    ]) {
      const answer = person.type(version, ...words);
      must(
        told(answer),
        `"salidium ${words.join(' ')}" does not say that the Node of the service is gone and that "service install" repairs it`,
      );
      must(answer.code !== 0, `"salidium ${words.join(' ')}" ends as if all were well`);
    }
    const log = join(person.salidium, 'daemon-startup.log');
    if (existsSync(log)) say(`--- ${log}\n${readFileSync(log, 'utf8').trim().slice(-600)}`);
    must(running(item(MENU).pid), 'the menu bar program does not run either');
    picture('node-1-gone');
    if (menu) {
      must(
        await menu.says(20, `Not running ${sentence}`, 'node-1-gone-menu'),
        'the menu does not say why Salidium does not run, in the words of status',
      );
      menu.choose('Start Salidium');
      must(
        (await menu.dialog(15, 'node-1-gone-dialog'))?.includes(sentence),
        'Start Salidium does not answer with the words of status',
      );
      must(
        (await menu.says(15, `Not running ${sentence}`)) &&
          !menu.read().join(' ').includes('Starting…'),
        'the menu stays at Starting although the start was refused',
      );
    }
    person.work('Work while Node is missing');
    must(
      person.type(version, 'service', 'install').code === 0,
      'service install did not repair it',
    );
    await person.up('After service install with the new Node', version);
    await person.whole('After the repair');
  });

  await take('Node 2 of 2: Homebrew replaces the Node behind a link that stays', async () => {
    const brew = join(home, 'homebrew');
    copyNode(join(brew, 'Cellar/node/24.1.0'));
    mkdirSync(join(brew, 'bin'));
    const link = (target) => {
      for (const name of ['node', 'npx', 'npm']) {
        const path = join(brew, 'bin', name);
        if (lstatSync(path, { throwIfNoEntry: false })) rmSync(path);
        symlinkSync(`../Cellar/node/${target}/bin/${name}`, path);
      }
    };
    link('24.1.0');
    person.node = join(brew, 'bin');
    must(person.type(version, 'service', 'install').code === 0, 'service install failed');
    const now = await person.up('After service install', version);
    renameSync(join(brew, 'Cellar/node/24.1.0'), join(brew, 'Cellar/node/24.2.0'));
    link('24.2.0');
    say('brew upgrade replaced Node 24.1.0 by 24.2.0.');
    if (now) process.kill(now.daemon, 'SIGKILL');
    await until(20, async () => !(await person.answering()));
    await person.up('After brew upgrade and a crash', version);
    person.work('Work with the upgraded Node');
    await person.whole('After brew upgrade');
    must(person.type(version, 'service', 'uninstall').code === 0, 'service uninstall failed');
  });
}

if (process.platform !== 'darwin') throw new Error('always-on mode is for macOS');
if (
  !thrownAway &&
  (realpathSync(options.launchctl) === REAL_LAUNCHCTL ||
    resolve(options.home) === userInfo().homedir)
)
  throw new Error(
    'refused: this walk installs and removes login items, kills Salidium and changes the settings of your agents. It runs in GitHub Actions; see .github/workflows/macos-service.yml',
  );

const walks = options.walks.split(',');
const home = realpathSync(options.home);
try {
  const before = unpack(options.from, 'before');
  const after = unpack(options.to, 'after', before.version);
  say(`From ${before.version} to ${after.version}, as ${userInfo().username} (${uid}) in ${home}`);
  say(sh('/usr/bin/sw_vers', []).text.trim());
  const domain = sh(options.launchctl, ['print', `gui/${uid}`]);
  if (domain.code !== 0)
    throw new Error(
      `nobody is logged in at the screen here, so no login item can run:\n${domain.text}`,
    );

  if (walks.includes('person')) await dayByDay(new Person(home), 'Day by day', before, after);
  if (walks.includes('name')) {
    const named = join(home, 'Jörg Müller');
    mkdirSync(named);
    await dayByDay(new Person(named), 'With a blank and an umlaut', before, after);
  }
  if (walks.includes('node')) {
    const other = join(home, 'node-user');
    mkdirSync(other);
    await nodeGoesAway(other, after);
  }
  if (walks.includes('setup')) {
    const first = join(home, 'setup-user');
    mkdirSync(first);
    await firstStart(first, after);
  }
  if (walks.includes('window')) {
    const window = join(home, 'window-user');
    mkdirSync(window);
    await useTheWindow(window, after);
  }
} finally {
  // Whatever happened: nothing that launchd would start again stays behind.
  for (const label of [MENU, DAEMON])
    if (item(label).loaded) sh(options.launchctl, ['bootout', `gui/${uid}/${label}`]);
  const lines = [
    `## Always-on mode on macOS: ${wrong.length === 0 ? 'nothing wrong' : `${wrong.length} wrong`}`,
    ...wrong.map((entry) => `- **Wrong** (${entry.step}): ${entry.sentence}`),
    ...seen.map((entry) => `- Seen (${entry.step}): ${entry.sentence}`),
  ];
  say(`\n${lines.join('\n')}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}
process.exit(wrong.length === 0 ? 0 : 1);
