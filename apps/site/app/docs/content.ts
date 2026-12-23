/*
 * Central Salidium documentation assembler.
 * Compiles modular per-group page files into one typed tree powering HTML routes,
 * `/docs.md`, `/docs/<slug>.md`, `/llms.txt`, `/sitemap.xml`, and instant `Cmd+K` search.
 */

import SHOTS from "./shots.json";
import { AGENT_PAGES } from "./pages/agents";
import { CORE_PAGES } from "./pages/core";
import { LIVE_PAGES } from "./pages/live";
import { REFERENCE_PAGES } from "./pages/reference";
import { START_PAGES } from "./pages/start";
import {
  headingId,
  type Block,
  type DocGroup,
  type DocGroupId,
  type Page,
  type SearchEntry,
} from "./types";

export { headingId };
export type { Block, CodeTab, DocGroup, DocGroupId, Page, SearchEntry, StepItem } from "./types";

type Shot = { width: number; height: number; light: string; dark: string };

export const GROUPS: readonly DocGroup[] = [
  {
    id: "start",
    title: "Get Started",
    description: "How Salidium works and how to install it in under a minute.",
  },
  {
    id: "core",
    title: "Salidium Core",
    description: "Visual session reports, interactive architecture maps, diff review, and diagnostics.",
  },
  {
    id: "live",
    title: "Salidium Live",
    description: "Floating macOS overlay for live calls, portfolio recall, and guided tours.",
  },
  {
    id: "agents",
    title: "Agents & CI",
    description: "Local MCP server for coding agents, architectural invariants, and GitHub Actions.",
  },
  {
    id: "reference",
    title: "Reference",
    description: "Privacy boundaries, CLI commands, environment variables, and shortcuts.",
  },
];

export const LEGACY_REDIRECTS: Record<string, string> = {
  install: "quickstart",
  "the-page": "quickstart",
  sessions: "session-reports",
  report: "session-reports",
  evidence: "session-reports",
  rewind: "session-reports",
  records: "session-reports",
  explanations: "session-reports",
  local: "privacy-and-trust-zones",
  keyboard: "limits",
  environment: "cli",
};

const RAW = [
  ...START_PAGES,
  ...CORE_PAGES,
  ...LIVE_PAGES,
  ...AGENT_PAGES,
  ...REFERENCE_PAGES,
];

export const PAGES: Page[] = RAW.map((page, i) => ({ ...page, n: i + 1 }));

export function pagesByGroup(group: DocGroupId): Page[] {
  return PAGES.filter((page) => page.group === group);
}

export function findPage(slug: string): Page | undefined {
  return PAGES.find((page) => page.slug === slug);
}

export function pageHeadings(page: Page): Array<{ id: string; text: string }> {
  const seen = new Map<string, number>();
  const out: Array<{ id: string; text: string }> = [];
  for (const block of page.blocks) {
    if (block.kind !== "h") continue;
    const base = headingId(block.text) || "section";
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    out.push({ id: count === 1 ? base : `${base}-${count}`, text: block.text });
  }
  return out;
}

export const OVERVIEW = {
  title: "Salidium Documentation",
  lede: "Understand any codebase and verify coding-agent changes locally. Use Salidium Core from your terminal, or Salidium Live on macOS.",
};

function blockKeywords(block: Block): string {
  switch (block.kind) {
    case "p":
    case "h":
    case "note":
      return block.text;
    case "command":
      return block.command;
    case "code":
      return `${block.title ?? ""} ${block.lang}`;
    case "codeTabs":
      return block.tabs.map((t) => `${t.label} ${t.title ?? ""}`).join(" ");
    case "steps":
      return block.items.map((s) => `${s.title} ${s.command ?? ""}`).join(" ");
    case "list":
      return block.items.join(" ");
    case "terms":
      return block.items.map(([k, v]) => `${k} ${v}`).join(" ");
    case "table":
      return block.rows.map((r) => r[0] ?? "").join(" ");
    case "keys":
      return block.items.map(([ks, m]) => `${ks.join(" ")} ${m}`).join(" ");
    case "shot":
    case "media":
      return block.alt;
  }
}

export function buildSearchIndex(): SearchEntry[] {
  const groupNames = new Map(GROUPS.map((g) => [g.id, g.title]));
  const entries: SearchEntry[] = [];

  for (const page of PAGES) {
    const groupTitle = groupNames.get(page.group) ?? page.group;
    const pageKeywordText = page.blocks
      .map(blockKeywords)
      .join(" ")
      .replace(/[`*[\]()]/g, " ")
      .replace(/\s+/g, " ")
      .slice(0, 1200)
      .toLowerCase();

    entries.push({
      slug: page.slug,
      title: page.title,
      group: groupTitle,
      summary: page.summary,
      href: `/docs/${page.slug}`,
      keywords: `${page.title} ${groupTitle} ${page.summary} ${pageKeywordText}`.toLowerCase(),
    });

    for (const heading of pageHeadings(page)) {
      entries.push({
        slug: page.slug,
        title: heading.text,
        group: groupTitle,
        summary: `${page.title}: ${page.summary}`,
        href: `/docs/${page.slug}#${heading.id}`,
        section: page.title,
        keywords: `${heading.text} ${page.title} ${groupTitle}`.toLowerCase(),
      });
    }
  }

  return entries;
}

