import { posix } from 'node:path';
import { hasUnprintable, PROJECT_MAP_LIMITS } from '@salidium/project-map';

const cleanName = (value: unknown): string | null =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= PROJECT_MAP_LIMITS.nameLength &&
  !hasUnprintable(value)
    ? value
    : null;

/**
 * Inert, linear-time JSONC parser for `tsconfig*.json` and `package.json`.
 * Strips UTF-8 BOM, `//` line comments, `/* ... * /` block comments, and trailing commas
 * outside string literals, then delegates to `JSON.parse`. Never executes code or touches disk.
 */
export function parseJsonc(text: string): Record<string, unknown> | undefined {
  const src = text.replace(/^\uFEFF/, '');
  let out = '';
  let pendingComma = false;
  let i = 0;
  const n = src.length;

  while (i < n) {
    const c = src[i] as string;

    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      out += c;
      i += 1;
      continue;
    }

    if (c === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }

    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      out += ' ';
      continue;
    }

    if (c === ',') {
      if (pendingComma) out += ',';
      pendingComma = true;
      i += 1;
      continue;
    }

    if (c === '}' || c === ']') {
      pendingComma = false;
      out += c;
      i += 1;
      continue;
    }

    if (pendingComma) {
      out += ',';
      pendingComma = false;
    }

    if (c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== '"') {
        if (src[j] === '\\') j += 2;
        else j += 1;
      }
      if (j < n) j += 1;
      out += src.slice(i, j);
      i = j;
      continue;
    }

    out += c;
    i += 1;
  }

  try {
    const parsed: unknown = JSON.parse(out);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface ParsedGoMod {
  modulePath: string | null;
  requires: string[];
}

export function parseGoMod(text: string): ParsedGoMod {
  let modulePath: string | null = null;
  const requires: string[] = [];
  let inRequireBlock = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('//');
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) continue;

    if (inRequireBlock) {
      if (line === ')' || line.startsWith(')')) {
        inRequireBlock = false;
        continue;
      }
      const reqMatch = /^(?:"([^"]+)"|(\S+))\s+\S+/.exec(line);
      const dep = cleanName(reqMatch?.[1] ?? reqMatch?.[2]);
      if (dep && requires.length < 256) requires.push(dep);
      continue;
    }

    const modMatch = /^module\s+(?:"([^"]+)"|(\S+))/.exec(line);
    if (modMatch && modulePath === null) {
      modulePath = cleanName(modMatch[1] ?? modMatch[2]);
      continue;
    }

    if (/^require\s*\(\s*$/.test(line)) {
      inRequireBlock = true;
      continue;
    }

    const singleReq = /^require\s+(?:"([^"]+)"|(\S+))\s+\S+/.exec(line);
    if (singleReq) {
      const dep = cleanName(singleReq[1] ?? singleReq[2]);
      if (dep && requires.length < 256) requires.push(dep);
    }
  }

  return { modulePath, requires };
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (c === '"' && !inSingle) inDouble = !inDouble;
    else if (c === "'" && !inDouble) inSingle = !inSingle;
    else if (c === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function unquoteTomlString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

export interface ParsedCargoToml {
  name: string | null;
  libName: string | null;
  libPath: string | null;
  dependencies: string[];
  hasWorkspaceSection: boolean;
}

export function parseCargoToml(text: string): ParsedCargoToml {
  let name: string | null = null;
  let libName: string | null = null;
  let libPath: string | null = null;
  let hasWorkspaceSection = false;
  const deps = new Set<string>();
  let section = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch?.[1]) {
      section = secMatch[1].trim();
      if (section === 'workspace' || section.startsWith('workspace.')) {
        hasWorkspaceSection = true;
      }
      continue;
    }

    if (section === 'package') {
      const kv = /^name\s*=\s*(.+)$/.exec(line);
      if (kv?.[1] && name === null) {
        name = cleanName(unquoteTomlString(kv[1]));
      }
      continue;
    }

    if (section === 'lib') {
      const nameKv = /^name\s*=\s*(.+)$/.exec(line);
      if (nameKv?.[1] && libName === null) {
        libName = cleanName(unquoteTomlString(nameKv[1]));
      }
      const pathKv = /^path\s*=\s*(.+)$/.exec(line);
      if (pathKv?.[1] && libPath === null) {
        libPath = cleanName(unquoteTomlString(pathKv[1]));
      }
      continue;
    }

    const isDepSection =
      section === 'dependencies' ||
      section === 'dev-dependencies' ||
      section === 'build-dependencies' ||
      /^target\.[^.]+\.(?:dev-|build-)?dependencies$/.test(section);

    if (isDepSection && deps.size < 256) {
      const depKv = /^([A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_.-]+)?\s*=\s*(.+)$/.exec(line);
      if (depKv?.[1] && depKv[2]) {
        const key = cleanName(depKv[1]);
        const rhs = depKv[2];
        const renamed = /\bpackage\s*=\s*["']([^"']+)["']/.exec(rhs);
        const actual = cleanName(renamed?.[1]) ?? key;
        if (actual) deps.add(actual);
        if (key && key !== actual) deps.add(key);
      }
    }
  }

  return {
    name,
    libName,
    libPath,
    dependencies: [...deps],
    hasWorkspaceSection,
  };
}

export interface ParsedPyprojectToml {
  name: string | null;
  dependencies: string[];
}

