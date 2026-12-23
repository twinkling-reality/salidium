import {
  type CompanionStatus,
  enableCompanionMode,
  issueCompanionCredential,
} from '../../packages/daemon/dist/index.js';

/**
 * Pairs a device with a running daemon the way `salidium companion pair` does, on loopback. The
 * address is the paired devices' own: the main one refuses them.
 */
export async function pairDevice(
  daemon: { url: string; token: string; salidiumHome: string },
  name: string,
): Promise<{ url: string; token: string }> {
  enableCompanionMode(daemon.salidiumHome, { bindHost: '127.0.0.1' });
  const response = await fetch(`${daemon.url}/api/companion`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  const status = (await response.json()) as CompanionStatus;
  if (status.state !== 'listening') throw new Error(`no companion address: ${status.state}`);
  const { token } = issueCompanionCredential(daemon.salidiumHome, name);
  return { url: `http://127.0.0.1:${status.port}`, token };
}
