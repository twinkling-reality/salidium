import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createRedactor } from '@salidium/core';
import {
  CanonicalTimestampSchema,
  type Hunk,
  type PlanItem,
  ProviderTimestampSchema,
} from '@salidium/protocol';

/**
 * Normalizes a provider timestamp at the adapter boundary.
 *
 * Providers may use any RFC 3339 precision and an explicit numeric offset. JavaScript's
 * `Date.parse` accepts many locale-dependent strings too, so the shape is checked before it is
 * parsed; a bare local time must never silently acquire the daemon's timezone.
 */
export function normalizeProviderTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const timestamp = value.trim();
  if (!ProviderTimestampSchema.safeParse(timestamp).success) return undefined;
  const millis = Date.parse(timestamp);
  if (!Number.isFinite(millis)) return undefined;
  const normalized = new Date(millis).toISOString();
  return CanonicalTimestampSchema.safeParse(normalized).success ? normalized : undefined;
}

/** How far a cut moves at most: with a small rest, the line with the result would be gone. */
const reach = (kept: number) => Math.min(500, Math.floor(kept / 4));

/** A token, or a private key on one line, is not longer. What is longer is cut like any text. */
const LONGEST_TOKEN = 4000;

/** Where a word ends, or a value in code. */
const WORD_ENDS = '\\s"\'`,;|<>(){}[\\]';
/** Tokens have no other letters, and a language that writes without blanks has none of them. */
const TOKEN_ENDS = `${WORD_ENDS}\\u0080-\\uffff`;
const lastEnd = (ends: string) => new RegExp(`[${ends}][^${ends}]*$`);
const LAST_WORD_END = lastEnd(WORD_ENDS);
const LAST_TOKEN_END = lastEnd(TOKEN_ENDS);
const WORD_END = new RegExp(`[${WORD_ENDS}]`);
const TOKEN_END = new RegExp(`[${TOKEN_ENDS}]`);

/** The end of the first `kept` letters, moved to where a line ends, or else a word. */
function headEnd(text: string, kept: number): number {
  const from = kept - reach(kept);
  const near = text.slice(from, kept + 1);
  const line = near.lastIndexOf('\n');
  const end = line >= 0 ? line : near.search(LAST_WORD_END);
  if (end >= 0) return from + end;
  const first = Math.max(0, kept - LONGEST_TOKEN);
  const token = text.slice(first, kept).search(LAST_TOKEN_END);
  if (token >= 0) return first + token + 1;
  return first === 0 ? 0 : kept;
}

/** The beginning of the last `kept` letters, moved to where a line begins, or a pair, or a word. */
function tailBegin(text: string, kept: number): number {
  const at = text.length - kept;
  const near = text.slice(at - 1, at + reach(kept));
  const line = near.indexOf('\n');
  const next = line >= 0 ? line : near.search(/[,;}\]]/);
  const begin = next >= 0 ? next : near.search(WORD_END);
  if (begin >= 0) return at + begin;
  const token = text.slice(at, at + LONGEST_TOKEN).search(TOKEN_END);
  if (token >= 0) return at + token;
  return kept <= LONGEST_TOKEN ? text.length : at;
}

/**
 * Head + tail excerpt that always preserves the tail (test summaries live there). What is cut here is
 * searched for secrets only afterwards, and half a secret is not known as one. So no word is cut in
 * two, however long, and no line where one ends near, because a password is known by the name in
 * front of it. In one long line the end begins behind the next pair for the same reason.
 */
export function excerpt(
  text: string,
  headChars = 6000,
  tailChars = 6000,
): { text: string; truncated: boolean } {
  if (text.length <= headChars + tailChars) return { text, truncated: false };
  const head = text.slice(0, headEnd(text, headChars));
  const tail = text.slice(tailBegin(text, tailChars));
  const omitted = text.length - head.length - tail.length;
  return { text: `${head}\n… [${omitted} chars omitted by Salidium] …\n${tail}`, truncated: true };
}

/** The lines of a text as Git counts them: the newline at its end begins no other line. */
export function countLines(text: string): number {
  if (!text) return 0;
  const breaks = text.split('\n').length;
  return text.endsWith('\n') ? breaks - 1 : breaks;
}

export function countHunkLines(hunks: Hunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.startsWith('+')) added++;
      else if (l.startsWith('-')) removed++;
    }
  }
  return { added, removed };
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parses unified diff text (git / Codex apply_patch style) into hunks. */
export function hunksFromUnifiedDiff(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  for (const raw of diff.split('\n')) {
    const m = HUNK_HEADER.exec(raw);
    if (m) {
      current = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith('\\ No newline')) continue;
    if (raw === '') continue;
    if (raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' ')) current.lines.push(raw);
  }
  return hunks;
}