export const SEARCH_INDEX: SearchEntry[] = buildSearchIndex();

export function llmsTxt(origin = "https://salidium.com"): string {
  const lines: string[] = [
    "# Salidium",
    "",
    `> ${OVERVIEW.lede}`,
    "",
    "## Agent Notes",
    "",
    "- Every documentation page is available as clean Markdown by appending `.md` (for example, `/docs/overview.md`).",
    "- Deterministic local operations (indexing, graphs, structural change review, diagnostics, verification, MCP tools, and sub-30 ms Salidium Live previews) run locally with zero external API calls.",
    "- Optional Why and How explanations and Salidium Live full answers use configured model providers or local loopback Ollama; Salidium never claims zero-cloud across optional model turns.",
    "",
  ];

  for (const group of GROUPS) {
    lines.push(`## ${group.title}`, "");
    for (const page of pagesByGroup(group.id)) {
      lines.push(`- [${page.title}](${origin}/docs/${page.slug}.md): ${page.summary}`);
    }
    lines.push("");
  }

  lines.push(
    "## Full Documentation",
    "",
    `- [Complete Salidium Documentation as One Markdown File](${origin}/docs.md)`,
    "",
  );

  return lines.join("\n");
}

function links(text: string, origin: string): string {
  return text.replace(/\]\(\/docs\/([a-z0-9-]+)\)/g, `](${origin}/docs/$1.md)`);
}

function escapeCell(cell: string): string {
  return cell.replace(/\|/g, "\\|");
}

export function docsMarkdown(origin = "https://salidium.com", slug?: string): string {
  const pages = slug ? PAGES.filter((page) => page.slug === slug) : PAGES;
  const out: string[] = [];
  const top = slug ? 1 : 2;
  const hash = (n: number) => "#".repeat(n);

  if (!slug) {
    out.push(`# ${OVERVIEW.title}`, "", OVERVIEW.lede, "", `Source: ${origin}/docs`, "");
  }

  for (const page of pages) {
    out.push(
      slug ? `# ${page.title}` : `${hash(top)} ${page.n}. ${page.title}`,
      "",
      page.summary,
      "",
      `Source: ${origin}/docs/${page.slug}`,
      "",
    );
    for (const block of page.blocks) {
      if (block.kind === "p") out.push(links(block.text, origin), "");
      else if (block.kind === "h") out.push(`${hash(top + 1)} ${block.text}`, "");
      else if (block.kind === "note") out.push(`> ${links(block.text, origin)}`, "");
      else if (block.kind === "list")
        out.push(...block.items.map((item) => `- ${links(item, origin)}`), "");
      else if (block.kind === "command") out.push("```sh", block.command, "```", "");
      else if (block.kind === "code") {
        if (block.title) out.push(`**${block.title}**`, "");
        out.push(`\`\`\`${block.lang}`, block.code, "```", "");
      } else if (block.kind === "codeTabs") {
        for (const tab of block.tabs) {
          out.push(
            tab.title ? `**${tab.label} (${tab.title})**` : `**${tab.label}**`,
            "",
            `\`\`\`${tab.lang}`,
            tab.code,
            "```",
            "",
          );
        }
      } else if (block.kind === "steps") {
        block.items.forEach((item, idx) => {
          out.push(`${idx + 1}. **${item.title}**: ${links(item.body, origin)}`, "");
          if (item.command) out.push("```sh", item.command, "```", "");
          if (item.code) {
            if (item.code.title) out.push(`**${item.code.title}**`, "");
            out.push(`\`\`\`${item.code.lang}`, item.code.code, "```", "");
          }
        });
      } else if (block.kind === "shot") {
        const file = (SHOTS as Record<string, Shot>)[block.name]?.light;
        if (file) out.push(`![${block.alt}](${origin}/docs/${file})`, "");
      } else if (block.kind === "media") {
        out.push(`![${block.alt}](${origin}${block.src})`, "");
      } else if (block.kind === "terms") {
        out.push(
          ...block.items.map(([name, meaning]) => `- **${links(name, origin)}**: ${links(meaning, origin)}`),
          "",
        );
      } else if (block.kind === "keys") {
        out.push(
          ...block.items.map(
            ([ks, meaning]) => `- **${ks.map((k) => `\`${k}\``).join(" ")}**: ${meaning}`,
          ),
          "",
        );
      } else if (block.kind === "table") {
        out.push(
          `| ${block.headers.map((head) => escapeCell(links(head, origin))).join(" | ")} |`,
          `| ${block.headers.map(() => "---").join(" | ")} |`,
          ...block.rows.map(
            (row) => `| ${row.map((cell) => escapeCell(links(cell, origin))).join(" | ")} |`,
          ),
          "",
        );
      }
    }
  }

  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}
