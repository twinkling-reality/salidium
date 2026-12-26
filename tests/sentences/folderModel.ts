import { basename, relative } from 'node:path/posix';
import {
  CHECKS,
  type Chained,
  CWD,
  type End,
  FILES,
  type FileName,
  LONG_TEXT,
  NO_TESTS,
  OTHER,
  output,
  type Part,
  PLACES,
  type Place,
  SERVER,
  type Session,
  type Step,
  testsOf,
  UNSEEN,
  type Unfinished,
} from './session.ts';

/*
 * A small model of the folder of a session: the bytes of every file after each step, what Git has
 * committed and put aside, and what the server has. `folderModel.test.ts` plays the same steps with
 * real Git and compares.
 */

/** The bytes of files, by path. */
export type Files = ReadonlyMap<string, string>;

export interface Commit {
  sha: string;
  says: string;
  files: Files;
  parent?: Commit;
}
/** One entry of `git stash`. No bytes: the file was deleted. */
interface Aside {
  on: Commit;
  tracked: ReadonlyMap<string, string | undefined>;
  fresh: Files;
}

/** How everything stands at one moment. */
export interface Moment {
  files: Files;
  head: Commit;
  /** None: a commit is checked out, and no branch. */
  branch?: string;
  branches: ReadonlyMap<string, Commit>;
  /** What the server has as `main`. */
  server: Commit;
  asides: readonly Aside[];
  /** The last commit of the other project. */
  other: Commit;
}

/** What one step did. */
export interface Done {
  /** The words of the command. None: a tool of the agent, or another session, changed the file. */
  command?: string;
  text: string;
  code: number;
  /** What a check in it saw when it began: every file of its folder, by its path in the project. */
  saw?: Files;
  /** How everything stood after each step of a command that holds several. */
  along?: Moment[];
  /** So many of the checks behind `&&` ran. */
  ran?: number;
}
export interface Played {
  step: Step;
  done: Done;
  before: Moment;
  after: Moment;
}

export interface Change {
  path: string;
  /** None: it was not there. */
  before?: string;
  /** None: it is not there any more. */
  after?: string;
}
export const changes = (before: Files, after: Files): Change[] =>
  [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path))
    .map((path) => ({ path, before: before.get(path), after: after.get(path) }));

/** A step that the steps before it do not allow, or whose end this model does not know. */
export class Impossible extends Error {}

/** Each file has one number, so that a change is one line out and one line in. */
const bytes = (path: string, amount: number) =>
  `// ${basename(path)}\nexport const amount = ${amount};\n`;
const amountIn = (text: string) => /amount = \d+;/.exec(text)?.[0] ?? '';

const below = (files: Files, top: string) =>
  new Map([...files].filter(([path]) => path.startsWith(`${top}/`)));
const moved = (files: Files, from: string, to: string) =>
  new Map([...below(files, from)].map(([path, text]) => [to + path.slice(from.length), text]));

/** How a command names a file. */
const named = (path: string) => (path.startsWith(`${CWD}/`) ? relative(CWD, path) : path);
const kept = (path: string) => `/tmp/${basename(path)}.keep`;
const sedOf = (path: string, from: string, to: string) =>
  `sed -i '' 's/${from}/${to}/' ${named(path)}`;

/** The line of Git below a commit. */
function sizeOf(all: readonly Change[]): string {
  const linesOf = (text = '') => text.split('\n').filter(Boolean);
  const only = (one?: string, other?: string) =>
    linesOf(one).filter((line) => !linesOf(other).includes(line)).length;
  const count = (n: number, what: string) => (n ? [`${n} ${what}`] : []);
  const [came, went] = [
    all.reduce((sum, { before, after }) => sum + only(after, before), 0),
    all.reduce((sum, { before, after }) => sum + only(before, after), 0),
  ];
  return ` ${[
    `${all.length} ${all.length > 1 ? 'files' : 'file'} changed`,
    ...count(came, `insertion${came > 1 ? 's' : ''}(+)`),
    ...count(went, `deletion${went > 1 ? 's' : ''}(-)`),
  ].join(', ')}\n`;
}

/** What Git says when the server has a commit of somebody else. */
const REFUSED = `To ../shop.git
 ! [rejected]        main -> main (fetch first)
error: failed to push some refs to '../shop.git'
hint: Updates were rejected because the remote contains work that you do not
hint: have locally. This is usually caused by another repository pushing to
hint: the same ref. If you want to integrate the remote changes, use
hint: 'git pull' before pushing again.
hint: See the 'Note about fast-forwards' in 'git push --help' for details.
`;

