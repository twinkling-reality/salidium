import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loginCopyIsOlder, loginStartControl, loginStartState } from './loginStart.ts';
import {
  describeMacOSService,
  inspectMacOSService,
  leaveMacOSServiceAtLogin,
  MACOS_DAEMON_LABEL,
  MACOS_MENU_LABEL,
  macOSServicePaths,
  startMacOSServiceAtLogin,
} from './macosService.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-login-start-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A computer of its own: no call here reaches the real login items. */
function computer({ tools = true, screen = true } = {}) {
  const source = join(root, 'source');
  mkdirSync(join(source, 'ui'), { recursive: true });
  for (const file of ['salidium.mjs', 'ui/index.html', 'SalidiumMenuBar.swift', 'swiftc', 'node'])
    writeFileSync(join(source, file), file);
  const loaded = new Set<string>();
  const disabled = new Set<string>();
  const calls: string[] = [];
  const said = { status: 0, stdout: '', stderr: '' };
  const swiftc = join(source, 'swiftc');
  const options = {
    home: join(root, 'state'),
    userHome: join(root, 'user'),
    platform: 'darwin' as const,
    uid: 501,
    environment: {},
    currentScript: join(source, 'salidium.mjs'),
    nodeExecutable: join(source, 'node'),
    swiftc,
    version: '9.9.9',
    run: (command: string, args: string[]) => {
      const label = basename(args.at(-1) ?? '', '.plist');
      calls.push([basename(command), args[0] === '-swift-version' ? '' : args[0], label].join(' '));
      if (command === swiftc) writeFileSync(args.at(-1) ?? '', 'program');
      else if (command.endsWith('xcode-select')) return { ...said, status: tools ? 0 : 2 };
      else if (args[0] === 'print-disabled')
        return { ...said, stdout: [...disabled].map((one) => `"${one}" => disabled`).join('\n') };
      else if (args[0] === 'print') return { ...said, status: loaded.has(label) ? 0 : 113 };
      else if (args[0] === 'enable') disabled.delete(label);
      else if (args[0] === 'disable') disabled.add(label);
      else if (args[0] === 'bootstrap' && !screen) return { ...said, status: 125 };
      else if (args[0] === 'bootstrap') loaded.add(label);
      else if (args[0] === 'bootout') loaded.delete(label);
      return said;
    },
  };
  return {
    options,
    loaded,
    disabled,
    calls,
    paths: macOSServicePaths(options.home, options.userHome),
  };
}

it('starts at the next login and shows the icon, and leaves the daemon that runs alone', () => {
  const { options, loaded, calls, paths } = computer();
  expect(loginStartState(options)).toEqual({ state: 'off', lacks: null });
  startMacOSServiceAtLogin(options);
  expect(loginStartState(options)).toEqual({ state: 'on', lacks: null });
  expect([...loaded]).toEqual([MACOS_MENU_LABEL]);
  expect(readFileSync(paths.daemonPlist, 'utf8')).toContain('<key>RunAtLoad</key>\n  <true/>');
  const touched = calls.filter((call) => /boot|kick/.test(call) && call.includes('daemon'));
  expect(touched).toEqual([]);

  const told = () => describeMacOSService(inspectMacOSService(options), options.version);
  expect(told()).toContain('Daemon service: starts at the next login');
  loaded.add(MACOS_DAEMON_LABEL);
  expect(told()).toContain('Daemon service: loaded');
  loaded.delete(MACOS_DAEMON_LABEL);
  leaveMacOSServiceAtLogin(options);
  expect(told()).toContain('Daemon service: not loaded');
});

it('turns it off without ending the daemon, and on again without building anything', () => {
  const { options, loaded, disabled, calls } = computer();
  startMacOSServiceAtLogin(options);
  // As after the next login, when macOS started both.
  loaded.add(MACOS_DAEMON_LABEL);
  leaveMacOSServiceAtLogin(options);
  expect(loginStartState(options)).toEqual({ state: 'off', lacks: null });
  expect([...loaded]).toEqual([MACOS_DAEMON_LABEL]);
  expect([...disabled].sort()).toEqual([MACOS_DAEMON_LABEL, MACOS_MENU_LABEL]);

  calls.length = 0;
  startMacOSServiceAtLogin(options);
  expect(loginStartState(options).state).toBe('on');
  expect([...loaded].sort()).toEqual([MACOS_DAEMON_LABEL, MACOS_MENU_LABEL]);
  expect(calls.filter((call) => call.startsWith('swiftc'))).toEqual([]);
});

