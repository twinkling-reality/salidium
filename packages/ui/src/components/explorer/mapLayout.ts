/**
 * Where the parts of a project stand on its map. A part stands above what it uses. Two parts have one
 * line between them, however often and in which direction they use each other. Lines that lead to the
 * same part run together, and no line runs behind a box.
 */
export interface MapBox {
  id: string;
  width: number;
  height: number;
}

export interface MapLink {
  from: string;
  to: string;
}

export interface PlacedBox extends MapBox {
  /** Its left upper corner. */
  x: number;
  y: number;
  /** Boxes of one row have the same number. */
  row: number;
}

export interface MapWire extends MapLink {
  d: string;
  /** Where the line meets the lower box, when the upper one uses it, and the other way round. */
  down?: readonly [x: number, y: number];
  up?: readonly [x: number, y: number];
}

export interface MapLayout {
  boxes: PlacedBox[];
  wires: MapWire[];
  width: number;
  height: number;
}

/** Between two boxes of a row, between a box and a line that passes it, and between two rows. */
const GAP = 24;
const LANE_GAP = 16;
const ROW_GAP = 40;
const LANE = 8;
const ROUNDS = 24;
/** After so many rounds the order in the rows stays, and only the places still move. */
const SORTED = 14;

interface Node {
  /** Absent: a line passes this row here. */
  box?: MapBox;
  width: number;
  row: number;
  /** Its middle. */
  x: number;
  near: Node[];
}

const mean = (list: readonly number[]) => list.reduce((sum, one) => sum + one, 0) / list.length;
const pairOf = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/**
 * Who comes first when a circle of uses has to be cut somewhere (Eades, Lin and Smyth, 1993): what
 * nothing uses goes to the front, what uses nothing to the end, and of the rest the one that uses
 * more than it is used.
 */
function orderOf(ids: readonly string[], links: readonly MapLink[]): string[] {
  const left = new Set(ids);
  const front: string[] = [];
  const back: string[] = [];
  const count = (id: string, side: 'from' | 'to', other: 'from' | 'to') =>
    links.filter((one) => one[side] === id && left.has(one[other])).length;
  while (left.size > 0) {
    const all = [...left];
    const last = all.filter((id) => count(id, 'from', 'to') === 0);
    const first = all.filter((id) => count(id, 'to', 'from') === 0 && !last.includes(id));
    if (last.length > 0) back.unshift(...last);
    if (first.length > 0) front.push(...first);
    let gone = [...last, ...first];
    if (gone.length === 0) {
      const more = (id: string) => count(id, 'from', 'to') - count(id, 'to', 'from');
      const next = all.reduce((best, id) => (more(id) > more(best) ? id : best));
      front.push(next);
      gone = [next];
    }
    for (const id of gone) left.delete(id);
  }
  return [...front, ...back];
}

/** The row of each part: as high as it can stand, but right above what it uses when little uses it. */
function levelsOf(order: readonly string[], links: readonly MapLink[]): Map<string, number> {
  const level = new Map(order.map((id) => [id, 0]));
  const at = (id: string) => level.get(id) ?? 0;
  for (const id of order)
    for (const { from, to } of links) if (from === id) level.set(to, Math.max(at(to), at(id) + 1));
  for (const id of [...order].reverse()) {
    const down = links.filter(({ from }) => from === id);
    const up = links.filter(({ to }) => to === id);
    if (down.length > up.length) level.set(id, Math.min(...down.map(({ to }) => at(to))) - 1);
  }
  return level;
}

/** Breaks a level that is wider than the map into several rows. */
function rowsOf(
  order: readonly string[],
  level: ReadonlyMap<string, number>,
  links: readonly MapLink[],
  boxes: ReadonlyMap<string, MapBox>,
  width: number,
): Map<string, number> {
  const at = (id: string) => level.get(id) ?? 0;
  const widthOf = (id: string) => (boxes.get(id)?.width ?? 0) + GAP;
  const rows = new Map<string, number>();
  let row = 0;
  for (const own of [...new Set(level.values())].sort((a, b) => a - b)) {
    const list = order.filter((id) => at(id) === own);
    const passing = new Set(
      links.filter((l) => at(l.from) < own && at(l.to) > own).map((l) => l.to),
    );
    const room = Math.max(1, width - passing.size * (LANE + LANE_GAP));
    const total = list.reduce((sum, id) => sum + widthOf(id), -GAP);
    const parts = Math.ceil(total / room);
    if (parts > 1) {
      // What leads on downward stands in the lower rows, so that fewer lines pass a row.
      const down = (id: string) => links.filter(({ from }) => from === id).length;
      list.sort((a, b) => down(a) - down(b));
    }
    let used = 0;
    for (const id of list) {
      if (used > 0 && used + widthOf(id) - GAP > Math.max(total / parts, widthOf(id)) + GAP) {
        row += 1;
        used = 0;
      }
      rows.set(id, row);
      used += widthOf(id);
    }
    row += 1;
  }
  return rows;
}

