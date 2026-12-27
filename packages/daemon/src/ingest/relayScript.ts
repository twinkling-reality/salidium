import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { trustedPathEntries } from '@salidium/adapter-kit';
import { writePrivateTextAtomic } from '../operations/files.ts';
import {
  HOOK_ABANDONED_AFTER_SECONDS,
  HOOK_BREAKER_FILE,
  HOOK_PAUSE_FILE,
  HOOK_QUOTA_LOCK_FILE,
  HOOK_QUOTA_REAPING_DIR,
  HOOK_SHED_FIRST_FILE,
  HOOK_SHED_RETAIN_FILE,
  HOOK_SHED_SECOND_FILE,
  MAX_HOOK_ABSOLUTE_PENDING_FILES,
  MAX_HOOK_PENDING_FILES,
  MAX_HOOK_SHED_FIRST_PENDING_FILES,
  MAX_HOOK_SHED_SECOND_PENDING_FILES,
  MAX_INGEST_PAYLOAD_BYTES,
  TRUNCATED_HOOK_PAYLOAD_KEY,
} from './limits.ts';

/**
 * The hook relay: a tiny POSIX shell script Claude Code / Codex run as an async command hook.
 * It POSTs the hook's stdin JSON to the daemon and, if the daemon is unreachable, atomically
 * publishes the unique pending payload as a ready spool file the daemon drains on its next start.
 * Without room for that file the daemon gets the payload from memory, if one runs to take it.
 * It always exits 0 so it can never surface an error in the agent's session.
 *
 * An agent runs it for every tool call, and nearly all of its cost is the start of other programs.
 * What the shell can do itself is therefore written in the shell. relayScript.test.ts names the
 * programs that a delivered hook may start.
 */
function shellQuote(value: string): string {
  if (/[\r\n]/.test(value)) throw new Error('Shell values must not contain newlines');
  return value.replace(/'/g, `'\\''`);
}

export function writeRelayScript(
  hooksDir: string,
  home: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const path = join(hooksDir, 'relay.sh');
  const entries = trustedPathEntries({ environment });
  for (const required of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
    if (!entries.includes(required)) entries.push(required);
  }
  const relayPath = entries.join(':');
  const truncatedPayload = JSON.stringify({
    [TRUNCATED_HOOK_PAYLOAD_KEY]: true,
    limitBytes: MAX_INGEST_PAYLOAD_BYTES,
  });
  const script = `#!/bin/sh
# Salidium hook relay, installed by \`salidium install-hooks\`. Use uninstall-hooks to disconnect it.
# Reads the hook JSON from stdin, then hands off to a detached child so the agent's process
# teardown (e.g. \`claude -p\`) can never cut the delivery short. Always exits 0, also when the
# computer has no room for one more process: a shell then ends with 2 or 128, and to an agent 2 means
# that its step must not run.
trap 'exit 0' EXIT
umask 077
# Package runners prepend project-owned node_modules bins. Relay commands run only from the
# absolute, sanitized installation PATH captured when this script is written.
PATH='${shellQuote(relayPath)}'; export PATH
# Salidium's own explainer invokes a local agent CLI. That call can fire hooks like any other
# session, so without this guard the daemon would ingest its enrichment and explain the explanation.
# The variable is set only by the explainer.
[ -n "$SALIDIUM_INTERNAL" ] && exit 0
HOME_DIR='${shellQuote(home)}'
# Nothing can be made or seen inside a folder without its rights, so the outer one gets them first.
make_pending() {
  chmod 700 "$HOME_DIR/spool" 2>/dev/null
  mkdir -p "$PENDING" 2>/dev/null
  chmod 700 "$PENDING" 2>/dev/null
}
# A pause is one marker test before stdin is read. Its JSON lease is cleared by a running daemon or
# any later CLI command; the relay itself stays fork-free on this path and does not pretend to own a clock.
[ -e "$HOME_DIR/${HOOK_PAUSE_FILE}" ] && exit 0
# Event and pressure class are fixed arguments in the provider hook definition. They let the relay
# shed only explicitly declared low-fidelity observations without parsing untrusted JSON.
if [ "$1" = "--send" ] && [ "$#" -ge 5 ]; then
  EVENT="$3"; PRESSURE="$4"
else
  EVENT="\${2:-Unknown}"; PRESSURE="\${3:-retain}"
fi
# The terminal breaker is one test and no subprocess before stdin is read. It exists only after the
# ordinary queue and protected lifecycle reserve are both full.
[ -e "$HOME_DIR/${HOOK_BREAKER_FILE}" ] && exit 0
# Earlier pressure levels stop only the event class that caused them. Lifecycle events continue
# into reserved capacity instead of being discarded behind redundant tool observations.
case "$PRESSURE" in
  shed-first) [ -e "$HOME_DIR/${HOOK_SHED_FIRST_FILE}" ] && exit 0;;
  shed-second) [ -e "$HOME_DIR/${HOOK_SHED_SECOND_FILE}" ] && exit 0;;
  retain) [ -e "$HOME_DIR/${HOOK_SHED_RETAIN_FILE}" ] && exit 0;;
