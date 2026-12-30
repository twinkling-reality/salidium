import { isSensitivePath as isSensitiveInSessions } from '@salidium/core';
import { excludeReason, overlaySensitiveEntry } from '@salidium/views';
import { describe, expect, it } from 'vitest';

/*
 * The engine copies the list of core, which it may not import. The copy fell behind once, and files
 * that the pages of a session withheld were read into the code tools. This package sees both.
 */
const NAMES = [
  '.env',
  'config/.env.production',
  'prod.env',
  'config/production.env',
  '$STAGE.env',
  '.envrc',
  '.flaskenv',
  '.dev.vars',
  'worker/.dev.vars.staging',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pypirc',
  '.netrc',
  '_netrc',
  '.pgpass',
  '.my.cnf',
  '.git-credentials',
  'auth.json',
  'credentials',
  'credentials.json',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519.pub',
  'known_hosts',
  '.claude.json',
  'secrets.json',
  'app-secrets.yaml',
  'prod.secret.toml',
  ...['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'asc', 'gpg', 'ppk', 'tfvars', 'tfstate'].map(
    (ending) => `infra/live.${ending}`,
  ),
  '.ssh/config',
  '.aws/config',
  '.gnupg/trustdb',
  '.config/gcloud/properties',
  '.kube/config',
  '.git/config',
  '.docker/config.json',
  'service-account-prod.json',
  '.claude/settings.local.json',
  '.codex/config.toml',
];

describe('the files that count as sensitive', () => {
  it('are the same in the code tools as in the pages of a session', () => {
    // A name here that core no longer withholds says that this list is the one that is behind.
    expect(NAMES.filter((name) => !isSensitiveInSessions(name))).toEqual([]);
    expect(NAMES.filter((name) => excludeReason(name) === null)).toEqual([]);
    expect(NAMES.filter((name) => !overlaySensitiveEntry(name))).toEqual([]);
  });

  it('differ in the example of a .env, of which the code tools read the names', () => {
    expect(isSensitiveInSessions('.env.example')).toBe(true);
    expect(excludeReason('.env.example')).toBe(null);
  });
});
