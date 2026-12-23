import { projectSession } from '@salidium/core';
import { useEffect, useMemo, useRef } from 'react';
import { type SettingsTab, useAppStore } from '../store/appStore.ts';
import { AppearanceSettings } from './AppearanceSettings.tsx';
import { IngestStorageContent } from './IngestStorage.tsx';
import { ExplanationSettings } from './Settings.tsx';
import { SheetPresence } from './SheetSurface.tsx';
import { StudioSheet, type StudioSheetTab } from './StudioSheet.tsx';

/**
 * Unified app-level floating Settings sheet hosting Appearance, Models (including global
 * explanation style), and Ingest & Storage. Works identically across SessionView, ExplorerPage,
 * and FirstRun while leaving 70%+ of the live workspace visible beside it.
 */
export function SettingsSheet(props: { now: number; canInspectCanvas: boolean }) {
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  return <SheetPresence>{settingsOpen ? <OpenSettingsSheet {...props} /> : null}</SheetPresence>;
}

/** Everything the sheet reads, so that a closed sheet reads nothing. */
function OpenSettingsSheet({ now, canInspectCanvas }: { now: number; canInspectCanvas: boolean }) {
  const settingsTab = useAppStore((s) => s.settingsTab);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const setCanvasInspectorOpen = useAppStore((s) => s.setCanvasInspectorOpen);
  const authRealm = useAppStore((s) => s.authRealm);
  const rawOpen = useAppStore((s) => s.rawOpen);
  const selectedId = useAppStore((s) => s.selectedId);
  const liveSession = useAppStore((s) => (s.selectedId ? s.live[s.selectedId] : undefined));
  const personalization = useAppStore((s) => s.personalization);
  const personalizedPresentation = useAppStore((s) =>
    s.selectedId ? s.personalized[s.selectedId] : undefined,
  );
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const isCompanion = authRealm === 'companion-readonly';
  const activeTab: SettingsTab = isCompanion ? 'appearance' : settingsTab;

  const liveState = liveSession?.state;
  const liveRevision = liveSession?.revision ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: liveState is mutated in place by the reducer, so revision tracks updates.
  const activeView = useMemo(
    () => (liveState ? projectSession(liveState, now) : undefined),
    [liveState, liveRevision, now],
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

  const hasCurrentPresentation = Boolean(
    activeView?.explained &&
      personalization?.enabled &&
      personalizedPresentation &&
      personalizedPresentation.profileRevision === personalization.revision &&
      personalizedPresentation.basedOnSeq === activeView.explained.basedOnSeq,
  );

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
      {activeTab === 'appearance' && (
        <AppearanceSettings
          canInspectCanvas={canInspectCanvas}
          onOpenCanvasInspector={() => {
            setCanvasInspectorOpen(true);
            closeSettings();
          }}
        />
      )}
      {activeTab === 'models' && (
        <div className="models-usage-body scroll-fade">
          <ExplanationSettings
            provider={liveState?.provider}
            workModel={activeView?.strip.model}
            sessionUsage={activeView?.usage}
            generatedModel={activeView?.explained?.model}
            sessionId={selectedId}
            hasCurrentPresentation={hasCurrentPresentation}
          />
        </div>
      )}
      {activeTab === 'storage' && <IngestStorageContent />}
    </StudioSheet>
  );
}
