import { command, h, list, note, p, table, type RawPage } from "../types";

/*
 * The tools that read a repository instead of a session. They are released, and young: every page
 * says first that they read the code by its structure and can miss a connection.
 */
export const EARLY_PAGES: RawPage[] = [
  {
    group: "early",
    slug: "explorer",
    title: "Explorer",
    summary: "A map of a whole repository that you can click through.",
    blocks: [
      note("Early. Explorer reads the code by its structure and does not run it, so it can miss a connection."),
      p(
        "Explorer is for learning how a repository is put together. Salidium draws its main parts, each above what it uses. No agent session is needed, and no model is used.",
      ),
      p("Choose the name of a project in the session list. To add one without sessions, select the name over the map and enter the full path of its folder."),
      command("npx salidium open"),
      list(
        "Map: select a part to see its files, what it uses and what uses it. The lines of a file and the way of a call open beside the map.",
        "Edits: what you have not committed yet, the code it can reach, and the tests it affects.",
        "Health: findings such as exports that nothing seems to use, and the ways from a request to a dangerous call.",
        "History: what changed from commit to commit, and which sessions changed which parts.",
        "Compare: another repository beside this one.",
      ),
      p("⌘ and K finds a part, a file or a function by its name. On Windows and Linux, press Ctrl and K."),
      p("For a short overview in the terminal instead, run this in the repository:"),
      command("npx salidium explore --no-open"),
      h("What it is not"),
      p(
        "The project map on the page of a session is something else: it shows where the changes of that one session sit. See [The session page](/docs/session-reports).",
      ),
    ],
  },
  {
    group: "early",
    slug: "change-review",
    title: "Change review",
    summary: "An overview of what a code change affects.",
    blocks: [
      note("Early. It can miss a connection, so it does not replace your tests or a person who reads the change."),
      p(
        "A diff shows which lines changed. Change review shows what those lines may affect. It reads the code without running it, and no model is used.",
      ),
      table(
        ["Command", "What it looks at"],
        [
          ["`npx salidium review`", "The changes you have not committed."],
          ["`npx salidium review --base=main`", "What is committed since `main`. Changes that are not committed yet are left out."],
          ["`npx salidium tests`", "Which existing tests reach the change. It names them and does not run them."],
          ["`npx salidium diagnostics`", "The whole repository, for example exports that nothing seems to use."],
        ],
      ),
      h("What you see"),
      list(
        "A risk of low, medium or high. It comes from how much other code depends on the change, not from what the change means.",
        "The files and the entry points the change can reach, with the way to them.",
        "Which of your rules it breaks. See [Checks in pull requests](/docs/ci-and-automation).",
      ),
    ],
  },
  {
    group: "early",
    slug: "mcp",
    title: "Tools for your agent",
    summary: "Let a coding agent ask Salidium about its sessions and your code.",
    blocks: [
      p(
        "A coding agent often reads many files to answer a simple question. These tools let it ask Salidium instead. They use MCP, a common way to add tools to an agent.",
      ),
      p("First see what would change, then do it:"),
      command("npx salidium mcp install all --dry-run"),
      command("npx salidium mcp install all"),
      p(
        "This adds one entry to the settings of each agent it finds: Claude Code, Codex, Cursor and Antigravity. In place of `all` you can name one of them. Your other settings stay as they are.",
      ),
      p("An agent can then:"),
      list(
        "Ask what is still open in a session, and which files no check has covered.",
        "See whether another recorded session has changed the same files.",
        "Ask what uses a file or a function, and which tests reach a change.",
        "Get an overview of the repository, or only the pieces of code that match a question.",
      ),
      p(
        "If the record of another session is damaged, Salidium cannot tell which files that session changed. The field `unreadSessions` in the answer then holds the ids of these sessions and a note. All three tools scan within the 1,000 most recent sessions across all projects and stop once their limit is reached (`salidium_check_session` and `salidium_file_impact` check sessions at work in the last 15 minutes up to 30; `salidium_repo_coordination` uses `limit`, default 20 and max 100).",
      ),
      p("The tools only read. They do not change your code or your sessions. To take them out again:"),
      command("npx salidium mcp uninstall all"),
      note("Early. What the tools say about code comes from its structure, so it can miss a connection."),
    ],
  },
  {
    group: "early",
    slug: "ci-and-automation",
    title: "Checks in pull requests",
    summary: "Let a check fail when a change breaks a rule or looks risky.",
    blocks: [
      note("Early. The check reads the code by its structure. It does not run your tests and does not replace them."),
      p("First you need rules for your code. Salidium writes a file with one or two simple ones:"),
      command("npx salidium invariants init"),
      p(
        "The file is `.salidium/invariants.json` in the repository. If the parts of your code do not depend on each other in a circle today, one rule says that it must stay so. See whether the code keeps the rules:",
      ),
      command("npx salidium invariants check"),
      h("In a pull request"),
      p("Commit the file with the rules. Then run this in the check, with the whole history of the repository fetched:"),
      command("npx salidium review --base=origin/main --fail-on-invariant --fail-on-risk=high"),
      p(
        "The command ends with an error when a rule marked as must is broken, or when the risk is high. You can also write `medium`. Add `--format=sarif` for a file that code scanning tools can read, or `--format=markdown` for a summary.",
      ),
      h("Before each commit"),
      command("npm install -g salidium"),
      command("npx salidium hook install pre-commit"),
      p(
        "A commit then stops when a rule is broken. Salidium looks at what is staged, and not at other changes in your folder. Add `--fail-on-risk=high` to stop at a high risk too, or write `pre-push` to check each push.",
      ),
      note(
        "This helps you while you work and is no lock. When Salidium cannot check a commit, for example because the `salidium` command is missing, it says so and the commit goes through. `npx salidium hook uninstall pre-commit` takes the check out again.",
      ),
    ],
  },
];
