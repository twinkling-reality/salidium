#!/usr/bin/env node
import { join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parentPort } from 'node:worker_threads';
import { localTime } from '@salidium/core';
import {
  type DaemonHandle,
  DEFAULT_OPERATIONAL_CONFIG,
  DEFAULT_PORT,
  endStop,
  makeStoredIndex,
  readCollectionPause,
  readSettings,
  resolveOperationalConfig,
  SqliteStore,
  startDaemon,
} from '@salidium/daemon';
import type { CollectionStatus } from '@salidium/protocol';
import { requestedHelp, SHORT_NAME_NOTE, unknownInstallerOption } from './commandHelp.ts';
import { runCheckSessionCommand } from './commands/checkSession.ts';
import { type CompanionCliIo, runCompanionCommand } from './commands/companion.ts';
import { doctorCommand } from './commands/doctor.ts';
import {
  runCatalogCommand,
  runCheckpointCommand,
  runCompareCommand,
  runDiagnosticsCommand,
  runExploreCommand,
  runGraphCommand,
  runInvariantsCommand,
  runPackCommand,
  runReviewCommand,
  runScipCommand,
  runTestsCommand,
  runTourCommand,
} from './commands/engineCli.ts';
import { runHookCommand } from './commands/hookInstall.ts';
import {
  runAuditClaimsCommand,
  runForgetCommand,
  runPinCommand,
  runReingestCommand,
  runRetentionCommand,
  runShowCommand,
  runStorageCommand,
} from './commands/ingest.ts';
import { runMcpCommand } from './commands/mcp.ts';
import { runMcpInstallCommand } from './commands/mcpInstall.ts';
import { runMapCommand } from './commands/projectMap.ts';
import {
  runConfigCommand,
  runExplanationsCommand,
  runHooksCommand,
  runUpCommand,
  serviceCommand,
  serviceOptions,
} from './commands/service.ts';
import { runSetupCommand } from './commands/setup.ts';
import {
  checkDaemonCanStart,
  currentExplanationState,
  ensureDaemon,
  explanationStateLabel,
  implicitlyResumeCollection,
  isTimeout,
  leftAlone,
  NOT_IN_TIME,
  openBrowser,
  openedAddress,
  printedUrl,
  queueLabel,
  START_IT_THEN,
  salidiumHome,
  sayPauseGoesOn,
  setCollectionState,
  stillBusy,
  stillEnding,
  stopDaemon,
  uiUrl,
  VERSION,
  validateDaemonEnvironment,
} from './commands/shared.ts';
import { maintenanceCommand, statusCommand } from './commands/status.ts';
import { runUninstallCommand } from './commands/uninstall.ts';
import { runVerifyCommand } from './commands/verify.ts';
import { runConsumerCommand } from './consumerCommand.ts';
import { explanationMode } from './explanationMode.ts';
import { anotherRunsAtLogin, loginStartControl } from './loginStart.ts';
import { leaveMacOSServiceAtLogin, startMacOSServiceAtLogin } from './macosService.ts';
import { nearestCommands } from './nearestCommands.ts';
import { clearsPauseOnRun, startsDaemon } from './pauseOnRun.ts';
import { plainText } from './render.ts';
import { namedSession } from './showSession.ts';