export function safeJson(line: string): unknown | undefined {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function asObject(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/** A key whose value is a path, as `path`, `file_name`, `relative_path` or `targetFile`. */
const PATH_ARGUMENT =
  /(?:^|[_-])(?:path|file|file_?path|file_?name)s?$|[a-z0-9](?:Path|File|File[Nn]ame)s?$/;
/** What a file holds, beside its path: `files: [{ path, content }]`. */
const CONTENT_ARGUMENT = /^(?:.*[_-])?(?:contents?|text|data|body|blob|diff|patch|message)$/i;
/** Keys whose values are URIs, which whatever opens them percent-decodes. */
const URI_ARGUMENT = /^(?:uri|uris|url|urls|href|hrefs)$/i;
const MAX_PATH_ARGUMENTS = 32;
const MAX_PATH_ARGUMENT_CHARS = 1000;

/**
 * Captures MCP path-bearing arguments before their human-readable JSON excerpt is clipped.
 * Keeping this small, structured list lets downstream redaction make a security decision from
 * the original argument shape without retaining an unbounded duplicate of the tool input.
 */
export function pathArgumentMetadata(value: unknown): {
  paths: string[];
  truncated: boolean;
  undecodable: boolean;
} {
  const paths: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  let undecodable = false;
  type Context = 'none' | 'path' | 'uri';
  const visit = (current: unknown, context: Context, root = false): void => {
    if (typeof current === 'string') {
      // A URI's opener decodes it, so a malformed escape leaves what it names unknown. The list
      // below keeps no key, so this is recorded beside it. A web address (`https:`) is not a
      // file a tool opens; only a `file:` or scheme-less value counts.
      if (
        context === 'uri' &&
        !undecodable &&
        !/^(?!file:)[a-z][a-z0-9+.-]+:/i.test(current.trim())
      ) {
        try {
          decodeURIComponent(current);
        } catch {
          undecodable = true;
        }
      }
      // Some filesystem MCPs accept a bare path instead of an object.
      if ((context !== 'none' || root) && current && !seen.has(current)) {
        seen.add(current);
        if (paths.length >= MAX_PATH_ARGUMENTS) {
          truncated = true;
        } else {
          // Preserve the basename as well as the head when a hostile or malformed path is huge.
          // The cut can hide what the path names (a `..` run around `.aws/`), so it also counts
          // as truncated metadata and the read is suppressed rather than trusted.
          if (current.length <= MAX_PATH_ARGUMENT_CHARS) paths.push(current);
          else {
            truncated = true;
            paths.push(`${current.slice(0, 490)}…${current.slice(-490)}`);
          }
        }
      }
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item, context);
      return;
    }
    if (current === null || typeof current !== 'object') return;
    for (const [key, child] of Object.entries(current)) {
      const next: Context = URI_ARGUMENT.test(key)
        ? 'uri'
        : context !== 'none'
          ? context
          : PATH_ARGUMENT.test(key) || PATH_ARGUMENT.test(key.toLowerCase())
            ? 'path'
            : 'none';
      visit(child, CONTENT_ARGUMENT.test(key) ? 'none' : next);
    }
  };
  visit(value, 'none', true);
  return { paths, truncated, undecodable };
}

const MAX_MARKDOWN_PLAN_CHARS = 65_536;
const MAX_MARKDOWN_PLAN_ITEMS = 64;
const CHECKLIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~/-])\]\s+(.+)$/;
const NUMBERED_ITEM = /^\s*\d+[.)]\s+(.+)$/;
const HEADING_LINE = /^\s*#{1,6}\s+(.+?)\s*#*$/;
const HORIZONTAL_RULE = /^\s*(?:[-*_]\s*){3,}$/;

function checklistStatus(marker: string | undefined): PlanItem['status'] {
  switch (marker) {
    case 'x':
    case 'X':
      return 'completed';
    case '~':
    case '/':
      return 'in_progress';
    case '-':
      return 'cancelled';
    default:
      return 'pending';
  }
}

/**
 * The id of an item that the provider gives none, so that the same words are the same item however
 * the list is ordered. An id is stored as it is, never redacted. So it is a digest of the words as
 * they are stored: one of the words before that would let a guess of a hidden password be tried.
 * Two texts that differ only in what is hidden have one id, and whoever makes a list counts them.
 */
export function textId(prefix: string, text: string): string {
  const stored = createRedactor().redact(text).text;
  const words = stored.toLowerCase().replace(/\s+/g, ' ').trim();
  return `${prefix}:${createHash('sha256').update(words).digest('hex').slice(0, 16)}`;
}

const MARK_KEY = randomBytes(32);

/**
 * Tells whether two hooks were given the same input. The key is new with each start and is kept
 * nowhere, so a stored mark does not let anybody try out what a secret in the input was.
 */
export function inputMark(input: unknown): string {
  const text = JSON.stringify(input) ?? '';
  return createHmac('sha256', MARK_KEY).update(text).digest('hex').slice(0, 16);
}