esac
if [ "$1" = "--send" ]; then
  PROVIDER="$2"
  if [ "$#" -ge 5 ]; then
    # The relay that started this sender has bounded the file already.
    EVENT="$3"; PRESSURE="$4"; FILE="$5"
  else
    # Compatibility for a sender already detached while Salidium replaced the relay script. The
    # relay that wrote its file may not have bounded it.
    EVENT="Unknown"; PRESSURE="retain"; FILE="$3"
    PAYLOAD_SIZE=$(wc -c 2>/dev/null < "$FILE"); PAYLOAD_SIZE="\${PAYLOAD_SIZE##* }"
    case "$PAYLOAD_SIZE" in ''|*[!0-9]*) PAYLOAD_SIZE=0;; esac
    if [ "$PAYLOAD_SIZE" -gt ${MAX_INGEST_PAYLOAD_BYTES} ]; then
      printf '%s' '${shellQuote(truncatedPayload)}' 2>/dev/null > "$FILE" || exit 0
    fi
  fi
  # The daemon takes a file that has been here for ten seconds. Where this sender was halted for so
  # long, as when the lid was closed, its file is gone and nothing is lost.
  [ "$6" = stdin ] || [ -e "$FILE" ] || exit 0
  DAEMON_JSON="$HOME_DIR/daemon.json"; PENDING="$HOME_DIR/spool/pending"
  if [ -r "$DAEMON_JSON" ]; then
    # Port and token from one reading of the file, so they always belong to the same daemon. The
    # first of each counts. Only digits and only a whole hexadecimal token go on to curl.
    PORT=''; TOKEN=''
    while IFS= read -r LINE || [ -n "$LINE" ]; do
      [ -n "$PORT" ] || case "$LINE" in *'"port":'*)
        PORT=\${LINE#*'"port":'}; PORT=\${PORT#"\${PORT%%[! ]*}"}; PORT=\${PORT%%[!0-9]*};;
      esac
      [ -n "$TOKEN" ] || case "$LINE" in *'"token":'*)
        TOKEN=\${LINE#*'"token":'}; TOKEN=\${TOKEN#"\${TOKEN%%[! ]*}"}
        case "$TOKEN" in
          '"'*'"'*) TOKEN=\${TOKEN#'"'}; TOKEN=\${TOKEN%%'"'*};;
          *) TOKEN='';;
        esac;;
      esac
    done < "$DAEMON_JSON"
    case "$TOKEN" in *[!0-9a-f]*) TOKEN='';; esac
    if [ -n "$PORT" ] && [ -n "$TOKEN" ]; then
      # When the answer comes too late, the file is saved for the drain as well. The daemon knows by
      # the name of the file that it is the same hook.
      RUN="\${FILE##*_}"; BODY="@$FILE"
      # A hook without a file comes on stdin, which curl needs for the token.
      [ "$6" != stdin ] || { exec 3<&0; BODY=@/dev/fd/3; }
      # The token travels to curl via a config on stdin, never on the command line (argv is public).
      printf 'header = "Authorization: Bearer %s"\\n' "$TOKEN" | curl -fsS -m 3 -K - -o /dev/null -X POST \\
        -H "Content-Type: application/json" -H "X-Salidium-Hook: \${RUN%.json}" \\
        --data-binary "$BODY" "http://127.0.0.1:$PORT/hooks/$PROVIDER" \\
        && rm -f "$FILE" && exit 0
      ENDED=$?
      # Only where nobody listens (7) it is sure that this hook is missing. After any other end the
      # daemon may have it all the same, and then nothing may tell of a gap.
      [ "$6" != stdin ] || [ "$ENDED" = 7 ] || rm -f "$FILE"
    fi
  fi
  # A hook on stdin has no room to wait in.
  [ "$6" != stdin ] || exit 0
  make_pending
  # Every sender owns one file. Publishing it with a same-directory rename is atomic, so a drain
  # can never observe interleaved or partially-written envelopes from concurrent hooks.
  READY="\${FILE%.json}.ready.json"
  # Serialize quota observation and publication across concurrent hook processes. Without this
  # small filesystem lock, many senders can all observe one remaining slot and overrun the hard
  # physical ceiling. A timed-out contender leaves its plain .json input durable for orphan drain.
  QUOTA_LOCK="$PENDING/${HOOK_QUOTA_LOCK_FILE}"
  QUOTA_REAPING="$PENDING/${HOOK_QUOTA_REAPING_DIR}"
  QUOTA_ATTEMPTS=0
  while :; do
    set -C
    if printf '' 2>/dev/null > "$QUOTA_LOCK"; then
      set +C
      printf '%s\\n' "$$" 2>/dev/null > "$QUOTA_LOCK" && break
      # There is no room for the number of its owner, and an empty lock would hold up every sender.
      # The drain takes the file of this one as it is.
      rm -f "$QUOTA_LOCK"
      exit 0
    fi
    set +C
    # Nobody has it and it could not be made. When no other file can be made either, waiting is vain.
    if [ ! -e "$QUOTA_LOCK" ]; then
      printf '' 2>/dev/null > "$QUOTA_LOCK.$$" || exit 0
      rm -f "$QUOTA_LOCK.$$"
    fi
    QUOTA_ATTEMPTS=$((QUOTA_ATTEMPTS + 1))
    # Only one contender may reclaim a dead owner's lock. Without this guard, a late
    # contender can unlink a replacement lock acquired after another reclaimed it.
    if mkdir "$QUOTA_REAPING" 2>/dev/null; then
      LOCK_OWNER=''
      CURRENT_OWNER=''
      if [ -r "$QUOTA_LOCK" ]; then
      IFS= read -r LOCK_OWNER < "$QUOTA_LOCK"
      case "$LOCK_OWNER" in
        ''|*[!0-9]*) ;;
        *)
          if ! kill -0 "$LOCK_OWNER" 2>/dev/null; then
            # The old process may have removed its lock while exiting. Re-read after
            # proving it dead so we never remove the next live owner's replacement.
            [ ! -r "$QUOTA_LOCK" ] || IFS= read -r CURRENT_OWNER < "$QUOTA_LOCK"
            if [ "$CURRENT_OWNER" = "$LOCK_OWNER" ]; then
              rm -f "$QUOTA_LOCK" 2>/dev/null
            fi
          fi;;
      esac
      fi
      rmdir "$QUOTA_REAPING" 2>/dev/null
    fi
    # An owner writes his number at once. One that is still empty was left behind on a full disk.
    [ "$QUOTA_ATTEMPTS" -lt 5000 ] || { [ -s "$QUOTA_LOCK" ] || rm -f "$QUOTA_LOCK"; exit 0; }
    sleep 0.01
  done
  release_quota_lock() {
    CURRENT_OWNER=''
    [ ! -r "$QUOTA_LOCK" ] || IFS= read -r CURRENT_OWNER < "$QUOTA_LOCK"
    if [ "$CURRENT_OWNER" = "$$" ]; then
      rm -f "$QUOTA_LOCK" 2>/dev/null
    fi
  }
  trap 'release_quota_lock' EXIT
  trap 'exit 0' HUP INT TERM
  # Measure the backlog with the shell alone. An earlier version summed every envelope with a
  # wc/tr pair per file, which made the cost of delivering one hook proportional to the queue it
  # was joining: a backlog made each sender slower, which grew the backlog. Globbing into the
  # positional parameters counts the same files with no subprocess at all. An unmatched glob stays
  # literal and reports one word, so test it before trusting the count.
  set -- "$PENDING"/*.ready.json
  [ -e "$1" ] || shift $#
  PENDING_COUNT=$#
  set -- "$PENDING"/*.ready.json.processing
  [ -e "$1" ] || shift $#
  PENDING_COUNT=$((PENDING_COUNT + $#))
  # Gives the hook up and leaves word of it, unless the daemon has taken its file meanwhile. Once the
  # file is gone no other program is needed, so a full process table cannot swallow the word.
  give_up() {
    MARKED_AT=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
    rm "$FILE" 2>/dev/null || exit 0
    set -C
    printf '{"reason":"%s","provider":"%s","event":"%s","pressure":"%s","firstDroppedAt":"%s","exactCount":null}\\n' \\
      "$2" "$PROVIDER" "$EVENT" "$PRESSURE" "$MARKED_AT" 2>/dev/null > "$1"
    exit 0
  }
  # Someone who no longer uses Salidium must not keep a growing copy of their prompts. The file
  # names carry the time, so the oldest of this provider is the first one the glob finds.
  NOW="\${FILE##*_}"; NOW="\${NOW%%-*}"
  set -- "\${FILE%_*}"_*.ready.json
  OLDEST="\${1##*_}"; OLDEST="\${OLDEST%%-*}"
  case "$NOW:$OLDEST" in
    :*|*:|*[!0-9:]*) ;;
    *)
      if [ $((NOW - OLDEST)) -gt ${HOOK_ABANDONED_AFTER_SECONDS} ]; then
        DAEMON_PID=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' "$DAEMON_JSON" 2>/dev/null | head -n1)
        if [ -z "$DAEMON_PID" ] || ! kill -0 "$DAEMON_PID" 2>/dev/null; then
          give_up "$HOME_DIR/${HOOK_BREAKER_FILE}" "not-running"
        fi
      fi;;
  esac
  case "$PRESSURE" in
    shed-first)
      if [ "$PENDING_COUNT" -ge ${MAX_HOOK_SHED_FIRST_PENDING_FILES} ]; then
        give_up "$HOME_DIR/${HOOK_SHED_FIRST_FILE}" "pressure"
      fi;;
    shed-second)
      if [ "$PENDING_COUNT" -ge ${MAX_HOOK_SHED_SECOND_PENDING_FILES} ]; then
        give_up "$HOME_DIR/${HOOK_SHED_SECOND_FILE}" "pressure"
      fi;;
  esac
  if [ "$PENDING_COUNT" -lt ${MAX_HOOK_PENDING_FILES} ] || \\
    { [ "$PRESSURE" = "lifecycle" ] && [ "$PENDING_COUNT" -lt ${MAX_HOOK_ABSOLUTE_PENDING_FILES} ]; }; then
    # Where this fails, the daemon has taken the file, or the drain finds it here as it is.
    mv "$FILE" "$READY" 2>/dev/null
    exit 0
  fi
  if [ "$PRESSURE" = "lifecycle" ]; then
    give_up "$HOME_DIR/${HOOK_BREAKER_FILE}" "lifecycle-reserve-full"
  fi
  give_up "$HOME_DIR/${HOOK_SHED_RETAIN_FILE}" "ordinary-capacity-full"
fi
PROVIDER="\${1:-claude-code}"
# Provider ids can contain the namespacing slash, but a slash in FILE creates an unintended
# directory and makes the hook silently discard its stdin. Tilde and underscore cannot occur in a valid
# provider id, so this is an injective, filename-safe encoding with an unambiguous separator.
# A provider id has at most one slash, so parameter expansion encodes it without a subprocess. The
# earlier \`printf | tr\` substitution expanded to nothing when the process table was full, and the
# envelope it named carried no provider the drain could ever attribute.
# An id with a second slash is not a provider id; its encoding would keep a slash, so refuse it.
case "$PROVIDER" in
  */*/*) exit 0;;
  */*) PROVIDER_FILE="\${PROVIDER%%/*}~\${PROVIDER#*/}";;
  *) PROVIDER_FILE="$PROVIDER";;
