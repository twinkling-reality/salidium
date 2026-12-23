import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { explainerFolder, isExplainerFolder } from './explainerFolder.ts';

let root = '';
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

it('knows the folder of the helpers in the default home and in another one, also behind a link', () => {
  root = mkdtempSync(join(tmpdir(), 'salidium-folder-'));
  mkdirSync(join(root, 'real', 'explainer'), { recursive: true });
  symlinkSync(join(root, 'real'), join(root, 'home'));
  vi.stubEnv('SALIDIUM_HOME', join(root, 'home'));
  expect(isExplainerFolder(explainerFolder())).toBe(true);
  expect(isExplainerFolder(realpathSync(join(root, 'home', 'explainer')))).toBe(true);
  expect(isExplainerFolder('/home/me/.salidium/explainer')).toBe(true);
});

it.each([
  undefined,
  null,
  '',
  '/repo',
  '/repo/explainer',
  '/me/.salidium',
  '/me/x.salidium/explainer',
])('does not take %s for it', (folder) => {
  expect(isExplainerFolder(folder)).toBe(false);
});
