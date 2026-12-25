import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SITE = new URL("../", import.meta.url);
const read = (path) => readFile(new URL(path, SITE), "utf8");

/** Everything that is built or that builds it. The tests may read the rest of the repository. */
async function sources() {
  const inside = async (folder) =>
    (await readdir(new URL(folder, SITE), { recursive: true })).map((name) => `${folder}${name}`);
  const files = [...(await readdir(SITE)), ...(await inside("app/")), ...(await inside("worker/"))];
  return files.filter((name) => /\.(?:tsx?|mjs|css)$/.test(name));
}

test("the site is built from its own folder, where only its own packages are installed", async () => {
  const outside = [];
  const files = await sources();
  for (const file of files) {
    const text = await read(file);
    const named = text.matchAll(/(?:\bfrom|\bimport|\bimport\(|\brequire\(|@import|\burl\()\s*["']?(\.\.?\/[^"')\s]+)/g);
    for (const [, path] of named) {
      if (!new URL(path, new URL(file, SITE)).href.startsWith(SITE.href)) outside.push(`${file}: ${path}`);
    }
  }
  assert.ok(files.includes("app/SiteHead.tsx") && files.includes("vite.config.ts"), fileURLToPath(SITE));
  assert.deepEqual(outside, []);
});

test("the mark in the header is the mark of the product", async () => {
  const paths = (text) => [...text.matchAll(/\bd="(M [^"]+Z)"/g)].map(([, d]) => d);
  const original = paths(await read("../../packages/ui/src/assets/brand/salidium-mark.svg"));
  const head = await read("app/SiteHead.tsx");
  assert.equal(original.length, 2);
  assert.deepEqual(paths(head.slice(head.indexOf("function BrandMark"))), original);
});
