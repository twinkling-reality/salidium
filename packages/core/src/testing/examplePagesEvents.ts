import type {
  CanonicalEvent,
  FileChange,
  Hunk,
  StoredEvent,
  ToolFailureCause,
  ToolInput,
  ToolResult,
  WayEntry,
  WayStep,
  Words,
} from '@salidium/protocol';
import type { Around } from '../facts/pageOf.ts';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import { type ExampleName, type ExamplePage, examplePages, at as timeOf } from './examplePages.ts';
import { stateOf, toldOf } from './examplePagesBuilder.ts';

// The example sessions as short lists of events, and what only the daemon knows about them. What a
// page quotes, as a command and what it printed, is taken from it, so that it stands in one place.
// Everything that the page says about these words comes out of the events, and a test compares it.

type WithoutEnvelope<E> = E extends CanonicalEvent
  ? Omit<E, 'id' | 'sessionId' | 'ts' | 'tsSource' | 'source' | 'turnId'>
  : never;
type Happened = WithoutEnvelope<CanonicalEvent> &
  Partial<Pick<CanonicalEvent, 'agentId' | 'source'>>;
/** The lines of a change, or their numbers alone. */
type Lines = Hunk[] | [added: number, removed: number];
type Changed = [path: string, lines?: Lines | undefined, more?: Partial<FileChange>];
type CommandResult = Extract<ToolResult, { kind: 'command' }>;

/** How a command ended, when it did not simply end. */
interface Outcome extends Partial<Omit<CommandResult, 'exit' | 'changed'>> {
  /** `null`: the record does not say. */
  code?: number | null;
  /** What it printed, when the page does not show all of it. */
  out?: string;
  changed?: Changed[];
  /** Nothing else in the project changed with it. */
  complete?: true;
  /** The name of this entry, when another record of the same end follows. */
  entry?: string;
}

/** The mark that a recorder leaves where it cut a text. */
const mark = (n: number) => `\n… [${n} chars omitted by Salidium] …\n`;
const recorded = ({ text, gap, left }: Words) =>
  gap
    ? text.slice(0, gap.at) + mark(gap.n) + text.slice(gap.at)
    : // What an earlier request does not show is one long word here.
      text + (left ? ` ${'x'.repeat(left - 1)}` : '');
const isCounted = (lines: Lines): lines is [number, number] => typeof lines[0] === 'number';
const isBelow = (entry: WayEntry): WayEntry[] =>
  entry.is === 'helper' ? [entry, ...entry.steps] : [entry];

/** Writes down what happens in one session, as the recorders do. */
class Tape {
  readonly events: StoredEvent[] = [];
  readonly #page: ExamplePage['page'];
  readonly #entries: WayEntry[];
  readonly #turns: ExamplePage['page']['turns'];
  readonly #files: ExamplePage['page']['files']['list'];
  #turn = 0;

  constructor({ page, ways, more }: ExamplePage) {
    this.#page = page;
    this.#entries = ways.flatMap(({ entries }) => entries.flatMap(isBelow));
    this.#turns = [...(more?.turns ?? []), ...page.turns];
    this.#files = [...page.files.list, ...(more?.files ?? [])];
    const { cwd, model, app: entrypoint, branch: gitBranch, from = '' } = page;
    this.#put('start', from, { kind: 'session.started', cwd, model, entrypoint, gitBranch });
  }

