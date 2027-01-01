import { command, h, list, note, p, shot, table, terms, type RawPage } from "../types";

export const CORE_PAGES: RawPage[] = [
  {
    group: "core",
    slug: "sessions",
    title: "The session list",
    summary: "Find the sessions that need you, and search all of them.",
    blocks: [
      p(
        "Each run of your agent is a session. The list stands beside every page and updates while your agents work. Choose a session to open [its page](/docs/session-reports).",
      ),
      h("Needs You"),
      p("This group stands first and holds the sessions of all your projects that need something from you. The words below the name of a session say what it is."),
      table(
        ["In the list", "Why a session is there"],
        [
          ["Asks for permission, or Waiting for you", "The agent waits for your permission, your answer or other input. After three days without activity, or once the computer was started again, it no longer counts as waiting."],
          ["A question in quotation marks", "The agent has finished, and its last answer asks you something."],
          ["You stopped it, Ended with an error, or Stopped without an answer", "The agent was stopped, ended with an error, or broke off, or a request to you has no recorded answer."],
          ["3 tests failed", "The last result of a test, a build or another check is a failure."],
          ["2 files changed after the tests", "Code changed after the last run of a check, so the result does not cover it."],
        ],
      ),
      shot(
        "sessions",
        "The session list in Salidium: the sessions that need you first, then each project with its sessions.",
      ),
      h("Projects"),
      p(
        "Below it stands each project with its sessions. The projects in which an agent is at work come first, the others follow by their newest session. Choose the name of a project to see [its code](/docs/explorer).",
      ),
      p(
        "Quiet holds what rests for more than two days, but never the eight newest sessions. Empty holds sessions without a request. After seven days without activity nothing needs you any more.",
      ),
      p(
        "What the list says of a check is how its last run ended. It does not say that the work is complete. See [The session page](/docs/session-reports).",
      ),
      h("Search"),
      p(
        "Search looks in every stored session: in names, projects, requests, answers, steps, commands, their results, file names and changed lines. The list itself holds the 500 most recent sessions, and more when there are more from the last 14 days, up to 2,000 sessions.",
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
        "Every session has one page. In the middle stand the words: what you asked and what the agent answered. Beside them stands what Salidium recorded, in the order in which it happened.",
      ),
      p(
        "The page updates while the agent works, and the part you are reading does not move. When you make a new request, the page announces it and you choose when to go there.",
      ),
      h("Request and answer"),
      list(
        "Your last request stands there in full, with everything you added while the agent worked. Earlier requests are folded above it.",
        "The last answer of the agent follows in full. Select an underlined file name to see its changed lines. A sentence such as All tests pass leads to the run it speaks of, if only one can be meant.",
        "If the agent waits for you, that stands at the end, with the command that needs your permission. You answer in the agent's own program.",
        "If you turned explanations on, one stands above the request: why the work was done and how. See [Explanations](/docs/explanations).",
      ),
      p(
        "Words that not everybody knows, such as idempotency key or flaky test, are explained below the answer. Hide Terms turns that off.",
      ),
      h("What was recorded"),
      p(
        "The record begins with one sentence, the finding: what the agent waits for, what failed, what changed after the last check, or that no check is recorded. Select a line below it to open it in its place.",
      ),
      terms([
        ["Checks", "The last run of each test, build, type check or linter that Salidium recognizes. It opens to the output, with the names of the failed tests."],
        ["Changed files", "Each file opens to its changed lines. A file that changed after a check stands below the line of that check."],
        ["Commits", "What was committed, and whether it was pushed."],
        ["Background", "Subagents and commands that still run, or whose completion is not recorded."],
      ]),
      shot(
        "failed",
        "A failed check in Salidium, opened in its place: 3 tests failed, with their names in the output of the run.",
      ),
      p(
        "Copy Command in an open check gives you the command to run it again. Copy Failure gives you a failed check with its output.",
      ),
      shot(
        "files",
        "A changed file in Salidium, opened in its place with its changed lines.",
      ),
      h("What limits a result"),
      p("A result can mean less than it seems to. The line then says why:"),
      terms([
        ["Tests passed in cart.test.ts, or may have run only in part", "The command named some of the files or tests."],
        ["The command itself reported an error", "The tests passed, and the command still ended with an error."],
        ["The records of this run contradict each other", "Do not rely on the result. Run the check again."],
        ["May have modified more files", "A command that can write files ran, and nothing lists which ones it wrote."],
        ["Possibly put back, possibly removed", "A later Git command may have restored the file, or removed a new one. No record shows whether it did."],
        ["Whether it was changed is not recorded", "A command names this file, and no record shows a change."],
      ]),
      p("Numbers with at least or possibly are lower limits. More may have changed than was recorded."),
      h("Is anything missing"),
      p(
        "Salidium cannot tell. An agent can rename 3 of 30 names, run the tests, which pass, and write that it is done. Each recorded fact is then correct, and the work is still incomplete.",
      ),
      p(
        "Another agent can compare. Ask Another Agent in Details starts one in your own Claude Code. It reads the conversation and the files of the project, changes nothing, and writes on the page what is missing or still open. It starts only when you press the button and counts toward your own usage.",
      ),
      p(
        "The button is there for sessions of Claude Code on a Mac, unless explanations are off (the default) or written by a local model, or the page is open on a paired device. It is also hidden when the conversation is not stored in a file, when the session folder is gone or is a wide folder (such as your home folder, an agent store, `SALIDIUM_HOME`, or Claude Code's temp folder), when the session folder or `SALIDIUM_HOME` has a path segment with `~` and a digit, ending in a dot or space, or ending in a Windows reserved name (`.con`, `.prn`, `.aux`, `.nul`, `.com0`-`.com9`, `.lpt0`-`.lpt9`), when Claude Code is missing or cannot be restricted to reading, or when the session lives under `SALIDIUM_EXTRA_CLAUDE_DIRS` or Claude Code is configured for another service. [Explanations](/docs/explanations) says how to change the mode. Where another agent cannot be started, the page says why and offers Copy Question. Paste the text into a new chat in the folder of the project.",
      ),
      note(
        "Its answer can be wrong. When you paste the question yourself, use a large model, such as Opus or Sonnet in Claude Code. In our trials the smaller model Haiku reported problems that did not exist.",
      ),
      h("Details"),
      p("The three dots over the record open Details: the program and the model, the branch, the time, and what you need less often."),
      terms([
        ["All Steps", "Every step in its order, in the place of the record: what the agent said, each command with its output, and the work of subagents with their reports."],
        ["Copy Handover", "Copies the last request, its answer and the recorded facts, so that another agent can go on."],
        ["Copy Summary", "Copies only what Salidium recorded."],
        ["Save Session", "Saves a JSON file on your computer. Nothing is uploaded. It holds folder paths and text from your requests, so read it before you share it."],
        ["Raw Record", "The newest entry of the session as it was stored. See [How we know](/docs/provenance)."],
        ["Project Map", "Shows where the changed files sit in the repository and which files use them. It is hidden when a session changed no files, is experimental, and stays empty until you allow that repository. Sessions from before you installed Salidium have no map."],
        ["Archive and Delete", "Archive takes the session out of the list. Delete removes it from Salidium after a question."],
      ]),
      shot(
        "activity",
        "All steps of a session in Salidium, one line for each step, with the result at its end.",
      ),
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
        "Everything else on the page of a session is made without a model. An explanation is the exception, so it is marked as AI Explanation and names the model that wrote it. It can be wrong, and it changes nothing in what was recorded.",
      ),
      shot(
        "explanation",
        "An AI explanation in Salidium: why the work was done and how, drawn as steps.",
      ),
      h("When it runs"),
      table(
        ["Setting", "What happens"],
        [
          ["Off", "No model calls. This is the default. Ask Another Agent is not there."],
          ["When Done", "A call after the session ends, or after 30 quiet minutes. Ask Another Agent is there when eligible."],
          ["Each Reply", "A call after each reply of the agent. Ask Another Agent is there when eligible."],
        ],
      ),
      p(
        "With a local model Ask Another Agent is not there either, because that model cannot read files. See [The session page](/docs/session-reports).",
      ),
      p("Choose it under Explanations in Settings, or in the terminal:"),
      command("npx salidium explanations when-done"),
      p("The other two values are `each-reply` and `off`. Without a value the command prints the current setting."),
      shot(
        "models-usage",
        "The settings of Salidium, with the choices Off, When Done and Each Reply for explanations, and the model that writes them.",
      ),
      h("Who writes it"),
      p("Choose When Done or Each Reply first. Explanation Model then appears below it in Settings."),
      terms([
        ["Same As Coding", "The agent that did the work. If its command is not installed, Salidium uses the other one of Claude and Codex."],
        ["Claude", "Your own Claude Code command. If you choose no model, it uses a Haiku model."],
        ["Codex", "Your own Codex command. If you choose no model, Codex picks one."],
        ["Ollama", "A model in Ollama on the same computer."],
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
        "Under Ollama, choose a model you have already installed. Salidium never downloads one. It sends the text to Ollama at `127.0.0.1:11434`.",
      ),
      list(
        "Ollama models that run in the cloud are refused.",
        "You can change the port with `OLLAMA_HOST`, but only to an address on the same computer.",
        "If Ollama does not answer, there is no explanation. Salidium does not try Claude or Codex instead.",
      ),
      h("Turn it off"),
      command("npx salidium explanations off"),
      p(
        "This also cancels an explanation that is being written, and takes Ask Another Agent off the pages. Text that was already written stays on its page. Stopping Salidium does not change this setting.",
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
          ["Salidium", "Commands, their results, changed lines and commits, from the records of the agent's program and from Git. Salidium works them out with fixed rules, never with a model.", "It stands in the record beside the words."],
          ["You or the agent", "Text exactly as you or the agent wrote it.", "The line above it, such as The agent answered at 10:31."],
          ["The agent's plan", "The agent's own list of steps, and which of them it marked.", "The agent marked 6 of the 8 steps in its plan as complete."],
          ["A model", "The [explanation](/docs/explanations).", "AI Explanation stands over it, and the model is named below it. It can be wrong."],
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
        "Open a step in All Steps and choose Raw Record to see its source. Stored By Salidium shows the stored entry. Written By Agent shows the line from the agent's own file, with its path and line number.",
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
