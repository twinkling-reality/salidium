import { density } from "./cutType.ts";
import { createFall } from "./fall.ts";
import { createFiles } from "./files.ts";
import { Bars, readInk } from "./ink.ts";
import { Motion } from "./motion.ts";
import { part } from "./numbers.ts";
import { createOrders } from "./orders.ts";
import { placeProps, type Props } from "./props.ts";
import { createRecord } from "./record.ts";
import type { Scene } from "./scene.ts";
import { createStream } from "./stream.ts";
import { LENGTH, RISE } from "./timeline.ts";
import { createWhite } from "./white.ts";
import { writeLines } from "./written.ts";

/** The stage with all its parts, and the order in which they are painted. */
export function createStage(props: Props, canvas: HTMLCanvasElement, name: HTMLElement) {
  const g = props.canvas.getContext("2d")!;
  const scene: Scene = {
    g,
    width: 0,
    height: 0,
    small: false,
    low: false,
    point: 0,
    motion: new Motion(),
    ink: readInk(g),
    below: new Bars(),
    above: new Bars(),
    pointer: { x: 0, y: 0, inside: false, leads: false },
  };
  const stream = createStream(scene);
  const files = createFiles(scene, stream);
  const orders = createOrders(scene);
  const record = createRecord(scene);
  const white = createWhite(scene, stream, files, orders, record);
  const fall = createFall(scene, record, canvas, name);

  return {
    scene,
    files,
    orders,
    record,
    fall,

    /** Takes the size of its element. False if it has none. */
    measure() {
      const { clientWidth: width, clientHeight: height } = props.stage;
      if (!width || !height) return false;
      const small = width < 780;
      Object.assign(scene, { width, height, small, low: small || height < 520 });
      props.stage.classList.toggle("is-low", scene.low);
      const d = density();
      props.canvas.width = Math.round(width * d);
      props.canvas.height = Math.round(height * d);
      g.setTransform(d, 0, 0, d, 0, 0);
      return true;
    },

    /** What the parts do with a new size, each short enough for one frame of a slow phone. */
    settle: [
      () => (stream.resize(), files.resize()),
      record.resize,
      () => void record.type.image,
      fall.resize,
      () => void fall.type?.image,
    ],

    repaint() {
      scene.ink = readInk(g);
      record.resize();
      fall.resize();
    },

    /** Paints the moment that `scene.point` stands for. */
    draw(past: number) {
      const { point, below, ink } = scene;
      const leaves = past > 0;
      const shown = leaves ? fall.stays : 1;
      g.clearRect(0, 0, scene.width, scene.height);
      const stirred = stream.draw();
      orders.move();
      const placed = files.draw({ sides: orders.sides, down: orders.lanes.down });
      const drawOrders = orders.draw();
      below.flush(g, ink);
      writeLines(scene, placed.under);
      drawOrders();
      record.move(leaves);
      if (part(point, RISE) > 0) record.draw(!leaves);
      white.draw(stirred, placed, shown);
      placeProps(props, scene, files, orders, record, stirred.name, shown);
    },

    end: LENGTH,
  };
}

export type Stage = ReturnType<typeof createStage>;
