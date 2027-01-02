"use client";

import Link from "next/link";
import { useState } from "react";
import { PrimaryNav, SiteHead } from "./SiteHead";
import { useCopy } from "./copy";

const COMMAND = "npx salidium";
const TOUR_ALT =
  "The Salidium interface showing the session list and one page for Fix double charges on checkout retry: your request, the agent's answer, and the recorded facts beside it.";

const LIVE_ALT =
  "Salidium Live native macOS Smoked Liquid Glass floating overlay with glowing orb, Follow up capsule, and unified answer sheet stepping through Checkout, RetryWorker, OrderKey, and Stripe with syntax-highlighted source code.";

type StageSurface = "report" | "live";

export function CliCommandPill() {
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
  const [active, setActive] = useState<StageSurface>("report");

  const reportActive = active === "report";
  const liveActive = active === "live";

  return (
    <div className="hero-viewport" data-surface={active}>
      <SiteHead>
        <PrimaryNav />
      </SiteHead>

      <section className="site-frame hero-canvas" aria-labelledby="hero-title">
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
                  src="/walkthrough-light.gif"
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
                  src="/walkthrough-dark.gif"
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
            <span className="hero-subtitle">Interactive comprehension for modern software.</span>
          </h1>

          <div className="hero-actions">
            <Link className="cta-pill cta-pill--primary" href="/docs">
              <span>Read the docs</span>
            </Link>
            <CliCommandPill />
          </div>
        </footer>
      </section>
    </div>
  );
}
