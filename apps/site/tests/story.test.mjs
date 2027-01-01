import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { CHANGED_FILES, counts } from "../app/story/session.ts";
import { GROUPS } from "../app/story/recordLayout.ts";
import { LENGTH } from "../app/story/timeline.ts";
import { CHANGES, CLAIMED, SENTENCES, TOLD } from "../app/story/words.ts";
import { openSite, skip } from "./built-site.mjs";

/*
 * The story of the landing page, on the built site in a real browser: that it is told without
 * JavaScript and without motion, that the scroll, the pointer, a finger and the keyboard tell the
 * same story, that nothing runs when nothing moves, and that the first screen needs none of it.
 *
 * Every wait is for something that has to happen, never for a time.
 */

const NAMES = CHANGED_FILES.map((file) => file.name);
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

let site;
before(async () => {
  if (!skip) site = await openSite();
});
after(() => site?.close());

/** A page that is closed again, and whose errors fail the test. */
function story(name, { path = "/", prepare, ...options }, check) {
  test(name, { skip }, async () => {
    const context = await site.browser.newContext({ viewport: DESKTOP, ...options });
    const errors = [];
    try {
      const page = await context.newPage();
      page.on("pageerror", (error) => errors.push(error.message));
      await prepare?.(page);
      await page.goto(site.base + path, { waitUntil: "load" });
      await check(page);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

const come = async (page) => {
  await page.evaluate(() => document.querySelector(".story").scrollIntoView());
  await page.waitForSelector(".story[data-ready]", { state: "attached" });
};

/** Scrolls to a point of the story, in the steps of `timeline.ts`. */
const goTo = (page, point) =>
  page.evaluate(
    ([point, length]) => {
      const track = document.querySelector(".story");
      const pin = document.querySelector(".story-pin");
      const start = track.getBoundingClientRect().top + scrollY - parseFloat(getComputedStyle(pin).top);
      scrollTo(0, start + (point * (track.offsetHeight - pin.offsetHeight)) / length);
    },
    [point, LENGTH],
  );

/** The point of the story that is on screen. */
const pointOf = (page) =>
  page.evaluate((length) => {
    const track = document.querySelector(".story");
    const pin = document.querySelector(".story-pin");
    const gone = parseFloat(getComputedStyle(pin).top) - track.getBoundingClientRect().top;
    return (gone * length) / (track.offsetHeight - pin.offsetHeight);
  }, LENGTH);

const shown = (page, selector) =>
  page.evaluate(
    (selector) =>
      [...document.querySelectorAll(selector)]
        .filter((element) => Number(getComputedStyle(element).opacity) > 0.9)
        .map((element) => element.textContent),
    selector,
  );

/** Waits until exactly these texts can be seen, and says what was there instead if they never are. */
async function sees(page, selector, texts) {
  try {
    await page.waitForFunction(
      ([selector, texts]) => {
        const now = [...document.querySelectorAll(selector)]
          .filter((element) => Number(getComputedStyle(element).opacity) > 0.9)
          .map((element) => element.textContent);
        return JSON.stringify(now) === JSON.stringify(texts);
      },
      [selector, texts],
      { timeout: 15_000 },
    );
  } catch {
    assert.deepEqual(await shown(page, selector), texts);
  }
}

const says = (page, text) =>
  page.waitForFunction(
    (text) => document.querySelector(".story-handle").getAttribute("aria-valuetext") === text,
    text,
    { timeout: 20_000 },
  );

/** Counts the frames the page asks for. */
const countFrames = (page) =>
  page.addInitScript(() => {
    window.frames = 0;
    const ask = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (then) => {
      window.frames++;
      return ask(then);
    };
  });

/** Keeps the words that are painted on the stage in this frame, each with its place and its colour. */
const keepWords = (page) =>
  page.addInitScript(() => {
    const write = CanvasRenderingContext2D.prototype.fillText;
    window.written = [];
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      if (this.canvas.closest(".story-stage")) window.written.push([String(text), x, y, this.fillStyle, this.globalAlpha]);
      return write.apply(this, arguments);
    };
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function () {
      if (this.canvas.closest(".story-stage")) window.written = [];
      return clear.apply(this, arguments);
    };
  });

/** Half a second without one frame. */
const rests = async (page) => {
  // The quiet counts from now on. Before it, nobody had moved anything yet.
  await page.evaluate(() => void (window.since = performance.now()));
  await page.waitForFunction(
    () => {
      const { frames, performance } = window;
      if (window.lastFrames !== frames) Object.assign(window, { lastFrames: frames, since: performance.now() });
      return performance.now() - window.since > 500;
    },
    null,
    { timeout: 30_000, polling: 50 },
  );
};

/** What the story asks the server for. */
const scripts = (page) =>
  page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map(({ name }) => new URL(name).pathname)
      .filter((path) => /\/(play|streamCode)[-.]/.test(path)),
  );

const still = async (page) => {
  const pictures = await page.evaluate(() =>
    [...document.querySelectorAll(".still")].map((still) => ({
      // The server must not send it behind a placeholder that only a script takes away.
      seen: still.checkVisibility() && still.getBoundingClientRect().height > 100,
      sentence: still.querySelector(".story-line").firstChild.textContent,
      text: still.textContent,
    })),
  );
  assert.deepEqual(pictures.map(({ sentence }) => sentence), [...SENTENCES]);
  assert.ok(pictures.every(({ seen }) => seen), "a picture is not to be seen");
  for (const file of CHANGED_FILES) {
    const { added, removed } = counts(file);
    assert.ok(pictures[0].text.includes(`${file.name} +${added} -${removed}`), `${file.name} with its counts`);
  }
  for (const words of ["Charged twice", "Charged once"]) assert.ok(pictures[1].text.includes(words), words);
  for (const words of ["All tests", "118 tests", "2 files changed after the tests", CLAIMED])
    assert.ok(pictures[2].text.includes(words), words);
  const { over, pin, name } = await page.evaluate(() => ({
    over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    pin: document.querySelector(".story-pin").checkVisibility(),
    name: getComputedStyle(document.querySelector(".ending-name span")).color,
  }));
  assert.equal(over, 0, "the page scrolls sideways");
  assert.equal(pin, false, "the empty stage is to be seen");
  assert.notEqual(name, "rgba(0, 0, 0, 0)", "the name is not to be seen");
};

for (const viewport of [DESKTOP, PHONE, { width: 320, height: 640 }]) {
  story(`without JavaScript three pictures tell the story at ${viewport.width}px`, { viewport, javaScriptEnabled: false }, still);
  story(`without motion three pictures tell the story at ${viewport.width}px`, { viewport, reducedMotion: "reduce" }, async (page) => {
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await still(page);
    assert.deepEqual(await scripts(page), [], "the moving story was fetched");
  });
}

// 1440 by 900 at 200 percent is 720 by 450.
story("at 200 percent zoom three pictures tell the story", { viewport: { width: 720, height: 450 } }, still);

story("a browser that cannot paint the stage shows three pictures", {
  prepare: (page) => page.addInitScript(() => delete CanvasRenderingContext2D.prototype.roundRect),
}, async (page) => {
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await still(page);
  assert.deepEqual(await scripts(page), [], "the moving story was fetched");
});

story("the first picture is there when no script file arrives", {
  prepare: (page) => page.route("**/*.js", (route) => route.abort()),
}, async (page) => {
  await page.waitForFunction(() => document.querySelector(".still").getBoundingClientRect().height > 100);
  assert.equal(await page.evaluate(() => document.querySelector(".story").hasAttribute("data-ready")), false);
  // Nothing will move, so the long way through the story goes too.
  await page.waitForFunction(() => !("motion" in document.documentElement.dataset));
  await still(page);
});

story("the pictures come back when the moving story cannot be had", {
  prepare: (page) => page.route(/\/play[-.][^/]*\.js/, (route) => route.abort()),
}, async (page) => {
  await page.evaluate(() => document.querySelector(".story").scrollIntoView());
  await page.waitForFunction(() => !document.documentElement.dataset.motion);
  await still(page);
});

story("the pictures come back when the moving story does not come in time", {
  prepare: (page) => page.route(/\/play[-.][^/]*\.js/, () => {}),
}, async (page) => {
  await page.evaluate(() => document.querySelector(".story").scrollIntoView());
  await page.waitForFunction(() => !("motion" in document.documentElement.dataset));
  await still(page);
});

story("the pictures come back when the stage cannot be painted", {
  prepare: (page) =>
    page.addInitScript(() => {
      CanvasRenderingContext2D.prototype.getImageData = () => {
        throw new Error("no memory");
      };
    }),
}, async (page) => {
  await page.evaluate(() => document.querySelector(".story").scrollIntoView());
  await page.waitForFunction(() => !("motion" in document.documentElement.dataset));
  await still(page);
});

story("in colours of the reader's own three pictures tell the story, and every word of the claim is there", {
  forcedColors: "active",
}, async (page) => {
  await still(page);
  const { mask, line } = await page.evaluate(() => {
    const { maskImage, textDecorationLine } = getComputedStyle(document.querySelector(".still-claim span"));
    return { mask: maskImage, line: textDecorationLine };
  });
  assert.deepEqual([mask, line], ["none", "line-through"]);
});

story("the first screen asks for nothing of the story", { prepare: countFrames }, async (page) => {
  await rests(page);
  assert.deepEqual(await scripts(page), []);
  await come(page);
  assert.ok((await scripts(page)).length > 0, "the story came from somewhere else");
});

story("the documentation loads nothing of the story", { path: "/docs" }, async (page) => {
  await page.waitForSelector("h1");
  assert.deepEqual(await scripts(page), []);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.motion), undefined);
});

