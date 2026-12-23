/**
 * Tokenizer and BM25, adapted from Salidium Phase 1 `.private/live/poc/src/baselines/baselines.ts`
 * (the stop list, `tokens` and the `Bm25` scoring are unchanged). Added: `search` also returns the
 * query terms each hit matched, so a `look` can say why it points there.
 */
import { splitIdentifier, stem } from '@salidium/views';

const STOP = new Set(
  `a an the of to in on at by for from with and or but if is are was were be been do does did has have had it its this that these those there we you they what which who where why how can could should would will not no so than as into about when while`.split(
    /\s+/,
  ),
);

export function tokens(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9_]+/)) {
    for (const word of splitIdentifier(raw)) {
      if (word.length < 2 || STOP.has(word)) continue;
      out.push(stem(word));
    }
  }
  return out;
}

export interface Hit<T> {
  item: T;
  score: number;
  terms: string[];
}

export interface WeightedTerm {
  term: string;
  weight: number;
}

export interface ExpandedQuery {
  primary: string[];
  expanded: WeightedTerm[];
  /** Only the non-primary supplemental terms, best weight first. */
  supplemental: WeightedTerm[];
}

export interface WeightedSearchOptions<T> {
  exclude?: (item: T) => boolean;
  /** Optional IDF override so a small working-tree delta scores on the full committed corpus scale. */
  idf?: (term: string, localDf: number, localN: number) => number;
}

/**
 * Deterministic, domain-neutral code shorthand and natural-language synonym clusters.
 * Used strictly at lower weight than primary query terms so exact identifiers always win,
 * while natural-language questions without exact symbol names still find relevant code.
 */
const FUZZY_GROUPS: readonly (readonly string[])[] = [
  [
    'auth',
    'authentication',
    'authenticate',
    'authorize',
    'authorization',
    'login',
    'signin',
    'credential',
    'session',
    'jwt',
    'oauth',
    'token',
  ],
  ['cfg', 'conf', 'config', 'configuration', 'setting', 'preference', 'option'],
  ['err', 'error', 'exception', 'failure', 'fault', 'panic', 'crash', 'reject'],
  ['req', 'request', 'route', 'endpoint', 'handler', 'http'],
  ['res', 'resp', 'response', 'reply', 'payload', 'result'],
  ['msg', 'message', 'event', 'notification', 'signal'],
  ['db', 'database', 'sqlite', 'sql', 'storage', 'store', 'persist'],
  ['ws', 'websocket', 'socket', 'realtime'],
  ['sse', 'eventsource', 'stream', 'streaming'],
  ['env', 'environment', 'variable'],
  ['dir', 'directory', 'folder', 'path'],
  ['doc', 'document', 'documentation', 'comment'],
  ['fn', 'func', 'function', 'callback', 'method'],
  ['impl', 'implementation', 'concrete', 'subclass', 'adapter'],
  ['init', 'initialize', 'startup', 'bootstrap', 'setup'],
  ['nav', 'navigation', 'router', 'redirect'],
  ['param', 'parameter', 'argument', 'arg', 'input'],
  ['pkg', 'package', 'module', 'bundle', 'dependency'],
  ['prev', 'previous', 'prior'],
  ['repo', 'repository', 'git', 'snapshot'],
  ['stat', 'stats', 'statistic', 'metric', 'metrics', 'count', 'telemetry'],
  ['sync', 'synchronize', 'refresh', 'reconcile', 'renew', 'rotate'],
  ['tok', 'token', 'bearer', 'jwt', 'refresh'],
  ['tx', 'transaction', 'commit', 'rollback'],
  ['ui', 'component', 'panel', 'overlay', 'render', 'widget', 'card'],
  ['util', 'utility', 'helper'],
  ['val', 'value', 'default', 'literal'],
  ['wt', 'worktree', 'working', 'dirty', 'uncommitted', 'diff'],
  ['cache', 'memo', 'memoize', 'ttl', 'evict', 'lru'],
  ['retry', 'backoff', 'attempt', 'reconnect', 'resilience'],
  ['limit', 'throttle', 'quota', 'budget', 'cap', 'ratelimit', 'bound'],
  ['perm', 'acl', 'rbac', 'permission', 'policy', 'guard', 'confinement', 'sandbox'],
  ['ipc', 'invoke', 'command', 'tauri', 'bridge', 'channel'],
  ['lex', 'bm25', 'lexical', 'search', 'retrieval', 'index'],
  ['pay', 'bill', 'payment', 'billing', 'invoice', 'charge', 'checkout', 'stripe', 'subscription'],
  ['parse', 'parser', 'lexer', 'decode', 'deserialize', 'ast'],
  ['serialize', 'encode', 'marshal', 'format', 'json'],
  ['secret', 'redact', 'redaction', 'mask', 'sanitize', 'keychain'],
  ['diff', 'hunk', 'patch', 'delta', 'uncommitted'],
  ['preview', 'optimistic', 'instant', 'skeleton'],
  ['graph', 'caller', 'callee', 'edge', 'chain', 'dependency', 'link'],
  ['queue', 'worker', 'pool', 'job', 'schedule', 'batch', 'parallel'],
  ['expire', 'expired', 'expiry', 'timeout', 'stale', 'ttl'],
  ['verify', 'validate', 'validation', 'check', 'audit', 'assert'],
];

