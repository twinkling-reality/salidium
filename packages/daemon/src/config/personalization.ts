import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { PersonalizationSettings } from '@salidium/protocol';

/*
 * The terms of the person's own that Salidium once explained in. Nothing reads them any more, and no
 * update takes them away: the file stays as it is until the person deletes it.
 */
const termsFile = (home: string): string => join(home, 'personalization.json');

export const NO_TERMS: PersonalizationSettings = {
  version: 2,
  enabled: false,
  revision: 'none',
  profile: { guidance: '' },
};

/** Whether such a file is there, and nothing of what it says. */
export const savedTerms = (home: string): PersonalizationSettings =>
  existsSync(termsFile(home)) ? { ...NO_TERMS, revision: 'saved' } : NO_TERMS;

export function deleteTerms(home: string): PersonalizationSettings {
  rmSync(termsFile(home), { force: true });
  return NO_TERMS;
}
