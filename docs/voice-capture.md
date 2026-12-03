# Voice capture foundation

This phase adds only the capture and trust-boundary foundation. Wake-word
detection, VAD, speech recognition, and speech synthesis are not implemented.
The model manifest is intentionally empty; no models are downloaded or loaded.

## What is enforced

- The helper is copied to an ORBIT-controlled staging directory, checked
  against the SHA-256 pins in `src/main/voice/voice-capture.ts` and
  `src/native/voice/pinned.sha256`, and launched from that staged copy. A
  missing or mismatched helper fails closed.
- The reviewed voice-helper SHA-256 is
  `aef13d1018e8aedf70894f2ca3f466cf55dc7c2742ee76b148ca7fba8b45d46a`.
- The helper emits bounded, sequenced 16 kHz mono PCM frames. The main process
  rejects malformed, incomplete, oversized, out-of-order, or excessive-rate
  output. Raw frames are not forwarded to the renderer or persisted.
- The helper has no network code and lowers its integrity level before audio
  capture. This does **not** make network denial an OS-enforced guarantee, and
  low integrity is not an AppContainer or restricted token.
- Capture is muted at startup. The configured mute hotkey, tray control, and
  Settings control stop the helper process; the watchdog does not restart it
  while muted. The kill-switch hotkey remains a separate action.
- Transcript inputs are validated as plain text and carry source `voice`
  separately from the text. They cannot supply a tier or approval. The UI
  presents the transcript for correction before routing. Voice-interaction
  cancellation stops voice routes and voice chat only; cancelling running
  tasks still requires “stop everything” or the kill-switch hotkey.
- Model files must be listed in the committed manifest and match the declared
  size and SHA-256 when resolved. The same check is required immediately before
  loading; no model loader exists yet.

## Not yet verified or implemented

- No live microphone capture was started. Microphone privacy settings, device
  selection during real capture, and low-integrity access to audio devices
  remain unverified.
- This machine's Windows version is 10.0.26300.9974. The helper compiled and
  enumerated active input devices, but only on this Windows build.
- The helper's network inactivity is a code property, not a firewall or
  AppContainer guarantee. No network-isolation claim should be made.
- The watchdog, framing checks, mute behavior, and failure handling have fake
  helper tests; these do not substitute for real-device stress testing.
- No wake-word, VAD, STT, TTS, cloud speech, raw-audio retention, or model
  download flow is part of this phase.

See [voice-licenses.md](./voice-licenses.md) for candidate component and model
licensing. Wake-word and model choices remain pending the bakeoff review.
