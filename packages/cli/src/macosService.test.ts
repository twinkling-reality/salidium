import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { byteLabelVectors } from '@salidium/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  activateMacOSService,
  describeMacOSService,
  disableMacOSService,
  inspectMacOSService,
  kickstartManagedDaemon,
  MACOS_DAEMON_LABEL,
  MACOS_MENU_LABEL,
  macOSServicePaths,
  missingNodeAdvice,
  prepareMacOSService,
  renderLaunchAgent,
  resolveMacOSServiceSources,
  resolveStableNodeExecutable,
  type ServiceCommandRunner,
  uninstallMacOSService,
  whyServiceCannotStart,
} from './macosService.ts';

const menuBarSource = readFileSync(
  join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
  'utf8',
);
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-macos-service-'));
  temporaryDirectories.push(path);
  return path;
}

function fixture() {
  const root = temporaryDirectory();
  const userHome = join(root, 'user');
  const home = join(root, 'state');
  const sources = {
    runtime: join(root, 'source', 'salidium.mjs'),
    ui: join(root, 'source', 'ui'),
    menuSource: join(root, 'source', 'SalidiumMenuBar.swift'),
  };
  mkdirSync(sources.ui, { recursive: true });
  writeFileSync(sources.runtime, '#!/usr/bin/env node\n// bundled runtime\n');
  writeFileSync(join(sources.ui, 'index.html'), '<main>Salidium</main>');
  writeFileSync(sources.menuSource, 'import AppKit\n');
  const swiftc = join(root, 'swiftc');
  const node = join(root, 'node');
  writeFileSync(swiftc, 'compiler');
  writeFileSync(node, 'runtime');
  return { root, userHome, home, sources, swiftc, node };
}

