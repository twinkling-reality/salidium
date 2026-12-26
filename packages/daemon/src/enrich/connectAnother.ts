import { resolve } from 'node:path';
import { setImmediate as othersFirst } from 'node:timers/promises';
import { createRedactor, REDACTION_VERSION } from '@salidium/core';
import { makeSessionId } from '@salidium/protocol';
import { FULL_DISK_POLL_MS, rest } from '../sessions/rest.ts';
import {
  type AnotherAgent,
  recordPath,
  rootOf,
  type SessionPages,
} from '../sessions/sessionPage.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { storeIsLocked, writeFailure } from '../storage/writeFailure.ts';
import { type AskHands, createAnotherAgent } from './askAnother.ts';

/**
 * Whether another agent is started at all. Off until one has answered with the login of a person.
 * Until then each page offers the question to copy.
 */
export const ASKS_ANOTHER_AGENT = false;

/** The version of the rules for secrets as a number that rises with it: `2026-12-24.5`. */
export function rulesNumber(version: string = REDACTION_VERSION): number {
  const [day = '', nth = '0'] = version.split('.');
  return Number(day.replaceAll('-', '')) * 1_000 + Number(nth);
}

type FromDaemon = 'computer' | 'mode' | 'recordOf' | 'ending' | 'warn' | 'timeoutMs';

export interface AnotherAgentDeps extends Pick<AskHands, FromDaemon> {
  registry: SessionRegistry;
  pages: SessionPages;
  store: Pick<SalidiumStore, 'refuseHelper'>;
}

/** Another agent that reads what the registry holds, and whose answer stands on the page. */
export function connectAnotherAgent({
  registry,
  pages,
  store,
  ...fromDaemon
}: AnotherAgentDeps): AnotherAgent {
  return createAnotherAgent({
    ...fromDaemon,
    session(id) {
      const summary = registry.summaryOf(id);
      const state = registry.peek(id)?.state ?? registry.readSession(id)?.state;
      if (!summary || !state) return undefined;
      const { provider, cwd, model, counts } = summary;
      return {
        id,
        provider,
        folder: rootOf(state),
        startedIn: cwd,
        claudeFolder: /^(.+)\/projects\//.exec(recordPath(registry, summary) ?? '')?.[1],
        model,
        recorded: counts.turns > 0,
      };
    },
    material(id) {
      const page = pages.page(id);
      const state = registry.readSession(id)?.state;
      if (!page || !state) throw new Error('there is no such session');
      const changed = Object.values(state.files).filter(
        ({ inferred, made, gone }) => !inferred && !(made && gone),
      );
      return {
        page,
        seq: state.latestSeq,
        changedFiles: changed.map(({ path }) => resolve(state.cwd, path)),
      };
    },
    eventsAfter: (...which) => registry.eventsAfter(...which),
    knownValues: (id) => registry.knownValues(id),
    markHelper: (helperId) => store.refuseHelper(makeSessionId('claude-code', helperId)),
    writeAnswer(id, answer) {
      registry.flush(id);
      if (!registry.pages.writeAnswer(id, { ...answer, rules: rulesNumber() }))
        throw new Error('the session is not stored');
      pages.renewRowLater(id);
    },
    announce: (id) => registry.announce(id),
    subscribeRemovals: (removed) => registry.subscribeRemovals(removed),
  });
}

/**
 * Cleans what other agents answered before the rules for secrets changed. An answer is no entry, so
 * the cleaning of the history does not reach it. While the disk is full or another program holds the
 * store it is tried again, because until then the page shows what the new rules withhold.
 */
export async function cleanOlderAnswers(
  registry: SessionRegistry,
  pages: SessionPages,
  isStopped: () => boolean,
  warn: (error: unknown) => void,
): Promise<void> {
  for (let isSaid = false; !isStopped(); ) {
    try {
      return await cleanAnswers(registry, pages, isStopped);
    } catch (error) {
      if (!writeFailure(error) && !storeIsLocked(error)) throw error;
      if (!isSaid) warn(error);
      isSaid = true;
      await rest(FULL_DISK_POLL_MS, 1_000, isStopped);
    }
  }
}

async function cleanAnswers(
  registry: SessionRegistry,
  pages: SessionPages,
  isStopped: () => boolean,
): Promise<void> {
  const redactor = createRedactor();
  const rules = rulesNumber();
  for (const id of registry.pages.withOlderAnswers(rules)) {
    await othersFirst();
    if (isStopped()) return;
    let isOther = false;
    for (const answer of registry.pages.answers(id)) {
      if (answer.rules >= rules) continue;
      const { text } = redactor.redact(answer.text);
      if (text !== answer.text) {
        // Its row can hold the first words, and nobody looks at that again once the answer is clean.
        // The words of the session for the search go as well. What is missing is made again, also at
        // the next start.
        registry.pages.dropDerived(id);
        pages.renewRowLater(id);
        isOther = true;
      }
      registry.pages.writeAnswer(id, { ...answer, text, rules });
    }
    if (isOther) registry.announce(id);
  }
}
