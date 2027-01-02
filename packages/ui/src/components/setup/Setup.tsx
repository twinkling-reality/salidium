import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import '../../styles/setup.css';
import { formatBytes } from '@salidium/core';
import { ApiError, isUnanswered } from '../../api/client.ts';
import { many } from '../../lib/checkKind.ts';
import { CLI } from '../../lib/cli.ts';
import { useMedia } from '../../lib/useMedia.ts';
import { useModalFocus } from '../../lib/useModalFocus.ts';
import { useAppStore } from '../../store/appStore.ts';
import { closeSetup, finishSetup, type SetupFacts } from '../../store/setupStore.ts';
import { BrandMark } from '../Brand.tsx';
import { NAMES } from '../names.ts';
import { useOlder } from '../RetentionSettings.tsx';
import { useAround } from '../session/parts.tsx';
import { apply } from './apply.ts';
import { Picture } from './Picture.tsx';
import {
  AgentsScene,
  BackgroundScene,
  ExplainScene,
  HistoryScene,
  PHASES,
  type Phase,
} from './Scenes.tsx';
import {
  agentsOf,
  type Picks,
  picksOf,
  type Step,
  type StepId,
  stepsOf,
  toldOf,
} from './steps.tsx';

/** How far to the right the light half of the screen goes. */
const CUT = { light: '76%', system: '50%', dark: '24%' } as const;
const STEP_OF: Record<string, 1 | -1> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
/** The setup begins with its name. */
const TITLE = -1;

const rest = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Where something stands in a box around it, whatever moves or scales the two. */
function placeIn(box: HTMLElement, one: HTMLElement): { x: number; y: number; size: number } {
  let [x, y] = [one.offsetWidth / 2, one.offsetHeight / 2];
  for (
    let at: HTMLElement | null = one;
    at && at !== box;
    at = at.offsetParent as HTMLElement | null
  ) {
    x += at.offsetLeft;
    y += at.offsetTop;
  }
  return { x, y, size: one.offsetWidth };
}

/** Gives every picture its size, and the mark its place in the one that is seen. */
function arrange(stage: HTMLElement, isSlim: boolean, now: StepId | undefined): void {
  const [width, height] = [stage.clientWidth, stage.clientHeight];
  const mark = stage.querySelector<HTMLElement>('.su-mark');
  let to = { x: width / 2, y: height / 2 - 48, size: Math.min(170, height * 0.22) };
  const mini = stage.querySelector<HTMLElement>('.su-mac .su-app');
  if (mini) mini.style.scale = String(isSlim ? 205 / 430 : 500 / 1280);

  // The window of the program stands in the middle, its mark on the line between light and dark.
  // It begins below the lines that say how far one is, which stand lower in the Mac window.
  const way = stage.querySelector<HTMLElement>('.su-way');
  const top = isSlim ? 34 : Math.max(52, way ? way.offsetTop + way.offsetHeight + 14 : 0);
  const look = isSlim
    ? Math.min((height - 250) / 800, (width - 48) / 430)
    : Math.min((height - 216 - top) / 800, (width - 120) / 1280);
  for (const app of stage.querySelectorAll<HTMLElement>('.su-pane > .su-app')) {
    const spot = app.querySelector<HTMLElement>('.su-spot');
    if (!spot) continue;
    const { x, y, size } = placeIn(app, spot);
    app.style.scale = String(look);
    // Each half stays at its own edge of the screen while the line between the two moves.
    const left = width / 2 - x * look;
    if (app.closest('[data-tone="dark"]')) app.style.right = `${width - left - app.offsetWidth}px`;
    else app.style.left = `${left}px`;
    app.style.top = `${top}px`;
    if (now === 'look') to = { x: width / 2, y: top + y * look, size: size * look };
  }

  const gap = isSlim ? [24, 24] : [72, 110];
  for (const scene of stage.querySelectorAll<HTMLElement>('.su-scene')) {
    const set = scene.firstElementChild as HTMLElement;
    const [w, h] = [scene.offsetWidth, scene.offsetHeight];
    const scale = Math.min((w - (gap[0] ?? 0)) / 800, (h - (gap[1] ?? 0)) / 640, 1.35);
    const y = (h - 640 * scale) / 2 - (isSlim ? 0 : 12);
    let x = (w - 800 * scale) / 2;
    // A page that goes down to the edge of the window ends before the press that stands there.
    const read = set.querySelector<HTMLElement>('.su-read');
    const next = stage.querySelector<HTMLElement>('.su-next');
    if (read && next && !isSlim)
      x = Math.min(
        x,
        next.offsetLeft - 32 - scene.offsetLeft - (read.offsetLeft + read.offsetWidth) * scale,
      );
    set.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    const spot = set.querySelector<HTMLElement>('.su-spot:not(.su-app *)');
    if (scene.dataset.scene !== now || !spot) continue;
    const at = placeIn(set, spot);
    to = {
      x: scene.offsetLeft + x + at.x * scale,
      y: scene.offsetTop + y + at.y * scale,
      size: at.size * scale,
    };
  }
  if (mark) fly(mark, to);
}

