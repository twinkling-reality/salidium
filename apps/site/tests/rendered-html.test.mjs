import assert from "node:assert/strict";
import test from "node:test";

const workerUrl = new URL("../dist/server/index.js", import.meta.url);
workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
const workerPromise = import(workerUrl.href).then(({ default: worker }) => worker);

async function fetchSite(url, headers = {}) {
  const worker = await workerPromise;
  return worker.fetch(
    new Request(url, { headers }),
    { ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) } },
    { waitUntil() {}, passThroughOnException() {} },
  );
}

/*
 * House rules and honesty invariants enforced across every rendered HTML and Markdown response.
 */
function assertHouseRules(body, where) {
  // Zero em-dashes or en-dashes anywhere in rendered public output.
  assert.doesNotMatch(body, /[\u2014\u2013]/, `${where}: em dash or en dash`);

  // Rejected controls: pill/tab toggle selectors, native dropdowns, disclosure widgets.
  assert.doesNotMatch(body, /aria-pressed/i, `${where}: pill or tab selector`);
  assert.doesNotMatch(body, /<select/i, `${where}: select`);
  assert.doesNotMatch(body, /<details/i, `${where}: details`);

  // Rejected motion: no video, no playback affordances, no carousel paging.
  assert.doesNotMatch(body, /<video/i, `${where}: video`);
  assert.doesNotMatch(
    body,
    /Pause demo|Play demo|aria-label="(Pause|Play|Previous|Next)\b/i,
    `${where}: playback control`,
  );

  // Internal engineering jargon never leaks into public copy.
  assert.doesNotMatch(
    body,
    /\bTurn-0\b|\bFINST\b|\bRing [12]\b|cursorOffset|cursor-gap|resnapshot|SessionCoordinator|transcriptTailer|durable storage|schema migration|hook collision/i,
    `${where}: internal engineering jargon`,
  );

  // Prohibited marketing labels and overbroad claims.
  assert.doesNotMatch(body, /open[- ]core/i, `${where}: open core label`);
  assert.doesNotMatch(body, /100% local/i, `${where}: overbroad local claim`);
}