/**
 * Deterministically parses a provider plan document (Claude `ExitPlanMode` markdown, Codex `Plan`
 * items, or `<proposed_plan>` blocks) into bounded `PlanItem`s and a bounded `explanation` header.
 *
 * Priority:
 *  1. Markdown checklist items (`- [ ]`, `- [x]`, `1. [ ]`)
 *  2. Numbered steps (`1. ...`, `2) ...`)
 *  3. Prose-only fallback: a single `pending` plan item carrying the bounded summary
 */
export function parseMarkdownPlan(
  markdown: string,
  idPrefix = 'plan',
): { items: PlanItem[]; explanation: string } | undefined {
  if (typeof markdown !== 'string') return undefined;
  const raw = markdown.slice(0, MAX_MARKDOWN_PLAN_CHARS);
  const proposed = /<proposed_plan>([\s\S]*?)<\/proposed_plan>/i.exec(raw);
  const body = (proposed ? (proposed[1] ?? '') : raw).replace(/<\/?proposed_plan>/gi, '').trim();
  if (!body) return undefined;

  const nonCodeLines: string[] = [];
  let fenceChar: '`' | '~' | undefined;
  for (const line of body.split(/\r?\n/)) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      const ch = fence[0] as '`' | '~';
      if (!fenceChar) fenceChar = ch;
      else if (fenceChar === ch) fenceChar = undefined;
      continue;
    }
    if (!fenceChar) nonCodeLines.push(line);
  }

  let firstHeading: string | undefined;
  let sawStepOrSubheading = false;
  const introLines: string[] = [];
  const checklistRaw: Array<{ text: string; status: PlanItem['status'] }> = [];
  const numberedRaw: Array<{ text: string; status: PlanItem['status'] }> = [];
  const proseLines: string[] = [];

  for (const line of nonCodeLines) {
    const trimmed = line.trim();
    if (!trimmed || HORIZONTAL_RULE.test(trimmed)) continue;

    const heading = HEADING_LINE.exec(trimmed)?.[1]?.trim();
    if (heading) {
      if (firstHeading === undefined && !sawStepOrSubheading) firstHeading = heading;
      else sawStepOrSubheading = true;
      continue;
    }

    const check = CHECKLIST_ITEM.exec(line);
    if (check) {
      sawStepOrSubheading = true;
      const text = (check[2] ?? '').trim();
      if (text && checklistRaw.length < MAX_MARKDOWN_PLAN_ITEMS) {
        checklistRaw.push({ text, status: checklistStatus(check[1]) });
      }
      continue;
    }

    const numbered = NUMBERED_ITEM.exec(line);
    if (numbered) {
      sawStepOrSubheading = true;
      const text = (numbered[1] ?? '').trim();
      if (text && numberedRaw.length < MAX_MARKDOWN_PLAN_ITEMS) {
        numberedRaw.push({ text, status: 'pending' });
      }
      continue;
    }

    const cleanedProse = trimmed.replace(/^(?:[-*+]|>)\s+/, '').trim();
    if (cleanedProse) {
      proseLines.push(cleanedProse);
      if (!sawStepOrSubheading) introLines.push(cleanedProse);
    }
  }

  const seenKeys = new Map<string, number>();
  const buildItem = (rawText: string, status: PlanItem['status']): PlanItem | undefined => {
    const cleaned = rawText.replace(/\s+/g, ' ').trim();
    if (!cleaned) return undefined;
    const text = excerpt(cleaned, 400, 0).text;
    const baseKey = textId(idPrefix, text);
    const n = seenKeys.get(baseKey) ?? 0;
    seenKeys.set(baseKey, n + 1);
    return {
      id: n === 0 ? baseKey : `${baseKey}#${n}`,
      text,
      status,
    };
  };

  const chosenSteps =
    checklistRaw.length > 0 ? checklistRaw : numberedRaw.length > 0 ? numberedRaw : undefined;

  if (chosenSteps) {
    const items = chosenSteps
      .map((s) => buildItem(s.text, s.status))
      .filter((item): item is PlanItem => item !== undefined);
    if (items.length === 0) return undefined;
    const introSummary = introLines.join(' ').replace(/\s+/g, ' ').trim();
    let rawExplanation: string;
    if (firstHeading && introSummary && firstHeading.toLowerCase() !== introSummary.toLowerCase()) {
      rawExplanation = `${firstHeading}: ${introSummary}`;
    } else if (firstHeading) {
      rawExplanation = firstHeading;
    } else if (introSummary) {
      rawExplanation = introSummary;
    } else {
      rawExplanation = items
        .slice(0, 3)
        .map((i) => i.text)
        .join('; ');
    }
    return {
      items,
      explanation: excerpt(rawExplanation, 300, 0).text,
    };
  }

  const proseSummary = proseLines.join(' ').replace(/\s+/g, ' ').trim() || firstHeading || '';
  const single = buildItem(proseSummary, 'pending');
  if (!single) return undefined;
  return {
    items: [single],
    explanation: excerpt(firstHeading ?? single.text, 300, 0).text,
  };
}
