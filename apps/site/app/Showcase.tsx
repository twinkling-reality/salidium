"use client";

import { useState } from "react";
import Link from "next/link";
import { BrandMark } from "../../../packages/ui/src/components/Brand";
import { useCopy } from "./copy";
import { useTheme } from "./theme";

const COMMAND = "npx salidium";
const GITHUB_URL = "https://github.com/twinkling-reality/salidium";
const MACOS_DOWNLOAD_URL = "https://github.com/twinkling-reality/salidium/releases";

const TOUR_ALT =
  "The Salidium interface showing a session list and a visual report for Fix double charges on checkout retry with Why and How diagrams and evidence.";

const LIVE_ALT =
  "Salidium Live native macOS Smoked Liquid Glass floating overlay with glowing orb, Follow up capsule, and unified answer sheet stepping through Checkout, RetryWorker, OrderKey, and Stripe with syntax-highlighted source code.";

type StageSurface = "report" | "live";

function CliCommandPill() {
  const { state, copy } = useCopy(COMMAND);
  const copied = state === "copied";
  const failed = state === "failed";

  return (
    <>
      <button
        type="button"
        onClick={copy}
        className="cta-pill cta-pill--cli"
        data-state={state === "idle" ? undefined : state}
        aria-label={`Copy ${COMMAND}`}
      >
        <span className="cta-cli-prompt" aria-hidden="true">
          $
        </span>
        <code className="cta-cli-code">{COMMAND}</code>
        <span className="cta-cli-well" aria-hidden="true">
          <svg
            className="cta-cli-glyph cta-cli-glyph--copy"
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" />
            <path d="M3.5 10.5H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h6.5a1 1 0 0 1 1 1v.5" />
          </svg>
          <svg
            className="cta-cli-glyph cta-cli-glyph--check"
            viewBox="0 0 16 16"
            width="13"
            height="13"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M3.5 8.5 6.5 11.5 12.5 4.75" />
          </svg>
        </span>
      </button>
      <span className="sr-only" aria-live="polite">
        {copied
          ? "Copied"
          : failed
            ? "Copy failed. Select the command and press Command C."
            : ""}
      </span>
    </>
  );
}

function AppleMark() {
  return (
    <svg
      className="cta-apple-icon"
      viewBox="0 0 16 16"
      width="13"
      height="13"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12.66 8.52c-.02-1.88 1.54-2.79 1.61-2.83-.88-1.29-2.25-1.46-2.73-1.48-1.15-.12-2.26.69-2.85.69-.59 0-1.49-.67-2.46-.65-1.25.02-2.41.74-3.05 1.87-1.32 2.29-.34 5.66.93 7.51.63.9 1.37 1.92 2.34 1.88.95-.04 1.31-.61 2.46-.61 1.14 0 1.47.61 2.46.59 1.02-.02 1.66-.92 2.28-1.83.73-1.05 1.02-2.08 1.04-2.13-.02-.01-1.99-.77-2.03-3.01ZM10.78 2.95c.52-.63.87-1.5.77-2.38-.75.03-1.67.5-2.2 1.13-.47.55-.89 1.44-.78 2.3.84.06 1.69-.42 2.21-1.05Z" />
    </svg>
  );
}

function ExpandArrow() {
  return (
    <svg
      className="corner-card-arrow"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 11 11 5" />
      <path d="M6.25 5H11v4.75" />
    </svg>
  );
}

