import Link from "next/link";

export default function DocsNotFound() {
  return (
    <main className="doc-main doc-notfound" id="main" tabIndex={-1}>
      <div className="state-card state-card--inline">
        <span className="state-code">404</span>
        <h1 className="state-title">Guide not found.</h1>
        <p className="state-copy">
          This documentation page does not exist or may have moved. Use the sidebar, press{" "}
          <code>⌘K</code> to search, or jump to a guide below.
        </p>
        <div className="state-actions">
          <Link className="doc-action-btn doc-action-btn--primary" href="/docs">
            <span>All pages</span>
          </Link>
          <Link className="doc-action-btn" href="/docs/quickstart">
            <span>Quickstart</span>
          </Link>
        </div>
        <ul className="state-links">
          <li>
            <Link href="/docs/overview">Overview</Link>
          </li>
          <li>
            <Link href="/docs/session-reports">The session page</Link>
          </li>
          <li>
            <Link href="/docs/cli">Commands</Link>
          </li>
        </ul>
      </div>
    </main>
  );
}
