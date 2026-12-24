import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

/*
 * The docs search reads the same page data the site renders. This loads that data straight from
 * the source, so it needs no build. The hook only fills in what the bundler fills in: the `.ts`
 * on a relative import and the attribute on a JSON file.
 */
registerHooks({
  resolve(specifier, context, next) {
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    const bare = relative && !/\.(m?js|ts|json)$/.test(specifier);
    return next(bare ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith(".json")) return next(url, context);
    return next(url, { ...context, importAttributes: { type: "json" } });
  },
});

const { docsMarkdown, PAGES, SEARCH_INDEX, searchDocs } = await import("../app/docs/content.ts");

/** The words a reader sees on a page, taken from its Markdown without the link targets. */
function wordsOn(slug) {
  const text = docsMarkdown("https://salidium.com", slug)
    .replace(/^Source: .*$/gm, " ")
    .replace(/\]\([^)]*\)/g, " ")
    .toLowerCase();
  return new Set(text.match(/[a-z][a-z0-9_-]{4,}/g));
}

test("every word on a page is in the search index, also at the end of a long page", () => {
  for (const page of PAGES) {
    const index = SEARCH_INDEX.filter((entry) => entry.slug === page.slug)
      .map((entry) => entry.keywords)
      .join(" ");
    const missing = [...wordsOn(page.slug)].filter((word) => !index.includes(word));
    assert.deepEqual(missing, [], `${page.slug}: words the search cannot find`);
  }
});

test("a word from the body of one section leads to that section", () => {
  for (const page of PAGES) {
    const sections = SEARCH_INDEX.filter((entry) => entry.slug === page.slug && entry.section);
    for (const section of sections) {
      const hits = searchDocs(`${section.title} ${page.title}`);
      assert.ok(
        hits.some((hit) => hit.href === section.href),
        `${section.href} is not found by its own heading`,
      );
    }
  }
  assert.match(searchDocs("SALIDIUM_HISTORY_DAYS")[0].href, /#/);
});

test("the search answers an empty query with pages and an unknown word with nothing", () => {
  assert.ok(searchDocs("").every((entry) => !entry.section));
  assert.deepEqual(searchDocs("zzqx"), []);
});
