import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { SETTINGS_KEY } from '../lib/shortcuts.ts';
import { useMedia } from '../lib/useMedia.ts';
import { type SettingsTab, type Theme, useAppStore } from '../store/appStore.ts';
import { openSetup } from '../store/setupStore.ts';
import { DOCS } from './Controls.tsx';
import {
  AgentsPage,
  AlertsPage,
  IngestStorageContent,
  RecordingPage,
  StoragePage,
  useOverview,
} from './IngestStorage.tsx';
import { NAMES } from './names.ts';
import { Panel, PanelPresence } from './Panel.tsx';
import { Choice, GoIn, Into, OnOff, type Place, Press, Row, Section } from './panelParts.tsx';
import { ExplanationSettings, UsagePage } from './Settings.tsx';
import { useOpenPage } from './session/openPage.ts';
import { useAround } from './session/parts.tsx';
import { KEYS } from './session/usePageKeys.ts';

const MODES: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const TITLES: Record<Place, string> = {
  list: NAMES.settings,
  keys: 'Shortcuts',
  usage: 'Usage',
  recording: 'Recording',
  agents: 'Agents',
  storage: 'Storage',
  alerts: 'Alerts',
};

/** Settings, over every page of the program. */
export function SettingsPanel() {
  const isOpen = useAppStore((s) => s.settingsOpen);
  return <PanelPresence>{isOpen ? <OpenSettings /> : null}</PanelPresence>;
}

const placeOf = (tab: SettingsTab): Place => (tab === 'storage' ? 'storage' : 'list');

/**
 * One short list. What needs more room than its row stands on a page behind it, in the same frame.
 * All of it is only read while it is open.
 */
function OpenSettings() {
  const tab = useAppStore((s) => s.settingsTab);
  const focus = useAppStore((s) => s.ingestFocus);
  const close = useAppStore((s) => s.closeSettings);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const usage = useOpenPage((s) => s.page?.usage);
  const now = useOverview(!paired);
  const [place, setPlace] = useState<Place>(paired ? 'list' : placeOf(tab));
  const list = useRef<HTMLDivElement>(null);
  /** From which row the reader went in, and how far the list was scrolled. */
  const left = useRef<{ place: Place; top: number }>(undefined);
  // An address can lead to another part while they are open.
  useEffect(() => {
    if (focus !== undefined && !paired) setPlace(focus === 'storage' ? 'storage' : 'recording');
  }, [focus, paired]);
  useLayoutEffect(() => {
    const row = left.current;
    if (place !== 'list' || !row) return;
    left.current = undefined;
    const all = list.current;
    if (all?.parentElement) all.parentElement.scrollTop = row.top;
    all?.querySelector<HTMLElement>(`[data-into="${row.place}"]`)?.focus({ preventScroll: true });
  }, [place]);
  const go = (to: Place) => {
    left.current = { place: to, top: list.current?.parentElement?.scrollTop ?? 0 };
    setPlace(to);
  };
  return (
    <Panel
      title={TITLES[place]}
      back={place === 'list' ? undefined : { label: NAMES.settings, act: () => setPlace('list') }}
      testId={`settings-${place}`}
      onClose={close}
    >
      <GoIn value={go}>
        {place === 'list' && (
          <div ref={list}>
            <List tab={tab} paired={paired} now={now} />
          </div>
        )}
        {place === 'keys' && <KeysPage />}
        {place === 'usage' && <UsagePage session={usage} />}
        {place === 'recording' && <RecordingPage now={now} />}
        {place === 'agents' && <AgentsPage />}
        {place === 'storage' && <StoragePage now={now} />}
        {place === 'alerts' && <AlertsPage />}
      </GoIn>
    </Panel>
  );
}

/** The setup of the first start once more. It begins with what is set now. */
function OpenSetup() {
  const api = useAppStore((s) => s.api);
  const close = useAppStore((s) => s.closeSettings);
  const { tell } = useAround();
  const open = async () => {
    if (!api) return;
    close();
    await openSetup(api).catch(() => tell({ text: 'The setup could not be opened.' }));
  };
  return <Press act={() => void open()}>{NAMES.setup}</Press>;
}

/** A paired device changes nothing but how it looks and reacts itself. */
function List({ tab, paired, now }: { tab: SettingsTab; paired: boolean; now: number }) {
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const hasKeys = useAppStore((s) => s.singleKeyShortcuts);
  // A phone that is held in the hand has no keys to speak of.
  const isHeld = useMedia('(max-width: 899px) and (hover: none)');
  const provider = useOpenPage((s) => s.page?.program);
  const workModel = useOpenPage((s) => s.page?.model);
  // Whoever came for the explanations begins there.
  const isForModels = tab === 'models' && !paired;
  return (
    <>
      <Row name="Appearance">
        <Choice
          arrows
          first={!isForModels}
          name="Appearance"
          value={theme}
          options={MODES}
          testId="appearance-mode"
          choose={setTheme}
        />
      </Row>
      {!isHeld && (
        <Row name={TITLES.keys}>
          <Into name={TITLES.keys} to="keys">
            {hasKeys ? NAMES.on : NAMES.off}
          </Into>
        </Row>
      )}
      {!paired && (
        <>
          <ExplanationSettings first={isForModels} provider={provider} workModel={workModel} />
          <IngestStorageContent now={now} />
        </>
      )}
      <Row name="Help">
        {!paired && <OpenSetup />}
        <a className="sp-btn" href={DOCS} target="_blank" rel="noreferrer">
          Documentation
        </a>
      </Row>
    </>
  );
}

/** The keys that act by themselves, and whether they do. */
function KeysPage() {
  const isOn = useAppStore((s) => s.singleKeyShortcuts);
  const set = useAppStore((s) => s.setSingleKeyShortcuts);
  return (
    <>
      <Row name="Single Keys">
        <OnOff name="Single Keys" on={isOn} set={set} />
      </Row>
      <dl className={isOn ? 'sp-keys' : 'sp-keys is-off'}>
        {KEYS.map(([key, what]) => (
          <div key={key}>
            <dt>{what}</dt>
            <dd>
              <kbd>{key}</kbd>
            </dd>
          </div>
        ))}
      </dl>
      <Section title="Always On">
        <dl className="sp-keys">
          <div>
            <dt>{NAMES.settings}</dt>
            <dd>
              <kbd>{SETTINGS_KEY}</kbd>
            </dd>
          </div>
          <div>
            <dt>{NAMES.close}</dt>
            <dd>
              <kbd>Esc</kbd>
            </dd>
          </div>
        </dl>
      </Section>
    </>
  );
}