const HELP = `salidium: see each session of Claude Code and Codex on one page, instead of a transcript to scroll.

Usage:
  salidium                      Start and open Salidium. The first time, its setup opens in your browser
  salidium start                Start the daemon in the background
  salidium daemon               Run the daemon in the foreground
  salidium stop                 Stop the background daemon
  salidium pause                Pause all new collection for up to 24 hours
  salidium resume               Resume collection immediately
  salidium restart              Stop it, start it again, and open the UI (--no-open to skip)
  salidium status               Show one operational snapshot; exact values may be unavailable
  salidium status --watch       Refresh health and clearly label derived rates
  salidium service install      Start at login with a native macOS menu-bar control
  salidium service status       Show whether the login service and menu bar are loaded
  salidium service enable       Re-enable a previously installed always-on service
  salidium service disable      Stop and turn off always-on mode without deleting data
  salidium service uninstall    Remove the login service and menu bar; keep all data
  salidium config show          Show effective settings and whether each came from defaults,
                                the stored configuration, or the environment
  salidium config set KEY VALUE Set one supported policy value
  salidium config reset [KEY]   Reset one setting, or every stored setting, to inheritance
  salidium maintenance queue    Inspect queued file metadata without reading payloads
  salidium maintenance drain    Drain toward empty through bounded daemon passes (default 30 s)
  salidium maintenance optimize Preview or run coordinated verified storage optimization
  salidium maintenance compact  Coordinate queue drain, daemon pause, VACUUM, and restart
  salidium maintenance status   Show durable maintenance completion, failure, or recovery state
  salidium maintenance acknowledge ALERT_ID
                                Acknowledge one local alert episode until it recovers
  salidium explanations         Show whether written explanations can call a model
  salidium explanations off|when-done|each-reply
                                Change model-call frequency without stopping local reports
  salidium open                 Open the UI in your browser (--no-open prints the address)
  salidium show [session]       Print the page of a session as text: its last request, the answer
                                and what was recorded (default: most recent). --width=N,
                                --detail=summary quotes less, --detail=source quotes all of it
                                --brief prints the short report, and with it what changed in one part:
                                --delta=since-last-pass|latest-turn|turn:N|subagent:ID|since-seq:N
  salidium install-hooks [claude-code|codex|all]    Register Salidium hooks (default: all present)
  salidium uninstall-hooks [claude-code|codex|all]
  salidium uninstall [--yes]    Remove Salidium from every agent, the login items and the
                                background. Lists what it found, asks first, and keeps your data
  salidium doctor               Check the local setup and collection health
  salidium doctor --bundle      Preview and write a redacted local diagnostic bundle
                                --dry-run previews only; --output=PATH selects the destination
  salidium --version            Print the installed version
  salidium reingest [session]   Re-read session files (--all, --status, --verbose)
  salidium retention            Show the current history policy and a cleanup preview
  salidium retention forever|30|90|365
                                Set automatic session retention (default: forever)
  salidium retention apply      Apply one cleanup batch now (daemon must be stopped)
  salidium retention compact    Return reusable SQLite pages to the OS (daemon must be stopped)
  salidium storage              Show the lossless storage layout, total size, and project breakdown
  salidium storage composition  Measure what is using the space, by part and by project
  salidium storage forget --project PATH [--yes]
                                Preview or forget every session recorded for one project, and the
                                copies of its code
  salidium storage forget --all [--yes]
                                Preview or forget every session and all copies of source code, while
                                keeping settings and hooks
  salidium storage compact      Coordinate queue drain, daemon pause, VACUUM, and restart
  salidium storage optimize     Coordinate, copy, verify, and install the compact layout
  salidium pin [session]        Exempt a session from automatic retention
  salidium unpin [session]      Remove the retention exemption
  salidium forget [session]     Immediately forget one whole session (--yes)
  salidium consumer create LABEL
                                Create a read-only credential a local tool uses to read reports;
                                the token is printed once
  salidium consumer list        Show consumer credentials (never their secrets)
  salidium consumer revoke ID   Revoke one consumer credential immediately
  salidium map allow REPOSITORY Let Salidium map a repository's committed tree (experimental);
                                tools with a consumer credential can then read its structure
  salidium map list             Show the repositories Salidium may map
  salidium map revoke REPOSITORY
                                Stop mapping a repository and delete its cached maps
  salidium map show REPOSITORY [COMMIT]
                                Print a summary of the map at a commit (default HEAD)
  salidium companion pair [NAME]
                                Let an iPad or other device read your sessions (asks first)
  salidium companion enable|disable|status|list|revoke
                                Open, close and inspect access for paired devices
  salidium check-session [SESSION] [--since=last-pass] [--fail-on-drift]
                                Say what is still open in a session and what to do next
  salidium review [PATH] [--base=REF] [--head=REF] [--format=text|json|markdown|sarif]
                                [--fail-on-invariant] [--fail-on-risk=medium|high] [--precise]
                                [--repo=PATH] [--export-constraints] [--pack] [--invariants=PATH]
                                [--record-drift] [--json]
                                Deterministic structural ChangeReview, invariants, transitive blast radius.
                                With --fail-on-...: 1 when a gate failed, 3 when not all was looked at
  salidium diagnostics [PATH] [--category=NAME] [--precise] [--repo=PATH] [--drift] [--pack] [--json]
                                Extension points, contracts, soundness, churn, test gaps, exports without a known use, and data flows
                                into dangerous calls. A search by name, not a proof
  salidium verify [PATH] [--base=REF] [--head=REF] [--patch=FILE] [--run-tests]
                                [--fail-on-invariant] [--fail-on-dataflow] [--fail-on-risk=medium|high]
                                [--precise] [--session=ID] [--json]
                                Unified deterministic verification (ChangeReview + Invariants + Dataflow + AffectedTests).
                                Ends with 0 (pass), 1 (a gate failed) or 3 (not all was looked at)
  salidium graph <overview|expand|trace|impact> [PATH] [--depth=0|1] [--audience=ROLE]
                                [--symbol=NAME] [--file=PATH] [--line=N] [--contract=KEY]
                                [--max-hops=N] [--direction=reverse|forward|both]
                                [--precise] [--repo=PATH] [--json]
                                Deterministic UnderstandingGraph overview, node expand, execution trace, impact.
                                trace and impact start at a name, a file, a line of it or a contract
  salidium invariants <init|check|drift> [PATH] [--force] [--invariants=PATH] [--precise]
                                [--record] [--format=text|json|sarif] [--json]
                                Bootstrap, verify, and track longitudinal architectural invariants and drift.
                                check ends with 0 (pass), 1 (a must rule is broken) or 3 (a rule was not checked)
  salidium checkpoint <build|inspect|export|import> [PATH] [--output=FILE] [--commit=REF]
                                [--expected-commit=SHA] [--json]
                                Stored compiler indexes. The compiler index is not part of this version,
                                so \`build\` says that there is nothing to build
  salidium scip <build|import|inspect> [ARG] [PATH] [--lang=rust|python|go|ts|auto]
                                [--timeout-ms=N] [--in-repo|--no-in-repo] [--prefix=SUBDIR] [--json]
                                Build, validate, and install a SCIP index (.salidium/index.scip),
                                which --precise uses. Without one, --precise uses names, as always.
                                build writes it into the repository too, unless --no-in-repo is given;
                                import does so with --in-repo
  salidium tests [PATH] [--base=REF] [--head=REF] [--precise] [--prefix=P] [--json]
                                Minimal affected test selection (proved vs heuristic) and uncovered entrypoints
  salidium explore [PATH] [--no-open] [--json]
                                Open interactive Explorer UI or print Depth 0/1 structural overview
  salidium pack [PATH] [--query=Q] [--symbol=S] [--loc=P:S-E] [--already-shown=P:S-E] [--budget-tokens=N]
                                Deduplicated token-budgeted surgical context.pack for coding agents
  salidium catalog add PATH [--trust-zone=ZONE] [--label=NAME] [--nda-lock|--no-nda-lock] [--widen]
                                Add a folder of repositories. Zones: personal (default), oss-reference
                                (open to every client), client:<id>. A repository keeps the narrowest
                                zone it was given, unless --widen says otherwise. --nda-lock hides it
                                from every list, search and comparison
  salidium catalog <roots|remove|rescan|repos|search|recall> [--trust-zone=ZONE] [--allow-personal] [--json]
                                Manage opt-in repo roots and fail-closed TrustZone portfolio recall
                                (remove takes the path of a folder or its id)
  salidium compare <CATALOG_ID> [PATH] [--topic=TOPIC] [--trust-zone=ZONE] [--allow-personal] [--nda-lock]
                                Dual-snapshot-verified ComparisonView against a read-only reference repo
  salidium tour [PATH] [--curated=ID] [--list-curated] [--url=HTTPS] [--mode=tarball|git] [--json]
                                Commit-pinned GuidedTourView over local repo or sandboxed OSS snapshot
  salidium mcp                  Run the Salidium stdio MCP server (session + read-only engine tools)
  salidium mcp install [claude-code|cursor|codex|antigravity|all] [--with-guardrails] [--dry-run] [--config-dir=PATH] [--json]
                                Safely configure the local Salidium MCP server and the opt-in guardrail for agents
  salidium mcp uninstall [claude-code|cursor|codex|antigravity|all] [--dry-run] [--config-dir=PATH]
                                Take the Salidium MCP server out of those agents again
  salidium hook <install|uninstall|status> [pre-commit|pre-push|claude-code|codex|all] [PATH]
                                [--agent-hooks=claude-code|codex|all] [--config-dir=PATH] [--dry-run]
                                [--fail-on-risk=medium|high] [--shared-hooks] [--json]
                                Check each commit or push in git, or each edit of Claude Code and Codex.
                                install adds the check, uninstall takes it out, status shows the git hooks.
                                --shared-hooks also writes to a hooks folder that other repositories use
  salidium setup [--companion] [--stack]
                                Connect the agents found here, start Salidium, and with
                                --companion pair an iPad or other device
  salidium audit-claims         Measure the claim classifier against every session in your store
                                --sample=N (default 8), --only=rule, --seed=N, --limit=N, --json

A session is named by its id, by the start or end of that id, or by words of its name, repository
or path. When two fit, the command names both. For words, show takes the newest.
Add --help to any command to see only its own lines; nothing runs.
${SHORT_NAME_NOTE}

First-run options:
  --yes, -y                    Connect the agents found here and leave the setup out
  --no-open                    Start Salidium without opening a browser, and ask here instead

Environment:
  SALIDIUM_HOME          State directory (default ~/.salidium)
  SALIDIUM_PORT          Loopback port (default ${DEFAULT_PORT})
  SALIDIUM_HISTORY_DAYS  Whole days of transcript history to import, 0 or greater (default 7)
  SALIDIUM_NO_GIT=1      Disable read-only git snapshots and changed-file locations
  SALIDIUM_EXPLAINER     Visual explainer: auto, claude, codex, ollama, or off (default auto)
  SALIDIUM_EXPLAIN_MODEL Optional model override for the selected explainer
  SALIDIUM_EXTRA_CLAUDE_DIRS
                         Claude folders to read beside CLAUDE_CONFIG_DIR (or ~/.claude), the same
                         way as the next setting
  SALIDIUM_EXTRA_CODEX_HOMES
                         Codex homes to read beside CODEX_HOME (or ~/.codex): absolute paths
                         separated by ':'; one path component may be a * pattern
  SALIDIUM_EXTRA_OPENCODE_STORES
                         OpenCode opencode.db files to read beside the default store, the same
                         way; read only while salidium/opencode is enabled

Native Windows imports transcript history but does not install the POSIX live-hook relay.
A pause lasts until the time it names, or until \`npx salidium resume\`. No other command ends it; one
that starts Salidium says that the pause goes on. After \`npx salidium stop\` or service disable, new
work waits until Salidium starts again (up, start, open, restart, setup). --no-resume is for a program
that runs commands by itself: a pause whose time is over, or that cannot be read, is then left alone.
`;

