import { command, h, list, note, p, shot, steps, table, terms, type RawPage } from "../types";

export const START_PAGES: RawPage[] = [
  {
    group: "start",
    slug: "overview",
    title: "What Salidium is",
    summary: "A report of what your coding agent did, made on your own machine.",
    blocks: [
      p(
        "Claude Code and Codex can work for a long time and leave a long transcript behind. Salidium turns each of those sessions into a short report you can check. It answers one question first: can you leave this alone, or does it need you?",
      ),
      p(
        "You start it with one command. It runs in the background on your computer, reads the sessions your agents already record, and shows the reports in your browser.",
      ),
      command("npx salidium"),
      shot(
        "masthead",
        "The top of a Salidium report: the session title, its status, path, agent and model, then the verdict with the count for Review beside it.",
      ),
      h("What you get"),
      table(
        ["You want to know", "Where you look"],
        [
          ["Which sessions need me now", "The session list. See [Session reports](/docs/session-reports)."],
          ["Did the tests pass after the last edit", "The verdict at the top of the report, and [Evidence](/docs/evidence)."],
          ["What did the agent change, and in what order", "Evidence, Rewind and History."],
          ["Why it was done this way", "Why & How, which a model can write for you. See [Explanations](/docs/explanations)."],
          ["Did Salidium see this, or did the agent only say it", "The labels in History. See [How we know](/docs/provenance)."],
        ],
      ),
      h("What it works with"),
      p(
        "Salidium supports Claude Code and Codex. It can also read OpenCode sessions, but that is experimental and off until you turn it on.",
      ),
      h("What it does not do"),
      list(
        "A report does not review your code or look for bugs. It says what the agent did and which checks the agent ran.",
        "It does not run your tests. If the agent ran none, the report says so.",
        "It does not stop or steer the agent.",
        "It does not need an account or an API key, and it sends no usage data.",
      ),
      p(
        "Reports are made without a model. Only a written Why & How, or a question you give to a model yourself, calls one. Both are off until you turn them on. [Privacy](/docs/privacy) says what is sent when you do.",
      ),
      note(
        "Salidium is open source under the MIT license. Next: [Quickstart](/docs/quickstart). For what it cannot see, read [Limits](/docs/limits).",
      ),
    ],
  },
  {
    group: "start",
    slug: "quickstart",
    title: "Quickstart",
    summary: "Install Salidium, see your first report, and remove it again if you want to.",
    blocks: [
      p("You need Node 24 or newer, and Claude Code or Codex."),
      h("Your first report"),
      steps([
        {
          title: "Start it",
          body: "Run this in any folder.",
          command: "npx salidium",
        },
        {
          title: "Answer two questions",
          body: "Salidium lists the agents it found and the settings files it wants to change, then asks if it may connect to them. Press y for yes. Next it asks whether a model may write Why and How. Local only, which makes no model calls, is the default.",
        },
        {
          title: "Trust the hooks in Codex",
          body: "Only if you use Codex. Open /hooks in Codex and trust the new Salidium hooks once.",
        },
        {
          title: "Look at a report",
          body: "Your browser opens. Sessions from the last seven days are read in, and a new session appears when your agent starts working. Click one to read its report.",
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
        "The Salidium page asking for a token, with the command salidium open to copy and a field for pasting a token.",
      ),
      p(
        "Run `npx salidium open`. It opens the page with the new token attached. You can also paste the token, or the whole address that contains it, into the field and choose Connect.",
      ),
      h("Stop it"),
      command("npx salidium stop"),
      p(
        "What your agents do while Salidium is stopped is read from their own files at the next start, up to seven days back. To leave a time out for good, run `npx salidium pause` instead. It lasts up to 24 hours, or until `npx salidium resume`.",
      ),
      h("Update from 0.9.0"),
      p(
        "Run this once. It takes the place of the running version and keeps your sessions, your settings and the connection to your agents. A page that is open signs out.",
      ),
      command("npx salidium@latest"),
      p(
        "If Salidium starts at login on your Mac, run `npx salidium@latest service install` instead. If you installed the short name, run `npm install -g salidium@latest` as well.",
      ),
      list(
        "Stored sessions are judged again in the background. Some that looked fine then say unverified, because their checks did not cover the whole change.",
        "Stored text is cleaned once with the new rules for secrets.",
        "If you ever changed how long sessions are kept, run `npx salidium retention` and read the line Policy. Version 0.9.0 could forget your choice at a restart, and an update cannot know which limit you meant.",
        "Before you go back to 0.9.0, start the new version once more after your last deletion. If it was stopped in the middle, 0.9.0 does not erase the rest.",
      ),
      h("Remove it"),
      steps([
        {
          title: "Take it out",
          body: "This lists what it will remove and asks: the hooks, the tools it gave your agents, the start at login, and the program in the background. Your reports stay.",
          command: "npx salidium uninstall",
        },
        {
          title: "Delete the data",
          body: "Delete the folder ~/.salidium. This deletes every report for good. The session files of Claude Code and Codex are not touched.",
        },
      ]),
      p("The `.salidium-backup` copies stay beside your settings files. You can delete them."),
      p("If something looks wrong, run `npx salidium doctor`. It checks the setup and prints what it finds."),
    ],
  },
];
