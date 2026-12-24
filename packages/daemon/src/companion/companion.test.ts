import { generateKeyPairSync, sign, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { type AddressInfo, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect as connectTls } from 'node:tls';
import { parseExecutionBrief } from '@salidium/consumer-contract';
import { applyEvent, createInitialState, type RunState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { SessionSummary } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { ConsumerCredentialVerifier, createConsumerCredential } from '../consumer/credentials.ts';
import { consumerDiscovery } from '../consumer/discovery.ts';
import { createConsumerRoutes } from '../consumer/routes.ts';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { createLogger } from '../logging/logger.ts';
import { createHttpServer, isAllowedHostAuthority } from '../server/httpServer.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import {
  type CompanionConfig,
  companionConfigPath,
  defaultCompanionConfig,
  disableCompanionMode,
  discoverCompanionAddresses,
  enableCompanionMode,
  loadCompanionConfig,
} from './config.ts';
import {
  COMPANION_TOKEN_PATTERN,
  CompanionCredentialVerifier,
  companionCredentialsPath,
  issueCompanionCredential,
  listCompanionCredentials,
  revokeCompanionCredential,
  verifyCompanionToken,
} from './credentials.ts';
import { createCompanionListener } from './listener.ts';
import { encodeQrMatrix, renderTerminalQr } from './qr.ts';

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  if (length <= 0xff) return Buffer.from([0x81, length]);
  return Buffer.from([0x82, (length >> 8) & 0xff, length & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(items: readonly Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function generateSelfSignedTestCert(): { certPem: string; keyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

  // AlgorithmIdentifier: sha256WithRSAEncryption (1.2.840.113549.1.1.11) + NULL
  const sigAlg = Buffer.from('300d06092a864886f70d01010b0500', 'hex');
  // Version v3: [0] EXPLICIT INTEGER 2
  const version = derTag(0xa0, Buffer.from([0x02, 0x01, 0x02]));
  // Serial number: INTEGER 1
  const serial = Buffer.from([0x02, 0x01, 0x01]);
  // Name: CN=127.0.0.1 (OID 2.5.4.3 = 55 04 03)
  const cnAttr = derSeq([
    Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03]),
    derTag(0x0c, Buffer.from('127.0.0.1', 'utf8')),
  ]);
  const name = derSeq([derTag(0x31, cnAttr)]);
  // Validity: 2025-01-01 to 2035-01-01
  const validity = derSeq([
    derTag(0x17, Buffer.from('250101000000Z', 'ascii')),
    derTag(0x17, Buffer.from('350101000000Z', 'ascii')),
  ]);
  // v3 SubjectAltName (OID 2.5.29.17 = 55 1d 11): DNS:localhost, IP:127.0.0.1
  const sanValue = derSeq([
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, Buffer.from([127, 0, 0, 1])),
  ]);
  const sanExt = derSeq([Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x11]), derTag(0x04, sanValue)]);
  const extensions = derTag(0xa3, derSeq([sanExt]));

  const tbs = derSeq([version, serial, sigAlg, name, validity, name, spkiDer, extensions]);
  const signature = sign('sha256', tbs, privateKey);
  const sigBitString = derTag(0x03, Buffer.concat([Buffer.from([0x00]), signature]));
  const certDer = derSeq([tbs, sigAlg, sigBitString]);
  const b64 = certDer
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trim();
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return { certPem, keyPem };
}

function buildFixtureSession(at: number): { state: RunState; summary: SessionSummary } {
  const sessionId = 'claude-code:sess-companion-1';
  const startedAt = '2026-11-07T18:00:00.000Z';
  const b = new EventBuilder(sessionId, startedAt);
  const state = createInitialState({
    sessionId,
    provider: 'claude-code',
    providerSessionId: 'sess-companion-1',
    cwd: '/Users/test/project',
  });
  const events = [
    b.sessionStarted('/Users/test/project', 'claude-opus-5'),
    b.turnStarted('Inspect the companion display route'),
    ...b.edit('c1', '/Users/test/project/src/app.ts', 6, 1),
    b.turnEnded('Inspected companion display route.'),
    b.sessionEnded(),
  ];
  for (const ev of events) applyEvent(state, ev);
  state.title = 'Inspect the companion display route';

  const summary: SessionSummary = {
    ...summarizeSession(state, at),
    title: 'Inspect the companion display route',
    titleSource: 'provider',
    status: 'ended',
  };

  return { state, summary };
}

