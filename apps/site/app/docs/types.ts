/*
 * Shared typed schema and authoring helpers for Salidium documentation pages.
 * Each page group lives in `app/docs/pages/*.ts` and compiles into one tree for
 * HTML rendering, `/docs.md`, `/docs/<slug>.md`, `/llms.txt`, `/sitemap.xml`, and `Cmd+K` search.
 */

export type CodeTab = {
  label: string;
  lang: string;
  title?: string;
  code: string;
};

export type StepItem = {
  title: string;
  body: string;
  command?: string;
  code?: {
    lang: string;
    title?: string;
    code: string;
  };
};

export type Block =
  | { kind: "p"; text: string }
  | { kind: "h"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "terms"; items: Array<[string, string]> }
  | { kind: "keys"; items: Array<[string[], string]> }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "command"; command: string }
  | { kind: "code"; lang: string; title?: string; code: string }
  | { kind: "codeTabs"; label: string; tabs: CodeTab[] }
  | { kind: "steps"; items: StepItem[] }
  | { kind: "shot"; name: string; alt: string; cropped?: boolean }
  | {
      kind: "media";
      src: string;
      darkSrc?: string;
      alt: string;
      width: number;
      height: number;
      caption?: string;
      frame?: "studio" | "plain";
    }
  | { kind: "note"; text: string };

export type DocGroupId = "start" | "core" | "reference" | "early" | "coming";

export type DocGroup = {
  id: DocGroupId;
  title: string;
  description: string;
};

export type RawPage = {
  group: DocGroupId;
  slug: string;
  title: string;
  summary: string;
  blocks: Block[];
};

export type Page = RawPage & { n: number };

export type SearchEntry = {
  slug: string;
  title: string;
  group: string;
  summary: string;
  href: string;
  section?: string;
  keywords: string;
};

export const p = (text: string): Block => ({ kind: "p", text });
export const h = (text: string): Block => ({ kind: "h", text });
export const list = (...items: string[]): Block => ({ kind: "list", items });
export const terms = (items: Array<[string, string]>): Block => ({ kind: "terms", items });
export const keys = (items: Array<[string[], string]>): Block => ({ kind: "keys", items });
export const table = (headers: string[], rows: string[][]): Block => ({
  kind: "table",
  headers,
  rows,
});
export const note = (text: string): Block => ({ kind: "note", text });
export const command = (c: string): Block => ({ kind: "command", command: c });
export const code = (lang: string, snippet: string, title?: string): Block => ({
  kind: "code",
  lang,
  code: snippet.trimEnd(),
  ...(title ? { title } : {}),
});
export const codeTabs = (label: string, tabs: CodeTab[]): Block => ({
  kind: "codeTabs",
  label,
  tabs: tabs.map((t) => ({ ...t, code: t.code.trimEnd() })),
});
export const steps = (items: StepItem[]): Block => ({
  kind: "steps",
  items: items.map((item) =>
    item.code ? { ...item, code: { ...item.code, code: item.code.code.trimEnd() } } : item,
  ),
});
export const shot = (name: string, alt: string, cropped = false): Block => ({
  kind: "shot",
  name,
  alt,
  cropped,
});
export const media = (spec: {
  src: string;
  darkSrc?: string;
  alt: string;
  width: number;
  height: number;
  caption?: string;
  frame?: "studio" | "plain";
}): Block => ({ kind: "media", ...spec });

export function headingId(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
