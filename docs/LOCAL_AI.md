# Cloud inference and local data

ORBIT does not run inference models on-device. Typed chat and Brain requests
use either the active Gemini route or a user-configured OpenAI-compatible
provider. The application cannot guarantee provider pricing, availability,
retention or training practices. Free tiers may log prompts or use them for
training, so review the provider's terms before sending private content.

Compatible endpoints are user-configured, must use a public HTTPS hostname,
and are validated before use. Gemini and compatible requests require an
enabled, healthy key and an applicable budget. Provider consent is scoped to
the provider origin and model, revocable, and expires after 30 days. Each Send
is a user click; there is no automatic cloud-to-cloud failover.

## Approval, cancellation and data

- Approval identifies the provider, host and model and shows the exact
  outbound conversation text.
- Content sourced from files, clipboard, screenshots, web pages or CLI/tool
  output requires separate per-task approval showing the source type and exact
  text. There is no blanket content-source grant.
- Voice capture/audio stays on-device and is never sent to providers.
  Voice-originated requests are hard-denied; cloud voice is deferred until a
  reviewed-send flow exists.
- Stopping a request cancels its stream. The kill switch cancels active
  provider requests; there is no local inference fallback.
- Conversation history and memory remain in local SQLite. Conversation
  history is stored without encryption at rest.
- Memory search is keyword-only. Semantic memory is disabled. Historical
  embedding vectors and their model labels are retained as stored history;
  they are not searched or mixed.
- Cloud speech, transcription, text-to-speech, wake-word inference and
  meeting transcription are not implemented.

## Routing limitations

Brain uses the provider-neutral structured-model interface and keeps its
deterministic rules, allowlist and validation stages. Preserved v1-v4 routing
fixtures and result captures are labelled **local-model history** in
[`eval-results.md`](./eval-results.md); they are development artifacts and do
not measure active online providers.

## New machine setup

API keys are encrypted with Electron `safeStorage` for the current machine and
Windows user. Settings export/import never includes keys; they must be entered
again on every machine. See [`NEW-MACHINE.md`](./NEW-MACHINE.md) for install,
build, test and provider setup steps.