  #put(id: string, ts: string, happened: Happened): this {
    this.events.push({
      id,
      sessionId: this.#page.id,
      ts,
      tsSource: 'provider',
      source: { provider: this.#page.program, channel: 'transcript' },
      ...(this.#turn ? { turnId: `turn-${this.#turn}` } : {}),
      ...happened,
      seq: this.events.length,
    } as StoredEvent);
    return this;
  }
  notes(id: string, at: string, happened: Happened): this {
    return this.#put(id, timeOf(at), happened);
  }

  #here(): ExamplePage['page']['turns'][number] {
    const turn = this.#turns.find(({ n }) => n === this.#turn);
    if (!turn) throw new Error(`no request ${this.#turn}`);
    return turn;
  }
  #entry(id: string): WayEntry {
    const entry = this.#entries.find((one) => one.id === id);
    if (!entry) throw new Error(`no step ${id}`);
    return entry;
  }
  #step(id: string): WayStep {
    const entry = this.#entry(id);
    if (entry.is !== 'step') throw new Error(`${id} is no step`);
    return entry;
  }
  /** The words of the page that belong to a moment. */
  #words(list: ReadonlyArray<(Words & { at?: string }) | undefined>, at: string): string {
    const words = list.find((one) => one?.at === timeOf(at));
    if (!words) throw new Error(`nothing was said at ${at}`);
    return recorded(words);
  }

  asks(at: string): this {
    this.#turn += 1;
    const prompt = recorded(this.#here().asked ?? { text: '' });
    return this.notes(`turn-${this.#turn}:start`, at, { kind: 'turn.started', prompt });
  }
  /** What comes now belongs to a request that is not recorded. */
  isAsked(): this {
    this.#turn += 1;
    return this;
  }
  adds(at: string): this {
    const prompt = this.#words(this.#here().added, at);
    return this.notes(`turn-${this.#turn}:added`, at, { kind: 'turn.started', prompt });
  }
  says(id: string, at: string): this {
    const entry = this.#entry(id);
    return this.notes(id, at, {
      kind: 'agent.message',
      text: entry.is === 'said' ? recorded(entry) : '',
    });
  }
  /** An end of the request with its account. A request can have more than one. */
  answers(at: string): this {
    const { answer, later } = this.#here();
    const lastMessage = this.#words([answer, ...later], at);
    const id = `turn-${this.#turn}:end${answer?.at === timeOf(at) ? '' : ':later'}`;
    return this.notes(id, at, { kind: 'turn.ended', outcome: 'completed', lastMessage });
  }
  ends(at: string, outcome: 'interrupted' | 'failed'): this {
    const error = this.#here().end?.error;
    return this.notes(`turn-${this.#turn}:end`, at, { kind: 'turn.ended', outcome, error });
  }
  asksFor(id: string, at: string, questions: string[]): this {
    return this.#calls(id, at, { kind: 'question', questions });
  }

  #tool = ({ kind }: ToolInput | ToolResult) =>
    kind === 'command' ? 'Bash' : kind === 'question' ? 'AskUserQuestion' : 'Edit';
  /** The subagent whose step this is. */
  #by = (id: string) =>
    this.#entries.find((one) => one.is === 'helper' && one.steps.some((step) => step.id === id))
      ?.id;
  /** As a hook tells it when a call begins. OpenCode has none. */
  #calls(id: string, at: string, input: ToolInput): this {
    const { program: provider } = this.#page;
    const channel = provider === 'opencode' ? 'transcript' : 'hook';
    return this.notes(`${id}:call`, at, {
      kind: 'tool.called',
      source: { provider, channel },
      callId: id,
      toolName: this.#tool(input),
      title: this.#step(id).title ?? this.#step(id).name ?? '',
      input,
      agentId: this.#by(id),
    });
  }
  #returns(id: string, at: string, result: ToolResult, isError = false, entry = 'result'): this {
    return this.notes(`${id}:${entry}`, at, {
      kind: 'tool.completed',
      callId: id,
      toolName: this.#tool(result),
      result,
      isError,
      agentId: this.#by(id),
    });
  }
  #input(id: string, kind: 'fileEdit' | 'fileRead' = 'fileEdit'): ToolInput {
    const { command, path = '', title } = this.#step(id);
    return command === undefined
      ? { kind, path: this.#path(path) }
      : { kind: 'command', command, description: title };
  }
  #path = (path: string) => (path.startsWith('/') ? path : `${this.#page.cwd}/${path}`);
  /** A change as the page shows the file, unless something else is said here. */
  #change([path, lines, more]: Changed): FileChange {
    const file = this.#files.find((one) => one.path === path);
    const given = lines ?? file?.hunks ?? [file?.added ?? 0, file?.removed ?? 0];
    const hunks = isCounted(given) ? undefined : given;
    const count = (sign: string) =>
      hunks?.flatMap((hunk) => hunk.lines).filter((line) => line[0] === sign).length ?? 0;
    const [linesAdded, linesRemoved] = isCounted(given) ? given : [count('+'), count('-')];
    return {
      path: this.#path(path),
      change: file?.from ? 'move' : file?.made ? 'add' : 'update',
      ...(file?.from ? { movedFrom: this.#path(file.from) } : {}),
      linesAdded,
      linesRemoved,
      ...(file?.least ? { [linesAdded ? 'linesRemovedUnknown' : 'linesUnknown']: true } : {}),
      applied: true,
      ...(hunks ? { hunks } : {}),
      ...more,
    };
  }

  /** A step that has begun and no end. */
  begins(id: string, at: string): this {
    return this.#calls(id, at, this.#input(id));
  }
  /** A step that was refused, that did not fit, or that failed itself. */
  fails(id: string, at: string, cause: ToolFailureCause): this {
    const input = this.#input(id);
    return this.#calls(id, at, input).notes(`${id}:result`, at, {
      kind: 'tool.failed',
      callId: id,
      toolName: this.#tool(input),
      errorExcerpt: this.#step(id).printed?.text ?? '',
      cause,
    });
  }
  reads(id: string, at: string): this {
    const path = this.#path(this.#step(id).path ?? '');
    return this.#calls(id, at, { kind: 'fileRead', path }).#returns(id, at, {
      kind: 'fileRead',
      path,
    });
  }
  edits(id: string, at: string, lines?: Lines, more?: Partial<FileChange>): this {
    const change = this.#change([this.#step(id).path ?? '', lines, more]);
    return this.#calls(id, at, this.#input(id)).#returns(id, at, {
      kind: 'fileChanges',
      changes: [change],
    });
  }
  runs(id: string, at: string, outcome?: Outcome): this {
    return this.#calls(id, at, this.#input(id)).returns(id, at, outcome);
  }
  /** The end of a command that began before. */
  returns(id: string, at: string, outcome: Outcome = {}): this {
    const { exit, printed } = this.#step(id);
    const { code = exit ?? 0, changed, complete, entry, out, ...rest } = outcome;
    const text = out ?? (printed?.withheld ? SUPPRESSED : (printed?.text ?? ''));
    const { gap } = printed ?? {};
    const result: CommandResult = {
      kind: 'command',
      exit: code === null ? { observation: 'unknown' } : { code, observation: 'explicit' },
      outputExcerpt: gap ? text.slice(0, gap.at) + mark(gap.n) + text.slice(gap.at) : text,
      outputChars: printed?.of ?? text.length,
      truncated: Boolean(gap),
      ...(changed ? { changed: { files: changed.map((one) => this.#change(one)), complete } } : {}),
      ...rest,
    };
    return this.#returns(id, at, result, Boolean(code), entry);
  }
  /** A command that changed every file of the page. */
  changesAll(id: string, at: string): this {
    const changed = this.#files.map(({ path }): Changed => [path]);
    return this.runs(id, at, { changed, complete: true });
  }

  #helper(id: string) {
    const entry = this.#entry(id);
    if (entry.is !== 'helper') throw new Error(`${id} is no subagent`);
    return entry;
  }
  starts(id: string, at: string): this {
    const { what: description, kind: agentType } = this.#helper(id);
    const started = { kind: 'subagent.started', subagentId: id } as const;
    return this.notes(`${id}:start`, at, { ...started, description, agentType });
  }
  reports(id: string, at: string): this {
    const { report } = this.#helper(id);
    const lastMessage = report && recorded(report);
    return this.notes(`${id}:end`, at, { kind: 'subagent.ended', subagentId: id, lastMessage });
  }
  explains(at: string): this {
    const { state: _, at: __, ...explained } = this.#page.written;
    const kind = 'salidium.explanation';
    return this.notes(kind, at, { kind, basedOnSeq: this.events.length, ...explained } as Happened);
  }
}

type Story = (tape: Tape) => Tape;

const mail: Story = (tape) =>
  tape
    .asks('09:41')
    .says('mail-m1', '09:42')
    .reads('mail-1', '09:42')
    .edits('mail-2', '09:45')
    .edits('mail-3', '09:47')
    .runs('mail-4', '09:50')
    .runs('mail-5', '09:52')
    .answers('09:53');

const atlas: Story = (tape) =>
  tape
    .asks('15:44')
    .says('atlas-m1', '15:45')
    .notes('atlas-plan', '15:46', {
      kind: 'plan.updated',
      mode: 'replace',
      items: [
        'Look',
        'Split the reading',
        'Split the check',
        'Split the writing',
        'Run it once',
      ].map((text, index) => ({
        id: String(index),
        text,
        status: index < 2 ? 'completed' : 'pending',
      })),
    })
    .edits('atlas-1', '15:49')
    .says('atlas-m2', '15:56')
    .begins('atlas-2', '15:57');

const stories: Record<ExampleName, Story> = {
  passed: mail,
  heard: mail,
  looking: mail,
  askFailed: mail,
  paired: mail,
  newRequest: (tape) => mail(tape).asks('15:57').reads('mail-6', '15:58'),
  failed: (tape) =>
    tape
      .asks('10:02')
      .reads('pay-1', '10:05')
      .edits('pay-2', '10:14')
      .runs('pay-3', '10:20')
      .runs('pay-4', '10:22')
      .runs('pay-5', '10:23')
      .answers('10:24'),
  changedAfter: (tape) =>
    tape
      .asks('11:00')
      .edits('cart-0', '11:02')
      .edits('cart-a', '11:04', [3, 1])
      .edits('cart-b', '11:06', [2, 2])
      .runs('cart-1', '11:10')
      .runs('cart-c', '11:15')
      .edits('cart-2', '11:18')
      .edits('cart-3', '11:20', undefined, { change: 'delete' })
      .edits('cart-4', '11:24')
      .runs('cart-5', '11:28')
      .runs('cart-6', '11:29')
      .answers('11:31')
      .explains('11:33'),
  talk: (tape) => tape.asks('23 17:02').answers('23 17:04'),
  link: (tape) => tape.asks('23 16:20').answers('23 16:21'),
  questions: (tape) =>
    tape
      .asks('23 15:10')
      .edits('entry-1', '23 15:20')
      .runs('entry-2', '23 15:24')
      .answers('23 15:26'),
  permission: (tape) =>
    tape
      .asks('15:40')
      .runs('export-1', '15:44')
      .says('export-m1', '15:51')
      .begins('export-2', '15:52')
      .notes('export-ask', '15:52', {
        kind: 'permission.requested',
        toolName: 'Bash',
        summary: 'Delete the old export folder',
      }),
  question: (tape) =>
    tape
      .asks('15:20')
      .reads('refund-1', '15:24')
      .asksFor('refund-2', '15:33', [
        'Should a refund keep the number of the invoice or get its own?',
        'May a refund be larger than one invoice?',
        'Who gets the mail about it?',
      ]),
  waitsAgain: (tape) =>
    tape.asks('14:58').reads('berth-1', '15:01').answers('15:06').notes('berth-waits', '15:11', {
      kind: 'notification',
      notificationType: 'agent_needs_input',
      message: 'Claude is waiting for your input',
    }),
  atWork: atlas,
  atWorkLater: (tape) =>
    atlas(tape).returns('atlas-2', '15:58').edits('atlas-3', '15:59').says('atlas-m3', '15:59'),
  spokeLater: (tape) =>
    tape
      .asks('13:01')
      .notes('located', '13:01', {
        kind: 'file.located',
        files: [
          {
            path: '/Users/sam/code/checkout-2/pricing',
            repository: {
              root: '/Users/sam/code/checkout-2',
              mainRoot: '/Users/sam/code/checkout',
              path: 'pricing',
            },
          },
        ],
      })
      .edits('slow-1', '13:09')
      .runs('slow-2', '13:10', {
        code: null,
        entry: 'goes-on',
        out: 'Command running in background with ID: b1. Output is being written to: /tmp/b1.output',
      })
      .answers('13:12')
      .returns('slow-2', '13:20')
      .answers('13:21'),
  stopped: (tape) =>
    tape
      .asks('12:10')
      .says('tide-m1', '12:13')
      .edits('tide-1', '12:13')
      .ends('12:14', 'interrupted'),
  error: (tape) => tape.asks('12:31').ends('12:32', 'failed'),
  silent: (tape) => tape.asks('11:50').says('night-m1', '12:03').begins('night-1', '12:04'),
  blank: (tape) => tape,
  blind: (tape) =>
    tape
      .asks('08:05')
      .runs('blind-1', '08:12')
      .runs('blind-2', '08:20')
      .runs('blind-3', '08:24')
      .runs('blind-4', '08:28', { code: null, interrupted: true })
      .fails('blind-5', '08:32', 'timeout')
      .runs('blind-6', '08:36')
      .fails('blind-8', '08:38', 'timeout')
      .fails('blind-9', '08:40', 'timeout')
      .runs('blind-7', '08:44')
      .answers('08:46'),
  whichFailed: (tape) =>
    tape.asks('10:40').runs('which-1', '10:41').runs('which-2', '10:44').answers('10:46'),
  odd: (tape) =>
    tape
      .asks('08:50')
      .runs('odd-1', '08:53', { entry: 'hook' })
      .returns('odd-1', '08:53', { code: 1 })
      .runs('odd-2', '08:55')
      .runs('odd-3', '08:57', { truncated: true })
      .runs('odd-4', '08:59')
      .runs('odd-5', '09:01')
      .runs('odd-6', '09:03')
      .answers('09:05'),
  trial: (tape) =>
    tape.asks('09:12').runs('size-1', '09:20').runs('size-2', '09:24').answers('09:26'),
  noCheck: (tape) =>
    tape
      .asks('22 10:00')
      .edits('photo-1', '22 10:12')
      .runs('photo-2', '22 10:16')
      .runs('photo-3', '22 10:19')
      .answers('22 10:21'),
  openCode: (tape) => tape.asks('22 14:00').edits('notes-1', '22 14:06').answers('22 14:09'),
  numbers: (tape) =>
    tape
      .asks('23 11:02')
      .runs('cent-0', '23 11:12', {
        changed: [['src/price.ts', [7, 6], { userModifiedBefore: true }]],
      })
      .runs('cent-1', '23 11:14', { changed: [['src/price.ts', [5, 3]], ['src/money/cents.ts']] })
      .edits('cent-2', '23 11:22')
      .runs('cent-4', '23 11:30', {
        changed: [
          ['snapshots/kram.json'],
          ['snapshots/nordlicht.json'],
          ['snapshots/werkbank.json'],
          ['snapshots/zahlen.json'],
        ],
      })
      .edits('cent-8', '23 11:32', [9, 0], { change: 'add' })
      .edits('cent-9', '23 11:33', [9, 0], { change: 'add' })
      .edits('cent-10', '23 11:36', [1, 0])
      .runs('cent-3', '23 11:40')
      .runs('cent-5', '23 11:41')
      .runs('cent-6', '23 11:42')
      .runs('cent-7', '23 11:43')
      .answers('23 11:44'),
  long: (tape) => {
    tape
      .asks('23 09:02')
      .says('sync-m1', '23 09:11')
      .starts('agent-look', '23 09:12')
      .runs('help-1', '23 09:13')
      .starts('agent-docs', '23 09:14')
      .reads('help-2', '23 09:15')
      .reports('agent-look', '23 09:16')
      .adds('23 09:20')
      .fails('sync-1', '23 09:22', 'rejected')
      .fails('sync-2', '23 09:26', 'error')
      .runs('sync-5', '23 09:40');
    for (let n = 1; n <= 44; n += 1) tape.runs(`lint-${n}`, '23 09:41');
    return tape.changesAll('sync-3', '23 09:44').runs('sync-4', '23 09:46').answers('23 09:58');
  },
  requests: (tape) => {
    tape
      .asks('22 15:00')
      .answers('22 15:20')
      .asks('22 15:24')
      .answers('22 15:33')
      .asks('22 15:40')
      .ends('22 15:52', 'interrupted')
      .asks('22 15:58')
      .answers('22 16:04');
    for (let n = 10; n < 38; n += 2) tape.asks(`22 16:${n}`).answers(`22 16:${n + 1}`);
    return tape
      .asks('22 16:42')
      .runs('req-3', '22 16:45')
      .answers('22 16:46')
      .asks('22 16:50')
      .adds('22 16:53')
      .edits('req-4', '22 16:56', [30, 12])
      .answers('22 16:58')
      .asks('23 13:02')
      .runs('req-5', '23 13:04')
      .asks('23 13:10')
      .edits('req-6', '23 13:22', [2, 0])
      .runs('req-7', '23 13:30')
      .answers('23 13:34');
  },
  withheld: (tape) =>
    tape
      .asks('14:02')
      .runs('key-1', '14:08')
      .edits('key-2', '14:15')
      .runs('key-3', '14:20')
      .answers('14:26'),
  named: (tape) =>
    tape
      .isAsked()
      .notes('total-name', '11:32', { kind: 'session.updated', title: 'Cart totals' })
      .edits('total-1', '11:40')
      .runs('total-2', '11:44')
      .answers('11:58'),
};

export const exampleEvents = (name: ExampleName): StoredEvent[] =>
  stories[name](new Tape(examplePages[name])).events;

/** What the daemon knows of an example beside its state. */
export function exampleAround(name: ExampleName): Around {
  const { page } = examplePages[name];
  const { facts, files, ask, turns } = page;
  const events = exampleEvents(name);
  return {
    ...toldOf(stateOf(events, page), events),
    ask,
    heard: new Map(turns.flatMap(({ id, heard }) => (heard ? [[id, heard]] : []))),
    others: [...facts.others, ...facts.after.flatMap((after) => after.others)],
    pauses: facts.pauses,
    ...(facts.uncompared ? { uncompared: facts.uncompared } : {}),
    ...(files.closed ? { closed: files.closed } : {}),
  };
}
