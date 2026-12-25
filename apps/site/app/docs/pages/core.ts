import { command, h, list, note, p, shot, table, terms, type RawPage } from "../types";

export const CORE_PAGES: RawPage[] = [
  {
    group: "core",
    slug: "session-reports",
    title: "Session reports",
    summary: "Find the session that needs you, and read what happened in it.",
    blocks: [
      p("Every run of your agent becomes a session, and every session has a report. The report updates while the agent works."),
      h("The session list"),
      shot(
        "sessions",
        "The Salidium session list, grouped into Review, Working and Recent, with the Find a session field above it.",
        true,
      ),
      terms([
        ["Review", "The agent waits for you, or something is flagged in a session that was active in the last 30 minutes. A session that has ended moves to Recent, even with a flag."],
        ["Working", "Still running, with nothing flagged."],
        ["Recent", "Other sessions, newest first."],
      ]),
      p("Find a session searches all stored sessions by name, repository, path or id. It does not search the text inside a session."),
      h("The verdict"),
      p("The colored line under the title is the verdict. Salidium takes the first of these that is true:"),
      list(
        "The agent is waiting for you.",
        "A test, build, typecheck or lint failed, and it has not passed again since.",
        "The agent is running a command or a tool right now.",
        "Files changed and no passing check came after the last edit. The verdict then says unverified.",
        "The last passing check, by name.",
        "Something else is flagged, no files changed, or nothing is recorded yet.",
      ),
      p("Click the verdict to open Verified. Review and Remaining beside it show a count and open their own lists."),
      h("Verified"),
      p("Verified lists the test, build, typecheck and lint commands that Salidium knows. It reads the output and the exit code of each run."),
      terms([
        ["Passed or failed", "The output or the exit code said so."],
        ["Partial", "The output says passed and the exit code says failed."],
        ["Unknown", "Salidium found no result it can read."],
      ]),
      p(
        "The word subset means that the command named only some files or tests. If the agent ran only a subset, or only lint, the report still says unverified. One test file run through a package script, such as `npm test -- one.test.js`, can look like a run of all tests.",
      ),
      h("Remaining"),
      p(
        "Remaining lists open steps of the agent's plan, failed checks without a later pass, and up to five sentences of the agent that begin with words such as TODO, Next step or Remaining work.",
      ),
      p(
        "An empty Remaining does not mean that nothing is left. A list under a heading such as Next steps is not found. The report in the terminal calls this list LEFT.",
      ),
      h("Review"),
      list(
        "The agent asked for permission, for input, or a question.",
        "A check or a reply failed.",
        "A risky command ran, such as `rm -rf`, a force push, a hard reset or `--no-verify`.",
        "Work was pushed.",
        "Files changed and no passing check followed.",
        "The agent said checks pass, and Salidium saw no passing check in that turn.",
      ),
      h("The views"),
      terms([
        ["Overview", "The agent and its tools, the edited files, and the checks. A failing check comes first, with the edits before it and its output."],
        ["Steps", "One card for each prompt: what was read, edited and checked. Its title is what the agent said last."],
        ["Why & How", "The [explanation](/docs/explanations) if there is one, or a summary made without a model."],
      ]),
      p(
        "On Overview, Detail sets how much is shown: Summary, Standard or Full. Customize changes the look.",
      ),
      p(
        "Project Map in the toolbar shows where the changed files sit in the repository. It is experimental and stays empty until you allow that repository. Sessions from before you installed Salidium have no map.",
      ),
      h("Rewind and History"),
      p(
        "Rewind shows the report as it was at an earlier moment. Drag the handle, click a badge, or click the handle and use the arrow keys. Choose Now to return, or Whole session when the session has ended.",
      ),
      shot("rewind", "The Rewind track below a Salidium report, with bands for turns and badges for edits and checks."),
      p(
        "History lists every change, oldest first, with a filter by kind. If something happened since you last opened a session, a button such as Show 3 new appears in the toolbar.",
      ),
      p("Choose record beside an entry to see where it comes from. See [How we know](/docs/provenance)."),
      h("Export"),
      p(
        "Export saves the report as a JSON file on your computer and uploads nothing. The file holds folder paths and text from your prompts, so read it before you share it.",
      ),
    ],
  },
  {
    group: "core",
    slug: "evidence",
    title: "Evidence",
    summary: "The working behind the verdict, in four views.",
    blocks: [
      p(
        "The verdict is one line. Choose Evidence above a report to see what is behind it. The button is there once the session has something to show.",
      ),
      shot(
        "evidence",
        "The Evidence panel in Salidium on Coverage, with one square for each changed file, beside Checks, Changed and What happened.",
      ),
      table(
        ["View", "Question it answers"],
        [
          ["Coverage", "Which changed files had a passing check after their last edit?"],
          ["Checks", "Which checks ran, and how did each run end?"],
          ["Changed", "Which files changed the most?"],
          ["What happened", "What did the agent do, turn by turn?"],
        ],
      ),
      p("A view with nothing in it is left out. A session that changed no files has no Coverage and no Changed."),
      h("Coverage"),
      p(
        "Each square is one changed file. A filled square means that a passing check ran after the last edit of that file. An empty square means that none did.",
      ),
      p(
        "A filled square does not prove that the check tested that file. It only says what ran after what. A full grid does not mean that the whole project passes.",
      ),
      p("The grid draws the first 120 files. Click a square to open the record of that file."),
      h("Checks"),
      p(
        "Runs are grouped by kind: test, build, typecheck and lint. In each row the oldest run is first. A hollow mark means that Salidium worked the result out, because the agent reported no exit code. With Claude Code this is normal.",
      ),
      h("Changed"),
      p(
        "The files with the most changed lines come first, with lines added and removed. The view draws the 20 largest and counts the rest. A question mark means that no passing check ran after the last edit.",
      ),
      h("What happened"),
      p(
        "Each turn starts with your prompt. Open it to see what was read, edited, run and committed. If the agent gave work to subagents, they are listed here too.",
      ),
      p("A turn that edited files and ran no check afterwards is marked unchecked. This is often the first thing to look for."),
      note(
        "Most rows open a record, which shows the event behind them. Read [How we know](/docs/provenance) for what a record can and cannot prove.",
      ),
    ],
  },
  {
    group: "core",
    slug: "explanations",
    title: "Explanations",
    summary: "The optional Why and How: who writes it, what is sent, and how to turn it off.",
    blocks: [
      p(
        "Everything else in a report is made without a model. A written Why & How is the exception, so Salidium keeps it apart. It never changes what counts as checked, failed or open.",
      ),
      h("When it runs"),
      table(
        ["Setting", "What happens"],
        [
          ["Local only", "No model calls. This is the default."],
          ["When done", "A call after the session ends, or after 30 quiet minutes."],
          ["Each reply", "A call after each reply of the agent."],
        ],
      ),
      p("Choose it under Session summaries in Settings, Models, or in the terminal:"),
      command("npx salidium explanations when-done"),
      p("The other two values are `each-reply` and `off`. Without a value the command prints the current setting."),
      shot(
        "models-usage",
        "The Models & Usage panel in Salidium, with the coding model, the choices Local only, When done and Each reply, and the token counts.",
      ),
      h("Who writes it"),
      p("Choose When done or Each reply first. Summary provider then appears below it in Settings, Models."),
      terms([
        ["Same as coding", "The agent that did the work. If its command is not installed, Salidium uses the other one of Claude and Codex."],
        ["Claude", "Your own Claude Code command. If you choose no model, it uses a Haiku model."],
        ["Codex", "Your own Codex command. If you choose no model, Codex picks one."],
        ["Local model", "A model in Ollama on the same computer."],
      ]),
      p(
        "Claude and Codex use the account you already have, so the calls count there. Salidium starts them with their tools turned off, in a folder of its own.",
      ),
      h("What is sent"),
      list(
        "Your last prompt, up to 600 characters.",
        "Up to 40 statements the agent made.",
        "Up to 15 names of changed files, each with only its last folder.",
        "The results of the last six checks.",
      ),
      p(
        "Your repository is not sent. Known kinds of secrets are removed first, but [this has limits](/docs/privacy). With Claude or Codex, the text goes to the company behind that agent.",
      ),
      h("A local model"),
      p(
        "Choose Local model, then pick a model you have already installed in Ollama. Salidium never downloads one. It sends the text to Ollama at `127.0.0.1:11434`.",
      ),
      list(
        "Ollama models that run in the cloud are refused.",
        "You can change the port with `OLLAMA_HOST`, but only to an address on the same computer.",
        "If Ollama does not answer, there is no explanation. Salidium does not try Claude or Codex instead.",
      ),
      h("Use your own words"),
      p(
        "When a report has an explanation, choose Personalize terms in the menu More session actions. Write terms or examples you know and choose Apply. This makes one more model call, which sends your note and the existing Why and How.",
      ),
      p(
        "Your note is saved on your computer until you choose Delete saved terms. The new version lives only in that browser tab, so it is gone after a reload.",
      ),
      h("Ask with a model"),
      p(
        "Press ⌘ and K, or ?, and ask about a session, such as what is left. The answer comes from the record on your computer. Only when explanations are on, a button that begins with Synthesize sends the question and what the session recorded, up to 14 KB, to the same model.",
      ),
      h("Turn it off"),
      command("npx salidium explanations off"),
      p(
        "This also cancels an explanation that is being written, and turns off Personalize and questions to a model. Text that was already written stays in its report. Stopping Salidium does not change this setting.",
      ),
      note(
        "The token count for explanations comes from what the agent's command leaves on disk, so it can be too low.",
      ),
    ],
  },
  {
    group: "core",
    slug: "provenance",
    title: "How we know",
    summary: "Whether Salidium saw a thing happen, or repeats what the agent said.",
    blocks: [
      p(
        "Your agent says the tests passed. Did Salidium see them pass, or does it repeat a sentence the agent wrote? These are different facts, and Salidium keeps them apart.",
      ),
      table(
        ["Kind", "Meaning", "What you see"],
        [
          ["Observed", "Recorded by the agent's program or by Salidium, such as an edit, an exit code or a commit.", "No label. This is the normal case."],
          ["Reported", "Words the agent or you wrote.", "`reported`"],
          ["Derived", "Worked out by Salidium with a fixed rule, never by a model.", "`derived` on a check, `inferred` in History"],
          ["Planned", "A step on the agent's own task list.", "`planned`"],
          ["Explained", "Written by a model.", "`explained` in History, and Generated by with the model's name under Why & How"],
        ],
      ),
      p("You see most of these labels in History. Open it as a table, and it has a column named How we know."),
      shot("history", "The Salidium history table, with the columns When, Kind, Change and How we know."),
      note(
        "Remaining shows no labels. A plan step and something the agent only said look the same there. Look in History to tell them apart.",
      ),
      h("What the labels do not tell you"),
      list(
        "Claude Code reports no exit code when a command works. Salidium then takes it as a success and marks the check as derived.",
        "A check is recognized by the command that ran. The label does not say whether the check tested the right thing.",
        "If one of the token counts is missing, the page can show 0 for it.",
      ),
      h("Records"),
      p(
        "The word record beside an entry opens the source. Salidium event is what Salidium stored. Provider record is the line from the agent's own file, with its path and line number.",
      ),
      shot(
        "record",
        "The record drawer in Salidium with the choices Salidium event and Provider record, and the facts of one event.",
      ),
      p("Known kinds of secrets are removed from both. Use the arrow keys for the record before or after."),
      p("Sometimes there is no provider record. Salidium then says why. The usual reasons are:"),
      list(
        "The event came from a hook, or Salidium worked it out. No file has a line for it.",
        "The agent's file is gone, or the line changed since Salidium read it.",
        "The line holds the contents of a file with credentials.",
      ),
    ],
  },
];
