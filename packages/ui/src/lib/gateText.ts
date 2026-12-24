import type { AuthRealm } from '../api/client.ts';
import { CLI } from './cli.ts';

/** What the first screen says and which command it gives, by whose key was refused, if one was. */
export function gateText(rejected: false | AuthRealm): {
  title: string;
  copy: string;
  command: string;
} {
  if (rejected === 'companion-readonly')
    return {
      title: 'This device no longer has access',
      copy: 'Access was removed on the computer that runs Salidium. To connect again, run this there and scan the code it prints with this device, or open the link below it.',
      command: `${CLI} companion pair`,
    };
  if (rejected)
    return {
      title: 'Reconnect to Salidium',
      copy: 'Salidium refreshed its local key after restarting. Run this in your terminal to reconnect.',
      command: `${CLI} open`,
    };
  return {
    title: 'Connect to Salidium',
    copy: 'Run this in your terminal to open your local workspace.',
    command: `${CLI} open`,
  };
}
