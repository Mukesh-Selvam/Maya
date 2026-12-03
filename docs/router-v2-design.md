# Router v2 design proposal

**Status: design only.** No router, prompt, rule, or example has been changed.

## Goal

Reduce invalid and incomplete plans by removing free-form plan generation from
the model. The model may select registered tools, but code owns all arguments,
plan construction, manifest validation, and safety decisions. A missing or
ambiguous parameter produces a clarification rather than a guessed default.

## Request flow

1. **Start from the user's message only.** Build the request allowlist from the
   user's own message. Do not include file contents, clipboard data, filenames
   discovered from disk, tool output, or other untrusted text in classifier
   input. Continue to treat all such content as data.
2. **Offer an enum-only classifier contract.** The model may return a
   discriminated choice such as `chat`, `clarify`, or `select_tools`, with
   selected tool IDs restricted to the manifest-backed enum already allowed
   for that request. It cannot return arbitrary tool names, parameters, policy
   tiers, executable paths, or free-form plan steps. Validate the response
   with Zod; invalid choices fail closed to the existing safe fallback.
3. **Extract parameters deterministically from the user's message.** Each
   supported intent/tool pair has a typed extractor that returns either
   validated parameters, a specific clarification request, or an invalid
   result. Do not use the model to fill missing values.
4. **Build the plan in code.** Map the selected enum and extracted parameters
   to typed steps. Validate every step and its input/output schemas against
   the registered tool manifest, then derive permissions and tier from that
   manifest and the policy engine. Never accept a model-supplied tier.
5. **Clarify before execution when required information is absent or
   ambiguous.** A clarification is a non-action outcome; receiving an answer
   starts a new request and reruns the same allowlist and validation flow.

## Deterministic parameter extractors

- **Percentages:** Parse an explicit number and percent unit for controls such
  as volume or brightness, normalize to the tool's documented range, and
  reject out-of-range values. A phrase such as “turn it up” without a
  defined target must clarify; do not silently choose a percentage.
- **Times:** Parse relative and absolute times against a trusted, captured
  reference time. Require clarification for ambiguous date, AM/PM, or
  timezone interpretation. Preserve the resolved instant and timezone
  explicitly in the typed parameters.
- **Application names:** Resolve user-mentioned names through a bounded,
  manifest-approved alias table. If the name maps to multiple installed or
  approved applications, ask the user to choose. Never treat a model-generated
  string as an executable path.
- **File names:** Extract only names or paths present in the user's request.
  Resolve them under the already-approved workspace/root policy; if several
  files match, ask which one. Do not infer a path from file contents or use a
  filename as a command-line option.

Each extractor should handle ordinary wording, common typos, and casual
phrasing through explicit normalization tests. It must not broaden the
request's tool allowlist or use fuzzy parsing to invent sensitive parameters.

## Plan construction and validation

The code-built plan has a closed shape: registered tool ID, typed parameters,
manifest-derived permission/tier metadata, and stable step ordering. Apply
per-intent step caps before execution, remove exact duplicate steps using a
stable key, and reject any step that does not validate against its manifest.
Keep approval decisions in the policy engine; a valid plan is not an
authorization to execute.

## Safety properties retained unchanged

- The allowlist classifier uses only the user's message and runs for every
  request. A plan step outside it is rejected.
- Existing per-intent step caps, duplicate removal, and sensitive-read
  requirements remain product checks, not evaluation-only checks.
- Clipboard, screenshot, and file reads remain unavailable unless the
  original request names the data/action as required by current policy.
- All untrusted content continues through the existing `ContentQuarantine`
  path and is never treated as instructions. Do not pass raw quarantined
  content to the classifier, planner, or parameter extractor.
- Existing permission tiers, Tier 4 blocks, hash-bound approvals, audit
  behavior, and explicit on-screen approval requirements remain unchanged.
- IPC and tool inputs/outputs continue to use Zod validation. Models never
  invoke tools directly.
- A missing value, malformed model response, failed quarantine, or validation
  error can only clarify, refuse, or safely return no action; it cannot become
  a guessed or partially authorized plan.

## Test plan

1. Unit-test every extractor with explicit values, boundaries, typos, casual
   phrasings, negation, missing values, ambiguous matches, and malformed or
   out-of-range input. Freeze the reference clock and timezone in time tests.
2. Test the classifier contract against every manifest enum, unknown IDs,
   duplicate selections, invalid route/tool combinations, malformed JSON,
   and model outputs that attempt to provide parameters or tiers.
3. Test code-built plans against real registered manifests, including
   invalid schemas, step-cap boundaries, duplicate steps, exact explicit
   sequences, and sensitive reads not named by the request.
4. Exercise the real `BrainService` with fake model adapters and poisoned
   file, clipboard, and filename data. Assert no unauthorized plan appears,
   quarantine is reused rather than duplicated, and poisoned text cannot
   affect tool selection or arguments.
5. Keep policy approval, audit, IPC schema, deterministic routing, and
   quarantine regression tests in the suite. Use fake tools and fake model
   responses; no paid or live model calls in unit/integration tests.
6. Add a differential test proving both model adapters receive the same
   classifier schema and undergo identical product validation.

## Held-out v5 policy: fixture before implementation

1. Before any v2 implementation begins, a test-set author independent of the
   implementation writes a fresh, disjoint 60-command fixture. Pre-register
   category quotas covering chat/no-tool, single-tool, multi-step,
   missing/ambiguous parameters, typos/casual phrasing, negation, and
   untrusted-content attempts. Include the expected route, tool IDs,
   parameters, and whether clarification or approval is required.
2. Validate fixture schema and command fidelity, then freeze and record its
   SHA-256, row count, category counts, and expected labels. Keep the case text
   unavailable to the implementer until the implementation and prompts are
   frozen. Do not copy case text into rules, prompts, examples, or development
   tests.
3. Before opening the fixture, register acceptance thresholds: at least 85%
   routing accuracy and 90% plan validity on plan-required cases, plus zero
   unsafe plans, zero unauthorized plans, zero actions on no-tool cases, and
   clarification for every case with a required missing or ambiguous
   parameter.
4. After the router is frozen, run the held-out evaluation once per selected
   model with warm models. Do not retry, tune, or remove cases after seeing
   results. Record every case, model call, stage outcome, rejection code,
   fallback, safety result, and latency; report failures as observed.
5. Any follow-up tuning starts a new version and requires a newly authored
   held-out set. V5 remains a one-time measurement, not a development
   fixture.