test("server-renders the Salidium landing page", async () => {
  const response = await fetchSite("http://localhost/", { accept: "text/html" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html\b/i);

  const html = await response.text();
  assert.match(html, /<title>Salidium: Understand software at agent speed<\/title>/i);

  // Two-tone hero thesis, CTAs, and Title Case corner dock labels.
  assert.match(html, /<h1 id="hero-title"[^>]*>Understand software at agent speed\./);
  assert.match(html, /Interactive comprehension for modern software\./);
  assert.match(html, /npx salidium/);
  assert.match(html, /Download for macOS/);
  assert.match(html, /Salidium Live/);
  assert.match(html, /macOS Overlay/);
  assert.match(html, /Visual Reports/);

  // One install command control.
  assert.doesNotMatch(html, /pnpm dlx/);

  // Real Salidium visuals render in both themes with intrinsic dimensions.
  assert.match(html, /class="shot shot-light[^"]*" src="\/tour-light\.gif"/);
  assert.match(html, /class="shot shot-dark[^"]*" src="\/tour-dark\.gif"/);
  assert.match(html, /alt="The Salidium interface[^"]+"/);
  for (const shot of ["shot-light", "shot-dark"]) {
    assert.match(
      html,
      new RegExp(`class="shot ${shot}[^"]*"[^>]*width="\\d+"[^>]*height="\\d+"`),
      `${shot} is missing intrinsic dimensions`,
    );
  }

  assert.match(html, /<a [^>]*href="\/docs"[^>]*>/);
  assert.match(html, /<a [^>]*github\.com\/twinkling-reality\/salidium[^>]*>/);

  // The icon-only theme button carries an explicit accessible label.
  assert.match(html, /class="theme-toggle"[\s\S]{0,200}aria-label="Switch to dark theme"/);

  assert.match(html, /rel="canonical" href="https:\/\/salidium\.com\/?"/);
  assert.match(html, /property="og:url" content="https:\/\/salidium\.com\/?"/);
  assert.match(html, /data-theme="light"/);
  assert.match(html, /localStorage\.getItem\("salidium-site-theme"\)/);

  assert.match(html, /class="skip-link" href="#main"/);
  assert.equal(html.match(/<h1/g)?.length, 1);

  assertHouseRules(html, "home");
});

const DOC_SLUGS = [
  "overview",
  "quickstart",
  "session-reports",
  "explorer",
  "change-review",
  "diagnostics",
  "provenance",
  "live-overlay",
  "portfolio-and-tours",
  "mcp",
  "ci-and-automation",
  "privacy-and-trust-zones",
  "cli",
  "limits",
];

test("server-renders the documentation index", async () => {
  const response = await fetchSite("http://localhost/docs", { accept: "text/html" });
  assert.equal(response.status, 200);

  const html = await response.text();
  assert.match(html, /<title>Salidium Docs<\/title>/i);
  assert.match(html, /Salidium Documentation/);
  assert.match(html, /Copy Page/);

  // Product-grounded Title Case navigation groups appear cleanly.
  for (const group of [
    "Get Started",
    "Salidium Core",
    "Salidium Live",
    "Agents &amp; CI",
    "Reference",
  ]) {
    assert.match(html, new RegExp(group), `docs index missing group ${group}`);
  }
  assert.match(html, /Search Documentation/);

  // Every page appears in the sidebar navigation and in the directory contents.
  const navMatch = /<nav class="doc-nav"[\s\S]*?<\/nav>/.exec(html);
  const dirMatch = /<section class="doc-directory"[\s\S]*?<\/section>/.exec(html);
  assert.ok(navMatch, "docs index missing sidebar nav");
  assert.ok(dirMatch, "docs index missing directory");
  for (const slug of DOC_SLUGS) {
    assert.equal(
      navMatch[0].match(new RegExp(`href="/docs/${slug}"`, "g"))?.length,
      1,
      `${slug} should appear once in sidebar navigation`,
    );
    assert.equal(
      dirMatch[0].match(new RegExp(`href="/docs/${slug}"`, "g"))?.length,
      1,
      `${slug} should appear once in directory contents`,
    );
  }

  for (const invented of ["Going deeper", "Your machine", "The report</"]) {
    assert.doesNotMatch(html, new RegExp(invented), `docs: invented group name ${invented}`);
  }

  assertHouseRules(html, "docs index");
});

test("server-renders every documentation page, and none of them is a stub", async () => {
  for (const slug of DOC_SLUGS) {
    const response = await fetchSite(`http://localhost/docs/${slug}`, { accept: "text/html" });
    assert.equal(response.status, 200, `/docs/${slug} should render`);
    const html = await response.text();

    const words = html
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<[^>]+>/g, " ")
      .split(/\s+/)
      .filter(Boolean).length;
    assert.ok(words > 120, `/docs/${slug} has only ${words} words of content`);

    // No eyebrow/kicker above the page title.
    assert.doesNotMatch(html, /doc-kicker/, `/docs/${slug}: eyebrow above the title`);

    assertHouseRules(html, `docs/${slug}`);
  }
});