export function Showcase() {
  const { theme, toggle } = useTheme();
  const [active, setActive] = useState<StageSurface>("report");

  const reportActive = active === "report";
  const liveActive = active === "live";

  return (
    <div className="hero-viewport" data-surface={active}>
      <header className="hero-topbar">
        <Link className="hero-brand" href="/" aria-label="Salidium Home">
          <BrandMark size={19} decorative />
          <span>Salidium</span>
        </Link>

        <nav className="hero-nav" aria-label="Primary">
          <Link href="/docs">Docs</Link>
          <a href={GITHUB_URL}>GitHub</a>
          <button
            className="theme-toggle"
            type="button"
            onClick={toggle}
            aria-label={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
            title={`Switch to ${theme === "light" ? "dark" : "light"} theme`}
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
        </nav>
      </header>

      <section className="hero-canvas" aria-labelledby="hero-title">
        <div className="hero-stage">
          <div className="hero-backdrop-word" aria-hidden="true">
            salidium
          </div>

          <div className="hero-center-slot">
            <figure
              className={`hero-window hero-window--report${reportActive ? " is-active" : ""}`}
              aria-hidden={!reportActive}
            >
              <picture className="shot-picture shot-picture--light">
                <source media="(prefers-reduced-motion: reduce)" srcSet="/tour-light-static.png" />
                <source type="image/webp" srcSet="/tour-light.webp" />
                <img
                  className="shot shot-light hero-window-img"
                  src="/tour-light.gif"
                  alt={TOUR_ALT}
                  width={1440}
                  height={920}
                />
              </picture>
              <picture className="shot-picture shot-picture--dark">
                <source media="(prefers-reduced-motion: reduce)" srcSet="/tour-dark-static.png" />
                <source type="image/webp" srcSet="/tour-dark.webp" />
                <img
                  className="shot shot-dark hero-window-img"
                  src="/tour-dark.gif"
                  alt={TOUR_ALT}
                  width={1440}
                  height={920}
                />
              </picture>
            </figure>

            <figure
              className={`hero-window hero-window--live${liveActive ? " is-active" : ""}`}
              aria-hidden={!liveActive}
            >
              <picture className="shot-picture shot-picture--live">
                <source media="(prefers-reduced-motion: reduce)" srcSet="/live-hud-static.png" />
                <source type="image/webp" srcSet="/live-hud.webp" />
                <img
                  className="hero-window-img hero-window-img--live"
                  src="/live-hud.png"
                  alt={LIVE_ALT}
                  width={1040}
                  height={780}
                />
              </picture>
            </figure>
          </div>

          <button
            id="stage-preview-live"
            type="button"
            className={`corner-card corner-card--right${reportActive ? " is-visible" : ""}`}
            onClick={() => setActive("live")}
            disabled={!reportActive}
            tabIndex={reportActive ? 0 : -1}
            aria-hidden={!reportActive}
            aria-label="Bring Salidium Live macOS Overlay to Center"
          >
            <span className="corner-card-surface">
              <span className="corner-card-thumb corner-card-thumb--live">
                <img
                  src="/live-hud-thumb.png"
                  alt=""
                  width={1040}
                  height={780}
                  aria-hidden="true"
                />
              </span>
              <span className="corner-card-meta">
                <span className="corner-card-copy">
                  <span className="corner-card-title">Salidium Live</span>
                  <span className="corner-card-sub">macOS Overlay</span>
                </span>
                <span className="corner-card-badge" aria-hidden="true">
                  <ExpandArrow />
                </span>
              </span>
            </span>
          </button>

          <button
            id="stage-preview-report"
            type="button"
            className={`corner-card corner-card--left${liveActive ? " is-visible" : ""}`}
            onClick={() => setActive("report")}
            disabled={!liveActive}
            tabIndex={liveActive ? 0 : -1}
            aria-hidden={!liveActive}
            aria-label="Bring Salidium CLI Visual Reports to Center"
          >
            <span className="corner-card-surface">
              <span className="corner-card-thumb">
                <img
                  className="shot shot-light"
                  src="/tour-light-static.png"
                  alt=""
                  width={1440}
                  height={920}
                  aria-hidden="true"
                />
                <img
                  className="shot shot-dark"
                  src="/tour-dark-static.png"
                  alt=""
                  width={1440}
                  height={920}
                  aria-hidden="true"
                />
              </span>
              <span className="corner-card-meta">
                <span className="corner-card-copy">
                  <span className="corner-card-title">Salidium CLI</span>
                  <span className="corner-card-sub">Visual Reports</span>
                </span>
                <span className="corner-card-badge" aria-hidden="true">
                  <ExpandArrow />
                </span>
              </span>
            </span>
          </button>
        </div>

        <footer className="hero-foot">
          <h1 id="hero-title" className="hero-title">
            Understand software at agent speed.
            <span className="hero-subtitle">Visual comprehension for every codebase.</span>
          </h1>

          <div className="hero-actions">
            <a className="cta-pill cta-pill--primary" href={MACOS_DOWNLOAD_URL}>
              <AppleMark />
              <span>Download for macOS</span>
            </a>
            <CliCommandPill />
          </div>
        </footer>
      </section>
    </div>
  );
}