const FUZZY_NEIGHBORS: ReadonlyMap<string, readonly string[]> = (() => {
  const byStem = new Map<string, Set<string>>();
  for (const group of FUZZY_GROUPS) {
    const stemSet = new Set<string>();
    for (const w of group) {
      for (const s of tokens(w)) {
        stemSet.add(s);
        if (s.length >= 5 && s.endsWith('e')) stemSet.add(s.slice(0, -1));
      }
    }
    const stems = [...stemSet];
    for (const s of stems) {
      let set = byStem.get(s);
      if (!set) {
        set = new Set<string>();
        byStem.set(s, set);
      }
      for (const peer of stems) {
        if (peer !== s) set.add(peer);
      }
    }
  }
  const frozen = new Map<string, readonly string[]>();
  for (const [k, v] of byStem) frozen.set(k, [...v]);
  return frozen;
})();

const MAX_EXPANDED_TERMS = 40;
const MAX_FUZZY_INPUT_CHARS = 2_048;

/**
 * Deterministic identifier-aware query expansion: splits camelCase, snake_case, kebab-case,
 * and path segments, adds adjacent compound joins (e.g. `rate limit` -> `ratelimit`),
 * bridges silent-e verb stems (`sanitiz` <-> `sanitize`, `expir` <-> `expire`),
 * and expands engineering shorthand/natural-language synonyms at strictly lower weight.
 */
export function expandFuzzyTerms(query: string): ExpandedQuery {
  const clipped =
    query.length > MAX_FUZZY_INPUT_CHARS ? query.slice(0, MAX_FUZZY_INPUT_CHARS) : query;
  const primary = [...new Set(tokens(clipped))];
  const weights = new Map<string, number>();
  for (const t of primary) weights.set(t, 1);

  const offer = (term: string, weight: number): void => {
    if (term.length < 2 || STOP.has(term)) return;
    const prev = weights.get(term);
    if (prev !== undefined) {
      if (weight > prev) weights.set(term, weight);
      return;
    }
    if (weights.size >= MAX_EXPANDED_TERMS) return;
    weights.set(term, weight);
  };

  // Path segments and raw sub-identifiers (preserving unstemmed 3+ char parts and compound forms).
  const rawParts: string[] = [];
  for (const raw of clipped.split(/[^A-Za-z0-9_/-]+/)) {
    if (!raw) continue;
    const segments = raw.split(/[/-]+/).filter((s) => s.length > 0);
    for (const seg of segments) {
      const sub = splitIdentifier(seg);
      if (sub.length > 1) {
        const joined = sub.join('');
        if (joined.length >= 4 && joined.length <= 48) offer(stem(joined), 0.7);
      }
      for (const w of sub) {
        if (w.length < 2 || STOP.has(w)) continue;
        rawParts.push(w);
        const s = stem(w);
        if (w.length >= 3 && w !== s) offer(w, 0.72);
      }
    }
  }

  // Adjacent non-stop word bigrams as compound identifiers (e.g., "token refresh" -> "tokenrefresh").
  for (let i = 0; i + 1 < rawParts.length && weights.size < MAX_EXPANDED_TERMS; i++) {
    const a = rawParts[i]!;
    const b = rawParts[i + 1]!;
    if (a === b) continue;
    const comp = `${a}${b}`;
    if (comp.length >= 5 && comp.length <= 40) offer(stem(comp), 0.62);
  }

  // Deterministic shorthand and natural-language synonym expansion (strictly lower weight),
  // round-robin across primary query terms so multi-word questions expand every concept fairly
  // instead of one word filling the entire term budget.
  const perTermPeers: (readonly string[])[] = [];
  for (const t of primary) {
    const lookupKeys = [t];
    if (t.length >= 4 && !t.endsWith('e')) lookupKeys.push(`${t}e`);
    if (t.length >= 5 && t.endsWith('e')) lookupKeys.push(t.slice(0, -1));
    const collected: string[] = [];
    const seenForT = new Set<string>();
    for (const k of lookupKeys) {
      const peers = FUZZY_NEIGHBORS.get(k);
      if (!peers) continue;
      for (const p of peers) {
        if (!seenForT.has(p)) {
          seenForT.add(p);
          collected.push(p);
        }
      }
    }
    if (collected.length > 0) perTermPeers.push(collected);
  }
  const maxRound = perTermPeers.reduce((m, l) => Math.max(m, l.length), 0);
  for (let round = 0; round < maxRound && weights.size < MAX_EXPANDED_TERMS; round++) {
    for (const peers of perTermPeers) {
      if (weights.size >= MAX_EXPANDED_TERMS) break;
      const p = peers[round];
      if (p) offer(p, 0.42);
    }
  }

  const expanded: WeightedTerm[] = [];
  const supplemental: WeightedTerm[] = [];
  const primarySet = new Set(primary);
  for (const [term, weight] of weights) {
    expanded.push({ term, weight });
    if (!primarySet.has(term)) supplemental.push({ term, weight });
  }
  return { primary, expanded, supplemental };
}