it('is off when it says that it failed, as on a Mac on whose screen nobody is logged in', () => {
  const { options } = computer({ screen: false });
  expect(() => startMacOSServiceAtLogin(options)).toThrow('starting the Salidium menu bar failed');
  expect(loginStartState(options)).toEqual({ state: 'off', lacks: null });
});

it('builds it anew for another version, and shows the new icon', () => {
  const { options, calls } = computer();
  startMacOSServiceAtLogin(options);
  leaveMacOSServiceAtLogin(options);
  calls.length = 0;
  startMacOSServiceAtLogin({ ...options, version: '9.9.10' });
  expect(calls.some((call) => call.startsWith('swiftc'))).toBe(true);
  expect(calls).toContain(`launchctl bootstrap ${MACOS_MENU_LABEL}`);
});

it('is taken along by a newer program, and by no other, as long as it is on', () => {
  const { options } = computer();
  const isOlderThan = (version: string) => loginCopyIsOlder({ ...options, version });
  expect(isOlderThan('9.9.10')).toBe(false);
  startMacOSServiceAtLogin(options);
  expect(['9.9.8', '9.9.9', '9.9.10', '10.0.0'].map(isOlderThan)).toEqual([
    false,
    false,
    true,
    true,
  ]);
  leaveMacOSServiceAtLogin(options);
  expect(isOlderThan('9.9.10')).toBe(false);
});

it('asks for the developer tools, and never starts the stand-in for the compiler to find out', () => {
  const { options, calls } = computer({ tools: false });
  expect(loginStartState(options)).toEqual({ state: 'off', lacks: 'developer-tools' });
  expect(calls.filter((call) => call.startsWith('swiftc'))).toEqual([]);
});

it('is not offered on another system, outside the package, or beside login items of another', () => {
  const { options, paths } = computer();
  const unavailable = { state: 'unavailable', lacks: null };
  expect(loginStartState({ ...options, platform: 'linux' })).toEqual(unavailable);
  expect(loginStartState({ ...options, currentScript: join(root, 'main.ts') })).toEqual(
    unavailable,
  );
  mkdirSync(paths.launchAgents, { recursive: true });
  writeFileSync(paths.daemonPlist, '<plist>another folder</plist>');
  expect(loginStartState(options)).toEqual(unavailable);
  expect(() => startMacOSServiceAtLogin(options)).toThrow('they were not changed');
  expect(readFileSync(paths.daemonPlist, 'utf8')).toBe('<plist>another folder</plist>');
});

it('runs the private command, one after the other, and passes on what it said', async () => {
  const script = join(root, 'salidium.mjs');
  const written = join(root, 'asked');
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
     const [, , command, to] = process.argv;
     const busy = ${JSON.stringify(join(root, 'busy'))};
     if (existsSync(busy)) { console.error('two at once'); process.exit(1); }
     writeFileSync(busy, '');
     await new Promise((done) => setTimeout(done, 100));
     rmSync(busy);
     appendFileSync(${JSON.stringify(written)}, command + ' ' + to + '\\n');
     if (to === 'off') { console.error('launchctl said no'); process.exit(1); }`,
  );
  const control = loginStartControl({ currentScript: script, environment: process.env });
  const off = control.set(false);
  const on = control.set(true);
  await expect(off).rejects.toThrow('launchctl said no');
  await on;
  expect(readFileSync(written, 'utf8')).toBe('__login-start off\n__login-start on\n');
});

it('finds the program through the link that npm makes', () => {
  const { options } = computer();
  const link = join(root, 'salidium');
  symlinkSync(options.currentScript, link);
  expect(existsSync(link)).toBe(true);
  expect(loginStartState({ ...options, currentScript: link }).state).toBe('off');
});
