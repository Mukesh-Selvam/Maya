# Voice component and model license inventory

This is a candidate inventory, not authorization to redistribute any third-party
binary or model. The application must record the license and provenance of each
specific model artifact before it can be enabled. Code licenses do not
automatically apply to weights, training data, or voices.

| Candidate                                      | Component/code license                                                                 | Model or voice license                                                                                             | Redistribution and use notes                                                                                                                                                                                   |
| ---------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows WASAPI capture                         | Windows API; helper code is ORBIT code                                                  | No model                                                                                                           | No third-party package is planned. Do not redistribute Windows system DLLs.                                                                                                                                    |
| openWakeWord                                   | Apache-2.0 repository code                                                             | Check the exact model and all included feature-extractor assets individually                                       | Code may be redistributed with its license and notices; model redistribution is blocked until each artifact's license and provenance are recorded. Custom training data must also be licensed.                 |
| Picovoice Porcupine                            | Proprietary SDK; account and AccessKey required                                        | Custom `.ppn` keyword files and language models are governed by Picovoice terms                                    | Do not redistribute SDK binaries or keyword files without terms authorizing ORBIT's distribution. Current commercial pricing and offline activation terms require confirmation with Picovoice.                  |
| sherpa-onnx                                    | Apache-2.0 repository code                                                             | Each ONNX model has its own license                                                                                | Code redistribution requires preserving Apache notices; model redistribution is individually gated on its model card/license.                                                                                  |
| Silero VAD                                     | MIT repository code                                                                    | Verify the exact ONNX/other weight artifact and provenance                                                         | Do not assume the code license grants rights to redistribute a separately hosted model.                                                                                                                        |
| whisper.cpp                                    | MIT repository code                                                                    | Whisper weights are published by OpenAI under MIT; verify the exact converted artifact and source before packaging | Preserve notices for code and weights. Record exact model file, upstream URL, byte size, checksum, and download date.                                                                                          |
| faster-whisper / CTranslate2                   | MIT repository code for faster-whisper; verify the exact CTranslate2 build and notices | Uses Whisper model weights; verify the exact artifact as above                                                     | Redistribution requires preserving notices for both software components and the selected model. Not selected for the initial Windows helper.                                                                   |
| Windows installed speech voices (SAPI/OneCore) | Windows-provided APIs                                                                  | The installed voice is licensed with Windows or its provider                                                       | ORBIT should use only voices installed for offline use. Do not copy or redistribute Windows voice packs. Some online voices may require network access and must remain disabled.                                |
| Piper (current OHF-Voice project)              | GPL-3.0-or-later                                                                       | Each voice has its own dataset license and training lineage                                                        | GPL obligations may affect distributing ORBIT with the engine. Some common voices have restrictive source-data terms; voice model cards and ancestry must be reviewed. Do not redistribute an unreviewed voice. |
| Piper (archived rhasspy project)               | MIT repository code; archived                                                          | Voice licenses remain model-specific                                                                               | Archive status makes it a poor maintenance choice. MIT code does not grant rights to the voice files.                                                                                                          |
| eSpeak NG (possible phonemizer)                | GPL-3.0-or-later                                                                       | Voice/data assets are separately licensed                                                                          | Redistribution may impose GPL obligations; not selected unless licensing is reviewed.                                                                                                                          |

The active Piper project's licensing guide specifically warns that a voice's
dataset license does not necessarily describe its training lineage or grant
rights to the weights. Commercial redistribution requires a review of that
lineage and, where needed, legal advice.

## Model manifest policy

[`../src/main/voice/model-manifest.json`](../src/main/voice/model-manifest.json)
is the committed source of truth for model artifacts ORBIT is permitted to load.
For each enabled artifact it must contain its upstream URL, license identifier
and notice URL, exact byte size, SHA-256, and the date that metadata was
verified. The main process verifies the file after download and again
immediately before loading it. Missing, stale, unlisted, size-mismatched, or
hash-mismatched artifacts fail closed.

The initial manifest intentionally contains no model artifacts: the wake-word
bakeoff and final STT/VAD/TTS model selections are pending. No candidate weights
will be downloaded, loaded, or redistributed before that decision. An empty
manifest is not permission to load an unlisted model.

## Sources checked

- [openWakeWord repository and training notes](https://github.com/dscripka/openWakeWord)
- [Porcupine Windows/Node.js requirements and custom keyword flow](https://picovoice.ai/docs/quick-start/porcupine-nodejs/)
- [sherpa-onnx repository](https://github.com/k2-fsa/sherpa-onnx)
- [whisper.cpp repository](https://github.com/ggml-org/whisper.cpp) and [OpenAI Whisper](https://github.com/openai/whisper)
- [faster-whisper repository](https://github.com/SYSTRAN/faster-whisper)
- [current Piper engine](https://github.com/OHF-Voice/piper1-gpl), [Piper voice licensing guide](https://github.com/OHF-Voice/piper1-gpl/blob/main/docs/LICENSING.md), and [archived Piper repository](https://github.com/rhasspy/piper)
- [Silero VAD repository](https://github.com/snakers4/silero-vad)
