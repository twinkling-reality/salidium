import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { factsOfCommand } from './facts.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { isCredentialDumpCommand, isSensitiveMcpFileRead } from './sensitivePaths.ts';

describe('generated explanation redaction', () => {
  it('redacts every model-written string before the event is persisted or broadcast', () => {
    const secret = `sk-ant-api03-${'x'.repeat(93)}AA`;
    const event: CanonicalEvent = {
      kind: 'salidium.explanation',
      id: 'claude-code:test#explanation:1',
      sessionId: 'claude-code:test',
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'ingest',
      source: { provider: 'claude-code', channel: 'salidium' },
      basedOnSeq: 1,
      model: secret,
      what: { summary: secret, currently: secret },
      why: {
        summary: secret,
        lanes: [{ title: secret, steps: [secret] }],
        chain: [secret],
      },
      how: { summary: secret, root: secret, steps: [secret] },
      approachChange: {
        from: secret,
        fromSteps: [secret, secret],
        why: secret,
        to: secret,
        toSteps: [secret, secret],
      },
    };

    const redacted = redactEvent(event, createRedactor());
    expect(redacted.findings).toBeGreaterThan(0);
    expect(JSON.stringify(redacted.event)).not.toContain(secret);
    expect(JSON.stringify(redacted.event)).toContain('[ANTHROPIC_KEY#');
  });
});

describe('MCP file-read suppression', () => {
  const completed: CanonicalEvent = {
    id: 'claude-code:test#result:mcp-1',
    sessionId: 'claude-code:test',
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'mcp-1',
    toolName: 'mcp__filesystem__read_file',
    result: { kind: 'generic', excerpt: 'INTERNAL_THING=zzzsecretzzz' },
    isError: false,
  };

  it('suppresses arbitrary names and values returned by a sensitive MCP file read', () => {
    const input = {
      kind: 'mcp' as const,
      server: 'filesystem',
      tool: 'read_file',
      argsExcerpt: JSON.stringify({ path: '/repo/.env.production' }),
    };

    expect(isSensitiveMcpFileRead(input)).toBe(true);
    const redacted = redactEvent(completed, createRedactor(), { inputForCall: () => input });
    expect(redacted.event).toMatchObject({
      kind: 'tool.completed',
      result: {
        kind: 'generic',
        excerpt: '[contents suppressed: sensitive file or credential dump]',
      },
    });
    expect(JSON.stringify(redacted.event)).not.toContain('zzzsecretzzz');
  });

  it('recognizes nested, multiple and clipped path arguments without suppressing ordinary MCPs', () => {
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'filesystem',
        tool: 'readMultipleFiles',
        argsExcerpt: JSON.stringify({
          request: { paths: ['/repo/src/a.ts', 'C:\\Users\\me\\.ssh\\id_rsa'] },
        }),
      }),
    ).toBe(true);
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'filesystem',
        tool: 'read_file',
        argsExcerpt: '{"path":"/repo/.env","other":',
      }),
    ).toBe(true);

    const input = {
      kind: 'mcp' as const,
      server: 'filesystem',
      tool: 'read_file',
      argsExcerpt: JSON.stringify({ path: '/repo/src/config.ts' }),
    };
    const preserved = redactEvent(completed, createRedactor(), { inputForCall: () => input });
    expect(preserved.event).toMatchObject({
      kind: 'tool.completed',
      result: { kind: 'generic', excerpt: 'INTERNAL_THING=zzzsecretzzz' },
    });
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'database',
        tool: 'query',
        argsExcerpt: JSON.stringify({ path: '/repo/.env', sql: 'select 1' }),
      }),
    ).toBe(false);
  });

  it('uses pre-truncation path metadata when the sensitive argument is absent from the excerpt', () => {
    const input = {
      kind: 'mcp' as const,
      server: 'filesystem',
      tool: 'read_file',
      pathArgs: ['/repo/.env.production'],
      argsExcerpt: JSON.stringify({ padding: 'x'.repeat(300) }).slice(0, 300),
    };

    expect(input.argsExcerpt).not.toContain('.env');
    expect(isSensitiveMcpFileRead(input)).toBe(true);
    const redacted = redactEvent(completed, createRedactor(), { inputForCall: () => input });
    expect(redacted.event).toMatchObject({
      kind: 'tool.completed',
      result: {
        kind: 'generic',
        excerpt: '[contents suppressed: sensitive file or credential dump]',
      },
    });
  });

  it('suppresses an over-bound path list rather than trusting omitted metadata', () => {
    expect(
      isSensitiveMcpFileRead({
        kind: 'mcp',
        server: 'filesystem',
        tool: 'read_multiple_files',
        pathArgs: Array.from({ length: 32 }, (_, index) => `/repo/src/file-${index}.ts`),
        pathArgsTruncated: true,
        argsExcerpt: '{"paths":["/repo/src/file-0.ts"',
      }),
    ).toBe(true);
  });
});

