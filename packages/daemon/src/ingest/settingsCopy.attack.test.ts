import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { updateProviderSettings } from './providerSettingsFile.ts';

describe('settings of a person that Salidium changes', () => {
  let folder: string;
  let settings: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'salidium-settings-copy-'));
    settings = join(folder, 'settings.json');
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  const change = () =>
    updateProviderSettings(settings, (current) => ({ ...current, hooks: { Stop: [] } }));

  it('leaves a file alone that a link at the place of the copy leads to', () => {
    const other = join(folder, 'other.txt');
    writeFileSync(settings, '{"mine":1}');
    writeFileSync(other, 'something else');
    symlinkSync(other, `${settings}.salidium-backup`);
    try {
      change();
    } catch {}
    expect(readFileSync(other, 'utf8')).toBe('something else');
  });

  it('does not replace a letter that is not stored as UTF-8', () => {
    writeFileSync(settings, Buffer.from('{"mine":"caf\u00e9"}', 'latin1'));
    try {
      change();
    } catch {}
    expect(readFileSync(settings, 'latin1')).toContain('caf\u00e9"');
  });
});
