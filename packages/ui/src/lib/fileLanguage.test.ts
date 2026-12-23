import { describe, expect, it } from 'vitest';
import { resolveFileLanguage, splitFilenameExt } from './fileLanguage.ts';

describe('resolveFileLanguage', () => {
  it('classifies bounded file language families accurately', () => {
    expect(resolveFileLanguage('packages/ui/src/App.tsx')).toMatchObject({
      family: 'ts',
      label: 'TypeScript',
      shortExt: '.tsx',
      isTest: false,
    });
    expect(resolveFileLanguage('types/global.d.ts')).toMatchObject({
      family: 'ts',
      shortExt: '.d.ts',
    });
    expect(resolveFileLanguage('scripts/build.mjs')).toMatchObject({
      family: 'js',
      shortExt: '.mjs',
    });
    expect(resolveFileLanguage('packages/ui/src/styles/theme.css')).toMatchObject({
      family: 'style',
      shortExt: '.css',
    });
    expect(resolveFileLanguage('docs/architecture.mdx')).toMatchObject({
      family: 'markup',
      shortExt: '.mdx',
    });
    expect(resolveFileLanguage('package.json')).toMatchObject({
      family: 'data',
      shortExt: '.json',
    });
    expect(resolveFileLanguage('Dockerfile')).toMatchObject({
      family: 'data',
      label: 'Config',
    });
    expect(resolveFileLanguage('.env.local')).toMatchObject({
      family: 'data',
      label: 'Config',
    });
    expect(resolveFileLanguage('crates/core/src/lib.rs')).toMatchObject({
      family: 'systems',
      label: 'Rust',
    });
    expect(resolveFileLanguage('scripts/migrate.py')).toMatchObject({
      family: 'script',
      label: 'Python',
    });
    expect(resolveFileLanguage('README')).toMatchObject({
      family: 'other',
      shortExt: '',
    });
  });

  it('detects test files while keeping their underlying language family', () => {
    expect(resolveFileLanguage('packages/ui/src/App.test.tsx')).toMatchObject({
      family: 'ts',
      isTest: true,
    });
    expect(resolveFileLanguage('tests/e2e/salidium.spec.ts')).toMatchObject({
      family: 'ts',
      isTest: true,
    });
    expect(resolveFileLanguage('internal/auth_test.go')).toMatchObject({
      family: 'systems',
      isTest: true,
    });
    expect(resolveFileLanguage('src/__tests__/helper.js')).toMatchObject({
      family: 'js',
      isTest: true,
    });
  });

  it('splits filename stems and extensions including .d.ts', () => {
    expect(splitFilenameExt('SettingsSheet.tsx')).toEqual({
      stem: 'SettingsSheet',
      ext: '.tsx',
    });
    expect(splitFilenameExt('env.d.ts')).toEqual({
      stem: 'env',
      ext: '.d.ts',
    });
    expect(splitFilenameExt('Dockerfile')).toEqual({
      stem: 'Dockerfile',
      ext: '',
    });
  });
});