/** Output, and a question only where a person can see it and answer. */
function terminalIo(): CompanionCliIo {
  return {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    ...(process.stdin.isTTY && process.stdout.isTTY
      ? {
          ask: async (question) => {
            const prompt = createInterface({ input: process.stdin, output: process.stdout });
            try {
              return /^(y|yes)$/i.test((await prompt.question(`${question} [y/N] `)).trim());
            } finally {
              prompt.close();
            }
          },
        }
      : {}),
  };
}

/** How far back the next start reads. A setting nobody can read must not make `stop` fail. */
function readHistoryDays(): number {
  try {
    return resolveOperationalConfig(salidiumHome).values.history.days.value;
  } catch {
    return DEFAULT_OPERATIONAL_CONFIG.history.days;
  }
}

const TAKES_A_SESSION = new Set([
  'show',
  'check-session',
  'check',
  'verify-turn',
  'pin',
  'unpin',
  'reingest',
  'forget',
]);

function parseCliValueFlag(
  argv: readonly string[],
  name: string,
): { present: false } | { present: true; value: string } | { present: true; error: string } {
  const prefix = `${name}=`;
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) {
      const value = token.slice(prefix.length);
      if (!value) return { present: true, error: `${name} requires a value` };
      found = value;
    } else if (token === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { present: true, error: `${name} requires a value` };
      }
      found = next;
    }
  }
  return found === undefined ? { present: false } : { present: true, value: found };
}

