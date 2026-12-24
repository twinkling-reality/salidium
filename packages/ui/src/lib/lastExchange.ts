import type { SessionView } from '@salidium/core';

interface Said {
  text: string;
  at?: string;
}

export interface LastExchange {
  request?: Said;
  /** `earlier`: the agent gave it before the last request, which has no recorded answer. */
  answer?: Said & { earlier: boolean };
}

/** The tags a client puts around what a person pasted. The words between them are the person's. */
const CLIENT_TAGS = /<\/?(?:pasted_content|system-reminder)\b[^>]*>[ \t]*\n?/g;

/** What the person asked for last and what the agent answered last, each whole. */
export function lastExchange(view: Pick<SessionView, 'turns' | 'report'>): LastExchange {
  const { ask } = view.report;
  const words = ask?.text.replace(CLIENT_TAGS, '').trim();
  const answered = view.turns.findLast((turn) => turn.lastMessage?.trim());
  const asked = view.turns.findLast((turn) => turn.prompt.trim());
  return {
    ...(words ? { request: { text: words, at: ask?.at } } : {}),
    ...(answered?.lastMessage
      ? {
          answer: {
            text: answered.lastMessage.trim(),
            at: answered.endedAt,
            earlier: asked !== undefined && answered.index < asked.index,
          },
        }
      : {}),
  };
}
