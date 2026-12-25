import { projectSession } from '@salidium/core';
import { useEffect, useMemo, useRef } from 'react';
import { type SettingsTab, useAppStore } from '../store/appStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { IngestStorageContent } from './IngestStorage.tsx';
import { ExplanationSettings } from './Settings.tsx';
import { SheetPresence } from './SheetSurface.tsx';
import { StudioSheet, type StudioSheetTab } from './StudioSheet.tsx';

/**
 * The one sheet of Settings, with Appearance, Models, and Ingest & Storage. It stands beside every
 * page of the program and leaves most of the page in sight.
 */
export function SettingsSheet() {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  return <SheetPresence>{settingsOpen ? <OpenSettingsSheet /> : null}</SheetPresence>;
}

/** Everything the sheet reads, so that a closed sheet reads nothing. */
function OpenSettingsSheet() {
  const settingsTab = useAppStore((s) => s.settingsTab);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const authRealm = useAppStore((s) => s.authRealm);
  const rawOpen = useAppStore((s) => s.rawOpen);
  const liveSession = useAppStore((s) => (s.selectedId ? s.live[s.selectedId] : undefined));
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const isCompanion = authRealm === 'companion-readonly';
  const activeTab: SettingsTab = isCompanion ? 'appearance' : settingsTab;

  const liveState = liveSession?.state;
  const liveRevision = liveSession?.revision ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: liveState is mutated in place by the reducer, so revision tracks updates.
  const activeView = useMemo(
    () => (liveState ? projectSession(liveState, Date.now()) : undefined),
    [liveState, liveRevision],
  );

  // Focus close control when Storage opens to keep keyboard navigation predictable for E2E & a11y.
  useEffect(() => {
    if (activeTab === 'storage') {
      closeButtonRef.current?.focus();
    }
  }, [activeTab]);

  const tabs: StudioSheetTab[] | undefined = isCompanion
    ? undefined
    : [
        {
          key: 'appearance',
          label: 'Appearance',
          active: activeTab === 'appearance',
          onSelect: () => openSettings('appearance'),
        },
        {
          key: 'models',
          label: 'Models',
          active: activeTab === 'models',
          onSelect: () => openSettings('models'),
        },
        {
          key: 'storage',
          label: 'Storage',
          active: activeTab === 'storage',
          onSelect: () => openSettings('storage'),
        },
      ];

  const ariaLabel =
    activeTab === 'models'
      ? 'Models & Usage'
      : activeTab === 'storage'
        ? 'Ingest & Storage'
        : 'Appearance settings';

  const closeTitle =
    activeTab === 'models'
      ? 'Hide Models & Usage'
      : activeTab === 'storage'
        ? 'Hide Ingest & Storage'
        : 'Close settings (Esc)';

  return (
    <StudioSheet
      id={activeTab === 'storage' ? 'ingest-storage-inspector' : 'settings-studio-sheet'}
      ariaLabel={ariaLabel}
      title={isCompanion ? 'Appearance' : undefined}
      tabs={tabs}
      className={
        activeTab === 'storage' ? 'is-settings is-settings-wide ingest-storage' : 'is-settings'
      }
      testId={`studio-sheet-${activeTab === 'appearance' ? 'settings' : activeTab}`}
      closeTitle={closeTitle}
      closeAriaLabel={closeTitle}
      closeButtonRef={closeButtonRef}
      escapeEnabled={rawOpen === undefined}
      onClose={closeSettings}
    >
      {activeTab === 'appearance' && <AppearanceSettings />}
      {activeTab === 'models' && (
        <div className="models-usage-body scroll-fade">
          <ExplanationSettings
            provider={liveState?.provider}
            workModel={activeView?.strip.model}
            sessionUsage={activeView?.usage}
            generatedModel={activeView?.explained?.model}
          />
        </div>
      )}
      {activeTab === 'storage' && <IngestStorageContent />}
    </StudioSheet>
  );
}
