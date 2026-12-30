import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { collisionKey, excludeReason, isGitLookalike } from './exclude.ts';
import { isDataFile, redact } from './redact.ts';
import { overlaySensitiveEntry } from './sanitize.ts';

describe('excludeReason', () => {
  it('keeps ordinary source paths', () => {
    for (const p of [
      'src/index.ts',
      'README.md',
      'packages/a/src/environment.ts',
      'docs/100%.md',
      'claude-code/src/x.ts',
    ]) {
      assert.equal(excludeReason(p), null, p);
    }
  });

  it('drops malformed paths', () => {
    for (const p of [
      '',
      '/abs.ts',
      'a//b.ts',
      'a/./b.ts',
      '../x.ts',
      'a/../b.ts',
      'a\\b.ts',
      'bad\nname.ts',
      'tab\there',
      `${'x'.repeat(256)}.ts`,
    ]) {
      assert.equal(excludeReason(p), 'invalid-path', JSON.stringify(p));
    }
  });

  it('drops anything that could be a .git folder on macOS', () => {
    for (const p of [
      '.git/config',
      '.GIT/config',
      '.Git/hooks/post-checkout',
      'sub/.git/config',
      '.g‌it/config',
      '﻿.git/x',
      '.git‍/x',
      'git~1/config',
      '.git/x',
    ]) {
      assert.equal(excludeReason(p), 'git-metadata', JSON.stringify(p));
    }
    assert.equal(isGitLookalike('.gitignore'), false);
    assert.equal(isGitLookalike('.github'), false);
  });

  it('drops agent configuration the CLI could act on', () => {
    for (const p of [
      '.claude/launch.json',
      '.claude/settings.json',
      'sub/.claude/x',
      '.mcp.json',
      'CLAUDE.md',
      'pkg/claude.md',
      'CLAUDE.local.md',
    ]) {
      assert.equal(excludeReason(p), 'agent-config', p);
    }
  });

  it('drops Salidium sensitive paths and the auditor list', () => {
    for (const p of [
      '.env',
      'config/.env.production',
      'keys/server.pem',
      'id_ed25519',
      '.npmrc',
      '.htpasswd',
      'ios/AuthKey_ABC123.p8',
      'infra/terraform.tfstate.backup',
      'infra/terraform.tfstate',
      '.cargo/credentials.toml',
      '.cargo/credentials',
      '.vault-token',
      '.s3cfg',
      '.boto',
      'vault.kdbx',
      'login.keychain-db',
      'android/app/google-services.json',
      'ios/GoogleService-Info.plist',
      '.terraformrc',
      'terraform.rc',
      '.dockercfg',
      '.sentryclirc',
      'wp-config.php',
      'db.sqlite3',
      'data/app.sqlite',
      'App.mobileprovision',
      'deploy_key',
      'deploy_key.pub',
      'secrets/prod.txt',
      'config/secret/x.yaml',
      'private/notes.txt',
      'a/Secrets/b.txt',
    ]) {
      assert.equal(excludeReason(p), 'sensitive', p);
    }
  });
});

describe('collisionKey', () => {
  it('folds case, Unicode normalization and ignorable code points', () => {
    assert.equal(collisionKey('README.md'), collisionKey('readme.md'));
    assert.equal(collisionKey('café.txt'), collisionKey('café.txt'));
    assert.equal(collisionKey('a‌b.ts'), collisionKey('ab.ts'));
    assert.notEqual(collisionKey('a.ts'), collisionKey('b.ts'));
  });
});

describe('which files are read at all', () => {
  const HELD_BACK = [
    '.bash_history',
    'home/.zsh_history',
    '.psql_history',
    'vpn/client.ovpn',
    'infra/prod.auto.tfvars.json',
    'infra/terraform.tfvars.json',
    'app/shop-firebase-adminsdk-x1y2.json',
    'id_rsa_prod',
    'keys/id_ed25519_deploy',
    'keys/id_rsa.txt',
    'deploy_key_staging',
    'keys/deploy_key.txt',
    '.aws-credentials',
    'credentials.csv',
    'aws/accessKeys.csv',
    '.env',
    '.env.local',
    '.env.production',
    'secrets/.env.example',
    'private/.env.sample',
    'prod.env',
    'config/production.env',
    '.dev.vars',
    '.dev.vars.production',
    'app-secrets.yaml',
    'k8s/secret.yaml',
    'secrets.yml',
    'secret-store.json',
    'secret-rotation.env',
    'k8s/external-secret.yaml',
    'secrets/external-secret.yaml',
    '.ssh/secret-store.yaml',
  ];
  const READ = [
    // Source that only sounds like a secret.
    'src/kubeconfig.go',
    'src/deploy_key.ts',
    'src/id_rsa_loader.py',
    'bin/show_history',
    'scripts/purge_history',
    'db/order_history',
    'src/adminsdk.ts',
    'src/ovpn.ts',
    'src/credentials.ts',
    'src/env.ts',
    'types/process.env.d.ts',
    'docs/history.md',
    // Read with the values taken out.
    '.env.example',
    '.env.sample',
    'app/.env.template',
    '.env.dist',
    '.env.production.example',
    'env.example',
    'deploy/kubeconfig.yaml',
    'kubeconfig',
    'db/dump.sql',
    'data/users.csv',
  ];
  it('holds back files that are secret as a whole', () => {
    assert.deepEqual(
      HELD_BACK.filter((p) => excludeReason(p) !== 'sensitive'),
      [],
    );
    assert.deepEqual(
      HELD_BACK.filter((p) => !overlaySensitiveEntry(p)),
      [],
      'an answer could name one',
    );
  });
  it('reads source with such a name, and files whose values are taken out', () => {
    assert.deepEqual(
      READ.filter((p) => excludeReason(p) !== null),
      [],
    );
    assert.deepEqual(
      READ.filter((p) => overlaySensitiveEntry(p)),
      [],
      'an answer could not show its source',
    );
  });
  it('keeps only the names of an example environment file', () => {
    for (const path of ['.env.example', 'app/.env.production.sample', '.env.dist', 'env.example']) {
      assert.equal(
        redact('STRIPE_KEY=kitten\nDEBUG=true\n', { data: isDataFile(path) }).text,
        'STRIPE_KEY=[redacted: env]\nDEBUG=[redacted: env]\n',
        path,
      );
    }
  });
});
