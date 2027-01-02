import { code, command, h, keys, list, note, p, table, terms, type RawPage } from "../types";

export const REFERENCE_PAGES: RawPage[] = [
  {
    group: "reference",
    slug: "privacy",
    title: "Privacy",
    summary: "What stays on your machine, what can leave it, and how to delete it.",
    blocks: [
      p(
        "Salidium has no account, no hosted service and no usage tracking. It stores your sessions on your computer. Session data leaves it only through something you turn on or do yourself.",
      ),
      h("What can leave, and when"),
      table(
        ["What you do", "What leaves"],
        [
          ["Turn on explanations with Claude or Codex", "A short summary of the session goes to that agent's provider. See [Explanations](/docs/explanations)."],
          ["Turn on explanations with a local model", "Nothing. The summary goes to Ollama on the same computer."],
          ["Press Ask Another Agent", "The conversation of that session, with known kinds of secrets removed, and the files the agent reads go to Anthropic. The button is there only if explanations are turned on."],
          ["Choose Copy Question, and paste it into a chat", "Nothing at first. In that chat, the text goes to the provider of the agent, like everything you write there."],
          ["Pair a phone or a tablet", "That device can read every session. See [Settings and storage](/docs/settings)."],
          ["Choose Save Session, or write a diagnostic file", "Nothing. A file is saved on your computer. You decide who gets it."],
          ["Give another program a credential", "That program can read your sessions. What it does with them is up to that program."],
        ],
      ),
      p(
        "`npx` uses the network too: it downloads the package from npm. Salidium itself never looks for updates. The early command `npx salidium tour`, and the tool of the same kind for agents, download the public repository you name.",
      ),
      h("The local server"),
      p(
        "The page is served from your own computer. Salidium listens only on `127.0.0.1`, normally on port `47822`, so other computers cannot connect. If you pair a device, a second address opens for paired devices only, and nothing can be changed from there.",
      ),
      p(
        "Reading your data needs a token, and the token changes at each start. It is stored in `~/.salidium` and in your browser. Another program that runs under your user account can read it.",
      ),
      h("What is stored"),
      p(
        "Everything is in `~/.salidium`: prompts, messages of the agent, commands, output, edits, results and logs. Only your user account can open the folder. Salidium does not encrypt it.",
      ),
      p(
        "For the search over all sessions, Salidium also keeps up to 60 KB of text for each session there. It comes from what is stored already, so 1,000 long sessions add about 65 MB. It is erased with its session. You cannot turn the search off, but a limit for old sessions also limits this text.",
      ),
      h("Secrets"),
      p(
        "Before it stores an event, Salidium replaces text that looks like a known kind of key, token or password. If the agent read a file that normally holds credentials, such as `.env` or a private key, the contents are left out. The same goes for what a command prints of such a file or writes into it, and for a command that prints a sign-in key.",
      ),
      note(
        "This does not catch everything. A password in a normal sentence, for example, or a file that a script of its own reads, is stored as it is. The agent's own session files are not changed.",
      ),
      p(
        "Sessions from an older version are cleaned once with the same rules after the update. If a session still shows a key, change the key first, then delete the session.",
      ),
      h("Your repository"),
      p(
        "For a live session in a git repository, Salidium asks git for the folder, the commit and the branch. It uses only `git rev-parse`, which changes nothing. `SALIDIUM_NO_GIT=1` turns this off.",
      ),
      p(
        "The project map is separate and experimental. After you allow a repository, Salidium reads its committed files, and on the page of a session also the files that the session changed and that are not committed yet. `check-session` and the tools for agents also read other source files that are changed or new. No model is used.",
      ),
      h("Delete sessions"),
      terms([
        ["One session", "Choose Delete in Details, on the page of the session, or run `npx salidium forget ID`."],
        ["One project", "Choose Scan Storage in Settings, Storage, then Delete beside the project, or run `npx salidium storage forget --project PATH`."],
        ["Everything", "Choose Clear History in Settings, Storage, or run `npx salidium storage forget --all`. Your settings and hooks stay."],
        ["Old sessions", "Choose Keep History in Settings, Storage, or run `npx salidium config set retention.days 90`. You can also use 30, 365 or `forever`, which is the default."],
      ]),
      p(
        "The page asks before it deletes, and the commands with `forget` first only show what they would delete. Add `--yes` to delete. A limit for old sessions that you set in the terminal holds at once, without a question.",
      ),
      p(
        "A deleted session leaves every list at once, and what it recorded is then erased from the file in small steps. If Salidium is stopped in the middle, it goes on at the next start.",
      ),
      p(
        "Salidium does not import a deleted session again. If you go on in it with your agent, the new work is not recorded either, and Gaps in Settings, Recording says so. A session that was deleted because it was too old is different: when you go on in it, Salidium records the new work and leaves the old part out.",
      ),
      p(
        "Deleting removes Salidium's copy only. The file your agent wrote stays, and so does anything already sent to a provider. To give the freed space back to the disk, run `npx salidium storage compact`.",
      ),
    ],
  },
  {
    group: "reference",
    slug: "settings",
    title: "Settings and storage",
    summary: "The look, the models, how long sessions are kept, and what runs in the background.",
    blocks: [
      p("Choose the gear over the list, or press ⌘ and the comma. On Windows and Linux, press Ctrl and the comma. A row with more behind it opens a page of its own. A paired device has only Appearance, Shortcuts and Help."),
      table(
        ["Row", "What it holds"],
        [
          ["Appearance", "Light, dark, or that of your system. Saved in this browser. More contrast, less transparency and less motion follow the settings of your system."],
          ["Shortcuts", "The keys, and a switch for the single ones."],
          ["Explanations", "When a model writes explanations, and which one. See [Explanations](/docs/explanations)."],
          ["Usage", "The tokens of this session and of the explanations, without prices."],
          ["Recording", "Pause and resume, what waits to be read, where Salidium runs, and gaps."],
          ["Agents", "Connect or disconnect Claude Code and Codex, and which agents are read."],
          ["Storage", "How much space the sessions take, how long they are kept, and how to delete them."],
          ["Alerts", "What needs a look, and from when on you are told."],
        ],
      ),
      p("For larger text, use the zoom or the font size of your browser."),
      h("Storage"),
      terms([
        ["Size On Disk, Growth", "How large the store is, and how much it grows in a day."],
        ["Keep History", "How long sessions are kept."],
        ["Breakdown", "Choose Scan Storage to see what uses the space, by project."],
        ["Freed Space", "Free Up Space gives what deleted sessions left back to the disk."],
        ["All Sessions", "Clear History deletes every session after a question."],
      ]),
      h("Recording and alerts"),
      terms([
        ["Recording", "Pause stops it, and Resume goes on. Behind it you see the files that wait to be read, the address, the folder of your data, and the command that starts Salidium at login."],
        ["Gaps", "Times in which something was not recorded, and why. They stand in Recording."],
        ["Alerts", "What needs a look, such as a store over its limit. Dismiss puts one aside until it is over. Warn When sets the limits."],
      ]),
      p("The same facts stand in the terminal:"),
      command("npx salidium status"),
      h("How long sessions are kept"),
      p(
        "Forever, unless you choose 30, 90 or 365 days. The days count from the last thing that happened in a session. Older sessions are then deleted in the background, except the ones you pinned.",
      ),
      p("Pin what you want to keep before you set a limit:"),
      code("sh", 'npx salidium pin "fix login"\nnpx salidium config set retention.days 90'),
      h("Pause"),
      p(
        "What your agents do during a pause is never recorded, also not later. The pause ends after 24 hours at the latest, or when you choose Resume. Closing the tab, stopping or restarting Salidium does not end it.",
      ),
      h("Start at login on a Mac"),
      p("Turn on Start At Login under Recording in Settings, or run this:"),
      command("npx salidium service install"),
      p(
        "Salidium then starts at login, comes back after a crash, and has a control in the menu bar. It works in macOS only and needs the Command Line Tools of Xcode, because the menu bar control is built on your Mac.",
      ),
      list(
        "If you stop it, it stays stopped until you start it or log in again.",
        "It runs its own copy of Salidium. `npx salidium@latest` updates that copy as well.",
        "It uses the Node you installed it with. If you remove that version of Node, run the same command again.",
        "`npx salidium service disable` turns it off, and `npx salidium service uninstall` removes it. Both keep your sessions.",
      ),
      h("Read on a phone or tablet"),
      command('npx salidium companion pair "Kitchen tablet"'),
      p(
        "Salidium says what it will open and asks first. Then it prints a code to scan. The device can read every session and change nothing.",
      ),
      note(
        "The connection is not encrypted unless you give a certificate with `--tls-cert` and `--tls-key`. Anyone who can watch the network can then read what the device shows. Do not use it like that on a network you do not trust.",
      ),
      p(
        "A paired device keeps its access until you end it with `npx salidium companion revoke ID`. `npx salidium companion disable` closes the access for all of them at once.",
      ),
    ],
  },
  {
    group: "reference",
    slug: "cli",
    title: "Commands",
    summary: "The everyday commands of version 0.11, and the environment variables.",
    blocks: [
      p(
        "Run `npx salidium help` to see all commands in your terminal. Add `--help` to one of them to see only its own lines.",
      ),
      h("Name a session"),
      p(
        "Where a command takes a SESSION, give its id, the start or end of the id, or words of its name, repository or path, in quotes when there is more than one. When two sessions fit, the command names both and does nothing. `show` takes the newest one that fits the words, and `forget` deletes only by the whole id.",
      ),
      code("sh", 'npx salidium show "fix login"'),
      h("Start and stop"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium`", "Starts Salidium and opens the page. The first time, the [setup](/docs/quickstart) comes first."],
          ["`npx salidium start`", "Starts it in the background without opening the page."],
          ["`npx salidium setup`", "Connects the agents it finds and starts Salidium, after a yes. Add `--companion` to pair a phone or tablet as well."],
          ["`npx salidium open`", "Opens the page with the current token, and starts Salidium if needed. Add `--no-open` to print the address."],
          ["`npx salidium restart`", "Stops it, starts it again and opens the page."],
          ["`npx salidium stop`", "Stops it. What your agents do meanwhile is read at the next start."],
          ["`npx salidium pause`", "Collects nothing for up to 24 hours. What happens in that time is never recorded. The page keeps working."],
          ["`npx salidium resume`", "Ends the pause."],
          ["`npx salidium uninstall`", "Takes Salidium out of your agents, the login and the background. Asks first and keeps your sessions."],
          ["`npx salidium daemon`", "Runs it in the foreground, in this terminal. Stop Salidium first."],
          ["`npx salidium --version`", "Prints the version."],
        ],
      ),
      p(
        "A pause lasts until the time it names, or until `resume`. No other command ends it, and `status` says until when it lasts.",
      ),
      h("Look at things"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium status`", "Shows whether Salidium runs and collects, and names every alert. Add `--watch` to keep it on screen."],
          ["`npx salidium doctor`", "Checks the setup and prints what it finds."],
          ["`npx salidium doctor --bundle`", "Writes a diagnostic file into the current folder, without prompts or output. Add `--dry-run` to write nothing."],
          ["`npx salidium show [SESSION]`", "Prints the page of a session as text, by default the newest. Salidium must be running."],
          ["`npx salidium check-session [SESSION]`", "Prints what is recorded of a session, by default the newest of this folder, and below it what is still open, such as a failed check. Add `--fail-on-drift` and it ends with code 2 when something is open."],
          ["`npx salidium audit-claims`", "For people who work on Salidium: shows how it sorted the sentences your agents wrote."],
        ],
      ),
      p(
        "`check-session` also names other sessions at work on the same files. If the record of another session at work in the project is damaged, nobody knows what that session changed, and the answer says so. With `--json` this is the field `unreadSessions`, with the ids of these sessions and a note. The field is absent when there are none.",
      ),
      h("Agents and settings"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium install-hooks [AGENT]`", "Connects your agents (`all`), or only `claude-code` or `codex`."],
          ["`npx salidium uninstall-hooks [AGENT]`", "Removes the hooks again."],
          ["`npx salidium mcp install [AGENT]`", "Lets an agent ask Salidium about sessions and code. See [Tools for your agent](/docs/mcp)."],
          ["`npx salidium explanations [MODE]`", "Shows or sets when a model writes explanations: `off`, `when-done` or `each-reply`."],
          ["`npx salidium config show`", "Lists the settings and where each value comes from."],
          ["`npx salidium config set KEY VALUE`", "Changes one setting. The keys are the names that `config show` prints. A wrong value changes nothing, and the message says which ones it takes."],
          ["`npx salidium config reset [KEY]`", "Puts one setting, or all of them, back to the default."],
        ],
      ),
      p(
        "For example, `npx salidium config set git.enabled false`. If the list then says restart required, restart Salidium. An environment variable wins over a setting.",
      ),
      h("Start at login on a Mac"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium service install`", "Starts Salidium at login, restarts it after a crash and adds a menu bar control. It needs Apple's Swift compiler."],
          ["`npx salidium service status`", "Shows whether the service is installed and running."],
          ["`npx salidium service disable`", "Turns the service off without removing it."],
          ["`npx salidium service enable`", "Turns it on again."],
          ["`npx salidium service uninstall`", "Removes the service and keeps your sessions."],
        ],
      ),
      p(
        "The service runs its own copy of Salidium. `npx salidium@latest` updates that copy as well. See [Settings and storage](/docs/settings).",
      ),
      h("Another device"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium companion pair [NAME]`", "Lets a phone or tablet read your sessions. Says what it opens and asks first."],
          ["`npx salidium companion status`", "Shows whether anything is open, and where."],
          ["`npx salidium companion list`", "Lists the paired devices."],
          ["`npx salidium companion revoke ID`", "Ends the access of one device."],
          ["`npx salidium companion disable`", "Closes the access for all of them, without unpairing."],
          ["`npx salidium companion enable`", "Opens it again. Asks first."],
        ],
      ),
      h("Stored sessions"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium storage`", "Shows how much space the sessions use."],
          ["`npx salidium storage composition`", "Shows what uses the space."],
          ["`npx salidium storage forget --project PATH`", "Shows what would be deleted for one project. Add `--yes` to delete it."],
          ["`npx salidium storage forget --all`", "The same for all sessions."],
          ["`npx salidium storage compact`", "Gives freed space back to the disk. Salidium does not answer until it is done. It needs free disk of about twice what the sessions use, and says so first."],
          ["`npx salidium storage optimize`", "Makes a store from an older version smaller. Stops Salidium for a short time."],
          ["`npx salidium forget ID`", "Shows one session. Add `--yes` to delete it."],
          ["`npx salidium pin SESSION`", "Keeps a session when old ones are deleted automatically."],
          ["`npx salidium unpin SESSION`", "Undoes that."],
          ["`npx salidium retention`", "Shows how long sessions are kept."],
          ["`npx salidium retention DAYS`", "Sets how long sessions are kept: 30, 90, 365 or `forever`. Older ones are deleted later, while Salidium runs."],
          ["`npx salidium retention apply` *", "Deletes the sessions that are too old at once."],
          ["`npx salidium retention compact` *", "Gives freed space back to the disk."],
          ["`npx salidium reingest [SESSION]` *", "Reads session files again at the next start. Use `--all` for all of them."],
        ],
      ),
      p("Commands with a * work only while Salidium is stopped. For example, to read all session files again:"),
      code("sh", "npx salidium stop\nnpx salidium reingest --all\nnpx salidium start"),
      h("Maintenance"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium maintenance status`", "Shows whether maintenance is running or failed."],
          ["`npx salidium maintenance queue`", "Lists the files that wait to be read. Useful if `status` says that the queue grows."],
          ["`npx salidium maintenance drain`", "Reads them now. It waits up to 30 seconds."],
          ["`npx salidium maintenance optimize`", "The same as `storage optimize`. Add `--dry-run` to change nothing."],
          ["`npx salidium maintenance acknowledge ALERT_ID`", "Puts one alert aside until it is over. `npx salidium status` prints this command with the id."],
        ],
      ),
      h("Other programs"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium consumer create LABEL`", "Creates a credential that lets one local program read your sessions. It is shown once."],
          ["`npx salidium consumer list`", "Lists the credentials, without the secrets."],
          ["`npx salidium consumer revoke ID`", "Ends one credential."],
        ],
      ),
      h("Project map (experimental)"),
      table(
        ["Command", "What it does"],
        [
          ["`npx salidium map allow REPOSITORY`", "Lets Salidium read a repository, to show where changed files sit."],
          ["`npx salidium map list`", "Lists the repositories you allowed."],
          ["`npx salidium map show REPOSITORY`", "Prints the map of a repository you allowed."],
          ["`npx salidium map revoke REPOSITORY`", "Takes the permission back."],
        ],
      ),
      p("A program with a credential can also read the maps of repositories you allowed."),
      p(
        "The commands that read a whole repository have their own pages: [Explorer](/docs/explorer), [Change review](/docs/change-review) and [Checks in pull requests](/docs/ci-and-automation).",
      ),
      h("Options"),
      terms([
        ["`--no-open`", "For `npx salidium`, `restart` and `open`: does not open the browser."],
        ["`--yes`", "For `npx salidium` and `setup`: connects your agents without asking. For `uninstall` and the commands that delete: does it."],
        ["`--json`", "For `status` and `check-session`: prints JSON."],
      ]),
      h("Environment variables"),
      p("Salidium reads these when it starts. If it is running, stop it first, then set the variable and start it in the same terminal:"),
      code("sh", "npx salidium stop\nexport SALIDIUM_HISTORY_DAYS=30\nnpx salidium start"),
      p(
        "If Salidium starts at login on your Mac, set the variable and run `npx salidium service install` again. The service keeps what was set at that moment.",
      ),
      table(
        ["Variable", "What it sets"],
        [
          ["`SALIDIUM_HOME`", "Where Salidium keeps its data. Default: `~/.salidium`."],
          ["`SALIDIUM_PORT`", "The port of the page. Default: `47822`."],
          ["`SALIDIUM_HISTORY_DAYS`", "How many days of older sessions to import. A whole number. Default: `7`."],
          ["`SALIDIUM_EXPLAINER`", "Who writes explanations: `auto`, `claude`, `codex`, `ollama` or `off`. You can then not change it on the page."],
          ["`SALIDIUM_EXPLAIN_MODEL`", "The model for explanations. You can then not change it on the page."],
          ["`SALIDIUM_EXPLAIN`", "`0` turns explanations off. This is the older name for `SALIDIUM_EXPLAINER=off`."],
          ["`SALIDIUM_NO_GIT`", "`1` stops Salidium from asking git for the commit and branch."],
          ["`SALIDIUM_LOG`", "How much is logged: `silent`, `info` or `debug`."],
          ["`SALIDIUM_LOG_FILE`", "The log file for `npx salidium daemon`. In the background the log is always `daemon.log` in the data folder."],
          ["`CLAUDE_CONFIG_DIR`", "Where Claude Code keeps its files. Default: `~/.claude`."],
          ["`CODEX_HOME`", "Where Codex keeps its files. Default: `~/.codex`."],
          ["`SALIDIUM_EXTRA_CLAUDE_DIRS`", "More Claude Code folders to read. Full paths separated by `:` (`;` on Windows)."],
          ["`SALIDIUM_EXTRA_CODEX_HOMES`", "More Codex folders to read. Full paths separated by `:` (`;` on Windows)."],
          ["`SALIDIUM_EXTRA_OPENCODE_STORES`", "More OpenCode databases to read. Full paths separated by `:` (`;` on Windows). Used only while OpenCode is turned on."],
          ["`OLLAMA_HOST`", "Where Ollama listens. Only an address on the same computer is accepted. Default: `127.0.0.1:11434`."],
        ],
      ),
    ],
  },
  {
    group: "reference",
    slug: "limits",
    title: "Keyboard and limits",
    summary: "The shortcuts, and what Salidium cannot see.",
    blocks: [
      h("Keyboard"),
      keys([
        [["j", "k"], "Go to the next or the previous session."],
        [["Enter"], "Open the session you are on, in the list."],
        [["e"], "Archive the session."],
        [["/"], "Search."],
        [["l"], "Show or hide the list."],
        [["a"], "Expand everything on the page of a session."],
        [["←", "→"], "Go to the record before or after, while a record is open."],
        [["Esc"], "Clear the search, or close what is open."],
        [["⌘", ","], "Open or close Settings. On Windows and Linux, Ctrl and the comma."],
      ]),
      p(
        "The single keys do nothing while you type in a field or hold a modifier key. To turn them off, use Single Keys in Settings, Shortcuts. Esc and the keys with ⌘ or Ctrl stay on.",
      ),
      h("What Salidium cannot see"),
      terms([
        [
          "Files changed by a shell command",
          "A command such as `sed -i` or a code generator can change files too. Salidium counts them when the agent recorded them or the command names them. When there may be more, the page says at least or possibly. Look at `git diff` before you rely on the number.",
        ],
        [
          "Whether a check was the right one",
          "A check is recognized by its command. A plain `make` counts as a build, for example, whatever it does. Open the step in All Steps to see what really ran.",
        ],
        [
          "What your own scripts check",
          "A script such as `scripts/check.sh` is seen as a check. Salidium cannot see which tests it leaves out.",
        ],
        ["Your own work", "Salidium reads agent sessions. It does not see what you edit or test yourself."],
        ["Work on another computer", "It reads the session files on this computer only."],
        ["Work during a pause", "What your agents do while you have paused Salidium is never recorded, also not later, so a session can have a gap."],
        ["Work long ago", "What happens while Salidium is stopped is read at the next start, up to seven days back. For anything older, Gaps in Settings, Recording says from when to when it is missing."],
      ]),
      h("Other limits"),
      terms([
        [
          "Older sessions",
          "Only the last seven days are imported at first. `SALIDIUM_HISTORY_DAYS` changes that. See [Commands](/docs/cli).",
        ],
        [
          "Deleted transcripts",
          "The session stays when the agent's file is gone, but Salidium can no longer show the original line.",
        ],
        ["Windows", "There are no hooks on native Windows. Salidium only reads the session files there."],
        [
          "OpenCode",
          "Support is experimental and off. Turn it on in Settings, Agents, then restart Salidium. Claude and Codex never write explanations for these sessions.",
        ],
        ["Storage", "Sessions are kept forever unless you set a limit. By default Salidium warns you when the store reaches 5 GB."],
      ]),
      note("When a page looks wrong or empty, start with `npx salidium doctor`."),
    ],
  },
];
