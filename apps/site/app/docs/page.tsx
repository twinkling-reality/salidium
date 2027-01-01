import type { Metadata } from "next";
import Link from "next/link";
import { CopyCommand } from "./DocsChrome";
import { GROUPS, OVERVIEW, pagesByGroup } from "./content";

const description =
  "Read each session of Claude Code or Codex on one page: what you asked, what the agent answered, and what Salidium recorded locally.";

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

      <section className="doc-start-grid" aria-label="Where to start">
        <div className="doc-start-card">
          <div className="doc-start-card-head">
            <h2>Sessions</h2>
            <span className="doc-badge">Version 0.11</span>
          </div>
          <p>
            Open any session of Claude Code or Codex on one page: what you asked, what the agent
            answered, and what was recorded.
          </p>
          <CopyCommand command="npx salidium" />
          <div className="doc-start-links">
            <Link className="doc-action-btn doc-action-btn--primary" href="/docs/quickstart">
              <span>Quickstart</span>
              <ArrowRightIcon />
            </Link>
            <Link className="doc-action-btn" href="/docs/session-reports">
              <span>The session page</span>
            </Link>
          </div>
        </div>

        <div className="doc-start-card">
          <div className="doc-start-card-head">
            <h2>Salidium Live</h2>
            <span className="doc-badge">Early access</span>
          </div>
          <p>A floating window for macOS. It is not released, so there is nothing to install yet.</p>
          <div className="doc-start-links">
            <Link className="doc-action-btn" href="/docs/live-overlay">
              <span>What it is</span>
            </Link>
          </div>
        </div>
      </section>

      <section className="doc-directory" aria-label="All pages">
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
