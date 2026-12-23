/**
 * Text that comes out of history (commit messages, summaries, old lines, tag names) is untrusted
 * and may hold personal data. It is cleaned before anything else sees it:
 * - cut first, so every later step is bounded by a fixed size (unit 2f, auditor-2 F3 on
 *   history-1: cleaning runs in the service process);
 * - control and format characters (bidi overrides, zero-width characters) and line separators
 *   stripped;
 * - every email address hidden by a linear scan that starts at each `@`, whatever the letters,
 *   host shape or quoting (unit 2f, auditor-3 F1);
 * - people named in trailers and credit lines replaced (unit 2f, auditor-3 F3);
 * - secrets redacted with the snapshot's own rules (`repo/redact.ts`);
 * - cut on whole characters.
 * Names written in the running prose of a message can still pass; that is stated in the disclosure,
 * not claimed away here.
 *
 * Threat model, removed secrets (unit 2h, auditor-3 note 3): history shows earlier versions of
 * files, so a secret that was committed and later removed is shown again unless `redact` knows its
 * shape. The present tree no longer protects it by not holding it, and paths the snapshot excludes
 * stay hidden in history too, but a secret of an unknown shape in an ordinary file is shown as text.
 * The fix for such a secret is rotation, not this module; the disclosure says so.
 */
import { isDataFile, redact } from './redact.ts';

const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
/** Everything `INVISIBLE` strips except the newline, for multi-line messages. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const INVISIBLE_KEEP_NL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu;
/** Lines longer than this are cut before any pattern runs. */
export const MAX_SCAN_LINE = 1_000;
/** A message is cut to this many characters before it is cleaned (it is shown at 2,000). */
export const MAX_SCAN_MESSAGE = 8_000;
/** A one-line text is cut to its display size plus this margin before it is cleaned. */
const LINE_MARGIN = 512;
const DROP_TAIL = 128;
const MAX_LOCAL = 64;
const MAX_HOST = 255;

/** Cuts to at most `max` code points, never inside a surrogate pair. */
export function cutWhole(text: string, max: number): string {
  if (text.length <= max) return text;
  const points = Array.from(text.slice(0, max * 2 + 2));
  return points.length <= max ? text : `${points.slice(0, max).join('')}...`;
}

/** Characters that end an address on either side of its `@`. */
function stops(c: string): boolean {
  return c === '' || c === '@' || /[\s<>(),;"`[\]{}|\\]/u.test(c);
}

/** Characters that end an unbracketed host right of `@` unless chaining into another `@`. */
function hostStops(c: string): boolean {
  return stops(c) || c === '/' || c === '?' || c === '#' || c === ':';
}

/** Whether `local` (the run left of `@`) ends with RFC 3986 `scheme://userinfo` (no `/` after `://`). */
function hasUriUserinfo(local: string): boolean {
  const idx = local.lastIndexOf('://');
  if (idx <= 0 || idx + 3 >= local.length) return false;
  if (local.indexOf('/', idx + 3) >= 0) return false;
  let s = idx;
  while (s > 0 && idx - s < 32 && /[A-Za-z0-9+.-]/.test(local[s - 1] as string)) s--;
  return s < idx && /[A-Za-z]/.test(local[s] as string);
}

/** A host of four numbers of at most 255 is an IPv4 address (unit 2j, auditor-4 J1), never a version. */
function ipv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return m?.slice(1).every((x) => Number(x) <= 255) ?? false;
}

/**
 * `react@18.3.1`, `@scope/pkg@2`, `pkg@1.2.3-beta.1` and `pkg@2.0.0-rc.1+build.7` name a package
 * version, not a mailbox; `jane@10.0.0.5`, `jane@7-eleven.com`, `jane@10.0.0.5-backup` and
 * `jane@1.2.3-corp.example.com` are mailboxes (units 2l K2 and 2o R1).
 */
