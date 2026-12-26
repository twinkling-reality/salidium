import type { PlanItem } from '@salidium/protocol';
import { countedAlone, createRedactor } from './redactText.ts';

/*
 * The ids of the steps of a plan. An id is stored, shown and compared as it is, so it may tell
 * nothing that the text beside it does not tell.
 */

/** It need not be a strong one, since no secret goes in. The browser has none of Node's. */
function digest(words: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const letter of words)
    hash = ((hash ^ BigInt(letter.codePointAt(0) ?? 0)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return hash.toString(16).padStart(16, '0');
}

/** Where the words of a step without an id stand: in a list, in a plan or in a task. */
export type StepKind = 'todo' | 'plan' | 'task';

/** The same words, whatever their letters and the space between them. */
const plain = (words: string): string => words.toLowerCase().replace(/\s+/g, ' ').trim();

/** The id of a step whose text is stored like this. */
const idOfStored = (kind: StepKind, stored: string): string =>
  `${kind}:${digest(plain(countedAlone(stored)))}`;

/**
 * The id of a step that the provider gives none, so that the same words are the same step however
 * the list is ordered. One of the words before anything is hidden would let a guess of a password be
 * tried. Two texts that differ only in what is hidden have one id: `toldApart` counts them.
 */
export const textId = (kind: StepKind, text: string): string =>
  idOfStored(kind, createRedactor().redact(text).text);

/** What is done comes last, since a later list can leave it out. */
const PLACE: Record<PlanItem['status'], number> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  cancelled: 2,
};

/**
 * The steps of one list, where those with the same id get a number behind it. What makes them
 * different may be hidden, so only their status and their place in the list tell them apart. What is
 * left to do is counted first, and from the end, because an agent works from the top. So a step keeps
 * its id while the list is worked off, also when a later one leaves out what is done.
 */
export function toldApart<Step extends Pick<PlanItem, 'id' | 'status'>>(steps: Step[]): Step[] {
  const told = [...steps];
  const counts = new Map<string, number>();
  const counted = steps
    .map((step, at) => ({ step, at }))
    .sort((a, b) => PLACE[a.step.status] - PLACE[b.step.status] || b.at - a.at);
  for (const { step, at } of counted) {
    const n = counts.get(step.id) ?? 0;
    counts.set(step.id, n + 1);
    if (n > 0) told[at] = { ...step, id: `${step.id}#${n}` };
  }
  return told;
}

/**
 * The kind of a step whose id was made of its text, or undefined where the provider gave the id.
 * Versions up to 0.9.0 put the words themselves behind `todo:`, and the first 40 letters of them
 * behind `task-`. A provider can give an id such as `task-1` or `todo:1` too. That one has to stay,
 * since the end of the step names it without the words.
 */
function kindOf({ id, text }: PlanItem): StepKind | undefined {
  if (!text) return undefined;
  const made = /^(todo|plan|task):[0-9a-f]{16}(?:#\d+)?$/.exec(id)?.[1];
  if (made) return made as StepKind;
  const [, mark, words = ''] = /^(todo:|task-)(?!\d{1,6}$)(.*)$/s.exec(id) ?? [];
  if (!mark) return undefined;
  const [shown = ''] = text.split(/\[[A-Z_]+#\d+\]/);
  // A blank or a sign stands in words, not in the id of a program. Beside words with something
  // hidden in them any id can hold it, and hiding comes first.
  const isWords =
    shown !== text || /[^\w.#-]/.test(words) || plain(words).startsWith(plain(shown.slice(0, 40)));
  if (!isWords) return undefined;
  return mark === 'todo:' ? 'todo' : 'task';
}

/**
 * Steps whose texts are stored like this, with ids that fit them. An id was made of the text as an
 * adapter or an older version knew it, which can hold a secret that is hidden now. Then it is made
 * anew, as the adapters make it, so that the next update of the list finds its steps. An id that the
 * provider gave stays, without what `redact` finds in it.
 */
export function withStoredIds(steps: PlanItem[], redact: (text: string) => string): PlanItem[] {
  const made = steps.map((step) => {
    const kind = kindOf(step);
    return { ...step, id: kind ? idOfStored(kind, step.text) : countedAlone(redact(step.id)) };
  });
  const isKept = steps.every(({ id }, i) => {
    const now = made[i]?.id;
    return id === now || id.replace(/#\d+$/, '') === now;
  });
  return isKept ? steps : toldApart(made);
}