for (const [kind, viewport] of Object.entries({ desktop: DESKTOP, phone: PHONE, "low window": { width: 1280, height: 600 } })) {
  story(`the scroll tells the story in order, forth and back, on a ${kind}`, { viewport }, async (page) => {
    await come(page);
    await sees(page, ".story-sentences .story-line", []);
    await goTo(page, 1.6);
    await sees(page, ".story-sentences .story-line", [SENTENCES[0]]);
    await page.waitForSelector('.story-file[aria-expanded="true"]:has-text("RetryWorker.ts")');
    await sees(page, ".story-note", [CHANGES[1]]);
    await goTo(page, 2.2);
    await page.waitForSelector('.story-file[aria-expanded="true"]:has-text("ChargeService.ts")');
    await sees(page, ".story-note", [CHANGES[0]]);
    await goTo(page, 3.5);
    await sees(page, ".story-sentences .story-line", [SENTENCES[1]]);
    await sees(page, ".story-result", ["Charged", "Charged again"]);
    await goTo(page, 3.95);
    await sees(page, ".story-result", ["Charged once"]);
    assert.equal(await page.getAttribute(".story-switch", "aria-checked"), "true");
    await goTo(page, 5.1);
    await sees(page, ".story-sentences .story-line", [SENTENCES[2]]);
    await says(page, "before the first change");
    await goTo(page, 5.85);
    await says(page, "all 118 tests passed, no file changed after them");
    await goTo(page, LENGTH);
    await says(page, "all 118 tests passed, two files changed after the tests");
    // The agent said it here, after everything else.
    const names = [...GROUPS, CLAIMED].map((name, n) => (n ? name : `${name}+42 -12`));
    await sees(page, ".story-group", viewport.width < 800 ? [CLAIMED] : names);
    await goTo(page, 3.5);
    await sees(page, ".story-result", ["Charged", "Charged again"]);
    await goTo(page, 0.1);
    await sees(page, ".story-sentences .story-line", []);
  });
}

