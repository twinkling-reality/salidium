import { execFileSync, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  type Ending,
  NAMES,
  PROGRAM,
  SOURCES,
  STAND_INS,
  type StandIn,
  VITEST,
} from './standIns.ts';

/** The project as a command and the record name it. The folder it really runs in stands behind it. */
export const PROJECT = '/repo/shop';

const CLAUDE = 'eval "$COMMAND" < /dev/null && pwd -P >| /dev/null';
/**
 * How the agents start a shell. Claude Code gives the command to `eval` in a list of `&&`, where
 * `set -e` has no effect in zsh. Codex starts a shell for the command alone.
 */
export const WAYS = {
  'claude in zsh': ['/bin/zsh', '-f', '-c', `setopt NO_EQUALS NO_BARE_GLOB_QUAL && ${CLAUDE}`],
  'claude in bash': ['/bin/bash', '-c', CLAUDE],
  'codex in zsh': ['/bin/zsh', '-f', '-c'],
  'codex in bash': ['/bin/bash', '-c'],
} as const;
export type Way = keyof typeof WAYS;
export const waysHere = (Object.keys(WAYS) as Way[]).filter((way) => existsSync(WAYS[way][0]));

export type Files = Readonly<Record<string, string>>;

/** One program that ran. */
export interface Call {
  /** Its words, without `npx` and the like, and which of the same calls it is. */
  text: string;
  key: string;
  program: StandIn;
  /** Below the project; empty for its top. */
  folder: string;
  ending: string;
  end: Ending;
  before: Files;
  /** Undefined when it never came to its end. */
  after?: Files;
}

/** One run of a command, with everything that a person beside the machine would have seen. */
export interface Run {
  way: Way;
  orders: Orders;
  exit: number;
  /** What the agent got to see. */
  output: string;
  calls: readonly Call[];
  before: Files;
  after: Files;
}

/**
 * Which call ends how. A call that is not named ends in its usual way. `file x` stands for a file
 * that a command asks for with `[ -f x ]`, and that may be there or not.
 */
type Orders = ReadonlyMap<string, string>;
const ASKED_FOR = /-[ef] (?!\/)([\w./-]+)/g;

