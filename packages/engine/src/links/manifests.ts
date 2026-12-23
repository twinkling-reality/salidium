/**
 * Package manifests read as data: `package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml`. Nothing
 * is executed, no package manager runs, no network is touched. Each manifest is at most 256 KiB;
 * JSON is parsed strictly in a try; TOML by a minimal line reader that understands sections,
 * string values, inline tables and string arrays and ignores everything else.
 */
import type { PackageDecl } from './types.ts';

export const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_DEPS = 2_000;
/** Every line break JavaScript knows: a manifest line split on \n alone may still hold \r or U+2028, where `.` stops (auditor-4 N4). */
export const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
const NAME = /^[A-Za-z0-9@][A-Za-z0-9@._/~-]{0,199}$/;

export function manifestKind(path: string): 'npm' | 'go' | 'cargo' | 'pypi' | null {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base === 'package.json') return 'npm';
  if (base === 'go.mod') return 'go';
  if (base === 'Cargo.toml') return 'cargo';
  if (base === 'pyproject.toml') return 'pypi';
  return null;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function lineOf(text: string, needle: RegExp): number {
  const lines = text.split(LINE_BREAK);
  for (let i = 0; i < lines.length; i++) if (needle.test(lines[i] as string)) return i + 1;
  return 1;
}

function okName(s: unknown): s is string {
  return typeof s === 'string' && NAME.test(s);
}

export function readManifest(path: string, text: string): PackageDecl | null {
  if (text.length > MAX_MANIFEST_BYTES) return null;
  const kind = manifestKind(path);
  if (kind === 'npm') return readPackageJson(path, text);
  if (kind === 'go') return readGoMod(path, text);
  if (kind === 'cargo') return readCargo(path, text);
  if (kind === 'pypi') return readPyproject(path, text);
  return null;
}

function readPackageJson(path: string, text: string): PackageDecl | null {
  let v: unknown;
  try {
    // A byte order mark is legal at the start of a JSON file for npm and strict JSON.parse refuses it.
    v = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (!okName(o.name)) return null;
  const deps = new Map<string, string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ]) {
    const d = o[field];
    if (typeof d !== 'object' || d === null || Array.isArray(d)) continue;
    for (const [k, s] of Object.entries(d as Record<string, unknown>)) {
      if (deps.size >= MAX_DEPS) break;
      if (okName(k) && typeof s === 'string' && s.length <= 200) deps.set(k, s);
    }
  }
  let exports: string[] | null = null;
  const e = o.exports;
  if (typeof e === 'string') exports = ['.'];
  else if (typeof e === 'object' && e !== null && !Array.isArray(e)) {
    const keys = Object.keys(e as object);
    // Conditions only (`{ "import": ..., "default": ... }`) mean the root alone.
    exports = keys.some((k) => k.startsWith('.'))
      ? keys.filter((k) => k.startsWith('.') && k.length <= 200).slice(0, 500)
      : ['.'];
  }
  return {
    manager: 'npm',
    name: o.name,
    version: typeof o.version === 'string' && o.version.length <= 64 ? o.version : null,
    dir: dirOf(path),
    manifest: path,
    line: lineOf(text, /"name"\s*:/),
    importNames: [o.name],
    deps,
    exports,
  };
}

function readGoMod(path: string, text: string): PackageDecl | null {
  const lines = text.split(LINE_BREAK);
  let name: string | null = null;
  let line = 1;
  const deps = new Map<string, string>();
  let inRequire = false;
  for (let i = 0; i < lines.length; i++) {
    const l = (lines[i] as string).replace(/\/\/.*$/, '').trim();
    const m = /^module\s+"?([^\s"]+)"?$/.exec(l);
    if (m && name === null) {
      name = m[1] as string;
      line = i + 1;
      continue;
    }
    if (/^require\s*\($/.test(l)) {
      inRequire = true;
      continue;
    }
    if (inRequire && l === ')') {
      inRequire = false;
      continue;
    }
    const r = inRequire ? /^(\S+)\s+(\S+)/.exec(l) : /^require\s+(\S+)\s+(\S+)/.exec(l);
    if (r && deps.size < MAX_DEPS && okName(r[1])) deps.set(r[1] as string, r[2] as string);
    const rep = /^replace\s+(\S+)(?:\s+\S+)?\s+=>\s+(\S+)/.exec(l);
    if (rep && okName(rep[1]) && (rep[2] as string).startsWith('.'))
      deps.set(rep[1] as string, 'file:' + rep[2]);
  }
  if (!okName(name)) return null;
  return {
    manager: 'go',
    name,
    version: null,
    dir: dirOf(path),
    manifest: path,
    line,
    importNames: [name],
    deps,
    exports: null,
  };
}

interface Toml {
  /** section name to key to raw value text. */
  sections: Map<string, Map<string, { value: string; line: number }>>;
}

