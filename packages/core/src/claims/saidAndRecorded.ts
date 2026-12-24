import type { GroundedClaimItem, GroundedPlanItem } from '@salidium/protocol';
import type { SessionView } from '../projections/projectSession.ts';
import { basename } from '../state/changeLog.ts';
import { NAMES_NO_CHECK, NO_EDIT } from './groundSessionClaims.ts';

/** A sentence of the agent, or a step it marked as done, beside what was recorded about it. */
export interface SaidAndRecorded {
  id: string;
  said: string;
  /** When it was said. A step of the plan has no time of its own. */
  at?: string;
  recorded: string;
  /** The id of the call that ran the check or made the change that `recorded` speaks of. */
  ref?: string;
  files: string[];
}

/**
 * Puts what the agent said beside the record and leaves the judgement to the reader. No rule here
 * says whether a sentence is true: such rules accused true sentences and missed the false ones.
 */
export function saidAndRecorded(view: Pick<SessionView, 'changes' | 'verified' | 'grounding'>): {
  rows: SaidAndRecorded[];
  /** Sentences about which the record holds nothing, because they name no check and no changed file. */
  unrecorded: number;
} {
  const beside = (item: GroundedClaimItem | GroundedPlanItem, isCheck: boolean) => {
    const aboutFiles = isCheck ? undefined : recordedAboutFiles(item, view);
    const recorded = aboutFiles ?? item.reason;
    const run = view.verified.runs.find((r) => item.refs.includes(`call:${r.callId}`));
    const known =
      aboutFiles !== undefined ||
      (isCheck ? item.reason !== NAMES_NO_CHECK : Boolean(run || item.reason?.startsWith(NO_EDIT)));
    if (!known || !recorded) return undefined;
    const change = view.changes.files.find((file) => item.matchedFiles.includes(file.path));
    const ref = aboutFiles && change ? change.lastCallId : run?.callId;
    return {
      id: item.id,
      said: item.text,
      recorded,
      ...(ref ? { ref } : {}),
      files: aboutFiles ? item.matchedFiles : [],
    };
  };

  const said = [...view.grounding.claims].reverse();
  const rows: SaidAndRecorded[] = [];
  for (const claim of said) {
    const row = beside(claim, claim.kind === 'verification');
    if (row) rows.push({ ...row, at: claim.ts });
  }
  const unrecorded = said.length - rows.length;
  for (const step of view.grounding.planItems) {
    const row = step.status === 'completed' ? beside(step, false) : undefined;
    if (row) rows.push(row);
  }
  return { rows, unrecorded };
}

function recordedAboutFiles(
  item: { matchedFiles: string[]; reason?: string },
  view: Pick<SessionView, 'changes'>,
): string | undefined {
  const files = view.changes.files.filter((file) => item.matchedFiles.includes(file.path));
  const [first] = files;
  if (!first) return undefined;
  const them = files.length === 1 ? 'it' : 'them';
  const open = files.filter((file) => !file.verifiedAfter).length;
  const checked =
    open > 0
      ? `No passing check was recorded after ${open < files.length ? `${open} of them` : them}`
      : files.every((file) => file.verificationLevel === 'test')
        ? `Tests passed after ${them}`
        : `A check passed after ${them}, but not a test run${files.length === 1 ? '' : ' for each'}`;
  const missing = item.reason?.startsWith(NO_EDIT) ? `${item.reason}. ` : '';
  const changed =
    files.length === 1
      ? `${basename(first.path)} was changed`
      : `${files.length} files it names were changed`;
  // No check has to come after a document.
  const isNote = files.every((file) => file.aside && !file.inferred);
  return isNote ? `${missing}${changed}` : `${missing}${changed}. ${checked}`;
}
