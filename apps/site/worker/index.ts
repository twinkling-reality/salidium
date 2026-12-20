/** Cloudflare Worker entry point for the Salidium site and documentation. */
import handler from "vinext/server/app-router-entry";
import { docsMarkdown, findPage, LEGACY_REDIRECTS, llmsTxt, PAGES } from "../app/docs/content";

const CANONICAL_HOST = "salidium.com";
const REDIRECT_HOST = `www.${CANONICAL_HOST}`;

export default {
  async fetch(
    request: Request,
    env?: Parameters<typeof handler.fetch>[1],
    ctx?: Parameters<typeof handler.fetch>[2],
  ): Promise<Response> {
    const url = new URL(request.url);

    if (url.hostname === REDIRECT_HOST) {
      url.protocol = "https:";
      url.hostname = CANONICAL_HOST;
      url.port = "";
      return Response.redirect(url, 308);
    }

    if (url.pathname === "/llms.txt") {
      return new Response(llmsTxt(url.origin), {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      });
    }

    if (url.pathname === "/robots.txt") {
      return new Response(
        [
          "User-agent: *",
          "Allow: /",
          "",
          `Sitemap: ${url.origin}/sitemap.xml`,
          "",
          "# Documentation as plain text and per-page Markdown:",
          `# ${url.origin}/llms.txt`,
          `# ${url.origin}/docs.md`,
          "",
        ].join("\n"),
        {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
        },
      );
    }

    if (url.pathname === "/sitemap.xml") {
      const paths = ["/", "/docs", ...PAGES.map((page) => `/docs/${page.slug}`)];
      return new Response(
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          ...paths.map((path) => `  <url><loc>${url.origin}${path}</loc></url>`),
          "</urlset>",
          "",
        ].join("\n"),
        {
          headers: {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
        },
      );
    }

    if (url.pathname === "/favicon.ico") {
      return Response.redirect(`${url.origin}/favicon-v2.svg`, 301);
    }

    // Preserve external links to earlier doc slugs across HTML and Markdown endpoints.
    const legacyRoute = /^\/docs\/([a-z0-9-]+?)(\.md)?$/.exec(url.pathname);
    if (legacyRoute) {
      const target = LEGACY_REDIRECTS[legacyRoute[1]];
      if (target) {
        const suffix = legacyRoute[2] ?? "";
        return Response.redirect(`${url.origin}/docs/${target}${suffix}`, 301);
      }
    }

    const markdown = /^\/docs(?:\/([a-z0-9-]+))?\.md$/.exec(url.pathname);
    if (markdown) {
      if (markdown[1] && !findPage(markdown[1])) {
        return new Response("Not found\n", {
          status: 404,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }
      return new Response(docsMarkdown(url.origin, markdown[1]), {
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "public, max-age=300",
        },
      });
    }

    return handler.fetch(request, env, ctx);
  },
};
