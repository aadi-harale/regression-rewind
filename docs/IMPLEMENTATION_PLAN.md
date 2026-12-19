# Implementation plan

## Job and scope

Find historically fixed bugs lacking robust regression protection in an explicitly
authorized JavaScript/TypeScript repository. Generate only additive regression
tests, prove they catch the historical failure and still pass at current head,
and deliver a small evidence-backed review queue for a human maintainer.

Start with a single repo and test runner (Vitest preferred; confirm target first).
A known historical bug with existing tests is a calibration case, not a repair.

## Milestone 1: validate three cases before expanding

- Choose trusted target and real fix SHAs (single-parent fixes initially).
- Verify the parent SHA, fix SHA and frozen current head SHA.
- Establish that the original full suite is healthy at each relevant revision.
- For candidate gaps, inspect the test delta and existing assertion behavior;
  reject already-covered bugs. Treat no changed test file as a signal, not proof.
- Run the exactly same candidate test against all three revisions with identical
  meaningful assertion and compatible runtime. Distinguish expected assertion
  failure from setup failure; re-run to check stability.
- Result must be fail/pass/pass. Reject pass/pass/pass, fail/fail/pass,
  compile/timeout failure, or any infrastructure uncertainty.
- Compare time and accepted tests with manual review or a test-generation-only
  baseline. Record attempted, verified, rejected and inconclusive separately.

## Milestone 2: Omega orchestration and Tirion runtime

- Use actual Omega agents for Archaeologist and Guardian, with clear handoff
  of structured candidate evidence and bounded tool permissions.
- Use Omega workflow checkpoint events (recipe 39); atomically persist checkpoint
  before starting next step. Recover a run from the recorded input and graph.
- Use a durable schedule (recipe 41); same schedule epoch is enqueued once.
- Use Omega memory for verified outcomes keyed by repository identity, fix SHA,
  candidate test fingerprint and current head. Revalidate when head changes.
- Supervise authenticated headless Tirion (recipe 52), parse result JSON, enforce
  timeout, environment isolation, and check file hashes and diffs independently.
  Treat incomplete or failed responses as non-success.
- Split work into checkpoints: scan, select candidate, stage test, replay buggy,
  replay fixed, replay current, repeat, full suite, policy check, quality analysis,
  publish/reconcile, handover. Retry only transient failures.

## Milestone 3: safe publication and quality

Freeze a candidate branch commit. Verify source scope, full suite and actual
SonarQube analysis against that precise commit. If Sonar needs a draft PR for
analysis, it must remain marked unverified until the exact analysis passes.
Only verified drafts are presented as ready for review; never merge automatically.
If quality results cannot be obtained, report blocked, not passed. Ensure the
orchestrator main branch itself passes the event's unchanged quality gate.

Use a persistent deterministic task key and a stable branch/name or marker.
Before any create action, look up the existing remote effect and reconcile its
commit/branch/PR identity. A crash after remote PR creation must not create a
duplicate. Treat race conditions and API errors as retriable only when safe.

## Acceptance tests

| Case | Expected |
| --- | --- |
| Known historical bug | Same assertion fails on old, passes on fixed/current |
| No-effect generated test | Rejected |
| Existing coverage catches bug | Skip / already protected |
| Test setup crash/timeout | Inconclusive, no PR eligible |
| Agent attempts production edit | Reject and quarantine |
| Test passes once, fails on repeat | Inconclusive |
| Full suite fails | Block draft readiness |
| Sonar pending, failed or stale SHA | Block readiness |
| SIGKILL between completed steps | Resume from last checkpoint; no finished step repeated |
| Crash after PR side effect | Reconcile exactly one remote draft |
| Duplicate schedule tick | One epoch |
| Unknown repository / unsafe path | Refuse execution |
| Provider failure / budget exceeded | Persist reason and honor limits |

## Milestone 4: genuine qualifying night shift

Run live agents for at least six consecutive hours without human intervention.
Perform useful queued investigations or poll for new authorized work during
quiet periods, recording real idle intervals honestly. Log UTC timestamps,
run ID, task ID, phase, measured outcome, attempts, elapsed time, commit SHA,
and actual quality status. Do not inflate work, synthesize times or present
preflight logging as a qualifying run.

Record separate crash demonstration; report real failures and inconclusive work.
Keep raw logs, prompts, checkpoints, tokens and potentially sensitive content local.
Export only reviewed and redacted evidence.

## Final demo

Problem in 15 seconds; real candidate discovered; Tirion produces a test; original
bug reproduces; interrupt and restart; fixed and current pass; exact Sonar status;
verified draft and morning report. Show six-hour evidence separately.