describe('command credential-output suppression', () => {
  it('suppresses arbitrary values from a named printenv lookup', () => {
    const secret = 'Q7v9pL2xN8cR4mT6bY1wK5dF3sH0jZ';
    const completed: CanonicalEvent = {
      id: 'codex:test#result:env-1',
      sessionId: 'codex:test',
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'codex', channel: 'transcript' },
      kind: 'tool.completed',
      callId: 'env-1',
      toolName: 'exec_command',
      result: {
        kind: 'command',
        exit: { observation: 'explicit', code: 0 },
        outputExcerpt: secret,
        outputChars: secret.length,
        truncated: false,
      },
      isError: false,
    };

    const redacted = redactEvent(completed, createRedactor(), {
      commandForCall: () => 'printenv CUSTOM_TOKEN',
    });
    expect(JSON.stringify(redacted.event)).not.toContain(secret);
    expect(redacted.event).toMatchObject({
      result: { outputExcerpt: '[contents suppressed: sensitive file or credential dump]' },
    });
  });
});

describe('reads that are not shaped as reads', () => {
  const event = (result: CanonicalEvent extends never ? never : object): CanonicalEvent =>
    ({
      id: 'codex:test#result:r1',
      sessionId: 'codex:test',
      ts: '2026-10-02T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'codex', channel: 'rollout' },
      kind: 'tool.completed',
      callId: 'r1',
      toolName: 'view_image',
      result,
      isError: false,
    }) as CanonicalEvent;

  it('suppresses a generic result of an encoded sensitive file read', () => {
    const redacted = redactEvent(
      event({ kind: 'generic', excerpt: 'INTERNAL_THING=zzzsecretzzz' }),
      createRedactor(),
      { inputForCall: () => ({ kind: 'fileRead', path: 'file:///repo/%2Eenv' }) },
    );
    expect(JSON.stringify(redacted.event)).not.toContain('zzzsecretzzz');
  });

  it('suppresses a search inside an encoded sensitive file', () => {
    const redacted = redactEvent(
      event({ kind: 'generic', excerpt: 'INTERNAL_THING=zzzsecretzzz' }),
      createRedactor(),
      { inputForCall: () => ({ kind: 'search', query: '.', path: '/repo/.ENV' }) },
    );
    expect(JSON.stringify(redacted.event)).not.toContain('zzzsecretzzz');
  });

  it('suppresses the output a failed sensitive read or dump carries', () => {
    const failed = {
      ...event({ kind: 'generic' }),
      kind: 'tool.failed',
      errorExcerpt: 'Exit code 1\nINTERNAL_THING=zzzsecretzzz',
      cause: 'error',
    } as CanonicalEvent;
    const byCommand = redactEvent(failed, createRedactor(), {
      commandForCall: () => "cat $'\\x2eenv'; exit 1",
    });
    expect(JSON.stringify(byCommand.event)).not.toContain('zzzsecretzzz');
    const byRead = redactEvent(failed, createRedactor(), {
      inputForCall: () => ({ kind: 'fileRead', path: 'file:///repo/%2Eenv' }),
    });
    expect(JSON.stringify(byRead.event)).not.toContain('zzzsecretzzz');
    const ordinary = redactEvent(failed, createRedactor(), {
      commandForCall: () => 'cat src/a.ts; exit 1',
    });
    expect(JSON.stringify(ordinary.event)).toContain('zzzsecretzzz');
  });

  it('drops the hunks of a file moved out of an encoded sensitive path', () => {
    const redacted = redactEvent(
      event({
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/notes.txt',
            movedFrom: '/repo/.%65nv',
            change: 'move',
            hunks: [
              { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: ['+zzzsecretzzz'] },
            ],
            linesAdded: 1,
            linesRemoved: 0,
            applied: true,
          },
        ],
      }),
      createRedactor(),
    );
    expect(JSON.stringify(redacted.event)).not.toContain('zzzsecretzzz');
  });

  it('masks what a command changed like an edit, and keeps nothing of a sensitive file', () => {
    const file = (path: string, line: string) => ({
      path,
      change: 'update' as const,
      hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [line] }],
      linesAdded: 1,
      linesRemoved: 0,
      applied: true,
    });
    const result = {
      kind: 'command' as const,
      exit: { observation: 'inferred-success' as const },
      outputExcerpt: '',
      outputChars: 0,
      truncated: false,
      changed: {
        files: [
          file('/repo/.env', '+zzzsecretzzz'),
          file('/repo/a.ts', `+const key = '${['ghp', 'A1b2C3d4E5'.repeat(4)].join('_')}';`),
        ],
      },
    };
    const out = JSON.stringify(redactEvent(event(result), createRedactor()).event);
    expect(out).toContain('/repo/a.ts');
    expect(out).not.toMatch(/zzzsecretzzz|A1b2C3d4E5/);
    const dump = redactEvent(event(result), createRedactor(), {
      commandForCall: () => 'cat .env > a.ts',
    });
    expect(JSON.stringify(dump.event)).not.toContain('const key');
  });
});

