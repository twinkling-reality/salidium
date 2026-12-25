import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-login-service-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
// The real one would ask launchd of this computer.
vi.mock('../macosService.ts', async (original) => ({
  ...(await original<typeof import('../macosService.ts')>()),
  kickstartManagedDaemon: () => ({ kind: 'started' }),
}));
const { ensureDaemon } = await import('./shared.ts');

afterAll(() => {
  delete process.env.SALIDIUM_HOME;
  rmSync(home, { recursive: true, force: true });
});

it('says what to do when the login service has not got Salidium to answer', async () => {
  await expect(ensureDaemon()).rejects.toThrow(
    new Error(
      `The login service was asked to start Salidium, which has not answered yet. Look again in a minute: npx salidium status. If it is stopped then, the reason is in ${join(home, 'daemon-startup.log')}`,
    ),
  );
}, 60_000);