async function main(argv: string[]): Promise<number> {
  // Before the pause is cleared or anything runs: asking what a command does must not do it.
  const help = requestedHelp(argv, HELP);
  if (help !== undefined) {
    process.stdout.write(help);
    return 0;
  }
  const unknown = unknownInstallerOption(argv);
  if (unknown !== undefined) {
    const command = argv.find((value) => !value.startsWith('-'));
    if (unknown === '--dry-run' && command === 'doctor') {
      process.stderr.write('--dry-run requires --bundle\n');
      return 2;
    }
    const see = command ? `npx salidium ${command} --help` : 'npx salidium --help';
    process.stderr.write(`Unknown option: ${unknown}. See: ${see}\n`);
    return 2;
  }
  const assumeYes = argv.includes('--yes') || argv.includes('-y');
  const noOpen = argv.includes('--no-open');
  const jsonOutput = argv.includes('--json');
  const quiet = argv.includes('--quiet');
  const positional = argv.filter(
    (value) =>
      ![
        '--yes',
        '-y',
        '--no-open',
        '--json',
        '--quiet',
        '--no-resume',
        '--storage',
        '--operations',
      ].includes(value),
  );
  const [cmd = 'up', arg, ...args] = positional;
  const named = TAKES_A_SESSION.has(cmd) ? namedSession(argv) : { wanted: undefined };
  if ('problem' in named) {
    process.stderr.write(`${named.problem}\n`);
    return 2;
  }
  if (clearsPauseOnRun(cmd, arg, argv, readCollectionPause(salidiumHome)))
    await implicitlyResumeCollection();
  if (startsDaemon(cmd) && !argv.includes('--no-resume') && !quiet) sayPauseGoesOn();
  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(`${VERSION}\n`);
      return 0;
    case 'daemon': {
      validateDaemonEnvironment();
      if (!argv.includes('--no-resume')) endStop(salidiumHome);
      let handle: DaemonHandle;
      try {
        handle = await startDaemon({
          home: salidiumHome,
          version: VERSION,
          onOrphaned: () => shutdown(),
          setup: { login: loginStartControl(serviceOptions) },
        });
      } catch (error) {
        if (await anotherRunsAtLogin(error)) return 0;
        throw error;
      }
      const shutdown = () => void handle.stop().then(() => process.exit(0));
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      process.on('SIGHUP', shutdown);
      // In a terminal or behind a pipe. In the background a daemon writes into files.
      for (const output of [process.stdout, process.stderr])
        output.on('error', (error) => {
          if (readerIsGone(output, error)) shutdown();
        });
      process.stdout.write(
        `salidium daemon on http://127.0.0.1:${handle.port} (home ${handle.config.home})\n`,
      );
      await new Promise(() => {});
      return 0;
    }
    // Private worker entrypoint. The daemon runs this same reviewed bundle on a separate event
    // loop so archive reconstruction can never occupy the loop serving health and control.
    case '__usage-backfill': {
      if (!arg || !resolve(arg).startsWith(`${resolve(salidiumHome)}${sep}`))
        throw new Error('usage backfill store must be inside the Salidium state directory');
      const store = new SqliteStore(resolve(arg), { concurrentWriter: true });
      try {
        for (;;) {
          const progress = store.advanceUsageBackfill(100);
          if (progress.complete) return 0;
          await sleep(10);
        }
      } finally {
        store.close();
      }
    }
    /*
     * The other private worker entrypoint. Measuring what the store is made of reads the header of
     * every stored event, which is ten seconds on a three gigabyte store, and `node:sqlite` is
     * synchronous: run on the daemon's loop that is ten seconds of hooks going unanswered and
     * spooling to disk. It runs here instead, on its own event loop and its own connection, and
     * posts one message back.
     */
    case '__storage-composition': {
      if (!arg || !resolve(arg).startsWith(`${resolve(salidiumHome)}${sep}`))
        throw new Error('storage composition store must be inside the Salidium state directory');
      const store = new SqliteStore(resolve(arg), { concurrentWriter: true });
      try {
        parentPort?.postMessage(store.storageComposition());
        return 0;
      } finally {
        store.close();
      }
    }
    /*
     * The index of a project that the Explorer opens. It takes seconds in a large repository, and on
     * the daemon's loop no hook would get an answer for that long.
     */
    case '__explorer-index': {
      const [snapshotsRoot, repoId] = args;
      if (!arg || !snapshotsRoot || !repoId) throw new Error('explorer index needs a stored copy');
      for (const path of [arg, snapshotsRoot])
        if (!resolve(path).startsWith(`${resolve(salidiumHome)}${sep}`))
          throw new Error('explorer index must be inside the Salidium state directory');
      makeStoredIndex({ snapshotDir: resolve(arg), snapshotsRoot: resolve(snapshotsRoot), repoId });
      return 0;
    }
    // The button for it in the setup and in Settings. The compiler behind it takes seconds.
    case '__login-start': {
      if (arg === 'on') startMacOSServiceAtLogin(serviceOptions);
      else if (arg === 'off') leaveMacOSServiceAtLogin(serviceOptions);
      else throw new Error('start at login is turned on or off');
      return 0;
    }
    case 'start': {
      const running = await ensureDaemon();
      const explanations = await currentExplanationState(running, 'reachable');
      process.stdout.write(
        `daemon running on http://127.0.0.1:${running.port} (pid ${running.pid})\nExplanations: ${explanationStateLabel(explanations)}\n`,
      );
      return 0;
    }
    case 'up':
      return runUpCommand({ assumeYes, noOpen });
    case 'open': {
      const running = await ensureDaemon();
      const target = argv.includes('--storage')
        ? 'storage'
        : argv.includes('--operations')
          ? 'operations'
          : undefined;
      if (!noOpen) openBrowser(uiUrl(running, target));
      process.stdout.write(openedAddress(running, target, noOpen));
      return 0;
    }
    case 'show':
      return runShowCommand(named.wanted, argv);
    case 'stop': {
      let collection: CollectionStatus | undefined;
      try {
        collection = await setCollectionState('pause', 'stop');
      } catch (error) {
        // A full disk is a reason to stop, and must not keep Salidium running.
        process.stderr.write(
          `Salidium could not note that it was stopped: ${error instanceof Error ? error.message : String(error)}. The hooks go on writing what your agents do to ${join(salidiumHome, 'spool')}.\n`,
        );
      }
      const stopped = await stopDaemon();
      const stays = stopped !== undefined && !stopped.exited;
      // The menu bar shows a person what is written here when the command fails.
      process[stays ? 'stderr' : 'stdout'].write(
        stopped === undefined
          ? 'daemon is not running\n'
          : stopped.busy
            ? `${stillBusy(stopped.pid)}.\n`
            : !stopped.signaled
              ? `${leftAlone(stopped.pid)} If it is another program, Salidium is not running. If it is Salidium, end that process.\n`
              : stopped.exited
                ? `stopped daemon (pid ${stopped.pid})\n`
                : `${stillEnding(stopped.pid, '')}\n`,
      );
      const storedMode = readSettings(salidiumHome).explainerCadence;
      if (storedMode !== 'off') {
        process.stdout.write(
          `Explanations remain set to ${explanationMode(storedMode).label} for the next start. Disable them with: npx salidium explanations off\n`,
        );
      }
      const days = readHistoryDays();
      const pausedUntil = readCollectionPause(salidiumHome)?.manualUntil;
      const paused = pausedUntil != null && Date.parse(pausedUntil) > Date.now();
      const later =
        days <= 0
          ? 'What your agents do until Salidium starts again is not recorded, because reading earlier work is off (history.days is 0).'
          : paused
            ? `Your pause goes on: work done until ${localTime(pausedUntil)}, or until \`npx salidium resume\`, is not recorded, also not later. What your agents do after it is read from their own files at the next start.`
            : 'What your agents do until Salidium starts again is read from their own files at that start.';
      process.stdout.write(
        `${later}${collection ? ` Received and not read yet: ${queueLabel(collection)}.` : ''}${paused ? '' : ' To leave a time out for good, use `npx salidium pause`.'}\n`,
      );
      return stays ? 1 : 0;
    }
    case 'pause': {
      const status = await setCollectionState('pause', 'manual');
      if (!quiet) {
        if (jsonOutput) process.stdout.write(`${JSON.stringify(status)}\n`);
        else
          process.stdout.write(
            `Collection paused until ${status.pause ? localTime(status.pause.expiresAt) : 'the pause is cleared'}. Work done until then, or until \`npx salidium resume\`, is not recorded, also not later. Received and not read yet: ${queueLabel(status)}.\n`,
          );
      }
      return 0;
    }
    case 'resume': {
      const from = readCollectionPause(salidiumHome)?.manualFrom;
      // The pause then ends before it began, and what is dated in it cannot be told from later work.
      const clockSetBack = from != null && Date.parse(from) > Date.now();
      const status = await setCollectionState('resume');
      if (!quiet) {
        if (jsonOutput) process.stdout.write(`${JSON.stringify(status)}\n`);
        else process.stdout.write(`Collection active. ${queueLabel(status)} queued.\n`);
        if (clockSetBack)
          process[jsonOutput ? 'stderr' : 'stdout'].write(
            'The clock of this computer was set back during your pause, so what your agents did in it is recorded all the same.\n',
          );
      }
      return 0;
    }
    /*
     * One command, because the two-command form is what everything here tells you to type: this
     * CLI printed it after `reingest`, and the docs printed it twice.
     *
     * It waits for the old process to be gone before starting the next, which the shell cannot do
     * for you: `stop` only sends SIGTERM, so `stop && start` races the old daemon's shutdown
     * against the new one's `alive` check, and a lost race hands you the dying daemon and reports
     * it as running. It is waited on because another process's startup cost is not a safe
     * synchronization mechanism, and here the wait is free.
     */
    case 'restart': {
      checkDaemonCanStart();
      const stopped = await stopDaemon(START_IT_THEN);
      if (stopped && !stopped.signaled) {
        process.stderr.write(
          stopped.busy
            ? `${stillBusy(stopped.pid)}.\n`
            : `${leftAlone(stopped.pid)} If it is another program, \`npx salidium start\` starts Salidium. If it is Salidium, end that process and run this command again.\n`,
        );
        return 1;
      }
      if (stopped && !stopped.exited) {
        process.stderr.write(`${stillEnding(stopped.pid, START_IT_THEN)}\n`);
        return 1;
      }
      if (stopped) process.stdout.write(`stopped daemon (pid ${stopped.pid})\n`);
      const running = await ensureDaemon();
      /*
       * And it opens the UI, because a restart is the one thing that guarantees the page you have
       * is broken. The token is rotated on every start, so the tab you were reading signs itself
       * out the moment this command runs, leaving you to fish the new one out of `daemon.json`.
       * `restart` is `stop` followed by what bare `salidium` does, which is what it is asked for.
       *
       * `--no-open` for a script, which wants the daemon and not a browser window.
       */
      if (!noOpen) openBrowser(uiUrl(running));
      const explanations = await currentExplanationState(running, 'reachable');
      process.stdout.write(
        `daemon running (pid ${running.pid})\nExplanations: ${explanationStateLabel(explanations)}\n${printedUrl(running)}\n`,
      );
      return 0;
    }
    case 'config':
      return runConfigCommand(arg, args, { json: jsonOutput, quiet });
    case 'maintenance':
      return maintenanceCommand(arg, args, { json: jsonOutput, quiet });
    case 'service':
      if (args.length > 0) {
        process.stderr.write(
          'usage: npx salidium service [install|status|enable|disable|uninstall]\n',
        );
        return 2;
      }
      return serviceCommand(arg, { json: jsonOutput, quiet });
    case 'status': {
      const intervalFlag = parseCliValueFlag(argv, '--interval');
      if (intervalFlag.present && 'error' in intervalFlag) {
        process.stderr.write(`${intervalFlag.error}\n`);
        return 2;
      }
      return statusCommand({
        json: jsonOutput,
        quiet,
        watch: argv.includes('--watch'),
        intervalSeconds: intervalFlag.present ? Number(intervalFlag.value) : 2,
      });
    }
    case 'explanations':
      if (args.length > 0) {
        process.stderr.write('usage: npx salidium explanations [off|when-done|each-reply]\n');
        return 2;
      }
      return runExplanationsCommand(arg);
    case 'install-hooks':
    case 'uninstall-hooks':
      if (args.length > 0) {
        process.stderr.write(`usage: npx salidium ${cmd} [claude-code|codex|all]\n`);
        return 2;
      }
      return runHooksCommand(cmd, arg);
    case 'uninstall':
      return runUninstallCommand(arg, { yes: assumeYes }, terminalIo());
    case 'audit-claims':
      return runAuditClaimsCommand(argv);
    case 'reingest':
      return runReingestCommand(named.wanted, argv);
    case 'retention':
      if (args.length > 0) {
        process.stderr.write('usage: npx salidium retention [forever|30|90|365|apply|compact]\n');
        return 2;
      }
      return runRetentionCommand(arg, argv);
    case 'storage':
      return runStorageCommand(arg, args, { assumeYes, json: jsonOutput, quiet });
    case 'pin':
    case 'unpin':
      return runPinCommand(cmd, named.wanted);
    case 'forget':
      return runForgetCommand(named.wanted, assumeYes, argv);
    case 'map':
      return runMapCommand(
        salidiumHome,
        arg,
        args,
        { json: jsonOutput },
        {
          out: (text) => process.stdout.write(text),
          err: (text) => process.stderr.write(text),
        },
      );
    case 'consumer':
      return runConsumerCommand(
        salidiumHome,
        arg,
        args,
        { json: jsonOutput },
        {
          out: (text) => process.stdout.write(text),
          err: (text) => process.stderr.write(text),
        },
      );
    case 'companion':
      return runCompanionCommand(
        salidiumHome,
        arg,
        args,
        argv,
        { json: jsonOutput, yes: assumeYes },
        terminalIo(),
      );
    case 'check-session':
    case 'check':
    case 'verify-turn':
      return runCheckSessionCommand(named.wanted, argv, {
        home: salidiumHome,
        json: jsonOutput,
      });
    case 'mcp':
      // Any other word: the server would wait on the terminal without a sign that nothing happened.
      if (positional.slice(1).some((value) => !value.startsWith('-')))
        return runMcpInstallCommand(argv, { json: jsonOutput });
      return runMcpCommand(salidiumHome);
    case 'hook':
      return runHookCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'review':
      return runReviewCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'diagnostics':
      return runDiagnosticsCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'graph':
      return runGraphCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'explore':
      return runExploreCommand(argv, { home: salidiumHome, json: jsonOutput, noOpen });
    case 'pack':
      return runPackCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'catalog':
      return runCatalogCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'compare':
      return runCompareCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'tour':
      return runTourCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'invariants':
      return runInvariantsCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'checkpoint':
      return runCheckpointCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'scip':
      return runScipCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'tests':
      return runTestsCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'verify':
      return runVerifyCommand(argv, { home: salidiumHome, json: jsonOutput });
    case 'setup':
      return runSetupCommand(
        argv,
        { home: salidiumHome, json: jsonOutput, yes: assumeYes },
        terminalIo(),
      );
    case 'doctor': {
      const outputFlag = parseCliValueFlag(argv, '--output');
      if (outputFlag.present && 'error' in outputFlag) {
        process.stderr.write(`${outputFlag.error}\n`);
        return 2;
      }
      return doctorCommand({
        json: jsonOutput,
        quiet,
        bundle: argv.includes('--bundle'),
        dryRun: argv.includes('--dry-run'),
        output: outputFlag.present ? outputFlag.value : undefined,
      });
    }
    default: {
      // The error comes last. In front of the whole help it scrolled out of the window.
      const near = nearestCommands(cmd, HELP).map((name) => `\`npx salidium ${name}\``);
      if (near.length > 0) process.stderr.write(`Nearest: ${near.join(', ')}\n`);
      process.stderr.write(
        `unknown command: ${cmd}. See all of them with \`npx salidium help\`.\n`,
      );
      return 2;
    }
  }
}

