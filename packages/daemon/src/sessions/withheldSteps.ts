import {
  inFolderOf,
  isCredentialDumpCommand,
  type RunState,
  SUPPRESSED,
  touchesSensitiveText,
  UNTOLD,
} from '@salidium/core';
import type { CanonicalEvent, ToolInput, ToolResult } from '@salidium/protocol';

/** Claude Code's tools that return what a command printed while it ran in the background. */
const FETCHES_OUTPUT = new Set(['BashOutput', 'TaskOutput']);
/** The file in which Claude Code keeps that output: `<temporary folder>/tasks/<id>.output`. */
const OUTPUT_FILE = /[\\/]tasks[\\/][^\\/\s'"]+\.output\b/;

/**
 * The steps that print what another call gave back, where that read a sensitive file: the code cell
 * around a command or a tool of another server, and a later step that fetches the output of a
 * command in the background. The record does not always say which command a step belongs to, and
 * then the order of the events decides.
 */
export class WithheldSteps {
  private readonly openCells = new Set<string>();
  private readonly around = new Set<string>();
  /** Commands of code cells that read or wrote a sensitive file and have no result yet. */
  private readonly running = new Set<string>();
  private inBackground = false;
  /** That of the session, from which a command runs that names no other. */
  private folder: string | undefined;

  /** `state` is what was read before, for a session that is loaded again. */
  constructor(state?: RunState, folder = state?.cwd) {
    this.folder = folder;
    const calls = Object.values(state?.activities ?? {});
    const open = calls.filter(
      (a) => isCell(a.toolName) && (a.seqCompleted === undefined || wentOn(a.result)),
    );
    for (const cell of open) this.openCells.add(cell.callId);
    for (const call of calls) {
      const { callId, input, result, seqCalled, seqCompleted, status } = call;
      const withheld = isWithheld(call);
      // What a command wrote stands in the output of its cell, though its own does not show it.
      const touches = touchesSensitive(input, folder);
      if (open.length > 0 && ranInACell(callId) && (withheld || touches)) {
        if (seqCompleted === undefined) this.running.add(callId);
        for (const cell of open)
          if (cell.seqCalled < (seqCompleted ?? seqCalled)) this.around.add(cell.callId);
      }
      if (!withheld || input.kind !== 'command') continue;
      if (input.background || (status === 'completed' && wentOn(result))) this.inBackground = true;
    }
  }

  /** Whether the calls of a session leave anything to withhold, so that its events must be read. */
  static concern(calls: ReadonlyMap<string, ToolInput>, folder?: string): boolean {
    const all = [...calls];
    return (
      all.some(
        ([id, input]) => input.kind === 'other' || ranInACell(id) || readsOutputFile(input),
      ) && all.some(([, input]) => input.kind === 'mcp' || touchesSensitive(input, folder))
    );
  }

  /** Reads the next event of the session, as it is stored. */
  read(event: CanonicalEvent): void {
    if (event.kind === 'session.started' || event.kind === 'session.updated')
      this.folder = event.cwd || this.folder;
    else if (event.kind === 'tool.called') {
      const { callId, input, parentCallId } = event;
      if (isCell(event.toolName)) this.openCells.add(callId);
      if (input.kind !== 'command') return;
      const inACell = ranInACell(callId);
      if (!parentCallId && !inACell && !input.background) return;
      if (!touchesSensitive(input, this.folder)) return;
      if (inACell) this.running.add(callId);
      const isDump = () => isCredentialDumpCommand(input.command);
      if (input.background && inFolderOf(input, this.folder, isDump)) this.inBackground = true;
      if (parentCallId) this.around.add(parentCallId);
      // The command went on after its cell had ended, so an open one may print what it printed.
      if (parentCallId ? !this.openCells.has(parentCallId) : inACell)
        for (const cell of this.openCells) this.around.add(cell);
    } else if (event.kind === 'tool.completed' || event.kind === 'tool.failed') {
      // A command can also go to the background while it runs, and so can an older cell.
      const goesOn = event.kind === 'tool.completed' && wentOn(event.result);
      if (!goesOn) this.openCells.delete(event.callId);
      const withheld = isWithheld(event);
      // Its call can have been read before the cell was, or before a restart.
      if (this.running.delete(event.callId) || (withheld && ranInACell(event.callId)))
        for (const cell of this.openCells) this.around.add(cell);
      if (withheld && goesOn) this.inBackground = true;
    }
  }

  /** Whether the result of a call is such a text. */
  has(callId: string, toolName: string, input: ToolInput | undefined): boolean {
    if (this.around.has(callId)) return true;
    return this.inBackground && (FETCHES_OUTPUT.has(toolName) || readsOutputFile(input));
  }
}

/** Whether a call is a command that reads or writes a sensitive file, in a session of `folder`. */
export const touchesSensitive = (input: ToolInput, folder: string | undefined): boolean =>
  input.kind === 'command' && inFolderOf(input, folder, () => touchesSensitiveText(input.command));

/**
 * Whether nothing of what a call gave back is stored. The mark is a line of its own then. Within a
 * line it stands for one value that the command wrote.
 */
function isWithheld({ result, errorExcerpt }: { result?: ToolResult; errorExcerpt?: string }) {
  const printed = result?.kind === 'command' ? result.outputExcerpt : undefined;
  const given = result?.kind === 'generic' ? result.excerpt : undefined;
  return [printed, given, errorExcerpt].some((text) => text?.split('\n', 1)[0] === SUPPRESSED);
}

/** Whether a command went to the background. Redaction can take the exit code of one that ended. */
const wentOn = (result: ToolResult | undefined) =>
  result?.kind === 'command' &&
  !result.interrupted &&
  result.exit.observation === 'unknown' &&
  result.outputExcerpt !== UNTOLD;

function readsOutputFile(input: ToolInput | undefined): boolean {
  if (input?.kind === 'command') return OUTPUT_FILE.test(input.command);
  return input?.kind === 'search' && OUTPUT_FILE.test(input.path ?? '');
}

/**
 * The script of a Codex step, which runs commands of its own and prints what they printed. One of an
 * older version is stored as the command that its script names.
 */
const isCell = (toolName: string) => toolName === 'exec';

/** Codex names a command that a code cell started so, also where it does not say which cell. */
const ranInACell = (callId: string) => callId.startsWith('exec-');