const between = (a: Node, b: Node) => (a.width + b.width) / 2 + (a.box && b.box ? GAP : LANE_GAP);

/** Puts each of a row as near to where it wants to be as the others let it. */
function place(row: readonly Node[], want: (node: Node) => number, width: number): void {
  const from = (node: Node, before: Node | undefined, at: number) =>
    before ? Math.max(at, before.x + between(before, node)) : at;
  row.forEach((node, i) => {
    node.x = from(node, row[i - 1], want(node));
  });
  const back = mean(row.map((node) => want(node) - node.x));
  row.forEach((node, i) => {
    node.x = from(node, row[i - 1], Math.max(node.x + back, i ? 0 : node.width / 2));
  });
  for (let i = row.length - 1; i >= 0; i--) {
    const node = row[i] as Node;
    const next = row[i + 1];
    node.x = Math.min(node.x, next ? next.x - between(node, next) : width - node.width / 2);
  }
}

export function layOut(
  boxes: readonly MapBox[],
  uses: readonly MapLink[],
  wanted: number,
): MapLayout {
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const known = uses.filter(({ from, to }) => from !== to && byId.has(from) && byId.has(to));
  const linked = new Set(known.flatMap(({ from, to }) => [from, to]));
  const order = orderOf(
    boxes.flatMap(({ id }) => (linked.has(id) ? [id] : [])),
    known,
  );
  const first = new Map(order.map((id, i) => [id, i]));
  const isFirst = (a: string, b: string) => (first.get(a) ?? 0) < (first.get(b) ?? 0);
  const links = [
    ...new Map(
      known.map(({ from, to }) => [
        pairOf(from, to),
        isFirst(from, to) ? { from, to } : { from: to, to: from },
      ]),
    ).values(),
  ];
  const row = rowsOf(order, levelsOf(order, links), links, byId, wanted);

  const rows: Node[][] = [];
  const put = (at: number, node: Omit<Node, 'row' | 'x' | 'near'>): Node => {
    const one: Node = { ...node, row: at, x: 0, near: [] };
    const list = rows[at] ?? [];
    rows[at] = list;
    list.push(one);
    return one;
  };
  const nodes = new Map<string, Node>();
  for (const id of order) {
    const box = byId.get(id) as MapBox;
    nodes.set(id, put(row.get(id) ?? 0, { box, width: box.width }));
  }
  const lanes = new Map<string, Node>();
  const lines = links.map((link) => {
    const [top, bottom] = [nodes.get(link.from) as Node, nodes.get(link.to) as Node];
    const through = [top];
    for (let at = top.row + 1; at < bottom.row; at++) {
      const key = `${link.to}\n${at}`;
      const lane = lanes.get(key) ?? put(at, { width: LANE });
      lanes.set(key, lane);
      through.push(lane);
    }
    through.push(bottom);
    for (const [i, node] of through.entries()) {
      const before = through[i - 1];
      if (!before) continue;
      if (!node.near.includes(before)) node.near.push(before);
      if (!before.near.includes(node)) before.near.push(node);
    }
    return { link, through };
  });

  const needs = rows.map((list) =>
    list.reduce((sum, node, i) => {
      const before = list[i - 1];
      return (
        sum + (before ? between(before, node) - before.width / 2 + node.width / 2 : node.width)
      );
    }, 0),
  );
  const width = Math.max(wanted, ...needs);
  for (const list of rows)
    list.forEach((node, i) => {
      node.x = (width * (i + 1)) / (list.length + 1);
    });
  for (let round = 0; round < ROUNDS; round++)
    for (const list of round % 2 ? [...rows].reverse() : rows) {
      const want = new Map(
        list.map((node) => [node, node.near.length ? mean(node.near.map(({ x }) => x)) : node.x]),
      );
      const of = (node: Node) => want.get(node) ?? node.x;
      if (round < SORTED) list.sort((a, b) => of(a) - of(b));
      place(list, of, width);
    }
  const all = rows.flat();
  if (all.length > 0) {
    const from = Math.min(...all.map((node) => node.x - node.width / 2));
    const to = Math.max(...all.map((node) => node.x + node.width / 2));
    const slack = (width - to - from) / 2;
    for (const node of all) node.x += slack;
  }

  // Parts that nothing uses, and that use nothing, stand in rows of their own.
  let line: MapBox[] = [];
  let used = 0;
  const close = () => {
    if (line.length === 0) return;
    let x = (width - used + GAP) / 2;
    const at = rows.length;
    for (const box of line) {
      const node = put(at, { box, width: box.width });
      node.x = x + box.width / 2;
      x += box.width + GAP;
    }
    line = [];
    used = 0;
  };
  for (const box of boxes) {
    if (linked.has(box.id)) continue;
    if (used > 0 && used + box.width > width) close();
    line.push(box);
    used += box.width + GAP;
  }
  close();

  const tops: number[] = [];
  let y = 0;
  for (const [i, list] of rows.entries()) {
    tops[i] = y;
    y += Math.max(...list.map(({ box }) => box?.height ?? 0)) + ROW_GAP;
  }
  const topOf = (node: Node) => tops[node.row] ?? 0;
  const endOf = (node: Node) =>
    node.box ? topOf(node) + node.box.height : (tops[node.row + 1] ?? y) - ROW_GAP;

  /** The lines of a box leave it side by side, in the order in which they lead away. */
  const ports = new Map<Node, { up: Node[]; down: Node[] }>();
  for (const { through } of lines)
    through.forEach((node, i) => {
      const own = ports.get(node) ?? { up: [], down: [] };
      ports.set(node, own);
      const [before, after] = [through[i - 1], through[i + 1]];
      if (before && !own.up.includes(before)) own.up.push(before);
      if (after && !own.down.includes(after)) own.down.push(after);
    });
  for (const { up, down } of ports.values())
    for (const side of [up, down]) side.sort((a, b) => a.x - b.x);
  const port = (node: Node, other: Node, side: 'up' | 'down') => {
    if (!node.box) return node.x;
    const list = ports.get(node)?.[side] ?? [];
    return node.x - node.width / 2 + (node.width * (list.indexOf(other) + 1)) / (list.length + 1);
  };
  const round = (n: number) => Math.round(n * 10) / 10;
  const isUsed = new Set(known.map(({ from, to }) => `${from}\n${to}`));
  const wires = lines.map(({ link, through }): MapWire => {
    let d = '';
    let up: readonly [number, number] = [0, 0];
    let down = up;
    through.forEach((node, i) => {
      const before = through[i - 1];
      if (!before) return;
      const [x1, x2] = [port(before, node, 'down'), port(node, before, 'up')].map(round) as [
        number,
        number,
      ];
      const [y1, y2] = [endOf(before), topOf(node)].map(round) as [number, number];
      const bend = round(Math.max(18, (y2 - y1) * 0.55));
      if (i === 1) {
        d += `M${x1} ${y1}`;
        up = [x1, y1];
      }
      down = [x2, y2];
      d += `C${x1} ${y1 + bend} ${x2} ${y2 - bend} ${x2} ${y2}`;
      if (!node.box) d += `L${round(node.x)} ${round(endOf(node))}`;
    });
    return {
      ...link,
      d,
      ...(isUsed.has(`${link.from}\n${link.to}`) ? { down } : {}),
      ...(isUsed.has(`${link.to}\n${link.from}`) ? { up } : {}),
    };
  });

  return {
    boxes: rows.flatMap((list) =>
      list.flatMap((node) =>
        node.box
          ? [
              {
                ...node.box,
                x: round(node.x - node.width / 2),
                y: round(topOf(node)),
                row: node.row,
              },
            ]
          : [],
      ),
    ),
    wires,
    width,
    height: Math.max(0, y - ROW_GAP),
  };
}
