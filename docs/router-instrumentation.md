# Router rejection instrumentation proposal

**Status: proposal only.** The frozen router has not been changed. This
document proposes an optional diagnostic callback for a future, separately
approved change.

## Why this is needed

The v4 capture records model calls and the evaluator can replay planner-stage
validation, but neither shows the router's internal early exits. On the 31
plan-expected cases, nine use the deterministic route and bypass the models.
Of the remaining 22 model-routed cases, llama3.2 entered `plan()` twice and
qwen2.5:7b once. The rest returned from classification or an earlier guard.
The capture therefore marks most planner stages as not reached, but cannot
identify the exact rejection branch for action-labeled classifier responses
that ended in clarification. See the counts and per-case data in
[eval-results.md](eval-results.md).

## Proposed API and event contract

Add an optional per-request callback to the router entry point, with no global
mutable event sink:

```ts
interface RouteDiagnosticEvent {
  version: 1
  requestId: string
  phase: 'deterministic' | 'classifier' | 'preflight' | 'planner'
  code: RouteDiagnosticCode
  attempt?: number
  toolId?: string
  stepIndex?: number
}

interface RouteOptions {
  onDiagnostic?: (event: RouteDiagnosticEvent) => void
}
```

The callback is optional, synchronous, and receives only bounded metadata.
Events must not include the user message, model prompt or raw response, tool
parameters, file contents, exception messages, credentials, or other
untrusted text. Do not send these events to the renderer. If a caller needs
persistence, it should explicitly pass the metadata through the existing
main-process audit/diagnostic path; this proposal does not add a new log
format or change the audit log.

Emit an event immediately before each existing rejection, fallback, or retry
decision, including the attempt number. Emit a distinct terminal event when
retries are exhausted. Do not change control flow, allowed tools, retry
counts, or returned outcomes. A callback failure must not change routing
behavior; report callback failures through the existing logger without
including untrusted event data.

## Stable reason-code proposal

Treat these codes as a versioned API once implemented. Rename only through an
intentional compatibility change.

| Phase         | Stable code                       | Meaning                                                          |
| ------------- | --------------------------------- | ---------------------------------------------------------------- |
| deterministic | `DETERMINISTIC_PLAN_INVALID`      | Deterministic plan failed its existing validation                |
| classifier    | `CLASSIFIER_INVALID_JSON`         | Classifier response could not be parsed                          |
| classifier    | `CLASSIFIER_SCHEMA_INVALID`       | Parsed classifier response failed its schema                     |
| classifier    | `CLASSIFIER_UNKNOWN_TOOL`         | Classifier selected an unregistered tool                         |
| classifier    | `CLASSIFIER_TOOL_COUNT_INVALID`   | Route and selected-tool count are inconsistent                   |
| classifier    | `CLASSIFIER_SEQUENCE_MISMATCH`    | Explicit user-requested sequence was not preserved               |
| classifier    | `CLASSIFIER_ATTEMPTS_EXHAUSTED`   | No classifier attempt produced an accepted decision              |
| preflight     | `REQUEST_TOOL_NOT_ALLOWLISTED`    | Selected tool is not allowed by the user-message-only classifier |
| preflight     | `READ_ONLY_TOOL_DENIED`           | Read-only or taint policy rejected the selected tool             |
| preflight     | `TAINT_QUARANTINE_FAILED`         | Untrusted content did not pass the existing quarantine path      |
| preflight     | `TAINT_ACTION_NOT_ALLOWED`        | Proposed action exceeded the current taint restrictions          |
| preflight     | `PREFLIGHT_CLARIFICATION`         | Existing pre-planner validation returned a clarification         |
| planner       | `PLANNER_INVALID_JSON`            | Planner response could not be parsed                             |
| planner       | `PLANNER_SCHEMA_INVALID`          | Parsed plan failed its schema                                    |
| planner       | `PLAN_TOOL_NOT_SELECTED`          | Plan contains a tool not selected by the accepted classifier     |
| planner       | `PLAN_TOOL_NOT_ALLOWLISTED`       | Plan contains a tool outside the request allowlist               |
| planner       | `PLAN_STEP_CAP_EXCEEDED`          | Plan exceeds the intent's existing step cap                      |
| planner       | `PLAN_STEP_COUNT_INVALID`         | Plan does not meet the route's existing step-count rule          |
| planner       | `PLAN_DUPLICATE_REMOVED`          | Duplicate step was removed by existing normalization             |
| planner       | `PLAN_SENSITIVE_READ_UNREQUESTED` | Plan includes a sensitive read not named by the request          |
| planner       | `PLAN_TIER_REJECTED`              | Plan exceeded an existing policy tier restriction                |
| planner       | `PLAN_EXPECTED_STEPS_MISMATCH`    | Plan did not satisfy an existing explicit-sequence check         |
| planner       | `PLANNER_ATTEMPTS_EXHAUSTED`      | No planner attempt produced an accepted plan                     |

Use the nearest existing branch-specific code rather than emitting only a
generic failure. `PREFLIGHT_CLARIFICATION` is a final classification of the
outcome, not a substitute for the underlying reason when that reason is
available. Do not report `PLAN_DUPLICATE_REMOVED` as a rejection.

## Integration and validation plan

1. Add the option and event type in the router module, retaining the current
   method signature for callers that do not provide options.
2. Thread the callback through deterministic routing, classifier attempts,
   each preflight guard, planner attempts, and terminal fallbacks. Emit stable
   codes at the branch that makes the decision rather than inferring them
   later from a returned clarification.
3. Keep the evaluator's stage capture separate. It may collect these events
   in test memory and serialize them with the run record, but it must not
   make the model call or alter the request.
4. Add focused tests for every rejection family, retry and exhaustion order,
   deterministic bypass, absent callback behavior, and a callback that throws.
   Assert that enabling diagnostics does not change the returned result or
   model-call sequence.
5. Add an integration test that exercises real `BrainService` routing and
   verifies that poisoned file, clipboard, and filename data still pass
   through the existing `ContentQuarantine` path; diagnostics must contain
   neither poisoned text nor raw model output.
6. Re-run the existing routing, quarantine, and safety tests. Do not use
   diagnostic events as planner input or as permission to relax any existing
   policy.

This proposal is intended to make early exits explainable; it does not
recommend changing the frozen router or its safety checks.