/** The mark is drawn at 100 by 100 and flies to where it belongs. */
function fly(mark: HTMLElement, { x, y, size }: { x: number; y: number; size: number }): void {
  mark.style.transform = `translate(${x - size / 2}px, ${y - size / 2}px) scale(${size / 100})`;
}

/** What the computer in the scene goes through while it is seen, and again after each choice. */
function usePhase(isSeen: boolean, pick: string, isCalm: boolean): Phase {
  const [phase, setPhase] = useState<Phase>('open');
  const last = useRef<string>(undefined);
  useEffect(() => {
    if (!isSeen) {
      last.current = undefined;
      return;
    }
    if (isCalm) return setPhase('back');
    // A new choice shows at once what comes after a restart.
    let at = last.current === undefined || last.current === pick ? 0 : 2;
    last.current = pick;
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const [name, ms] = PHASES[at % PHASES.length] ?? PHASES[0];
      at += 1;
      setPhase(name);
      timer = setTimeout(next, ms);
    };
    next();
    return () => clearTimeout(timer);
  }, [isSeen, pick, isCalm]);
  return phase;
}

/** What a day takes, asked until the earlier sessions are read. */
function usePace(): number | null {
  const api = useAppStore((s) => s.api);
  const [perDay, setPerDay] = useState<number | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let isLeft = false;
    const ask = async () => {
      const pace = await api?.setupPace().catch(() => undefined);
      if (isLeft || !pace) return;
      setPerDay(pace.bytesPerDay);
      if (pace.reading) timer = setTimeout(ask, 1500);
    };
    void ask();
    return () => {
      isLeft = true;
      clearTimeout(timer);
    };
  }, [api]);
  return perDay;
}