export class Bm25<T> {
  private readonly docs: { item: T; tf: Map<string, number>; length: number }[] = [];
  private readonly df = new Map<string, number>();
  private readonly postings = new Map<string, number[]>();
  private avg = 0;
  private entries = 0;

  get size(): number {
    return this.docs.length;
  }

  /** Read-only document frequency of one term in this index (never mutates). */
  docFreq(term: string): number {
    return this.df.get(term) ?? 0;
  }

  /** What the index holds, for the warm-memory charge (unit 22f): documents, term entries across documents, distinct terms. */
  get counts(): { docs: number; entries: number; terms: number } {
    return { docs: this.docs.length, entries: this.entries, terms: this.df.size };
  }

  add(item: T, text: string): void {
    const tf = new Map<string, number>();
    const toks = tokens(text);
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    const index = this.docs.length;
    this.docs.push({ item, tf, length: toks.length });
    this.entries += tf.size;
    for (const t of tf.keys()) {
      this.df.set(t, (this.df.get(t) ?? 0) + 1);
      const list = this.postings.get(t);
      if (list) list.push(index);
      else this.postings.set(t, [index]);
    }
  }

  finish(): void {
    this.avg = this.docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, this.docs.length);
  }

  search(query: string, k: number): Hit<T>[] {
    const scores = new Map<number, number>();
    const matched = new Map<number, string[]>();
    const n = this.docs.length;
    for (const term of new Set(tokens(query))) {
      const df = this.df.get(term);
      if (!df) continue;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const index of this.postings.get(term) ?? []) {
        const doc = this.docs[index] as { tf: Map<string, number>; length: number };
        const tf = doc.tf.get(term) ?? 0;
        const value = (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / this.avg));
        scores.set(index, (scores.get(index) ?? 0) + value);
        matched.set(index, [...(matched.get(index) ?? []), term]);
      }
    }
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, k)
      .map(([index, score]) => ({
        item: (this.docs[index] as { item: T }).item,
        score,
        terms: matched.get(index) ?? [],
      }));
  }

  /**
   * Read-only weighted BM25 search with optional item exclusion and corpus-IDF alignment.
   * Never mutates the underlying committed index.
   */
  searchWeighted(
    terms: readonly WeightedTerm[],
    k: number,
    options: WeightedSearchOptions<T> = {},
  ): Hit<T>[] {
    if (k <= 0 || this.docs.length === 0 || terms.length === 0) return [];
    const scores = new Map<number, number>();
    const matched = new Map<number, string[]>();
    const n = this.docs.length;
    const avg = Math.max(1, this.avg);
    const exclude = options.exclude;
    const seen = new Set<string>();
    for (const { term, weight } of terms) {
      if (weight <= 0 || seen.has(term)) continue;
      seen.add(term);
      const df = this.df.get(term);
      if (!df) continue;
      const idf = options.idf
        ? options.idf(term, df, n)
        : Math.log(1 + (n - df + 0.5) / (df + 0.5));
      if (idf <= 0) continue;
      for (const index of this.postings.get(term) ?? []) {
        const doc = this.docs[index] as { item: T; tf: Map<string, number>; length: number };
        if (exclude && exclude(doc.item)) continue;
        const tf = doc.tf.get(term) ?? 0;
        if (tf <= 0) continue;
        const value = (idf * weight * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length) / avg));
        scores.set(index, (scores.get(index) ?? 0) + value);
        const list = matched.get(index);
        if (list) list.push(term);
        else matched.set(index, [term]);
      }
    }
    return [...scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, k)
      .map(([index, score]) => ({
        item: (this.docs[index] as { item: T }).item,
        score,
        terms: matched.get(index) ?? [],
      }));
  }
}
