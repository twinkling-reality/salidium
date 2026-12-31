import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, normalize } from "node:path";
import "./cloudflare-runtime.mjs";

/*
 * The built site, served through its own worker, and a real browser to open it in.
 *
 * The browser is the repository's own Playwright, so nothing is added to this package. Where the
 * root dependencies are not installed the tests say so and skip. In CI they fail instead, because
 * a skipped test there would look like a passed one. `SITE_BROWSER` picks chromium, firefox or
 * webkit.
 */
const BROWSER = process.env.SITE_BROWSER ?? "chromium";
const TYPES = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

const client = new URL("../dist/client/", import.meta.url);

let playwright;
try {
  playwright = createRequire(new URL("../../../package.json", import.meta.url))("@playwright/test");
} catch (error) {
  // On a laptop this is reported as the skip reason below.
  if (process.env.CI) throw error;
}
if (playwright && !["chromium", "firefox", "webkit"].includes(BROWSER))
  throw new Error(`SITE_BROWSER is ${BROWSER}: it can be chromium, firefox or webkit`);

export const skip = playwright ? false : "the repository's Playwright is not installed";

async function serve() {
  const { default: worker } = await import(new URL("../dist/server/index.js", import.meta.url).href);
  const asset = async (path) => {
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "").replace(/^\//, "");
    const body = await readFile(new URL(safe, client));
    return new Response(body, {
      headers: { "content-type": TYPES[extname(safe)] ?? "application/octet-stream" },
    });
  };
  const ASSETS = {
    fetch: (request) =>
      asset(new URL(request.url).pathname).catch(() => new Response("Not found", { status: 404 })),
  };
  const server = createServer(async (req, res) => {
    const url = `http://localhost${req.url}`;
    const path = new URL(url).pathname;
    const answer =
      extname(path) in TYPES
        ? await ASSETS.fetch(new Request(url))
        : await worker.fetch(
            // The page asks for the next one with headers of its own.
            new Request(url, { headers: { accept: "text/html", ...req.headers } }),
            { ASSETS },
            { waitUntil() {}, passThroughOnException() {} },
          );
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

/** Serves the site and starts the browser. `close` ends both. */
export async function openSite() {
  const server = await serve();
  // Scroll bars stay visible: the site draws its own, and one page having a bar while the next
  // has none is one of the ways an edge moves. Only Chromium knows the flag that hides them.
  const options = BROWSER === "chromium" ? { ignoreDefaultArgs: ["--hide-scrollbars"] } : {};
  const browser = await playwright[BROWSER].launch(options);
  return {
    browser,
    base: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await browser.close();
      server.close();
    },
  };
}
