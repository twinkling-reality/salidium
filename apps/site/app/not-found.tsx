import type { Metadata } from "next";
import Link from "next/link";
import { PrimaryNav, SiteHead } from "./SiteHead";

export const metadata: Metadata = {
  title: "Page Not Found: Salidium",
  description: "The requested page does not exist on salidium.com.",
};

export default function NotFound() {
  return (
    <div className="state-shell">
      <SiteHead>
        <PrimaryNav />
      </SiteHead>

      <main id="main" className="state-main" tabIndex={-1}>
        <div className="state-card">
          <span className="state-code">404</span>
          <h1 className="state-title">Page not found.</h1>
          <p className="state-copy">
            The address you entered does not exist or may have moved.
          </p>
          <div className="state-actions">
            <Link className="doc-action-btn doc-action-btn--primary" href="/">
              <span>Go Home</span>
            </Link>
            <Link className="doc-action-btn" href="/docs">
              <span>Browse Docs</span>
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}
