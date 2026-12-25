# ADR 0008: One page for a session in place of four tabs

- Status: accepted
- Date: 2026-12-25
- Replaces: the parts of [ADR 0006](0006-cognitive-visual-canvas-architecture.md) and
  [ADR 0007](0007-epistemic-delta-view-algebra-and-steering.md) that describe how the interface shows a
  session

## Context

A session was shown in four tabs (Brief, Overview, Steps, Checks), with separate panels for evidence,
history and an earlier moment of the session. A verdict stood at the top: verified, unverified, or
failed, with a count of what was left and what needed a review.

Three problems led to this decision:

1. **The verdict said more than the record supports.** A passing test run shows that these tests passed
   on the files as they were then. It does not show that the request was completed. In one session the
   agent was asked to rename 30 keys, renamed 3, ran the tests, which passed, and wrote "Done". Every
   recorded fact was correct, and the session was still incomplete.
2. **The request and the answer were not in view.** A reader needs both to judge the work. The page
   showed a summary of them and spread the facts that belong to one question over several tabs.
3. **The same fact had several wordings.** The page, the terminal and the tools for agents each wrote
   their own sentences about a run, and these could contradict each other.

## Decision

1. **A session has one page.** It shows, in this order: the last request in full, the last answer of the
   agent in full with the recorded facts beside it, earlier requests, the generated explanation, the
   changed files with their lines, and every step.
2. **Salidium states what is recorded and gives no verdict.** The page names the last run of each check,
   its result, what limits that result, and what changed after it. There is no "verified", no
   percentage and no color for success. Only a failure has a color. The page says that neither the
   recorded facts nor passing tests establish whether the request was completed.
3. **The page names its sources.** Recorded facts stand in shaded boxes. Text that the person, an agent
   or a model wrote names its author.
4. **Completeness is a question for an agent.** The page gives the person a fixed question for another
   agent, which compares the files with each part of the request. Its answer is shown as an answer that
   can be wrong, never as a recorded fact.
5. **One place makes the facts and the sentences.** `packages/core/src/facts` derives a page from the
   reduced state of a session and holds every sentence. The interface, `salidium show`,
   `salidium check-session` and the MCP tool `salidium_check_session` print them. A row of the list is
   derived from the page of its session, so the two cannot differ.
6. **The list starts with the sessions that need attention.** Its groups have a fixed order: waiting for
   the person, a question in the answer, no final answer, a failed check, and code that changed after a
   check. A session can be archived without deleting anything.
7. **The daemon sends the page, not its history.** Long texts, further files and steps are loaded when
   the person opens them.

`composeCanvasSpec` stays in `packages/core`. `salidium show --brief`, the MCP tool
`salidium_get_brief` and the saved file of a session keep their fields and their words, and the
published consumer contract does not change. Other programs read them.

## What was measured

The readers in these trials were AI agents that did not know the product. **No person had worked with
the page when this was decided.**

- Two readers answered six questions about each of eight sessions, such as "what is missing", "which
  files did no passing check cover" and "what would you do next". With the four tabs they got 117 of
  192 points. With a first complete version of the new page they got 166, and with a corrected one 184
  and no wrong answer.
- 17 of the 26 points that the first version lost were in the session with 3 of 30 keys. The page alone
  did not lead the readers to the gap. The question to another agent did: it named the 27 missing keys
  in 10 of 10 trials, and it reported no missing part in 13 answers about complete work.
- Three more readers were asked what they would do in that session. None of them would have asked another
  agent. The wording was changed afterwards, and its effect has not been measured.
- A separate review looked for sentences that could be untrue in other sessions. It found 17, and a
  second review found more. They were corrected or removed. A few rare cases remain, such as a command
  that the person typed into the agent's own prompt.
- For a session with 24,000 recorded events, the page needs 94 KB. The four tabs needed 9.8 MB.

The page was tried in Chromium, Firefox and WebKit, in light and dark, and at widths from 320 pixels. It
was not tried with a screen reader or on a physical phone.

## What was given up

- The session at an earlier moment, and the count of changes since the last visit.
- The history with its filters, and the table of all runs with the files that each run covered. Earlier
  runs stand in the activity of the session.
- The drawings of the agent, its tools, the changed files and their connections. The project map stays,
  as a panel of its own.
- Warnings about commands such as a recursive delete or a forced push. The command itself stands in the
  activity.
- Questions to Salidium about a session, and the planned changes of ADR 0007 in the interface.
- An explanation rewritten in terms that the person saved, and colors and spacing set by hand.

Stored sessions, summaries and settings were not deleted.

## Consequences

- A reader who wants one word for "is this fine" does not get it. This is intended: the record cannot
  answer that question.
- A gap in the work is only found when somebody compares the request with the result. The page says so
  and offers the question, but it does not notice the gap by itself.
- A new sentence about a session belongs in `packages/core/src/facts/words.ts`, with the condition under
  which it is true. A sentence in another place does not compile where the page or the terminal prints
  one.
- Two sets of words exist until the older outputs get a new version.

## What would change this decision

- People who use the page regularly miss a gap or a failed check that the four tabs would have shown
  them.
- People look for an earlier moment of a session, or for an earlier run, and do not find it in the
  activity.
- A rule is found that detects an incomplete request from the record without accusing complete work. The
  page could then state it as a recorded fact.
- People do not use the question to another agent, although they later find that something was missing.