describe('secrets in a file change', () => {
  const change = (lines: string[]): CanonicalEvent => ({
    id: 'claude-code:test#result:edit-1',
    sessionId: 'claude-code:test',
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'tool.completed',
    callId: 'edit-1',
    toolName: 'Edit',
    result: {
      kind: 'fileChanges',
      changes: [
        {
          path: '/repo/app/config.ts',
          change: 'update',
          applied: true,
          linesAdded: 1,
          linesRemoved: 1,
          hunks: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines }],
        },
      ],
    },
    isError: false,
  });
  const stored = (lines: string[]) => {
    const out = redactEvent(change(lines), createRedactor());
    const { event } = out;
    if (event.kind !== 'tool.completed' || event.result.kind !== 'fileChanges')
      throw new Error('the event changed its kind');
    return { lines: event.result.changes[0]?.hunks?.[0]?.lines ?? [], findings: out.findings };
  };

  it('redacts a setting whose name opens the line, on both sides of the change', () => {
    const old = 'tr0ub4dor-Kx81';
    const fresh = 'c0rrect-Hq72zz';
    const out = stored([
      ' HOST=localhost',
      `-DB_PASSWORD=${old}`,
      `+DB_PASSWORD=${fresh}`,
      `+ADMIN_PASSWORD=${fresh}`,
    ]);
    expect(out.findings).toBe(3);
    expect(out.lines.join('\n')).not.toContain(old);
    expect(out.lines.join('\n')).not.toContain(fresh);
    expect(out.lines[0]).toBe(' HOST=localhost');
    expect(out.lines[1]).toMatch(/^-DB_PASSWORD=.*#1\b/);
    expect(out.lines[2]).toMatch(/^\+DB_PASSWORD=.*#2\b/);
    expect(out.lines[3]).toMatch(/^\+ADMIN_PASSWORD=.*#2\b/);
  });

  it('redacts a private key that spans lines and keeps the shape of the change', () => {
    const body = [
      'MIIEowIBAAKCAQEA7bq1x9Zk',
      'Qm9vZ2llV29vZ2llMTIzNDU2',
      'c2VjcmV0LWtleS1saW5lLTM=',
    ];
    for (const mark of ['+', '-', ' ']) {
      const input = [
        ' const before = 1;',
        `${mark}const key = \`-----BEGIN RSA PRIVATE KEY-----`,
        ...body.map((line) => mark + line),
        `${mark}-----END RSA PRIVATE KEY-----\`;`,
        ' const after = 2;',
      ];
      const out = stored(input);
      expect(out.findings).toBe(1);
      expect(out.lines.map((line) => line[0])).toEqual(input.map((line) => line[0]));
      for (const line of body) expect(out.lines.join('\n')).not.toContain(line);
      expect(out.lines[0]).toBe(input[0]);
      expect(out.lines[1]).toMatch(/^.const key = `\[PRIVATE_KEY#1/);
      expect(out.lines.at(-2)).toMatch(/`;$/);
      expect(out.lines.at(-1)).toBe(input.at(-1));
    }
  });

  it('leaves a change without a secret exactly as it was', () => {
    const lines = [' a', '', '+', '-', '+++i;', '---i;', '+\tconst password = readPassword();'];
    expect(stored(lines)).toEqual({ lines, findings: 0 });
    expect(stored([])).toEqual({ lines: [], findings: 0 });
  });
});

describe('calls that touch a sensitive file', () => {
  const base = {
    id: 'claude-code:test#e',
    sessionId: 'claude-code:test',
    provider: 'claude-code' as const,
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider' as const,
    source: { provider: 'claude-code' as const, channel: 'transcript' as const },
    callId: 'c1',
  };
  const WORDS = 'correct horse battery staple';
  const called = (input: ToolInput, title = 'Do it'): string =>
    JSON.stringify(
      redactEvent(
        { ...base, kind: 'tool.called', toolName: 't', title, input } as CanonicalEvent,
        createRedactor(),
      ).event,
    );
  const failed = (input: ToolInput): string =>
    JSON.stringify(
      redactEvent(
        {
          ...base,
          kind: 'tool.failed',
          toolName: 't',
          errorExcerpt: `String to replace not found: ${WORDS}`,
          cause: 'error',
        } as CanonicalEvent,
        createRedactor(),
        { inputForCall: () => input },
      ).event,
    );

  it('withholds the error of a failed change to it', () => {
    for (const path of ['/repo/.env', '/repo/config/prod-secrets.yaml']) {
      expect(failed({ kind: 'fileEdit', path })).not.toContain(WORDS);
      expect(failed({ kind: 'fileWrite', path })).not.toContain(WORDS);
      expect(
        failed({ kind: 'mcp', server: 'fs', tool: 'edit_file', pathArgs: [path] }),
      ).not.toContain(WORDS);
    }
    expect(failed({ kind: 'fileEdit', path: '/repo/src/a.ts' })).toContain(WORDS);
  });

  it.each(['git diff', 'git diff .env.example', 'git diff -- app/.env.sample'])(
    'shows the example of a .env that %s prints, without a real secret in it',
    (command) => {
      const token = `ghp_${'Zk3Qp9Lm2Xv7Rt5Wc8Yb'.repeat(2).slice(0, 36)}`;
      const input = { kind: 'command' as const, command };
      const { event } = redactEvent(
        {
          ...base,
          kind: 'tool.completed',
          toolName: 'Bash',
          isError: false,
          result: {
            kind: 'command',
            exit: { observation: 'explicit', code: 0 },
            outputExcerpt: `-PORT=3000\n+PORT=4100\n+GITHUB_TOKEN=${token}`,
            outputChars: 80,
            truncated: false,
          },
        } as CanonicalEvent,
        createRedactor(),
        { inputForCall: () => input, commandForCall: () => command },
      );
      const text = JSON.stringify(event);
      expect(text).toContain('+PORT=4100');
      expect(text).toContain('GITHUB_TOKEN=');
      expect(text).not.toContain(token);
    },
  );

  it('withholds the lines that Codex did not find in it, whatever file its patch names first', () => {
    const missing = (path: string) =>
      `apply_patch verification failed: Failed to find expected lines in ${path}:\n${WORDS}`;
    const context = (path: string) => `Failed to find context '${WORDS}' in ${path}`;
    const refused = (input: ToolInput, errorExcerpt: string) => {
      const command = input.kind === 'command' ? input.command : undefined;
      const context = { inputForCall: () => input, commandForCall: () => command };
      const failed = { ...base, kind: 'tool.failed', toolName: 'apply_patch', cause: 'error' };
      const result = {
        kind: 'command',
        exit: { observation: 'explicit', code: 1 },
        outputExcerpt: errorExcerpt,
        outputChars: errorExcerpt.length,
        truncated: false,
      };
      const ended = { ...base, kind: 'tool.completed', toolName: 'shell', isError: true, result };
      return [{ ...failed, errorExcerpt }, ...(command ? [ended] : [])]
        .map((event) => redactEvent(event as CanonicalEvent, createRedactor(), context).event)
        .map((event) => JSON.stringify(event));
    };
    const patch: ToolInput = { kind: 'fileEdit', path: 'src/title.ts' };
    for (const input of [patch, { kind: 'command', command: 'apply_patch < a.diff' } as const])
      for (const said of [missing, context]) {
        for (const path of ['/repo/my shop/.env', '.env'])
          for (const event of refused(input, said(path))) expect(event).not.toContain(WORDS);
        for (const event of refused(input, said('/repo/src/title.ts')))
          expect(event).toContain(WORDS);
      }
  });

  it('withholds the arguments of an MCP write to it, and keeps those of another write', () => {
    const write = (path: string) =>
      called({
        kind: 'mcp',
        server: 'fs',
        tool: 'write_file',
        pathArgs: [path],
        argsExcerpt: JSON.stringify({ path, content: WORDS }),
      });
    expect(write('/repo/.env')).not.toContain(WORDS);
    expect(write('/repo/.env')).toContain('/repo/.env');
    expect(write('/repo/notes.md')).toContain(WORDS);
  });

  it('withholds what a command writes into it, and keeps the command', () => {
    for (const command of [
      `cat > .env <<'EOF'\nRECOVERY=${WORDS}\nEOF\necho done`,
      `cat <<EOF >> config/.env.local\nRECOVERY=${WORDS}\nEOF\necho done`,
      `sudo tee -a /srv/app/.env <<-EOF\n\tRECOVERY=${WORDS}\n\tEOF\necho done`,
      `echo "RECOVERY=${WORDS}" >> .env; echo done`,
      `printf 'RECOVERY=%s' "${WORDS}" > .env && echo done`,
    ]) {
      const out = called({ kind: 'command', command }, `Run: ${command.split('\n')[0]}`);
      expect(out, command).not.toContain(WORDS);
      expect(out, command).toContain('.env');
      expect(out, command).toContain('echo done');
    }
    // A command that was cut has no end to its document.
    expect(called({ kind: 'command', command: `cat > .env <<EOF\nA=${WORDS}` })).not.toContain(
      WORDS,
    );
    for (const command of [
      `cat > notes.md <<'EOF'\n${WORDS} > .env\nEOF`,
      `echo "${WORDS}" >> notes.md`,
      `echo "${WORDS}" && cp .env.example copy`,
    ])
      expect(called({ kind: 'command', command }), command).toContain(WORDS);
  });

  it('withholds it in the title and in a request for permission, which hold a part of the command', () => {
    for (const command of [
      `echo "RECOVERY=${WORDS}\nMODE=live" > .env`,
      `echo "RECOVERY=${WORDS} ${'x'.repeat(150)}" >> .env`,
    ]) {
      const title = `Run: ${command.split('\n')[0]?.slice(0, 119)}…`;
      expect(called({ kind: 'command', command }, title)).not.toContain(WORDS);
      const { event } = redactEvent(
        { ...base, kind: 'permission.requested', toolName: 'Bash', summary: title, command },
        createRedactor(),
      );
      expect(event).toMatchObject({
        summary: expect.stringMatching(/^Run: echo "RECOVERY=\[contents/),
      });
      expect(event).not.toHaveProperty('command');
    }
    const plain = { kind: 'command', command: `echo "${WORDS}"\nls` } as const;
    expect(called(plain, `Run: echo "${WORDS}"`)).toContain(`Run: echo \\"${WORDS}`);
  });

  it('keeps a command that prints it known as one, whatever secret stands before it', () => {
    const { event } = redactEvent(
      {
        ...base,
        kind: 'tool.called',
        toolName: 'Bash',
        title: 'Read it',
        input: { kind: 'command', command: 'API_TOKEN=abc123xyz789q&&cat .env' },
      },
      createRedactor(),
    );
    expect(event).toMatchObject({
      input: { command: expect.stringMatching(/^API_TOKEN=\[SECRET#\d\]&&cat \.env$/) },
    });
  });

  const printed = (command: string, outputExcerpt: string): string => {
    const event = {
      ...base,
      kind: 'tool.completed',
      toolName: 'Bash',
      isError: false,
      result: {
        kind: 'command',
        exit: { observation: 'explicit', code: 0 },
        outputExcerpt,
        outputChars: outputExcerpt.length,
        truncated: false,
      },
    } as CanonicalEvent;
    const context = { commandForCall: () => command };
    const stored = redactEvent(event, createRedactor(), context).event as typeof event;
    // Stored history is cleaned with every new version of the rules.
    expect(redactEvent(stored, createRedactor(), context).event).toEqual(stored);
    return (stored as unknown as { result: { outputExcerpt: string } }).result.outputExcerpt;
  };

  it('keeps the lines that say how a test ended in an output that it withholds', () => {
    const summary = 'Tests  1 failed | 4 passed (5)';
    const output = `NOTE=${WORDS}\n${WORDS}\n\n Test Files  1 failed (1)\n      ${summary}\n`;
    for (const command of ['cat .env; npx vitest run', 'npx vitest run; cat .env']) {
      const kept = printed(command, output);
      expect(kept).toMatch(/^\[contents suppressed/);
      expect(kept).toContain(summary);
      expect(kept).not.toContain(WORDS);
    }
    expect(printed('cat .env; ls', output)).toMatch(/^\[contents suppressed[^\n]*\]$/);
  });

  it('keeps what others print beside a tee into it, without the values', () => {
    const report = ' FAIL  src/a.test.ts > adds\n\n      Tests  1 failed | 4 passed (5)\n';
    for (const command of [
      'npx vitest run; echo "NOTE=x" | tee -a .env',
      'echo "NOTE=x" | tee -a .env; npx vitest run',
    ]) {
      const kept = printed(command, `${report}NOTE=${WORDS}\nB="two\n${WORDS}"\n`);
      expect(kept.startsWith(`${report}NOTE=[contents suppressed`), kept).toBe(true);
      expect(kept).not.toContain(WORDS);
    }
  });

  it('withholds what a reader printed that 0.9.0 took out of the command with a secret', () => {
    for (const command of ['TOKEN=[SECRET#1] .env', "export KEY='sk-[OPENAI_KEY#2]' app/.env; ls"])
      expect(printed(command, WORDS)).not.toContain(WORDS);
    expect(printed('TOKEN=[SECRET#1] npm start', WORDS)).toBe(WORDS);
  });

  it('shows no more of a command in its title than is stored of it', () => {
    const command = `export DB_PASSWORD=hunter-Horse9Kw3\nnpm test`;
    expect(
      called({ kind: 'command', command }, 'Run: export DB_PASSWORD=hunter-Ho…'),
    ).not.toContain('hunter');
    // Half a token looks like any word: only the whole command shows what it is.
    const token = `ghp_${'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'}`;
    const long = `curl -s 'https://api.example.org/v1/things?with=many&words=here' -H 'Accept: json' -H 'X-It: ${token}'`;
    const title = `Run: ${long.slice(0, long.indexOf(token) + 12)}…`;
    expect(called({ kind: 'command', command: long }, title)).not.toContain(token.slice(0, 12));
    expect(called({ kind: 'command', command: 'npm test' }, 'Run: npm test (+2 more)')).toContain(
      'Run: npm test (+2 more)',
    );
  });

  it('is not taken by a secret before it, and takes no secret apart', () => {
    const body = 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun';
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}\n-----END RSA PRIVATE KEY-----`;
    const taken = 'API_TOKEN=abc123xyz789q&&cat .env';
    for (const [command, secret] of [
      [`cat > a.txt <<'EOF'\n${key}\nEOF\n${taken}`, body],
      [`ssh-add - <<< "${key}"\n${taken}`, body],
      [`export DB_PASSWORD='hunter;Horse9|Kw3'\n${taken}`, 'Horse9'],
      [`${taken}; export DB_PASSWORD='hunter;Horse9|Kw3'`, 'Horse9'],
      [`bash -c '${taken}'`, 'abc123xyz789q'],
      [`echo "it's\n${taken}`, 'abc123xyz789q'],
    ] as const) {
      const stored = called({ kind: 'command', command });
      expect(stored, command).not.toContain(secret);
      expect(stored, command).toMatch(/cat (?:\.env|'\[contents suppressed[^']*\/\.env')/);
      const text = JSON.parse(stored).input.command as string;
      expect(isCredentialDumpCommand(text), command).toBe(true);
      expect(JSON.parse(called({ kind: 'command', command: text })).input.command).toBe(text);
    }
  });

  it.each([';', '&', '|', '&&', '$x;', '||'])(
    'takes no password of an address apart that stands without quotes and has a %s in it',
    (sign) => {
      const address = `https://me:Hq8Lm2${sign}Rt5x@git.example.invalid/app.git`;
      for (const command of [
        `git remote set-url origin ${address}`,
        `npm test; curl ${address} | tail -3; TOKEN=abc123xyz789q&&npm run lint`,
      ]) {
        const { input, title } = JSON.parse(called({ kind: 'command', command }));
        expect(input.command + title, command).not.toMatch(/Hq8Lm2|Rt5x|abc123xyz789q/);
        expect(input.command).toContain('@git.example.invalid/app.git');
        expect(input.command.replace(/\[\w+#\d+\]/g, '')).toBe(
          command.replace(/Hq8Lm2.*Rt5x|abc123xyz789q/g, ''),
        );
      }
    },
  );

  it.each([
    'curl http://localhost:3000;ssh me@build.example.invalid uptime',
    'open http://localhost:5173&&npm i @types/node@22',
    'curl -s http://localhost:8080/health|grep ok; git log --author=me@example.invalid',
    'curl -s http://localhost:3000;MAIL=me@example.invalid npm test',
    'curl -s http://[::1]:3000;MAIL=me@example.invalid npm test',
    'curl -s http://localhost:$PORT||MAIL=me@example.invalid npm test',
    'open http://localhost:${PORT:-3000}&&MAIL=me@example.invalid npm test',
    'curl -s "http://localhost:3000";MAIL=me@example.invalid npm test',
    "curl -s 'http://localhost:3000'&&MAIL='me@example.invalid' npm test",
    'curl -s http://${HOST:-localhost}:3000&&MAIL=me@example.invalid npm test',
    'curl -s http://${HOST:-localhost}/health|MAIL=me@example.invalid npm test',
    'curl -s http://localhost:$((PORT+1))/health&&MAIL=me@example.invalid npm test',
    '(curl -s http://localhost:3000||REPO=git@git.example.invalid:shop/app.git npm test)',
  ])('keeps the command behind an address without a password: %s', (command) => {
    expect(JSON.parse(called({ kind: 'command', command })).input.command).toBe(command);
  });

  it('and hides only the password of the next one, where that is given an address too', () => {
    const command = (password: string) =>
      `curl -s http://localhost:3000&&DB=postgres://app:${password}@db:5432/app npm test`;
    const stored = JSON.parse(called({ kind: 'command', command: command('Hq8Lm2Rt5x') }));
    expect(stored.input.command.replace(/#\d/, '')).toBe(command('[URL_PASSWORD]'));
  });

  it.each([
    ['postgres://app:', '4102;Hq8Lm2', '@db:5432/app'],
    ['postgres://app:', '4102|Hq8Lm2', '@db:5432/app'],
    ['http://app:', '7&Hq8Lm2', '@localhost:3000/health'],
    ['https://bot:', '77&&Hq8Lm2', '@git.example.invalid/a.git'],
    ['https://bot:', '77;hq8=Lm2', '@git.example.invalid'],
    ['https://bot:', '77;HQ8=Lm2', '@git.example.invalid/a.git'],
    ['postgres://app:', '77;HQ8=Lm2', '@localhost:5432'],
    ['redis://:', '$6379;Hq8Lm2', '@cache'],
  ])('but takes a password that begins like a port whole: %s%s%s', (before, password, after) => {
    const command = `npm test; open ${before}${password}${after} --quiet`;
    const { input, title } = JSON.parse(called({ kind: 'command', command }));
    expect(input.command).toBe(command.replace(password, () => '[URL_PASSWORD#1]'));
    expect(title).not.toMatch(/q8|Q8|Lm2/);
  });

  it('redacts the paths of an MCP call and of a search', () => {
    const url = 'postgres://app:pwmcpurl77@db.example.invalid/x';
    const token = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
    const mcp = called({
      kind: 'mcp',
      server: 'db',
      tool: 'query',
      pathArgs: [url, `/tmp/${token}`],
    });
    expect(mcp).not.toContain('pwmcpurl77');
    expect(mcp).not.toContain(token);
    expect(mcp).toContain('db.example.invalid');
    expect(called({ kind: 'search', query: 'x', path: `src/${token}` })).not.toContain(token);
  });

  it('withholds a command result from a hook when nothing says what the command was', () => {
    const result = (channel: 'hook' | 'transcript', command?: string) =>
      JSON.stringify(
        redactEvent(
          {
            ...base,
            source: { provider: 'claude-code', channel },
            kind: 'tool.completed',
            toolName: 'Bash',
            result: {
              kind: 'command',
              exit: { observation: 'unknown' },
              outputExcerpt: WORDS,
              outputChars: WORDS.length,
              truncated: false,
            },
            isError: false,
          } as CanonicalEvent,
          createRedactor(),
          { commandForCall: () => command },
        ).event,
      );
    expect(result('hook')).not.toContain(WORDS);
    expect(result('hook', 'ls')).toContain(WORDS);
    expect(result('hook', 'cat .env')).not.toContain(WORDS);
    expect(result('transcript')).toContain(WORDS);
  });
});

describe('a notice of background work that was stored as a request', () => {
  const prompt = (summary: string) =>
    `<task-notification>\n<task-id>b1</task-id>\n<status>failed</status>\n<summary>${summary}</summary>\n</task-notification>`;
  const stored = (summary: string) => {
    const event = {
      id: 'e1',
      sessionId: 'claude-code:s',
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'turn.started',
      turnId: 't1',
      prompt: prompt(summary),
    } as CanonicalEvent;
    const once = redactEvent(event, createRedactor()).event;
    expect(redactEvent(once, createRedactor()).event).toEqual(once);
    return once.kind === 'turn.started' ? once.prompt : '';
  };
  const secret = 'letmein-horse-42';

  it.each([
    `printf &apos;${secret}&apos; > .env &amp;&amp; npm test`,
    `printf '${secret}' &gt; .env &amp;&amp; npm test`,
    `echo &quot;route: ${secret}&quot; &gt;&gt; .env; npm test`,
    `cat &gt; .env &lt;&lt;'EOF'\n${secret}\nEOF\nnpm test`,
  ])('does not repeat what %j wrote into a sensitive file', (command) => {
    const text = stored(`Background command "${command}" failed with exit code 1`);
    expect(text).not.toContain(secret);
    expect(text).toContain('" failed with exit code 1</summary>');
  });

  it('does not where the notice was cut either', () => {
    expect(stored(`Background command "echo '${secret}' &gt; .env; npm`)).not.toContain(secret);
  });

  it.each(['Run the tests', 'npm test &gt; out.log', 'echo "a b" &gt; notes.md'])(
    'keeps %s',
    (command) => {
      const summary = `Background command "${command}" completed (exit code 0)`;
      expect(stored(summary)).toBe(prompt(summary));
    },
  );
});

describe('a command nested so deep that reading it throws', () => {
  const deep = `${'xargs '.repeat(30_000)}ls`;
  const VALUE = 'quiet-heron-7f3k';
  const command = `echo "ROUTE=${VALUE}" >> .env; ${deep}`;
  const hidden = '[contents suppressed: sensitive file or credential dump]';
  const event = (fields: object) =>
    ({
      id: 'a',
      sessionId: 'claude-code:a',
      ts: '2026-01-01T00:00:00.000Z',
      source: { provider: 'claude-code', channel: 'transcript' },
      callId: 'c',
      toolName: 'Bash',
      ...fields,
    }) as unknown as CanonicalEvent;
  const stored = (one: CanonicalEvent, was?: string, ran?: string) =>
    redactEvent(one, createRedactor(), {
      commandForCall: () => was,
      originalForCall: () => ran,
    }).event;

  it('is one', () => {
    expect(() => factsOfCommand(deep)).toThrow(RangeError);
  });

  it('is stored as a step whose text is hidden, with or without a sensitive file', () => {
    for (const text of [command, deep])
      expect(
        stored(
          event({
            kind: 'tool.called',
            title: 'Run: x',
            input: { kind: 'command', command: text },
          }),
        ),
      ).toMatchObject({ kind: 'tool.called', input: { command: hidden }, title: `Run: ${hidden}` });
  });

  it('leaves no output, since nobody knows what it printed', () => {
    const outputExcerpt = `ROUTE=${VALUE}`;
    const exit = { observation: 'explicit', code: 0 };
    const result = { kind: 'command', exit, outputExcerpt, outputChars: 20, truncated: false };
    const ends = [
      event({ kind: 'tool.completed', isError: false, result }),
      event({ kind: 'tool.failed', cause: 'error', errorExcerpt: outputExcerpt }),
    ];
    for (const end of ends)
      for (const [was, ran] of [[command], [hidden, command], [hidden]])
        expect(JSON.stringify(stored(end, was, ran))).not.toContain(VALUE);
  });

  it('leaves nothing where it was typed after an exclamation mark', () => {
    const prompt = `<bash-input>${command}</bash-input>`;
    expect(stored(event({ kind: 'turn.started', turnId: 't', prompt }))).toMatchObject({
      prompt: `<bash-input>${hidden}</bash-input>`,
    });
  });
});

describe('the name of a branch', () => {
  const stored = (fields: object) =>
    redactEvent(
      {
        id: 'e1',
        sessionId: 'claude-code:s1',
        ts: '2026-12-30T10:00:00.000Z',
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'transcript' },
        ...fields,
      } as CanonicalEvent,
      createRedactor(),
    ).event;
  const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;

  it.each([
    ['session.started', { cwd: '/repo', gitBranch: `fix/${token}` }],
    ['session.updated', { gitBranch: `fix/${token}` }],
    ['git.snapshot', { root: '/repo', branch: `fix/${token}` }],
  ])('leaves a secret out of %s', (kind, rest) => {
    expect(JSON.stringify(stored({ kind, ...rest }))).not.toContain(token);
  });

  it.each(['fix/token-refresh', 'feature/api-key=rotation', 'user/pass-through-auth', 'main'])(
    'stays as it is without one: %s',
    (gitBranch) => {
      expect(stored({ kind: 'session.updated', gitBranch })).toMatchObject({ gitBranch });
    },
  );
});
