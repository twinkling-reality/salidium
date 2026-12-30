/**
 * Rust needs no `use` to reach a module: `crate::pay::total(1)`, `super::pay::LIMIT`, or `shop::total(1)` in a
 * test of the crate `shop`. These paths, as they stand in the code.
 */
import { lex, T, tok } from '@salidium/views';

export interface RustPath {
  line: number;
  /** `['crate', 'pay', 'total']`: in a module written inside the file, `super` is turned into what it is for the file. */
  segs: string[];
}

const MAX_PATHS = 20_000;
/** Names that lead out of the repository, or to nothing that stands in another file. */
const NO_MODULE = /^(?:std|core|alloc|Self|[A-Z]\w*)$/;

export function rustPathsIn(text: string): RustPath[] {
  const out: RustPath[] = [];
  if (!text.includes('::')) return out;
  const t = lex(text, 'rust');
  const at = (i: number): string =>
    i >= 0 && i < t.n && t.kind[i] !== T.Str && t.kind[i] !== T.Tpl ? tok(t, i) : '';
  /** The names that a `use` brings in stand for something else than a module beside the file. */
  const taken = new Set<string>();
  /** How deep the braces were where each module inside the file began. */
  const modules: number[] = [];
  let depth = 0;
  for (let i = 0; i < t.n; i++) {
    const w = at(i);
    if (w === '{') {
      depth++;
      if (t.kind[i - 1] === T.Ident && at(i - 2) === 'mod') modules.push(depth);
    } else if (w === '}') {
      if (modules.at(-1) === depth) modules.pop();
      depth--;
    } else if (w === 'use' && (t.bol[i] || at(i - 1) !== '.')) {
      for (; i < t.n && at(i) !== ';'; i++) if (t.kind[i] === T.Ident) taken.add(at(i));
    } else if (t.kind[i] === T.Ident && at(i + 1) === '::' && !['::', '.'].includes(at(i - 1))) {
      const line = t.line[i] as number;
      let segs = [w];
      for (; at(i + 1) === '::' && t.kind[i + 2] === T.Ident; i += 2) segs.push(at(i + 2));
      if (NO_MODULE.test(w) || segs.length < 2) continue;
      const inner = Math.min(
        modules.length,
        segs.findIndex((s) => s !== 'super'),
      );
      if (inner > 0) {
        segs = segs.slice(inner);
        if (segs[0] !== 'super') segs.unshift('self');
      }
      if (out.length < MAX_PATHS) out.push({ line, segs });
    }
  }
  const ROOTS = ['crate', 'super', 'self'];
  return out.filter((p) => ROOTS.includes(p.segs[0] as string) || !taken.has(p.segs[0] as string));
}
