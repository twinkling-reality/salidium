"use client";

import Link from "next/link";
import { BrandMark } from "../../../packages/ui/src/components/Brand";

export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="state-shell">
      <header className="hero-topbar">
        <Link className="hero-brand" href="/" aria-label="Salidium Home">
          <BrandMark size={19} decorative />
          <span>Salidium</span>
        </Link>
        <nav className="hero-nav" aria-label="Primary">
          <Link href="/docs">Docs</Link>
        </nav>
      </header>

      <main id="main" className="state-main" tabIndex={-1}>
        <div className="state-card">
          <span className="state-code">Error</span>
          <h1 className="state-title">Something went wrong.</h1>
          <p className="state-copy">
            An unexpected error interrupted rendering this page. Try loading it again or return
            home.
          </p>
          <div className="state-actions">
            <button
              type="button"
              className="doc-action-btn doc-action-btn--primary"
              onClick={reset}
            >
              <span>Try Again</span>
            </button>
            <Link className="doc-action-btn" href="/">
              <span>Return Home</span>
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
