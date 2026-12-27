import { code, command, h, list, note, p, shot, steps, table, terms, type RawPage } from "../types";

export const START_PAGES: RawPage[] = [
  {
    group: "start",
    slug: "overview",
    title: "What Salidium is",
    summary: "One page for each session of your coding agent, made on your own machine.",
    blocks: [
      p(
        "Claude Code and Codex can work for a long time and leave a long transcript behind. Salidium puts each of those sessions on one page: what you asked, what the agent answered, and what Salidium recorded.",
      ),
      p(
        "You start it with one command. It runs in the background on your computer, reads the sessions your agents already record, and shows them in your browser.",
      ),
      command("npx salidium"),
      shot(
        "session",
        "The page of a session in Salidium: the request, the agent's answer, and beside it what Salidium recorded.",
      ),
      h("What you can look up"),
      table(
        ["You want to know", "Where you look"],
        [
          ["Which sessions need your attention", "At the top of [the session list](/docs/sessions)."],
          ["Did the tests pass, and did code change afterwards", "In the box Recorded by Salidium on [the session page](/docs/session-reports)."],
          ["What did the agent change", "Under Changed files on the same page, with the changed lines."],
          ["What did it do, and in what order", "Under Activity, which holds every step."],
          ["Why it was done this way", "Under Explanation, if you let a model write one. See [Explanations](/docs/explanations)."],
          ["Is a part of the request missing", "Salidium cannot tell. Ask another agent on the page starts one that compares the files with your request."],
        ],
      ),
      h("What it works with"),
      p(
        "Salidium supports Claude Code and Codex. It can also read OpenCode sessions, but that is experimental and off until you turn it on.",
      ),
      h("What it does not do"),
      list(
        "It does not decide whether the work is complete or correct, and it does not look for bugs. It shows what was recorded.",
        "It does not run your tests. If the agent ran none, the page says so.",
        "It does not stop or steer the agent.",
        "It does not need an account or an API key, and it sends no usage data.",
      ),
      p(
        "The page is made without a model. Two things call one: an explanation of why and how the work was done, and Ask another agent. Both are off until you turn explanations on. [Privacy](/docs/privacy) says what is sent when you do.",
      ),
      note(
        "Salidium is open source under the MIT license. Next: [Quickstart](/docs/quickstart). For what it cannot see, read [Keyboard and limits](/docs/limits).",
      ),
    ],
  },
  {
    group: "start",
    slug: "quickstart",
    title: "Quickstart",
    summary: "Install Salidium, open your first session, and remove it again if you want to.",
    blocks: [
      p("You need Node 24 or newer, and Claude Code or Codex."),
      h("Your first session"),
      steps([
        {
          title: "Start it",
          body: "Run this in any folder.",
          command: "npx salidium",
        },
        {
          title: "Answer two questions",
          body: "Salidium lists the agents it found and the settings files it wants to change, then asks if it may connect to them. Press y for yes. Next it asks whether a model may write explanations. Local only, which makes no model calls, is the default.",
        },
        {
          title: "Trust the hooks in Codex",
          body: "Only if you use Codex. Open /hooks in Codex and trust the new Salidium hooks once.",
        },
        {
          title: "Open a session",
          body: "Your browser opens. Sessions from the last seven days are read in, and a new session appears when your agent starts working. Choose one in the list to open its page.",
        },
      ]),
      h("What it changes"),
      p(
        "A hook is a command your agent runs when something happens, such as the end of a reply. Salidium uses hooks to hear about it at once.",
      ),
      terms([
        ["`~/.claude/settings.json`", "Gets the hook entries for Claude Code."],
        ["`~/.codex/hooks.json`", "Gets the hook entries for Codex."],
        ["`~/.salidium`", "A new folder for what Salidium keeps, including the small script the hooks call."],
      ]),
      p(
        "Your other settings stay as they are. If a settings file already exists, Salidium first copies it to the same name with `.salidium-backup` at the end. That copy is the file before the latest change, not always the original.",
      ),
      h("Open it again"),
      p(
        "Closing the browser tab does not stop Salidium. Run `npx salidium` again, or `npx salidium open`, to come back to the page. Both start Salidium if it was stopped.",
      ),
      note(
        "`npx` does not add a `salidium` command to your terminal. If you want the short name, run `npm install -g salidium` once.",
      ),
      h("When the page asks for a token"),
      p(
        "The page needs a token to read your sessions. The token changes every time Salidium starts, so a tab from before a restart signs out and says so.",
      ),
      shot(
        "gate",
        "The page Connect to Salidium, with the command npx salidium open to copy and a field for a link or a key.",
      ),
      p(
        "Run `npx salidium open`. It opens the page with the new token attached. Other open tabs in the same browser then go on by themselves. You can also paste the token, or the whole address that contains it, into the field and choose Connect.",
      ),
      h("Stop it"),
      command("npx salidium stop"),
      p(
        "What your agents do while Salidium is stopped is read from their own files at the next start, up to seven days back. To leave a time out for good, run `npx salidium pause` instead. It lasts up to 24 hours, or until `npx salidium resume`.",
      ),
      h("Update it"),
      command("npx salidium@latest"),
      p(
        "It takes the place of the running version and keeps your sessions, your settings and the connection to your agents. If you used version 0.9.0, read [Update from 0.9.0](/docs/update) first. Much of the interface has changed.",
      ),
      h("Remove it"),
      steps([
        {
          title: "Take it out",
          body: "This lists what it will remove and asks: the hooks, the tools it gave your agents, the start at login, and the program in the background. Your sessions stay.",
          command: "npx salidium uninstall",
        },
        {
          title: "Delete the data",
          body: "Delete the folder ~/.salidium. This deletes every session in Salidium for good. The session files of Claude Code and Codex are not touched.",
        },
      ]),
      p("The `.salidium-backup` copies stay beside your settings files. You can delete them."),
      p("If something looks wrong, run `npx salidium doctor`. It checks the setup and prints what it finds."),
    ],
  },
  {
    group: "start",
    slug: "update",
    title: "Update from 0.9.0",
    summary: "How to update, what went away, and where you find the rest.",
    blocks: [
      p(
        "Version 0.9.0 showed a session as a report with several views. In version 0.10 each session has one page. It shows what was recorded and no longer gives a verdict.",
      ),
      h("Update"),
      p(
        "Run this once. It takes the place of the running version and keeps your sessions, your settings and the connection to your agents. A page that is open signs out.",
      ),
      command("npx salidium@latest"),
      p("If Salidium starts at login on your Mac, run this instead:"),
      command("npx salidium@latest service install"),
      p("If you installed the short name, run `npm install -g salidium@latest` as well."),
      h("Check how long sessions are kept"),
      p(
        "Do this if you ever changed that limit. Version 0.9.0 could forget your choice at a restart, and an update cannot know which limit you meant. Look at the line Policy:",
      ),
      command("npx salidium retention"),
      p("The same command with `30`, `90`, `365` or `forever` changes the limit."),
      h("Your stored sessions"),
      p(
        "Salidium reads them again in the background, the sessions of the last 14 days first. Until that is done, the page says how many are not searchable yet. It also goes through the stored commands and their output once more with the newer rules for secrets.",
      ),
      h("What went away, and what to use now"),
      table(
        ["In 0.9.0", "In 0.10"],
        [
          ["The verdict, with Verified, Remaining and Review", "Gone. The page shows how the last run of each check ended and which files changed afterwards. It does not decide whether the work is complete."],
          ["Unverified, as a label on files", "Gone. Files that changed after a check are named under that check."],
          ["Warnings about risky commands", "Gone. Every command stands under Activity, without a judgment."],
          ["Overview, a drawing of the changed files and what they connect to", "Changed files lists the files. Project map under More shows the connections."],
          ["Steps", "Activity."],
          ["Why & How as a drawing", "Explanation, as text with timeline dots and joining lanes."],
          ["Evidence, with the table of all checks", "Recorded by Salidium, beside the answer. It shows the last run of each check. Earlier runs stand under Activity."],
          ["History, with its filter and the count of new entries", "Activity. It has no filter. Search all sessions finds words inside a session."],
          ["Rewind", "Gone. The page always shows the present state. Earlier requests holds each request with the answer it got."],
          ["Personalize terms", "Gone. Words that not everybody knows are explained under the answer. Delete saved terms in Settings, Models, removes the terms you saved."],
          ["Customize, for your own colors and spacing in the drawings", "Gone. Settings, Appearance has light, dark and higher contrast. The theme, the colors and the density there are for the Explorer."],
          ["Export and Delete Session in the toolbar", "Save as a file and Delete this session, both under More."],
          ["Project Map in the toolbar", "Project map, under More."],
          ["Models & Usage and Ingest & Storage in the toolbar", "The tabs Models and Storage in Settings."],
          ["The groups Review, Working and Recent in the list", "Groups that say what is recorded, such as A check failed. See [The session list](/docs/sessions)."],
          ["The newest session opened by itself", "The list opens, and you choose."],
          ["The key h for History", "Gone. See [Keyboard and limits](/docs/limits) for the keys."],
        ],
      ),
      p(
        "Nothing you stored was deleted. The files of Save as a file and the credentials for other programs keep the fields of 0.9.0, such as `verdict`, so what you built on them goes on working.",
      ),
      h("Go back to 0.9.0"),
      p("If you deleted sessions since the update, start the new version once more first, so that it can finish. Then:"),
      code("sh", "npx salidium stop\nnpx salidium@0.9.0"),
      p("If Salidium starts at login on your Mac, run `npx salidium@0.9.0 service install` instead of the second line."),
      p(
        "Archived sessions are in the list of 0.9.0 again. What 0.9.0 deletes can stay readable inside the database file until the new version runs again.",
      ),
      p("The release notes list every other change: `CHANGELOG.md` in the repository."),
    ],
  },
];
