import type { SessionView } from './projectSession.ts';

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
const PASTED = /<pasted_content\b[^>]*>[ \t]*\n?([\s\S]*?)<\/pasted_content>[ \t]*\n?/g;

/** What the person asked for last and what the agent answered last, each whole. */
export function lastExchange(view: Pick<SessionView, 'turns' | 'report'>): LastExchange {
  const { ask } = view.report;
  const words = ask?.text.replace(PASTED, '$1').trim();
  const answered = view.turns.findLast((turn) => turn.lastMessage?.trim());
  return {
    ...(words ? { request: { text: words, at: ask?.at } } : {}),
    ...(answered?.lastMessage
      ? {
          answer: {
            text: answered.lastMessage.trim(),
            at: answered.endedAt,
            earlier: ask?.at !== undefined && answered.startedAt < ask.at,
          },
        }
      : {}),
  };
}
