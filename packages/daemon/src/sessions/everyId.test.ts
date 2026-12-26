import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/*
 * The store keeps one event for each id. So of two happenings with one id the second is lost, and one
 * happening with two ids is told twice, unless the state sees that both are one. Whoever gives an
 * event an id answers for both in the table below: why no other happening gets it, and how the hook
 * and the record of one happening become one.
 *
 * An id is stored as it is, without a look for secrets. So nothing goes into it that is cut out of its
 * event, and no digest of that, by which a guess could be tried. The name of a branch stands whole in
 * both.
 */

const NO_OTHER_GETS_IT = {
  run: 'Each run of a hook has a name, and keeps it when it is delivered twice.',
  record: 'A record has a name or, should it lack one, its line or time. All in it has a place.',
  line: 'A line belongs to one record of the main file, or of the file of the helper that is named.',
  call: 'A call has a name. It is asked once, comes back once and, if it went on, ends once.',
  first: 'More can follow. The first gets this one, and each other has its record behind it.',
  only: 'There is one for each session, helper or turn.',
  title:
    'It is made of the words as they are stored. A title that comes back has its time behind it.',
  revert: 'OpenCode gives a position once, and each revert leaves fewer messages.',
  event: 'It is named after the event that it follows from, which has a number of its own.',
  misfit: 'It has the name of the event that does not fit. Without one, equal warnings are one.',
  moved: 'An old entry gets it once, when its store is brought up to date.',
  former: 'No event gets it any more. It finds the warning that version 0.9.0 stored.',
  maker: 'Its calls stand here too, each with an answer of its own.',
};

const BOTH_ARE_ONE = {
  same: 'The hook and the record make the same id.',
  steps: 'The same id, except for a call that a script makes. Then the state keeps the newer list.',
  call: 'The state joins them by the name of the call.',
  words: 'The state joins them by the turn and the words.',
  helper: 'The state joins them by the round of the helper: by its report, or else by the time.',
  minute: 'The state takes two within a minute as one.',
  again: 'Told once more it changes nothing.',
  alone: 'Only one of the two tells it, or there is only one.',
  maker: 'Its calls stand here too, each with an answer of its own.',
};

