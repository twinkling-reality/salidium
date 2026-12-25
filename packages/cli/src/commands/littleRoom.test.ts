import { rmSync, statfsSync } from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { doctorCommand } from './doctor.ts';
import { statusCommand } from './status.ts';

// The commands read these when they are loaded. There is no agent in this home, and the interface is
// built, so doctor has nothing else to complain about.
const root = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const folder = mkdtempSync(join(tmpdir(), 'salidium-little-room-'));
  const places = ['HOME', 'USERPROFILE', 'SALIDIUM_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
  for (const name of [...places, 'XDG_DATA_HOME', 'PATH']) vi.stubEnv(name, join(folder, name));
  return folder;
});
vi.mock('@salidium/daemon', async (original) => ({
  ...(await original<typeof import('@salidium/daemon')>()),
  defaultUiDist: () => root,
}));
vi.mock('node:fs', async (original) => ({
  ...(await original<typeof import('node:fs')>()),
  statfsSync: vi.fn(),
}));

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** What a command prints and ends with when the disk of the home has 120 MB, and so much of it free. */
async function ask(command: 'status' | 'doctor', megabytes: number, json = false) {
  const free = { bfree: megabytes, bavail: megabytes, files: 1000, ffree: 900 };
  vi.mocked(statfsSync).mockReturnValue({ type: 26, bsize: 1_000_000, blocks: 120, ...free });
  let text = '';
  const printed = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    text += chunk;
    return true;
  });
  const how = { json, quiet: false };
  try {
    const code =
      command === 'status'
        ? await statusCommand({ ...how, watch: false, intervalSeconds: 2 })
        : await doctorCommand({ ...how, bundle: false, dryRun: false });
    return { code, text };
  } finally {
    printed.mockRestore();
  }
}

it('is said by status and doctor in the same words, and nothing is with enough room', async () => {
  const advice =
    "Only 3 MB is left on the disk that holds Salidium's store. Free some space, or Salidium may miss what your agents do.";
  const status = await ask('status', 3);
  expect(status.text).toContain('Health: Needs attention');
  expect(status.text).toContain(`The disk is almost full. ${advice}`);
  const { operations } = JSON.parse((await ask('status', 3, true)).text);
  expect(operations.health.overall).toBe('attention');
  expect(operations.alerts.active).toContainEqual(expect.objectContaining({ detail: advice }));
  const doctor = await ask('doctor', 3);
  expect(doctor.text).toContain(`the disk is almost full. ${advice}`);
  expect(doctor.code).toBe(3);
  expect(JSON.parse((await ask('doctor', 3, true)).text)).toMatchObject({ diskProblem: advice });

  expect((await ask('status', 60)).text).not.toContain('disk is almost full');
  expect(JSON.parse((await ask('doctor', 60, true)).text)).toMatchObject({
    exitCode: 0,
    diskProblem: null,
  });
});