for (const viewport of [{ width: 1280, height: 600 }, { width: 1024, height: 480 }, PHONE, { width: 320, height: 568 }]) {
  story(`the stage and its sentence are on screen together at ${viewport.width}x${viewport.height}`, { viewport }, async (page) => {
    await come(page);
    await goTo(page, 1.6);
    await sees(page, ".story-sentences .story-line", [SENTENCES[0]]);
    const { stage, line, high, over } = await page.evaluate(() => {
      const box = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { stage: box(".story-stage"), line: box(".story-sentences .story-line"), high: innerHeight, over: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    assert.ok(stage.top >= 0 && line.bottom <= high, `the stage starts at ${stage.top}, the sentence ends at ${line.bottom} of ${high}`);
    assert.ok(line.right <= viewport.width, "the sentence is cut off");
    for (const file of NAMES) {
      await page.locator(".story-file", { hasText: file }).focus();
      await sees(page, ".story-note", [CHANGES[NAMES.indexOf(file)]]);
      const [note, sentence] = await page.evaluate(() =>
        [".story-note", ".story-sentences .story-line"].map((name) => {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector(name));
          return range.getBoundingClientRect().toJSON();
        }),
      );
      assert.ok(note.left >= 0 && note.right <= viewport.width && note.bottom <= high, `"${CHANGES[NAMES.indexOf(file)]}" is cut off`);
      assert.ok(note.left >= sentence.right + 16 || note.top >= sentence.bottom, "the two sentences stand on each other");
    }
    assert.equal(over, 0, "the page scrolls sideways");
  });
}

for (const width of [320, 390]) {
  story(`the names of the two lanes stand apart at ${width}px`, { viewport: { width, height: 700 } }, async (page) => {
    await come(page);
    await goTo(page, 3.45);
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".story-stage .story-sender")].every((name) => Number(getComputedStyle(name).opacity) > 0.9),
    );
    const [one, two, stage] = await page.evaluate(() =>
      [...document.querySelectorAll(".story-stage .story-sender"), document.querySelector(".story-stage")].map((element) =>
        element.getBoundingClientRect().toJSON(),
      ),
    );
    assert.ok(two.left - one.right >= 8, `${two.left - one.right}px between them`);
    assert.ok(one.left >= stage.left && two.right <= stage.right, "a name leaves the stage");
  });
}