/** A shorter history than the one that is set deletes sessions. How many, before anything goes. */
function useDeleting(facts: SetupFacts, { history: wanted }: Picks, isHere: boolean) {
  const config = useAppStore((s) => s.operations?.config) ?? facts.config;
  const now = config.values.retention.days.value;
  const isShorter = typeof wanted === 'number' && (now === 'forever' || wanted < now);
  const older = useOlder(isHere && isShorter ? wanted : undefined);
  const { preview, setPreview, countAgain } = older;
  const remove = useAppStore((s) => s.deleteStorage);
  const [isBusy, setIsBusy] = useState(false);
  /** The choice whose sessions could not be deleted. */
  const [failed, setFailed] = useState<Picks['history']>();
  const count = isShorter ? (preview?.sessions ?? 0) : 0;
  const hasFailed = isHere && isShorter && older.hasFailed;
  // In a large store it takes seconds. In a small one the word would only flash up.
  const [isSlow, setIsSlow] = useState(false);
  useEffect(() => {
    setIsSlow(false);
    if (!older.isCounting) return;
    const timer = setTimeout(() => setIsSlow(true), 400);
    return () => clearTimeout(timer);
  }, [older.isCounting]);
  return {
    /** What would go is not known, so nothing leads on. */
    isUnknown: isHere && isShorter && !preview,
    /** It is being found out, and that takes longer than a blink. */
    isCounting: isSlow && older.isCounting,
    /** It could not be found out. */
    hasFailed,
    countAgain,
    /** They are being deleted. */
    isBusy,
    count,
    say:
      (hasFailed && 'The older sessions could not be counted.') ||
      (failed === wanted && count > 0 && 'The sessions could not be deleted.') ||
      (preview && count > 0 && (
        <>
          {many(count, 'session')} older than {wanted} days {count === 1 ? 'is' : 'are'} deleted,{' '}
          {formatBytes(preview.bytes)} in all. This cannot be undone.
        </>
      )),
    /** Whether they are gone. */
    act: async (): Promise<boolean> => {
      if (typeof wanted !== 'number') return false;
      setFailed(undefined);
      setIsBusy(true);
      try {
        await remove({ kind: 'retention', days: wanted }, count);
        return true;
      } catch (error) {
        // It is another number by now, so the question stands there again with that one.
        if (error instanceof ApiError && error.status === 409 && error.preview)
          setPreview(error.preview);
        // They may be gone although no answer came.
        else if (isUnanswered(error)) countAgain();
        else setFailed(wanted);
        return false;
      } finally {
        setIsBusy(false);
      }
    },
  };
}

const Key = ({ children }: { children: ReactNode }) => (
  <span aria-hidden="true">
    <kbd>{children}</kbd>
  </span>
);

/** One choice, and under it what it means. */
function Choice({
  step,
  value,
  say,
  choose,
}: {
  step: Step;
  value: Picks[StepId];
  /** Words that are more urgent than those of the choice. */
  say?: ReactNode;
  choose(value: Picks[StepId]): void;
}) {
  const at = step.options.findIndex((one) => one.value === value);
  const option = step.options[at];
  const isLook = step.id === 'look';
  return (
    <section className={isLook ? 'su-look' : 'su-side'}>
      <h2 id="su-name" className={isLook ? 'sr-only' : undefined}>
        {step.name}
      </h2>
      <div
        className="su-list"
        role="radiogroup"
        aria-labelledby="su-name"
        aria-describedby={option?.say ? 'su-say' : undefined}
        style={{ '--at': at } as CSSProperties}
      >
        <i aria-hidden="true" />
        {step.options.map((one) => (
          <label key={one.value}>
            <input
              type="radio"
              className="sr-only"
              name="su-choice"
              value={one.value}
              checked={one.value === value}
              onChange={() => choose(one.value)}
            />
            {one.label}
          </label>
        ))}
      </div>
      {option?.say && (
        <p className="su-say" id="su-say" aria-live="polite">
          {say || option.say}
        </p>
      )}
      {option?.fact && (
        <dl className="su-fact">
          <dt>{option.fact[0]}</dt>
          <dd>{option.fact[1]}</dd>
        </dl>
      )}
    </section>
  );
}

/** The page behind has a mark of its own. Where that is, the setup leaves its mark. */
const MARKS = '.sp-hero-mark, .sp-begin > svg, .sp-start > svg';
const seen = (selector: string) =>
  Array.from(document.querySelectorAll<Element>(`.sp-under :is(${selector})`))
    .map((one) => one.getBoundingClientRect())
    .find(({ width }) => width > 0);

/**
 * The setup of the first start, over the whole window. One choice at a time, and beside it a picture
 * of what the choice does. Nothing is changed before the last press, except the look.
 */
