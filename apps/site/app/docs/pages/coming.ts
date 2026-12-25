import { h, note, p, type RawPage } from "../types";

export const COMING_PAGES: RawPage[] = [
  {
    group: "coming",
    slug: "live-overlay",
    title: "Salidium Live",
    summary: "A floating window for macOS. It is not released, so there is nothing to download yet.",
    blocks: [
      note("Not in 0.10. Salidium Live is being built, and no command or download exists for it yet."),
      p(
        "Salidium Live is a floating window for macOS. You ask a question about your code, and the answer appears in that window.",
      ),
      p(
        "An answer can have three parts: a few plain sentences, a small diagram, and the lines of code it is about.",
      ),
      p(
        "Live is a separate product from the `salidium` package on npm. It is in early access, which means it is not open to everyone. Installing the npm package does not give you Live.",
      ),
      h("What you can do today"),
      p(
        "Version 0.10 has nothing like Live. It does something different: it turns a coding agent's work into a report you read in the browser. [Session reports](/docs/session-reports) explains how.",
      ),
    ],
  },
];