story("a page that opens in the middle of the story plays what is there", {}, async (page) => {
  // The scroll is there before the stage is, as after a reload.
  await goTo(page, 3.4);
  await page.waitForSelector(".story[data-ready]", { state: "attached" });
  await sees(page, ".story-result", ["Charged", "Charged again"]);
});

story("the double charge is seen before the scroll repairs it", {
  prepare: (page) =>
    page.addInitScript(() => {
      window.outcomes = [];
      addEventListener("DOMContentLoaded", () => {
        const [first, second] = document.querySelectorAll(".story-result");
        new MutationObserver(() => {
          const now = second.style.opacity > 0.9 ? "twice" : first.style.opacity > 0.9 && first.textContent === "Charged once" ? "once" : "";
          if (now && window.outcomes.at(-1) !== now) window.outcomes.push(now);
        }).observe(document.querySelector(".story-stage"), { subtree: true, attributeFilter: ["style"] });
      });
    }),
}, async (page) => {
  await come(page);
  await goTo(page, 3.95);
  await sees(page, ".story-result", ["Charged once"]);
  assert.deepEqual(await page.evaluate(() => window.outcomes), ["twice", "once"]);
});

for (const [width, height] of [[1512, 982], [1920, 1080]])
  story(`the sentence of the agent is one row at ${width}x${height}`, {
    viewport: { width, height },
    prepare: (page) =>
      page.addInitScript(() => {
        window.letters = [];
        const write = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
          if (!this.canvas.isConnected) window.letters.push([text, y, this.font]);
          return write.apply(this, arguments);
        };
      }),
  }, async (page) => {
    await come(page);
    const rows = await page.evaluate(() => {
      const [, , font] = window.letters.find(([text]) => text === "\u201c");
      return [...new Set(window.letters.filter((letter) => letter[2] === font).map(([, y]) => y))];
    });
    assert.equal(rows.length, 1, `rows at ${rows}`);
  });

story("the pointer opens the file under it", {}, async (page) => {
  await come(page);
  await goTo(page, 1.6);
  await page.waitForSelector('.story-file[aria-expanded="true"]:has-text("RetryWorker.ts")');
  const { x, y } = await page.locator(".story-file", { hasText: "payments.md" }).boundingBox();
  await page.mouse.move(x + 20, y + 200);
  await page.mouse.move(x + 24, y + 210);
  await page.waitForSelector('.story-file[aria-expanded="true"]:has-text("payments.md")');
  await sees(page, ".story-note", [CHANGES[2]]);
});

story("the arrow keys go from change to change in an open file", { prepare: keepWords }, async (page) => {
  await come(page);
  const reads = (words) =>
    page.waitForFunction((words) => window.written.some(([text, , , , alpha]) => text.includes(words) && alpha > 0.5), words);
  await goTo(page, 1.6);
  await page.locator(".story-file", { hasText: "ChargeService.ts" }).focus();
  await reads("chargeKey(order),");
  await page.keyboard.press("ArrowDown");
  await reads("stripe.refunds.create(");
  await page.keyboard.press("ArrowDown");
  await reads("!order.chargeId;");
});

story("the stage takes the size of a window that changes", {}, async (page) => {
  await come(page);
  await goTo(page, 5.5);
  for (const width of [1100, 1500]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForFunction(() => {
      const { clientWidth, clientHeight, width, height } = document.querySelector(".story-stage canvas");
      return Math.abs(width / clientWidth - height / clientHeight) < 0.01 && Math.abs(width - clientWidth * Math.min(2, devicePixelRatio)) < 2;
    });
  }
});

// A page of 320 px: the scroll bar of this browser takes 15 that a phone gives to the page.
story("the smallest phone cuts no name and breaks no result", { viewport: { width: 335, height: 568 } }, async (page) => {
  await come(page);
  await goTo(page, 2.2);
  await sees(page, ".story-note", [CHANGES[0]]);
  // The file is still opening. Once it is open, its name has room beside the counts.
  await page.waitForFunction(() => {
    const name = document.querySelector('.story-file[aria-expanded="true"]');
    return name.scrollWidth <= name.clientWidth;
  });
  await goTo(page, 3.5);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  const [one, two] = await page.$$eval(".story-result", (all) => all.map((result) => result.offsetHeight));
  assert.equal(two, one, "the longer result takes a second line");
});

