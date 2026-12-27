import { command, h, list, note, p, shot, table, terms, type RawPage } from "../types";

export const CORE_PAGES: RawPage[] = [
  {
    group: "core",
    slug: "sessions",
    title: "The session list",
    summary: "Find the sessions that need your attention, and search all of them.",
    blocks: [
      p(
        "Each run of your agent is a session. The list shows all of them, and it updates while your agents work. Choose a session to open [its page](/docs/session-reports).",
      ),
      h("What needs your attention"),
      p("These groups stand at the top, in this order. A session stands in the first one that fits."),
      table(
        ["Group", "Why a session is there"],
        [
          ["Waiting for you", "The agent waits for your permission, your answer or other input. After three days without activity (`WAITS_AT_MOST_MS`), or once the computer was started again, it no longer counts as waiting."],
          ["Working", "The agent is at work. Its last activity is less than 15 minutes old. In the row order this comes after Waiting for you (and blank sessions with no recorded answer yet), and ahead of the groups below (for live sessions, questions are only populated once answered)."],
          ["The answer contains a question", "The agent has finished, and its last answer asks you something."],
          ["No final answer recorded", "The agent was stopped, ended with an error, or broke off, or a request to you has no recorded answer."],
          ["A check failed", "The last result of a test, a build or another check is a failure."],
          ["Files changed after a check", "Code changed after the last run of a check, so the result does not cover it."],
        ],
      ),
      shot(
        "sessions",
        "The session list in Salidium, with the sessions that need attention at the top.",
      ),
      p(
        "The other sessions follow by day, and so does every session after seven days without activity. Choose By project to group the list by project instead. Your browser remembers the choice.",
      ),
      h("What a line says"),
      p(
        "Under the title you see your request. If there were several, their number and the most recent one stand there. Below it you see the question or the permission the agent waits for, or the last heading of its answer, such as The answer ends with “Still open”. Then comes what is recorded of the last check, such as `48 passed (partial run)`. If code changed after that check, the names of the files stand there too.",
      ),
      p(
        "A result says how the last run ended. It does not say that the work is complete. See [The session page](/docs/session-reports).",
      ),
      h("Search"),
      p(
        "Search all sessions looks in every stored session: in names, projects, requests, answers, steps, commands, their results, file names and changed lines. The list itself holds the 500 most recent sessions, and more when there are more from the last 14 days, up to 2,000 sessions.",
      ),
      p(
        "In the list, results appear while you type, and Enter opens the first one. On the page of a session, press Enter to see the results in the list.",
      ),
      p(
        "Of long results and of earlier changes to a file, only part is kept for the search. The page says how many sessions were searched only in part, because a request, an answer, a file name or a command is missing from the search, or because the session has just changed.",
      ),
      p(
        "After an update, Salidium prepares stored sessions for the search in the background. Until that is done, the page says how many are not searchable yet, and finds those by their name, project and folder. [Privacy](/docs/privacy) says what is kept for the search.",
      ),
      h("Archive"),
      p(
        "Archive takes a session out of the list and deletes nothing. The session returns when new activity is recorded. Archived sessions stand at the end of the list, and Restore brings one back.",
      ),
      p("To delete a session, see [Privacy](/docs/privacy). For the keys, see [Keyboard and limits](/docs/limits)."),
    ],
  },
  {
    group: "core",
    slug: "session-reports",
    title: "The session page",
    summary: "Your request, the agent's answer, and what Salidium recorded.",
    blocks: [
      p(
        "Every session has one page. It updates while the agent works, and the part you are reading does not move. When you make a new request, the page announces it and you choose when to go there.",
      ),
      h("Request and answer"),
      list(
        "If the agent waits for you, that stands first, with the command that needs your permission. You answer in the agent's own program.",
        "Your last request stands there in full, with everything you added while the agent worked.",
        "The last answer of the agent follows in full. Select an underlined file name to see its changed lines.",
        "Earlier requests and their answers stand further down.",
      ),
      h("Is anything missing"),
      p(
        "Salidium cannot tell. An agent can rename 3 of 30 names, run the tests, which pass, and write that it is done. Each recorded fact is then correct, and the work is still incomplete. The page says: Neither this page nor passing tests show whether something you asked for is missing.",
      ),
      p(
        "Another agent can compare. Ask another agent starts one in your own Claude Code. It reads the conversation and the files of the project, changes nothing, and writes on the page what is missing or still open. It starts only when you press the button and counts toward your own usage.",
      ),
      p(
        "The button is there for sessions of Claude Code on a Mac, unless Salidium is set to Local only (the default) or to a local model, or the page is open on a paired device. It is also hidden when the conversation is not stored in a file, when the session folder is gone or is a wide folder (such as your home folder, an agent store, `SALIDIUM_HOME`, or Claude Code's temp folder), when the session folder or `SALIDIUM_HOME` has a path segment with `~` and a digit, ending in a dot or space, or ending in a Windows reserved name (`.con`, `.prn`, `.aux`, `.nul`, `.com0`-`.com9`, `.lpt0`-`.lpt9`), when Claude Code is missing or cannot be restricted to reading, or when the session lives under `SALIDIUM_EXTRA_CLAUDE_DIRS` or Claude Code is configured for another service. [Explanations](/docs/explanations) says how to change the mode. Where the button is missing, the page says why and offers Copy the question. Paste the text into a new chat in the folder of the project.",
      ),
      note(
        "Its answer can be wrong. When you paste the question yourself, use a large model, such as Opus or Sonnet in Claude Code. In our trials the smaller model Haiku reported problems that did not exist.",
      ),
      h("Recorded by Salidium"),
      p("The shaded box beside the answer holds what was recorded, without a model:"),
      terms([
        ["Checks", "The last run of each test, build, type check or linter that Salidium recognizes, with its numbers. Failed ones stand first, with the names of the failed tests and the output."],
        ["What changed afterwards", "The files that changed after that run. Its result does not cover those changes."],
        ["Changes and Git", "How many files changed, the branch, the commits, and whether they were pushed."],
        ["What runs in the background", "Subagents and commands that still run, or whose completion is not recorded."],
        ["Plan", "How many steps of its own plan the agent marked as complete."],
      ]),
      shot(
        "failed",
        "A failed check in Salidium: 208 tests passed and 3 failed, with the names of the failed tests in the output of the run.",
      ),
      p(
        "Copy the command to run it again gives you the command of a check that no longer covers the files. Copy the failure gives you a failed check with its output.",
      ),
      h("What limits a result"),
      p("A sentence under a result says when it means less than it seems to:"),
      terms([
        ["This run covered only a part of the tests", "The command named some of the files or tests."],
        ["The command itself reported an error", "The tests passed, and the command still ended with an error."],
        ["The records of this run contradict each other", "Do not rely on the result. Run the check again."],
        ["Salidium could not determine the result", "The output holds no result that Salidium can read."],
        ["May have modified files", "A later command can write files, and nothing lists which ones it wrote."],
        ["Possibly put back, possibly removed", "A later Git command may have restored the file, or removed a new one. No record shows whether it did."],
        ["Whether it was changed is not recorded", "A command names this file, and no record shows a change."],
      ]),
      p("Numbers with at least or possibly are lower limits. More may have changed than was recorded."),
      h("Explanation, files and activity"),
      terms([
        ["Explanation", "Why and how the work was done, written by a model. It is there only if you turned it on. See [Explanations](/docs/explanations)."],
        ["Changed files", "Each file with its changed lines. Files that changed after a check stand first."],
        ["Activity", "Every step in its order: what the agent said, each command with its output, and the work of subagents with their reports."],
      ]),
      shot(
        "files",
        "Changed files in Salidium. The two that changed after the last run stand first, and one of them is open with its changed lines.",
      ),
      shot(
        "activity",
        "The activity of a session in Salidium, one line for each step, with the result at its end.",
      ),
      p(
        "Words that not everybody knows, such as idempotency key or flaky test, are explained under the answer, in the first session that uses them. Do not show this again turns that off.",
      ),
      h("Behind More"),
      terms([
        ["Project map", "Shows where the changed files sit in the repository and which files use them. It is hidden when a session changed no files, is experimental, and stays empty until you allow that repository. Sessions from before you installed Salidium have no map."],
        ["Copy for an agent", "The last request, its answer and the recorded facts, so that another agent can go on."],
        ["Copy the recorded facts", "Only what Salidium recorded."],
        ["Raw record", "The newest entry of the session as it was stored. See [How we know](/docs/provenance)."],
        ["Save as a file", "A JSON file on your computer. Nothing is uploaded. It holds folder paths and text from your requests, so read it before you share it."],
        ["Delete this session", "Deletes it from Salidium after a question."],
      ]),
      p(
        "The saved file and `npx salidium show --brief` keep older words, such as unverified, because other programs read them.",
      ),
    ],
  },
  {
    group: "core",
    slug: "explanations",
    title: "Explanations",
    summary: "The optional text on why and how: who writes it, what is sent, and how to turn it off.",
    blocks: [
      p(
        "Everything else on the page of a session is made without a model. An explanation is the exception, so it stands in a part of its own, with the name of the model that wrote it. It can be wrong, and it changes nothing in what was recorded.",
      ),
      shot(
        "explanation",
        "A written explanation in Salidium: what was wrong and how it was repaired, with the name of the model that wrote it.",
      ),
      h("When it runs"),
      table(
        ["Setting", "What happens"],
        [
          ["Local only", "No model calls. This is the default. The button Ask another agent is not there."],
          ["When done", "A call after the session ends, or after 30 quiet minutes. The button is there when eligible."],
          ["Each reply", "A call after each reply of the agent. The button is there when eligible."],
        ],
      ),
      p(
        "With a local model the button is not there either, because that model cannot read files. The session page explains [the button](/docs/session-reports).",
      ),
      p("Choose it under Session summaries in Settings, Models, or in the terminal:"),
      command("npx salidium explanations when-done"),
      p("The other two values are `each-reply` and `off`. Without a value the command prints the current setting."),
      shot(
        "models-usage",
        "The Models settings in Salidium, with the choices Local only, When done and Each reply, and the choice of who writes the summary.",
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
      h("Turn it off"),
      command("npx salidium explanations off"),
      p(
        "This also cancels an explanation that is being written, and takes the button Ask another agent off the pages. Text that was already written stays on its page. Stopping Salidium does not change this setting.",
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
    summary: "Whether Salidium recorded a thing, or repeats what somebody wrote.",
    blocks: [
      p(
        "Your agent says the tests passed. Did Salidium record a run that passed, or does it repeat a sentence the agent wrote? These are different facts, and the page keeps them apart.",
      ),
      table(
        ["Source", "What it is", "How you recognize it"],
        [
          ["Salidium", "Commands, their results, changed lines and commits, from the records of the agent's program and from Git. Salidium works them out with fixed rules, never with a model.", "It stands in a shaded box."],
          ["You or the agent", "Text exactly as you or the agent wrote it.", "The line above it, such as The agent answered at 10:31."],
          ["The agent's plan", "The agent's own list of steps, and which of them it marked.", "The agent marked 6 of the 8 steps in its plan as complete."],
          ["A model", "The [explanation](/docs/explanations).", "Generated from this record, with the name of the model. It can be wrong."],
        ],
      ),
      p(
        "If the agent says that tests pass and Salidium recognized no passing run in the session, the page quotes the sentence and says so.",
      ),
      h("What a recorded fact does not tell you"),
      list(
        "Claude Code reports no exit code when a command works. Salidium then takes it as a success.",
        "A check is recognized by the command that ran. The record does not say whether the check tested the right thing.",
        "A fact that is not recorded is not the same as a fact that is false. Where Salidium knows that something is missing, the page says so.",
      ),
      h("Records"),
      p(
        "Open a step in Activity and choose Raw record to see its source. As Salidium stored it shows the stored entry. As the agent wrote it shows the line from the agent's own file, with its path and line number.",
      ),
      shot(
        "record",
        "The raw record of one entry in Salidium, with a choice between what Salidium stored and the line from the agent's own file.",
      ),
      p("Known kinds of secrets are removed from both. Use the arrow keys for the record before or after."),
      p("Sometimes the agent's own record is missing. Salidium then says why. The usual reasons are:"),
      list(
        "The entry came to Salidium directly from the agent, or Salidium worked it out. No file has a line for it.",
        "The agent's file is gone, or the line changed since Salidium read it.",
        "The line holds the contents of a file with credentials.",
      ),
      h("For other programs"),
      p(
        "Programs that read reports through a credential get the same distinction as a field. Its values are `observed`, `reported`, `inferred` (derived by a rule), `planned` and `explained` (written by a model).",
      ),
    ],
  },
];