describe('Companion subsystem, HTTP/HTTPS least-privilege realm, QR encoder, and Consumer brief route', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'salidium-companion-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('Companion credentials and config', () => {
    it('issues salv_ credentials, persists only SHA-256 with 0600 permissions, survives verifier re-instantiation, and revokes cleanly', () => {
      const dataDir = makeTempDir();
      const issued = issueCompanionCredential(dataDir, 'Living Room iPad');

      expect(issued.token).toMatch(COMPANION_TOKEN_PATTERN);
      expect(issued.token.startsWith('salv_')).toBe(true);
      expect(issued.name).toBe('Living Room iPad');

      const credPath = companionCredentialsPath(dataDir);
      expect(existsSync(credPath)).toBe(true);

      const fileStat = statSync(credPath);
      expect(fileStat.mode & 0o777).toBe(0o600);

      const rawJson = readFileSync(credPath, 'utf8');
      expect(rawJson).not.toContain(issued.token);
      expect(rawJson).toContain(issued.credential.tokenSha256);

      const verifier1 = new CompanionCredentialVerifier(dataDir);
      const verified1 = verifier1.verify(issued.token);
      expect(verified1).not.toBeNull();
      expect(verified1?.id).toBe(issued.id);
      expect(verified1?.name).toBe('Living Room iPad');

      // Re-instantiate verifier to simulate daemon restart without credential rotation
      const verifier2 = new CompanionCredentialVerifier(dataDir);
      const verified2 = verifier2.verify(issued.token);
      expect(verified2).not.toBeNull();
      expect(verified2?.id).toBe(issued.id);

      expect(verifyCompanionToken(dataDir, issued.token)?.id).toBe(issued.id);
      expect(verifyCompanionToken(dataDir, `salv_000000000000_${'a'.repeat(64)}`)).toBeNull();

      const listedBefore = listCompanionCredentials(dataDir);
      expect(listedBefore).toHaveLength(1);
      expect(listedBefore[0]?.revokedAt).toBeUndefined();

      const revoked = revokeCompanionCredential(dataDir, issued.id);
      expect(revoked).toBe(true);
      expect(revokeCompanionCredential(dataDir, issued.id)).toBe(false);

      expect(verifier2.verify(issued.token)).toBeNull();
      expect(verifyCompanionToken(dataDir, issued.token)).toBeNull();

      const listedAfter = listCompanionCredentials(dataDir);
      expect(listedAfter[0]?.revokedAt).toBeDefined();
    });

    it('persists companion network config with 0600 permissions and discovers companion addresses', () => {
      const dataDir = makeTempDir();
      expect(loadCompanionConfig(dataDir).enabled).toBe(false);

      const enabled = enableCompanionMode(dataDir, {
        allowedHosts: ['my-mac.tailnet.ts.net', '192.168.1.50'],
      });
      expect(enabled.enabled).toBe(true);
      expect(enabled.bindHost).toBeUndefined();
      expect(enabled.allowedHosts).toContain('my-mac.tailnet.ts.net');

      const cfgStat = statSync(companionConfigPath(dataDir));
      expect(cfgStat.mode & 0o777).toBe(0o600);

      const disabled = disableCompanionMode(dataDir);
      expect(disabled.enabled).toBe(false);
      expect(disabled.allowedHosts).toEqual(enabled.allowedHosts);
    });

    it.each([
      ['nothing while disabled', { enabled: false, bindHost: '192.168.1.50' }, []],
      ['nothing on loopback', { bindHost: '127.0.0.1' }, []],
      ['nothing before an address is chosen', {}, []],
      ['the one address it listens on', { bindHost: '100.64.0.9' }, ['http://100.64.0.9:47823']],
      ['an IPv6 address', { bindHost: 'fd00::9' }, ['http://[fd00::9]:47823']],
      [
        'the address given for the link first',
        { bindHost: '127.0.0.1', pairingBaseUrl: 'https://mac.example.com' },
        ['https://mac.example.com'],
      ],
      [
        'https with a certificate, and the names it was told of',
        {
          bindHost: '100.64.0.9',
          allowedHosts: ['mac.example.com', 'other.example.com:8443'],
          tls: { certPath: '/cert.pem', keyPath: '/key.pem' },
        },
        [
          'https://100.64.0.9:47823',
          'https://mac.example.com:47823',
          'https://other.example.com:8443',
        ],
      ],
    ])('lists %s', (_, given, urls) => {
      const config: CompanionConfig = { ...defaultCompanionConfig(), enabled: true, ...given };
      const discovered = discoverCompanionAddresses(47823, config);
      expect(discovered.urls).toEqual(urls);
      expect(discovered.primaryUrl).toBe(urls[0]);
    });

    it('stores certificate paths the daemon can open from its own folder', () => {
      const dataDir = makeTempDir();
      enableCompanionMode(dataDir, { tls: { certPath: 'cert.pem', keyPath: './keys/key.pem' } });
      expect(loadCompanionConfig(dataDir).tls).toEqual({
        certPath: join(process.cwd(), 'cert.pem'),
        keyPath: join(process.cwd(), 'keys', 'key.pem'),
      });
    });

    it('answers to every address its links carry', () => {
      for (const given of [
        { bindHost: '203.0.113.7' },
        { bindHost: 'fd00::9' },
        { bindHost: '127.0.0.1', pairingBaseUrl: 'https://mac.example.com' },
        { bindHost: '100.64.0.9', allowedHosts: ['mac.example.com', 'other.example.com:8443'] },
      ]) {
        const config: CompanionConfig = { ...defaultCompanionConfig(), enabled: true, ...given };
        for (const url of discoverCompanionAddresses(47823, config).urls)
          expect(isAllowedHostAuthority(new URL(url).host, 47823, config), url).toBe(true);
        expect(isAllowedHostAuthority('elsewhere.example.com', 47823, config)).toBe(false);
      }
    });
  });

  describe('QR code generator', () => {
    it('encodes deterministic square QR matrices with valid finder and timing patterns and renders UTF-8 half-blocks', () => {
      const url = `http://192.168.1.42:47822/#token=salv_a1b2c3d4e5f6_${'0123456789abcdef'.repeat(4)}`;
      const matrix1 = encodeQrMatrix(url);
      const matrix2 = encodeQrMatrix(url);

      expect(matrix1).toEqual(matrix2);
      expect(matrix1.length).toBeGreaterThanOrEqual(21);
      expect(matrix1[0]?.length).toBe(matrix1.length);

      // Verify top-left 7x7 finder pattern outer corners and center
      expect(matrix1[0]?.[0]).toBe(true);
      expect(matrix1[0]?.[6]).toBe(true);
      expect(matrix1[6]?.[0]).toBe(true);
      expect(matrix1[6]?.[6]).toBe(true);
      expect(matrix1[3]?.[3]).toBe(true);
      expect(matrix1[1]?.[1]).toBe(false);

      const terminalQr = renderTerminalQr(url, { quietZone: 2 });
      const lines = terminalQr.split('\n');
      expect(lines.length).toBe(Math.ceil((matrix1.length + 4) / 2));
      expect(terminalQr).toMatch(/[▀▄█ ]/);
    });
  });

  describe('HTTP server companion-readonly enforcement, HTTPS TLS mode, and consumer brief route', () => {
    it('allows read-only GET routes with salv_ token and returns 403 Forbidden on mutating / hooks / consumer routes', async () => {
      const dataDir = makeTempDir();
      const log = createLogger('silent');
      const clock = Date.parse('2026-11-07T18:10:00.000Z');
      const { state, summary } = buildFixtureSession(clock);
      const sessionId = summary.id;

      const registry = {
        listSessions: () => [summary],
        searchSessions: () => ({ sessions: [summary], matched: 1, total: 1, query: '' }),
        summaryOf: (id: string) => (id === sessionId ? summary : undefined),
        readSession: (id: string) => (id === sessionId ? { state, summary } : undefined),
        snapshot: (id: string) =>
          id === sessionId
            ? {
                summary,
                state,
                reducerVersion: state.reducerVersion,
                changes: [],
                seq: state.latestSeq,
              }
            : undefined,
        stateAt: (id: string) => (id === sessionId ? { state, changes: [] } : undefined),
        subscribeSummaries: () => () => {},
        subscribeRemovals: () => () => {},
        subscribe: () => () => {},
        eventsAfter: () => [],
        changesRange: () => [],
        forget: () => {},
      } as unknown as SessionRegistry;

      const hooks = {
        handle: () => 1,
      } as unknown as HookIngress;

      const companionVerifier = new CompanionCredentialVerifier(dataDir);
      const companionCred = companionVerifier.issue('iPad Pro');
      const companionConfig = enableCompanionMode(dataDir, {
        allowedHosts: ['ipad-test.local', 'box.tailnet.ts.net'],
      });

      const consumerVerifier = new ConsumerCredentialVerifier(dataDir);
      const stdConsumer = createConsumerCredential(dataDir, 'ci-std');
      const salcConsumer = createConsumerCredential(dataDir, 'ci-salc', { prefix: 'salc' });
      expect(salcConsumer.token.startsWith('salc_')).toBe(true);

      let port = 47822;
      const consumerRoutes = createConsumerRoutes({
        registry,
        credentials: consumerVerifier,
        discovery: () =>
          consumerDiscovery({
            port,
            providers: ['claude-code'],
            experimental: [],
            pid: process.pid,
            instanceId: '0123456789abcdef0123456789abcdef',
            startedAt: '2026-11-07T18:00:00.000Z',
            version: '0.1.0',
            now: clock,
          }),
        now: () => clock,
        log,
      });

      const ownerToken = 'owner_secret_token_123456';
      const shared = {
        registry,
        hooks,
        token: ownerToken,
        info: () => ({
          name: 'salidium' as const,
          version: '0.1.0',
          pid: process.pid,
          startedAt: '2026-11-07T18:00:00.000Z',
          home: dataDir,
          providers: [],
        }),
        companionAuth: companionVerifier,
        log,
      };
      const local = createHttpServer({ ...shared, port: () => port, consumer: consumerRoutes });
      let companionPort = 0;
      const server = createHttpServer({
        ...shared,
        port: () => companionPort,
        companion: { config: () => companionConfig },
      });

      await new Promise<void>((resolve) => local.listen(0, '127.0.0.1', resolve));
      port = (local.address() as AddressInfo).port;
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      companionPort = (server.address() as AddressInfo).port;

      try {
        const localUrl = `http://127.0.0.1:${port}`;
        const baseUrl = `http://127.0.0.1:${companionPort}`;
        const companionHeaders = {
          Authorization: `Bearer ${companionCred.token}`,
        };

        // 1. GET /api/sessions allowed
        const sessionsRes = await fetch(`${baseUrl}/api/sessions`, {
          headers: companionHeaders,
        });
        expect(sessionsRes.status).toBe(200);
        expect(sessionsRes.headers.get('x-salidium-realm')).toBe('companion-readonly');
        const sessionsBody = (await sessionsRes.json()) as unknown[];
        expect(sessionsBody.length).toBe(1);

        // 2. GET /api/info includes authRealm
        const infoRes = await fetch(`${baseUrl}/api/info`, {
          headers: companionHeaders,
        });
        expect(infoRes.status).toBe(200);
        const infoBody = (await infoRes.json()) as { authRealm?: string };
        expect(infoBody.authRealm).toBe('companion-readonly');

        // 3. GET /api/sessions/:id/brief allowed
        const briefRes = await fetch(
          `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/brief`,
          {
            headers: companionHeaders,
          },
        );
        expect(briefRes.status).toBe(200);
        expect(briefRes.headers.get('x-salidium-realm')).toBe('companion-readonly');

        // 4. GET /api/stream allowed
        const streamAbort = new AbortController();
        const streamRes = await fetch(`${baseUrl}/api/stream`, {
          headers: companionHeaders,
          signal: streamAbort.signal,
        });
        expect(streamRes.status).toBe(200);
        expect(streamRes.headers.get('x-salidium-realm')).toBe('companion-readonly');
        streamAbort.abort();

        // 5. GET /project-map/v0/status allowed
        const pmStatusRes = await fetch(`${baseUrl}/project-map/v0/status`, {
          headers: companionHeaders,
        });
        expect(pmStatusRes.status).toBe(200);
        expect(pmStatusRes.headers.get('x-salidium-realm')).toBe('companion-readonly');

        // 6. LAN / mDNS Origin header allowed when companion mode is enabled
        const lanRes = await fetch(`${baseUrl}/api/sessions`, {
          headers: {
            ...companionHeaders,
            Origin: `http://192.168.1.25:${companionPort}`,
          },
        });
        expect(lanRes.status).toBe(200);

        // 7. Mutating routes and hooks rejected with 403 Forbidden
        const deleteSessionRes = await fetch(
          `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}`,
          {
            method: 'DELETE',
            headers: companionHeaders,
          },
        );
        expect(deleteSessionRes.status).toBe(403);

        const pruneRes = await fetch(`${baseUrl}/api/operations/prune`, {
          method: 'POST',
          headers: companionHeaders,
        });
        expect(pruneRes.status).toBe(403);

        const settingsRes = await fetch(`${baseUrl}/api/settings/collection`, {
          method: 'PUT',
          headers: {
            ...companionHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ state: 'paused' }),
        });
        expect(settingsRes.status).toBe(403);

        const hookRes = await fetch(`${baseUrl}/hooks/claude-code`, {
          method: 'POST',
          headers: {
            ...companionHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ session_id: 'x' }),
        });
        expect(hookRes.status).toBe(403);

        // 8. Consumer brief route works with both salidium_consumer_ and salc_ tokens
        for (const token of [stdConsumer.token, salcConsumer.token]) {
          const execBriefRes = await fetch(
            `${localUrl}/consumer/v1/executions/claude-code/sess-companion-1/brief?delta=last-pass&steer=1`,
            {
              headers: { Authorization: `Bearer ${token}` },
            },
          );
          expect(execBriefRes.status).toBe(200);
          const execBriefDoc = parseExecutionBrief(await execBriefRes.json());
          expect(execBriefDoc.format).toBe('salidium.execution-brief');
          expect(execBriefDoc.contract).toEqual({
            name: 'salidium.consumer',
            major: 1,
            minor: 2,
          });
          expect(execBriefDoc.execution.provider).toBe('claude-code');
          expect(execBriefDoc.execution.sessionId).toBe('sess-companion-1');
          expect(execBriefDoc.execution.status).toBe('ended');
          expect(execBriefDoc.brief).toBeDefined();
          expect(execBriefDoc.delta).not.toBeNull();
          expect(execBriefDoc.viewMatch).not.toBeNull();
          expect(execBriefDoc.steeringBrief).not.toBeNull();
        }
      } finally {
        consumerRoutes.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await new Promise<void>((resolve) => local.close(() => resolve()));
      }
    });

    it('closes at once though a connection has not finished its TLS handshake', async () => {
      const dataDir = makeTempDir();
      const { certPem, keyPem } = generateSelfSignedTestCert();
      const tls = { certPath: join(dataDir, 'cert.pem'), keyPath: join(dataDir, 'key.pem') };
      writeFileSync(tls.certPath, certPem, { mode: 0o600 });
      writeFileSync(tls.keyPath, keyPem, { mode: 0o600 });
      let enabled = true;
      let accepted: Promise<unknown> = Promise.resolve();
      const listener = createCompanionListener({
        config: () => ({ ...defaultCompanionConfig(), enabled, tls }),
        defaultPort: () => 0,
        createServer: (surface) => {
          const server = createHttpsServer(surface.tls ?? {}, (_, res) => res.end());
          accepted = once(server, 'connection');
          return server as unknown as Server;
        },
        log: createLogger('silent'),
      });
      const opened = await listener.apply();
      if (opened.state !== 'listening') throw new Error(JSON.stringify(opened));
      const silent = connect(opened.port, '127.0.0.1');
      silent.on('error', () => {});
      try {
        await accepted;
        enabled = false;
        expect(await Promise.race([listener.apply(), sleep(3_000, 'still open')])).toEqual({
          state: 'off',
        });
      } finally {
        silent.destroy();
        await listener.close();
      }
    });

    it('takes up a renewed certificate without closing a connection, and none that is broken', async () => {
      const dataDir = makeTempDir();
      const tls = { certPath: join(dataDir, 'cert.pem'), keyPath: join(dataDir, 'key.pem') };
      const first = generateSelfSignedTestCert();
      const renewed = generateSelfSignedTestCert();
      writeFileSync(tls.certPath, first.certPem);
      writeFileSync(tls.keyPath, first.keyPem);
      const listener = createCompanionListener({
        config: () => ({ ...defaultCompanionConfig(), enabled: true, tls }),
        defaultPort: () => 0,
        createServer: (surface) =>
          createHttpsServer(surface.tls ?? {}, (_, res) => res.end()) as unknown as Server,
        log: createLogger('silent'),
      });
      const opened = await listener.apply();
      if (opened.state !== 'listening') throw new Error(JSON.stringify(opened));
      const dial = async () => {
        const at = { host: '127.0.0.1', port: opened.port, rejectUnauthorized: false };
        const socket = connectTls(at);
        await once(socket, 'secureConnect');
        return { socket, serial: socket.getPeerX509Certificate()?.toString() };
      };
      const pem = (text: string) => new X509Certificate(text).toString();
      const open = await dial();
      try {
        expect(open.serial).toBe(pem(first.certPem));
        // A renewal writes one file after the other, so for a moment they do not belong together.
        writeFileSync(tls.certPath, renewed.certPem);
        expect(await listener.apply()).toEqual(opened);
        const between = await dial();
        between.socket.destroy();
        expect(between.serial).toBe(pem(first.certPem));
        writeFileSync(tls.keyPath, renewed.keyPem);
        expect(await listener.apply()).toEqual(opened);
        const after = await dial();
        after.socket.destroy();
        expect(after.serial).toBe(pem(renewed.certPem));
        expect(open.socket.destroyed).toBe(false);
      } finally {
        open.socket.destroy();
        await listener.close();
      }
    });

    it('serves HTTPS when companion mode is enabled with tls certPath and keyPath', async () => {
      const dataDir = makeTempDir();
      const log = createLogger('silent');
      const clock = Date.parse('2026-11-07T18:10:00.000Z');
      const { state, summary } = buildFixtureSession(clock);
      const { certPem, keyPem } = generateSelfSignedTestCert();

      const certPath = join(dataDir, 'companion-cert.pem');
      const keyPath = join(dataDir, 'companion-key.pem');
      writeFileSync(certPath, certPem, { mode: 0o600 });
      writeFileSync(keyPath, keyPem, { mode: 0o600 });

      const companionVerifier = new CompanionCredentialVerifier(dataDir);
      const companionCred = companionVerifier.issue('TLS iPad');
      const tlsCompanionConfig = enableCompanionMode(dataDir, {
        bindHost: '192.168.1.50',
        allowedHosts: ['ipad-tls.local'],
        tls: { certPath, keyPath },
      });

      const discovered = discoverCompanionAddresses(47822, tlsCompanionConfig);
      expect(discovered.primaryUrl).toMatch(/^https:\/\//);

      let port = 0;
      const server = createHttpServer({
        registry: {
          listSessions: () => [summary],
          readSession: (id: string) => (id === summary.id ? { state, summary } : undefined),
          snapshot: (id: string) =>
            id === summary.id
              ? {
                  summary,
                  state,
                  reducerVersion: state.reducerVersion,
                  changes: [],
                  seq: state.latestSeq,
                }
              : undefined,
        } as unknown as SessionRegistry,
        hooks: { handle: () => 0 } as unknown as HookIngress,
        token: 'owner-tls-token',
        port: () => port,
        info: () => ({
          name: 'salidium',
          version: '0.1.0',
          pid: process.pid,
          startedAt: '2026-11-07T18:00:00.000Z',
          home: dataDir,
          providers: [],
        }),
        companionAuth: companionVerifier,
        companion: {
          config: () => tlsCompanionConfig,
          tls: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
        },
        log,
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          port = (server.address() as AddressInfo).port;
          resolve();
        });
      });

      try {
        const result = await new Promise<{
          status: number;
          realm: string | undefined;
          body: unknown;
        }>((resolve, reject) => {
          const req = httpsRequest(
            {
              hostname: '127.0.0.1',
              port,
              path: '/api/health',
              method: 'GET',
              ca: certPem,
              headers: {
                Authorization: `Bearer ${companionCred.token}`,
                Origin: `https://ipad-tls.local:${port}`,
              },
            },
            (res) => {
              let raw = '';
              res.on('data', (chunk) => {
                raw += String(chunk);
              });
              res.on('end', () => {
                resolve({
                  status: res.statusCode ?? 0,
                  realm: res.headers['x-salidium-realm'] as string | undefined,
                  body: JSON.parse(raw),
                });
              });
            },
          );
          req.on('error', reject);
          req.end();
        });

        expect(result.status).toBe(200);
        expect(result.realm).toBe('companion-readonly');
        expect(result.body).toEqual({
          ok: true,
          status: 'healthy',
          authRealm: 'companion-readonly',
        });
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });
});
