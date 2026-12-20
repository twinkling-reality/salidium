import type { Metadata } from "next";
import Link from "next/link";
import { CopyCommand } from "./DocsChrome";
import { GROUPS, OVERVIEW, pagesByGroup } from "./content";

const description =
  "Understand any codebase and verify coding-agent changes locally with Salidium Core and Salidium Live.";

export const metadata: Metadata = {
  title: "Salidium Docs",
  description,
  alternates: { canonical: "/docs", types: { "text/markdown": "/docs.md" } },
  openGraph: { title: "Salidium Docs", description, url: "/docs", images: [] },
  twitter: { card: "summary", title: "Salidium Docs", description, images: [] },
};

function ArrowRightIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8h9" />
      <path d="M8.75 4.25 12.5 8l-3.75 3.75" />
    </svg>
  );
}

export default function DocsIndex() {
  return (
    <main className="doc-main doc-index" id="main" tabIndex={-1}>
      <header className="doc-lede">
        <h1>{OVERVIEW.title}</h1>
        <p>{OVERVIEW.lede}</p>
      </header>

      <section className="doc-start-grid" aria-label="Choose a Surface">
        <div className="doc-start-card">
          <div className="doc-start-card-head">
            <h2>Salidium Core</h2>
            <span className="doc-badge">CLI &amp; MCP</span>
          </div>
          <p>
            Audit coding-agent sessions, explore architecture across four depths, verify diffs
            before merging, and connect local MCP tools.
          </p>
          <CopyCommand command="npx salidium" />
          <div className="doc-start-links">
            <Link className="doc-action-btn doc-action-btn--primary" href="/docs/quickstart">
              <span>Quickstart</span>
              <ArrowRightIcon />
            </Link>
            <Link className="doc-action-btn" href="/docs/mcp">
              <span>MCP Server</span>
            </Link>
          </div>
        </div>

        <div className="doc-start-card">
          <div className="doc-start-card-head">
            <h2>Salidium Live</h2>
            <span className="doc-badge">macOS</span>
          </div>
          <p>
            Answer codebase questions during live calls with sub-30 ms local previews, screen-share
            protection, and strict workspace isolation.
          </p>
          <div className="doc-start-meta">
            <span>Global Hotkey</span>
            <span className="doc-start-keys">
              <kbd>⌥</kbd>
              <kbd>⇧</kbd>
              <kbd>Space</kbd>
            </span>
          </div>
          <div className="doc-start-links">
            <Link className="doc-action-btn doc-action-btn--primary" href="/docs/live-overlay">
              <span>macOS Overlay</span>
              <ArrowRightIcon />
            </Link>
            <Link className="doc-action-btn" href="/docs/privacy-and-trust-zones">
              <span>Trust Zones</span>
            </Link>
          </div>
        </div>
      </section>

      <section className="doc-directory" aria-label="All Documentation Guides">
        {GROUPS.map((group) => (
          <div className="doc-directory-group" key={group.id} id={`group-${group.id}`}>
            <div className="doc-directory-head">
              <h2>{group.title}</h2>
              <p>{group.description}</p>
            </div>
            <ol className="doc-contents">
              {pagesByGroup(group.id).map((page) => (
                <li key={page.slug}>
                  <Link href={`/docs/${page.slug}`}>
                    <span className="doc-contents-title">{page.title}</span>
                    <span className="doc-contents-summary">{page.summary}</span>
                  </Link>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </section>
    </main>
  );
}
