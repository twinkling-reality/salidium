/*
 * Writes down what happens in one made-up session, as the recorders of the programs do.
 *
 * It only puts events in a row, each a little later than the one before. What a page says about
 * them comes from the product, which reads these events like any others.
 */

/** So many unchanged lines stand around a change. */
const AROUND = 3;

/**
 * The pieces of a file in which something changed, out of all its lines. The first sign of a line is
 * its mark: " " stayed, "+" is new, "-" is gone.
 */
export function hunksOf(lines) {
  const isNear = lines.map((_, at) =>
    lines.slice(Math.max(0, at - AROUND), at + AROUND + 1).some((line) => line[0] !== ' '),
  );
  const hunks = [];
  let [oldStart, newStart] = [1, 1];
  lines.forEach((line, at) => {
    if (isNear[at]) {
      if (!isNear[at - 1]) hunks.push({ oldStart, oldLines: 0, newStart, newLines: 0, lines: [] });
      const hunk = hunks.at(-1);
      hunk.lines.push(line);
      if (line[0] !== '+') hunk.oldLines += 1;
      if (line[0] !== '-') hunk.newLines += 1;
    }
    if (line[0] !== '+') oldStart += 1;
    if (line[0] !== '-') newStart += 1;
  });
  return hunks;
}

const count = (lines, mark) => lines.filter((line) => line[0] === mark).length;

export class Recording {
  events = [];
  #program;
  #clock;
  #turn = 0;
  #calls = 0;

  /** `start`: a time in milliseconds. `app`: the program in which the agent ran. */
  constructor({ slug, project, title, start, program = 'claude-code', model, app }) {
    this.id = `${program}:demo-${slug}`;
    this.cwd = `/Users/dev/acme/${project}`;
    this.slug = slug;
    this.#program = program;
    this.#clock = start;
    this.#put('start', 0, {
      kind: 'session.started',
      cwd: this.cwd,
      model,
      title,
      entrypoint: app,
      gitBranch: 'main',
      reason: 'startup',
    });
  }

  /** `seconds`: so much later than what came before. */
  #put(name, seconds, happened) {
    this.#clock += seconds * 1000;
    this.events.push({
      id: `${this.id}#${name}`,
      sessionId: this.id,
      ts: new Date(this.#clock).toISOString(),
      tsSource: 'provider',
      ...(this.#turn ? { turnId: `turn-${this.#turn}` } : {}),
      source: { provider: this.#program, channel: 'transcript' },
      ...happened,
      seq: this.events.length,
    });
    return this;
  }

  /** So many minutes in which nothing is recorded. */
  waits(minutes) {
    this.#clock += minutes * 60_000;
    return this;
  }

  asks(prompt) {
    this.#turn += 1;
    return this.#put(`turn-${this.#turn}:start`, 4, { kind: 'turn.started', prompt });
  }

  says(text) {
    return this.#put(`said-${this.events.length}`, 9, { kind: 'agent.message', text });
  }

  /** The end of a request, with the answer. */
  answers(lastMessage) {
    return this.#put(`turn-${this.#turn}:end`, 14, {
      kind: 'turn.ended',
      outcome: 'completed',
      lastMessage: lastMessage.trim(),
    });
  }

  /** The person stopped the agent before it answered. */
  isStopped() {
    return this.#put(`turn-${this.#turn}:end`, 6, { kind: 'turn.ended', outcome: 'interrupted' });
  }

  #begins(toolName, title, input) {
    this.#calls += 1;
    const callId = `${this.slug}-${this.#calls}`;
    this.#put(`${callId}:call`, 11, { kind: 'tool.called', callId, toolName, title, input });
    return callId;
  }

  #does([toolName, title, input], seconds, result, isError = false) {
    const callId = this.#begins(toolName, title, input);
    return this.#put(`${callId}:result`, seconds, {
      kind: 'tool.completed',
      callId,
      toolName,
      result,
      isError,
    });
  }

  searches(query) {
    const input = { kind: 'search', query, path: this.cwd };
    return this.#does(['Grep', `Search: ${query}`, input], 1, { kind: 'generic', excerpt: '' });
  }

  reads(file) {
    const path = `${this.cwd}/${file}`;
    const input = { kind: 'fileRead', path };
    return this.#does(['Read', `Read ${file}`, input], 1, { kind: 'fileRead', path });
  }

  /** `lines`: all lines of the file with their marks, or how many were added and removed. */
  edits(file, lines, change = 'update') {
    const path = `${this.cwd}/${file}`;
    const isWhole = typeof lines[0] === 'string';
    const [linesAdded, linesRemoved] = isWhole ? [count(lines, '+'), count(lines, '-')] : lines;
    const hunks = isWhole ? { hunks: hunksOf(lines) } : {};
    const step =
      change === 'add'
        ? ['Write', `Write ${file}`, { kind: 'fileWrite', path }]
        : ['Edit', `Edit ${file}`, { kind: 'fileEdit', path }];
    return this.#does(step, 2, {
      kind: 'fileChanges',
      changes: [{ path, change, linesAdded, linesRemoved, applied: true, ...hunks }],
    });
  }

  adds(file, lines) {
    return this.edits(file, lines, 'add');
  }

  /** Claude Code says what a command is for. Codex records the command alone. */
  #command(what, command) {
    return this.#program === 'codex'
      ? ['exec_command', `Run: ${command}`, { kind: 'command', command }]
      : ['Bash', what, { kind: 'command', command, description: what }];
  }

  runs(what, command, printed = '', { code = 0, seconds = 7 } = {}) {
    const output = printed.replace(/^\n/, '').trimEnd();
    const result = {
      kind: 'command',
      exit: { code, observation: 'explicit' },
      outputExcerpt: output,
      outputChars: output.length,
      truncated: false,
    };
    return this.#does(this.#command(what, command), seconds, result, code !== 0);
  }

  /** A command that has not ended yet. */
  startsToRun(what, command) {
    this.#begins(...this.#command(what, command));
    return this;
  }

  /** The agent waits until the person allows this command. */
  asksToRun(what, command) {
    this.startsToRun(what, command);
    return this.#put(`permission-${this.#calls}`, 1, {
      kind: 'permission.requested',
      toolName: 'Bash',
      summary: what,
      command,
    });
  }

  /** Another agent, which this one starts for a part of the work. */
  starts(name, description) {
    const [subagentId, agentType] = [`${this.slug}-${name}`, 'Explore'];
    const kind = 'subagent.started';
    return this.#put(`${name}:start`, 2, { kind, subagentId, agentType, description });
  }

  reports(name, lastMessage) {
    const subagentId = `${this.slug}-${name}`;
    return this.#put(`${name}:end`, 48, { kind: 'subagent.ended', subagentId, lastMessage });
  }

  /** The summary that Salidium has a model write, which is an event like any other. */
  isExplained(explanation) {
    return this.#put('explanation', 25, {
      kind: 'salidium.explanation',
      basedOnSeq: this.events.length - 1,
      ...explanation,
      source: { provider: this.#program, channel: 'salidium' },
    });
  }
}