function versionLike(host: string): boolean {
  if (ipv4(host)) return false;
  if (/^v?\d+(?:\.\d+){0,3}$/.test(host)) return true;
  const m = /^v?\d+\.\d+\.\d+(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(host);
  if (!m || (m[1] === undefined && m[2] === undefined)) return false;
  if (m[1] !== undefined && /\.(?:[A-Za-z]{2,}|xn--[A-Za-z0-9-]+)$/i.test(m[1])) return false;
  return true;
}

/** Scans the host right of `@` at `at` (plain host or bracketed `[...]` literal), plus any chained local run before a further `@`. */
function scanHost(text: string, at: number): number {
  let end = at + 1;
  if (text[end] === '[') {
    // Bounded look-ahead: never scan further than a host can be.
    const close = text.slice(end, end + MAX_HOST + 1).indexOf(']');
    if (close > 1) {
      end += close + 1;
      // Unit 2m (P2): a bracketed host may chain into another address (`a@[10.0.0.1]:b@[10.0.0.2]`)
      // without swallowing a sentence-ending dot when no `@` follows in the same run.
      let m = end;
      while (m < text.length && m - end < MAX_HOST && !stops(text[m] as string)) m++;
      if (text[m] === '@') end = m;
    }
  } else {
    while (end < text.length && end - at - 1 < MAX_HOST && !hostStops(text[end] as string)) {
      if (text[end] === '_' && /^v?\d+\.\d+\.\d+$/.test(text.slice(at + 1, end))) {
        let rest = end + 1;
        while (rest < text.length && rest - at - 1 < MAX_HOST && !hostStops(text[rest] as string))
          rest++;
        if (!text.slice(end + 1, rest).includes('.')) break;
      }
      end++;
    }
    // A host never ends with a dot: a trailing one ends the sentence (`root@10.0.0.5.`).
    while (end > at + 1 && text[end - 1] === '.') end--;
    if (end > at + 1 && (text[end] === ':' || text[end] === '/')) {
      let m = end;
      while (m < text.length && m - end < MAX_HOST && !stops(text[m] as string)) m++;
      if (text[m] === '@') end = m;
    }
  }
  return end;
}

/**
 * Replaces every email address with `[email]`. Linear: an `@` is a stop on both sides, so the run
 * left of one `@` ends at the previous `@` at the latest and every character is looked at a bounded
 * number of times; the right side looks at most 255 characters. Unit 2j (auditor-4 J2): the whole
 * run left of the `@` is hidden, however long, so a local part cut by a limit leaves nothing behind. Accepts any letters (`j\u00f6rg@m\u00fcller`),
 * a host without a dot (`deploy@buildhost`), a quoted local part (`"jane doe"@x`) and a bracketed
 * host (`jane@[192.0.2.7]`). A package version after the `@` is left alone.
 */
export function hideEmails(text: string): string {
  if (!text.includes('@')) return text;
  const cuts: [number, number][] = [];
  let from = 0;
  let mailtoEnd = -1;
  let longBsQuote = -1;
  let longBsVal = 0;
  const bsCount = (qIdx: number): number => {
    if (qIdx === longBsQuote) return longBsVal;
    let bs = 0;
    for (let i = qIdx - 1; i >= 0 && text[i] === '\\'; i--) bs++;
    if (bs > MAX_LOCAL + 4) {
      longBsQuote = qIdx;
      longBsVal = bs;
    }
    return bs;
  };
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    if (at < from) continue;
    // Left: a quoted local part (`"..."` or `\"...\"`), or a run of non-stop characters (units 2n Q2, 2o R3, 2p S2).
    let start = at;
    let isMailto = at < mailtoEnd;
    const markMailto = (): void => {
      isMailto = true;
      if (mailtoEnd <= at) {
        mailtoEnd = at + 1;
        while (mailtoEnd < text.length) {
          if (text[mailtoEnd] === '\\' && text[mailtoEnd + 1] === '"') {
            mailtoEnd += 2;
            continue;
          }
          if (text[mailtoEnd] !== '@' && stops(text[mailtoEnd] as string)) break;
          mailtoEnd++;
        }
      }
    };
    if (at > from && text[at - 1] === '"') {
      const closeBs = bsCount(at - 1);
      const closeOdd = (closeBs & 1) === 1;
      const beforeClose = at - 1 - closeBs;
      const prev = beforeClose > 0 ? (text[beforeClose - 1] as string) : '';
      if (
        (beforeClose === 0 || stops(prev) || /[=:,[]/.test(prev)) &&
        /^[\w.-]+\/[\w.-]+(?:@|\\*"|')/.test(text.slice(at + 1, at + 1 + MAX_HOST))
      ) {
        continue;
      }
      const window = Math.max(from, beforeClose - 1 - MAX_LOCAL);
      for (let q = beforeClose - 1; q >= window; q--) {
        if (text[q] === '"') {
          const qBs = bsCount(q);
          if (closeOdd ? qBs === closeBs || (closeBs === 1 && (qBs & 3) === 1) : (qBs & 1) === 0) {
            start = closeOdd ? q - 1 : q;
            break;
          }
        }
      }
      if (start === at && beforeClose > from && !stops(text[beforeClose - 1] as string)) {
        start = beforeClose;
        while (start > from && !stops(text[start - 1] as string)) start--;
        if (start > from && text[start - 1] === '"') {
          const openBs = bsCount(start - 1);
          start = (openBs & 1) === 1 ? Math.max(from, start - 2) : start - 1;
        }
      }
      if (start >= 7 && /^[Mm][Aa][Ii][Ll][Tt][Oo]:$/.test(text.slice(start - 7, start)))
        markMailto();
    } else {
      while (start > from && !stops(text[start - 1] as string)) start--;
      if (at - start > 1) {
        const rawLocal = text.slice(start, at);
        if (rawLocal.includes('?') || rawLocal.includes('&')) {
          const qSep = Math.max(rawLocal.lastIndexOf('?'), rawLocal.lastIndexOf('&'));
          const firstQ = rawLocal.indexOf('?');
          const beforeQ = rawLocal.slice(0, firstQ >= 0 ? firstQ : qSep);
          const afterSep = rawLocal.slice(qSep + 1, qSep + 35);
          const eqMatch = /^[A-Za-z0-9_.-]{1,32}=/.exec(afterSep);
          if (
            eqMatch &&
            qSep + 1 + eqMatch[0].length < rawLocal.length &&
            (beforeQ.length === 0 || beforeQ.length > MAX_LOCAL || beforeQ.includes('/'))
          ) {
            start += qSep + 1 + eqMatch[0].length;
          }
        }
        if (text.slice(start, at).includes(':')) {
          const curLocal = text.slice(start, at);
          let mIdx = -1;
          for (const m of curLocal.matchAll(/[Mm][Aa][Ii][Ll][Tt][Oo]:/g)) mIdx = m.index ?? -1;
          if (
            mIdx >= 0 &&
            mIdx + 7 < curLocal.length &&
            (mIdx === 0 || /[=?:&/]/.test(curLocal[mIdx - 1] as string))
          ) {
            start += mIdx + 7;
            markMailto();
          }
        }
      }
    }
    if (start === at) continue;
    const isUriUserinfo =
      text.slice(start, at).includes('://') && hasUriUserinfo(text.slice(start, at));
    // Right: a bracketed host, or a run of non-stop characters, chained across any further `@` in the run (unit 2m, P2).
    let end = scanHost(text, at);
    if (end === at + 1) continue;
    if (isUriUserinfo && text[end] === ':') {
      let p = end + 1;
      while (
        p < text.length &&
        p - end <= 6 &&
        text.charCodeAt(p) >= 48 &&
        text.charCodeAt(p) <= 57
      )
        p++;
      if (p > end + 1) end = p;
    }
    const firstSeg = text.slice(at + 1, end);
    if (!isMailto && !isUriUserinfo && text[end] === '@' && /^[\w.-]+\/[\w.-]+$/.test(firstSeg)) {
      const verEnd = scanHost(text, end);
      if (verEnd > end + 1 && versionLike(text.slice(end + 1, verEnd))) continue;
    }
    while (text[end] === '@') {
      const next = scanHost(text, end);
      if (next === end + 1) break;
      end = next;
    }
    const host = text.slice(at + 1, end);
    if (!isMailto && !isUriUserinfo && versionLike(host)) continue;
    // Take the angle brackets around a bracketed address with it.
    if (text[start - 1] === '<' && text[end] === '>') {
      start--;
      end++;
    }
    cuts.push([start, end]);
    from = end;
  }
  if (cuts.length === 0) return text;
  let out = '';
  let last = 0;
  for (const [a, b] of cuts) {
    out += `${text.slice(last, a)}[email]`;
    last = b;
  }
  return out + text.slice(last);
}

/** Keys whose value names a person (compared without case, spaces or hyphens). */
const PERSON_KEYS = new Set([
  'cc',
  'bcc',
  'to',
  'from',
  'author',
  'authors',
  'coauthor',
  'coauthors',
  'committer',
  'reviewer',
  'reviewers',
  'thanks',
  'credit',
  'credits',
  'maintainer',
  'maintainers',
  'owner',
  'owners',
  'contact',
  'email',
  'mail',
  'helper',
  'mentor',
  'pairedwith',
  'pairingwith',
  'requestedby',
  'pair',
  'pairs',
  'subscriber',
  'subscribers',
  'assignee',
  'assignees',
  'approver',
  'approvers',
  'tester',
  'testers',
  'reporter',
  'reporters',
]);
/** Keys of a final trailer block that never name people; every other key there loses its value. */
const SAFE_KEYS = new Set([
  'fixes',
  'fix',
  'refs',
  'ref',
  'closes',
  'close',
  'resolves',
  'changeid',
  'bug',
  'bugs',
  'issue',
  'issues',
  'seealso',
  'link',
  'links',
  'ticket',
  'jira',
  'relatedto',
  'related',
  'partof',
  'cherrypickedfrom',
  'backportof',
  'reverts',
  'changelog',
  'release',
  'type',
  'scope',
]);
/**
 * `key: value`, with optional indent, quote or list marks (`> `, `* `, `- `), and optional space
 * before the colon. A key may hold underscores and brackets (`Reviewed_by`, `Reviewer(s)`).
 */
const KEYED = /^([ \t>*-]{0,8})([A-Za-z][A-Za-z _()-]{0,40}?)[ \t]{0,4}:(.*)$/;
/** A hyphenated `-by` or `-to` trailer written without its colon (`Signed-off-by Jane`). */
const BARE_TRAILER = /^([ \t>*-]{0,8})((?:[A-Za-z]{1,20}[-_]){1,4}(?:by|to))[ \t]+(\S.*)$/i;
/** `cc Jane Example` without a colon: a carbon copy line naming someone (checked with `NAMED`). */
const BARE_CC = /^([ \t>*-]{0,8})(b?cc)([ \t]+\S.*)$/i;
/** A credit line in prose: `Patch from Jane`, `Thanks to Jane`, `Reported by Jane`. */
const CREDIT =
  /^([ \t>]{0,8})((?:original |initial |first )?(?:patch|patches|fix|fixes|work|idea|report|reported|suggested|suggestion|review|reviewed|tested|testing|help|helped|thanks|thank you|credit|credits|based on (?:a )?(?:patch|work|fix))[ \t]+(?:from|by|to))\b(.*)$/i;
/** A credit names someone: the next word starts with a capital letter (checked without the case-blind flag). */
const NAMED = /^[ \t]+["'(<]?\p{Lu}/u;
/**
 * Unit 2l (auditor-4 note 1): a value of an unknown key in the final block is hidden only when it can
 * name a person: it starts with a capital letter or `@`, holds an address, or holds a dotted or
 * underscored handle (`jane.example`). `Before: 120 ms` and `react: 18.3.1` stay.
 */
const PERSONLIKE = /^[ \t]*["'(<]?(?:\p{Lu}|@)|\[email\]|\p{L}[\p{L}\d-]*[._]\p{L}/u;
/** The line `git cherry-pick -x` writes after the trailers, part of the final block (auditor-4 note 2). */
const CHERRY = /^[ \t]*\(cherry picked from commit [0-9a-f]{7,64}\)[ \t]*$/;

const keyOf = (k: string): string => k.toLowerCase().replace(/[\s_()-]+/g, '');

/** A person key: a listed one, or a key whose last word is `by` or `to` (`Signed-off-by`, `Reviewed By`, `Thanks-to`; not `Proto`). */
function personKey(k: string): boolean {
  return PERSON_KEYS.has(keyOf(k)) || /[\s_-](?:by|to)$/i.test(k.trim());
}

/** Replaces the person in trailer-like and credit lines; in the final paragraph, every keyed line not on the safe list. */
function hidePeople(lines: string[]): string[] {
  // Unit 2j (auditor-4 J3): git ends every message with a newline, so trailing blank lines are not
  // the final paragraph; the block is what comes before them.
  let end = lines.length;
  while (end > 0 && (lines[end - 1] as string).trim() === '') end--;
  let lastBlank = -1;
  for (let i = end - 1; i >= 0; i--) {
    if ((lines[i] as string).trim() === '') {
      lastBlank = i;
      break;
    }
  }
  const finalStart = lastBlank + 1;
  // The final paragraph is a trailer block when every line of it is keyed (and there is a body above it).
  const block =
    lastBlank >= 0 &&
    end > finalStart &&
    lines
      .slice(finalStart, end)
      .every((l) => KEYED.test(l) || BARE_TRAILER.test(l) || CHERRY.test(l));
  return lines.map((line, i) => {
    const bare = BARE_TRAILER.exec(line);
    if (bare) return `${bare[1]}${bare[2]}: [person]`;
    const keyed = KEYED.exec(line);
    if (keyed) {
      const key = keyed[2] as string;
      if (
        personKey(key) ||
        (block &&
          i >= finalStart &&
          i < end &&
          !SAFE_KEYS.has(keyOf(key)) &&
          PERSONLIKE.test(keyed[3] as string))
      )
        return `${keyed[1]}${key.trim()}: [person]`;
      return line;
    }
    const cc = BARE_CC.exec(line);
    if (cc && (NAMED.test(cc[3] as string) || (cc[3] as string).includes('@')))
      return `${cc[1]}${cc[2]} [person]`;
    const credit = CREDIT.exec(line);
    if (credit && NAMED.test(credit[3] as string)) return `${credit[1]}${credit[2]} [person]`;
    return line;
  });
}

function normalizeForScan(text: string, mode: 'line' | 'message' | 'code'): string {
  if (mode === 'message')
    return text.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(INVISIBLE_KEEP_NL, '');
  if (mode === 'code') return text.replace(/\r$/, '').replace(/\t/g, '  ').replace(INVISIBLE, '');
  return text.replace(/\t/g, ' ').replace(INVISIBLE, '');
}

/** Walks left across a local-part or `scheme://user:pass` run down to `floor`, including quotes and backslashes. */
function backtrackLocal(s: string, fromIdx: number, floor: number): number {
  const prevAt = fromIdx > floor ? s.lastIndexOf('@', fromIdx - 1) : -1;
  let k = fromIdx;
  while (k > floor) {
    const c = s[k - 1] as string;
    if (c === '/' && k - 2 >= floor && s[k - 2] === '/') {
      k -= 2;
      continue;
    }
    if (
      c === ':' &&
      (prevAt < floor || s.slice(k, k + 2) === '//' || /[\s?&#=]|\/\//.test(s.slice(prevAt, k - 1)))
    ) {
      k--;
      continue;
    }
    if ((c !== '"' && c !== '\\' && hostStops(c)) || c === '&' || c === '=') break;
    k--;
  }
  return k;
}

/**
 * Unit 2m/2n/2o (auditor-4 P1, Q1, R2): every pre-scan bound (`cleanLine`, `cleanMessage` at 8,000
 * and per line, and `cleanCodeLines`) normalizes invisible characters first in bounded chunks,
 * keeps short invisible-padded text intact, and cuts long lines without wiping spaceless lines or
 * leaking split hosts, `user:pass@host` credentials, `>64`-char local runs, or quoted local parts.
 */
function sliceBeforeEmails(
  raw: string,
  limit: number,
  targetMax: number,
  mode: 'line' | 'message' | 'code',
): string {
  if (raw.length <= limit) return normalizeForScan(raw, mode);
  const rawCap = Math.min(raw.length, Math.max(65_536, limit * 8));
  let pos = 0;
  let norm = '';
  while (pos < rawCap && norm.length <= limit) {
    let next = Math.min(rawCap, pos + limit * 4);
    if (next < raw.length) {
      const hi = raw.charCodeAt(next - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) next--;
    }
    if (next <= pos) break;
    norm += normalizeForScan(raw.slice(pos, next), mode);
    pos = next;
  }
  if (pos === raw.length && norm.length <= limit) return norm;
  let s = norm;
  if (s.length > limit) {
    let end = limit;
    const hi = s.charCodeAt(end - 1);
    if (hi >= 0xd800 && hi <= 0xdbff) end--;
    s = s.slice(0, end);
  }
  const lineStart = s.lastIndexOf('\n') + 1;
  let w = s.length;
  while (w > lineStart && s[w - 1] !== ' ') w--;
  if (w > lineStart && s.length - w <= targetMax + DROP_TAIL) {
    let k = w;
    const winStart = Math.max(lineStart, k - (MAX_LOCAL + 2));
    const q = s.slice(winStart, k).indexOf('"');
    if (q >= 0) {
      k = winStart + q;
      const floor = Math.max(lineStart, k - DROP_TAIL);
      while (k > floor && s[k - 1] !== ' ') k--;
    }
    return s.slice(0, k);
  }
  if (lineStart > 0 && s.length - lineStart <= targetMax + DROP_TAIL) return s.slice(0, lineStart);
  let k = Math.max(lineStart, s.length - DROP_TAIL);
  if (k > lineStart) {
    const c = s.charCodeAt(k - 1);
    if (c >= 0xd800 && c <= 0xdbff) k--;
    const winStart = Math.max(lineStart, k - (MAX_LOCAL + 2));
    const q = s.slice(winStart, k).indexOf('"');
    if (q >= 0) {
      k = winStart + q;
      while (k > lineStart && s[k - 1] === '\\') k--;
    }
    const lastAt = s.lastIndexOf('@', k - 1);
    const hostEnd = lastAt >= lineStart ? scanHost(s, lastAt) : -1;
    if (lastAt >= lineStart && (hostEnd >= k || hostEnd === lastAt + 1)) {
      k = backtrackLocal(s, lastAt, lineStart);
    } else {
      const floor = lastAt >= lineStart && hostEnd > lastAt + 1 ? hostEnd : lineStart;
      const b = backtrackLocal(s, k, floor);
      if (s.slice(k).includes('@')) {
        k = b;
      } else if ((floor > lineStart || b > lineStart) && k - b <= 256) {
        k = b;
      }
    }
  }
  return s.slice(0, k);
}

/** One line of untrusted text for display: cut first, invisible characters removed, tabs as spaces, emails hidden. */
export function cleanLine(text: string, max: number): string {
  return cutWhole(hideEmails(sliceBeforeEmails(text, max + LINE_MARGIN, max, 'line')), max).trim();
}

/** A commit message: cut first, newlines kept (at most two in a row), people and emails hidden, secrets redacted. */
export function cleanMessage(text: string, max = 2_000): string {
  const stripped = sliceBeforeEmails(
    text,
    MAX_SCAN_MESSAGE,
    Math.min(max, MAX_SCAN_MESSAGE - LINE_MARGIN),
    'message',
  );
  const lines = hidePeople(
    stripped
      .split('\n')
      .map((l) =>
        cutWhole(
          hideEmails(sliceBeforeEmails(l, MAX_SCAN_LINE + LINE_MARGIN, MAX_SCAN_LINE, 'line')),
          MAX_SCAN_LINE,
        ),
      ),
  );
  const redacted = redact(lines.join('\n')).text;
  return cutWhole(redacted.replace(/\n{3,}/g, '\n\n').trim(), max);
}

/**
 * Lines of a file at some commit (a hunk or a blamed range), for the model: each line cut,
 * invisible characters removed, email addresses hidden (unit 2f, auditor-3 F2: history shows old
 * `AUTHORS` files and licence headers the present tree no longer holds), then redacted together so
 * multi-line secrets (PEM blocks) are caught.
 */
export function cleanCodeLines(path: string, lines: readonly string[], maxLine = 400): string[] {
  const cut = lines.map((l) =>
    cutWhole(
      hideEmails(sliceBeforeEmails(l, MAX_SCAN_LINE + LINE_MARGIN, MAX_SCAN_LINE, 'code')),
      MAX_SCAN_LINE,
    ),
  );
  const out = redact(cut.join('\n'), { data: isDataFile(path) }).text.split('\n');
  return out.map((l) => cutWhole(l, maxLine));
}

/**
 * Lines of a diff hunk (`+`, `-` or space, then the line), cleaned like `cleanCodeLines` on the line
 * itself and given back with their marks. Unit 2k: the snapshot's redaction anchors some rules at
 * the start of a line (a YAML block scalar under a secret key), so a mark in front hid the secret
 * from them; the mark is now taken off first. If cleaning ever changed the number of lines, every
 * line is withheld rather than shown against the wrong mark.
 */
export function cleanHunkLines(path: string, lines: readonly string[], maxLine = 400): string[] {
  const marks = lines.map((l) => (l[0] === '+' || l[0] === '-' || l[0] === ' ' ? l[0] : ''));
  const bodies = cleanCodeLines(
    path,
    lines.map((l, i) => l.slice((marks[i] as string).length)),
    maxLine - 1,
  );
  if (bodies.length !== lines.length) return marks.map((m) => `${m}[redacted: block]`);
  return bodies.map((b, i) => `${marks[i]}${b}`);
}