/** The program behind the pipe has ended, or the terminal window was closed. */
function readerIsGone(output: NodeJS.WriteStream, error: NodeJS.ErrnoException): boolean {
  return error.code === 'EPIPE' || (error.code === 'EIO' && output.isTTY);
}

/**
 * A reader that stops early, as `| head -1` does, must not end a command in the middle of its work.
 * One that runs until it is stopped has to end by itself then. A file that cannot be written is a
 * fault.
 */
function goOnWithoutReader(): void {
  for (const output of [process.stdout, process.stderr])
    output.once('error', (error) => {
      output.on('error', () => {});
      if (readerIsGone(output, error)) return;
      process.exitCode = 1;
      if (output === process.stdout)
        process.stderr.write(`The output is not complete: ${error.message}\n`);
    });
}

goOnWithoutReader();
/** A home that is read-only, or a disk that is not there: every command needs its folder. */
function noFolder(err: unknown): string | undefined {
  const { syscall, code, path } = (err ?? {}) as NodeJS.ErrnoException;
  if (syscall !== 'mkdir' || !path || !`${path}/`.startsWith(`${salidiumHome}/`)) return undefined;
  return `Salidium could not make its folder ${path} (${code}). Set SALIDIUM_HOME to a folder that you can write in.\n`;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== 0) process.exitCode = code;
  },
  (err) => {
    process.stderr.write(
      isTimeout(err)
        ? NOT_IN_TIME
        : (noFolder(err) ?? `${plainText(err instanceof Error ? err.message : String(err))}\n`),
    );
    process.exitCode = 1;
  },
);
