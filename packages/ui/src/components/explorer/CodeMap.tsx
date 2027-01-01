import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { GraphOverviewDto, GraphSubsystemDto } from '../../api/explorerClient.ts';
import { many } from '../../lib/checkKind.ts';
import { fileNames } from '../../lib/fileNames.ts';
import { bringIntoSight } from '../session/moves.ts';
import { layOut, type MapWire } from './mapLayout.ts';
import { drawnOf } from './projectParts.ts';

/** The type of the page, by which a box is as wide as its longest name. */
const [LETTER, SMALL_LETTER, ASIDE] = [7.2, 7.25, 26];
const [LEAST, MOST_WIDE] = [128, 236];
const [HEIGHT, LINE] = [34, 17];
/** So many changed files are named in a box. */
const NAMED = 4;
const WIDTH = 620;

/** The width that is there for the map. */
function useWidth() {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(WIDTH);
  useLayoutEffect(() => {
    const one = box.current;
    if (!one || typeof ResizeObserver === 'undefined') return;
    const read = () => setWidth((was) => one.clientWidth || was);
    read();
    const watch = new ResizeObserver(read);
    watch.observe(one);
    return () => watch.disconnect();
  }, []);
  return [box, width] as const;
}

/** A line between two parts. Its heads point at the one that is used. */
function Wire({ of: { d, down, up } }: { of: MapWire }) {
  return (
    <>
      <path d={d} />
      {down && <path className="ex-tip" d={`M${down.join(' ')}l-3.5-6h7z`} />}
      {up && <path className="ex-tip" d={`M${up.join(' ')}l-3.5 6h7z`} />}
    </>
  );
}

/**
 * The parts of a project. A part stands above what it uses, with one line between two of them. What
 * changed is named in the boxes. The part that is chosen is filled, and its lines are in ink.
 */
export function CodeMap({
  overview,
  names,
  changed,
  touched,
  chosen,
  way,
  flashing,
  choose,
}: {
  overview: GraphOverviewDto;
  names: ReadonlyMap<string, string>;
  /** The files that are named in the box of a part, by the id of the part. */
  changed: ReadonlyMap<string, readonly string[]>;
  /** These files are the ones of a session, and not what is not committed yet. */
  touched: boolean;
  chosen?: string;
  /** The parts through which a walkthrough or a call leads. */
  way: ReadonlySet<string>;
  flashing: ReadonlySet<string>;
  choose: (id: string) => void;
}) {
  const [box, width] = useWidth();
  const [isAll, setIsAll] = useState(false);
  const [near, setNear] = useState<string>();
  const parts = overview.subsystems;
  const always = useMemo(
    () => new Set([...changed.keys(), ...way, ...(chosen ? [chosen] : [])]),
    [changed, way, chosen],
  );
  const drawn = useMemo(() => drawnOf(parts, always, isAll), [parts, always, isAll]);
  const left = parts.length - drawn.length;
  const filesOf = useMemo(() => {
    const all = new Map<string, string[]>();
    for (const [id, paths] of changed) {
      const nameOf = fileNames(paths);
      const own = paths.slice(0, NAMED).map(nameOf);
      all.set(id, paths.length > NAMED ? [...own, `${paths.length - NAMED} more`] : own);
    }
    return all;
  }, [changed]);
  const map = useMemo(() => {
    const boxOf = ({ id }: GraphSubsystemDto) => {
      const files = filesOf.get(id) ?? [];
      const longest = Math.max(
        (names.get(id) ?? '').length * LETTER,
        ...files.map((one) => one.length * SMALL_LETTER),
      );
      return {
        id,
        width: Math.min(MOST_WIDE, width, Math.max(LEAST, Math.ceil(longest) + ASIDE)),
        height: HEIGHT + LINE * files.length,
      };
    };
    return layOut(drawn.map(boxOf), overview.edges, width);
  }, [drawn, overview.edges, filesOf, names, width]);
  const lit = near ?? chosen;
  const isLit = ({ from, to }: MapWire) =>
    from === lit || to === lit || (way.has(from) && way.has(to));
  // On a narrow window the record comes out over the map for what is chosen.
  useEffect(() => {
    if (!chosen) return;
    const soon = setTimeout(() => bringIntoSight(box.current?.querySelector('.is-on')));
    return () => clearTimeout(soon);
  }, [chosen, box]);
  return (
    <div className="ex-map" data-testid="layered-architecture-map" ref={box}>
      <div className="ex-map-in" style={{ width: map.width, height: map.height }}>
        <svg
          data-testid="layered-architecture-svg"
          aria-hidden="true"
          key={`${width} ${drawn.length}`}
        >
          {map.wires.map((one) => (
            <Wire key={`${one.from} ${one.to}`} of={one} />
          ))}
          {/* Once more over the others, where several run together. */}
          <g className="is-lit">
            {map.wires.filter(isLit).map((one) => (
              <Wire key={`${one.from} ${one.to}`} of={one} />
            ))}
          </g>
        </svg>
        {map.boxes.map((one) => {
          const files = filesOf.get(one.id) ?? [];
          const isOn = one.id === chosen;
          return (
            <div
              key={one.id}
              className="ex-part"
              data-testid={`svg-node-${one.id}`}
              data-session-touched={touched && files.length > 0}
              style={{
                width: one.width,
                height: one.height,
                transform: `translate(${one.x}px, ${one.y}px)`,
              }}
            >
              <button
                type="button"
                className={[
                  'ex-arch-head',
                  isOn && 'is-on',
                  (files.length > 0 || way.has(one.id)) && 'is-touched',
                  flashing.has(one.id) && 'is-fresh',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-pressed={isOn}
                onClick={() => choose(one.id)}
                onPointerEnter={() => setNear(one.id)}
                onPointerLeave={() => setNear(undefined)}
              >
                <span>{names.get(one.id)}</span>
                {files.map((name) => (
                  <small key={name}> {name}</small>
                ))}
              </button>
            </div>
          );
        })}
      </div>
      {(left > 0 || isAll) && (
        <button
          type="button"
          className="sp-press"
          data-testid="toggle-tooling-nodes-btn"
          onClick={() => setIsAll((was) => !was)}
        >
          {isAll ? 'Show Fewer' : `${left} More`}
        </button>
      )}
      {overview.moreSubsystems !== undefined && (
        <p className="sp-note" data-testid="overview-more-parts">
          {overview.moreSubsystems === 1
            ? '1 smaller part is not on this map.'
            : `${overview.moreSubsystems} smaller parts are not on this map.`}
        </p>
      )}
      {overview.leftOut !== undefined && overview.leftOut.codeFiles > 0 && (
        <p
          className="sp-note"
          data-testid="overview-left-out"
          title={overview.leftOut.text.replace(', and in none of these numbers', '')}
        >
          {`${many(overview.leftOut.codeFiles, 'file')} that may hold code ${overview.leftOut.codeFiles === 1 ? 'was' : 'were'} not read.`}
        </p>
      )}
    </div>
  );
}