/** `<...>`: what is taken from the happening. */
const TABLE = `
adapters/claude-code/src/hookPayloads.ts
  session:start:<reason>:<run>                                   | run      | again
  session:used:<run>                                             | run      | again
  session:cwd:<run>                                              | run      | alone
  session:end:<run>                                              | run      | alone
  turn:<id>:start:hook:<run>                                     | run      | words
  turn:<turnId>:end:hook:<run>                                   | run      | words
  tool:<callId>:call:hook                                        | call     | call
  tool:<callId>:result:hook                                      | call     | call
  tool:<callId>:failed:hook                                      | call     | call
  plan:<callId>                                                  | call     | same
  plan:hook:created:<id>:<run>                                   | run      | again
  plan:hook:completed:<id>:<run>                                 | run      | again
  perm:<run>                                                     | run      | alone
  notif:<notificationType ?? 'n'>:<run>                          | run      | alone
  subagent:<agentId>:start:hook:<run>                            | run      | helper
  subagent:<agentId>:end:hook:<run>                              | run      | helper
  compact:hook:<run>                                             | run      | minute

adapters/claude-code/src/transcriptParser.ts
  <...parts>                                                     | maker    | maker
  <...parts>:<recordId>                                          | maker    | maker
  session:start:transcript                                       | only     | again
  session:used:<asString(record.uuid) ?? lineNo>                 | record   | again
  session:went-on:<asString(uuid) ?? ts>                         | record   | alone
  session:took-back:<recordId>                                   | record   | alone
  session:branch:<branch>:<lineNo>                               | line     | alone
  session:title:<lineNo>                                         | line     | alone
  session:model:<model>:<uuid>                                   | record   | alone
  turn:<id>:start                                                | first    | words
  turn:<id>:start:<recordId>                                     | record   | words
  turn:<this.currentPromptId>:end                                | first    | words
  turn:<typed.promptId>:start                                    | first    | alone
  turn:<promptId>:end:<uuid>                                     | record   | words
  turn:<promptId>:error:<uuid>                                   | record   | words
  tool:<callId>:call                                             | call     | call
  tool:<callId>:result                                           | call     | call
  tool:<callId>:failed                                           | call     | call
  tool:<callId>:result:final                                     | call     | alone
  tool:<callId>:failed:final                                     | call     | alone
  plan:<callId>                                                  | call     | same
  plan:reminder:<asString(record.uuid) ?? lineNo>                | record   | alone
  subagent:<agentId>:start                                       | only     | helper
  subagent:<sentOn>:start:<callId>                               | call     | helper
  subagent:<taskId>:end                                          | first    | helper
  subagent:<taskId>:end:<recordId>                               | record   | helper
  msg:<uuid>:<i>                                                 | record   | alone
  usage:<uuid>                                                   | record   | alone
  compact:<asString(record.uuid) ?? ts>                          | record   | minute
  notif:api-error:<asString(record.uuid) ?? ts>                  | record   | alone
  ingest:warning:<this.ctx.agentId ?? 'main'>:<lineNo>           | line     | alone

adapters/codex/src/hookPayloads.ts
  session:start:<asString(p.source) ?? 'startup'>:<run>          | run      | again
  session:end:<run>                                              | run      | alone
  turn:<id>:start:hook:<run>                                     | run      | words
  turn:<turnId>:end:hook:<run>                                   | run      | words
  tool:<callId>:call:hook                                        | call     | call
  tool:<callId>:result:hook                                      | call     | call
  plan:<callId>                                                  | call     | steps
  perm:<run>                                                     | run      | alone
  subagent:<agentId>:start:hook:<run>                            | run      | helper
  subagent:<agentId>:end:hook:<run>                              | run      | helper
  compact:hook:<run>                                             | run      | minute

adapters/codex/src/rolloutParser.ts
  <...parts>                                                     | maker    | maker
  <...parts>:<lineNo>                                            | maker    | maker
  session:start:rollout                                          | only     | again
  session:used:<lineNo>                                          | line     | alone
  session:model:<model>:<name>                                   | line     | alone
  turn:<turnId>:start                                            | first    | words
  turn:<turnId>:start:<name>                                     | record   | words
  turn:<turnId>:end                                              | only     | words
  tool:<callId>:call                                             | call     | call
  tool:<callId>:call:item                                        | call     | call
  tool:<callId>:call:stopped                                     | call     | call
  tool:<callId>:result                                           | call     | call
  tool:<callId>:failed                                           | call     | call
  tool:<callId>:result:final                                     | call     | call
  plan:<callId>                                                  | call     | steps
  plan:<callId>:<i>                                              | call     | steps
  plan:<planId>                                                  | first    | alone
  plan:proposed:<idTag>                                          | record   | alone
  plan:proposed:<idTag>:<idx>                                    | record   | alone
  subagent:<agentId>:start                                       | only     | helper
  subagent:<agentId>:end                                         | first    | helper
  subagent:<agentId>:end:<name>                                  | record   | helper
  subagent:<id>:start                                            | only     | helper
  subagent:<id>:end:<...which>                                   | first    | helper
  subagent:<lane>:end                                            | first    | helper
  msg:<name>                                                     | record   | alone
  reason:<name>                                                  | record   | alone
  agentmsg:<author>:<lineNo>                                     | line     | alone
  compact:<lineNo>                                               | line     | minute
  compact:<name>                                                 | record   | minute
  ingest:warning:<this.nameOf(lineNo)>                           | line     | alone

adapters/opencode/src/mapping.ts
  <row.id>:<...parts>                                            | maker    | maker
  <callId>:<...parts>                                            | maker    | maker
  <session.id>:session:started                                   | only     | alone
  <session.id>:subagent:started                                  | only     | alone
  <session.id>:title:<titleDigest(session.title)>                | title    | alone
  <session.id>:warning:session-time                              | only     | alone
  <row.id>:turn:started                                          | record   | alone
  <row.id>:turn:ended                                            | record   | alone
  <row.id>:turn:ended:declined                                   | record   | alone
  <row.id>:subagent:ended                                        | record   | alone
  <row.id>:message:<index>                                       | record   | alone
  <row.id>:thinking:<index>                                      | record   | alone
  <row.id>:shell                                                 | record   | alone
  <row.id>:model                                                 | record   | alone
  <row.id>:location                                              | record   | alone
  <row.id>:usage                                                 | record   | alone
  <row.id>:compaction                                            | record   | alone
  <row.id>:warning:<code>                                        | record   | alone
  <callId>:called                                                | call     | alone
  <callId>:completed                                             | call     | alone
  <callId>:failed                                                | call     | alone
  <callId>:plan                                                  | call     | alone

adapters/opencode/src/storeSource.ts
  <row.id>:warning:abandoned                                     | record   | alone
  <ctx.session.id>:revert:<position>:<previousCount>:<remaining> | revert   | alone

daemon/src/enrich/explainer.ts
  explanation:<latestSeq>                                        | event    | alone

daemon/src/enrichers/fileLocation.ts
  located:<trigger.seq>:<i / FILES_PER_EVENT>                    | event    | alone

daemon/src/enrichers/gitSnapshot.ts
  git:snapshot:<trigger.seq>                                     | event    | alone

daemon/src/enrichers/sharedFolder.ts
  shared:<callId>:<cause.sessionId>:<cause.seq>:<i>              | event    | alone

daemon/src/ingest/transcriptTailer.ts
  ingest:warning:truncated-record:<lineNo>                       | line     | alone
  ingest:warning:truncated-record:<agentId>:<lineNo>             | line     | alone

daemon/src/sessions/sessionCoordinator.ts
  ingest:warning:runtime:<name>                                  | misfit   | alone
  ingest:warning:runtime:<digest>                                | former   | alone
  <event.id>:<ref.recordId>                                      | record   | alone

daemon/src/storage/sqliteSchema.ts
  <eventId>:hook                                                 | moved    | call
  <hookId>:legacy-collision:<row.seq>                            | moved    | alone
  <eventId>:migration-invalid-ts:<row.seq>                       | moved    | alone
  <row.event_id>:migration-invalid-shape:<row.seq>               | moved    | alone
`;

