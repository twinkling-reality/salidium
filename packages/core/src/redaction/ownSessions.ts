import type { CanonicalEvent } from '@salidium/protocol';

/** Opens every prompt Salidium sends to a helper, so the session it leaves behind is recognised. */
const OWN_MARKER = '[salidium-explainer]';

/** What such a session is called once its text is gone. Still recognised by the marker. */
export const OWN_SESSION_TITLE = OWN_MARKER;

/**
 * Whether a prompt, or a title made from it, is one that Salidium wrote: it opens with the marker. A
 * person who works on Salidium names the marker in the middle of a sentence, and that session is
 * theirs. The text of a session is dropped only when its first prompt says so and it also ran in the
 * folder of the helpers, never for a later prompt, the title or the mark an older version stored.
 */
export function isOwnText(text: string | null | undefined): boolean {
  return text?.startsWith(OWN_MARKER) ?? false;
}

/** Every version runs its helpers in a folder of this name in its home, wherever that is. */
const HELPER_FOLDER = /[/\\]explainer[/\\]?$/;

export function canBeHelperFolder(cwd: string | null | undefined): boolean {
  return !cwd || HELPER_FOLDER.test(cwd);
}

/**
 * Whether no list shows a session, because Salidium itself caused it. The title counts for a summary
 * that was stored before the first prompt arrived, and only where a helper can have run.
 */
export function isOwnSummary(session: {
  internal?: boolean | number;
  title?: string | null;
  cwd?: string | null;
}): boolean {
  if (session.internal !== undefined) return Boolean(session.internal);
  return isOwnText(session.title) && canBeHelperFolder(session.cwd);
}

/**
 * What is kept of an event in a session Salidium itself caused by asking for an explanation: when it
 * ran and what it used. Its prompt repeats the prompts and replies of the session it explains, no
 * list shows it, and forgetting that session cannot find it. Undefined when nothing is to be kept.
 */
export function withoutOwnText(event: CanonicalEvent): CanonicalEvent | undefined {
  switch (event.kind) {
    case 'agent.usage':
    case 'session.ended':
      return event;
    case 'session.started':
      return { ...event, title: undefined };
    case 'turn.started':
      return { ...event, prompt: OWN_MARKER };
    case 'turn.ended':
      return { ...event, lastMessage: undefined, error: undefined };
    default:
      return undefined;
  }
}
