import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { FILES } from "../../../scripts/demo-files.mjs";
import { demoSessions, MAIN } from "../../../scripts/demo-sessions.mjs";
import { changesOf, filesLayout, lineHeights, lineUnder } from "../app/story/filesLayout.ts";
import { cardAt, laneIn, lanesAt, orderAt } from "../app/story/lanesLayout.ts";
import { slipIn } from "../app/story/numbers.ts";
import {
  GROUPS,
  isBroken,
  pieceAt,
  restOf,
  rowsOfClaim,
  statusAt,
  stopsOf,
  strokes,
  track,
} from "../app/story/recordLayout.ts";
import { CHANGED_FILES, CLAIM, ORDER, ORDER_KEY, TESTS, TESTED_AFTER, counts } from "../app/story/session.ts";
import { shapeAt } from "../app/story/shape.ts";
import { writeSpaced } from "../app/story/spaced.ts";
import { handleAt, LENGTH, PLAY, REST, sentencesAt, SHOWN, stopAt } from "../app/story/timeline.ts";
import { CHANGES } from "../app/story/words.ts";

/*
 * The parts of the landing page's story that can be checked without a page: what its session says,
 * and what stands where at a point of the story.
 */

test("the story tells the session that the hero shows", () => {
  const { cwd, events } = demoSessions(0).find(({ slug }) => slug === MAIN);
  const done = events.flatMap(({ result }) => result ?? []);
  const edits = done.filter(({ kind }) => kind === "fileChanges").flatMap(({ changes }) => changes);
  const told = CHANGED_FILES.map((file) => ({ path: `${file.folder}/${file.name}`, ...counts(file) }));
  assert.deepEqual(
    told,
    edits.map(({ path, linesAdded: added, linesRemoved: removed }) => ({
      path: path.slice(cwd.length + 1),
      added,
      removed,
    })),
  );
  assert.deepEqual(
    told.map(({ added, removed }) => `+${added} -${removed}`),
    ["+42 -12", "+3 -19", "+18 -2", "+6 -6"],
  );
  for (const { folder, name, lines } of CHANGED_FILES)
    assert.deepEqual(lines, FILES.checkout[`${folder}/${name}`], name);

  const ran = done.findIndex(({ outputExcerpt }) => outputExcerpt?.includes("Test Files"));
  assert.match(done[ran].outputExcerpt, new RegExp(`Tests {2}${TESTS} passed \\(${TESTS}\\)`));
  const before = done.slice(0, ran).filter(({ kind }) => kind === "fileChanges");
  assert.equal(before.length, TESTED_AFTER);
  const answer = events.find(({ kind }) => kind === "turn.ended").lastMessage;
  assert.ok(answer.includes(CLAIM), "the agent of the session never said this");
});

/** The four files as they were before the session ("-") or after it ("+"). */
const version = (name, mark) =>
  CHANGED_FILES.find((file) => file.name === name)
    .lines.filter((line) => line[0] === " " || line[0] === mark)
    .map((line) => line.slice(1))
    .join("\n");

/** Writes one version of the code beside small stand-ins for the shop around it, and loads it. */
async function shop(folder, mark) {
  await mkdir(folder, { recursive: true });
  const write = (name, text) => writeFile(join(folder, name), text);
  const link = (code) =>
    stripTypeScriptTypes(code)
      .replaceAll(/from '(?:\.\.?\/)+(?:\w+\/)*(\w+)'/g, "from './$1.mjs'")
      .replaceAll(/import \{ stripe,\s*\} from/g, "import { stripe } from");
  await write("stripe.mjs", link(version("stripe.ts", mark)));
  await write("ChargeService.mjs", link(version("ChargeService.ts", mark)));
  await write("RetryWorker.mjs", link(version("RetryWorker.ts", mark)));
  await write("queue.mjs", "export const queue = { on() {}, off() {} };");
  await write(
    "store.mjs",
    `const order = { id: 42, total: 4900, currency: "usd", customerId: "cus_1", status: "pending", payments: [], refusals: 0 };
     export const orders = {
       find: async () => ({ ...order }),
       where: async () => [order],
       markPaid: async (_id, charge) => { const again = order.chargeId === charge; Object.assign(order, { status: "paid", chargeId: charge }); return again; },
       markFailed: async (_id, { reason }) => { if (reason.includes("card_declined")) order.refusals += 1; },
     };`,
  );
  const load = (name) => import(pathToFileURL(join(folder, name)).href);
  return {
    ...(await load("ChargeService.mjs")),
    ...(await load("RetryWorker.mjs")),
    ...(await load("store.mjs")),
    ...(await load("stripe.mjs")),
  };
}