esac
PENDING="$HOME_DIR/spool/pending"
[ -d "$PENDING" ] && [ -w "$PENDING" ] && [ -x "$PENDING" ] || make_pending
# On one computer the second and the process number already tell two hooks apart, but containers
# that share this folder count their processes on their own. Linux hands out random numbers as a
# file, and the shell of macOS has them as a variable.
UNIQUE=''
[ -r /proc/sys/kernel/random/uuid ] && IFS= read -r UNIQUE < /proc/sys/kernel/random/uuid
UNIQUE="\${UNIQUE##*-}"
NAME="$PENDING/\${PROVIDER_FILE}_$(date -u +%s)-$$-\${UNIQUE:-\${RANDOM:-0}}"
# Where there is neither, a name can still repeat, so the shell takes only one that is free (set -C)
# and otherwise counts on. Another sender may have given its file the next name in this moment. That
# is seen when it is asked after the own file is there, and not before.
FILE="$NAME.json"; COUNT=0
set -C
while :; do
  if printf '' 2>/dev/null > "$FILE"; then
    [ -e "\${FILE%.json}.ready.json" ] || [ -e "\${FILE%.json}.ready.json.processing" ] || break
    rm -f "$FILE"
  elif [ ! -e "$FILE" ]; then
    break
  fi
  COUNT=$((COUNT + 1)); [ "$COUNT" -lt 100 ] || exit 0
  FILE="$NAME-$COUNT.json"
