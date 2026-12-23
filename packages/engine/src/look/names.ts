/**
 * Declaration names for any repository, without Phase 1 facts: a line scan of source files for the
 * declaration forms of common languages (TypeScript and JavaScript, Python, Rust, Go, Swift). Used
 * by `look` to put the place that defines what the question names first, and to say which
 * declaration is just above a text match. A scan, not a parser: it can miss forms and is only a ranking.
 */
import { isTestPath, type LookPath } from '@salidium/views';

export { isTestPath };

import type { OpenSnapshot } from '../repo/snapshot.ts';
import { tokens } from './bm25.ts';

export interface NameDecl {
  path: string;
  line: number;
  name: string;
  kind: string;
  terms: string[];
}

const SOURCE = /\.(?:[cm]?[jt]sx?|py|rs|go|swift)$/;
// `isTestPath` is re-exported from `@salidium/views`.

const FORMS: { kind: (m: RegExpExecArray) => string; re: RegExp }[] = [
  // TypeScript and JavaScript: export const X, function X, class X, interface, type, enum.
  {
    re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/,
    kind: (m) => (m[1] as string).replace('*', ''),
  },
  // Python: def, class, CONSTANT =.
  { re: /^\s*(def|class)\s+([A-Za-z_]\w*)/, kind: (m) => m[1] as string },
  { re: /^()([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/, kind: () => 'const' },
  // Rust.
  {
    re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(fn|struct|enum|trait|const|static|type|mod)\s+([A-Za-z_]\w*)/,
    kind: (m) => m[1] as string,
  },
  // Go.
  {
    re: /^\s*(func|type|const|var)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
    kind: (m) => m[1] as string,
  },
  // Swift.
  {
    re: /^\s*(?:public\s+|private\s+|internal\s+|static\s+)*(func|class|struct|enum|protocol|let|var)\s+([A-Za-z_]\w*)/,
    kind: (m) => m[1] as string,
  },
];

const MAX_LINE = 400;
/** Declarations kept from one file, so a generated table cannot dominate memory or the ranking (auditor 12 F1). */
export const MAX_DECLS_PER_FILE = 5_000;

/** Declaration line scan shared by `NameIndex` and the persistent look store (unit 48, plan B3b). */
export function scanNames(path: string, text: string): NameDecl[] {
  if (!SOURCE.test(path)) return [];
  const list: NameDecl[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (line.length > MAX_LINE) continue;
    if (list.length >= MAX_DECLS_PER_FILE) break;
    for (const form of FORMS) {
      const m = form.re.exec(line);
      if (!m) continue;
      const name = m[2] as string;
      list.push({ path, line: i + 1, name, kind: form.kind(m), terms: [...new Set(tokens(name))] });
      break;
    }
  }
  return list;
}

export class NameIndex {
  private readonly decls: NameDecl[] = [];
  private readonly byPath = new Map<string, NameDecl[]>();
  private readonly df = new Map<string, number>();
  /** Term to indexes in `decls`, so a search scores only names sharing a word with the question. */
  private readonly postings = new Map<string, number[]>();

  private constructor() {}

  static build(snapshot: OpenSnapshot): NameIndex {
    const out = new NameIndex();
    for (const entry of snapshot.manifest.files) {
      if (!SOURCE.test(entry.path)) continue;
      const file = snapshot.read(entry.path);
      if (!file) continue;
      const list = scanNames(entry.path, file.text);
      out.byPath.set(entry.path, list);
      // A loop, not a spread: a spread of a long list overflows the call stack (auditor 12 F1).
      if (!isTestPath(entry.path)) for (const d of list) out.decls.push(d);
    }
    out.decls.forEach((d, i) => {
      for (const t of d.terms) {
        out.df.set(t, (out.df.get(t) ?? 0) + 1);
        const list = out.postings.get(t);
        if (list) list.push(i);
        else out.postings.set(t, [i]);
      }
    });
    return out;
  }

  get size(): number {
    return this.decls.length;
  }

  /** What the index holds, for the warm-memory charge (unit 22f): declarations kept by file, distinct terms, posting entries. */
  get counts(): { decls: number; terms: number; entries: number } {
    let decls = 0;
    for (const list of this.byPath.values()) decls += list.length;
    let entries = 0;
    for (const list of this.postings.values()) entries += list.length;
    return { decls, terms: this.postings.size, entries };
  }

  /**
   * Non-test declarations whose name shares words with the question, best first: the question
   * words a name holds, weighted by rarity and by how much of the name they cover, so
   * `DEFAULT_PORT` ranks above `DEFAULT_OLLAMA_PORT` for "default port".
   */
  search(question: string, k: number): LookPath[] {
    const terms = new Set(tokens(question));
    const n = Math.max(1, this.decls.length);
    const candidates = new Set<number>();
    for (const t of terms) for (const i of this.postings.get(t) ?? []) candidates.add(i);
    return [...candidates]
      .map((i) => this.decls[i] as NameDecl)
      .map((d) => {
        let matched = 0;
        let score = 0;
        for (const t of d.terms) {
          if (!terms.has(t)) continue;
          matched++;
          score += Math.log(1 + n / (this.df.get(t) ?? n));
        }
        return { d, score: matched === 0 ? 0 : score * (matched / d.terms.length), matched };
      })
      .filter((x) => x.matched >= Math.min(2, x.d.terms.length))
      .sort((a, b) => b.score - a.score || a.d.path.localeCompare(b.d.path) || a.d.line - b.d.line)
      .slice(0, k)
      .map(({ d }) => ({
        path: d.path,
        startLine: d.line,
        endLine: d.line,
        why: `${d.kind} ${d.name}`,
      }));
  }

  /** The last declaration at or above a line in the file, if close enough (a label, not a scope). */
  enclosing(path: string, line: number, within = 60): NameDecl | null {
    const list = this.byPath.get(path) ?? [];
    let best: NameDecl | null = null;
    for (const d of list) {
      if (d.line > line) break;
      best = d;
    }
    return best && line - best.line <= within ? best : null;
  }
}
