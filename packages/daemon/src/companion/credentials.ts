import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { withCredentialLock } from '../consumer/credentialLock.ts';

export const COMPANION_CREDENTIALS_FILE = 'companion-credentials.json';
export const COMPANION_TOKEN_PREFIX = 'salv_';
export const MAX_COMPANION_CREDENTIALS = 32;

/**
 * Accepts standard `salv_<12hex>_<64hex>` tokens as well as `salv_<id>_<secret>`
 * or `salv_<alphanumeric/hex >= 16 chars>`.
 */
export const COMPANION_TOKEN_PATTERN = /^salv_(?:[0-9a-f]{12}_[0-9a-f]{64}|[A-Za-z0-9_-]{16,160})$/;

const CompanionNameSchema = z
  .string()
  .trim()
  .min(1, 'a companion credential requires a name')
  .max(64, 'a companion credential name is at most 64 characters')
  .refine(
    (value) =>
      Array.from(value).every((ch) => {
        const code = ch.charCodeAt(0);
        return code >= 32 && code !== 127;
      }),
    'a companion credential name cannot contain control characters',
  );

const CompanionCredentialRecordSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: CompanionNameSchema,
    createdAt: z.string().min(1),
    lastUsedAt: z.string().optional(),
    revokedAt: z.string().optional(),
    tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

const CompanionCredentialFileSchema = z
  .object({
    version: z.literal(1),
    credentials: z.array(CompanionCredentialRecordSchema).max(MAX_COMPANION_CREDENTIALS),
  })
  .strict();

export interface CompanionCredentialRecord {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  tokenSha256: string;
}

export interface IssuedCompanionCredential {
  id: string;
  name: string;
  createdAt: string;
  token: string;
  credential: CompanionCredentialRecord;
}