/** A minimal TOML reader: `[section]`, `key = value` (multi-line arrays joined). Values stay raw. */
export function readToml(text: string): Toml {
  const sections = new Map<string, Map<string, { value: string; line: number }>>();
  let cur = new Map<string, { value: string; line: number }>();
  sections.set('', cur);
  const lines = text.split(LINE_BREAK);
  for (let i = 0; i < lines.length && i < 20_000; i++) {
    const raw = lines[i] as string;
    const l = raw.trim();
    if (l === '' || l.startsWith('#')) continue;
    const sec = /^\[\[?\s*([A-Za-z0-9_.\-"]+)\s*\]\]?$/.exec(l);
    if (sec) {
      const name = (sec[1] as string).replace(/"/g, '');
      cur = sections.get(name) ?? new Map();
      sections.set(name, cur);
      continue;
    }
    const kv = /^("?[A-Za-z0-9_.-]+"?)\s*=\s*(.*)$/.exec(l);
    if (!kv) continue;
    let value = kv[2] as string;
    const start = i;
    // Multi-line array: join until the brackets balance (at most 2,000 lines).
    if (value.startsWith('[')) {
      let depth = 0;
      const count = (s: string) => {
        depth += tomlWalk(s).depth;
      };
      count(value);
      while (depth > 0 && i + 1 < lines.length && i - start < 2_000) {
        i++;
        const next = (lines[i] as string).replace(/#.*$/, '');
        value += ' ' + next.trim();
        count(next);
      }
    }
    if (cur.size < MAX_DEPS)
      cur.set((kv[1] as string).replace(/"/g, ''), { value, line: start + 1 });
  }
  return { sections };
}

/**
 * One pass over a TOML value: its strings (basic with escapes left as written, and literal), the
 * bare words and `=` between them, and the change in `[` depth outside strings. Linear in the value;
 * an unterminated string ends at the end of the value.
 */
export function tomlWalk(
  v: string,
  maxStrings = MAX_DEPS,
): { strings: string[]; parts: { kind: 'str' | 'word' | 'eq'; text: string }[]; depth: number } {
  const strings: string[] = [];
  const parts: { kind: 'str' | 'word' | 'eq'; text: string }[] = [];
  let depth = 0;
  let i = 0;
  const n = v.length;
  while (i < n) {
    const c = v.charCodeAt(i);
    if (c === 34 || c === 39) {
      const q = c;
      let j = i + 1;
      while (j < n && v.charCodeAt(j) !== q) j += q === 34 && v.charCodeAt(j) === 92 ? 2 : 1;
      const text = v.slice(i + 1, Math.min(j, n));
      if (strings.length < maxStrings) {
        strings.push(text);
        parts.push({ kind: 'str', text });
      }
      i = j + 1;
      continue;
    }
    if (c === 35) break; // a comment ends the value
    if (c === 91) depth++;
    else if (c === 93) depth--;
    else if (c === 61) parts.length < 4 * maxStrings && parts.push({ kind: 'eq', text: '=' });
    else if (/[A-Za-z0-9_-]/.test(v[i] as string)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_.-]/.test(v[j] as string)) j++;
      if (parts.length < 4 * maxStrings) parts.push({ kind: 'word', text: v.slice(i, j) });
      i = j;
      continue;
    }
    i++;
  }
  return { strings, parts, depth };
}

function tomlString(v: string | undefined): string | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (!t.startsWith('"') && !t.startsWith("'")) return null;
  return tomlWalk(t, 1).strings[0] ?? null;
}

/** `field = "x"` inside an inline table, by one walk of the value. */
function inlineField(v: string, field: string): string | null {
  const p = tomlWalk(v).parts;
  for (let i = 0; i + 2 < p.length; i++)
    if (
      p[i]?.kind === 'word' &&
      p[i]?.text === field &&
      p[i + 1]?.kind === 'eq' &&
      p[i + 2]?.kind === 'str'
    )
      return (p[i + 2] as { text: string }).text;
  return null;
}

function readCargo(path: string, text: string): PackageDecl | null {
  const t = readToml(text);
  const pkg = t.sections.get('package');
  const name = tomlString(pkg?.get('name')?.value);
  if (!okName(name)) return null;
  const deps = new Map<string, string>();
  for (const [sec, keys] of t.sections) {
    if (
      /^(dependencies|dev-dependencies|build-dependencies)$/.test(sec) ||
      /^target\..*\.(dependencies|dev-dependencies)$/.test(sec)
    ) {
      for (const [k, { value }] of keys) {
        if (deps.size >= MAX_DEPS) break;
        const real = value.startsWith('{') ? (inlineField(value, 'package') ?? k) : k;
        const spec = value.startsWith('{')
          ? inlineField(value, 'path') !== null
            ? 'file:' + inlineField(value, 'path')
            : (inlineField(value, 'version') ?? '')
          : (tomlString(value) ?? '');
        if (okName(real)) deps.set(real, spec);
      }
    }
    const table = /^(?:dependencies|dev-dependencies|build-dependencies)\.([A-Za-z0-9_-]+)$/.exec(
      sec,
    );
    if (table && deps.size < MAX_DEPS) {
      const real = tomlString(keys.get('package')?.value) ?? (table[1] as string);
      const p = tomlString(keys.get('path')?.value);
      if (okName(real))
        deps.set(real, p !== null ? 'file:' + p : (tomlString(keys.get('version')?.value) ?? ''));
    }
  }
  return {
    manager: 'cargo',
    name,
    version: tomlString(pkg?.get('version')?.value),
    dir: dirOf(path),
    manifest: path,
    line: pkg?.get('name')?.line ?? 1,
    importNames: [name.replace(/-/g, '_')],
    deps,
    exports: null,
  };
}

/** PEP 503 normalisation, then dashes as underscores, which is how most distributions are imported. */
export function pyImportName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '_');
}

function readPyproject(path: string, text: string): PackageDecl | null {
  const t = readToml(text);
  const proj = t.sections.get('project');
  const name = tomlString(proj?.get('name')?.value);
  if (!okName(name)) return null;
  const strings = (v: string | undefined): string[] => (v ? tomlWalk(v).strings : []);
  const deps = new Map<string, string>();
  for (const d of strings(proj?.get('dependencies')?.value)) {
    const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(.*)$/.exec(d);
    if (m && okName(m[1])) deps.set(pyImportName(m[1] as string), (m[2] as string).trim());
  }
  const declared = strings(proj?.get('import-names')?.value)
    .map((s) => s.split('.')[0] as string)
    .filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
  return {
    manager: 'pypi',
    name,
    version: tomlString(proj?.get('version')?.value),
    dir: dirOf(path),
    manifest: path,
    line: proj?.get('name')?.line ?? 1,
    importNames: declared.length > 0 ? declared : [pyImportName(name)],
    deps,
    exports: null,
  };
}

/**
 * Does a dependency range admit a version? `yes`, `no`, or `unknown` for forms this reader does not
 * evaluate. Local specifiers (`workspace:`, `file:`, `link:`, `portal:`) are `local`.
 */
export function admits(range: string, version: string | null): 'yes' | 'no' | 'unknown' | 'local' {
  const r = range.trim();
  if (/^(workspace|file|link|portal):/.test(r)) return 'local';
  if (r === '' || r === '*' || r === 'x') return 'yes';
  if (version === null) return 'unknown';
  const v = parse(version);
  if (!v) return 'unknown';
  const parts = r.split(/\s*\|\|\s*/);
  let unknown = false;
  for (const p of parts) {
    const res = admitsOne(p, v);
    if (res === 'yes') return 'yes';
    if (res === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'no';
}

function parse(s: string): [number, number, number] | null {
  const m = /^v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(s.trim());
  if (!m) return null;
  const n = (x: string | undefined) => (x === undefined || x === 'x' || x === '*' ? -1 : Number(x));
  return [Number(m[1]), n(m[2]), n(m[3])];
}

function cmp(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const x = Math.max(0, a[i] as number);
    const y = Math.max(0, b[i] as number);
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function admitsOne(p: string, v: [number, number, number]): 'yes' | 'no' | 'unknown' {
  const m = /^(\^|~|>=|<=|>|<|=)?\s*(v?\d[\w.*-]*)$/.exec(p.trim());
  if (!m) return 'unknown';
  const op = m[1] ?? '';
  const w = parse(m[2] as string);
  if (!w) return 'unknown';
  const c = cmp(v, w);
  if (op === '>=') return c >= 0 ? 'yes' : 'no';
  if (op === '>') return c > 0 ? 'yes' : 'no';
  if (op === '<=') return c <= 0 ? 'yes' : 'no';
  if (op === '<') return c < 0 ? 'yes' : 'no';
  if (c < 0) return 'no';
  if (op === '^') {
    if (w[0] > 0) return v[0] === w[0] ? 'yes' : 'no';
    if (w[1] > 0) return v[0] === 0 && v[1] === w[1] ? 'yes' : 'no';
    return v[0] === 0 && v[1] === Math.max(0, w[1]) && (w[2] < 0 || v[2] === w[2]) ? 'yes' : 'no';
  }
  if (op === '~') return v[0] === w[0] && (w[1] < 0 || v[1] === w[1]) ? 'yes' : 'no';
  // Exact or a partial version (`1.2` means 1.2.x).
  return v[0] === w[0] && (w[1] < 0 || v[1] === w[1]) && (w[2] < 0 || v[2] === w[2]) ? 'yes' : 'no';
}