export function parsePyprojectToml(text: string): ParsedPyprojectToml {
  let name: string | null = null;
  const deps = new Set<string>();
  let section = '';
  let inProjectDepsArray = false;

  const addPep508Dep = (spec: string) => {
    const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)/.exec(spec.trim());
    const pkg = cleanName(m?.[1]);
    if (pkg && deps.size < 256) deps.add(pkg);
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (inProjectDepsArray) {
      for (const q of line.matchAll(/["']([^"']+)["']/g)) {
        if (q[1]) addPep508Dep(q[1]);
      }
      if (line.includes(']')) inProjectDepsArray = false;
      continue;
    }

    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch?.[1]) {
      section = secMatch[1].trim();
      continue;
    }

    if (section === 'project' || section === 'tool.poetry') {
      const nameKv = /^name\s*=\s*(.+)$/.exec(line);
      if (nameKv?.[1] && name === null) {
        name = cleanName(unquoteTomlString(nameKv[1]));
        continue;
      }
    }

    if (section === 'project') {
      const depsKv = /^dependencies\s*=\s*\[(.*)$/.exec(line);
      if (depsKv?.[1] !== undefined) {
        const rest = depsKv[1];
        for (const q of rest.matchAll(/["']([^"']+)["']/g)) {
          if (q[1]) addPep508Dep(q[1]);
        }
        if (!rest.includes(']')) inProjectDepsArray = true;
      }
      continue;
    }

    if (
      section === 'tool.poetry.dependencies' ||
      section === 'tool.poetry.group.dev.dependencies'
    ) {
      const kv = /^([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (kv?.[1] && kv[1] !== 'python') {
        const pkg = cleanName(kv[1]);
        if (pkg && deps.size < 256) deps.add(pkg);
      }
    }
  }

  return { name, dependencies: [...deps] };
}

export interface ParsedSwiftTarget {
  name: string;
  dir: string;
  isTest: boolean;
  dependencies: string[];
}

export interface ParsedPackageSwift {
  packageName: string | null;
  targets: ParsedSwiftTarget[];
}

export function parsePackageSwift(text: string, manifestDir: string): ParsedPackageSwift {
  // Strip `//` and `/* ... */` comments while preserving string literals.
  let stripped = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i] as string;
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      stripped += ' ';
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') {
        if (text[j] === '\\') j += 2;
        else j += 1;
      }
      if (j < n) j += 1;
      stripped += text.slice(i, j);
      i = j;
      continue;
    }
    stripped += c;
    i += 1;
  }

  const pkgMatch = /\bPackage\s*\([\s\S]{0,400}?\bname\s*:\s*"([^"]+)"/.exec(stripped);
  const packageName = cleanName(pkgMatch?.[1]);

  const targets: ParsedSwiftTarget[] = [];
  const targetStarter = /\.\s*(target|executableTarget|testTarget)\s*\(/g;
  for (const match of stripped.matchAll(targetStarter)) {
    if (targets.length >= 128) break;
    const kind = match[1];
    const isTest = kind === 'testTarget';
    const openParen = (match.index ?? 0) + match[0].length - 1;
    let depth = 1;
    let j = openParen + 1;
    while (j < stripped.length && depth > 0) {
      const ch = stripped[j];
      if (ch === '"') {
        j += 1;
        while (j < stripped.length && stripped[j] !== '"') {
          if (stripped[j] === '\\') j += 2;
          else j += 1;
        }
      } else if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      j += 1;
    }
    const body = stripped.slice(openParen + 1, j - 1);
    const nameMatch = /(?:^|,|\s)name\s*:\s*"([^"]+)"/.exec(body);
    const targetName = cleanName(nameMatch?.[1]);
    if (!targetName) continue;

    const pathMatch = /(?:^|,|\s)path\s*:\s*"([^"]+)"/.exec(body);
    const customRel = pathMatch?.[1]?.trim();
    const defaultRel = isTest ? `Tests/${targetName}` : `Sources/${targetName}`;
    const rawDir = posix.normalize(posix.join(manifestDir || '.', customRel || defaultRel));
    const dir = rawDir === '.' ? '' : rawDir;
    if (dir.startsWith('..')) continue;

    const dependencies: string[] = [];
    const depsIdx = body.search(/\bdependencies\s*:\s*\[/);
    if (depsIdx >= 0) {
      const bracketOpen = body.indexOf('[', depsIdx);
      if (bracketOpen >= 0) {
        let bDepth = 1;
        let b = bracketOpen + 1;
        while (b < body.length && bDepth > 0) {
          if (body[b] === '"') {
            b += 1;
            while (b < body.length && body[b] !== '"') {
              if (body[b] === '\\') b += 2;
              else b += 1;
            }
          } else if (body[b] === '[') bDepth += 1;
          else if (body[b] === ']') bDepth -= 1;
          b += 1;
        }
        const depsBody = body.slice(bracketOpen + 1, b - 1);
        for (const dm of depsBody.matchAll(
          /(?:\.\s*(?:target|byName)\s*\(\s*name\s*:\s*"([^"]+)"|"([^"]+)")/g,
        )) {
          const depName = cleanName(dm[1] ?? dm[2]);
          if (depName && dependencies.length < 128 && !dependencies.includes(depName)) {
            dependencies.push(depName);
          }
        }
      }
    }

    targets.push({ name: targetName, dir, isTest, dependencies });
  }

  return { packageName, targets };
}