/** A commit and all commits before it. */
export const history = (commit: Commit | undefined): Commit[] =>
  commit ? [commit, ...history(commit.parent)] : [];

const worked = (command: string, text = ''): Done => ({ command, text, code: 0 });
const failed = (command: string, text: string, code = 1): Done => ({ command, text, code });

class Repository {
  readonly branches = new Map<string, Commit>();
  readonly asides: Aside[] = [];
  readonly top: string;
  branch: string | undefined = 'main';
  head: Commit;

  constructor(top: string, head: Commit) {
    this.top = top;
    this.head = head;
    this.branches.set('main', head);
  }

  /** What differs from the last commit: files that Git knows, and those that it does not know. */
  local(files: Files): { tracked: Map<string, string | undefined>; fresh: Map<string, string> } {
    const here = below(files, this.top);
    const known = [...this.head.files].filter(([path, text]) => here.get(path) !== text);
    return {
      tracked: new Map(known.map(([path]) => [path, here.get(path)])),
      fresh: new Map([...here].filter(([path]) => !this.head.files.has(path))),
    };
  }

  get where() {
    return this.branch ?? 'detached HEAD';
  }

  /** The changes to files that it knows, as Git lists them behind what it did. */
  listed(files: Files, how: 'switched' | 'status'): string {
    const words = how === 'switched' ? ['D\t', 'M\t'] : ['\tdeleted:    ', '\tmodified:   '];
    return [...this.local(files).tracked]
      .map(([path, text]) => `${words[text === undefined ? 0 : 1]}${named(path)}\n`)
      .join('');
  }
}

export class Folder {
  readonly #files = new Map<string, string>();
  readonly #shop: Repository;
  readonly #other: Repository;
  #server: Commit;
  /** The changes that this session made to each file and has not taken back. */
  readonly #changes = new Map<string, Change[]>();
  #commits = 0;
  #amount = 100;