done
set +C
# Stdin gives the hook only once, and only writing it shows whether there is room for it. A file that
# was filled to try the room cannot even be emptied again on a full APFS volume. So this shell keeps
# the hook until its file or the daemon has it. A variable that the agent has exported would hand it to
# every program. One byte more than the limit is read at most, so an attacker cannot make this hook
# drain an arbitrary body, and it is counted in bytes, whatever language the agent runs in.
LC_ALL=C; unset HOOK
{ HOOK=$(head -c ${MAX_INGEST_PAYLOAD_BYTES + 1}); } 2>/dev/null || exit 0
SIZE=\${#HOOK}
[ "$SIZE" -gt 0 ] || { rm -f "$FILE" 2>/dev/null; exit 0; }
# An oversized hook is replaced with a small valid marker.
[ "$SIZE" -le ${MAX_INGEST_PAYLOAD_BYTES} ] || HOOK='${shellQuote(truncatedPayload)}'
# Detach into a new session so the agent's teardown (which kills the hook's process group) cannot
# interrupt delivery. If detaching is unavailable the daemon still drains the pending file later.
send() {
  if command -v setsid >/dev/null 2>&1; then
    exec setsid sh "$0" --send "$PROVIDER" "$EVENT" "$PRESSURE" "$FILE" "$@"
  elif command -v perl >/dev/null 2>&1; then
    exec perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' -- sh "$0" --send "$PROVIDER" "$EVENT" "$PRESSURE" "$FILE" "$@"
  fi
  exec nohup sh "$0" --send "$PROVIDER" "$EVENT" "$PRESSURE" "$FILE" "$@"
}
# The shell itself tells of a file that it cannot open, as when its folder was deleted meanwhile. Its
# words are silenced before the file is named, here as everywhere, or the agent would get them.
if printf '%s' "$HOOK" 2>/dev/null > "$FILE"; then
  send </dev/null >/dev/null 2>&1 &
  exit 0
fi
# What the shell could not write it keeps, and would give it to the agent with its next words.
echo > /dev/null
# An empty file fits where the hook did not. It stays when nobody takes the hook, so that the drain
# tells of one that is missing. A part of the hook would only take the room of the next ones.
rm -f "$FILE" 2>/dev/null
printf '' 2>/dev/null > "$FILE"
# A daemon that runs gets it from this shell, which waits for that because nothing else has it.
printf '%s' "$HOOK" 2>/dev/null | send stdin >/dev/null 2>&1
exit 0
`;
  writePrivateTextAtomic(path, script, { mode: 0o700 });
  return path;
}
