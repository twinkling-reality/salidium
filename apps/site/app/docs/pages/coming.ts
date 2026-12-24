import { h, list, note, p, type RawPage } from "../types";

export const COMING_PAGES: RawPage[] = [
  {
    group: "coming",
    slug: "live-overlay",
    title: "Salidium Live",
    summary: "A floating window for macOS. It is not released, so there is nothing to download yet.",
    blocks: [
      note("Not in 0.9.0. Salidium Live is being built, and no command or download exists for it yet."),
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
        "Version 0.9.0 has nothing like Live. It does something different: it turns a coding agent's work into a report you read in the browser. [Session reports](/docs/session-reports) explains how.",
      ),
    ],
  },
  {
    group: "coming",
    slug: "explorer",
    title: "Explorer",
    summary: "A map of a whole repository that you can click through. It is not released yet.",
    blocks: [
      note("Not in 0.9.0. Explorer is being built, and no command or download exists for it yet."),
      p(
        "Explorer is for learning how a repository is put together. You add a repository from your computer, and Salidium draws its main parts and the connections between them. No agent session is needed.",
      ),
      list(
        "Click a part to see its files, its code and the parts it connects to.",
        "Pick a function and follow its calls one step at a time.",
        "Search for a file or a function by name.",
        "Take a short walk through the repository, one stop at a time.",
        "See which parts have changes you have not committed.",
      ),
      h("What you can do today"),
      p(
        "Version 0.9.0 can show where an agent's changes sit in your code: what the changed files import and what imports them. This is experimental and needs your permission for each repository. Run `npx salidium map allow .` inside the repository, then open a [session report](/docs/session-reports).",
      ),
    ],
  },
  {
    group: "coming",
    slug: "change-review",
    title: "Change review",
    summary: "An overview of what a code change affects. It is not released yet.",
    blocks: [
      note("Not in 0.9.0. Change review is being built, and no command or download exists for it yet."),
      p(
        "A diff shows which lines changed. Change review shows what those lines may affect. It works on changes you have not committed, or on the difference between two commits.",
      ),
      list(
        "Which other code depends on what you changed.",
        "Which existing tests reach the change, and where no test was found.",
        "Whether the code breaks a rule you wrote down, such as one folder not importing another.",
        "Which web routes and packages were added or removed.",
      ),
      p(
        "A second view checks the whole repository. It lists things such as exports that nothing seems to use. Both views read the code without running it, so they can miss a connection.",
      ),
      h("What you can do today"),
      p(
        "Version 0.9.0 shows what an agent changed in a session and which checks ran. [Evidence](/docs/evidence) shows which changed files have had a passing check since their last edit.",
      ),
    ],
  },
  {
    group: "coming",
    slug: "mcp",
    title: "Tools for your agent",
    summary: "Tools that let a coding agent ask Salidium about your code. They are not released yet.",
    blocks: [
      note("Not in 0.9.0. These tools are being built, and no command or download exists for them yet."),
      p(
        "A coding agent often reads many files to answer a simple question. These tools let it ask Salidium instead. They use MCP, a common way to add tools to an agent. Setup is being built for Claude Code, Cursor, Codex and Antigravity.",
      ),
      p("An agent can then:"),
      list(
        "Get an overview of the repository.",
        "Fetch only the pieces of code that match a question.",
        "Ask which code depends on a function, and which tests reach a change.",
        "Check an edit against your rules before writing it to a file.",
        "See whether another recorded session has changed the same files.",
      ),
      h("What you can do today"),
      p(
        "Version 0.9.0 has no tools for agents. It records what Claude Code or Codex does and shows it to you. A program of your own can read those reports with a read-only key from `npx salidium consumer create LABEL`. See [CLI](/docs/cli).",
      ),
    ],
  },
  {
    group: "coming",
    slug: "ci-and-automation",
    title: "Checks in pull requests",
    summary: "A Salidium check that can run on every pull request. It is not released yet.",
    blocks: [
      note("Not in 0.9.0. This check is being built, and no command or download exists for it yet."),
      p(
        "You write down rules for your code. One example is that the core folder must not import from the web folder. Salidium then checks the code against them.",
      ),
      list(
        "The check can run in the automation you already use for pull requests. It fails when a rule you marked as required is broken.",
        "It can also fail when a change looks risky, for example because much other code depends on it.",
        "It can write a short summary, or a file that code scanning tools can read.",
        "The same check can run on your computer before a commit or a push.",
      ),
      h("What you can do today"),
      p(
        "Version 0.9.0 has no check for pull requests. On your own computer, [Evidence](/docs/evidence) shows which tests, builds and other checks an agent ran in a session, and whether they passed.",
      ),
    ],
  },
];
