import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { openSite, skip } from "./built-site.mjs";

/*
 * Opening the docs from the landing page must not move anything that both pages carry. This
 * measures the built site in a real browser, because the edges come out of the cascade and no
 * reading of the markup proves where they land.
 */
const WIDTHS = [390, 820, 1280, 1440, 1728, 1920];
const PAGES = ["/", "/docs", "/docs/quickstart", "/no-such-page", "/docs/no-such-guide"];

let site;
let browser;
let base;

before(async () => {
  if (skip) return;
  site = await openSite();
  ({ browser, base } = site);
});

after(() => site?.close());

function measure() {
  const edge = (value) => Math.round(value * 10) / 10;
  const box = (element) => {
    const { left, right, top, height } = element.getBoundingClientRect();
    return { left: edge(left), right: edge(right), top: edge(top), height: edge(height) };
  };
  const inside = (element) => {
    const { paddingLeft, paddingRight } = getComputedStyle(element);
    const outer = box(element);
    return {
      left: edge(outer.left + parseFloat(paddingLeft)),
      right: edge(outer.right - parseFloat(paddingRight)),
    };
  };
  const head = document.querySelector("header");
  const logo = head.querySelector("svg");
  const controls = [...head.querySelectorAll("a, button")].map((control) => box(control).right);
  const frame = document.querySelector(".hero-canvas, .doc-frame");
  return {
    head: {
      height: box(head).height,
      logoLeft: box(logo).left,
      logoTop: box(logo).top,
      lastControlRight: Math.max(...controls),
    },
    content: frame ? inside(frame) : null,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}

for (const width of WIDTHS) {
  test(`landing and docs share every outer edge at ${width}px`, { skip }, async () => {
    const page = await browser.newPage({ viewport: { width, height: 900 }, reducedMotion: "reduce" });
    try {
      const measured = {};
      for (const path of PAGES) {
        await page.goto(base + path, { waitUntil: "load" });
        // The heading is what the loading skeleton does not have.
        await page.waitForSelector("h1");
        await page.evaluate(() => document.fonts.ready);
        measured[path] = await page.evaluate(measure);
      }
      const home = measured["/"];
      for (const path of PAGES) {
        const { head, content, overflow } = measured[path];
        assert.equal(overflow, 0, `${path} scrolls sideways at ${width}px`);
        assert.deepEqual(head, home.head, `${path}: the header moved against the landing page`);
        if (content) {
          assert.deepEqual(content, home.content, `${path}: the outer edges moved`);
          assert.equal(content.left, head.logoLeft, `${path}: content and logo start apart`);
          assert.equal(content.right, head.lastControlRight, `${path}: content and header end apart`);
        }
      }
    } finally {
      await page.close();
    }
  });
}

test("a phone shows every table of the docs without scrolling sideways", { skip }, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 }, reducedMotion: "reduce" });
  try {
    await page.goto(`${base}/docs`, { waitUntil: "load" });
    await page.waitForSelector("h1");
    const paths = await page.evaluate(() => [
      ...new Set(
        [...document.querySelectorAll("a[href^='/docs']")].map((a) => new URL(a.href).pathname),
      ),
    ]);
    assert.ok(paths.length > 5, "the links to the pages were not found");
    let tables = 0;
    const wide = [];
    for (const path of paths) {
      const answer = await page.goto(base + path, { waitUntil: "load" });
      if (!answer?.headers()["content-type"]?.includes("html")) continue;
      await page.waitForSelector("h1");
      await page.evaluate(() => document.fonts.ready);
      const found = await page.evaluate(() =>
        [...document.querySelectorAll(".doc-table-wrap")].map((wrap) => ({
          name: wrap.getAttribute("aria-label"),
          over: wrap.scrollWidth - wrap.clientWidth,
        })),
      );
      tables += found.length;
      for (const table of found) if (table.over > 0) wide.push(`${path} ${table.name}: ${table.over}px`);
    }
    assert.ok(tables > 5, "the tables were not found");
    assert.deepEqual(wide, []);
  } finally {
    await page.close();
  }
});
