import { createHash } from 'node:crypto';
import type { BlobEntry } from '../build.ts';

/** The files of an invented commit, as the builder reads them from Git. */
export function makeFiles(entries: Record<string, string>): {
  blobs: BlobEntry[];
  read: (objects: readonly { oid: string; bytes: number }[]) => Promise<Map<string, Buffer>>;
} {
  const byOid = new Map<string, Buffer>();
  const blobs: BlobEntry[] = Object.entries(entries).map(([path, content]) => {
    const buf = Buffer.from(content, 'utf8');
    const oid = createHash('sha1').update(path).update('\0').update(buf).digest('hex');
    byOid.set(oid, buf);
    return { path, mode: '100644', oid, bytes: buf.byteLength };
  });
  return {
    blobs,
    read: async () => byOid,
  };
}
