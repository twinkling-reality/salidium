/**
 * Deployment addresses (crossrepo unit 5): what Kubernetes manifests and Compose files say about
 * the services they run. A line reader for the small part of YAML these files use, never a YAML
 * parser: it reads a workload's name, the environment variables it sets and their values, and the
 * names of the services it exposes. Three endpoint shapes, all kind `name`:
 *
 * - `env:X` provide, `group` the workload's name: this deployment sets X for that workload.
 * - `address:host` use: a value that is an in-cluster address (`cartservice:7070`, `http://api:80/x`,
 *   `cartservice.default.svc.cluster.local`), from the line of the value.
 * - `address:host` provide, `group` `service`: a Kubernetes Service or a Compose service named host.
 *
 * Resolution (`resolve.ts`, deployment pass) joins them to the code: a variable read in a source to
 * the manifest that sets it for a workload of that source's name, and an address to the place the
 * source of that name serves. Every match is a string match: `matched` at most.
 */
import { LINE_BREAK } from './manifests.ts';
import type { Endpoint } from './types.ts';

const WORKLOADS = new Set([
  'Deployment',
  'StatefulSet',
  'DaemonSet',
  'Job',
  'CronJob',
  'Pod',
  'ReplicaSet',
]);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NOT_HOSTS = new Set(['localhost', 'true', 'false', 'yes', 'no', 'null', 'none', 'on', 'off']);
/** Variables whose value is read as an address even without a port or a scheme. */
const ADDRESS_VAR = /(_ADDR|_ADDRESS|_HOST|_URL|_URI|_ENDPOINT|_SERVICE)$/;
/** Lines one file may hold for this reader (a manifest is short; a 1 MB YAML is data). */
export const MAX_MANIFEST_LINES = 20_000;

const ENV_TEMPLATE_BASES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  'env.example',
  'env.sample',
  'env.template',
]);
const ENV_TOML_BASES = new Set([
  'wrangler.toml',
  'fly.toml',
  'railway.toml',
  'mise.toml',
  'config.example.toml',
  'config.sample.toml',
]);
const SENSITIVE_ENV_DIRS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  'secret',
  'secrets',
  'private',
]);
const UPPER_ENV_KEY = /^[A-Z][A-Z0-9_]{1,127}$/;
const MAX_LINE_SCAN_CHARS = 4_096;

/**
 * True ONLY for explicitly safe env template files (`.env.example`, `env.sample`, etc.) and config
 * manifests (`wrangler.toml`, `fly.toml`) where only variable key names are declared. Strictly
 * rejects `.env`, `.env.local`, `.env.production`, and any file inside secret/private directories.
 */
export function isEnvConfigPath(path: string): boolean {
  const segs = path.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  for (let i = 0; i < segs.length - 1; i++) {
    if (SENSITIVE_ENV_DIRS.has((segs[i] as string).toLowerCase())) return false;
  }
  const base = (segs[segs.length - 1] as string).toLowerCase();
  if (base === '.env' || (base.startsWith('.env.') && !ENV_TEMPLATE_BASES.has(base))) return false;
  return ENV_TEMPLATE_BASES.has(base) || ENV_TOML_BASES.has(base);
}

/**
 * Linear-time, ReDoS-proof key-only scanner for safe env template files and TOML `[env]`/`[vars]`
 * sections. NEVER slices, inspects, stores, or emits any value after `=`.
 */
export function scanEnvConfig(path: string, text: string): Omit<Endpoint, 'path'>[] {
  if (!isEnvConfigPath(path)) return [];
  const base = (path.split('/').pop() ?? '').toLowerCase();
  const isToml = ENV_TOML_BASES.has(base);
  const out: Omit<Endpoint, 'path'>[] = [];
  let inTomlEnvSection = false;
  let pos = 0;
  let lineNo = 0;
  const n = text.length;
  while (pos < n && lineNo < MAX_MANIFEST_LINES) {
    lineNo++;
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = n;
    // Read at most the leading 256 bytes of a line (key name only, NEVER the value after `=`).
    const headEnd = Math.min(nl, pos + 256);
    let start = pos;
    while (start < headEnd && (text.charCodeAt(start) === 32 || text.charCodeAt(start) === 9))
      start++;
    if (start < headEnd && text.charCodeAt(start) !== 35) {
      let end = headEnd;
      if (end > start && text.charCodeAt(end - 1) === 13) end--;
      const head = text.slice(start, end);
      if (isToml && head.startsWith('[')) {
        const close = head.indexOf(']');
        if (close > 1) {
          const sec = head.slice(1, close).trim().toLowerCase();
          inTomlEnvSection =
            sec === 'env' ||
            sec === 'vars' ||
            sec.endsWith('.env') ||
            sec.endsWith('.vars') ||
            sec.startsWith('env.');
        } else {
          inTomlEnvSection = false;
        }
      } else if (!isToml || inTomlEnvSection) {
        const eq = head.indexOf('=');
        if (eq > 0) {
          let keyPart = head.slice(0, eq).trim();
          if (!isToml && (keyPart.startsWith('export ') || keyPart.startsWith('export\t'))) {
            keyPart = keyPart.slice(7).trim();
          }
          if (UPPER_ENV_KEY.test(keyPart)) {
            out.push({
              kind: 'name',
              role: 'provide',
              key: `env:${keyPart}`,
              line: lineNo,
              text: keyPart,
              group: 'env-template',
            });
          }
        }
      }
    }
    pos = nl + 1;
  }
  return out;
}