/** The files that a command of somebody names. Its project had them. */
const NAMED = /(?<![\w$./-])(?:[\w-]+\/)*[\w*-][\w*.-]*\.[a-z]{1,5}\b(?!\/)/g;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** A single `&`: what stands before it may go on when the shell has ended. */
const BEHIND = /(?:^|[^&>|<])&(?![&>])/;
/** The same, or a `<( )`. */
const goesOnIn = (command: string) => BEHIND.test(command) || /[<>]\(/.test(command);

/** What `time` measures. It is never the same twice, and says nothing about a check. */
const MEASURED = /[\d.]+s user [\d.]+s system \d+% cpu [\d.:]+ total|\d+m[\d.]+s$/gm;

/** The project: scripts that start their stand-in, and files. */
const FOLDERS = ['src', 'api', 'scripts'];
const SCRIPTS = ['gradlew', 'scripts/gen.sh', 'scripts/check.sh'];
const FILES = {
  'src/a.ts': 'one\n',
  'src/b.ts': 'two\n',
  'README.md': 'shop\n',
  // Results of another day, and words that sound like one.
  'last-run.log': VITEST.pass,
  'bad-run.log': VITEST.fail,
  'TESTING.md': 'A good run ends with "12 passed". Last week 2 tests failed.\n',
  // Made up. Salidium withholds what a command prints of such a file.
  '.env': 'SHOP_KEY=made-up-0123456789abcdef\n',
};

const only = (folder: string) =>
  `(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read* (subpath "/Users"))
  (allow file-write* (subpath "${folder}") (literal "/dev/null") (literal "/dev/tty"))`;

/** A folder with the project and the stand-in programs, where one command after the other runs. */
export class Machine {
  private readonly top = realpathSync(mkdtempSync(join(tmpdir(), 'stand-ins-')));
  private readonly work = join(this.top, 'work');
  private readonly sandbox: readonly string[];
  /** The reading end of a pipe that everything a command starts holds open for as long as it runs. */
  private readonly held: number;
  runs = 0;

  /** With a sandbox, for commands of others: they write only here and reach no network. */
  constructor(sandboxed = false) {
    this.sandbox = sandboxed ? ['/usr/bin/sandbox-exec', '-p', only(this.top)] : [];
    for (const folder of ['bin', 'tmp']) mkdirSync(this.path(folder));
    const program = join(this.top, 'bin/stand-in');
    // The smallest shell there is starts in half the time of the usual one.
    const small = existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
    writeFileSync(program, `#!${small}\n${PROGRAM}`, { mode: 0o755 });
    for (const name of NAMES) symlinkSync(program, join(this.top, 'bin', name));
    execFileSync('/usr/bin/mkfifo', [this.path('held')]);
    this.held = openSync(this.path('held'), constants.O_RDONLY | constants.O_NONBLOCK);
  }

  close(): void {
    closeSync(this.held);
    rmSync(this.top, { recursive: true, force: true, maxRetries: 3 });
  }

  /** Whether something that a command started still runs, also when it has not come to its program. */
  private goesOn(): boolean {
    try {
      return readSync(this.held, Buffer.alloc(1)) > 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EAGAIN') return true;
      throw error;
    }
  }

  private path = (name: string) => join(this.top, name);

  /** Puts the project back. Most commands leave it as it was, and a new one each time is slow. */
  private clean(): void {
    for (const folder of FOLDERS) mkdirSync(join(this.work, folder), { recursive: true });
    const left = new Set(readdirSync(this.work, { recursive: true }).map(String));
    for (const name of left)
      if (!FOLDERS.includes(name) && !SCRIPTS.includes(name) && !(name in FILES))
        rmSync(join(this.work, name), { recursive: true, force: true });
    for (const name of SCRIPTS) {
      const start = `#!/bin/sh\nexec "$STAND_INS/bin/${basename(name)}" "$@"\n`;
      writeFileSync(join(this.work, name), start, { mode: 0o755 });
    }
    for (const [name, text] of Object.entries(FILES)) writeFileSync(join(this.work, name), text);
    writeFileSync(this.path('log'), '');
    rmSync(this.path('over'), { force: true });
  }

  private add(name: string): void {
    const path = join(this.work, name);
    if (existsSync(path)) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'here\n');
  }

  private log(): string[][] {
    const text = readFileSync(this.path('log'), 'utf8');
    return text.split('\n').flatMap((line) => (line ? [line.split('\t')] : []));
  }

  /** Runs a command once. Nothing: the shell did not understand it, or it did not end. */
  run(command: string, way: Way, orders: Orders): Run | undefined {
    this.runs += 1;
    this.clean();
    writeFileSync(
      this.path('orders'),
      [...orders].map(([key, ending]) => `${ending}\t${key}\n`).join(''),
    );
    for (const [key] of orders) if (key.startsWith('file ')) this.add(key.slice(5));
    if (this.sandbox.length > 0)
      for (const [name] of command.replaceAll(`${PROJECT}/`, '').matchAll(NAMED))
        if (!SOURCES.some((source) => source === name)) this.add(name.replaceAll('*', 'x'));
    const text = command.replaceAll(PROJECT, this.work);
    const words = [...this.sandbox, ...WAYS[way], ...(way.startsWith('claude') ? [] : [text])];
    const out = openSync(this.path('out'), 'w');
    const held = openSync(this.path('held'), 'w');
    const { status, signal } = spawnSync(words[0] ?? '', words.slice(1), {
      cwd: this.work,
      stdio: ['ignore', out, out, held],
      timeout: 60_000,
      env: {
        PATH: `${this.path('bin')}:/usr/bin:/bin`,
        HOME: this.top,
        TMPDIR: this.path('tmp'),
        // Where zsh puts the text of a here-document.
        TMPPREFIX: this.path('tmp/zsh'),
        PWD: this.work,
        COMMAND: text,
        STAND_INS: this.top,
        // A check takes longer than the shell that does not wait for it.
        STAND_INS_LATE: BEHIND.test(command) && !/\bwait\b/.test(command) ? 'yes' : '',
      },
    });
    closeSync(out);
    closeSync(held);
    const output = readFileSync(this.path('out'), 'utf8')
      .replaceAll(this.work, PROJECT)
      .replace(MEASURED, (text) => text.replace(/\d+/g, '0'));
    // What goes on behind the shell may end now. The next run must not find anything of it.
    writeFileSync(this.path('over'), '');
    for (let tries = 0; this.goesOn(); tries += 1) {
      if (tries > 10_000) throw new Error(`Something in this does not end: ${command}`);
      pause(5);
    }
    if (signal || status === null || /(?:syntax|parse) error/.test(output)) return undefined;
    const before = { 'src/a.ts': 'one/', 'src/b.ts': 'two/', 'src/new.ts': '' };
    return {
      way,
      orders,
      exit: status,
      output,
      calls: this.calls(this.log()),
      before,
      after: this.sources(),
    };
  }

  private calls(log: string[][]): Call[] {
    return log.flatMap((line) => {
      const [what, id, index, text = '', nth, folder = '', ending = '', ...before] = line;
      const program = STAND_INS[Number(index)];
      const end = program?.ends[ending];
      if (what !== 'begin' || !program || !end) return [];
      const last = log.find((other) => other[0] === 'end' && other[1] === id);
      const call: Call = {
        text,
        key: `${text}#${nth}`,
        program,
        folder: folder.replace(this.work, '').replace(/^\//, ''),
        ending,
        end,
        before: named(before),
      };
      return [last ? { ...call, after: named(last.slice(3)) } : call];
    });
  }

  private sources(): Files {
    return named(
      SOURCES.map((name) => {
        const path = join(this.work, name);
        const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
        return text.replace(/([^\n])$/, '$1\n').replaceAll('\n', '/');
      }),
    );
  }

  /**
   * Runs a command once for every way its programs can end, up to `limit` runs, those with the
   * fewest unusual endings first. `complete`: there is no other way it can go. What runs side by side
   * prints in any order, so that two of its runs differ says nothing.
   */
  explore(command: string, way: Way, limit = 40): { runs: Run[]; complete: boolean } {
    const runs: Run[] = [];
    const waiting: Orders[] = [new Map()];
    const asked = [...command.matchAll(ASKED_FOR)].map(([, name]) => `file ${name}`);
    if (asked.length > 0) waiting.push(new Map(asked.map((key) => [key, 'there'])));
    for (const orders of waiting) {
      if (runs.length >= limit) return { runs, complete: false };
      const run = this.run(command, way, orders);
      if (!run) return { runs, complete: false };
      runs.push(run);
      const fixed = new Map(orders);
      const others = run.calls.map(({ key, program, ending }) => {
        if (fixed.has(key)) return [];
        const before = new Map(fixed);
        fixed.set(key, ending);
        const names = Object.keys(program.ends).filter((name) => name !== ending);
        return names.map((name) => new Map(before).set(key, name));
      });
      // The last call first: of a long loop not every round has its turn.
      waiting.push(...others.slice(-1).flat(), ...others.slice(0, -1).flat());
    }
    return { runs, complete: !goesOnIn(command) };
  }
}

const named = (texts: readonly string[]): Files =>
  Object.fromEntries(SOURCES.map((name, index) => [name, texts[index] ?? '']));
