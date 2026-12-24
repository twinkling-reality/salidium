/**
 * Programs that change no file of the project, whatever else they do: they look, ask, or work on
 * something else, as `git push` does. A program that is not here may change files. Nobody can know
 * them all, and `jscodeshift`, `dart fix` and `sd` are three of many.
 */

const LOOK = new Set(
  `ls cat head tail grep egrep fgrep zgrep rg ag ack fd stat file wc du df less more bat
  uniq cut tr diff cmp comm paste join column fold nl tac rev od hexdump strings jq
  basename dirname realpath readlink md5 md5sum shasum sha1sum sha256sum cksum
  pwd which whereis type echo printf true false : test [ [[ date cal sleep seq expr bc
  uname hostname whoami id ps pgrep lsof printenv man nproc sw_vers ulimit umask nvm fnm corepack
  open xdg-open code pbcopy pbpaste jobs uptime rmdir
  cd pushd popd set unset export local declare readonly read shift return break continue exit
  wait kill pkill killall for case esac done fi mkdir chmod mktemp
  shellcheck hadolint actionlint cspell vale alex lychee markdown-link-check json.tool http.server`
    .trim()
    .split(/\s+/),
);

/** They look, until one of these words tells them to write. A file named with `-o` is read elsewhere. */
const LOOK_UNLESS: Readonly<Record<string, RegExp>> = {
  find: /\s-(?:delete|fprint\w*|fls)(?=\s|$)/,
  tree: /\s-o(?=\s|$)/,
  sort: /\s(?:-\w*o|--output)/,
  sed: /\s(?:-[a-zA-Z]*i|--in-place)/,
  awk: /\binplace\b|\bprintf?\b[^;}]*>/,
  yq: /\s(?:-[a-zA-Z]*i|--inplace)/,
  xxd: /\s-\w*r/,
  curl: /\s(?:-[a-zA-Z]*O|--remote-name)/,
};
const FORMATTER =
  /^(?:prettier|eslint|stylelint|oxlint|markdownlint(?:-cli2?)?|textlint|yamllint|codespell|rubocop|tslint|biome|gofmt|goimports|shfmt)$/;
const FORMATS =
  /\s(?:-w|-i|-a|-A|-o|--write(?:-changes)?|--fix\S*|--in-place|--output\S*|--apply\S*|--auto-?correct\S*|migrate|init)(?=[\s=]|$)/;

const PACKAGES = /^(?:view|info|ls|list|outdated|why|whoami|search|ping|root|bin|explain)\b/;
const CONTAINERS =
  /^(?:ps|images|logs|inspect|info|version|stats|top|port|pull|push|login|logout|tag|stop|kill|rmi?|(?:network|volume|image|container)\s+(?:ls|list|inspect|rm|prune)|compose\s+(?:.*\s)?(?:ps|logs|ls|top|images|down|stop|config))(?=\s|$)/;
const INSTALLED = /^(?:list|show|freeze|check)\b/;
const SETS_UP = /^\S*(?:activate|\.\w*rc|profile|\.env[\w.]*|nvm\.sh)(?=\s|$)/;

/** Of these only some commands look. */
const LOOK_WITH: Readonly<Record<string, RegExp>> = {
  git: /^(?:status|log|diff|show|blame|branch|remote|rev-parse|rev-list|ls-files|ls-tree|ls-remote|merge-base|describe|shortlog|reflog|cat-file|check-ignore|grep|tag|config|add|commit|push|fetch|checkout\s+-b|switch\s+-c|stash\s+(?:list|show)|worktree\s+list|archive(?!.*\s(?:-o|--output)))(?=\s|$)/,
  gh: /^(?:(?:pr|issue|run|release|workflow|label|gist|repo|secret|variable|cache)\s+(?:list|view|status|checks|diff|create|comment|edit|close|reopen|ready|review|watch|run|rerun|cancel|delete|set|upload)|api|search|status|auth|browse)(?=\s|$)(?!.*\s--(?:clone|checkout)\b)/,
  docker: CONTAINERS,
  podman: CONTAINERS,
  kubectl: /^(?!(?:cp|exec|run|debug|plugin)\b)[a-z]/,
  npm: PACKAGES,
  pnpm: PACKAGES,
  yarn: PACKAGES,
  pip: INSTALLED,
  pip3: INSTALLED,
  brew: /^(?:list|info|search|outdated|services)\b/,
  go: /^(?:list|version|env|doc)\b/,
  cargo: /^(?:tree|metadata|search)\b/,
  command: /^-[vV]\b/,
  source: SETS_UP,
  '.': SETS_UP,
};

