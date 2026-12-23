/**
 * Pure text helpers shared by lexical tokenization, rendering, and view checking.
 * Zero Node dependencies so both browser and Node surfaces can share identical normalization.
 */

export function normalizeWs(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function collapse(text: string, max: number): string {
  const single = normalizeWs(text);
  return single.length <= max ? single : `${single.slice(0, max - 1)}...`;
}

/** Splits an identifier into lower-case words: `buildEvidence` and `MAX_OUTPUT_BYTES` alike. */
export function splitIdentifier(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.toLowerCase());
}

export function humanize(name: string): string {
  return name
    .split('.')
    .map((segment) => splitIdentifier(segment).join(' '))
    .filter((segment) => segment.length > 0)
    .join(', ');
}

/** A light deterministic stemmer for joining plural and verb forms without corpus bias. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length <= 4) return w;
  const rules: [RegExp, string][] = [
    [/ies$/, 'y'],
    [/(ss)$/, '$1'],
    [/([^s])s$/, '$1'],
    [/ations?$/, ''],
    [/ing$/, ''],
    [/ed$/, ''],
    [/ers?$/, ''],
    [/ions?$/, ''],
  ];
  for (const [pattern, replacement] of rules) {
    const next = w.replace(pattern, replacement);
    if (next !== w && next.length >= 3) {
      w = next;
      if (pattern.source !== '([^s])s$' && pattern.source !== 'ies$') break;
    }
  }
  return w;
}

export function firstSentence(text: string, max = 280): string {
  const flat = normalizeWs(text);
  const match = /^(.*?[.!?])(\s|$)/.exec(flat);
  const sentence = match ? (match[1] as string) : flat;
  return sentence.length <= max ? sentence : `${sentence.slice(0, max - 1)}...`;
}
