import { asObject, asString, safeJson } from '@salidium/adapter-kit';
import { wholePath } from '@salidium/core';
import { folderInCell } from './madeCommands.ts';
import { parseShellFunctionArgs } from './toolMapping.ts';

/** What begins a line of the record that holds a call. */
const CALL =
  /"type":"response_item","payload":\{[^{}]{0,200}"type":"(?:function|custom_tool)_call"/;
/** Codex names a command so that a code cell started. The record of the cell does not hold it. */
const IN_A_CELL = /^exec-/;

/**
 * Where a command runs that a hook tells of. The hook names the folder of the session only. Codex
 * writes the call into its record before it runs the hook, and there stands which one it is given.
 */
export function folderOfHook(payload: unknown, lastLines?: () => string[]): string | undefined {
  const p = asObject(payload);
  const session = asString(p?.cwd);
  const command = parseShellFunctionArgs(asObject(p?.tool_input) ?? {});
  if (!command || !lastLines) return session;
  const id = asString(p?.tool_use_id);
  const isInCell = id === undefined || IN_A_CELL.test(id);
  for (const line of lastLines().reverse()) {
    if (!CALL.test(line)) continue;
    const call = asObject(asObject(safeJson(line))?.payload);
    if (call?.type === 'custom_tool_call') {
      if (!isInCell || call.name !== 'exec') continue;
      const folder = folderInCell(asString(call.input) ?? '', command);
      if (folder === undefined) continue;
      return folder ?? session;
    }
    const args = asObject(safeJson(asString(call?.arguments) ?? '')) ?? {};
    // A request for permission does not say for which call it is.
    if (id === undefined ? parseShellFunctionArgs(args) !== command : call?.call_id !== id)
      continue;
    const folder = asString(args.workdir) ?? asString(args.cwd);
    return folder && session ? wholePath(folder, session) : (folder ?? session);
  }
  return session;
}
