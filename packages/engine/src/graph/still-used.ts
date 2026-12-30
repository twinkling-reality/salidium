/**
 * What a change took away and other files still use: a deleted file that is still imported, and a
 * name that a file no longer gives out. The callers of a removed function cannot be asked of the
 * index after the change, because the function is not in it any more.
 */
import { posix } from 'node:path';
import { langOf } from '@salidium/views';
import type { ImportSpec, Target } from '../links/import-map.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { type FileScan, scanFile } from '../symbols/scan.ts';
import { type Importers, type ImportUse, importersIn } from './importers.ts';
import { inPlace, wordsOf } from './uses.ts';

export interface StillUsed {
  /** The name that is gone; the path of the file when the whole file is. */
  name: string;
  path: string;
  uses: ImportUse[];
}

/** How many names are kept. As many as this can be more. */
export const MAX_NAMES = 200;
/** For one name. High enough that the number of them is right in all but the largest repositories. */
const MAX_USES = 2_000;
const MAX_FOLLOWED = 500;

/** Exports that this cannot read name by name. */
const DYNAMIC_JS =
  /\bexport\s+(?:const|let|var)\s*[{[]|\bexports\s*\[|\bexports\s*=\s*\{[^}]*\.\.\.|\bObject\.(?:assign|defineProperty|defineProperties)\s*\(\s*(?:module\.)?exports\b/;

/** Whether a script has a default export; in CommonJS there is always one. */
const DEFAULT_JS =
  /\bexport\s+default\b|\bexport\s*=|\bas\s+default\b|\bmodule\.exports\b|\bexports\./;
/** `export default { ...pay }` can hold any name. */
const OPEN_DEFAULT = /\bexport\s+default\s*\{[^}]*\.\.\./;

export function stillUsed(
  before: OpenSnapshot,
  after: OpenSnapshot,
  changed: readonly { path: string; status: string }[],
): StillUsed[] {
  const deleted = changed.filter((c) => c.status === 'deleted').map((c) => c.path);
  const scans = new Map<string, FileScan | null>();
  const text = (path: string): string => after.read(path)?.text ?? '';
  const scan = (path: string): FileScan | null => {
    let known = scans.get(path);
    if (known === undefined) {
      known = scanFile(path, text(path));
      scans.set(path, known);
    }
    return known;
  };
  let importers: Importers | null = null;
  const loads = (): Importers => {
    importers ??= importersIn(after, deleted);
    return importers;
  };
  const beside = (path: string): string[] => {
    const dir = posix.dirname(path);
    return after.manifest.files
      .map((f) => f.path)
      .filter((p) => p !== path && p.endsWith('.go') && posix.dirname(p) === dir);
  };

  const anyName = new Map<string, boolean>();
  /** Whether a file can give out names that are not written in it. */
  const givesAny = (file: FileScan, path: string): boolean => {
    let any = anyName.get(path);
    if (any === undefined) {
      any =
        (file.lang === 'js' && DYNAMIC_JS.test(text(path))) ||
        (file.lang === 'py' && text(path).includes('def __getattr__'));
      anyName.set(path, any);
    }
    return any;
  };

  /** Whether a file still gives out a name, itself or through a file that it hands on. */
  const gives = (path: string, name: string, seen = new Set<string>()): boolean => {
    if (seen.has(path)) return false;
    seen.add(path);
    const file = scan(path);
    if (file === null || seen.size > 40) return true;
    if (namesOf(file).has(name)) return true;
    if (givesAny(file, path)) return true;
    const all = [
      ...file.reexports.filter((r) => r.names === null).map((r) => r.from),
      ...file.imports.filter((m) => m.local === '*').map((m) => m.from),
    ];
    return all.some((from) => {
      const to = loads().resolve(path, specOf(file, from, 1));
      return typeof to !== 'object' || gives(to.to, name, seen);
    });
  };

  const out = new Map<string, StillUsed>();
  const add = (name: string, path: string, use: ImportUse): void => {
    const key = `${path}\0${name}`;
    const known = out.get(key);
    if (!known) {
      if (out.size < MAX_NAMES) out.set(key, { name, path, uses: [use] });
    } else if (known.uses.length < MAX_USES && !known.uses.some((u) => u.path === use.path))
      known.uses.push(use);
  };

  for (const path of deleted) for (const use of loads().into.get(path) ?? []) add(path, path, use);

  for (const { path, status } of changed) {
    if (status !== 'modified' || langOf(path) === null) continue;
    const old = scanFile(path, before.read(path)?.text ?? '');
    const now = scan(path);
    if (!old || !now || !['js', 'py', 'go', 'rust'].includes(old.lang)) continue;
    const gone = new Set([...namesOf(old)].filter((n) => !namesOf(now).has(n) && !gives(path, n)));
    if (old.lang === 'go')
      for (const p of beside(path)) for (const n of namesOf(scan(p))) gone.delete(n);
    /** What the default object held: `export default { total }`. */
    const inside = new Map<string, Map<string, string>>();
    if (old.lang === 'js') {
      const [was, is] = [before.read(path)?.text ?? '', text(path)];
      const [first, last] = [wordsOf(was), wordsOf(is)];
      for (const n of first.given.keys())
        if (n !== 'default' && !last.given.has(n) && !namesOf(now).has(n) && !gives(path, n))
          gone.add(n);
      if (DEFAULT_JS.test(was) && !DEFAULT_JS.test(is)) gone.add('default');
      const keys = [...first.inDefault.keys()].filter((key) => !last.inDefault.has(key));
      if (keys.length > 0 && !OPEN_DEFAULT.test(is))
        inside.set('default', new Map(keys.map((key) => [key, key])));
    }
    if (gone.size + inside.size === 0) continue;

    // The files that take one of the names, also through files that hand it on.
    const queue: Gone[] = [{ path, names: new Map([...gone].map((n) => [n, n])), inside }];
    const seen = new Set<string>([path]);
    for (let q = 0; q < queue.length && q < MAX_FOLLOWED; q++) {
      const from = queue[q] as (typeof queue)[number];
      for (const use of loads().into.get(from.path) ?? []) {
        if (use.path === path) continue;
        const user = scan(use.path);
        if (user === null) {
          // A Vue file, for one: it loads the file, so the word is the name.
          for (const [n, first] of from.names) {
            if (n === 'default') {
              // `import Button from './Button'`: the default has another name here.
              const line = text(use.path).split('\n')[use.line - 1] ?? '';
              if (/\bimport\s+(?!type\b)[\w$]/.test(line)) add(first, path, use);
              continue;
            }
            const at = new RegExp(`(?<![\\w$])${n.replace(/\$/g, '\\$')}(?![\\w$])`).exec(
              text(use.path),
            );
            if (at)
              add(first, path, {
                path: use.path,
                line: text(use.path).slice(0, at.index).split('\n').length,
              });
          }
          continue;
        }
        const on = new Map<string, string>();
        const inside = new Map(
          user.imports
            .filter((m) => m.reexport && m.imported === '*' && user.lang === 'js')
            .filter((m) => leadsTo(loads().resolve(use.path, specOf(user, m.from, 1)), from.path))
            .map((m) => [m.local, from.names]),
        );
        for (const [first, line] of takenFrom(user, text(use.path), from, loads().resolve, inside))
          add(first, path, { path: use.path, line });
        for (const re of user.reexports) {
          if (!leadsTo(loads().resolve(use.path, specOf(user, re.from, use.line)), from.path))
            continue;
          for (const [out, names] of from.inside)
            for (const [exported, imported] of re.names ?? (out === 'default' ? [] : [[out, out]]))
              if (imported === out) inside.set(exported, names);
          for (const [n, first] of from.names) {
            if (re.names === null) {
              if (n !== 'default' && !gives(use.path, n)) on.set(n, first);
              continue;
            }
            for (const [exported, imported] of re.names)
              if (imported === n) {
                on.set(exported, first);
                add(first, path, use);
              }
          }
        }
        if (on.size + inside.size > 0 && !seen.has(use.path)) {
          seen.add(use.path);
          queue.push({ path: use.path, names: on, inside });
        }
      }
    }
    if (old.lang === 'go')
      for (const p of beside(path)) {
        const user = scan(p);
        for (const c of [
          ...(user?.calls ?? []).filter((c) => c.qual === 'none'),
          ...(user?.refs ?? []).filter((r) => !r.member),
        ])
          if (gone.has(c.name)) add(c.name, path, { path: p, line: c.line });
      }
  }
  return [...out.values()].map((s) => ({
    ...s,
    uses: s.uses.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line),
  }));
}

const namesByFile = new WeakMap<FileScan, ReadonlySet<string>>();
/** The names a file gives out, itself or from a file it names. Each name of a file asks for them. */
function namesOf(file: FileScan | null): ReadonlySet<string> {
  const known = file ? namesByFile.get(file) : undefined;
  if (known) return known;
  const names = new Set<string>();
  if (!file) return names;
  namesByFile.set(file, names);
  for (const d of file.decls) if (d.container === null && !d.local && d.exported) names.add(d.name);
  for (const r of file.reexports) for (const n of r.names?.keys() ?? []) names.add(n);
  for (const m of file.imports)
    if (m.reexport || (file.lang === 'py' && !m.local.startsWith('_'))) names.add(m.local);
  names.delete('*');
  return names;
}

const leadsTo = (target: Target, path: string): boolean =>
  typeof target === 'object' &&
  (target.to === path ||
    // A Go import names the folder.
    (path.endsWith('.go') && posix.dirname(target.to) === posix.dirname(path)));

/** An import as the index keeps it, as the resolver takes it. */
function specOf(file: FileScan, from: string, line: number, name?: string): ImportSpec {
  if (file.lang === 'rust')
    return { kind: 'rs-use', line, spec: name === undefined ? from : `${from}::${name}` };
  if (file.lang === 'py')
    return { kind: 'py', line, spec: from, ...(name === undefined ? {} : { name }) };
  return { kind: file.lang === 'go' ? 'go' : 'js', line, spec: from };
}

/** Names that a file gave out before the change, each with the one that it was in the changed file. */
interface Gone {
  path: string;
  names: ReadonlyMap<string, string>;
  /** The ones that it gives out in something with a name: `export * as pay from './pay'`. */
  inside: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/** Which of the names that are gone a file takes, by their name in the changed file, each with the first line. */
function takenFrom(
  user: FileScan,
  text: string,
  gone: Gone,
  resolve: Importers['resolve'],
  /** Takes what the file hands on: `import * as pay from './pay'; export { pay }`. */
  on: Map<string, ReadonlyMap<string, string>>,
): Map<string, number> {
  const { path, names } = gone;
  const found = new Map<string, number>();
  const take = (first: string | undefined, line: number): void => {
    if (first === undefined) return;
    const known = found.get(first);
    if (known === undefined || line < known) found.set(first, line);
  };
  /** What the file calls something that held names: `pay` in `pay.total()`. */
  const whole = new Map<string, ReadonlyMap<string, string>>();
  const hold = (local: string): void => {
    whole.set(local, names);
    for (const [out, inside] of gone.inside) whole.set(`${local}.${out}`, inside);
  };
  for (const m of user.imports) {
    const some = m.imported !== '*' ? m.imported : undefined;
    if (!leadsTo(resolve(user.path, specOf(user, m.from, m.line, some)), path)) continue;
    const inside = some === undefined ? undefined : gone.inside.get(some);
    if (inside) whole.set(m.local, inside);
    if (some === undefined) {
      hold(m.local);
      // Python: `import shop.pay` is used as `shop.pay.total()`.
      if (user.lang !== 'js') hold(m.from.slice(m.from.lastIndexOf('.') + 1));
    } else if (names.has(some)) take(names.get(some), m.line);
    else if (user.lang === 'py' || user.lang === 'rust') hold(m.local);
  }
  if (user.lang === 'js') {
    const words = wordsOf(text);
    for (const spec of words.inPlace)
      if (leadsTo(resolve(user.path, specOf(user, spec, 1)), path)) hold(inPlace(spec));
    for (const [out, from] of words.given) {
      const inside = whole.get(from);
      if (inside) on.set(out, inside);
    }
    for (const [of, inside] of whole)
      for (const [name, first] of inside)
        for (const m of words.members.get(name) ?? []) if (m.of === of) take(first, m.line);
    return found;
  }
  for (const c of user.calls) {
    if (!names.has(c.name) || c.receiver === null) continue;
    if (
      whole.has(c.receiver) ||
      (user.lang === 'rust' &&
        c.receiver.includes('::') &&
        leadsTo(resolve(user.path, specOf(user, c.receiver, c.line)), path))
    )
      take(names.get(c.name), c.line);
  }
  if (whole.size > 0)
    for (const r of user.refs) if (r.member && names.has(r.name)) take(names.get(r.name), r.line);
  return found;
}