/** Is this path a file the reader looks at: any `.yaml` or `.yml` (the text decides), never CI or chart values. */
export function isDeployPath(path: string): boolean {
  if (!/\.ya?ml$/i.test(path)) return false;
  if (/(^|\/)\.(github|gitlab|circleci)\//.test(path) || /(^|\/)\.gitlab-ci\.ya?ml$/.test(path))
    return false;
  return true;
}

function isCompose(path: string): boolean {
  return /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i.test(path);
}

/** The host an address value names, when it is an in-cluster name; null for anything else. */
export function addressHost(raw: string, varName: string): string | null {
  let v = raw.trim();
  if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1).trim();
  if (v.length === 0 || v.length > 300 || /[\s{}$`]/.test(v)) return null;
  let rest = v;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme) rest = rest.slice(scheme[0].length);
  rest = rest.replace(/^[^@/]*@/, '');
  const host = /^([^/:?#]+)(?::(\d{1,5}))?(?:[/?#].*)?$/.exec(rest);
  if (!host) return null;
  const name = (host[1] as string).toLowerCase();
  const port = host[2];
  if (!scheme && port === undefined && !ADDRESS_VAR.test(varName)) return null;
  const labels = name.split('.');
  // `svc.namespace.svc.cluster.local` and `svc.namespace` name the first label; any other dotted name is outside.
  if (
    labels.length > 1 &&
    !(
      labels.length === 2 ||
      (labels[2] === 'svc' &&
        (labels.length === 3 || labels.slice(3).join('.') === 'cluster.local'))
    )
  )
    return null;
  const first = labels[0] as string;
  if (!DNS_LABEL.test(first) || NOT_HOSTS.has(first) || /^\d+$/.test(first)) return null;
  if (labels.length === 2 && !DNS_LABEL.test(labels[1] as string)) return null;
  return first;
}

const indentOf = (line: string): number => line.length - line.trimStart().length;
const unquote = (s: string): string => {
  const t = s.trim();
  // A comment after a space ends the value; found by one linear search (no backtracking pattern).
  const hash = t.search(/\s#/);
  const v = (hash >= 0 ? t.slice(0, hash) : t).trim();
  return /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v;
};

/**
 * Endpoints of one YAML file, or none when it is neither Kubernetes nor Compose. Linear in its lines
 * (each block is read once), at most `MAX_MANIFEST_LINES`.
 */
export function scanDeploy(path: string, text: string): Omit<Endpoint, 'path'>[] {
  const lines = text.split(LINE_BREAK, MAX_MANIFEST_LINES + 1);
  if (lines.length > MAX_MANIFEST_LINES) return [];
  return isCompose(path) ? scanCompose(lines) : scanKubernetes(lines);
}

function scanKubernetes(lines: string[]): Omit<Endpoint, 'path'>[] {
  const out: Omit<Endpoint, 'path'>[] = [];
  let start = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i === lines.length || /^---\s*$/.test(lines[i] as string)) {
      scanDocument(lines, start, i, out);
      start = i + 1;
    }
  }
  return out;
}

/** One Kubernetes document, lines [from, to). */
function scanDocument(
  lines: string[],
  from: number,
  to: number,
  out: Omit<Endpoint, 'path'>[],
): void {
  let kind: string | null = null;
  let api = false;
  let name: string | null = null;
  let nameLine = 0;
  for (let i = from; i < to; i++) {
    const l = lines[i] as string;
    if (l.length > MAX_LINE_SCAN_CHARS) continue;
    const k = /^kind:\s*([A-Za-z]+)\s*$/.exec(l);
    if (k) kind = k[1] as string;
    if (/^apiVersion:\s*\S/.test(l)) api = true;
    if (/^metadata:\s*$/.test(l)) {
      // `name` at the indentation of metadata's first child.
      let child = -1;
      for (
        let j = i + 1;
        j < to && ((lines[j] as string).trim() === '' || indentOf(lines[j] as string) > 0);
        j++
      ) {
        const lj = lines[j] as string;
        if (lj.trim() === '' || lj.trimStart().startsWith('#')) continue;
        if (child < 0) child = indentOf(lj);
        if (indentOf(lj) !== child) continue;
        const n = /^\s+name:\s*(\S+)\s*$/.exec(lj);
        if (n) {
          name = unquote(n[1] as string);
          nameLine = j + 1;
          break;
        }
      }
    }
  }
  if (!api || kind === null || name === null || !DNS_LABEL.test(name)) return;
  if (kind === 'Service') {
    out.push({
      kind: 'name',
      role: 'provide',
      key: `address:${name}`,
      line: nameLine,
      text: name,
      group: 'service',
    });
    return;
  }
  if (!WORKLOADS.has(kind)) return;
  // `env:` blocks of the workload's containers: list entries `- name: X` with a `value:` below.
  for (let i = from; i < to; i++) {
    const l = lines[i] as string;
    if (l.length > MAX_LINE_SCAN_CHARS || !/^\s*env:\s*$/.test(l)) continue;
    const envIndent = indentOf(l);
    let j = i + 1;
    for (; j < to; j++) {
      const e = lines[j] as string;
      if (e.length > MAX_LINE_SCAN_CHARS) continue;
      if (e.trim() === '' || e.trimStart().startsWith('#')) continue;
      const ind = indentOf(e);
      if (ind < envIndent || (ind === envIndent && !e.trimStart().startsWith('- '))) break;
      const entry = /^(\s*)- name:\s*(\S+)\s*$/.exec(e);
      if (!entry) continue;
      const varName = unquote(entry[2] as string);
      if (!ENV_NAME.test(varName)) continue;
      out.push({
        kind: 'name',
        role: 'provide',
        key: `env:${varName}`,
        line: j + 1,
        text: varName,
        group: name,
      });
      const dash = (entry[1] as string).length;
      for (let v = j + 1; v < to && v <= j + 4; v++) {
        const vl = lines[v] as string;
        if (vl.length > MAX_LINE_SCAN_CHARS) break;
        if (indentOf(vl) <= dash) break;
        const value = /^\s*value:\s*(.+)$/.exec(vl);
        if (!value) continue;
        const host = addressHost(unquote(value[1] as string), varName);
        if (host !== null)
          out.push({ kind: 'name', role: 'use', key: `address:${host}`, line: v + 1, text: host });
        break;
      }
    }
    i = j - 1;
  }
}

function scanCompose(lines: string[]): Omit<Endpoint, 'path'>[] {
  const out: Omit<Endpoint, 'path'>[] = [];
  let inServices = false;
  let service: string | null = null;
  let serviceIndent = -1;
  let envIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] as string;
    if (l.length > MAX_LINE_SCAN_CHARS) continue;
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    const ind = indentOf(l);
    if (ind === 0) {
      inServices = /^services:\s*$/.test(l);
      service = null;
      serviceIndent = -1;
      envIndent = -1;
      continue;
    }
    if (!inServices) continue;
    if (serviceIndent < 0 || ind <= serviceIndent) {
      const s = /^(\s+)([A-Za-z0-9][\w.-]{0,62}):\s*$/.exec(l);
      if (s && (serviceIndent < 0 || ind === serviceIndent)) {
        serviceIndent = ind;
        service = (s[2] as string).toLowerCase();
        envIndent = -1;
        if (DNS_LABEL.test(service))
          out.push({
            kind: 'name',
            role: 'provide',
            key: `address:${service}`,
            line: i + 1,
            text: service,
            group: 'service',
          });
        else service = null;
        continue;
      }
    }
    if (service === null) continue;
    if (envIndent >= 0 && ind <= envIndent) envIndent = -1;
    if (/^\s+environment:\s*$/.test(l)) {
      envIndent = ind;
      continue;
    }
    if (envIndent < 0) continue;
    // `KEY: value` or `- KEY=value`. Only the key is matched by a pattern (anchored, no group after it
    // can retry); the value is the rest of the line, its end trimmed by one pass (auditor-4 unit 5 F3:
    // a lazy value before `\s*$` was retried from every space of a run).
    const m = /^\s+(?:-\s*(["']?)([A-Za-z_][A-Za-z0-9_]*)=|([A-Za-z_][A-Za-z0-9_]*):(?:\s|$))/.exec(
      l,
    );
    if (!m) continue;
    const varName = (m[2] ?? m[3]) as string;
    let value = l.slice(m[0].length).trimEnd();
    if (m[1]) {
      // A quoted entry ends at its first closing quote; a comment may follow it, quotes and all
      // (auditor-4 stack note 2, unit 9 note 2).
      const close = value.indexOf(m[1]);
      if (close >= 0) value = value.slice(0, close);
    }
    if (!ENV_NAME.test(varName)) continue;
    out.push({
      kind: 'name',
      role: 'provide',
      key: `env:${varName}`,
      line: i + 1,
      text: varName,
      group: service,
    });
    const host = addressHost(unquote(value), varName);
    if (host !== null)
      out.push({ kind: 'name', role: 'use', key: `address:${host}`, line: i + 1, text: host });
  }
  return out;
}