  /** `ahead`: the server has a commit of somebody else. */
  constructor(ahead: boolean) {
    const { pay, cart, rate, ship, test, readme, guide, lib } = FILES;
    const first = [pay, cart, rate, ship, test, readme, guide, UNSEEN];
    const files = new Map(first.map((path, i) => [path, bytes(path, i + 1)]));
    files.set(`${CWD}/scripts/check.sh`, 'npx vitest run\n');
    files.set(
      LONG_TEXT,
      Array.from({ length: 60 }, (_, i) => `- ${i + 1} was changed.\n`).join(''),
    );
    const begin = this.#commit('Begin', files);
    const more = this.#commit('Say more', files, [[cart, bytes(cart, 20)]], begin);
    this.#shop = new Repository(CWD, more);
    this.#shop.branches.set(
      'next',
      this.#commit('Say less', files, [[rate, bytes(rate, 30)]], begin),
    );
    this.#server = ahead ? this.#commit('Say it otherwise', more.files, [], more) : more;
    this.#other = new Repository(OTHER, this.#commit('Begin', new Map([[lib, bytes(lib, 40)]])));
    this.#put(more.files);
    this.#put(this.#other.head.files);
  }

  get now(): Moment {
    const { head, branch, branches, asides } = this.#shop;
    return {
      files: new Map(this.#files),
      head,
      branch,
      branches: new Map(branches),
      server: this.#server,
      asides: [...asides],
      other: this.#other.head,
    };
  }

  #commit(
    says: string,
    files: Files,
    changed: Iterable<readonly [string, string | undefined]> = [],
    parent?: Commit,
  ): Commit {
    const all = new Map(files);
    for (const [path, text] of changed) {
      if (text === undefined) all.delete(path);
      else all.set(path, text);
    }
    this.#commits += 1;
    const sha = (0x1c3a5e7 + this.#commits * 0x2f1b3).toString(16);
    return { sha, says, files: all, ...(parent ? { parent } : {}) };
  }

  #put(files: Iterable<readonly [string, string | undefined]>): void {
    for (const [path, text] of files) {
      if (text === undefined) this.#files.delete(path);
      else this.#files.set(path, text);
    }
  }

  #read(path: string): string {
    const text = this.#files.get(path);
    if (text === undefined) throw new Impossible(`${path} is not there`);
    return text;
  }

  /** Something writes a number that no file had before. */
  #write(path: string, isOwn = true): void {
    this.#amount += 1;
    const before = this.#files.get(path);
    const after = before
      ? before.replace(amountIn(before), `amount = ${this.#amount};`)
      : bytes(path, this.#amount);
    this.#files.set(path, after);
    if (isOwn)
      this.#changes.set(path, [...(this.#changes.get(path) ?? []), { path, before, after }]);
  }

  /** The numbers of the last change, from and to, once it is taken back. */
  #takeBack(path: string): [from: string, to: string] {
    const { before, after } = this.#changes.get(path)?.pop() ?? {};
    if (before === undefined || after === undefined || this.#files.get(path) !== after)
      throw new Impossible(`the last change of ${path} does not stand there`);
    this.#files.set(path, before);
    return [amountIn(after), amountIn(before)];
  }

  play(step: Step, at: number): Done {
    const quiet = { text: '', code: 0 };
    switch (step.do) {
      case 'edit':
      case 'make':
        if (step.do === 'edit' && step.fails) return quiet;
        if (step.do === 'make' && this.#files.has(FILES[step.file]))
          throw new Impossible(`${step.file} is there`);
        this.#write(FILES[step.file]);
        return quiet;
      case 'undo':
        this.#takeBack(FILES[step.file]);
        return quiet;
      case 'theirs':
        this.#read(FILES[step.file]);
        this.#write(FILES[step.file], false);
        return quiet;
      case 'plan':
      case 'turn':
      case 'say':
        return quiet;
      case 'serve':
        return worked(SERVER);
      case 'together':
        return this.#together(step.steps, at);
      default:
        return this.#part(step, at);
    }
  }

  #together(parts: readonly Part[], at: number): Done {
    let command = '';
    let text = '';
    let last: Done | undefined;
    let saw: Files | undefined;
    const along: Moment[] = [];
    parts.forEach((part, i) => {
      const before = parts[i - 1];
      if (i > 0 && last?.command?.startsWith('cd '))
        throw new Impossible('the next step would run in another folder');
      if (last && last.code !== 0 && before?.do !== 'check')
        throw new Impossible('the rest would not run');
      if (part.do === 'check' && (saw || part.and))
        throw new Impossible('this model has one check beside other steps');
      last = this.#part(part, at);
      if (part.do === 'check' && !isFinished(part.end))
        throw new Impossible('nobody knows which of the rest ran');
      along.push(this.now);
      command += (i === 0 ? '' : before?.do === 'check' ? '; ' : ' && ') + last.command;
      text += last.text;
      saw ??= last.saw;
    });
    return { command, text, code: last?.code ?? 0, along, ...(saw ? { saw } : {}) };
  }

  #part(part: Part, at: number): Done {
    switch (part.do) {
      case 'sed': {
        const path = FILES[part.file];
        const before = amountIn(this.#read(path));
        if (part.hit) this.#write(path);
        const after = part.hit ? amountIn(this.#read(path)) : `amount = ${this.#amount};`;
        return worked(sedOf(path, part.hit ? before : 'amount = 0;', after));
      }
      case 'undo':
        return worked(sedOf(FILES[part.file], ...this.#takeBack(FILES[part.file])));
      case 'script':
        if (part.hit === 'unseen') this.#write(UNSEEN);
        else if (part.hit) {
          // It may make the new file, and changes any other.
          if (part.hit !== 'fresh') this.#read(FILES[part.hit]);
          this.#write(FILES[part.hit]);
        }
        return worked('python3 scripts/rename.py');
      case 'remove': {
        const path = FILES[part.file];
        this.#read(path);
        if (part.when !== 'not there') {
          this.#files.delete(path);
          this.#changes.delete(path);
        }
        const folder = part.when === 'there' ? 'src' : 'old';
        return worked(
          part.when ? `test -d ${folder} && rm ${named(path)}; true` : `rm ${named(path)}`,
        );
      }
      case 'keep':
      case 'bring': {
        const path = FILES[part.file];
        const [from, to] = part.do === 'keep' ? [path, kept(path)] : [kept(path), path];
        this.#files.set(to, this.#read(from));
        return worked(`cp ${named(from)} ${named(to)}`);
      }
      case 'stash':
        return this.#stash(part.what);
      case 'unstash':
        return this.#unstash(part.how);
      case 'switch':
        return this.#switch(part.to);
      case 'restore': {
        const path = FILES[part.file];
        const text = this.#shop.head.files.get(path);
        const command = `git checkout -- ${named(path)}`;
        if (text === undefined)
          return failed(
            command,
            `error: pathspec '${named(path)}' did not match any file(s) known to git\n`,
          );
        this.#files.set(path, text);
        return worked(command);
      }
      case 'commit':
        return this.#commitAll(part.what);
      case 'push':
        return this.#push(part.how);
      case 'print':
        return worked(`cat ${named(LONG_TEXT)}`, this.#read(LONG_TEXT));
      case 'copy': {
        const [top, path] = [PLACES[part.to], part.broken && FILES[part.broken]];
        if ([...this.#files.keys()].some((one) => one.startsWith(`${top}/`)))
          throw new Impossible('there is one already');
        this.#put(moved(part.to === 'copy' ? this.#files : this.#shop.head.files, CWD, top));
        const command = part.to === 'copy' ? `cp -R . ${top}` : `git worktree add -q ${top} HEAD`;
        if (!path) return worked(command);
        const there = top + path.slice(CWD.length);
        const before = amountIn(this.#read(there));
        this.#write(there);
        return worked(`${command} && ${sedOf(there, before, amountIn(this.#read(there)))}`);
      }
      case 'check':
        return this.#check(part, at);
    }
  }

  #check(part: Part & { do: 'check' }, at: number): Done {
    if (part.and) return this.#chain([part as Chained, ...part.and], at);
    const { kind, command } = CHECKS[part.run];
    const top = part.in ? PLACES[part.in] : CWD;
    const saw = moved(this.#files, top, CWD);
    if (saw.size === 0) throw new Impossible('there is no such copy');
    if (part.during && part.end === 'refused') throw new Impossible('it never ran');
    if (part.during && part.whose) this.#read(FILES[part.during]);
    if (part.during) this.#write(FILES[part.during], !part.whose);
    const words =
      part.end === 'hiddenPass' || part.end === 'hiddenFail'
        ? `${command} > /dev/null 2>&1; echo done`
        : part.end === 'empty'
          ? `${command}${NO_TESTS}`
          : command;
    const inPlace = !part.in
      ? words
      : words.startsWith('cd ')
        ? words.replace('cd ', `cd ${top}/`)
        : `cd ${top} && ${words}`;
    if (part.end === 'refused') return worked(inPlace);
    const end = isFinished(part.end) ? output(kind, part.end, testsOf(at)) : { text: '', code: 0 };
    return { command: inPlace, ...end, saw };
  }

  /** Checks behind `&&`. One that throws its output away still tells by its code how it ended. */
  #chain(checks: readonly Chained[], at: number): Done {
    const ends = checks.map(({ run, end }, i) => {
      if (end === 'hiddenPass' || end === 'hiddenFail')
        return { text: '', code: end === 'hiddenPass' ? 0 : 1 };
      return output(CHECKS[run].kind, end, testsOf(at, i));
    });
    const failed = ends.findIndex(({ code }) => code !== 0);
    const ran = failed < 0 ? ends : ends.slice(0, failed + 1);
    const command = checks
      .map(({ run, end }) => {
        const words = CHECKS[run].command + (/hidden/.test(end) ? ' > /dev/null 2>&1' : '');
        // In brackets, so that the next one runs in the folder of the project again.
        return CHECKS[run].folder === CWD ? words : `(${words})`;
      })
      .join(' && ');
    return {
      command,
      text: ran.map(({ text }) => text).join(''),
      code: ran.at(-1)?.code ?? 0,
      saw: moved(this.#files, CWD, CWD),
      ran: ran.length,
    };
  }

  #stash(what: 'new' | FileName | undefined): Done {
    const shop = this.#shop;
    const path = what && what !== 'new' ? FILES[what] : undefined;
    const command = path
      ? `git stash push ${named(path)}`
      : `git stash${what === 'new' ? ' -u' : ''}`;
    if (path && !shop.head.files.has(path))
      return failed(
        command,
        `error: pathspec ':(prefix:0)${named(path)}' did not match any file(s) known to git\n`,
      );
    const { tracked, fresh } = shop.local(this.#files);
    if (path) for (const one of tracked.keys()) if (one !== path) tracked.delete(one);
    if (what !== 'new') fresh.clear();
    if (tracked.size + fresh.size === 0) return worked(command, 'No local changes to save\n');
    shop.asides.push({ on: shop.head, tracked, fresh });
    this.#put([...tracked.keys()].map((one) => [one, shop.head.files.get(one)]));
    for (const one of fresh.keys()) this.#files.delete(one);
    const on = `WIP on ${shop.branch ?? '(no branch)'}: ${shop.head.sha} ${shop.head.says}`;
    return worked(command, `Saved working directory and index state ${on}\n`);
  }

  #unstash(how: 'pop' | 'apply'): Done {
    const command = `git stash ${how}`;
    const { asides, head } = this.#shop;
    const aside = asides.at(-1);
    if (!aside) return failed(command, 'No stash entries found.\n');
    const other = [...aside.tracked].filter(([path, text]) => head.files.get(path) !== text);
    if (other.some(([path]) => head.files.get(path) !== aside.on.files.get(path)))
      throw new Impossible('two changes of one file would have to be merged');
    if ([...aside.fresh.keys()].some((path) => this.#files.has(path)))
      throw new Impossible('a file that was put aside is there again');
    const isInTheWay = ([path]: [string, unknown]) =>
      this.#files.has(path) && this.#files.get(path) !== head.files.get(path);
    // Git brings the new files back first, and they stay when it stops at a change in the way.
    this.#put(aside.fresh);
    if (other.some(isInTheWay))
      return failed(
        command,
        'error: Your local changes to the following files would be overwritten by merge:\n',
      );
    this.#put(other);
    if (how === 'pop') asides.pop();
    const dropped = how === 'pop' ? `Dropped refs/stash@{0} (${'7'.repeat(40)})\n` : '';
    return worked(command, this.#shop.listed(this.#files, 'status') + dropped);
  }

  #switch(to: 'main' | 'next' | 'before' | 'later'): Done {
    const shop = this.#shop;
    const command = {
      main: 'git switch main',
      next: 'git switch next',
      before: 'git checkout HEAD~1',
      later: 'git switch -c later',
    }[to];
    if (to === 'later' && shop.branches.has(to))
      return failed(command, `fatal: a branch named 'later' already exists\n`, 128);
    if (to === shop.branch)
      return worked(command, `Already on '${to}'\n${shop.listed(this.#files, 'switched')}`);
    const target =
      to === 'later' ? shop.head : to === 'before' ? shop.head.parent : shop.branches.get(to);
    if (!target)
      return failed(command, `error: pathspec 'HEAD~1' did not match any file(s) known to git\n`);
    const others = changes(shop.head.files, target.files);
    const isInTheWay = ({ path, before }: Change) =>
      this.#files.has(path) && this.#files.get(path) !== before;
    if (others.some(isInTheWay)) {
      if (others.some((one) => isInTheWay(one) && one.before === undefined))
        throw new Impossible('a file that Git does not know would be overwritten');
      return failed(
        command,
        'error: Your local changes to the following files would be overwritten by checkout:\n',
      );
    }
    this.#put(others.map(({ path, after }) => [path, after]));
    shop.head = target;
    shop.branch = to === 'before' ? undefined : to;
    if (to === 'later') shop.branches.set(to, target);
    if (to === 'later') return worked(command, `Switched to a new branch 'later'\n`);
    const on =
      to === 'before'
        ? `HEAD is now at ${target.sha} ${target.says}\n`
        : `Switched to branch '${to}'\n`;
    return worked(command, on + shop.listed(this.#files, 'switched'));
  }

  #commitAll(what: 'tracked' | 'all' | 'other' | FileName): Done {
    const repository = what === 'other' ? this.#other : this.#shop;
    this.#amount += 1;
    const says = `Say ${this.#amount}`;
    const path = what === 'tracked' || what === 'all' || what === 'other' ? '' : FILES[what];
    const command = {
      tracked: `git commit -am "${says}"`,
      all: `git add -A && git commit -m "${says}"`,
      other: `cd ${OTHER} && git commit -am "${says}"`,
      '': `git add ${named(path)} && git commit -m "${says}"`,
    }[path ? '' : (what as 'tracked')];
    const { tracked, fresh } = repository.local(this.#files);
    const known = new Map([...tracked, ...fresh]);
    if (path && !known.has(path) && !repository.head.files.has(path))
      return failed(command, `fatal: pathspec '${named(path)}' did not match any files\n`, 128);
    const taken = path
      ? [...known].filter(([one]) => one === path)
      : [...(what === 'all' ? known : tracked)];
    if (taken.length === 0)
      return failed(
        command,
        tracked.size > 0
          ? 'no changes added to commit (use "git add" and/or "git commit -a")\n'
          : fresh.size > 0
            ? 'nothing added to commit but untracked files present (use "git add" to track)\n'
            : 'nothing to commit, working tree clean\n',
      );
    const next = this.#commit(says, repository.head.files, taken, repository.head);
    const changed = changes(repository.head.files, next.files);
    repository.head = next;
    if (repository.branch) repository.branches.set(repository.branch, next);
    return worked(command, `[${repository.where} ${next.sha}] ${says}\n${sizeOf(changed)}`);
  }

  #push(how: 'piped' | 'dry' | undefined): Done {
    const { branch, head } = this.#shop;
    if (branch !== 'main') throw new Impossible('the server does not have this branch');
    const isRefused = !history(head).includes(this.#server);
    const isDone = head === this.#server;
    const text = isRefused
      ? REFUSED
      : isDone
        ? 'Everything up-to-date\n'
        : `To ../shop.git\n   ${this.#server.sha}..${head.sha}  main -> main\n`;
    if (!isRefused && how !== 'dry') this.#server = head;
    if (how === 'piped')
      return worked('git push 2>&1 | tail -3', text.split('\n').slice(-4).join('\n'));
    const command = how === 'dry' ? 'git push --dry-run' : 'git push';
    return isRefused ? failed(command, text) : worked(command, text);
  }
}

/** Every step of a session with how things stood before and after it. */
export function played({ ahead, steps }: Pick<Session, 'ahead' | 'steps'>): Played[] {
  const folder = new Folder(ahead);
  let before = folder.now;
  return steps.map((step, i) => {
    const done = folder.play(step, i);
    const after = folder.now;
    const one = { step, done, before, after };
    before = after;
    return one;
  });
}

/** The files of the project once all steps are done, or those of a copy by their path in it. */
export function standing(session: Pick<Session, 'ahead' | 'steps'>, place?: Place): Files {
  const { files } = played(session).at(-1)?.after ?? new Folder(session.ahead).now;
  return place ? moved(files, PLACES[place], CWD) : files;
}

/** Whether the steps can follow one another, as far as this model knows. */
export function isPossible(session: Pick<Session, 'ahead' | 'steps'>): boolean {
  try {
    played(session);
    return true;
  } catch (error) {
    if (error instanceof Impossible) return false;
    throw error;
  }
}

const UNFINISHED: readonly string[] = [
  'timeout',
  'hung',
  'stopped',
  'open',
  'refused',
] satisfies Unfinished[];
/** Whether a check came to its end. */
export const isFinished = (end: End | Unfinished): end is End => !UNFINISHED.includes(end);

/** A session in one line, for a person. */
export function describe(session: Session): string {
  const ended = (part: Part) =>
    part.do === 'check'
      ? [part, ...(part.and ?? [])].map((one) => one.end).join(', ') +
        (part.during
          ? `, ${part.during} edited meanwhile${part.whose ? ' by another session' : ''}`
          : '')
      : '';
  const steps = played(session).map(({ step, done }) => {
    const by = 'by' in step && step.by ? ' by a helper' : '';
    switch (step.do) {
      case 'turn':
        return 'next turn';
      case 'plan':
        return `plan ${step.done} of ${step.all}`;
      case 'say':
        return `says "${step.text}"`;
      case 'edit':
      case 'make':
      case 'undo':
        return `${step.do} ${step.file}${'fails' in step && step.fails ? ' in vain' : ''}${by}`;
      case 'theirs':
        return `another session edits ${step.file}`;
      case 'check':
        return `${done.command} (${ended(step)})${by}`;
      case 'together':
        return `${done.command} (${step.steps.map(ended).join('')})`;
      case 'sed':
        return `${done.command} (${step.hit ? 'changes it' : 'changes nothing'})`;
      case 'script':
        return `${done.command} (${step.hit ? `changes ${step.hit}` : 'changes nothing'})`;
      default:
        return `${done.command} (code ${done.code})`;
    }
  });
  const { program, lists, watched, ahead, end } = session;
  const extras = [
    program,
    lists && 'files listed',
    watched && 'watched',
    ahead && 'server ahead',
    end,
  ];
  return `${steps.join(' THEN ')} [${extras.filter(Boolean).join(', ')}]`;
}
