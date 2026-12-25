import { type AppearancePreferences, useAppStore } from '../store/appStore.ts';
import { FileLangMark, FileNameLabel } from './FileLangMark.tsx';
import { Icon } from './Icon.tsx';
import { Choice, Section } from './panelParts.tsx';

type Part = 'surface' | 'accent' | 'expression' | 'density';
interface Look<P extends Part> {
  value: AppearancePreferences[P];
  label: string;
  /** What it does, said of the chosen one. */
  note?: string;
  /** Its ground, or the ground of the list and that of the page. Light, then dark. */
  shown?: readonly [light: string, dark: string];
}

const SURFACES: ReadonlyArray<Look<'surface'>> = [
  {
    value: 'studio',
    label: 'Studio',
    note: 'White, or nearly black.',
    shown: ['#f5f6f8, #ffffff', '#0f1218, #090b0f'],
  },
  {
    value: 'paper',
    label: 'Warm paper',
    note: 'A warm tone of stone.',
    shown: ['#f3efe9, #faf8f5', '#15120f, #0e0c0a'],
  },
  {
    value: 'slate',
    label: 'Midnight slate',
    note: 'A cool blue gray.',
    shown: ['#eaeff5, #f4f7fa', '#121a26, #0b111a'],
  },
];

const ACCENTS: ReadonlyArray<Look<'accent'>> = [
  { value: 'default', label: 'Glacier blue', shown: ['#0e64b8', '#64c4ff'] },
  { value: 'ember', label: 'Ember', shown: ['#ad4120', '#f08e68'] },
  { value: 'emerald', label: 'Emerald', shown: ['#0e7454', '#54cf9e'] },
  { value: 'cobalt', label: 'Cobalt', shown: ['#3f50b8', '#94a8f8'] },
  { value: 'plum', label: 'Plum', shown: ['#7e3fa3', '#cf9ae9'] },
  { value: 'graphite', label: 'Graphite', shown: ['#252b34', '#dce2ea'] },
];

const EXPRESSIONS: ReadonlyArray<Look<'expression'>> = [
  {
    value: 'minimal',
    label: 'Minimal',
    note: 'Color only for results and for what is chosen.',
  },
  {
    value: 'balanced',
    label: 'Balanced',
    note: 'Also a light color for agents and files.',
  },
  {
    value: 'vivid',
    label: 'Vivid',
    note: 'Stronger colors, and the endings of file names in color.',
  },
];

const DENSITIES: ReadonlyArray<Look<'density'>> = [
  { value: 'compact', label: 'Compact', note: 'Less space, so that more fits on the screen.' },
  { value: 'comfortable', label: 'Comfortable', note: 'The usual space.' },
  { value: 'spacious', label: 'Spacious', note: 'More space between lines and parts.' },
];

/** What changes the look of the Explorer alone. */
export function ExplorerAppearance({ isDark }: { isDark: boolean }) {
  const appearance = useAppStore((s) => s.appearance);
  const setAppearance = useAppStore((s) => s.setAppearance);
  const one = <P extends Part>(part: P, name: string, looks: ReadonlyArray<Look<P>>) => (
    <>
      <h4>{name}</h4>
      <Choice<AppearancePreferences[P]>
        arrows
        name={name}
        value={appearance[part]}
        testId={`appearance-${part}`}
        choose={(value) => setAppearance({ [part]: value })}
        options={looks.map(({ value, label, shown }) => ({
          value,
          label: (
            <>
              {shown && (
                <i
                  className="sp-sample"
                  aria-hidden="true"
                  style={{
                    background: `linear-gradient(90deg, ${sides(shown[isDark ? 1 : 0])})`,
                  }}
                />
              )}
              {label}
            </>
          ),
        }))}
      />
      {looks.map(
        ({ value, note }) =>
          note &&
          value === appearance[part] && (
            <p key={value} className="sp-note">
              {note}
            </p>
          ),
      )}
    </>
  );
  return (
    <Section title="Explorer">
      <p className="sp-note">What follows changes the Explorer alone.</p>
      {one('surface', 'Surface theme', SURFACES)}
      {one('accent', 'Accent color', ACCENTS)}
      {one('expression', 'Color expression', EXPRESSIONS)}
      <p className="sp-shown" aria-hidden="true">
        <span className="provider-chip" data-provider="claude-code">
          <Icon name="claude" />
          <span>Claude Code</span>
        </span>
        <span className="mono">
          <FileLangMark path="src/App.tsx" />
          <FileNameLabel name="App.tsx" path="src/App.tsx" />
        </span>
      </p>
      {one('density', 'Interface density', DENSITIES)}
    </Section>
  );
}

/** Two halves with a sharp edge, or one ground. */
function sides(grounds: string): string {
  const [left, right = left] = grounds.split(', ');
  return `${left} 50%, ${right} 50%`;
}
