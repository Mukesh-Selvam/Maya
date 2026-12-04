# Local AI and provider behavior

ORBIT is free-first and local-first. Ollama is the default provider in a fresh
Gateway screen. The local model service runs separately on the same Windows
computer; ORBIT does not download the chat or embedding models itself.

## Implemented local models

| Use | Model | Current behavior |
| --- | --- | --- |
| Chat, Brain routing and plan generation | `llama3.2` | Requested from local Ollama at `127.0.0.1:11434`; model availability is validated and missing models produce an explicit error. |
| Memory embeddings | `nomic-embed-text` | Embeddings are requested from local Ollama and stored as vectors in SQLite for local cosine-similarity search. |
| Routing evaluation candidate | `qwen2.5:7b` | Used only when installed and explicitly selected for the recorded evaluation; not the fresh-install default. |

Install the current defaults with Ollama:

```powershell
ollama pull llama3.2
ollama pull nomic-embed-text
```

To confirm exact model requirements and errors, see
`src/main/gateway/adapters/ollama.ts`, `src/main/brain/memory-service.ts`,
`tests/gateway-adapters.test.ts` and `tests/brain.test.ts`. There is no
model download manager, signed model manifest for these Ollama models,
automatic download/verification flow or GPU resource planner. The main process
lists the configured Ollama model when available and Gemini when an enabled,
healthy key exists; it does not discover arbitrary model variants.

The continuation spec requires measuring actual CPU, cores, RAM, GPU/VRAM,
free disk and runtime availability before recommending models. ORBIT does not
yet collect that complete profile, so this guide documents only the existing
models and does not recommend additional model sizes for a user's device.

## Data flow and privacy

- Local chat and embedding requests are sent to the local Ollama service; memory
  vectors and content remain in ORBIT's local SQLite store.
- Conversation history is stored in local SQLite without encryption at rest.
  Chat requests include only the selected conversation's bounded recent
  history; the service does not add other conversations, memories or files.
  Voice transcript messages are stored only when “remember voice chat” is on.
- Memory and vectors are not sent to Gemini by the current Brain path.
- Gemini is an optional cloud provider. The API key is encrypted with Electron
  `safeStorage` in the main process; only masked key metadata is shown in the
  renderer. Gemini chat requires on-screen approval displaying the exact
  current-conversation text and provider, and may send that text to Google.
  No other conversation, memory or file is included implicitly.
- There is no OpenAI-compatible adapter yet. Cloud speech, cloud embeddings,
  STT, TTS, wake-word inference and meeting transcription are not implemented.

The application does not promise that arbitrary Ollama plugins, model server
configuration or local network exposure are controlled by ORBIT. Keep Ollama
bound to loopback and manage downloaded model licenses and storage using the
model publisher's terms.

Optional hosted free tiers may change, be rate-limited or be discontinued.
They are not a guaranteed dependency for core local functionality. Cloud
providers remain individually configured and opt-in.

## Model/routing limitations

Local inference quality depends on model version, hardware and Ollama settings.
The held-out routing results are recorded in [`eval-results.md`](./eval-results.md);
they are insufficient to treat model routing as reliable. ORBIT therefore keeps
deterministic routes first and validates every proposed tool and parameter
through the policy and manifest path. Evaluation accuracy is not a safety
guarantee.

## Troubleshooting

1. Run `ollama list` and confirm `llama3.2` and `nomic-embed-text` are present.
2. Start Ollama and verify the local service is reachable.
3. If chat fails, inspect the Gateway status/error; do not switch to cloud as a
   silent fallback.
4. If memory embedding/search fails because its model is absent, install the
   named local model and retry; ORBIT should surface the failure.
5. For routing evaluation, use `npm run eval:routing`; it requires the
   evaluation opt-in and a locally available model.