story("whoever turns the phone stays at the same part of the story", { viewport: PHONE }, async (page) => {
  await come(page);
  const isSeen = (n) =>
    page.waitForFunction((n) => {
      const { top, bottom } = document.querySelectorAll(".still")[n].getBoundingClientRect();
      return top < innerHeight / 2 && bottom > innerHeight / 2;
    }, n);
  for (const [point, part] of [[3.5, 1], [5.5, 2]]) {
    await goTo(page, point);
    await sees(page, ".story-sentences .story-line", [SENTENCES[part]]);
    await page.setViewportSize({ width: 844, height: 390 });
    await isSeen(part);
    await page.setViewportSize(PHONE);
    await page.waitForSelector(".story[data-ready]", { state: "attached" });
    await sees(page, ".story-sentences .story-line", [SENTENCES[part]]);
  }
});

story("whoever turns a tablet stays where they are in the story", { viewport: { width: 820, height: 1180 } }, async (page) => {
  await come(page);
  await goTo(page, 3.5);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  await page.setViewportSize({ width: 1180, height: 820 });
  await page.waitForFunction(() => document.querySelector(".story-stage canvas").clientWidth > 1000);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const point = await pointOf(page);
  assert.ok(Math.abs(point - 3.5) < 0.05, `the story went from 3.5 to ${point}`);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
});

story("the story stops when the reader asks for less motion, and goes on when they do not", {}, async (page) => {
  await come(page);
  await goTo(page, 3.5);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => !("motion" in document.documentElement.dataset));
  await still(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await sees(page, ".story-sentences .story-line", [SENTENCES[1]]);
});

story("the story ends when the reader goes to another page", {}, async (page) => {
  await come(page);
  await page.evaluate(() => {
    window.isSamePage = true;
    scrollTo(0, 0);
  });
  await page.click('header a[href="/docs"]');
  await page.waitForSelector(".doc-main h1");
  assert.equal(await page.evaluate(() => window.isSamePage), true, "the whole page was loaded, so this shows nothing");
  await page.waitForFunction(() => !("motion" in document.documentElement.dataset));
});

story("letters that the reader sets wider stay on the stage", { viewport: PHONE }, async (page) => {
  await page.addStyleTag({ content: "*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}" });
  await come(page);
  await goTo(page, 3.5);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  const { stage, results, canvas } = await page.evaluate(() => ({
    stage: document.querySelector(".story-stage").getBoundingClientRect().toJSON(),
    results: [...document.querySelectorAll(".story-result")].map((result) => result.getBoundingClientRect().toJSON()),
    canvas: getComputedStyle(document.querySelector(".story-stage canvas")).letterSpacing,
  }));
  assert.ok(results.every(({ left, right }) => left >= stage.left && right <= stage.right), "a result leaves the stage");
  assert.ok(results[0].right <= results[1].left, "the results stand on each other");
  assert.ok(["normal", "0px"].includes(canvas), `the code is painted with ${canvas} between its letters`);
});

story("turning the key by hand counts more than the scroll", {}, async (page) => {
  await come(page);
  await goTo(page, 3.4);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  await page.click(".story-switch");
  await sees(page, ".story-result", ["Charged once"]);
  assert.equal(await page.textContent("[data-outcome]"), "With the key, the customer is charged once.");
  await page.click(".story-switch");
  await goTo(page, 4.1);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  // Then the scroll takes over, and what was said about the key is not true any more.
  await goTo(page, 5.5);
  await page.waitForFunction(() => document.querySelector("[data-outcome]").textContent === "");
});

/** Presses Tab, and says what has the focus then. */
const tab = async (page) => {
  await page.keyboard.press("Tab");
  return page.evaluate(() => {
    const { activeElement: at } = document;
    return at.closest(".products, .ending") ? "what comes after the story" : at.className;
  });
};

/** Goes with the keyboard from the top of the page to the first file, which is opened then. */
const tabToStory = async (page) => {
  let at = "";
  for (let n = 0; n < 40 && !["story-file", "what comes after the story"].includes(at); n++) at = await tab(page);
  assert.equal(at, "story-file", "the story was not reached on the way down");
  await page.waitForSelector('.story-file[aria-expanded="true"]:has-text("ChargeService.ts")');
  await sees(page, ".story-sentences .story-line", [SENTENCES[0]]);
};

// A browser that has much to do says in one call that the story was far and that it is near by now.
story("the story comes when the reader reaches it before the browser has said that it was far", {
  prepare: (page) =>
    page.addInitScript(() => {
      window.IntersectionObserver = class extends IntersectionObserver {
        constructor(then, options) {
          const kept = [];
          super((entries, observer) => {
            if (!entries[0].target.matches(".story")) return then(entries, observer);
            kept.push(...entries);
            window.wasFar ||= !kept[0].isIntersecting;
            if (kept.some(({ isIntersecting }) => isIntersecting)) then(kept.splice(0), observer);
          }, options);
        }
      };
    }),
}, async (page) => {
  await page.waitForFunction(() => window.wasFar);
  await tabToStory(page);
});

