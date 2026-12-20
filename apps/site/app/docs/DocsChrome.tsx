"use client";

import type { ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { BrandMark } from "../../../../packages/ui/src/components/Brand";
import { useCopy } from "../copy";
import { useTheme } from "../theme";
import { GROUPS, pagesByGroup, SEARCH_INDEX, type SearchEntry } from "./content";

function Mark({ done }: { done: boolean }) {
  return (
    <span className="doc-mark" data-done={done ? "" : undefined} aria-hidden="true">
      <svg
        className="doc-mark-glyph doc-mark-go"
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="9" y="9" width="11" height="11" rx="2" />
        <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
      </svg>
      <svg
        className="doc-mark-glyph doc-mark-done"
        viewBox="0 0 24 24"
        width="14"
        height="14"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M5 12.5 10 17.5 19 7" />
      </svg>
    </span>
  );
}

function scoreEntry(entry: SearchEntry, tokens: string[]): number {
  const title = entry.title.toLowerCase();
  const group = entry.group.toLowerCase();
  const summary = entry.summary.toLowerCase();
  let score = 0;

  for (const token of tokens) {
    if (!entry.keywords.includes(token)) return 0;
    if (title === token) score += 40;
    else if (title.startsWith(token)) score += 26;
    else if (title.includes(token)) score += 16;
    else if (group.includes(token)) score += 8;
    else if (summary.includes(token)) score += 6;
    else score += 3;
  }

  // Prefer page-level entries over subsections on close ties.
  if (!entry.section) score += 4;
  return score;
}

function DocsSearch() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const results = useMemo(() => {
    const clean = query.trim().toLowerCase();
    if (!clean) {
      return SEARCH_INDEX.filter((item) => !item.section).slice(0, 8);
    }
    const tokens = clean.split(/\s+/).filter(Boolean);
    return SEARCH_INDEX.map((entry) => ({ entry, score: scoreEntry(entry, tokens) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((row) => row.entry);
  }, [query]);

  const safeIdx = Math.min(activeIdx, Math.max(0, results.length - 1));

  useEffect(() => {
    const onGlobalKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setOpen((was) => !was);
        return;
      }
      if (event.key === "Escape" && open) {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onGlobalKey);
    return () => document.removeEventListener("keydown", onGlobalKey);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const close = () => {
    setOpen(false);
    setQuery("");
    setActiveIdx(0);
    triggerRef.current?.focus();
  };

  const navigate = (href: string) => {
    setOpen(false);
    setQuery("");
    setActiveIdx(0);
    router.push(href);
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="doc-search-trigger"
        onClick={() => setOpen(true)}
        aria-label="Search Documentation"
      >
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="7.2" cy="7.2" r="4.8" />
          <path d="m11 11 3 3" />
        </svg>
        <span className="doc-search-trigger-label">Search Docs</span>
        <span className="doc-search-kbd" aria-hidden="true">
          ⌘K
        </span>
      </button>

      {open && (
        <div
          className="doc-search-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) close();
          }}
        >
          <div
            className="doc-search-dialog"
            role="dialog"
            aria-modal="true"
            aria-label="Search Documentation"
          >
            <div className="doc-search-input-row">
              <svg
                viewBox="0 0 16 16"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="7.2" cy="7.2" r="4.8" />
                <path d="m11 11 3 3" />
              </svg>
              <input
                ref={inputRef}
                type="search"
                className="doc-search-input"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIdx(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setActiveIdx((i) => (results.length ? (i + 1) % results.length : 0));
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setActiveIdx((i) =>
                      results.length ? (i - 1 + results.length) % results.length : 0,
                    );
                  } else if (event.key === "Enter" && results[safeIdx]) {
                    event.preventDefault();
                    navigate(results[safeIdx].href);
                  }
                }}
                placeholder="Search pages, CLI commands, MCP tools, or TrustZones..."
                aria-label="Search Documentation Query"
              />
              <button type="button" className="doc-search-esc" onClick={close}>
                Esc
              </button>
            </div>

            <div className="doc-search-results" role="listbox" aria-label="Search Results">
              {results.length === 0 ? (
                <div className="doc-search-empty">No matching pages or sections found.</div>
              ) : (
                results.map((item, idx) => (
                  <button
                    key={item.href}
                    type="button"
                    role="option"
                    aria-selected={idx === safeIdx}
                    className={`doc-search-item${idx === safeIdx ? " is-active" : ""}`}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => navigate(item.href)}
                  >
                    <span className="doc-search-item-head">
                      <span className="doc-search-item-title">{item.title}</span>
                      <span className="doc-search-item-group">
                        {item.section ? `${item.group} / ${item.section}` : item.group}
                      </span>
                    </span>
                    <span className="doc-search-item-summary">{item.summary}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function AgentMenu({ markdown, mdPath }: { markdown: string; mdPath: string }) {
  const { state, answered, copy } = useCopy(markdown);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  const ask = (base: string) => () => {
    const url = `${window.location.origin}${mdPath}`;
    window.open(
      `${base}${encodeURIComponent(`Read ${url} and answer questions about Salidium using it.`)}`,
      "_blank",
      "noopener,noreferrer",
    );
    setOpen(false);
  };

  return (
    <div className="doc-agent" ref={wrap}>
      <button
        className="doc-agent-copy"
        type="button"
        onClick={copy}
        data-state={state === "idle" ? undefined : state}
      >
        <span className="doc-swap">
          <span className="doc-swap-said">Copy Page</span>
          <span className="doc-swap-ack" aria-hidden="true">
            {answered === "copied" ? "Copied" : "Press ⌘C"}
          </span>
        </span>
        <Mark done={state === "copied"} />
      </button>

      <button
        className="doc-agent-more"
        type="button"
        ref={trigger}
        aria-expanded={open}
        aria-controls="doc-agent-menu"
        aria-label="More Markdown and AI Options"
        onClick={() => setOpen((was: boolean) => !was)}
      >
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
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>

      <div className={`doc-agent-menu arrives ${open ? "is-open" : ""}`} id="doc-agent-menu">
        <a href={mdPath} onClick={() => setOpen(false)}>
          View as Markdown
        </a>
        <a href="/llms.txt" onClick={() => setOpen(false)}>
          View llms.txt
        </a>
        <button type="button" onClick={ask("https://claude.ai/new?q=")}>
          Open in Claude
        </button>
        <button type="button" onClick={ask("https://chatgpt.com/?q=")}>
          Open in ChatGPT
        </button>
      </div>

      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "Page copied as Markdown" : state === "failed" ? "Copy failed." : ""}
      </span>
    </div>
  );
}

export function CopyCommand({ command }: { command: string }) {
  const { state, copy } = useCopy(command);

  return (
    <>
      <button
        className="doc-command"
        type="button"
        onClick={copy}
        data-state={state === "idle" ? undefined : state}
        aria-label={`Copy ${command}`}
      >
        <code>
          <span className="doc-command-prompt" aria-hidden="true">
            $
          </span>
          {command}
        </code>
        <Mark done={state === "copied"} />
      </button>
      <span className="sr-only" aria-live="polite">
        {state === "copied"
          ? "Copied"
          : state === "failed"
            ? "Copy failed. Select the command and press Command C."
            : ""}
      </span>
    </>
  );
}

function DocsNav() {
  const path = usePathname();

  return (
    <nav className="doc-nav" aria-label="Documentation">
      <div className="doc-nav-groups">
        {GROUPS.map((group) => (
          <div className="doc-nav-group" key={group.id}>
            <div className="doc-nav-group-title">{group.title}</div>
            <ul>
              {pagesByGroup(group.id).map((page) => {
                const href = `/docs/${page.slug}`;
                return (
                  <li key={page.slug}>
                    <Link
                      href={href}
                      aria-current={path === href ? "page" : undefined}
                      suppressHydrationWarning
                    >
                      {page.title}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </nav>
  );
}

export function DocsShell({
  markdown,
  mdPath,
  children,
}: {
  markdown: string;
  mdPath: string;
  children: ReactNode;
}) {
  const { theme, toggle } = useTheme();

  return (
    <div className="doc-page">
      <header className="doc-head">
        <div className="doc-head-inner">
          <Link className="doc-brand" href="/" aria-label="Salidium Home">
            <BrandMark size={19} decorative />
            <span>Salidium</span>
          </Link>
          <span className="doc-brand-divider" aria-hidden="true">
            /
          </span>
          <Link className="doc-brand-section" href="/docs">
            Docs
          </Link>

          <div className="doc-head-actions">
            <DocsSearch />
            <AgentMenu markdown={markdown} mdPath={mdPath} />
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
          </div>
        </div>
      </header>

      <div className="doc-frame">
        <DocsNav />
        {children}
      </div>
    </div>
  );
}