export function companionCredentialsPath(dataDir: string): string {
  return join(dataDir, COMPANION_CREDENTIALS_FILE);
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function writePrivateCompanionFile(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms that restrict directory chmod.
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

function readCompanionCredentialFile(dataDir: string): {
  version: 1;
  credentials: CompanionCredentialRecord[];
} {
  const filePath = companionCredentialsPath(dataDir);
  if (!existsSync(filePath)) {
    return { version: 1, credentials: [] };
  }
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  if (Array.isArray(raw)) {
    const parsedRecords = z.array(CompanionCredentialRecordSchema).parse(raw);
    return { version: 1, credentials: parsedRecords };
  }
  return CompanionCredentialFileSchema.parse(raw);
}

export function listCompanionCredentials(dataDir: string): CompanionCredentialRecord[] {
  return readCompanionCredentialFile(dataDir).credentials.map((record) => ({ ...record }));
}

export function issueCompanionCredential(
  dataDir: string,
  name = 'iPad Companion',
  now: Date = new Date(),
): IssuedCompanionCredential {
  const parsedName = CompanionNameSchema.parse(name);
  return withCredentialLock(dataDir, () => issueWhileLocked(dataDir, parsedName, now));
}

function issueWhileLocked(
  dataDir: string,
  parsedName: string,
  now: Date,
): IssuedCompanionCredential {
  const file = readCompanionCredentialFile(dataDir);
  const activeCount = file.credentials.filter((c) => !c.revokedAt).length;
  if (activeCount >= MAX_COMPANION_CREDENTIALS) {
    throw new Error(
      `at most ${MAX_COMPANION_CREDENTIALS} active companion credentials may exist; revoke one first`,
    );
  }
  // Keep file bounded if old revoked records accumulated at the cap.
  const retained =
    file.credentials.length >= MAX_COMPANION_CREDENTIALS
      ? file.credentials.filter((c) => !c.revokedAt)
      : file.credentials;

  let id: string;
  do {
    id = randomBytes(6).toString('hex');
  } while (retained.some((c) => c.id === id));

  const secret = randomBytes(32).toString('hex');
  const token = `${COMPANION_TOKEN_PREFIX}${id}_${secret}`;
  const createdAt = now.toISOString();
  const record: CompanionCredentialRecord = {
    id,
    name: parsedName,
    createdAt,
    tokenSha256: sha256Hex(token),
  };

  writePrivateCompanionFile(companionCredentialsPath(dataDir), {
    version: 1,
    credentials: [...retained, record],
  });

  return {
    id,
    name: parsedName,
    createdAt,
    token,
    credential: { ...record },
  };
}

export function revokeCompanionCredential(
  dataDir: string,
  id: string,
  now: Date = new Date(),
): boolean {
  return withCredentialLock(dataDir, () => revokeWhileLocked(dataDir, id, now));
}

function revokeWhileLocked(dataDir: string, id: string, now: Date): boolean {
  const file = readCompanionCredentialFile(dataDir);
  let changed = false;
  const updated = file.credentials.map((record) => {
    if (record.id === id && !record.revokedAt) {
      changed = true;
      return {
        ...record,
        revokedAt: now.toISOString(),
      };
    }
    return record;
  });
  if (!changed) return false;
  writePrivateCompanionFile(companionCredentialsPath(dataDir), {
    version: 1,
    credentials: updated,
  });
  return true;
}

function matchesTokenDigest(token: string, record: CompanionCredentialRecord): boolean {
  const expected = Buffer.from(record.tokenSha256, 'hex');
  const fullDigest = Buffer.from(sha256Hex(token), 'hex');
  if (fullDigest.length === expected.length && timingSafeEqual(fullDigest, expected)) {
    return true;
  }
  // Also support records where tokenSha256 was computed over the secret segment of salv_<id>_<secret>.
  const stdPrefix = `${COMPANION_TOKEN_PREFIX}${record.id}_`;
  if (token.startsWith(stdPrefix)) {
    const secretPart = token.slice(stdPrefix.length);
    const secretDigest = Buffer.from(sha256Hex(secretPart), 'hex');
    if (secretDigest.length === expected.length && timingSafeEqual(secretDigest, expected)) {
      return true;
    }
  }
  return false;
}

export function verifyCompanionToken(
  dataDir: string,
  token: string | undefined | null,
): CompanionCredentialRecord | null {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!COMPANION_TOKEN_PATTERN.test(trimmed)) return null;
  let file: { version: 1; credentials: CompanionCredentialRecord[] };
  try {
    file = readCompanionCredentialFile(dataDir);
  } catch {
    return null;
  }
  for (const record of file.credentials) {
    if (record.revokedAt) continue;
    if (matchesTokenDigest(trimmed, record)) {
      return { ...record };
    }
  }
  return null;
}

/**
 * Stat-cached verifier for the HTTP server, re-reading `companion-credentials.json`
 * only when file metadata changes. Does not rotate credentials across daemon restarts.
 */
export class CompanionCredentialVerifier {
  private signature: string | undefined;
  private credentials: CompanionCredentialRecord[] = [];
  private readonly dataDir: string;
  private readonly onInvalid: ((reason: string) => void) | undefined;

  constructor(dataDir: string, onInvalid?: (reason: string) => void) {
    this.dataDir = dataDir;
    this.onInvalid = onInvalid;
  }

  private refresh(): void {
    const filePath = companionCredentialsPath(this.dataDir);
    let nextSignature: string;
    try {
      const stat = statSync(filePath, { bigint: true });
      nextSignature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch {
      nextSignature = 'absent';
    }
    if (nextSignature === this.signature) return;
    this.signature = nextSignature;
    if (nextSignature === 'absent') {
      this.credentials = [];
      return;
    }
    try {
      this.credentials = readCompanionCredentialFile(this.dataDir).credentials;
    } catch (error) {
      this.credentials = [];
      this.onInvalid?.(
        `companion credentials file is invalid; no companion viewer is authorized: ${error}`,
      );
    }
  }

  verify(token: string | undefined | null): CompanionCredentialRecord | null {
    if (typeof token !== 'string') return null;
    const trimmed = token.trim();
    if (!COMPANION_TOKEN_PATTERN.test(trimmed)) return null;
    this.refresh();
    for (const record of this.credentials) {
      if (record.revokedAt) continue;
      if (matchesTokenDigest(trimmed, record)) {
        return { ...record };
      }
    }
    return null;
  }

  stillValid(id: string): boolean {
    this.refresh();
    return this.credentials.some((record) => record.id === id && !record.revokedAt);
  }

  issue(name = 'iPad Companion', now: Date = new Date()): IssuedCompanionCredential {
    const issued = issueCompanionCredential(this.dataDir, name, now);
    this.signature = undefined;
    return issued;
  }

  list(): CompanionCredentialRecord[] {
    this.refresh();
    return this.credentials.map((record) => ({ ...record }));
  }

  revoke(id: string, now: Date = new Date()): boolean {
    const ok = revokeCompanionCredential(this.dataDir, id, now);
    this.signature = undefined;
    return ok;
  }
}