story("the keyboard comes from the top of the page into the story", {}, async (page) => {
  await tabToStory(page);
  const next = [];
  for (let n = 0; n < 5; n++) next.push(await tab(page));
  assert.deepEqual(next, ["story-file", "story-file", "story-file", "story-switch", "story-handle"]);
});

story("a control that has the focus and is out of sight comes back before it does anything", {}, async (page) => {
  await come(page);
  await goTo(page, 3.4);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  await page.focus(".story-switch");
  await goTo(page, 5.5);
  await sees(page, ".story-sentences .story-line", [SENTENCES[2]]);
  await page.keyboard.press("Space");
  await sees(page, ".story-sentences .story-line", [SENTENCES[1]]);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  assert.equal(await page.textContent("[data-outcome]"), "", "it was turned before it could be seen");
});

story("the slider says where it is once, when it is there", {}, async (page) => {
  await come(page);
  await goTo(page, 3.5);
  await sees(page, ".story-sentences .story-line", [SENTENCES[1]]);
  await page.evaluate(() => {
    window.values = [];
    const slider = document.querySelector(".story-handle");
    new MutationObserver(() => window.values.push(slider.getAttribute("aria-valuetext"))).observe(slider, { attributeFilter: ["aria-valuetext", "aria-valuenow"] });
  });
  await page.focus(".story-handle");
  await sees(page, ".story-sentences .story-line", [SENTENCES[2]]);
  await page.keyboard.press("End");
  await says(page, "all 118 tests passed, two files changed after the tests");
  const values = await page.evaluate(() => [...new Set(window.values)]);
  assert.ok(values.length <= 2, `it said ${values.join(" | ")}`);
});

story("the keyboard reaches every part in the order of the story", {}, async (page) => {
  await come(page);
  await page.evaluate(() => [...document.querySelectorAll(".hero-canvas a, .hero-canvas button")].at(-1).focus());
  const press = async (key) => {
    await page.keyboard.press(key);
    return page.evaluate(() => document.activeElement.className);
  };
  for (const name of NAMES) {
    assert.equal(await press("Tab"), "story-file");
    await page.waitForSelector(`.story-file[aria-expanded="true"]:has-text("${name}")`);
  }
  await sees(page, ".story-sentences .story-line", [SENTENCES[0]]);
  assert.equal(await press("Tab"), "story-switch");
  await sees(page, ".story-sentences .story-line", [SENTENCES[1]]);
  await sees(page, ".story-result", ["Charged", "Charged again"]);
  await press("Space");
  await sees(page, ".story-result", ["Charged once"]);
  assert.equal(await press("Tab"), "story-handle");
  await sees(page, ".story-sentences .story-line", [SENTENCES[2]]);
  await press("End");
  await says(page, "all 118 tests passed, two files changed after the tests");
  await press("Home");
  await says(page, "before the first change");
  await press("ArrowRight");
  await says(page, "one file changed, no test run yet");
  const ring = await page.evaluate(() => getComputedStyle(document.activeElement, "").outlineStyle + getComputedStyle(document.activeElement.firstElementChild).outlineStyle);
  assert.match(ring, /solid/, "the slider does not show that it has the focus");
});

story("a reader who does not see the stage is told what it shows", {}, async (page) => {
  await come(page);
  const parts = await page.evaluate(() =>
    [...document.querySelectorAll(".story-stage [role=group]")].map((part) => [part.getAttribute("aria-label"), part.querySelector("p").textContent]),
  );
  assert.deepEqual(parts, SENTENCES.map((sentence, n) => [sentence, TOLD[n]]));
  const hidden = await page.evaluate(() => [...document.querySelectorAll(".story-page canvas")].map((canvas) => canvas.getAttribute("aria-hidden")));
  assert.deepEqual(hidden, ["true", "true"]);
});

story("the switch and the slider can be hit with a finger", { viewport: PHONE }, async (page) => {
  await come(page);
  await goTo(page, 3.5);
  const hits = (selector, x, y) =>
    page.waitForFunction(
      ([selector, x, y]) => {
        const element = document.querySelector(selector);
        const box = element.getBoundingClientRect();
        return [-21, 21].every((by) => [[x + by, y], [x, y + by]].every(([dx, dy]) => element.contains(document.elementFromPoint(box.left + dx, box.top + dy))));
      },
      [selector, x, y],
    );
  await hits(".story-switch", 27, 22);
  await goTo(page, 5.85);
  await says(page, "all 118 tests passed, no file changed after them");
  await hits(".story-handle", 0, 43);
});