function launchctlRunner(swiftc: string) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const loaded = new Set<string>();
  const disabled = new Set<string>();
  let compilerFailure: string | undefined;
  const run: ServiceCommandRunner = (command, args) => {
    calls.push({ command, args });
    if (command === swiftc) {
      if (compilerFailure) return { status: 1, stdout: '', stderr: compilerFailure };
      const output = args.at(-1);
      if (!output) throw new Error('test compiler did not receive an output path');
      writeFileSync(output, 'native binary');
      return { status: 0, stdout: '', stderr: '' };
    }
    const action = args[0];
    const target = args[1] ?? '';
    if (action === 'print-disabled') {
      return {
        status: 0,
        stdout: [...disabled].map((label) => `"${label}" => disabled`).join('\n'),
        stderr: '',
      };
    }
    if (action === 'print') return { status: loaded.has(target) ? 0 : 113, stdout: '', stderr: '' };
    if (action === 'enable') {
      disabled.delete(target.split('/').at(-1) ?? '');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (action === 'disable') {
      disabled.add(target.split('/').at(-1) ?? '');
      return { status: 0, stdout: '', stderr: '' };
    }
    if (action === 'bootstrap') {
      const label = basename(args[2] ?? '').replace(/\.plist$/, '');
      loaded.add(`gui/501/${label}`);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (action === 'bootout') {
      loaded.delete(target);
      return { status: 0, stdout: '', stderr: '' };
    }
    if (action === 'kickstart')
      return { status: loaded.has(target) ? 0 : 113, stdout: '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  return {
    run,
    calls,
    loaded,
    disabled,
    failCompiler(message: string | undefined) {
      compilerFailure = message;
    },
  };
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('macOS always-on service', () => {
  it('finds packaged service sources when npm launches the bundle through a bin symlink', () => {
    const root = temporaryDirectory();
    const bundle = join(root, 'node_modules', 'salidium', 'bundle');
    const bin = join(root, 'node_modules', '.bin');
    mkdirSync(join(bundle, 'ui'), { recursive: true });
    mkdirSync(join(bundle, 'native'));
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bundle, 'salidium.mjs'), '#!/usr/bin/env node\n');
    writeFileSync(join(bundle, 'ui', 'index.html'), '<main>Salidium</main>');
    writeFileSync(join(bundle, 'native', 'SalidiumMenuBar.swift'), 'import AppKit\n');
    const installedBin = join(bin, 'salidium');
    symlinkSync(join('..', 'salidium', 'bundle', 'salidium.mjs'), installedBin);
    const installedBundle = realpathSync(bundle);

    expect(resolveMacOSServiceSources(installedBin)).toEqual({
      runtime: join(installedBundle, 'salidium.mjs'),
      ui: join(installedBundle, 'ui'),
      menuSource: join(installedBundle, 'native', 'SalidiumMenuBar.swift'),
    });
  });

  it('prefers a stable PATH symlink to a versioned Node executable', () => {
    const root = temporaryDirectory();
    const versioned = join(root, 'Cellar', 'node', '24.1.0', 'bin', 'node');
    const stableBin = join(root, 'bin');
    mkdirSync(join(root, 'Cellar', 'node', '24.1.0', 'bin'), { recursive: true });
    mkdirSync(stableBin);
    writeFileSync(versioned, 'node');
    const stable = join(stableBin, 'node');
    symlinkSync(versioned, stable);
    expect(resolveStableNodeExecutable(versioned, { PATH: stableBin })).toBe(stable);
  });

  it('renders escaped, crash-only restart LaunchAgents', () => {
    const plist = renderLaunchAgent({
      label: 'com.salidium.test',
      programArguments: ['/A & B/node', '<runtime>', 'daemon'],
      environment: { HOME: "/Users/O'Neil & Co" },
      stdoutPath: '/tmp/a>b',
      stderrPath: '/tmp/a>b',
      aquaOnly: true,
    });
    expect(plist).toContain('<string>/A &amp; B/node</string>');
    expect(plist).toContain('<string>&lt;runtime&gt;</string>');
    expect(plist).toContain('<string>/Users/O&apos;Neil &amp; Co</string>');
    expect(plist).toContain('<key>SuccessfulExit</key>\n    <false/>');
    expect(plist).toContain('<key>LimitLoadToSessionType</key>\n  <string>Aqua</string>');
    expect(plist).toContain('<key>ProcessType</key>\n  <string>Standard</string>');
  });

  it.skipIf(process.platform === 'win32')(
    'starts the compiler without the programs of a project',
    () => {
      const value = fixture();
      const bin = join(value.root, 'node_modules', '.bin');
      mkdirSync(bin, { recursive: true });
      const script = `#!/bin/sh\necho "$PATH" > '${value.root}/path'\nfor out; do :; done\necho binary > "$out"\n`;
      writeFileSync(value.swiftc, script);
      chmodSync(value.swiftc, 0o755);
      prepareMacOSService({
        home: value.home,
        userHome: value.userHome,
        platform: 'darwin',
        uid: 501,
        nodeExecutable: value.node,
        launchctl: '/bin/true',
        swiftc: value.swiftc,
        sources: value.sources,
        environment: { PATH: `${bin}:.:/usr/bin:/bin` },
        version: '1.2.3',
      });
      const path = readFileSync(join(value.root, 'path'), 'utf8');
      expect(path).toContain('/usr/bin');
      expect(path).not.toContain('node_modules');
      expect(path.split(':')).not.toContain('.');
    },
  );

  it('stages a private stable runtime and never writes the daemon token to login files', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    const paths = prepareMacOSService({
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin',
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      sources: value.sources,
      environment: {
        PATH: `${join(value.root, 'node_modules', '.bin')}:/usr/bin:/bin`,
        SALIDIUM_PORT: '49111',
        SALIDIUM_EXTRA_CLAUDE_DIRS: '/data/claude-confined/*',
        SALIDIUM_EXTRA_CODEX_HOMES: '/data/codex-home:/data/codex-confined/*',
        SALIDIUM_EXTRA_OPENCODE_STORES: '/data/opencode-sandbox-*/data/opencode/opencode.db',
        CLAUDE_CONFIG_DIR: '/data/claude',
        CODEX_HOME: '/data/codex',
        XDG_DATA_HOME: '/data/share',
      },
      version: '1.2.3',
      now: () => 1_700_000_000_000,
      run: launchctl.run,
    });

    expect(readFileSync(paths.runtime, 'utf8')).toContain('bundled runtime');
    const compilerCall = launchctl.calls.find(({ command }) => command === value.swiftc);
    expect(compilerCall?.args).toEqual(
      expect.arrayContaining([
        '-framework',
        'AppKit',
        '-framework',
        'Foundation',
        '-framework',
        'WebKit',
        '__info_plist',
      ]),
    );
    expect(readFileSync(join(paths.current, 'Info.plist'), 'utf8')).toContain(
      '<string>Salidium</string>',
    );
    expect(JSON.parse(readFileSync(join(paths.current, 'package.json'), 'utf8'))).toMatchObject({
      version: '1.2.3',
      private: true,
    });
    expect(readFileSync(join(paths.ui, 'index.html'), 'utf8')).toContain('Salidium');
    expect(readFileSync(paths.menuBinary, 'utf8')).toBe('native binary');
    expect(statSync(paths.runtime).mode & 0o777).toBe(0o700);
    expect(statSync(paths.menuBinary).mode & 0o777).toBe(0o700);
    expect(statSync(paths.daemonLauncher).mode & 0o777).toBe(0o700);
    expect(statSync(paths.menuLauncher).mode & 0o777).toBe(0o700);
    expect(statSync(paths.daemonPlist).mode & 0o777).toBe(0o600);
    const daemonPlist = readFileSync(paths.daemonPlist, 'utf8');
    const menuPlist = readFileSync(paths.menuPlist, 'utf8');
    expect(daemonPlist).toContain(paths.daemonLauncher);
    expect(daemonPlist).toContain('<key>SALIDIUM_PORT</key>\n      <string>49111</string>');
    expect(daemonPlist).toContain(
      '<key>SALIDIUM_EXTRA_CLAUDE_DIRS</key>\n      <string>/data/claude-confined/*</string>',
    );
    expect(daemonPlist).toContain(
      '<key>SALIDIUM_EXTRA_CODEX_HOMES</key>\n      <string>/data/codex-home:/data/codex-confined/*</string>',
    );
    expect(daemonPlist).toContain(
      '<key>SALIDIUM_EXTRA_OPENCODE_STORES</key>\n      <string>/data/opencode-sandbox-*/data/opencode/opencode.db</string>',
    );
    // Without these the service would read other agent folders than the shell it was set up from.
    for (const [name, folder] of [
      ['CLAUDE_CONFIG_DIR', '/data/claude'],
      ['CODEX_HOME', '/data/codex'],
      ['XDG_DATA_HOME', '/data/share'],
    ])
      expect(daemonPlist).toContain(`<key>${name}</key>\n      <string>${folder}</string>`);
    expect(daemonPlist).toContain('<string>/usr/bin:/bin:/usr/sbin:/sbin</string>');
    expect(daemonPlist).not.toContain('node_modules/.bin');
    expect(`${daemonPlist}${menuPlist}`).not.toContain('token');
    expect(menuPlist).toContain(paths.menuLauncher);
    expect(readFileSync(paths.daemonLauncher, 'utf8')).toContain(paths.runtime);
    expect(readFileSync(paths.daemonLauncher, 'utf8')).toContain('1048576');
    expect(readFileSync(paths.menuLauncher, 'utf8')).toContain(paths.menuBinary);
    expect(`${daemonPlist}${menuPlist}`).toContain('<string>/dev/null</string>');
    expect(JSON.parse(readFileSync(paths.manifest, 'utf8'))).toMatchObject({
      version: 1,
      salidiumVersion: '1.2.3',
      labels: [MACOS_DAEMON_LABEL, MACOS_MENU_LABEL],
    });
  });

  it.each([
    ['127.0.0.1:11500', 'http://127.0.0.1:11500'],
    ['localhost:11500', 'http://127.0.0.1:11500'],
    ['http://[::1]:11500', 'http://[::1]:11500'],
    ['0.0.0.0', undefined],
    ['192.168.1.20:11434', undefined],
    ['http://sam:pass@127.0.0.1:11434', undefined],
    ['', undefined],
    [undefined, undefined],
  ])('takes the address of a local Ollama along, and only such a one: %s', (set, kept) => {
    const value = fixture();
    const paths = prepareMacOSService({
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin',
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      sources: value.sources,
      environment: { PATH: '/usr/bin:/bin', ...(set === undefined ? {} : { OLLAMA_HOST: set }) },
      run: launchctlRunner(value.swiftc).run,
    });
    const written = /<key>OLLAMA_HOST<\/key>\s*<string>([^<]*)<\/string>/;
    expect(written.exec(readFileSync(paths.daemonPlist, 'utf8'))?.[1]).toBe(kept);
  });

  it('keeps the previous runtime active when native compilation fails', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    const options = {
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin' as const,
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      sources: value.sources,
      version: '1.0.0',
      run: launchctl.run,
    };
    const paths = prepareMacOSService(options);
    writeFileSync(value.sources.runtime, '// replacement that must not be installed\n');
    launchctl.failCompiler('deliberate compiler failure');
    expect(() => prepareMacOSService(options)).toThrow('deliberate compiler failure');
    expect(readFileSync(paths.runtime, 'utf8')).toContain('bundled runtime');
  });

  it('leaves no false installation marker after a first-build failure', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    launchctl.failCompiler('compiler unavailable');
    expect(() =>
      prepareMacOSService({
        home: value.home,
        userHome: value.userHome,
        platform: 'darwin',
        uid: 501,
        nodeExecutable: value.node,
        swiftc: value.swiftc,
        sources: value.sources,
        run: launchctl.run,
      }),
    ).toThrow('compiler unavailable');
    expect(existsSync(macOSServicePaths(value.home, value.userHome).root)).toBe(false);
  });

  it('enables, loads, kickstarts, disables, and uninstalls only its managed files', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    const options = {
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin' as const,
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      launchctl: '/bin/launchctl',
      sources: value.sources,
      run: launchctl.run,
    };
    const paths = prepareMacOSService(options);
    const data = join(value.home, 'salidium.db');
    writeFileSync(data, 'user data');
    activateMacOSService(options);
    expect(inspectMacOSService(options)).toMatchObject({
      installed: true,
      enabled: true,
      daemonLoaded: true,
      menuLoaded: true,
    });
    expect(kickstartManagedDaemon(options)).toEqual({ kind: 'started' });

    disableMacOSService(options);
    expect(inspectMacOSService(options)).toMatchObject({
      installed: true,
      enabled: false,
      daemonLoaded: false,
      menuLoaded: false,
    });
    uninstallMacOSService(options);
    expect(existsSync(paths.root)).toBe(false);
    expect(existsSync(paths.daemonPlist)).toBe(false);
    expect(existsSync(paths.menuPlist)).toBe(false);
    expect(readFileSync(data, 'utf8')).toBe('user data');
  });

  it('refuses to start a supervised runtime from a different CLI version', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    const options = {
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin' as const,
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      sources: value.sources,
      version: '1.0.0',
      run: launchctl.run,
    };
    prepareMacOSService(options);
    const message =
      'the always-on runtime is 1.0.0, but this CLI is 2.0.0; run `npx salidium service install` to update it';
    // Known before a daemon is stopped for a restart, which this would leave without a successor.
    expect(whyServiceCannotStart({ ...options, version: '2.0.0' })).toBe(message);
    expect(whyServiceCannotStart(options)).toBeUndefined();
    expect(kickstartManagedDaemon({ ...options, version: '2.0.0' })).toEqual({
      kind: 'failed',
      message,
    });
    expect(launchctl.calls.some(({ args }) => args[0] === 'kickstart')).toBe(false);
  });

  describe('when the Node.js of the service is removed, as nvm does', () => {
    function installed() {
      const value = fixture();
      const launchctl = launchctlRunner(value.swiftc);
      const options = {
        home: value.home,
        userHome: value.userHome,
        platform: 'darwin' as const,
        uid: 501,
        nodeExecutable: value.node,
        swiftc: value.swiftc,
        sources: value.sources,
        version: '1.0.0',
        run: launchctl.run,
      };
      const paths = prepareMacOSService(options);
      activateMacOSService(options);
      const rewriteManifest = (change: (manifest: Record<string, unknown>) => void) => {
        const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'));
        change(manifest);
        writeFileSync(paths.manifest, JSON.stringify(manifest));
      };
      return { ...value, launchctl, options, paths, rewriteManifest };
    }

    it('says so, names the repair, and does not ask launchd for a start that must fail', () => {
      const { node, options, launchctl } = installed();
      expect(inspectMacOSService(options)).toMatchObject({
        nodeExecutable: node,
        nodeMissing: false,
      });
      expect(whyServiceCannotStart(options)).toBeUndefined();
      expect(describeMacOSService(inspectMacOSService(options))).toContain(`Node.js: ${node}`);

      rmSync(node);
      const advice = `Always-on mode cannot start Salidium any more, because its Node.js is gone (${node}). \`npx salidium service install\` repairs it.`;
      const state = inspectMacOSService(options);
      expect(state).toMatchObject({ enabled: true, daemonLoaded: true, nodeMissing: true });
      expect(describeMacOSService(state)).toContain(advice);
      expect(whyServiceCannotStart(options)).toBe(advice);
      expect(kickstartManagedDaemon(options)).toEqual({ kind: 'failed', message: advice });
      expect(launchctl.calls.some(({ args }) => args[0] === 'kickstart')).toBe(false);
    });

    it('is well again after the next installation with the Node.js of that moment', () => {
      const { node, options } = installed();
      rmSync(node);
      const next = `${node}-next`;
      writeFileSync(next, 'runtime');
      prepareMacOSService({ ...options, nodeExecutable: next });
      expect(inspectMacOSService(options)).toMatchObject({
        nodeExecutable: next,
        nodeMissing: false,
      });
      expect(kickstartManagedDaemon(options)).toEqual({ kind: 'started' });
    });

    it('follows a link that stays while its target is replaced, as Homebrew does', () => {
      const { root, options } = installed();
      const [first, second, link] = ['cellar-1', 'cellar-2', 'link'].map((name) =>
        join(root, name),
      ) as [string, string, string];
      writeFileSync(first, 'runtime');
      symlinkSync(first, link);
      prepareMacOSService({ ...options, nodeExecutable: link });
      rmSync(first);
      expect(inspectMacOSService(options).nodeMissing).toBe(true);
      rmSync(link);
      writeFileSync(second, 'runtime');
      symlinkSync(second, link);
      expect(inspectMacOSService(options)).toMatchObject({
        nodeExecutable: link,
        nodeMissing: false,
      });
    });

    it.each([
      ['is absent, as after an installation by 0.9.0', undefined],
      ['is no text', 7],
      ['is empty', ''],
      ['is no full path', 'bin/node'],
    ])('is not known, and never gone, when the path %s', (_, nodeExecutable) => {
      const { node, options, rewriteManifest } = installed();
      rmSync(node);
      rewriteManifest((manifest) => {
        manifest.nodeExecutable = nodeExecutable;
      });
      const state = inspectMacOSService(options);
      expect(state).toMatchObject({ installed: true, nodeExecutable: null, nodeMissing: false });
      const lines = describeMacOSService(state);
      expect(lines).toContain('Node.js: not known');
      expect(lines.join('\n')).not.toMatch(/gone/);
      expect(whyServiceCannotStart(options)).toBeUndefined();
      expect(kickstartManagedDaemon(options)).toEqual({ kind: 'started' });
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'does not call a Node.js gone when its folder may not be read',
      () => {
        const { root, options } = installed();
        const folder = join(root, 'closed');
        mkdirSync(folder);
        writeFileSync(join(folder, 'node'), 'runtime');
        prepareMacOSService({ ...options, nodeExecutable: join(folder, 'node') });
        chmodSync(folder, 0o000);
        try {
          expect(inspectMacOSService(options).nodeMissing).toBe(false);
        } finally {
          chmodSync(folder, 0o700);
        }
      },
    );

    it('keeps out of the way of a Salidium that runs without the switched off service', () => {
      const { node, options } = installed();
      disableMacOSService(options);
      rmSync(node);
      expect(inspectMacOSService(options)).toMatchObject({ enabled: false, nodeMissing: true });
      expect(whyServiceCannotStart(options)).toBeUndefined();
      expect(kickstartManagedDaemon(options)).toEqual({ kind: 'disabled' });
    });
  });

  it('refuses to overwrite an unowned service directory', () => {
    const value = fixture();
    const paths = macOSServicePaths(value.home, value.userHome);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(join(paths.root, 'someone-elses-file'), 'keep');
    expect(() =>
      prepareMacOSService({
        home: value.home,
        userHome: value.userHome,
        platform: 'darwin',
        uid: 501,
        nodeExecutable: value.node,
        swiftc: value.swiftc,
        sources: value.sources,
        run: launchctlRunner(value.swiftc).run,
      }),
    ).toThrow("without Salidium's ownership marker");
    expect(readFileSync(join(paths.root, 'someone-elses-file'), 'utf8')).toBe('keep');
  });

  it('removes its login items after the folder with their files was deleted, and only its own', () => {
    const value = fixture();
    const launchctl = launchctlRunner(value.swiftc);
    const options = {
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin' as const,
      uid: 501,
      nodeExecutable: value.node,
      swiftc: value.swiftc,
      sources: value.sources,
      run: launchctl.run,
    };
    const paths = prepareMacOSService(options);
    activateMacOSService(options);
    expect(inspectMacOSService(options)).toMatchObject({ installed: true, leftBehind: false });
    // The files are still there, so something other than a deleted folder took the marker away.
    rmSync(paths.manifest);
    expect(inspectMacOSService(options).leftBehind).toBe(false);
    rmSync(value.home, { recursive: true });
    expect(inspectMacOSService(options)).toMatchObject({ installed: false, leftBehind: true });
    uninstallMacOSService(options);
    expect(launchctl.loaded.size).toBe(0);
    expect(existsSync(paths.daemonPlist) || existsSync(paths.menuPlist)).toBe(false);
    expect(inspectMacOSService(options).leftBehind).toBe(false);

    writeFileSync(paths.daemonPlist, '<string>/someone/else</string>');
    expect(inspectMacOSService(options).leftBehind).toBe(false);
    expect(() => uninstallMacOSService(options)).toThrow("without Salidium's ownership marker");
    expect(readFileSync(paths.daemonPlist, 'utf8')).toBe('<string>/someone/else</string>');
  });
});

