# Product positioning

Public communication should let a developer understand Salidium before asking them to understand
its architecture or business model.

## Canonical promise

> See each session of your coding agent on one page, with the recorded facts beside its own words.

This replaced "Understand what your coding agent did." on 2026-08-20. The reason is recorded rather
than left to be rediscovered: "understand" is a verb a reader has to interpret, and the line named
no artifact, so a stranger could not tell the product from a chat tool or a log tailer. "Diagrams"
is the word that fixes it. It is concrete, it is what the product actually draws, and a survey of
sixty-seven one-line descriptions from comparable repositories found that these lines land when the
output is a familiar object a reader can picture rather than an abstract function.

"Evidence you can check" replaced "plain explanations" on 2026-08-21. That clause named the one
part of a report a model writes, and `SALIDIUM_EXPLAINER=off` removes it: every flow diagram on the
page reads from the explanation, so the promise emptied for anyone who took the advice the
documentation itself gives. The word that stayed was "diagrams", because at that time a report drew
the coverage of its checks, the session flow and a timeline whether or not a model was ever called.

Version 0.10 replaced those drawings with one page of recorded facts, for the reasons in
[ADR 0009](decisions/0009-words-beside-the-record.md). "Evidence you can check" describes that page.
"Diagrams" now describes only the project map and the Explorer. Changing the line is a separate
decision. Until it is made, do not repeat the word "diagrams" in new text about the page of a session.

The line is also the GitHub repository description verbatim, which is the surface a stranger meets
first.

Salidium gives you one page for each session of Claude Code or Codex: what you asked, what the
agent answered, which checks ran, and which files changed afterwards.

"What it flagged for a human" replaced "what needs you" on 2026-08-20. "Needs you" was a label on
the sessions list then and it was right there: a heading with a count beside it, read by someone
already looking at the product. Lifted into a sentence it becomes a noun phrase nobody says out loud,
and a reader who has never seen the group stops on it. The replacement was the product's own gloss of
the same bucket, from the tooltip on the review badge of the report. The interface has since dropped
the label, the badge and the verdict. The list groups sessions by what is recorded, such as "Waiting for
you" and "3 tests failed".

Use this promise consistently in the README, website hero, npm description, GitHub description, and
social metadata. Channel constraints may change the grammar, but not the product claim.

Recommended short description for npm, GitHub, and social metadata:

> One page for each session of Claude Code or Codex: what you asked, what the agent answered, which
> checks ran, and which files changed afterwards.

npm serves the description of the last published version, so between releases the repository can
be ahead of what npm shows. That is release lag rather than drift, the next publish resolves it,
and it is not to be corrected by changing the packages back.

## What the product is

Salidium shows each session of a coding agent on one page and all sessions in one list. Three
properties distinguish it, and public text can rely on them:

1. **It states what is recorded.** The last run of each test and check, its result, what limits that
   result, and which files changed afterwards. No model takes part in this.
2. **It gives no verdict.** Neither the recorded facts nor passing tests show whether a request was
   completed. The page says so and gives the person a question for another agent.
3. **It puts the sessions that need a person first.** A permission request, a question, a missing answer
   or a failed check stands above everything else.

## Communication order

Lead public entry points in this order:

1. The problem: coding-agent sessions are verbose and difficult to audit quickly.
2. The outcome: one page with the request, the agent's answer and the recorded facts, updating while
   the agent is still working rather than only once it has stopped.
3. The trial: `npx salidium`.
4. The trust model: MIT-licensed, open source, local-first, raw transcripts local, no Salidium
   telemetry.
5. Technical architecture and the hosted-service boundary through deeper links.

## Accurate trust language

Say that the complete account-free local product is open source and runs without the hosted
service. Say that raw transcripts remain local by default and Salidium has no telemetry. Also state
that optional generated explanations send a bounded, locally redacted excerpt through the user's
installed agent CLI, which may contact its provider and consume the user's plan or API allowance.

Do not describe proprietary hosted operations as open source. Describe them plainly as a separate
service for capabilities that inherently require hosted coordination. The detailed contract is in
[Open-source and hosted-service boundary](open-source-boundary.md).

## Claims to avoid

Avoid vague categories such as “agent platform,” inflated intelligence or productivity claims, and
any implication that Salidium independently proves an agent's reported reasoning. Do not lead with
repository structure or commercial terminology. Transport success, report views, and stored memory
counts are not evidence that eventual work improved.
