import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectMacOSService } from '../macosService.ts';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('takes an empty SALIDIUM_HOME for none, and not for the current folder', async () => {
  vi.stubEnv('SALIDIUM_HOME', '');
  vi.resetModules();
  const { salidiumHome } = await import('./shared.ts');
  expect(salidiumHome).toBe(join(homedir(), '.salidium'));
  const service = inspectMacOSService({
    environment: { SALIDIUM_HOME: '' },
    userHome: '/u',
    platform: 'linux',
  });
  expect(service.paths.root).toBe(join('/u', '.salidium', 'service'));
}, 30_000);
