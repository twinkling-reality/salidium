"use client";

import { useId, useState, type KeyboardEvent } from "react";
import { useCopy } from "../copy";
import type { CodeTab } from "./types";

function CopyMark({ done }: { done: boolean }) {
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

export function CodeBlock({
  lang,
  title,
  code,
}: {
  lang: string;
  title?: string;
  code: string;
}) {
  const { state, copy } = useCopy(code);

  return (
    <div className="doc-code">
      <div className="doc-code-head">
        <span className="doc-code-title">{title ?? lang.toUpperCase()}</span>
        <div className="doc-code-meta">
          {title && <span className="doc-code-lang">{lang}</span>}
          <button
            type="button"
            className="doc-code-copy"
            onClick={copy}
            data-state={state === "idle" ? undefined : state}
            aria-label={`Copy ${title ?? lang} snippet`}
          >
            <span>{state === "copied" ? "Copied" : "Copy"}</span>
            <CopyMark done={state === "copied"} />
          </button>
        </div>
      </div>
      <pre className="doc-code-pre">
        <code>{code}</code>
      </pre>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "Copied snippet" : state === "failed" ? "Copy failed." : ""}
      </span>
    </div>
  );
}

export function CodeTabsBlock({
  label,
  tabs,
}: {
  label: string;
  tabs: CodeTab[];
}) {
  const id = useId();
  const [index, setIndex] = useState(0);
  const current = tabs[index] ?? tabs[0];
  const { state, copy } = useCopy(current?.code ?? "");

  if (!current) return null;

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, i: number) => {
    let next = i;
    if (event.key === "ArrowRight") next = (i + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    setIndex(next);
    const el = document.getElementById(`${id}-tab-${next}`);
    el?.focus();
  };

  return (
    <div className="doc-code doc-code--tabs">
      <div className="doc-code-head doc-code-head--tabs">
        <div className="doc-tabs" role="tablist" aria-label={label}>
          {tabs.map((tab, i) => (
            <button
              key={tab.label}
              id={`${id}-tab-${i}`}
              type="button"
              role="tab"
              aria-selected={i === index}
              aria-controls={`${id}-panel`}
              tabIndex={i === index ? 0 : -1}
              className="doc-tab"
              onClick={() => setIndex(i)}
              onKeyDown={(e) => onTabKeyDown(e, i)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className="doc-code-copy"
          onClick={copy}
          data-state={state === "idle" ? undefined : state}
          aria-label={`Copy ${current.label} snippet`}
        >
          <span>{state === "copied" ? "Copied" : "Copy"}</span>
          <CopyMark done={state === "copied"} />
        </button>
      </div>

      {current.title && <div className="doc-code-subhead">{current.title}</div>}

      <div
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-tab-${index}`}
      >
        <pre className="doc-code-pre">
          <code>{current.code}</code>
        </pre>
      </div>

      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "Copied snippet" : state === "failed" ? "Copy failed." : ""}
      </span>
    </div>
  );
}