/** `aws s3 ls`, `gcloud auth list`: what a program is asked for in this way, it tells. `changeset version` writes. */
const ASKS =
  /^(?:[a-z][\w-]*\s+){0,2}(?:list|ls|status|show|describe|logs?|info|whoami|help|search|view|inspect|doctor|devices)(?=\s|$)/;

/** Options of `git` before its command. */
const FOR_GIT = /^(?:(?:-[Cc]|--git-dir|--work-tree)\s+\S+\s+|-\S+\s+)+/;
const TELLS_ITS_VERSION =
  /^(?:node|npm|pnpm|yarn|bun|deno|python[\d.]*|ruby|perl|php|java|tsc|git|docker|make|cargo|rustc)$/;

/**
 * Whether a step of a command changes no file of the project, by its words. `step` begins with its
 * program and has quoted texts blank, `whole` has them. A file it prints into is not looked at here.
 */
export function onlyLooks(step: string, whole = step): boolean {
  const [, program = '', rest = ''] = /^(\S+)\s*([\s\S]*)$/.exec(step.trim()) ?? [];
  if (/^(?:(?:[\w:-]+\s+){0,2}--help|--?version)$/.test(rest.trim())) return true;
  if (/^-[vVh]$/.test(rest.trim()) && TELLS_ITS_VERSION.test(program)) return true;
  if (LOOK.has(program)) return true;
  if (FORMATTER.test(program)) return !FORMATS.test(` ${rest}`);
  const unless = Object.hasOwn(LOOK_UNLESS, program) ? LOOK_UNLESS[program] : undefined;
  if (unless) return !unless.test(program === 'awk' ? whole : ` ${rest}`);
  const only = Object.hasOwn(LOOK_WITH, program) ? LOOK_WITH[program] : undefined;
  return only?.test(program === 'git' ? rest.replace(FOR_GIT, '') : rest) ?? ASKS.test(rest);
}

const SCRIPT_IN_WORDS =
  /^(python[\d.]*|node|bun|deno)\s+(?:-\S+\s+)*?(?:-\w*[cep]|--eval|--print|-|eval|<<)(?=[\s'"<$]|$)/;
/**
 * Ways a script has to change files that its own names do not show: it starts another program, runs
 * a file of the project, or leaves the writing to a library.
 */
const MORE_THAN_ITS_NAMES =
  /\b(?:subprocess|child_process|execa|popen\w*|spawn\w*|exec(?:File)?Sync|execv\w*|runpy|importlib|\w+Sync\.exec)\b|\bos\.(?:system|exec|spawn|mkdir|makedirs|rmdir|truncate|link|symlink)|\bsystem\s*\(|\b(?:Deno|Bun)\.|\b(?:require|import)\s*\(\s*['"`]\.|\bfrom\s+['"`]\.|\b(?:cp|symlink|truncate|link|write)Sync\b|\bfs(?:\.promises)?\.(?:cp|write|truncate|symlink)\b|\.(?:save|savefig|dump|extract|extractall|touch|to_\w+)\s*\(/i;
const PYTHON_ONLY_READS_WITH =
  /^(?:__future__|argparse|ast|base64|bisect|bs4|collections|configparser|copy|csv|dataclasses|datetime|decimal|difflib|email|enum|fractions|functools|glob|hashlib|heapq|html|http|inspect|io|itertools|json|markdown|math|operator|os|pathlib|platform|pprint|random|re|requests|socket|ssl|statistics|string|struct|sys|textwrap|time|tomllib|traceback|typing|unicodedata|urllib|xml|yaml|zlib)$/;

/** Whether a step is a script in the words of the command, whose text says that it only reads. */
export function scriptOnlyReads(whole: string): boolean {
  const text = whole.trim();
  const language = SCRIPT_IN_WORDS.exec(text)?.[1];
  if (language === undefined || MORE_THAN_ITS_NAMES.test(text)) return false;
  // A text that is not all there.
  if (/<</.test(text) && !/\n/.test(text)) return false;
  if (!language.startsWith('python')) return true;
  // What a module of the project does is not in these words.
  return [...text.matchAll(/(?:^|[\n;'"])[ \t]*(?:from|import)\s+([\w., ]+)/g)].every(
    ([line, names = '']) =>
      (/\bfrom\s/.test(line) ? [names] : names.split(',')).every((name) =>
        PYTHON_ONLY_READS_WITH.test(/^\s*(\w*)/.exec(name)?.[1] ?? ''),
      ),
  );
}
