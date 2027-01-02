/*
 * Central Salidium documentation assembler.
 * Compiles modular per-group page files into one typed tree powering HTML routes,
 * `/docs.md`, `/docs/<slug>.md`, `/llms.txt`, `/sitemap.xml`, and instant `Cmd+K` search.
 */

import SHOTS from "./shots.json";
import { COMING_PAGES } from "./pages/coming";
import { CORE_PAGES } from "./pages/core";
import { EARLY_PAGES } from "./pages/early";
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
    title: "Get started",
    description: "What Salidium is, and the one command that starts it.",
  },
  {
    id: "core",
    title: "Sessions",
    description: "What you asked, what the agent answered, and what was recorded.",
  },
  {
    id: "reference",
    title: "Reference",
    description: "Privacy, settings, commands, shortcuts and limits.",
  },
  {
    id: "early",
    title: "A whole repository",
    description: "Early tools that read your code instead of a session.",
  },
  {
    id: "coming",
    title: "Coming",
    description: "Not released yet. It is not in version 0.12.",
  },
];

export const LEGACY_REDIRECTS: Record<string, string> = {
  install: "quickstart",
  "the-page": "quickstart",
  report: "session-reports",
  evidence: "session-reports",
  rewind: "update",
  history: "update",
  records: "session-reports",
  local: "privacy",
  "privacy-and-trust-zones": "privacy",
  keyboard: "limits",
  environment: "cli",
  storage: "settings",
  diagnostics: "change-review",
  "portfolio-and-tours": "live-overlay",
};

const RAW = [...START_PAGES, ...CORE_PAGES, ...REFERENCE_PAGES, ...EARLY_PAGES, ...COMING_PAGES];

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
  title: "Documentation",
  lede: "Salidium shows each session of Claude Code and Codex on one page: what you asked, what the agent answered, and what was recorded.",
};

/** Every word a reader can see in a block, so the search finds what the page says. */
function blockText(block: Block): string {
  switch (block.kind) {
    case "p":
    case "h":
    case "note":
      return block.text;
    case "command":
      return block.command;
    case "code":
      return `${block.title ?? ""} ${block.code}`;
    case "codeTabs":
      return block.tabs.map((t) => `${t.label} ${t.title ?? ""} ${t.code}`).join(" ");
    case "steps":
      return block.items
        .map((s) => [s.title, s.body, s.command, s.code?.title, s.code?.code].join(" "))
        .join(" ");
    case "list":
      return block.items.join(" ");
    case "terms":
      return block.items.map(([k, v]) => `${k} ${v}`).join(" ");
    case "table":
      return [block.headers, ...block.rows].map((row) => row.join(" ")).join(" ");
    case "keys":
      return block.items.map(([ks, m]) => `${ks.join(" ")} ${m}`).join(" ");
    case "shot":
      return block.alt;
    case "media":
      return [block.alt, block.caption].filter(Boolean).join(" ");
  }
}

function searchable(...parts: string[]): string {
  return parts
    .join(" ")
    .replace(/\]\([^)]*\)/g, " ")
    .replace(/[`*[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** One entry for each page and one for each section, each holding the whole of its own text. */
export function buildSearchIndex(): SearchEntry[] {
  const groupNames = new Map(GROUPS.map((g) => [g.id, g.title]));
  const entries: SearchEntry[] = [];

  for (const page of PAGES) {
    const group = groupNames.get(page.group) ?? page.group;
    entries.push({
      slug: page.slug,
      title: page.title,
      group,
      summary: page.summary,
      href: `/docs/${page.slug}`,
      keywords: searchable(page.title, group, page.summary, ...page.blocks.map(blockText)),
    });

    const headings = pageHeadings(page);
    let section = -1;
    const text = headings.map(() => [] as string[]);
    for (const block of page.blocks) {
      if (block.kind === "h") section += 1;
      else if (section >= 0) text[section].push(blockText(block));
    }
    headings.forEach((heading, i) => {
      entries.push({
        slug: page.slug,
        title: heading.text,
        group,
        summary: `${page.title}: ${page.summary}`,
        href: `/docs/${page.slug}#${heading.id}`,
        section: page.title,
        keywords: searchable(heading.text, page.title, group, ...text[i]),
      });
    });
  }

  return entries;
}

export const SEARCH_INDEX: SearchEntry[] = buildSearchIndex();

function scoreEntry(entry: SearchEntry, tokens: string[]): { score: number; named: boolean } {
  const title = entry.title.toLowerCase();
  const group = entry.group.toLowerCase();
  const summary = entry.summary.toLowerCase();
  let score = 0;
  let named = false;

  for (const token of tokens) {
    if (!entry.keywords.includes(token)) return { score: 0, named: false };
    if (title === token) score += 40;
    else if (title.startsWith(token)) score += 26;
    else if (title.includes(token)) score += 16;
    else if (group.includes(token)) score += 8;
    else if (!entry.section && summary.includes(token)) score += 6;
    else score += 3;
    if (title.includes(token)) named = true;
  }

  // Prefer page-level entries over subsections on close ties.
  if (!entry.section) score += 4;
  return { score, named };
}

/** The best matches, first page entries for an empty query. */
export function searchDocs(query: string, limit = 10): SearchEntry[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return SEARCH_INDEX.filter((entry) => !entry.section).slice(0, 8);

  const hits = SEARCH_INDEX.map((entry) => ({ entry, ...scoreEntry(entry, tokens) })).filter(
    (hit) => hit.score > 0,
  );
  // Words found only in the body of one section lead there, not to the top of its page.
  const inSection = new Set(hits.filter((hit) => hit.entry.section).map((hit) => hit.entry.slug));
  return hits
    .filter((hit) => hit.entry.section || hit.named || !inSection.has(hit.entry.slug))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((hit) => hit.entry);
}

export function llmsTxt(origin = "https://salidium.com"): string {
  const lines: string[] = [
    "# Salidium",
    "",
    `> ${OVERVIEW.lede}`,
    "",
    "## Notes for agents",
    "",
    "- Every documentation page is available as clean Markdown by appending `.md` (for example, `/docs/overview.md`).",
    "- These pages describe the released npm package `salidium` version 0.12. Pages under A whole repository describe early tools that can miss a connection. The page under Coming describes something that is not released.",
    "- The page of a session is made on the reader's own machine, without a model. The optional explanations call the model provider the reader chooses, or a local Ollama model.",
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
    "## Everything in one file",
    "",
    `- [The whole documentation as one Markdown file](${origin}/docs.md)`,
    "",
  );

  return lines.join("\n");
}

function links(text: string, origin: string): string {
  return text.replace(
    /\]\(\/docs\/([a-z0-9-]+)(#[a-z0-9-]+)?\)/g,
    (_, slug: string, hash = "") => `](${origin}/docs/${slug}.md${hash})`,
  );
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