/*
 * The menu bar renders bytes the same way the app and the CLI do.
 *
 * It used `ByteCountFormatter` with `.file`, which is decimal, while `formatBytes` in
 * `@salidium/core` is binary. One store read at one instant was "1.07 GB" in the menu and
 * "1.00 GiB" in the window that menu opens, and nothing on either surface said which convention
 * produced it.
 *
 * Swift cannot import the module, so this reads the source and checks that every unit and
 * precision `byteLabelVectors` implies is present in it. That catches the drift that actually
 * happens, which is one side being changed and the other forgotten; it does not execute the Swift,
 * so it cannot catch a wrong threshold. The vectors were verified against a real `swift` run when
 * the function was written.
 */
describe('menu bar byte rendering', () => {
  it('uses the units and precision the shared formatter produces', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
      'utf8',
    );
    const body = /private static func byteLabel[\s\S]*?\n {4}}/.exec(swift)?.[0];
    expect(body).toBeDefined();

    const expected = new Set(
      byteLabelVectors.map(([, label]) => {
        const [value = '', unit] = label.split(' ');
        const decimals = value.includes('.') ? (value.split('.')[1]?.length ?? 0) : 0;
        return unit === 'B' ? 'B' : `%.${decimals}f ${unit}`;
      }),
    );
    for (const form of expected) {
      if (form === 'B') expect(body).toContain(') B"');
      else expect(body).toContain(form);
    }
    expect(body).not.toContain('ByteCountFormatter');
  });

  /*
   * What the menu says and does then is seen in the walk on a real Mac. Here is only what the walk
   * cannot see: that both take the sentence from one place, and that the times fit together.
   */
  it('gives the menu bar the sentence of the commands for a Node.js that is gone', () => {
    const value = fixture();
    const node = join(value.root, "o'brien node");
    writeFileSync(node, 'runtime');
    const options = {
      home: value.home,
      userHome: value.userHome,
      platform: 'darwin' as const,
      uid: 501,
      nodeExecutable: node,
      swiftc: value.swiftc,
      sources: value.sources,
      run: launchctlRunner(value.swiftc).run,
    };
    const paths = prepareMacOSService(options);
    rmSync(node);
    const sentence = missingNodeAdvice(inspectMacOSService(options)) ?? 'no sentence';
    const quoted = `'${sentence.replaceAll("'", `'\\''`)}'`;
    expect(readFileSync(paths.menuLauncher, 'utf8')).toContain(`'--node-gone' ${quoted} `);
    expect(menuBarSource).toContain('values["--node-gone"]');
  });

  it('lets the menu bar wait longer for a start than the command itself waits', () => {
    const limit = /runCLI\(\["start"\][^)]*limit: (\d+)/.exec(menuBarSource)?.[1];
    const shared = readFileSync(join(import.meta.dirname, 'commands', 'shared.ts'), 'utf8');
    const busy = /BUSY_WAIT_MS = ([\d_]+)/.exec(shared)?.[1]?.replaceAll('_', '');
    // A minute for a busy Salidium, then ten seconds for the new one.
    expect(Number(limit) * 1000).toBeGreaterThan(Number(busy) + 10_000);
  });

  it('hosts a native WKWebView window with regular activation while open and releases it on close while keeping Open in Browser', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
      'utf8',
    );
    expect(swift).toContain('import WebKit');
    expect(swift).toContain('NSWindow(');
    expect(swift).toContain('WKWebView(');
    expect(swift).toContain('NSApp.setActivationPolicy(.regular)');
    expect(swift).toContain('NSApp.setActivationPolicy(.accessory)');
    expect(swift).toContain('webView = nil');
    expect(swift).toContain('mainWindow = nil');
    expect(swift).toContain('title: "Open in Browser"');
    expect(swift).toContain('#selector(openInBrowser)');
  });

  it('pairs a device only through the command that asks, and never with the owner token', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
      'utf8',
    );
    const body = /@objc func pairCompanionDisplay\(\)[\s\S]*?\n {4}}/.exec(swift)?.[0] ?? '';
    const asks = body.indexOf('guard confirmOpeningToNetwork(');
    const agrees = body.indexOf('"--yes"');
    expect(asks).toBeGreaterThan(0);
    expect(agrees).toBeGreaterThan(asks);
    expect(body).not.toContain('token');
  });

  it('preserves symlinked node PATH dirs and skips ephemeral fnm_multishells', () => {
    const root = temporaryDirectory();
    const cellarBin = join(root, 'brew', 'Cellar', 'node@24', '24.1.0', 'bin');
    const optLink = join(root, 'brew', 'opt', 'node@24');
    const multiBin = join(root, 'fnm_multishells', '12345_99999', 'bin');
    mkdirSync(cellarBin, { recursive: true });
    mkdirSync(join(root, 'brew', 'opt'), { recursive: true });
    mkdirSync(multiBin, { recursive: true });
    const realNode = join(cellarBin, 'node');
    writeFileSync(realNode, 'node');
    chmodSync(realNode, 0o755);
    symlinkSync(join(root, 'brew', 'Cellar', 'node@24', '24.1.0'), optLink);
    symlinkSync(realNode, join(multiBin, 'node'));

    const optBin = join(optLink, 'bin');
    expect(
      resolveStableNodeExecutable(realNode, {
        PATH: `${multiBin}:${optBin}`,
      }),
    ).toBe(join(optBin, 'node'));
    expect(
      resolveStableNodeExecutable(join(multiBin, 'node'), {
        PATH: multiBin,
      }),
    ).not.toContain('fnm_multishells');
  });

  it('handles directory plist paths safely and reports leftBehind, corrupt manifest, and version mismatch', () => {
    const { userHome, home, swiftc } = fixture();
    const { run } = launchctlRunner(swiftc);
    const paths = macOSServicePaths(home, userHome);
    mkdirSync(paths.daemonPlist, { recursive: true });
    const dirState = inspectMacOSService({ home, userHome, platform: 'darwin', uid: 501, run });
    expect(dirState.leftBehind).toBe(false);

    rmSync(paths.daemonPlist, { recursive: true, force: true });
    writeFileSync(
      paths.daemonPlist,
      `<plist><string>${paths.daemonLauncher}</string></plist>\n`,
      'utf8',
    );
    const leftState = inspectMacOSService({ home, userHome, platform: 'darwin', uid: 501, run });
    expect(leftState.leftBehind).toBe(true);
    expect(describeMacOSService(leftState).join('\n')).toContain('service uninstall');

    mkdirSync(paths.root, { recursive: true });
    writeFileSync(paths.manifest, '{broken', 'utf8');
    const corrupt = inspectMacOSService({ home, userHome, platform: 'darwin', uid: 501, run });
    expect(corrupt.manifestInvalid).toBe(true);
    expect(describeMacOSService(corrupt).join('\n')).toContain('invalid');
  });

  it('drains CLI stderr asynchronously, reports turnOffAlwaysOn errors, and runs capture off main thread with timeout', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
      'utf8',
    );
    expect(swift).toContain('readabilityHandler');
    expect(swift).toContain('DispatchQueue.global');
    expect(swift).toContain('turnOffAlwaysOn');
    const turnOff = /@objc private func turnOffAlwaysOn\(\)[\s\S]*?\n {4}}/.exec(swift)?.[0] ?? '';
    expect(turnOff).toContain('label:');
    expect(turnOff).toContain('limit:');
    expect(swift).not.toContain('process.standardError = FileHandle.nullDevice');
  });

  it('clears pipe handlers on EOF, synchronizes teardown with DispatchGroup, breaks launch-failure retain cycle, and weakly captures self in pairCompanionDisplay', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '..', 'native', 'SalidiumMenuBar.swift'),
      'utf8',
    );
    const runCli = /private func runCLI\([\s\S]*?\n {4}}/.exec(swift)?.[0] ?? '';
    expect(runCli).toContain('DispatchGroup()');
    expect(runCli).toContain('readabilityHandler = nil');
    expect(runCli).toContain('if chunk.isEmpty');
    expect(runCli).toContain('process.terminationHandler = nil');

    const runCapture = /private func runCliCaptureJson\([\s\S]*?\n {4}}/.exec(swift)?.[0] ?? '';
    expect(runCapture).toContain('DispatchGroup()');
    const eofClears =
      runCapture.match(/if chunk\.isEmpty \{[\s\S]*?readabilityHandler = nil/g) ?? [];
    expect(eofClears.length).toBeGreaterThanOrEqual(2);
    expect(runCapture).toContain(
      'catch {\n                workItem.cancel()\n                process.terminationHandler = nil',
    );

    const pairBody = /@objc func pairCompanionDisplay\(\)[\s\S]*?\n {4}}/.exec(swift)?.[0] ?? '';
    expect(pairBody).not.toContain('let confirmOpeningToNetwork = self.confirmOpeningToNetwork');
    expect(pairBody).toContain('{ [weak self] refusal in');
  });
});