export function Setup({ facts }: { facts: SetupFacts }) {
  const stage = useRef<HTMLDivElement>(null);
  const grown = useRef<HTMLDivElement>(null);
  const isCalm = useMedia('(prefers-reduced-motion: reduce)');
  const isSlim = useMedia('(max-width: 899px)');
  const isTouch = useMedia('(pointer: coarse)');
  const isNight = useMedia('(prefers-color-scheme: dark)');
  const setTheme = useAppStore((s) => s.setTheme);
  const { tell } = useAround();
  const perDay = usePace();
  const steps = useMemo(() => stepsOf(facts, perDay), [facts, perDay]);
  const [picks, setPicks] = useState(() => picksOf(facts));
  const [at, setAt] = useState(TITLE);
  /** The two halves of the mark have come together. */
  const [isIn, setIsIn] = useState(false);
  /** The chosen half of the screen takes all of it. */
  const [isWiped, setIsWiped] = useState(false);
  const [isGone, setIsGone] = useState<'going' | 'gone'>();
  const step = steps[at];
  const isLast = at === steps.length - 1;
  const phase = usePhase(step?.id === 'background', picks.background, isCalm);
  const deleting = useDeleting(facts, picks, step?.id === 'history');
  /** A press that comes while the picture still changes is done right after it. */
  const way = useRef({ isBusy: true, held: 0 });

  useLayoutEffect(() => {
    const box = stage.current;
    if (!box || isGone) return;
    const all = () => arrange(box, isSlim, step?.id);
    all();
    // The words have another width once their letters are there.
    void document.fonts?.ready.then(all);
    const watch = new ResizeObserver(all);
    watch.observe(box);
    return () => watch.disconnect();
  });

  const settled = (ms: number) => rest(isCalm ? 0 : ms);
  const ready = () => {
    const { held } = way.current;
    way.current = { isBusy: false, held: 0 };
    if (held) void latest.current.go(held);
  };

  /** The mark flies to its place on the page, the last sheet grows into that of the page. */
  const leave = async (isDone: boolean) => {
    way.current.isBusy = true;
    const { api } = useAppStore.getState();
    const box = stage.current;
    setIsGone('going');
    if (api) void finishSetup(api).catch(() => {});
    if (isDone)
      void apply(facts, picks).then((problems) => {
        if (problems.length === 0) return;
        const { openIngest } = useAppStore.getState();
        tell({
          text: problems.join(' '),
          act: { label: NAMES.settings, run: () => openIngest('operations') },
        });
      });
    const mark = box?.querySelector<HTMLElement>('.su-mark');
    const spot = seen(MARKS);
    if (mark && spot)
      fly(mark, {
        x: spot.left + spot.width / 2,
        y: spot.top + spot.height / 2,
        size: spot.width,
      });
    const from =
      isDone && box?.querySelector('.su-scene.is-here .su-read')?.getBoundingClientRect();
    const to = seen('.sp-pane');
    if (from && to && grown.current && !isCalm) {
      const frame = ({ left, top, width, height }: DOMRect) => ({
        left: `${left}px`,
        top: `${top}px`,
        width: `${width}px`,
        height: `${Math.min(height, window.innerHeight + 40 - top)}px`,
      });
      grown.current.hidden = false;
      grown.current.animate([frame(from), frame(to)], {
        duration: 560,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        fill: 'forwards',
      });
    }
    await settled(520);
    setIsGone('gone');
    await settled(430);
    closeSetup();
    // The page can have the keyboard only once it does not rest any more.
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('.sp-under .sp-main')?.focus({ preventScroll: true }),
    );
  };

  /** `isPressed`: with the button itself, and not with the key that leads on everywhere. */
  const go = async (by: number, isPressed = false) => {
    if (way.current.isBusy) {
      way.current.held = by;
      return;
    }
    if (at === TITLE && by < 0) return leave(false);
    if (by > 0 && step?.id === 'history') {
      if (deleting.hasFailed) {
        // The button may turn into the one that deletes, so the keyboard does not wait on it.
        focusChoice();
        return deleting.countAgain();
      }
      if (deleting.isUnknown) return;
      // What cannot be undone is pressed by itself, also when this press had to wait for its turn.
      if (deleting.count > 0 && !isPressed)
        return stage.current?.querySelector<HTMLElement>('.su-next')?.focus();
      if (deleting.count > 0) {
        way.current.isBusy = true;
        const isDone = await deleting.act();
        way.current = { isBusy: false, held: 0 };
        if (!isDone) return;
      }
    }
    if (isLast && by > 0) return leave(true);
    way.current.isBusy = true;
    if (step?.id === 'look' && by > 0) {
      setIsWiped(true);
      await settled(480);
      setTheme(picks.look);
    }
    if (steps[at + by]?.id === 'look') setIsWiped(false);
    flushSync(() => setAt(at + by));
    await settled(200);
    ready();
  };

  const choose = (value: Picks[StepId]) => {
    // What is being deleted is the choice that stands there.
    if (step && !deleting.isBusy) setPicks((all) => ({ ...all, [step.id]: value }));
  };
  const focusChoice = () =>
    stage.current?.querySelector<HTMLElement>('.su-list input:checked')?.focus({
      preventScroll: true,
    });
  const move = (by: 1 | -1) => {
    if (!step) return;
    const now = step.options.findIndex((one) => one.value === picks[step.id]);
    const next = step.options[now + by];
    if (next) choose(next.value);
    requestAnimationFrame(focusChoice);
  };

  const onKey = (event: KeyboardEvent) => {
    const { key } = event;
    if (event.metaKey || event.ctrlKey || event.altKey || isGone) return;
    // The frame of the keyboard goes its own way through the presses.
    if (/^(Tab|Shift|CapsLock|F\d+)$/.test(key)) return;
    const onPress = event.target instanceof Element && event.target.closest('.su button');
    if (onPress && (key === 'Enter' || key === ' ')) {
      // A key that is held down presses a button over and over, and the one it came to as well.
      if (event.repeat) event.preventDefault();
      return;
    }
    event.stopPropagation();
    if (key === 'Escape') {
      event.preventDefault();
      if (!event.repeat) void go(-1);
      return;
    }
    const by = STEP_OF[key];
    if (step && by) {
      event.preventDefault();
      move(by);
      return;
    }
    if (step && key !== 'Enter') return;
    event.preventDefault();
    if (event.repeat) return;
    void go(1);
  };

  const latest = useRef({ go, onKey });
  latest.current = { go, onKey };

  useEffect(() => {
    const listen = (event: KeyboardEvent) => latest.current.onKey(event);
    // Before anything else hears it, because the page behind has keys of its own.
    window.addEventListener('keydown', listen, true);
    return () => window.removeEventListener('keydown', listen, true);
  }, []);

  useModalFocus({
    active: true,
    containerRef: stage,
    onClose: () => void latest.current.go(-1),
    initialFocus: (root) => root,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: it begins once.
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setIsIn(true);
        ready();
      },
      isCalm ? 0 : 160,
    );
    return () => clearTimeout(timer);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the keyboard goes along with each step.
  useEffect(() => {
    if (at === TITLE) stage.current?.focus({ preventScroll: true });
    else focusChoice();
  }, [at]);

  const agents = useMemo(() => agentsOf(facts), [facts]);
  const scenes: Partial<Record<StepId, ReactNode>> = {
    agents: <AgentsScene agents={agents} told={toldOf(picks.agents, agents)} />,
    background: (
      <BackgroundScene phase={phase} atLogin={picks.background === 'login'} command={CLI}>
        <div className="su-app">
          <Picture isSlim={isSlim} />
        </div>
      </BackgroundScene>
    ),
    history: <HistoryScene kept={picks.history} />,
    explain: <ExplainScene cadence={picks.explain} />,
  };
  const isDark = picks.look === 'dark' || (picks.look === 'system' && isNight);
  const cut = isWiped ? (isDark ? '0%' : '100%') : CUT[picks.look];
  const nextLabel = deleting.isBusy
    ? 'Deleting'
    : deleting.isCounting
      ? 'Counting'
      : deleting.hasFailed
        ? 'Count Again'
        : step?.id === 'history' && deleting.count > 0
          ? `Delete ${many(deleting.count, 'Session')}`
          : isLast
            ? 'Start'
            : 'Continue';
  const isMarkAway = step?.id === 'background' && (phase === 'off' || picks.background === 'hand');

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: every key does the same, for the whole window.
    <div
      ref={stage}
      className="sp su"
      role="dialog"
      aria-modal="true"
      aria-label={NAMES.setup}
      tabIndex={-1}
      data-tone=""
      data-testid="setup"
      data-at={!isIn ? 'wait' : at === TITLE ? 'title' : 'step'}
      data-step={step?.id}
      data-gone={isGone}
      style={{ '--cut': cut } as CSSProperties}
      onClick={({ target, clientX }) => {
        if (!(target instanceof Element) || target.closest('button, label, input') || isGone)
          return;
        if (at === TITLE) return void go(1);
        if (step?.id !== 'look') return;
        const part = clientX / window.innerWidth;
        choose(part < 0.4 ? 'light' : part > 0.6 ? 'dark' : 'system');
        requestAnimationFrame(focusChoice);
      }}
    >
      {(['light', 'dark'] as const).map((tone) => (
        <div
          key={tone}
          className={isWiped ? 'su-pane is-wiped' : 'su-pane'}
          data-tone={tone}
          aria-hidden="true"
          inert
        >
          <div className="su-app">
            <Picture isSlim={isSlim} />
          </div>
        </div>
      ))}
      {steps.map(({ id }, mine) =>
        scenes[id] ? (
          <div
            key={id}
            className={`su-scene ${mine === at && !(isGone && !isLast) ? 'is-here' : ''} ${mine < at ? 'is-past' : ''}`}
            data-scene={id}
            aria-hidden="true"
            inert
          >
            <div className="su-set">{scenes[id]}</div>
          </div>
        ) : null,
      )}
      <div ref={grown} className="su-grow" hidden />
      <div className="su-over">
        <div className={isMarkAway ? 'su-mark is-away' : 'su-mark'}>
          <BrandMark size={100} decorative />
        </div>
        <button type="button" className="su-back" onClick={() => void go(-1)}>
          <Key>Esc</Key>
          {at !== TITLE ? 'Back' : facts.isFirst ? 'Skip Setup' : NAMES.close}
        </button>
        <div className="su-title" aria-hidden={at !== TITLE}>
          <div>
            <h1>Salidium</h1>
            <p>It records what your agents do.</p>
            <p>{isTouch ? 'Tap To Start' : 'Press Any Key'}</p>
          </div>
        </div>
        {step && !isGone && !(isWiped && step.id === 'look') && (
          <Choice
            key={step.id}
            step={step}
            value={picks[step.id]}
            say={step.id === 'history' ? deleting.say : undefined}
            choose={choose}
          />
        )}
        {step && (
          <div className="su-way" role="img" aria-label={`Step ${at + 1} of ${steps.length}`}>
            {steps.map(({ id }, one) => (
              <i key={id} className={one <= at ? 'is-done' : undefined} />
            ))}
          </div>
        )}
        {step && (
          <button
            type="button"
            className="su-next"
            aria-disabled={
              deleting.isBusy || (deleting.isUnknown && !deleting.hasFailed) || undefined
            }
            onClick={(event) => {
              if (event.detail < 2) void go(1, true);
            }}
          >
            {nextLabel}
            <Key>↵</Key>
          </button>
        )}
      </div>
    </div>
  );
}
