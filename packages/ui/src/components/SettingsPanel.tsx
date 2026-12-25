import { LABELS } from '@salidium/core/facts';
import { type SettingsTab, useAppStore } from '../store/appStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { IngestStorageContent } from './IngestStorage.tsx';
import { Panel, PanelPresence } from './Panel.tsx';
import { Choice } from './panelParts.tsx';
import { ExplanationSettings } from './Settings.tsx';
import { useOpenPage } from './session/openPage.ts';

const PARTS: ReadonlyArray<{ value: SettingsTab; label: string }> = [
  { value: 'appearance', label: 'Appearance' },
  { value: 'models', label: 'Models' },
  { value: 'storage', label: 'Storage' },
];

/** Settings, beside every page of the program. */
export function SettingsPanel() {
  const isOpen = useAppStore((s) => s.settingsOpen);
  return <PanelPresence>{isOpen ? <OpenSettings /> : null}</PanelPresence>;
}

/** Everything that Settings read, so that they read nothing while they are closed. */
function OpenSettings() {
  const tab = useAppStore((s) => s.settingsTab);
  const open = useAppStore((s) => s.openSettings);
  const close = useAppStore((s) => s.closeSettings);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const page = useOpenPage((s) => s.page);
  // A paired device changes nothing but its own look, so that is the title there.
  const at = paired ? 'appearance' : tab;
  const part = PARTS.find((one) => one.value === at)?.label ?? '';
  return (
    <Panel
      {...(paired
        ? { title: part }
        : {
            title: LABELS.settings,
            part,
            views: <Choice name="Part" value={at} options={PARTS} choose={open} />,
          })}
      testId={`settings-${at}`}
      onClose={close}
    >
      {at === 'appearance' && <AppearanceSettings />}
      {at === 'models' && (
        <ExplanationSettings
          provider={page?.program}
          workModel={page?.model}
          sessionUsage={page?.usage}
          generatedModel={page?.written.model}
        />
      )}
      {at === 'storage' && <IngestStorageContent />}
    </Panel>
  );
}
