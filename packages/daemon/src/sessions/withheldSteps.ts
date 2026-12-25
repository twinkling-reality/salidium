import {
  isCredentialDumpCommand,
  type RunState,
  SUPPRESSED,
  touchesSensitiveText,
  UNTOLD,
} from '@salidium/core';
import type { CanonicalEvent, ToolInput, ToolResult } from '@salidium/protocol';

type CommandResult = Extract<ToolResult, { kind: 'command' }>;

/** Claude Code's tools that return what a command printed while it ran in the background. */
const FETCHES_OUTPUT = new Set(['BashOutput', 'TaskOutput']);
/** The file in which Claude Code keeps that output: `<temporary folder>/tasks/<id>.output`. */
const OUTPUT_FILE = /[\\/]tasks[\\/][^\\/\s'"]+\.output\b/;

/**
 * The steps that print what a command printed, where that read a sensitive file: the code cell
 * around the command, and a later step that fetches the output of one in the background. The record
 * does not always say which command a step belongs to, and then the order of the events decides.
 */
export class WithheldSteps {
  private readonly openCells = new Set<string>();
  private readonly around = new Set<string>();
  /** Commands of code cells that read or wrote a sensitive file and have no result yet. */
  private readonly running = new Set<string>();
  private inBackground = false;

  /** `state` is what was read before, for a session that is loaded again. */
  constructor(state?: RunState) {
    const calls = Object.values(state?.activities ?? {});
    const open = calls.filter((a) => isCell(a.toolName, a.input) && a.seqCompleted === undefined);
    for (const cell of open) this.openCells.add(cell.callId);
    for (const { callId, input, result, seqCalled, seqCompleted, status } of calls) {
      if (input.kind !== 'command') continue;
      const withheld = result?.kind === 'command' && isWithheld(result.outputExcerpt);
      // What a command wrote stands in the output of its cell, though its own does not show it.
      if (open.length > 0 && ranInACell(callId))
        if (withheld || touchesSensitiveText(input.command)) {
          if (seqCompleted === undefined) this.running.add(callId);
          for (const cell of open)
            if (cell.seqCalled < (seqCompleted ?? seqCalled)) this.around.add(cell.callId);
        }
      if (!withheld) continue;
      if (input.background || (status === 'completed' && wentOn(result))) this.inBackground = true;
    }
  }

  /** Whether the calls of a session leave anything to withhold, so that its events must be read. */
  static concern(inputs: readonly ToolInput[]): boolean {
    return (
      inputs.some((input) => input.kind === 'other' || readsOutputFile(input)) &&
      inputs.some((input) => input.kind === 'command' && touchesSensitiveText(input.command))
    );
  }

  /** Reads the next event of the session, as it is stored. */
  read(event: CanonicalEvent): void {
    if (event.kind === 'tool.called') {
      const { callId, input, parentCallId } = event;
      if (isCell(event.toolName, input)) this.openCells.add(callId);
      if (input.kind !== 'command') return;
      const inACell = ranInACell(callId);
      if (!parentCallId && !inACell && !input.background) return;
      if (!touchesSensitiveText(input.command)) return;
      if (inACell) this.running.add(callId);
      if (input.background && isCredentialDumpCommand(input.command)) this.inBackground = true;
      if (parentCallId) this.around.add(parentCallId);
      // The command went on after its cell had ended, so an open one may print what it printed.
      if (parentCallId ? !this.openCells.has(parentCallId) : inACell)
        for (const cell of this.openCells) this.around.add(cell);
    } else if (event.kind === 'tool.completed' || event.kind === 'tool.failed') {
      this.openCells.delete(event.callId);
      // A command can also go to the background while it runs.
      const result = event.kind === 'tool.completed' ? event.result : undefined;
      const withheld = result?.kind === 'command' && isWithheld(result.outputExcerpt);
      // Its call can have been read before the cell was, or before a restart.
      if (this.running.delete(event.callId) || (withheld && ranInACell(event.callId)))
        for (const cell of this.openCells) this.around.add(cell);
      if (!withheld) return;
      if (wentOn(result)) this.inBackground = true;
    }
  }

  /** Whether the result of a call is such a text. */
  has(callId: string, toolName: string, input: ToolInput | undefined): boolean {
    if (this.around.has(callId)) return true;
    return this.inBackground && (FETCHES_OUTPUT.has(toolName) || readsOutputFile(input));
  }
}

/** The mark as a line of its own. Within a line it stands for one value that the command wrote. */
const isWithheld = (output: string) => output.split('\n', 1)[0] === SUPPRESSED;

/** Whether a command went to the background. Redaction can take the exit code of one that ended. */
const wentOn = ({ exit, interrupted, outputExcerpt }: CommandResult) =>
  !interrupted && exit.observation === 'unknown' && outputExcerpt !== UNTOLD;

function readsOutputFile(input: ToolInput | undefined): boolean {
  if (input?.kind === 'command') return OUTPUT_FILE.test(input.command);
  return input?.kind === 'search' && OUTPUT_FILE.test(input.path ?? '');
}

/** The script of a Codex step, which runs commands of its own and prints what they printed. */
function isCell(toolName: string, input: ToolInput): boolean {
  return toolName === 'exec' && input.kind === 'other';
}

/** Codex names a command that a code cell started so, also where it does not say which cell. */
const ranInACell = (callId: string) => callId.startsWith('exec-');