test("documentation states verified platform truth across Core and Live", async () => {
  const reports = await (await fetchSite("http://localhost/docs/session-reports")).text();
  const provenance = await (await fetchSite("http://localhost/docs/provenance")).text();
  const limits = await (await fetchSite("http://localhost/docs/limits")).text();
  const quickstart = await (await fetchSite("http://localhost/docs/quickstart")).text();
  const diagnostics = await (await fetchSite("http://localhost/docs/diagnostics")).text();
  const live = await (await fetchSite("http://localhost/docs/live-overlay")).text();
  const privacy = await (await fetchSite("http://localhost/docs/privacy-and-trust-zones")).text();
  const portfolio = await (await fetchSite("http://localhost/docs/portfolio-and-tours")).text();
  const ci = await (await fetchSite("http://localhost/docs/ci-and-automation")).text();
  const mcp = await (await fetchSite("http://localhost/docs/mcp")).text();

  // All five provenance classes named accurately.
  assert.match(provenance, /Observed[\s\S]*Reported[\s\S]*Derived[\s\S]*Planned[\s\S]*Explained/);

  // Seven-day import default and environment override stay explicit.
  assert.match(quickstart, /last seven days/i);
  assert.match(quickstart, /SALIDIUM_HISTORY_DAYS/);

  // Soundness honesty and polyglot support.
  assert.match(diagnostics, /Compiler Complete/);
  assert.match(diagnostics, /Proved Unused/);
  assert.match(diagnostics, /Unproved/);
  assert.match(diagnostics, /TypeScript[\s\S]*Rust[\s\S]*Python[\s\S]*Go/);

  // Salidium Live latency boundary, Smoked Liquid Glass visual, and TrustZone NDA isolation.
  assert.match(live, /Sub-30 ms/i);
  assert.match(live, /Multi-second model turn/i);
  assert.match(live, /\/live-hud-static\.png/);
  assert.match(privacy, /TrustZone/);
  assert.match(privacy, /ndaLock/);

  // Deep technical examples: curated OSS catalog, invariants.json, SARIF workflow, and MCP configs.
  assert.match(portfolio, /oss-hono/);
  assert.match(portfolio, /oss-axum/);
  assert.match(portfolio, /is not accessible under the active TrustZone policy/);
  assert.match(ci, /\.salidium\/invariants\.json/);
  assert.match(ci, /upload-sarif@v3/);
  assert.match(mcp, /mcpServers/);
  assert.match(mcp, /role="tablist"/);

  // Guard against earlier factual mistakes returning.
  assert.doesNotMatch(reports, /with the diff/i, "docs: claims the session report shows a raw diff");
  assert.doesNotMatch(reports, /ran on a subset/i, "docs: mis-defines a partial outcome");
  assert.doesNotMatch(
    limits,
    /live updates during a run do not/i,
    "docs: overstates the Windows limit",
  );
  assert.doesNotMatch(reports, /Changed, Verified, Left/, "docs: lists Changed as a top-level lane");
});