story("a finger that scrolls does not take the handle, one that goes sideways does", { viewport: PHONE, prepare: countFrames }, async (page) => {
  await come(page);
  await goTo(page, 5.85);
  await says(page, "all 118 tests passed, no file changed after them");
  const drag = (steps) =>
    page.evaluate((steps) => {
      const stage = document.querySelector(".story-stage");
      const { left, top } = stage.getBoundingClientRect();
      steps.forEach(([x, y], n) =>
        stage.dispatchEvent(
          new PointerEvent(n ? "pointermove" : "pointerdown", {
            pointerType: "touch", pointerId: 7, bubbles: true, clientX: left + x, clientY: top + y, screenX: left + x, screenY: top + y,
          }),
        ),
      );
      stage.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 7, bubbles: true }));
    }, steps);
  await page.evaluate(() => {
    Element.prototype.setPointerCapture = () => {};
    window.words = [];
    const slider = document.querySelector(".story-handle");
    new MutationObserver(() => window.words.push(slider.getAttribute("aria-valuetext"))).observe(slider, { attributeFilter: ["aria-valuetext"] });
  });
  await drag([[30, 300], [32, 280], [34, 240]]);
  // Whatever it does with the handle is over when nothing is painted any more.
  await rests(page);
  assert.deepEqual(await page.evaluate(() => window.words), [], "a finger that scrolls moved the handle");
  await drag([[180, 500], [200, 501], [345, 502]]);
  await says(page, "all 118 tests passed, two files changed after the tests");
});

