/**
 * A path as the system itself writes it. Since 0.151 Codex records some folders and files as
 * addresses (`file:///Users/me/my%20shop`) and others as they are, and everything after this
 * compares paths with paths. What is no such address stays as it is, and so does the one that
 * stands for a path that no address can hold (`file:///%00/bad/path/...`).
 */
export function nativePath(text: string): string {
  const [, host = '', encoded = ''] = /^file:\/\/([^/]*)(\/.*)$/is.exec(text) ?? [];
  if (!encoded || encoded.includes('%00')) return text;
  const path = decoded(encoded);
  if (host && host.toLowerCase() !== 'localhost') return backslashed(`//${host}${path}`);
  return /^\/[a-z]:(?:\/|$)/i.test(path) ? backslashed(path.slice(1)) : path;
}

const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true });

const backslashed = (path: string) => path.replaceAll('/', '\\');

/** Read as bytes, because a file name need not be UTF-8. Codex writes such a name with the same sign. */
const decoded = (text: string) =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (signs) => {
    const bytes = signs.slice(1).split('%');
    return UTF8.decode(Uint8Array.from(bytes, (byte) => Number.parseInt(byte, 16)));
  });
