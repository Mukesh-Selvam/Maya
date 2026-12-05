# Set up ORBIT on a new Windows machine

## Prerequisites

- Windows 11 x64.
- Git for Windows.
- Node.js LTS with npm.
- The Windows .NET Framework C# compiler available to the native-helper build
  scripts. The scripts use the compiler installed with Windows/.NET Framework;
  they verify helper hashes and fail if the expected compiler or pins do not
  match.

## Install, test and build

1. Clone the repository and open its root directory in PowerShell.
2. Run `npm ci` to install the lockfile-pinned dependencies.
3. Run `npm test` to run the test suite. Native helper integrity is verified by
   the test setup.
4. Run `npm run build` to type-check and build the Electron application and
   native helpers.
5. Run `npm run dev` for development, or use the Windows packaging workflow
   documented in the root README for an installable build.

## Configure provider keys

1. Open ORBIT and go to **Gateway**.
2. Configure Gemini or an OpenAI-compatible provider, then enter its API key.
   The key is write-only in the UI and is not included in exported settings.
3. Review the provider, origin and model. Grant consent for that exact
   destination; consent expires after 30 days and can be revoked.
4. Read the provider's terms before sending private content. Prompts leave this
   machine, and free tiers may log prompts or use them for training.
5. Each Send is an explicit user action. Files, clipboard, screenshots, web
   text and CLI/tool output still require their own per-task approval showing
   the exact outbound text. Voice-originated requests are hard-denied for all
   cloud providers. Cloud voice is deferred until a reviewed-send flow exists;
   audio never leaves the machine.

Provider API keys are encrypted by Electron `safeStorage` for the current
machine and Windows user. They cannot be decrypted by another machine; enter
each key again after installing ORBIT elsewhere.

## Transfer settings

Use **Settings > Settings transfer** to export preferences and import them on
another machine. The export excludes API keys and the selected microphone
device. Imported preferences do not carry provider consent or secrets. Audio
capture stays on the device and is not sent to providers.
