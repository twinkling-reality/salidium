export type FileLangFamily =
  | 'ts'
  | 'js'
  | 'style'
  | 'markup'
  | 'data'
  | 'systems'
  | 'script'
  | 'other';

export interface FileLangMeta {
  family: FileLangFamily;
  label: string;
  shortExt: string;
  isTest: boolean;
}

const TEST_PATH_RE = /(?:^|\/)(?:__tests__|tests|spec)\/|\.(?:test|spec)\.[^./]+$|_test\.[^./]+$/i;

const EXACT_DATA_NAMES = new Set([
  'dockerfile',
  'makefile',
  'justfile',
  'procfile',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.nvmrc',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
  'cargo.lock',
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lockb',
]);

const EXT_MAP: Record<string, { family: FileLangFamily; label: string }> = {
  ts: { family: 'ts', label: 'TypeScript' },
  tsx: { family: 'ts', label: 'TypeScript' },
  mts: { family: 'ts', label: 'TypeScript' },
  cts: { family: 'ts', label: 'TypeScript' },

  js: { family: 'js', label: 'JavaScript' },
  jsx: { family: 'js', label: 'JavaScript' },
  mjs: { family: 'js', label: 'JavaScript' },
  cjs: { family: 'js', label: 'JavaScript' },
  vue: { family: 'js', label: 'JavaScript' },
  svelte: { family: 'js', label: 'JavaScript' },

  css: { family: 'style', label: 'Stylesheet' },
  scss: { family: 'style', label: 'Stylesheet' },
  sass: { family: 'style', label: 'Stylesheet' },
  less: { family: 'style', label: 'Stylesheet' },
  pcss: { family: 'style', label: 'Stylesheet' },

  md: { family: 'markup', label: 'Markdown' },
  mdx: { family: 'markup', label: 'Markdown' },
  html: { family: 'markup', label: 'Markup' },
  htm: { family: 'markup', label: 'Markup' },
  svg: { family: 'markup', label: 'Markup' },
  xml: { family: 'markup', label: 'Markup' },
  txt: { family: 'markup', label: 'Document' },

  json: { family: 'data', label: 'Data' },
  jsonc: { family: 'data', label: 'Data' },
  yaml: { family: 'data', label: 'Config' },
  yml: { family: 'data', label: 'Config' },
  toml: { family: 'data', label: 'Config' },
  ini: { family: 'data', label: 'Config' },
  env: { family: 'data', label: 'Config' },
  lock: { family: 'data', label: 'Lockfile' },
  csv: { family: 'data', label: 'Data' },

  rs: { family: 'systems', label: 'Rust' },
  go: { family: 'systems', label: 'Go' },
  c: { family: 'systems', label: 'C' },
  h: { family: 'systems', label: 'C header' },
  cpp: { family: 'systems', label: 'C++' },
  cc: { family: 'systems', label: 'C++' },
  hpp: { family: 'systems', label: 'C++ header' },
  cs: { family: 'systems', label: 'C#' },
  swift: { family: 'systems', label: 'Swift' },
  zig: { family: 'systems', label: 'Zig' },
  java: { family: 'systems', label: 'Java' },
  kt: { family: 'systems', label: 'Kotlin' },

  py: { family: 'script', label: 'Python' },
  sh: { family: 'script', label: 'Shell' },
  bash: { family: 'script', label: 'Shell' },
  zsh: { family: 'script', label: 'Shell' },
  fish: { family: 'script', label: 'Shell' },
  sql: { family: 'script', label: 'SQL' },
  graphql: { family: 'script', label: 'GraphQL' },
  gql: { family: 'script', label: 'GraphQL' },
  rb: { family: 'script', label: 'Ruby' },
  lua: { family: 'script', label: 'Lua' },
  ps1: { family: 'script', label: 'Shell' },
};

/** Classifies a repo file path into one of 7 bounded language families plus test flag. */
export function resolveFileLanguage(path: string | undefined): FileLangMeta {
  if (!path) {
    return { family: 'other', label: 'File', shortExt: '', isTest: false };
  }
  const normalized = path.replace(/\\/g, '/').trim();
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const lowerBase = base.toLowerCase();
  const isTest = TEST_PATH_RE.test(normalized);

  if (EXACT_DATA_NAMES.has(lowerBase) || lowerBase.startsWith('.env.')) {
    const dot = base.lastIndexOf('.');
    return {
      family: 'data',
      label: 'Config',
      shortExt: dot > 0 ? base.slice(dot) : '',
      isTest,
    };
  }

  if (lowerBase.endsWith('.d.ts')) {
    return { family: 'ts', label: 'TypeScript', shortExt: '.d.ts', isTest };
  }

  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return { family: 'other', label: 'File', shortExt: '', isTest };
  }

  const ext = lowerBase.slice(dot + 1);
  const matched = EXT_MAP[ext];
  if (!matched) {
    return { family: 'other', label: 'File', shortExt: base.slice(dot), isTest };
  }

  return {
    family: matched.family,
    label: matched.label,
    shortExt: base.slice(dot),
    isTest,
  };
}

/** Splits a filename into stem and extension so vivid mode can subtly tint the suffix. */
export function splitFilenameExt(name: string): { stem: string; ext: string } {
  const lower = name.toLowerCase();
  if (lower.endsWith('.d.ts') && name.length > 5) {
    return { stem: name.slice(0, -5), ext: name.slice(-5) };
  }
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) {
    return { stem: name, ext: '' };
  }
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}
