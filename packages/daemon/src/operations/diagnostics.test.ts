import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CollectionStatus } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { readLocalAlerts } from './alerts.ts';
import { resolveOperationalConfig } from './configuration.ts';
import {
  createDiagnosticBundle,
  diagnosticManifest,
  redactDiagnosticValue,
} from './diagnostics.ts';
import { createHealthSnapshot } from './health.ts';

const directories: string[] = [];

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-diagnostics-'));
  directories.push(path);
  return path;
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function healthOf(
  dir: string,
  config: ReturnType<typeof resolveOperationalConfig>,
  observedAt = '2026-09-04T12:00:00.000Z',
) {
  const collection: CollectionStatus = {
    observedAt,
    state: 'active',
    pause: null,
    queue: { files: 0, bytes: 0, oldestAt: null },
    store: { bytes: 0, retention: 'forever', lastIngestAt: null },
    health: 'healthy',
    gaps: { active: [], recovered: [], omittedEpisodes: 0 },
  };
  return createHealthSnapshot({
    home: dir,
    collection,
    daemon: { state: 'running', pid: 42, startedAt: observedAt, version: '1.0.0' },
    hooks: [],
    maintenance: null,
    config,
    history: [],
    schemaVersion: 7,
    layoutVersion: 1,
    now: new Date(observedAt),
  });
}