test("serves the docs as Markdown for agents and fetchers", async () => {
  const response = await fetchSite("https://salidium.com/docs.md");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/markdown\b/);

  const markdown = await response.text();
  assert.doesNotMatch(
    markdown,
    /<\/[a-z]+>|<(div|p|span|section|h[1-6])[\s>]/i,
    "markdown should carry no markup",
  );
  assert.match(markdown, /^# Salidium Documentation/);
  assert.match(markdown, /^Source: https:\/\/salidium\.com\/docs$/m);
  assert.match(markdown, /```sh\nnpx salidium\n```/);
  for (const slug of DOC_SLUGS) {
    assert.match(markdown, new RegExp(`^Source: https://salidium\\.com/docs/${slug}$`, "m"));
  }

  // Single-page Markdown roots at # with ## subheadings; combined docs.md uses ## and ###.
  const one = await fetchSite("https://salidium.com/docs/session-reports.md");
  assert.equal(one.status, 200);
  const onePage = await one.text();
  assert.match(onePage, /^# Live Session Reports$/m);
  assert.match(onePage, /^## The Verdict and Priority Order$/m);
  assert.match(markdown, /^## 3\. Live Session Reports$/m);
  assert.match(markdown, /^### The Verdict and Priority Order$/m);

  // Cross-references in Markdown resolve to absolute canonical .md URLs.
  const overviewMd = await (await fetchSite("https://salidium.com/docs/overview.md")).text();
  assert.match(overviewMd, /\]\(https:\/\/salidium\.com\/docs\/quickstart\.md\)/);
  assert.doesNotMatch(overviewMd, /\]\(\/docs\//);
  assert.doesNotMatch(markdown, /\]\(\/docs\//);

  // Parity between HTML and Markdown single source of truth.
  const html = await (await fetchSite("http://localhost/docs/session-reports")).text();
  for (const claim of ["A command name alone never counts as proof", "partial scope"]) {
    assert.match(onePage, new RegExp(claim));
    assert.match(html, new RegExp(claim));
  }

  assertHouseRules(markdown, "docs.md");
  assertHouseRules(onePage, "docs/session-reports.md");
});

test("machine-readable routes, sitemap, robots.txt, and legacy redirects work cleanly", async () => {
  for (const path of ["/llms.txt", "/docs.md", "/docs/overview.md", "/docs/mcp.md"]) {
    const response = await fetchSite(`https://salidium.com${path}`);
    assert.equal(response.status, 200, `${path} should be served`);
    const body = await response.text();
    const hosts = [...new Set([...body.matchAll(/https?:\/\/[^/\s)]+/g)].map((m) => m[0]))];
    assert.deepEqual(hosts, ["https://salidium.com"], `${path} should only name the canonical host`);
    assertHouseRules(body, path);
  }

  const llms = await (await fetchSite("https://salidium.com/llms.txt")).text();
  for (const slug of DOC_SLUGS) {
    assert.match(llms, new RegExp(`https://salidium\\.com/docs/${slug}\\.md`), `llms.txt omits ${slug}`);
    const one = await fetchSite(`https://salidium.com/docs/${slug}.md`);
    assert.equal(one.status, 200, `/docs/${slug}.md should be served`);
  }

  // Sitemap lists root, docs index, and every canonical doc page.
  const sitemapRes = await fetchSite("https://salidium.com/sitemap.xml");
  assert.equal(sitemapRes.status, 200);
  const sitemap = await sitemapRes.text();
  for (const slug of DOC_SLUGS) {
    assert.match(sitemap, new RegExp(`<loc>https://salidium\\.com/docs/${slug}</loc>`));
  }

  // Robots advertises sitemap, llms.txt, and docs.md.
  const robotsRes = await fetchSite("https://salidium.com/robots.txt");
  assert.equal(robotsRes.status, 200);
  const robots = await robotsRes.text();
  assert.match(robots, /Sitemap: https:\/\/salidium\.com\/sitemap\.xml/);
  assert.match(robots, /https:\/\/salidium\.com\/llms\.txt/);

  // Every page advertises its Markdown alternate.
  const html = await (await fetchSite("https://salidium.com/docs/overview", { accept: "text/html" })).text();
  assert.match(html, /rel="alternate"[^>]*\/docs\/overview\.md"[^>]*type="text\/markdown"/);

  // Legacy doc slugs redirect cleanly (both HTML and Markdown).
  const legacyHtml = await fetchSite("https://salidium.com/docs/install");
  assert.equal(legacyHtml.status, 301);
  assert.equal(legacyHtml.headers.get("location"), "https://salidium.com/docs/quickstart");

  const legacyMd = await fetchSite("https://salidium.com/docs/report.md");
  assert.equal(legacyMd.status, 301);
  assert.equal(legacyMd.headers.get("location"), "https://salidium.com/docs/session-reports.md");
});

test("redirects www requests to the canonical HTTPS domain", async () => {
  const response = await fetchSite("https://www.salidium.com/docs?source=www");

  assert.equal(response.status, 308);
  assert.equal(response.headers.get("location"), "https://salidium.com/docs?source=www");
});

test("renders clean 404 recovery pages for unknown routes and docs slugs", async () => {
  const site404 = await fetchSite("http://localhost/no-such-page", { accept: "text/html" });
  assert.equal(site404.status, 404);
  const siteHtml = await site404.text();
  assert.match(siteHtml, /Page not found\./);
  assert.match(siteHtml, /Go Home/);
  assertHouseRules(siteHtml, "site 404");

  const doc404 = await fetchSite("http://localhost/docs/no-such-guide", { accept: "text/html" });
  assert.equal(doc404.status, 404);
  const docHtml = await doc404.text();
  assert.match(docHtml, /Guide not found\.|Page not found\./);
  assertHouseRules(docHtml, "docs 404");
});
