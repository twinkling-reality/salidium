"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useTheme } from "./theme";

export const GITHUB_URL = "https://github.com/twinkling-reality/salidium";

/**
 * The mark of the product, as in `packages/ui/src/assets/brand/salidium-mark.svg`. It is drawn here once
 * more, because the site is built where only its own packages are installed. A test compares the two.
 */
function BrandMark({ size }: { size: number }) {
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true" focusable="false">
      <path
        fill="currentColor"
        d="M 16.5 87.5 L 16.5 46.81 A 22.5 22.5 0 0 1 25.16 29.07 L 47.7 11.49 L 47.7 33.68 L 35.92 42.87 A 5 5 0 0 0 34 46.81 L 34 87.5 Q 34 89.5 32 89.5 L 18.5 89.5 Q 16.5 89.5 16.5 87.5 Z"
      />
      <path
        fill="currentColor"
        d="M 83.5 87.5 L 83.5 46.81 A 22.5 22.5 0 0 0 74.84 29.07 L 52.3 11.49 L 52.3 33.68 L 64.08 42.87 A 5 5 0 0 1 66 46.81 L 66 87.5 Q 66 89.5 68 89.5 L 81.5 89.5 Q 83.5 89.5 83.5 87.5 Z"
      />
    </svg>
  );
}

function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const label = `Switch to ${theme === "light" ? "dark" : "light"} theme`;

  return (
    <button
      className="theme-toggle"
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      suppressHydrationWarning
    >
      <svg
        className="theme-glyph theme-glyph--moon"
        viewBox="0 0 18 18"
        width="15"
        height="15"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M14.2 10.75A5.75 5.75 0 0 1 7.25 3.8a5.85 5.85 0 1 0 6.95 6.95Z" />
      </svg>
      <svg
        className="theme-glyph theme-glyph--sun"
        viewBox="0 0 18 18"
        width="16"
        height="16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="9" cy="9" r="3.1" />
        <path d="M9 2.25v1.45M9 14.3v1.45M2.25 9h1.45M14.3 9h1.45M4.23 4.23l1.03 1.03M12.74 12.74l1.03 1.03M13.77 4.23l-1.03 1.03M5.26 12.74l-1.03 1.03" />
      </svg>
    </button>
  );
}

export function PrimaryNav() {
  return (
    <nav className="site-nav" aria-label="Primary">
      <Link href="/docs">Docs</Link>
      <a href={GITHUB_URL}>GitHub</a>
    </nav>
  );
}

/*
 * The one header. Every page renders this, so the brand on the left and the theme button on the
 * right are the same two fixed points wherever a visitor goes, and only what sits between them
 * changes. `section` names where you are, beside the brand.
 */
export function SiteHead({
  section,
  ruled = false,
  children,
}: {
  section?: ReactNode;
  ruled?: boolean;
  children?: ReactNode;
}) {
  return (
    <header className={ruled ? "site-head site-head--ruled" : "site-head"}>
      <div className="site-frame site-head-inner">
        <Link className="site-brand" href="/" aria-label="Salidium Home">
          <BrandMark size={19} />
          <span>Salidium</span>
        </Link>
        {section}
        <div className="site-head-actions">
          {children}
          <ThemeToggle />
        </div>
      </div>
    </header>
  );
}