const answers = TABLE.trim()
  .split('\n\n')
  .flatMap((group) => {
    const [source, ...lines] = group.split('\n');
    return lines.map((line) => {
      const [id, other, both] = line.split(' | ').map((cell) => cell.trim());
      return { id: `${source} ${id}`, other, both };
    });
  });

/** The arguments of a call, from behind its opening bracket. */
function argumentsFrom(source: string, start: number): string[] {
  const parts = [''];
  let depth = 0;
  for (const [token] of source
    .slice(start)
    .matchAll(/'[^']*'|`[^`]*`|[([{]|[)\]}]|,|[^'`()[\]{},]+/g)) {
    if (/^[([{]/.test(token)) depth += 1;
    if (/^[)\]}]/.test(token)) depth -= 1;
    if (depth < 0) break;
    if (token === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += token;
  }
  return parts.map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

const MAKER = /(?<![\w.])(?:(makeEventId|this\.ownId)|id)\(/g;
const WRITTEN_OUT = [
  /`\$\{[\w.]*sessionId\}#([^`]*)`/g,
  /`(\$\{(?:eventId|event\.id|hookId|row\.event_id)\}:[^`]*)`/g,
];

function idsIn(source: string): string[] {
  const ids = new Set<string>();
  let before: string[] | undefined;
  for (const maker of source.matchAll(MAKER)) {
    // A short maker is defined before it is used.
    if (!maker[1] && !before) continue;
    const parts = argumentsFrom(source, maker.index + maker[0].length);
    // The first argument is the session, or the record that a further one is named after.
    const own = maker[1] ? parts.slice(1) : [...(before ?? []), ...parts];
    const rest = own.findIndex((part) => part.startsWith('...'));
    if (rest >= 0) before = own.slice(0, rest);
    ids.add(own.map((part) => (part.startsWith("'") ? part.slice(1, -1) : `<${part}>`)).join(':'));
  }
  for (const form of WRITTEN_OUT)
    for (const [, id = ''] of source.matchAll(form)) ids.add(id.replace(/\$\{([^}]*)\}/g, '<$1>'));
  return [...ids];
}

const PACKAGES = join(import.meta.dirname, '../../..');
const sources = ['adapters/claude-code', 'adapters/codex', 'adapters/opencode', 'daemon'].flatMap(
  (name) =>
    readdirSync(join(PACKAGES, name, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((path) => /(?<!\.test)\.ts$/.test(path) && !path.startsWith('testing'))
      .map((path) => ({
        path: `${name}/src/${path}`,
        source: readFileSync(join(PACKAGES, name, 'src', path), 'utf8'),
      })),
);

it('has an answer for every id of an event that an adapter or the daemon makes', () => {
  const made = sources.flatMap(({ path, source }) => idsIn(source).map((id) => `${path} ${id}`));
  const answered = answers.map(({ id }) => id);
  expect(
    made.filter((id) => !answered.includes(id)),
    'These are not in the table. Can two happenings get one? Do the hook and the record of one happening become one?',
  ).toEqual([]);
  expect(
    answered.filter((id) => !made.includes(id)),
    'These stand in the table, and no source makes them any more.',
  ).toEqual([]);
});

it.each([
  ['makeEventId under another name', /\bmakeEventId\b(?!\()/g],
  ['a text put together with plus', /\b(?:sessionId|sid|\w*[eE]vent(?:Id|\.id))\s*\+(?!\+)/g],
])('sees each of them, because no source makes one with %s', (_, form) => {
  const found = sources.flatMap(({ path, source }) =>
    [...source.replace(/^(?:import|export) [^;]*;/gm, '').matchAll(form)].map(
      ([text]) => `${path} ${text}`,
    ),
  );
  expect(found).toEqual([]);
});

it('gives each of them two of the answers that stand here', () => {
  expect(new Set(answers.map(({ other }) => other))).toEqual(
    new Set(Object.keys(NO_OTHER_GETS_IT)),
  );
  expect(new Set(answers.map(({ both }) => both))).toEqual(new Set(Object.keys(BOTH_ARE_ONE)));
});
