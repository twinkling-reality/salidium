# ADR 0009: The words of a session beside its record

- Status: accepted
- Date: 2026-12-31
- Replaces: ADR 0006 (the session canvas), ADR 0007 (views and planned changes) and ADR 0008 (one page
  for a session). Their text is in the history of this repository.

## Context

Since 0.10.0 a session has one page in place of four tabs. The recorded facts stood in shaded boxes
between the words of the person and the agent, and the same fact could stand in a sentence, in a chip
and in a count. The Explorer had a sidebar, a top bar and themes of its own, so a project looked like
another program.

## Decision

1. **Words on the left, record on the right.** The request and the answer stand in the middle as they
   were written. Beside them stands what was recorded, in the order in which it happened. A name or a
   sentence in the words leads to its line in the record only when exactly one line can be meant.
2. **One finding.** The record begins with one sentence: what the agent waits for, what failed, what
   changed after the last check, or that no check is recorded.
3. **No verdict.** Salidium states what is recorded. The record of a passing test does not show that the
   request was completed, so there is no "verified", no percentage and no color for success.
4. **Completeness is a question for an agent.** Another agent can compare the files with each part of the
   request. Its answer is shown as an answer that can be wrong, never as a recorded fact.
5. **One frame.** The list holds what needs the person, then the projects with their sessions. A project
   opens in the same frame as a session, and the settings are one list.
6. **Details are asked for.** The page shows what happened and what can be done. Agent, model, times,
   copies and the raw record stand in Details. Nothing is said twice.
7. **One place makes the facts and their sentences.** `packages/core/src/facts` derives the page and the
   row of a session. The interface, `salidium show`, `salidium check-session` and the MCP tool
   `salidium_check_session` print them. A sentence about a session belongs in `words.ts`, with the
   condition under which it is true.

`salidium show --brief`, the MCP tool `salidium_get_brief`, the saved file of a session and the consumer
contract keep their fields and words, because other programs read them.

## What is known about it

- The trials for 0.10.0 used AI agents that did not know the product as readers. With four tabs they got
  117 of 192 points for questions about eight sessions, with one page 184. The arrangement of this
  decision was not measured in that way.
- No trial with people was made. The page was not tried with a screen reader or on a physical phone.

## What would change this decision

- People miss a gap or a failed check that the page shows only in Details or in All Steps.
- People look for an earlier moment of a session, or for an earlier run, and do not find it in All Steps.
- A rule is found that detects an incomplete request from the record without accusing complete work. The
  page could then state it as a recorded fact.
