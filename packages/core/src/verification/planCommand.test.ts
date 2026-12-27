// biome-ignore-all lint/suspicious/noTemplateCurlyInString: variables of the shell are the subject.
import { describe, expect, it } from 'vitest';
import { everyForm, makeCommands } from '../testing/shell/shellCommands.ts';
import { mayCheck } from './checkTable.ts';
import { complaintsIn } from './complaints.ts';
import { type CommandPlan, type Plan, planCommand, type Status, type Step } from './planCommand.ts';

const ROOT = '/work/shop';

const planOf = (command: string, ...said: string[]) =>
  planCommand(command, ROOT, complaintsIn(said));

function nameOf(status: Status): string {
  if (typeof status === 'string') return status;
  if ('kept' in status) return `kept ${status.kept}`;
  return `of ${status.of}${status.mayBeEmpty ? ' or nothing' : ''}`;
}

function drawStep(step: Step): string {
  const { ends, check, id, keeps, asks, waits, says, shows, loud, tells, by } = step;
  return [
    check === undefined ? { any: '?', ok: 'ok', bad: 'bad' }[ends] : `#${check}`,
    id && `as ${id}`,
    keeps && `keeps ${nameOf(keeps)}`,
    asks && `asks ${nameOf(asks.status)} ${asks.zero ? '= 0' : '> 0'}`,
    waits && 'waits',
    says && `"${says.line}"${says.behind ? ' some time' : ''}`,
    says?.status && nameOf(says.status),
    shows && `shows #${shows.join(' #')}`,
    loud && `or ${loud} complains`,
    tells && `may show a ${tells === 'text' ? 'text' : 'result'}`,
    tells && `of ${by}`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** A plan as one line. `#0` is the first check, `!` a step at which `set -e` ends the shell. */
function draw(plan: Plan): string {
  switch (plan.is) {
    case 'step':
      return drawStep(plan);
    case 'leave':
      return `${plan.how} ${plan.number ?? (typeof plan.code === 'string' ? plan.code : nameOf(plan.code))}`;
    case 'list':
      return plan.items
        .map(({ plan: one, joint, stops }, i) => {
          const text = one.is === 'list' ? `{ ${draw(one)} }` : draw(one);
          const isLast = i === plan.items.length - 1 && joint !== '&';
          return `${text}${stops ? '!' : ''}${isLast ? '' : ` ${joint}`}`;
        })
        .join(' ');
    case 'pipe':
      return `[ ${plan.parts.map(draw).join(' | ')} ]${plan.anyFails ? ' any' : ''}`;
    case 'shell':
      return `( ${draw(plan.body)} )${plan.loose ? ' or as a trap says' : ''}`;
    case 'call':
      return `call ${draw(plan.body)}`;
    case 'not':
      return `not ${draw(plan.body)}`;
    case 'if':
      return [
        ...plan.arms.map(({ test, body }) => `if ${draw(test)} then ${draw(body)}`),
        ...(plan.other ? [draw(plan.other)] : []),
      ].join(' else ');
    case 'loop': {
      const test = plan.test ? `${plan.until ? 'until' : 'while'} ${draw(plan.test)} do ` : '';
      return `loop${plan.once ? ' once' : ''} ${test}${draw(plan.body)}`;
    }
    case 'case':
      return `case${plan.all ? ' all' : ''} ${plan.arms.map(draw).join(' | ')}`;
  }
}

const drawn = (command: string, ...said: string[]) => draw(planOf(command, ...said).body);

describe('the steps of a command', () => {
  it.each([
    ['npm test || echo FAILED; git status', '#0 || ok "FAILED" ; ? or git complains'],
    ['npm test && npx eslint .', '#0 && #1'],
    ['npm test & npx eslint .; wait', '#0 & #1 ; ok waits'],
    ['! npm test', 'not #0'],
    ['(npm test; npx eslint .) && ls', '( #0 ; #1 ) && ? or ls complains'],
    ['{ npm test; npx eslint .; }; ls', '{ #0 ; #1 } ; ? or ls complains'],
    ['npm test | tail -5', '[ #0 | ? or tail complains ]'],
    ['set -o pipefail; npm test | cat', 'ok ; [ #0 | ? or cat complains ] any'],
    // `head` ends what prints to it without a word, and `sort` reads to the end.
    ['set -o pipefail; ls | sort', 'ok ; [ ? or ls complains | ? or sort complains ] any'],
    ['set -o pipefail; ls | head -3', 'ok ; [ ? | ? or head complains ] any'],
    [
      'set -o pipefail; { ls | sort; } | head -3',
      'ok ; [ [ ? | ? ] any | ? or head complains ] any',
    ],
    ['if npm test; then echo GOOD; else echo BAD; fi', 'if #0 then ok "GOOD" else ok "BAD"'],
    [
      'if npm test; then true; elif npx eslint .; then false; fi',
      'if #0 then ok else if #1 then bad',
    ],
    ['for i in 1 2 3; do npm test; done', 'loop once #0'],
    ['for i in $(seq 1 3); do npm test; done', '( ? ) ; loop once #0'],
    ['for f in $FILES; do npm test -- $f; done', 'loop #0'],
    // What gives a block its words runs before it.
    ['for f in $(npx eslint . -f unix); do npm test; done', '( #0 ) ; loop #1'],
    ['case $(npm test) in *ok*) ls ;; esac', '( #0 ) ; case ? or ls complains'],
    ['while npm test; do :; done', 'loop while #0 do ok'],
    ['until npm test; do :; done', 'loop until #0 do ok'],
    ['for i in 1 2; do npm test && break; done', 'loop once #0 && break ok'],
    ['case $1 in a) npm test ;; b) npx eslint . ;; esac', 'case #0 | #1'],
    ['case $1 in a) npm test ;; *) npx eslint . ;; esac', 'case all #0 | #1'],
    // Each call of a function is a run of its own.
    ['t() { npm test; }; t; t', 'ok ; call #0 ; call #1'],
    ['t() { npm test; }', 'ok'],
    // A shell runs a text.
    ['eval "npm test"', '#0'],
    ["bash -c 'npm test; npx eslint .'", '( #0 ; #1 )'],
    ["bash <<'E'\nnpm test\nE\n", '( #0 )'],
    ['bash <<E\nnpm test\nE\n', '( #0 )'],
    ["cat > t.sh <<'E'\nnpm test\nE\nsh t.sh", '? or cat complains ; ( #0 )'],
    ["cat > t.sh <<'E'\nnpm test\nE\n./t.sh", '? or cat complains ; ( #0 )'],
    ["cat > t.sh <<'E'\nnpm test\nexit $?\nE\nsh t.sh", '? or cat complains ; ( #0 ; exit last )'],
    [
      'cat > t.sh <<< "npm test"; cat >> t.sh <<< "npx eslint ."; sh t.sh',
      '? or cat complains ; ? or cat complains ; ( #0 ; #1 )',
    ],
    [
      "cat > t.sh <<'E'\nnpm test\nE\ncat >> t.sh <<'E'\nnpx eslint .\nE\nsh t.sh",
      '? or cat complains ; ? or cat complains ; ( #0 ; #1 )',
    ],
    // What `exec` starts takes the place of the shell. With a file alone it starts nothing.
    ['exec npm test; ls', '{ #0 ; exit last } ; ? or ls complains'],
    ['exec 2> a.log; npm test', '? ; #0'],
    ['timeout 60 npm test', '#0'],
    // What stands in `$( )` runs first, and an assignment ends as it does.
    ['out=$(npm test)', '( #0 )'],
    ['ls; echo "$(npm test)"', '? or ls complains ; { ( #0 ) ; ok }'],
    ['npm test; exit 3', '#0 ; exit 3'],
    ['npm test || exit', '#0 || exit last'],
    ["trap 'rm -f a.txt' EXIT; npm test", '{ ? or rm complains & ok } ; #0'],
    ["trap 'exit 0' EXIT; npm test", '( { exit 0 & ok } ; #0 ) or as a trap says'],
    ['trap - EXIT; npm test', 'ok ; #0'],
  ])('%j', (command, plan) => {
    expect(drawn(command)).toBe(plan);
    expect(planOf(command).damaged).toBe(false);
  });

  it('is damaged where nobody can say what the shell reads', () => {
    for (const command of [
      'npm test "',
      'bash -c "$SETUP; npm test"',
      'bash <<E\n$SETUP\nnpm test\nE\n',
      'cat > t.sh <<E\nnpm test\nexit $?\nE\nsh t.sh',
      // Its next round runs another text.
      'cat > t.sh <<E\nnpm test\nE\nfor i in 1 2; do sh t.sh; echo "npx eslint ." > t.sh; done',
      `${'true; '.repeat(2100)}npm test`,
      `npm test${' | cat'.repeat(2100)}`,
    ])
      expect(planOf(command)).toMatchObject({ damaged: true });
  });

  it.each([
    "echo 'npx eslint .' > t.sh",
    "sed -i '' 's/a/b/' t.sh",
    "perl -pi -e 's/a/b/' t.sh",
    "printf 'npx eslint .' > t.sh",
    ': > t.sh',
    '> t.sh',
    'mv other.sh t.sh',
    'cp other.sh t.sh',
    'echo "npx eslint ." > $FILE',
    'python3 -c \'import sys; open(sys.argv[1], "w").write("")\' t.sh',
    'git checkout t.sh',
    'rm t.sh',
    'echo "npx eslint ." >> t.sh',
    '[ -f a ] && rm t.sh',
    'for i in 1 2; do rm t.sh; done',
  ])('does not know a script which the command may have changed: %s', (change) => {
    const write = "cat > t.sh <<'E'\nnpm test\nE\n";
    expect(planOf(`${write}sh t.sh`).checks).toHaveLength(1);
    expect(planOf(`${write}${change}\nsh t.sh`).checks).toEqual([]);
  });

  it('does not know a script in a folder that went away', () => {
    const write = "mkdir out; cat > out/t.sh <<'E'\nnpm test\nE\n";
    expect(planOf(`${write}sh out/t.sh`).checks).toHaveLength(1);
    expect(planOf(`${write}rm -r out\nsh out/t.sh`).checks).toEqual([]);
  });

  it('does not know a script which the command may not have written', () => {
    const text = "<<'E'\nnpm test\nE\n";
    // `grep` leaves some of it out.
    for (const write of [`[ -f t.sh ] || cat > t.sh ${text}`, `grep -v lint > t.sh ${text}`])
      expect(planOf(`${write}sh t.sh`).checks, write).toEqual([]);
    expect(planOf(`tee t.sh ${text}sh t.sh`).checks).toHaveLength(1);
    expect(planOf(`cat - > t.sh ${text}sh t.sh`).checks).toHaveLength(1);
    // Its text comes from another program, or a part of it stood in the file before.
    for (const write of [
      `cat > t.sh ${text}./gen | tee -a t.sh\n`,
      `cat >> t.sh ${text}`,
      `cat a.sh - > t.sh ${text}`,
    ])
      expect(drawn(`${write}sh t.sh`), write).toMatch(/; \? may show a result of sh$/);
    // Nobody knows when a step writes that runs beside the others.
    expect(planOf("cat > t.sh <<'E' &\nnpm test\nE\nsh t.sh").checks).toEqual([]);
  });

  it('is a program that nobody knows where all of the text is a value', () => {
    expect(planOf('eval "$X"; npm test')).toMatchObject({ damaged: false, checks: [{}] });
    expect(drawn('eval "$X"; npm test')).toBe('? may show a result of eval ; #0');
    expect(planOf('bash -c "$X"; npm test')).toMatchObject({ damaged: false, checks: [{}] });
  });

  it('is no script of the shell where its first line names another program', () => {
    const text = '#!/usr/bin/env python3\nnpm test\nE\n./t.py';
    expect(planOf(`cat > t.py <<'E'\n${text}`).checks).toEqual([]);
  });

  it('ends for functions that call themselves', () => {
    expect(planOf('t() { t; npm test; t; }; t').damaged).toBe(true);
  });
});

describe('the end of one part that another one asks for', () => {
  it.each([
    ['npm test; echo "exit $?"', '#0 ; ok "exit (\\d*)" last'],
    ['npm test; echo $?', '#0 ; ok "(\\d+)" last'],
    ["npm test; printf 'exit %d\\n' $?", '#0 ; ok "exit (\\d*)" last'],
    [
      'npm test; code=$?; ls; echo "exit $code"',
      '#0 ; ok as 1 keeps last ; ? or ls complains ; ok "exit (\\d*)" kept 1',
    ],
    [
      'npm test; code=$?; ls; exit $code',
      '#0 ; ok as 1 keeps last ; ? or ls complains ; exit kept 1',
    ],
    [
      't() { npm test; local c=$?; return $c; }; t',
      'ok ; call #0 ; ok as 1 keeps last ; return kept 1',
    ],
    ['npm test; [ $? -eq 0 ] && ls', '#0 ; ? asks last = 0 && ? or ls complains'],
    ['npm test; if [[ $? != 0 ]]; then false; fi', '#0 ; if ? asks last > 0 then bad'],
    ['npm test; [ $? -ge 0 ] && ls', '#0 ; ? && ? or ls complains'],
    // Bash has a name of its own for it and zsh another one, and counts from 1. A name that the shell
    // does not know leaves nothing.
    [
      'npm test | tail -5; echo "exit ${PIPESTATUS[0]}"',
      '[ #0 as 1 | ? or tail complains ] ; ok "exit (\\d*)" of 1 or nothing',
    ],
    ['npm test; echo "${pipestatus[1]}"', '#0 as 1 ; ok "(\\d+)" of 1 or nothing'],
    [
      'npm test | tail -5; exit ${PIPESTATUS[0]}',
      '[ #0 as 1 | ? or tail complains ] ; case all exit of 1 or nothing | exit last | exit ok',
    ],
    [
      "bash -c 'npm test | tail -5; exit ${PIPESTATUS[0]}'",
      '( [ #0 as 1 | ? or tail complains ] ; exit of 1 )',
    ],
    [
      "zsh -c 'npm test | tail -5; exit $pipestatus[1]'",
      '( [ #0 as 1 | ? or tail complains ] ; exit of 1 )',
    ],
    [
      "bash -c 'npm test | tail -5; exit $pipestatus[1]'",
      '( [ #0 | ? or tail complains ] ; exit any )',
    ],
    [
      "bash -c 'npm test | tail -5; [ ${PIPESTATUS[0]} -eq 0 ]'",
      '( [ #0 as 1 | ? or tail complains ] ; ? asks of 1 = 0 )',
    ],
    // `[ -eq 0 ]` is an error, and what stands in quotes is compared as 0.
    [
      'npm test | tail -5; [ ${PIPESTATUS[0]} -eq 0 ]',
      '[ #0 as 1 | ? or tail complains ] ; case all ? asks of 1 or nothing = 0 | bad',
    ],
    ['npm test | tail -5; [ "${PIPESTATUS[0]}" -eq 0 ]', '[ #0 as 1 | ? or tail complains ] ; ?'],
    // Behind `$( )` it is the status of what ran in there, and before it the one of the step before.
    [
      'npm test; echo "exit $? at $(date)"',
      '#0 as 1 ; { ( ? or date complains ) ; ok "exit (\\d*) at .*?" of 1 }',
    ],
    ['npm test; echo "$(date) exit $?"', '#0 ; { ( ? or date complains ) ; ok ".*? exit .*?" }'],
    // Each round has one of its own.
    [
      'for t in a b; do npm test; c=$?; done; exit $c',
      'loop once #0 ; ok as 1 keeps last ; exit any',
    ],
    ['npm test; c=$?; c=1; exit $c', '#0 ; ok as 1 keeps last ; ok ; exit any'],
  ])('%s', (command, plan) => {
    expect(drawn(command)).toBe(plan);
  });

  it('is handed on where the shell ends with it', () => {
    expect(planOf('npm test; code=$?; ls; exit $code').handed).toEqual([1]);
    expect(planOf('npm test | tail -5; exit ${PIPESTATUS[0]}').handed).toEqual([1]);
    expect(planOf('npm test; exit $?').handed).toEqual([]);
    expect(planOf('npm test; code=$?; ls; [ $code -eq 0 ]').asked).toEqual([1]);
    expect(planOf('for i in 1 2; do npm test; c=$?; [ $c -eq 0 ]; done').asked).toEqual([]);
  });
});

describe('the steps at which `set -e` ends the shell', () => {
  it.each([
    ['set -e; npm test; npx eslint .', 'ok! ; #0! ; #1!'],
    ['set -euo pipefail\nnpm test | cat', 'ok! ; [ #0 | ? or cat complains ] any!'],
    ['set -e; set +e; npm test', 'ok! ; ok ; #0'],
    ['set -e; npm test || true; npx eslint .', 'ok! ; #0 || ok! ; #1!'],
    ['set -e; if npm test; then ls; fi', 'ok! ; if #0 then ? or ls complains!'],
    ['set -e; ! npm test; ls', 'ok! ; not #0 ; ? or ls complains!'],
    ['set -e; { npm test; }; (npx eslint .)', 'ok! ; { #0! } ; ( #1! )!'],
    ['set -e; npm test & wait', 'ok! ; #0 & ok waits!'],
    ['set -e; t() { npm test; }; t; t || true', 'ok! ; ok ; call #0!! ; call #1 || ok!'],
    ['(set -e; npm test); npx eslint .', '( ok! ; #0! ) ; #1'],
    ...['-ec', '-e -c', '-o errexit -c', '-xeuo pipefail -c'].map((options): [string, string] => [
      `bash ${options} 'npm test; ls'`,
      '( #0! ; ? or ls complains! )',
    ]),
    ["bash -e <<'E'\nnpm test\nE\n", '( #0! )'],
    ["cat > t.sh <<'E'\nnpm test\nE\nsh -ex t.sh", '? or cat complains ; ( #0! )'],
    ["cat > t.sh <<'E'\n#!/bin/bash -e\nnpm test\nE\n./t.sh", '? or cat complains ; ( #0! )'],
    // Whoever starts the script reads the first line. For `sh` it is a remark.
    ["cat > t.sh <<'E'\n#!/bin/bash -e\nnpm test\nE\nsh t.sh", '? or cat complains ; ( #0 )'],
    // Only zsh takes it along into `$( )`.
    ['set -e; x=$(npm test; ls)', 'ok! ; ( #0 ; ? or ls complains )!'],
    ['true && set -e; npm test', 'ok && ok! ; #0!'],
    ['[ -n "$CI" ] && set -e; npm test', '? && ok ; #0'],
  ])('%s', (command, plan) => {
    expect(drawn(command)).toBe(plan);
  });
});

describe('the folder in which a check runs', () => {
  const NOBODY_KNOWS = null;

  it.each<[command: string, folders: Array<string | null>]>([
    ['npm test', ['']],
    ['cd api && npm test', ['/api']],
    ['(cd api && go test ./...) && (cd web && npm test)', ['/api', '/web']],
    ['(cd api && npm test); npx eslint .', ['/api', '']],
    ['cd api; npm test; cd ..; npx eslint .', ['/api', '']],
    ['cd api && npm test; cd - && npx eslint .', ['/api', '']],
    ['pushd api && npm test; popd; npx eslint .', ['/api', NOBODY_KNOWS]],
    ['cd api; pushd; npm test', [NOBODY_KNOWS]],
    ['! cd api 2>/dev/null; npm test', [NOBODY_KNOWS]],
    ['! cd api 2>/dev/null && npm test', ['']],
    // It moves the shell too. With `command` zsh starts a program that moves only itself.
    ['builtin cd api && npm test', ['/api']],
    ["bash -c 'command cd api && npm test'", ['/api']],
    ['command cd api && npm test', [NOBODY_KNOWS]],
    ['command -v bun; npm test', ['']],
    ['cd api & npm test', ['']],
    ['t() { cd api; }; t; npm test', ['/api']],
    ["bash -c 'cd api && npm test'; npx eslint .", ['/api', '']],
    // The session may have begun in a folder of the repository.
    ['cd "$(git rev-parse --show-toplevel)" && npm test', [NOBODY_KNOWS]],
    ['cd $(git rev-parse --show-toplevel)/web && npm test', [NOBODY_KNOWS]],
    ['npm --prefix api test', ['/api']],
    // What the command itself says of a variable.
    ['A=api; cd $A && npm test', ['/api']],
    ['A=api B=$A/v2; cd "$B" && npm test', ['/api/v2']],
    ['A=api; A=$(pick); cd $A && npm test', [NOBODY_KNOWS]],
    ['A=a; A+=pi; cd $A && npm test', [NOBODY_KNOWS]],
    ["A=api; bash -c 'cd $A && npm test'", [NOBODY_KNOWS]],
    // Zsh runs the last part of a pipe itself, and bash in a shell of its own.
    ['A=api; cat a.txt | read -r A; cd $A && npm test', [NOBODY_KNOWS]],
    ['A=api; cd web | cat; cd $A && npm test', ['/api']],
    ['true | cd web; npm test', [NOBODY_KNOWS]],
    ['cd $1 && npm test', [NOBODY_KNOWS]],
    // `cd` complains when it fails, and nobody would hear that here.
    ['cd api 2>/dev/null; npm test', [NOBODY_KNOWS]],
    ['cd api 2>/dev/null || true; npm test', [NOBODY_KNOWS]],
    ['cd api 2>/dev/null || exit 1; npm test', ['/api']],
    ['cd api 2>/dev/null && npm test; npx eslint .', ['/api', NOBODY_KNOWS]],
    // Whether it came there depends on a step that may have failed.
    ['npm run build && cd api; npm test', ['', NOBODY_KNOWS]],
    ['npm run build && cd api && npm test', ['', '/api']],
    ['mkdir -p api && cd api; npm test', ['/api']],
    ['cd api || cd web; npm test', ['/api']],
    ['cd api || { echo "no api"; exit 1; }; npm test', ['/api']],
    ['[ -d api ] && cd api || npm test; npx eslint .', ['', NOBODY_KNOWS]],
    ['if [ -d api ]; then cd api; fi; npm test', [NOBODY_KNOWS]],
    ['if cd api; then npm test; fi', ['/api']],
    ['case $1 in a) cd api ;; esac; npm test', [NOBODY_KNOWS]],
    ['case $1 in a) cd api ;; b) npm test ;; esac', ['']],
    ['for p in api web; do (cd $p && npm test); done; npx eslint .', [NOBODY_KNOWS, '']],
    ['for i in 1 2; do cd api; npm test; cd ..; done; npx eslint .', ['/api', '']],
    ['for i in 1 2; do cd api; npm test; done', [NOBODY_KNOWS]],
  ])('%s', (command, folders) => {
    const found = planOf(command).checks.map(({ folder }) => folder);
    expect(found).toEqual(folders.map((folder) => (folder === null ? null : ROOT + folder)));
  });

  it('is not known behind a step that may be the one which found no folder', () => {
    const others = 'for d in web api; do (cd $d && npm test); done';
    const line = '(eval):cd:1: no such file or directory: api';
    const foldersOf = (command: string) =>
      planOf(`${command}; ${others}`, line).checks.map(({ folder }) => folder);
    expect(foldersOf('cd api; npm test')).toEqual([null, null]);
    expect(foldersOf('cd api && npm test')).toEqual([`${ROOT}/api`, null]);
    // The steps of a text are not among those that the complaint is held against, so nobody knows
    // whether one of them complained as well, even where the complaint belongs to another step.
    for (const command of [
      "bash -c 'cd api; npm test'",
      "eval 'cd api; npm test'",
      "bash -c 'cd api; npm test'; cd api",
      "bash -c 'cd api; npm test'; d=api; cd $d",
    ])
      expect(planOf(command, line).checks).toMatchObject([{ folder: null }]);
    // Something that a test started found no folder.
    expect(planOf('cd web; npm test', line).checks).toMatchObject([{ folder: `${ROOT}/web` }]);
  });

  it('is not known where nobody knows the folder of the session', () => {
    const command = 'npm test; cd api; npm test; cd /a; npm test';
    for (const { checks } of [planCommand(command), planCommand(command, '')]) {
      const [here, there, elsewhere] = checks;
      expect(here).not.toHaveProperty('folder');
      expect(there?.folder).toBeNull();
      expect(elsewhere?.folder).toBe('/a');
    }
  });
});

/** How much of each check is shown, and by which programs. `+`: others print into it too. */
const shownIn = (command: string) =>
  planOf(command).checks.map(({ shown, through = [] }) =>
    [
      shown,
      through.map(
        ({ program, words, alone }) => [program, ...words].join(' ') + (alone ? '' : ' +'),
      ),
    ]
      .flat()
      .join(' | '),
  );

describe('what of a check is shown', () => {
  it.each([
    ['npx vitest run', 'all'],
    ['npx vitest run 2>&1', 'all'],
    ['npx vitest run 2>/dev/null', 'cut'],
    ['npx vitest run 2>&-', 'cut'],
    ['npx vitest run >&-', 'none'],
    ['npx vitest run > /dev/null', 'none'],
    ['npx vitest run &> /dev/null', 'none'],
    // Jest prints its result where others complain.
    ['npx jest > /dev/null', 'all'],
    ['npx jest 2>/dev/null', 'none'],
    ['npx jest | tail -5', 'all'],
    ['npx jest 2>&1 | tail -5', 'cut | tail -5'],
    ['npx jest |& tail -5', 'cut | tail -5'],
    // Nobody knows what a script runs.
    ['npm test > /dev/null', 'cut'],
    ['npm test > /dev/null 2>&1', 'none'],
    // In a pipe.
    ['npx vitest run | tail -5', 'cut | tail -5'],
    ['npx vitest run | cat', 'all | cat'],
    ['npx vitest run | tee out.log', 'all | tee out.log'],
    ['npx vitest run > >(tee out.log) 2>&1', 'all | tee out.log'],
    ['npx vitest run &> >(tee out.log | tail -5)', 'cut | tee out.log | tail -5'],
    ['npx vitest run > >(tail -5 > out.log) 2>&1', 'none'],
    ['npx vitest run > out.log 2> >(tee errors.log)', 'none'],
    ['npx jest 2> >(tail -5)', 'cut | tail -5'],
    ['npx vitest run | tee out.log | tail -3', 'cut | tee out.log | tail -3'],
    ['(npx vitest run; ls) | tail -5', 'cut | tail -5 +'],
    ['npx vitest run | grep -q passed', 'none | grep -q passed'],
    ['npx vitest run | wc -l', 'none | wc -l'],
    // Into a file, or a variable, that another step shows.
    ['npx vitest run > out.log', 'none'],
    ['npx vitest run > out.log; tail -5 out.log', 'cut | tail -5'],
    ['npx vitest run > a/out.log 2>&1; cat a/out.log | tail -5', 'cut | cat | tail -5'],
    ['npx vitest run > out.log || tail -5 < out.log', 'cut | tail -5'],
    ['npx vitest run | tee out.log >/dev/null; tail -5 out.log', 'cut | tail -5'],
    ['npx vitest run > $T/out.log; grep Tests "${T}/out.log"', 'cut | grep Tests'],
    ['npx vitest run > "$T"; tail -5 "$T"', 'cut | tail -5'],
    ['npx vitest run > "$T"; T=b.log; tail -5 "$T"', 'later'],
    ['npx vitest run > "$T"; tail -5 "$T"; rm "$T"', 'cut | tail -5'],
    ['{ npx vitest run; } > out.log 2>&1; tail -5 out.log', 'cut | tail -5'],
    ['npx vitest run > out.log; ls >> out.log; tail -5 out.log', 'cut | tail -5 +'],
    ['out=$(npx vitest run 2>&1); echo "$out" | tail -5', 'cut | cat | tail -5'],
    ['out=$(npx vitest run | tail -9); echo "$out"', 'cut | tail -9 | cat'],
    ['out=$(npx vitest run)', 'none'],
    // It is named again, and nobody knows whether that shows it.
    ['npx vitest run > out.log; node read.js out.log', 'later'],
    ['npx vitest run > out.log; grep -c passed out.log', 'later'],
    ['for i in 1 2; do npx vitest run > out.log; done; tail -5 out.log', 'later'],
    ['echo "$(npx vitest run)"', 'later'],
  ])('%s', (command, shown) => {
    expect(shownIn(command)).toEqual([shown]);
  });

  it.each<[command: string, ...shown: string[]]>([
    ['npx vitest run > a.log; npx eslint . > b.log; cat a.log; cat b.log', '0', '1'],
    // The step that shows them says in which order.
    ['npx vitest run > a.log; npx eslint . > b.log; cat b.log a.log', '1 #0'],
    ['a=$(npx vitest run); b=$(npx eslint .); echo "$b$a"', '1 #0'],
    ['npx vitest run > a.log; npx eslint . >> a.log; cat a.log', '0 #1'],
    // `grep` puts the name of the file before each line then.
    ['npx vitest run > a.log; npx eslint . > b.log; grep x b.log a.log'],
    // The second value takes the place of the first one, which nobody saw.
    ['a=$(npx vitest run a); a=$(npx vitest run b); echo "$a"', '1'],
    ['npx vitest run | tee a.log; cat a.log'],
  ])('by which step: %s', (command, ...shown) => {
    const found = [...drawn(command).matchAll(/shows #(\d(?: #\d)*)/g)].map(([, one]) => one);
    expect(found).toEqual(shown);
  });
});

const isStep = (plan: Plan): plan is Step => plan.is === 'step';
/** The steps of a plan that is a list. */
const stepsIn = ({ body }: CommandPlan): Step[] =>
  (body.is === 'list' ? body.items.map(({ plan }) => plan) : [body]).filter(isStep);

describe('a line that the command prints itself', () => {
  it.each([
    ['echo DONE', 'DONE'],
    ['echo "a.b (c)"', 'a\\.b \\(c\\)'],
    ['echo "got $X"', 'got .*?'],
    ["printf 'a\\n'", 'a'],
    ['echo a > b.txt', undefined],
    // No line of its own, or another one than what stands there.
    ['echo $X', undefined],
    ['echo -n a', undefined],
    ["printf 'a'", undefined],
    ['echo "a\\tb"', undefined],
    ['echo {a,b}', undefined],
    ["echo 'a\nb'", undefined],
    ['npm test; echo "$? $?"', undefined],
    ['echo "a [contents suppressed: sensitive file or credential dump]"', undefined],
    [`echo ${'a'.repeat(600)}`, undefined],
  ])('%j', (command, line) => {
    expect(stepsIn(planOf(command)).at(-1)?.says?.line).toBe(line);
  });

  it('knows how much of it is shown, and when nobody can tell when it stands there', () => {
    const { body } = planOf('echo a | tail -1; echo b & ls');
    expect(body).toMatchObject({
      items: [
        { plan: { parts: [{ says: { line: 'a', shown: 'cut' } }, {}] } },
        { plan: { says: { line: 'b', shown: 'all', behind: true } } },
        {},
      ],
    });
  });
});

describe('the line with which a package manager begins a script', () => {
  const headerOf = (command: string) => stepsIn(planOf(command)).at(-1)?.begins;

  it('is known in each of its forms', () => {
    const form = new RegExp(`^${headerOf('npm test')?.line}$`);
    for (const line of [
      '> shop@1.0.0 test',
      '> test',
      '> shop@ test /work/shop',
      '> @a/shop@1.0.0-rc.1 pretest',
    ])
      expect(line).toMatch(form);
    for (const line of ['> shop@1.0.0 test:unit', '> vitest run', 'test', '> shop@1.0.0 build'])
      expect(line).not.toMatch(form);
  });

  it('is looked for in a time that grows with the line', () => {
    const form = new RegExp(`^${headerOf('npm test')?.line}$`);
    const timeFor = (count: number) => {
      const line = `> ${'@'.repeat(count)}`;
      const from = process.cpuUsage();
      for (let i = 0; i < 20; i += 1) form.test(line);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    timeFor(1000);
    const pairs = Array.from({ length: 9 }, () => timeFor(8000) / timeFor(2000));
    expect(pairs.sort((a, b) => a - b)[4]).toBeLessThan(8);
  });

  it.each([
    'npm run gen',
    'npm run-script gen',
    'pnpm run gen',
    'pnpm lint',
    'npm --prefix web run gen',
    'CI=1 npm run gen',
  ])('begins: %s', (command) => {
    expect(headerOf(command)).toBeDefined();
  });

  it.each([
    'npx vitest run',
    'yarn test',
    'npm install',
    'npm test -s',
    'npm --silent test',
    'npm run gen > /dev/null',
  ])('none: %s', (command) => {
    expect(headerOf(command)).toBeUndefined();
  });

  it('tells which scripts ran before it, when no other one can have', () => {
    const [gen = '', test = ''] = ['npm run gen', 'npm test'].map((one) => headerOf(one)?.line);
    expect(headerOf('npm test')?.behind).toEqual([]);
    expect(headerOf('ls && npx eslint . && npm test')?.behind).toEqual([]);
    expect(headerOf('npm run gen; npm test; npm run gen; npm run lint')?.behind).toEqual([
      gen,
      test,
    ]);
    for (const other of ['make gen', 'yarn gen', 'node gen.js', 'git commit -m a', './gen.sh'])
      expect(headerOf(`${other} && npm test`)).not.toHaveProperty('behind');
  });
});

describe('a step that may show a result of nobody', () => {
  /** The programs of such steps, each with what it may show. */
  const tellersIn = (command: string) =>
    [...JSON.stringify(planOf(command)).matchAll(/"tells":"(\w+)","by":"([^"]+)"/g)].map(
      ([, tells, by]) => `${by}: ${tells}`,
    );

  it.each([
    ['git log -1; npm test', ['git: text']],
    ['node gen.js; npm test', ['node: program']],
    ['node gen.js > /dev/null; npm test', []],
    ['echo "$(git log -1)"; npm test', ['git: text']],
    // What went into a variable is told by the step that shows it.
    ['a=$(git log -1); npm test; echo "$a"', ['echo: text']],
    ['a=$(cat a.md; echo $(date)); npm test; echo "$a"', ['echo: text']],
    ['git log | while read -r a; do echo "$a"; done; npm test', ['git: text', 'echo: text']],
    ['a=$(git log -1); npm test; a=b; echo "$a"', []],
    // The same holds for a file.
    ["cat > a.test.js <<'E'\ntest()\nE\nnpx vitest run a.test.js", []],
    ['git diff > a.patch; npm test; cat a.patch', ['cat: text']],
    // But where a check prints there too, nobody can tell the two apart.
    ['npm test > out.log; tail out.log', []],
    ['git log -1 > out.log; npm test >> out.log; tail out.log', ['git: text']],
    ['a=$(git log -1; npm test); echo "$a"', ['git: text', 'echo: text']],
  ])('%j', (command, tellers) => {
    expect(tellersIn(command)).toEqual(tellers);
  });

  it('tells which programs let only a part of it through', () => {
    const { body } = planOf('git log | grep -v wip | tail -4; git show; npm test');
    const through = [
      { program: 'grep', words: ['-v', 'wip'], alone: true },
      { program: 'tail', words: ['-4'], alone: true },
    ];
    expect(body).toMatchObject({ items: [{ plan: { parts: [{ through }, {}, {}] } }, {}, {}] });
    expect(stepsIn({ ...planOf(''), body })[0]).not.toHaveProperty('through');
  });
});

describe('what a command changes', () => {
  /** Each work as `late a.log, a program? (commit)`. */
  const worksOf = (command: string, ...said: string[]) =>
    planOf(command, ...said).works.map(({ files, unread, git, late }) =>
      [
        late && 'late',
        ...files.map(({ path }) => path.replace(`${ROOT}/`, '')),
        ...unread.map(({ what }) => `${what}?`),
        git && JSON.stringify(git),
      ]
        .filter(Boolean)
        .join(' '),
    );

  it.each([
    ['rm a.ts; npm test; touch b.ts', ['a.ts', 'b.ts']],
    ['npm test > out.log', ['late out.log']],
    ['cd api && rm a.ts', ['api/a.ts']],
    ['t() { rm a.ts; }; t > out.log', ['a.ts', 'out.log']],
    ['{ npm test; rm a.ts; } > out.log', ['a.ts', 'out.log']],
    // The shell opened the file before it went anywhere.
    ['{ cd api && rm a.ts; } > out.log', ['api/a.ts', 'out.log']],
    ['for f in $(node gen.js); do npm test; done', ['gen.js?']],
    ["bash -c 'rm a.ts'", ['a.ts']],
    ['node gen.js && npm test', ['gen.js?']],
    ['npm test; git status', []],
  ])('%s', (command, works) => {
    expect(worksOf(command)).toEqual(works);
  });

  it('is a commit, or a push', () => {
    const { works, body } = planOf('npm test && git commit -m a && git push');
    expect(works.map(({ git }) => git !== undefined)).toEqual([true, true]);
    expect(body).toMatchObject({ items: [{}, { plan: { work: 0 } }, { plan: { work: 1 } }] });
  });

  it('belongs to a block where all of it prints into a file', () => {
    const { body } = planOf('{ npm test; rm a.ts; } > out.log; ls');
    expect(body).toMatchObject({ items: [{ plan: { is: 'list', work: 1 } }, {}] });
    // The one step of the block has a work of its own.
    expect(planOf('{ rm a.ts; } > out.log').body).toMatchObject({
      work: 1,
      items: [{ plan: { work: 0 } }],
    });
  });

  it('is nothing where the step never ran', () => {
    const line = '(eval):1: no matches found: *.zzz';
    expect(worksOf('rm *.zzz; npm test')).not.toEqual([]);
    expect(worksOf('rm *.zzz; npm test', line)).toEqual([]);
  });
});

describe('what the record says did not happen', () => {
  const NO_FILE = '(eval):1: no matches found: *.zzz';

  it.each([
    ['cd api && npm test', '(eval):cd:1: no such file or directory: api', 'bad && #0'],
    ['rm a.ts && npm test', 'rm: a.ts: No such file or directory', 'bad && #0'],
    // The script runs in any case and may do the same.
    ['rm a.ts; npm test', 'rm: a.ts: No such file or directory', '? ; #0'],
    [
      'npm test > a/b.log; npx eslint .',
      '(eval):1: no such file or directory: a/b.log',
      'bad ; #1',
    ],
    ['npx eslint *.zzz; npm test', NO_FILE, 'bad ; #1'],
    ['! npx eslint *.zzz && npm test', NO_FILE, 'ok && #1'],
    // Zsh runs `echo` itself, and ends.
    ['echo *.zzz; npm test', NO_FILE, 'exit bad ; #0'],
    ['npm test; echo === end ===; npx eslint .', '(eval):1: == not found', '#0 ; exit bad ; #1'],
    // One round of several failed, and nobody knows which.
    ['for i in 1 2; do rm $i; done', 'rm: 2: No such file or directory', 'loop once ?'],
    ['t() { rm $1; }; t 1; t 2', 'rm: 2: No such file or directory', 'ok ; call ? ; call ?'],
    [
      'for d in a b; do (cd $d && npx eslint *.zzz); done',
      NO_FILE,
      'loop once ( ? or cd complains && case all #0 | bad )',
    ],
    [
      'for i in 1 2; do exit $x; done',
      'bash: line 0: exit: x: numeric argument required',
      'loop once exit any',
    ],
    [
      'for i in 1 2; do [ $x -eq 1 ]; done',
      '(eval):[:1: integer expression expected: a',
      'loop once ?',
    ],
    // Bash goes on behind it, and zsh does not say it.
    [
      'for i in 1 2; do return 1; done',
      "bash: line 0: return: can only `return' from a function or sourced script",
      'loop once return 1',
    ],
    [
      'npm test || return 1; ls',
      "bash: line 0: return: can only `return' from a function or sourced script",
      '#0 || bad ".*: return: can only .*" ; ? or ls complains',
    ],
    // Zsh reads all of it before it runs the first step.
    ['npm test; )', "(eval):1: parse error near `)'", 'bad'],
  ])('%s', (command, line, plan) => {
    const { body, damaged } = planOf(command, line);
    expect(draw(body)).toBe(plan);
    expect(damaged).toBe(false);
  });

  it('is told where nobody knows of which step it is', () => {
    expect(planOf('ls $A; npm test', NO_FILE)).toMatchObject({ lost: true });
    expect(planOf('ls $A; npm test')).not.toHaveProperty('lost');
  });

  it('names the programs of which every complaint has its step', () => {
    expect(planOf('rm a.ts; rm b.ts', 'rm: b.ts: No such file or directory').explained).toEqual([
      'rm',
    ]);
  });
});

describe('a command of which Claude Code tells an end of 1 like a success', () => {
  it.each([
    'npm test && git diff --exit-code',
    'npm test; grep -r TODO src',
    'npm test | grep fail',
    'cd a && [ -f b ]',
    'ls; test -d a',
    'git -C api --no-pager grep a',
  ])('%s', (command) => {
    expect(planOf(command).quiet).toBe(true);
  });

  it.each([
    'npm test',
    'grep a b; npm test',
    '(npm test; grep a b)',
    'git diff; git log',
    'cmp a b',
  ])('not: %s', (command) => {
    expect(planOf(command)).not.toHaveProperty('quiet');
  });
});

describe('the checks of any command', () => {
  /** What a shell runs before the program that checks. */
  const STARTERS =
    /^(?:(?:timeout|gtimeout) \d+ |nohup |time |command |sudo |env |[A-Z_]+=\S* |npx |python3 -m )+/;
  const commands = [...everyForm(), ...makeCommands(5, 2000), ...makeCommands(6, 200, true)];

  it('stand where the command names them', () => {
    let count = 0;
    for (const command of commands)
      for (const { check, place } of planOf(command).checks) {
        count += 1;
        const words = command.slice(place).replace(STARTERS, '');
        expect(words.startsWith(check), `${check} in ${JSON.stringify(command)}`).toBe(true);
      }
    expect(count).toBeGreaterThan(commands.length);
  });

  it('end with the last word of their check', () => {
    const pieces = (command: string) =>
      planOf(command).checks.map(({ place, to }) => command.slice(place, to));
    expect(pieces('cd web && npx vitest run "a b" > out.txt 2>&1; npm t | tail -5')).toEqual([
      'npx vitest run "a b"',
      'npm t',
    ]);
    expect(pieces("bash -c 'npm test'")).toEqual(['npm test']);
    // These words stand otherwise in the command.
    const [quoted] = planOf('bash -c "cd web; npm test \\"a b\\""').checks;
    expect(quoted).toMatchObject({ check: 'npm test "a b"' });
    expect(quoted?.to).toBeUndefined();
  });

  it('are found by the quick look', () => {
    for (const command of commands)
      if (planOf(command).checks.length > 0) expect(mayCheck(command), command).toBe(true);
    expect(mayCheck('git status && ls -la src | head')).toBe(false);
    expect(mayCheck('node scripts/seed.js && node server.js &')).toBe(false);
  });

  it('are none in what stands behind a hole that the recorder cut', () => {
    const hole = '\n… [400 chars omitted by Salidium] …\n';
    const names = (command: string) => {
      const { checks, damaged } = planOf(command);
      return [checks.map(({ check }) => check), damaged];
    };
    expect(names(`npx vitest run a.test.ts${hole}src/b.test.ts`)).toEqual([
      ['vitest run a.test.ts src/b.test.ts'],
      true,
    ]);
    // In the text of a file nothing of the command is missing.
    expect(names(`cat > a <<'E'\na${hole}b\nE\nnpx vitest run`)).toEqual([['vitest run'], false]);
  });

  it('are plain data, which the state can keep', () => {
    for (const command of commands) {
      const plan = planOf(command);
      expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    }
  });

  it('take at most two and a half times the room for twice the command', () => {
    const shapes: Array<(count: number) => string> = [
      (count) => `echo ${'$('.repeat(count)}npm test${')'.repeat(count)}`,
      (count) => Array.from({ length: count }, (_, i) => `npm run a${i}; `).join(''),
      (count) => `${Array.from({ length: count }, (_, i) => `npm t > a${i}; `).join('')}cat a*`,
      (count) => `npm test${' | a'.repeat(count)}`,
      (count) => `npm t${' | a'.repeat(9)}; `.repeat(count),
    ];
    const roomFor = (command: string) => JSON.stringify(planOf(command)).length;
    for (const shape of shapes) expect(roomFor(shape(200)) / roomFor(shape(100))).toBeLessThan(2.5);
  });
});

it('takes at most two and a half times as long for a command that is twice as long', () => {
  const UNITS = [
    'npm test; ',
    'npm test && cd a; ',
    'npm run a > b.log; tail b.log; ',
    'x=$(npm test); echo "$x"; ',
    'npm test | tail -5 | cat; ',
    'npm test | ',
    'for i in a b; do npm test; done; ',
    'if npm test; then ls; fi; ',
    'A=$A$A; cd $A; ',
    'npm test; echo "exit $?"; ',
    "bash -c 'npm test'; ",
    'cd a || ',
  ];
  const texts = (count: number) => [
    ...UNITS.map((unit) => `${unit.repeat(count)} ls`),
    // Functions that call each other, and one long text that runs again and again.
    `a() { ${'npm test; '.repeat(count)}}; b() { a; a; }; c() { b; b; }; c; c`,
    `t() { bash -c 'npm test # ${'a'.repeat(count * 10)}'; }; ${'t; '.repeat(count)}`,
    `tail ${'a.log '.repeat(count)}`,
  ];
  const [short, twice] = [texts(150), texts(300)];
  const timeFor = (commands: readonly string[]) => {
    const from = process.cpuUsage();
    for (const command of commands) planOf(command);
    const { user, system } = process.cpuUsage(from);
    return user + system;
  };
  timeFor(short);
  // The middle of several pairs, because whatever else the computer does slows both of a pair.
  const pairs = Array.from({ length: 15 }, () => timeFor(twice) / timeFor(short));
  expect(pairs.sort((a, b) => a - b)[7]).toBeLessThan(2.5);
});