story("the name under the lens is the file whose code is in it", {
  prepare: (page) => keepWords(page).then(() => countFrames(page)),
}, async (page) => {
  const code = JSON.parse(await readFile(new URL("../app/story/streamCode.json", import.meta.url), "utf8"));
  const linesOf = (name) =>
    CHANGED_FILES.find((file) => file.name === name)?.lines.map((line) => line.slice(1)) ??
    code.find((file) => file.path === name)?.lines;
  await come(page);
  await goTo(page, 0);
  const stage = await page.evaluate(() => document.querySelector(".story-stage").getBoundingClientRect().toJSON());
  let right = 0;
  const wrong = [];
  for (let place = 0; place < 16; place++) {
    const x = 130 + ((place * 397) % 1180);
    const y = 140 + ((place * 231) % 560);
    await page.mouse.move(x, y);
    await rests(page);
    const { name, words } = await page.evaluate(
      ([x, y]) => {
        // The words of the line that is closest to the middle of the lens.
        const near = window.written.filter(([text, left]) => left < x + 190 && left + text.length * 7.9 > x - 190);
        const line = near.reduce((best, [, , top]) => (Math.abs(top - y) < Math.abs(best - y) ? top : best), Infinity);
        return {
          name: document.querySelector(".story-path").textContent,
          words: Math.abs(line - y) < 12 ? near.filter(([, , top]) => Math.abs(top - line) < 1).map(([text]) => text) : [],
        };
      },
      [x - stage.left, y - stage.top],
    );
    // Between two pieces of code there is nothing to compare.
    if (!words.some((word) => word.length > 2)) continue;
    const lines = linesOf(name);
    if (lines?.some((line) => words.filter((word) => word.length > 2).every((word) => line.includes(word)))) right++;
    else wrong.push(`${name}: ${words.join(" ")}`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(right > 7, `only ${right} places had code under the lens`);
});

for (const theme of ["light", "dark"]) {
  story(`every word of the opened files can be read on their paper, ${theme}`, {
    prepare: async (page) => {
      await page.addInitScript((theme) => localStorage.setItem("salidium-site-theme", theme), theme);
      await keepWords(page);
      await countFrames(page);
    },
  }, async (page) => {
    await come(page);
    for (const point of [1.62, 2.2]) {
      await goTo(page, point);
      await rests(page);
      const { words, pale } = await page.evaluate(() => {
        const rgb = (colour) =>
          colour[0] === "#"
            ? [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16)).concat(1)
            : [...colour.match(/[\d.]+/g).map(Number), 1].slice(0, 4);
        const light = (colour) => {
          const [r, g, b] = colour.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const g = document.createElement("canvas").getContext("2d");
        g.fillStyle = getComputedStyle(document.querySelector(".story")).getPropertyValue("--story-paper").trim();
        const paper = rgb(g.fillStyle).slice(0, 3);
        const contrast = ([, , , fill, alpha]) => {
          const [r, green, b, own] = rgb(fill);
          const seen = [r, green, b].map((v, n) => v * own * alpha + paper[n] * (1 - own * alpha));
          const [high, low] = [light(seen), light(paper)].sort((a, b) => b - a);
          return (high + 0.05) / (low + 0.05);
        };
        const words = window.written.filter(([text, , , , alpha]) => text.trim() && alpha > 0.02);
        return {
          words: words.length,
          pale: words.filter((word) => contrast(word) < 4.5).map((word) => `${word[0]} ${contrast(word).toFixed(1)}`),
        };
      });
      assert.ok(words > 20, `only ${words} words at ${point}`);
      assert.deepEqual(pale, [], `too pale at ${point}`);
    }
  });
}

story("nothing runs when nothing moves", { prepare: countFrames }, async (page) => {
  await come(page);
  for (const point of [0.1, 1.6, 3.5, 3.9, 5.5, LENGTH]) {
    await goTo(page, point);
    await rests(page);
  }
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await rests(page);
  // Out of sight a scroll asks for one frame to look, and paints nothing.
  await page.evaluate(() => {
    const stage = document.querySelector(".story-stage canvas").getContext("2d");
    window.painted = 0;
    stage.clearRect = () => window.painted++;
    scrollTo(0, 0);
  });
  await rests(page);
  const before = await page.evaluate(() => window.painted);
  await page.evaluate(() => scrollTo(0, 40));
  await rests(page);
  assert.equal(await page.evaluate(() => window.painted), before);
});

for (const [viewport, deviceScaleFactor] of [[DESKTOP, 1], [PHONE, 3]]) {
  story(`the lines land as the name, where the name is, at ${viewport.width}px`, { viewport, deviceScaleFactor, prepare: countFrames }, async (page) => {
    await come(page);
    const foot = () => page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    await goTo(page, LENGTH);
    await says(page, "all 118 tests passed, two files changed after the tests");
    await foot();
    await page.waitForSelector(".story-page[data-landing]", { state: "attached" });
    // Once they are there, the word is real text again.
    await page.waitForSelector(".story-page:not([data-landing])", { state: "attached" });
    await rests(page);
    const word = page.locator(".ending-name");
    const real = await word.screenshot();
    await page.evaluate(() => {
      document.querySelector(".fall").style.visibility = "visible";
      document.querySelector(".story-page").toggleAttribute("data-landing", true);
    });
    const painted = await word.screenshot();
    // The step to the side at which the two pictures are most alike.
    const step = await page.evaluate(
      async (pictures) => {
        const [real, painted] = await Promise.all(
          pictures.map(async (bytes) => {
            const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
            const g = new OffscreenCanvas(image.width, image.height).getContext("2d");
            g.drawImage(image, 0, 0);
            return g.getImageData(0, 0, image.width, image.height);
          }),
        );
        const { width, height } = real;
        const far = Math.round(3 * devicePixelRatio);
        let best = { differs: Infinity };
        for (let dy = -far; dy <= far; dy++)
          for (let dx = -far; dx <= far; dx++) {
            let differs = 0;
            for (let y = far; y < height - far; y++)
              for (let x = far; x < width - far; x += 3)
                if (Math.abs(real.data[(y * width + x) * 4] - painted.data[((y + dy) * width + x + dx) * 4]) > 128) differs++;
            if (differs < best.differs) best = { differs, dx: dx / devicePixelRatio, dy: dy / devicePixelRatio };
          }
        return { ...best, of: (width * height) / 3 };
      },
      [[...real], [...painted]],
    );
    assert.ok(Math.hypot(step.dx, step.dy) <= 1, `the painted name stands ${step.dx}, ${step.dy} from the real one`);
    assert.ok(step.differs / step.of < 0.02, "the painted name is another one");
    const past = await page.evaluate(() => {
      const page = document.querySelector(".story-page").getBoundingClientRect();
      return document.querySelector(".fall").getBoundingClientRect().bottom - page.bottom;
    });
    assert.ok(past <= 1, `the canvas makes the page ${past}px longer`);
  });
}

story("the stage follows the theme", { prepare: countFrames }, async (page) => {
  await come(page);
  await goTo(page, 3.5);
  await rests(page);
  // The paper of the card: most of a strip across it, whatever letters stand there.
  const paper = () => {
    const canvas = document.querySelector(".story-stage canvas");
    const { width, height } = canvas;
    const { data } = canvas.getContext("2d").getImageData(width * 0.35, height * 0.38, width * 0.1, 4);
    const red = [...data].filter((_, n) => n % 4 === 0).sort((a, b) => a - b);
    return red[red.length >> 1];
  };
  assert.equal(await page.evaluate(paper), 255);
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await page.waitForFunction(`(${paper})() < 60`);
});