test("the code of the story charges twice before the session and once after it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "salidium-story-"));
  try {
    for (const [mark, expected] of [
      ["-", 2],
      ["+", 1],
    ]) {
      const { ChargeService, RetryWorker, orders, charges, stripe } = await shop(
        join(folder, mark === "-" ? "before" : "after"),
        mark,
      );
      // Stripe needs a moment, and a charge on its way is in no list yet.
      const { create } = stripe.charges;
      stripe.charges.create = async (...request) => {
        await new Promise((resolve) => setImmediate(resolve));
        return create(...request);
      };
      const order = await orders.find(42);
      // Checkout and the retry worker take the same order at the same moment.
      await Promise.all([new ChargeService().charge(order), new RetryWorker().retry("42")]);
      assert.equal(charges().length, expected);
      // The key belongs to one order: another order is still charged.
      await new ChargeService().charge({ ...order, id: 43 });
      assert.equal(charges().length, expected + 1);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a customer whose card was refused can pay with another one", async () => {
  const folder = await mkdtemp(join(tmpdir(), "salidium-story-"));
  try {
    const { ChargeService, orders, charges, stripe, chargeKey } = await shop(folder, "+");
    // Stripe keeps the first answer for a key, also when it was no.
    const { create } = stripe.charges;
    const refused = new Map();
    let isGood = false;
    stripe.charges.create = async (params, options) => {
      const { idempotencyKey: key } = options;
      if (!isGood && !refused.has(key)) refused.set(key, new Error("card_declined"));
      if (refused.has(key)) throw refused.get(key);
      return create(params, options);
    };
    const service = new ChargeService();
    const order = await orders.find(ORDER);
    assert.equal(chargeKey(order), ORDER_KEY, "the key that is painted on the stage");
    await assert.rejects(service.charge(order).catch((error) => service.failed(order, error).then(() => { throw error; })), /card_declined/);
    isGood = true;
    await service.charge(await orders.find(ORDER));
    assert.equal(charges().length, 1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("what is said about each open file is true for its lines", () => {
  const [service, worker, document, mock] = CHANGED_FILES.map(({ name }) => version(name, "+"));
  assert.equal(CHANGES.length, CHANGED_FILES.length);
  assert.match(CHANGES[0], /every charge now carries an idempotency key/i);
  assert.equal(service.split("stripe.charges.create(").length, service.split("idempotencyKey: chargeKey(order)").length);
  assert.match(CHANGES[1], /no longer calls Stripe itself/);
  assert.match(version("RetryWorker.ts", "-"), /stripe\.charges\.create/);
  assert.doesNotMatch(worker, /stripe\./);
  assert.match(CHANGES[2], /says how the key is made/);
  assert.match(document, /idempotency key\. It is made of\nthe order's id/);
  assert.match(CHANGES[3], /in tests, one key now gives one charge/i);
  assert.match(mock, /created\.get\(key\)/);
});

test("the record says what is true at every place of its handle", () => {
  const all = strokes(58);
  assert.equal(all.length, 42 + 12 + 3 + 19 + TESTS + 18 + 2 + 6 + 6);
  // A document that changed later is not painted as a warning, and the stand-in for Stripe is not called Stripe.
  assert.deepEqual([...new Set(all.map(({ group, tone }) => `${GROUPS[group]} ${tone}`))], [
    "ChargeService.ts ink",
    "RetryWorker.ts ink",
    "118 tests ok",
    "payments.md ink",
    "__mocks__/stripe.ts warn",
  ]);
  for (const width of [272, 342, 900, 1240, 1392]) {
    const line = track(width, all);
    assert.ok(line.xs.every((x, n) => n === 0 || x > line.xs[n - 1]), `${width}: strokes in order`);
    assert.ok(line.xs.at(-1) <= line.end, `${width}: the last stroke is on the stage`);
    const say = (group, edge) => {
      const x = line.spans[group][edge];
      return statusAt((x + (edge ? 0.01 : -0.01) - line.start) / (line.end - line.start), line, all);
    };
    assert.deepEqual([statusAt(0, line, all).text, statusAt(0, line, all).spoken], ["No test run yet", "before the first change"]);
    assert.equal(say(1, 1).spoken, "two files changed, no test run yet");
    assert.equal(say(2, 0).text, "No test run yet", `${width}: right before the tests`);
    assert.equal(statusAt(restOf(line), line, all).text, "118 of 118 passed");
    assert.equal(say(3, 0).tone, "ok", `${width}: nothing changed yet`);
    // The document changed: the record says so, and no line of code is broken by it.
    assert.deepEqual([say(3, 1).text, say(3, 1).tone, isBroken(say(3, 1))], ["1 file changed after the tests", "muted", false]);
    const end = statusAt(1, line, all);
    assert.deepEqual([end.text, end.tone, isBroken(end)], ["2 files changed after the tests", "warn", true]);
    // With the arrow keys, every place says something else.
    const said = stopsOf(line).map((stop) => statusAt(stop, line, all).spoken);
    assert.equal(new Set(said).size, said.length, said.join(", "));
    assert.equal(statusAt(1, line, all).spoken, "all 118 tests passed, two files changed after the tests");
  }
});

test("every test gives a piece of the sentence its ink, and code that changes later takes the last word apart", () => {
  const word = { weak: true, turn: 0.1 };
  const before = { weak: false, turn: 0.1 };
  for (let place = 0; place <= 1; place += 0.05) {
    let held = 0;
    for (let passed = 0; passed <= TESTS; passed++) {
      const does = pieceAt(before, place, passed / TESTS, 0);
      if (does === "holds") held++;
      else assert.equal(held, 0, "a piece that had its ink lost it to a test that passed");
    }
    assert.ok(held > 0 && held <= TESTS, `at ${place} it has its ink for ${held} of ${TESTS + 1}`);
  }
  assert.equal(pieceAt(word, 0.9, 0.5, 0), "waits", "the last word is solid when half of the tests have passed");
  assert.equal(pieceAt(word, 1, 1, 0), "holds");
  assert.equal(pieceAt(word, 1, 1, 1), "falls out");
  assert.equal(pieceAt(before, 1, 1, 1), "holds", "a later change takes only the last word apart");
  // Some lines stay where they are, or the word could not be read.
  assert.equal(pieceAt({ weak: true, turn: 0.9 }, 1, 1, 1), "holds");
});

test("the sentence is one row on a wide stage, however high it is", () => {
  const ways = [{ rows: 1, size: 178 }, { rows: 2, size: 230 }, { rows: 3, size: 214 }];
  for (const width of [780, 900, 1392]) assert.equal(rowsOfClaim(ways, width).rows, 1, `${width}`);
  assert.equal(rowsOfClaim(ways, 358).rows, 2);
  // Another row has to be worth it.
  assert.equal(rowsOfClaim([{ rows: 1, size: 100 }, { rows: 2, size: 103 }], 358).rows, 1);
});

test("the keyboard finds every control where it is fully shown", () => {
  for (const [part, [from, to]] of Object.entries(SHOWN)) assert.ok(REST[part] > from && REST[part] < to, part);
});

test("the scroll moves the handle forward only, and rests after the tests", () => {
  const rest = 0.7;
  let before = 0;
  for (let point = PLAY[0]; point <= LENGTH; point += 0.01) {
    const now = handleAt(point, rest);
    assert.ok(now >= before - 1e-9, `it went back at ${point.toFixed(2)}`);
    before = now;
  }
  assert.equal(handleAt(PLAY[0], rest), 0);
  assert.ok(Math.abs(handleAt(5.8, rest) - rest) < 1e-9);
  assert.equal(handleAt(LENGTH, rest), 1);
});

test("one sentence at a time stands under the stage, and each has its rest", () => {
  for (let point = 0; point <= LENGTH; point += 0.01) {
    const seen = sentencesAt(point).filter((share) => share > 0.35);
    assert.ok(seen.length <= 1, `two sentences at ${point.toFixed(2)}`);
  }
  assert.deepEqual(sentencesAt(REST.files), [1, 0, 0]);
  assert.deepEqual(sentencesAt(REST.charge), [0, 1, 0]);
  assert.deepEqual(sentencesAt(REST.record), [0, 0, 1]);
  assert.deepEqual([stopAt(1.5, 2), stopAt(2.2, 2), stopAt(9, 2)], [0, 1, 1]);
});

test("the opened file fits the stage, and the line under the pointer is the one that is read", () => {
  for (const [width, height] of [[272, 480], [342, 720], [912, 364], [1232, 484], [1392, 784]]) {
    const { margin, gap, wide, narrow, room, pitch, peak } = filesLayout(width, height);
    assert.ok(Math.abs(2 * margin + 3 * gap + wide + 3 * narrow - width) < 0.01, `${width}: the columns fill it`);
    assert.ok(narrow > 8 && room > 200 && pitch > 2, `${width}x${height}: ${narrow} ${room} ${pitch}`);
    for (const at of [3, 20, 60]) {
      const heights = lineHeights(95, at, pitch, peak);
      const y = heights.slice(0, at).reduce((sum, h) => sum + h, 0);
      assert.ok(Math.abs(lineUnder(y, 95, pitch, peak) - at) < 0.05);
    }
  }
  assert.deepEqual(changesOf([" a", "+b", " c", "-d", " e", " f", " g", "+h"]), [2.5, 7.5]);
});

test("an order stays on its lane, and the key brings both to one place", () => {
  for (const [width, height] of [[342, 720], [912, 364], [1392, 784]]) {
    const card = cardAt(width, height);
    const lanes = lanesAt(width, height, card, 1);
    const across = (at) => (lanes.down ? at[0] : at[1]);
    assert.ok(lanes.end < (lanes.down ? height : width) - 60, `${width}: the end is on the stage`);
    assert.ok(card.y > 0 && card.y + card.h < height, `${width}: the card is on the stage`);
    for (const lane of [0, 1]) {
      assert.equal(across(orderAt(lanes, lane, 0, 1)), laneIn(lanes, lane));
      assert.equal(across(orderAt(lanes, lane, lanes.end, 1)), lanes.axis);
      assert.equal(across(orderAt(lanes, lane, lanes.end, 0)), laneIn(lanes, lane));
      // No jump where the bend begins and ends.
      for (const edge of [lanes.bendStart, lanes.bendEnd]) {
        const step = across(orderAt(lanes, lane, edge + 0.5, 1)) - across(orderAt(lanes, lane, edge - 0.5, 1));
        assert.ok(Math.abs(step) < 1, `${width}: a jump of ${step}`);
      }
    }
  }
});

test("a line of a letter at the edge of the stage stays where the letter is", () => {
  assert.equal(slipIn(0, 330, 22, 358, 14), 0, "the last quotation mark is pushed onto the one before it");
  assert.equal(slipIn(-3, 330, 22, 358, 14), -3);
  assert.equal(slipIn(9, 330, 22, 358, 14), 0);
  assert.equal(slipIn(40, 300, 22, 358, 14), 22);
  assert.equal(slipIn(-40, 20, 22, 358, 14), -6);
});

test("letters that are placed one by one keep the distance that the font asks for", () => {
  const placed = [];
  const g = {
    // Each letter is 10 wide, and a quotation mark moves 6 over the stop before it.
    measureText: (text) => ({ width: text.length * 10 - (text.includes(".\u201d") ? 6 : 0) }),
    fillText: (letter, x) => placed.push([letter, x]),
  };
  writeSpaced(g, "s.\u201d", 100, 0, -1);
  assert.deepEqual(placed, [["s", 100], [".", 109], ["\u201d", 112]]);
});

test("the card holds the three lines with the key at every width", () => {
  const service = CHANGED_FILES.find(({ name }) => name === "ChargeService.ts").lines;
  const at = service.findIndex((line) => line.includes("stripe.charges.create(params"));
  const lines = service.slice(at, at + 3).map((line) => line.slice(1));
  const indent = lines[0].search(/\S/);
  const longest = Math.max(...lines.map((line) => line.length)) - indent;
  for (let width = 272; width <= 1392; width += 8)
    for (const height of [364, 460, 700, 860]) {
      const { w, h, pad, font, line, frame, lift } = cardAt(width, height);
      assert.ok(longest * font * 0.6 <= w - 2 * pad + 1, `${width}: the longest line is cut off`);
      assert.ok(pad + frame.x >= 0 && pad + frame.x + frame.w <= w, `${width}: the frame leaves the card`);
      assert.ok(Math.abs(lift) + 1.5 * line <= h / 2, `${width}x${height}: the lines leave the card`);
    }
});

test("the white shape is each of its four forms once, and never turns inside out", () => {
  const form = (x, w) => ({ x, y: 10, w, h: 100, radius: 50, blur: 70, drop: 30, dark: 0.2 });
  const shapes = { lens: form(400, 428), page: form(300, 760), card: form(180, 592), label: form(700, 160) };
  assert.deepEqual(shapeAt(0, shapes), shapes.lens);
  for (const [point, name] of [[1.6, "page"], [3.5, "card"], [5.5, "label"]]) {
    const { x, w } = shapeAt(point, shapes);
    assert.deepEqual([x, w], [shapes[name].x, shapes[name].w], name);
  }
  for (let point = 0; point <= LENGTH; point += 0.01) {
    const { w, h, radius } = shapeAt(point, shapes);
    assert.ok(w > 100 && h > 50 && radius >= 0 && radius <= h / 2 + 1e-9, `at ${point.toFixed(2)}`);
  }
});