describe('diagnostic bundle privacy', () => {
  it('redacts secret values, identifying paths, and structurally excluded fields independently', () => {
    const secret = `ghp_${'A'.repeat(32)}`;
    const result = redactDiagnosticValue({
      message: `failed under /Users/alice/private/repo with ${secret}`,
      token: 'plain-token-that-a-pattern-might-miss',
      nested: { cwd: '/Users/alice/private/repo' },
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('/Users/alice/private/repo');
    expect(text).not.toContain('plain-token-that-a-pattern-might-miss');
    expect(text).toContain('failed under <redacted-path>');
    expect(text).not.toContain('repo');
    expect(result.findings).toBeGreaterThanOrEqual(3);
  });

  const redacted = (text: string) => String(redactDiagnosticValue(text).value);
  it.each([
    ['a space', 'open /Users/Max Muster/Kunden/Zebra GmbH/plan.ts', 'open <redacted-path:.ts>'],
    [
      'an umlaut and a quote',
      "Error: EACCES: permission denied, open '/Users/jörg/Zebra's Plan/x.jsonl'",
      'Error: EACCES: permission denied, open <redacted-path:session-file.jsonl>',
    ],
    ['two paths', "rename '/a/Zebra' -> '/b/Zebra 2'", 'rename <redacted-path>'],
    ['Windows', 'read C:\\Users\\Max Muster\\Zebra\\a.json', 'read <redacted-path:.json>'],
    ['Windows on a server', 'read \\\\nas\\Zebra AG\\a.txt', 'read <redacted-path>'],
    ['the home as ~', 'in ~/Kunden/Zebra', 'in <redacted-path>'],
    ['a path in the repository', 'pathspec src/Zebra AG/plan.ts', 'pathspec <redacted-path:.ts>'],
    [
      'the folder of an agent',
      'watch -Users-max-projects-zebra again',
      'watch <redacted-folder> again',
    ],
    ['one on another disk', 'watch -disk2-kunden-zebra-ag again', 'watch <redacted-folder> again'],
    ['one on a disk of Windows', 'watch D--Kunden-Zebra again', 'watch <redacted-folder> again'],
    ['the same on Windows', 'watch C--Users-max-zebra again', 'watch <redacted-folder> again'],
    [
      'a line of code',
      '    at read (file:///Users/max/Zebra AG/salidium.mjs:12:34)',
      '    at read (<redacted-path:.mjs:12:34>)',
    ],
    [
      'words of a session',
      `SyntaxError: Unexpected token 'Q', "Quentin said "hi"" is not valid JSON`,
      'SyntaxError: Unexpected token <redacted-text> is not valid JSON',
    ],
    [
      'a copy on a server',
      'fatal: https://host.example/acme/zebra.git not found',
      'fatal: <redacted-url> not found',
    ],
    [
      'the same over ssh',
      'fatal: git@host.example:acme/zebra.git',
      'fatal: <redacted-email>:<redacted-path>',
    ],
    ['an address', 'by max@zebra.example now', 'by <redacted-email> now'],
  ])('leaves no name of a path in: %s', (_what, given, left) => {
    expect(redacted(given)).toBe(left);
  });

  it.each([
    'http://127.0.0.1:47822 is taken',
    'files/minute',
    '    at #watch (node:internal/fs/recursive_watch:171:17)',
    "Error: it doesn't answer (code 5), and isn't there",
    '2026-09-04T12:00:00.000Z warn  fs.watch error',
    'v1.2.3 and/or 1/2 - done',
    'npx salidium verify --fail-on-risk=high',
  ])('keeps what names nobody: %s', (text) => {
    expect(redacted(text)).toBe(text);
  });

  it('is done soon with one endless line, and leaves the rest of it out', () => {
    const started = performance.now();
    for (const part of ['-a', 'a@', 'a.', '~', '"', 'a/'])
      expect(redacted(part.repeat(100_000)).length).toBeLessThan(4000);
    expect(redacted(`${'a '.repeat(1500)}Zebra`)).not.toContain('Zebra');
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('previews an exact inclusion manifest without creating an artifact', () => {
    const manifest = diagnosticManifest(new Date('2026-09-04T12:00:00.000Z'));
    expect(manifest.entries.map((entry) => entry.name)).toEqual([
      'versions',
      'effectiveConfiguration',
      'health',
      'alerts',
      'integrity',
      'logs',
    ]);
    expect(manifest.excludes).toContain('raw canonical events');
  });

  it('writes a private, bounded, redacted JSON bundle without raw events or transcript data', () => {
    const dir = home();
    new SqliteStore(join(dir, 'salidium.db')).close();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const observedAt = '2026-09-04T12:00:00.000Z';
    const health = healthOf(dir, config, observedAt);
    const secret = `ghp_${'B'.repeat(32)}`;
    writeFileSync(
      join(dir, 'daemon.log'),
      `${observedAt} warn failed {"path":"/Users/alice/private/repo/file.ts","token":"${secret}","sessionId":"0199aabb-ccdd-eeff-0011-223344556677","file":"codex-20260904-deadbeef.json"}\n`,
    );
    const outputDirectory = join(dir, 'exports');
    mkdirSync(outputDirectory, { mode: 0o755 });
    chmodSync(outputDirectory, 0o755);
    const output = join(outputDirectory, 'bundle.json');

    const result = createDiagnosticBundle({
      home: dir,
      outputPath: output,
      version: '1.0.0',
      protocolVersion: '2',
      storeSchemaVersion: 7,
      config,
      health,
      alerts: readLocalAlerts(dir, new Date(observedAt)),
      now: new Date(observedAt),
    });

    const text = readFileSync(output, 'utf8');
    const parsed = JSON.parse(text) as { manifest: { excludes: string[] }; sections: unknown };
    expect(text).not.toContain(secret);
    expect(text).not.toContain('/Users/alice');
    expect(text).not.toContain('0199aabb-ccdd-eeff-0011-223344556677');
    expect(text).not.toContain('codex-20260904-deadbeef.json');
    expect(JSON.stringify(parsed.sections)).not.toMatch(/"(?:raw|event|transcript)"\s*:/i);
    expect(parsed.manifest.excludes).toContain('raw canonical events');
    expect(result.redactions).toBeGreaterThan(0);
    expect(result.bytes).toBeLessThan(400 * 1024);
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(statSync(outputDirectory).mode & 0o777).toBe(0o755);
    expect(() =>
      createDiagnosticBundle({
        home: dir,
        outputPath: output,
        version: '1.0.0',
        protocolVersion: '2',
        storeSchemaVersion: 7,
        config,
        health,
        alerts: readLocalAlerts(dir),
      }),
    ).toThrow(/refusing to overwrite/);
  });

  it('names nobody and nothing, from a home that is full of telling names', () => {
    const root = home();
    const folders = {
      person: 'Jörg Möllemann',
      client: 'Zebra & Söhne GmbH',
      project: `Quokka's "neuer" Plan`,
      other: 'wombat-shop',
    };
    const person = join(root, folders.person);
    const project = join(person, 'Kunden', folders.client, folders.project);
    const other = join(person, folders.other);
    const state = join(person, '.salidium');
    mkdirSync(state, { recursive: true });
    const store = new SqliteStore(join(state, 'salidium.db'));
    store.close();
    const db = new DatabaseSync(join(state, 'salidium.db'));
    const columns = db.prepare("select name from pragma_table_info('sessions')").all();
    expect(columns.map(({ name }) => name)).toEqual(expect.arrayContaining(['cwd', 'repo_root']));
    for (const [id, folder] of Object.entries({ one: project, two: other }))
      db.prepare(
        "insert into sessions (id, provider, provider_session_id, cwd, repo_root, status, started_at, last_event_at, latest_seq, summary_json, updated_at) values (?, 'claude-code', ?, ?, ?, 'idle', '', '', 0, '{}', '')",
      ).run(id, id, join(folder, 'src'), folder);
    db.close();
    const coded = project.replace(/[^A-Za-z0-9]/g, '-');
    const file = join(
      person,
      '.claude/projects',
      coded,
      '0199aabb-ccdd-4eff-8011-223344556677.jsonl',
    );
    const log = (message: string, fields: object) =>
      `2026-09-04T12:00:00.000Z warn  ${message} ${JSON.stringify(fields)}`;
    const failed = (text: string) => ({ err: `Error: ENOSPC: no space left, ${text}` });
    writeFileSync(
      join(state, 'daemon.log'),
      [
        log('salidium daemon listening', { port: 47822, home: state }),
        log('fs.watch error', {
          root: join(person, '.claude/projects'),
          ...failed(`watch '${file}'`),
        }),
        log('tail read failed', { path: file, ...failed(`open '${file}'`) }),
        log('git failed', { err: `fatal: not a git repository: ${project}` }),
        log('git failed', { err: `no upstream for ${folders.other}, asked by ${folders.person}` }),
        log('git failed', { err: `${folders.client} has no commit`, repo: folders.other }),
        log('parser threw', {
          err: `SyntaxError: Unexpected token 'W', "Wir ändern "${folders.other}" für Zebra" is not valid JSON`,
        }),
        log('listed', { found: [coded, `${folders.other}.git`], [project]: 1 }),
      ].join('\n'),
    );
    writeFileSync(
      join(state, 'daemon-startup.log'),
      `salidium daemon on http://127.0.0.1:47822 (home ${state})\nError: ENOENT: open '${project}'\n    at open (file://${encodeURI(project)}/salidium.mjs:1:2)\n  path: '${file}'\n`,
    );
    const config = resolveOperationalConfig(state, { environment: {} });
    const output = join(root, 'bundle.json');
    createDiagnosticBundle({
      home: state,
      userHome: person,
      outputPath: output,
      version: '1.0.0',
      protocolVersion: '2',
      storeSchemaVersion: 7,
      config,
      health: healthOf(state, config),
      alerts: readLocalAlerts(state),
    });
    const text = readFileSync(output, 'utf8').normalize('NFC');
    const words = Object.values(folders).flatMap((name) => name.split(/[^\p{L}]+/u));
    for (const word of [...words, 'Kunden', 'ändern', '0199aabb', 'S%C3%B6hne', basename(root)])
      if (word.length > 2) expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    // What the error was, and where Salidium keeps its own files, still helps.
    expect(text).toContain('ENOSPC: no space left, watch <redacted-path:session-file.jsonl>');
    expect(text).toContain(
      'salidium daemon on http://127.0.0.1:47822 (home <redacted-path:state-folder>)',
    );
    expect(text).toContain('.mjs:1:2');
  });
});
