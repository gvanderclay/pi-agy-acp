# Antigravity (ACP)

Pi Roam provider plugin (`gvanderclay.agy`) that runs the stock Antigravity CLI
(`agy acp`) in a private, local session on **This device**.

## Installation

Install the plugin from the repository root (which declares `"chord": { "plugins": ["roam"] }`):

```sh
pi-roam plugin check /path/to/pi-agy-acp
```

Then enable the `gvanderclay.agy` plugin in Pi Roam, create an **Antigravity (ACP)**
provider inside a private local session, and enter the absolute path to your
trusted local project folder.

## Profile & Sign-In

Each Roam session uses its own isolated Antigravity profile under:

```text
~/.config/pi/agy-roam/<session>
```

Separate from both `~/.gemini` and Pi CLI's `~/.pi/agent/agy-native`. The
provider Settings panel prints the exact manual sign-in command:

```sh
agy acp --gemini-dir ~/.config/pi/agy-roam/<session> --login
```

Roam never runs login automatically or copies OAuth credentials.

## Boundaries & Rollback

- **Local private sessions only:** requires an owner-owned private session on
  **This device**, provider **Use**, machine **Work**, and a trusted project
  folder without workspace hooks or MCP servers.
- **Fail-closed approvals:** launches with `--sandbox` and a managed
  `PreToolUse` hook that fails closed without an active gate; only unambiguous
  file reads inside the trusted project can be requested and require explicit
  owner approval per call.
- **Manual catalog refresh:** starts from `BASELINE_MODELS` (marked unverified)
  until you click **Refresh models** in Settings.
- **Rollback:** disable or remove `gvanderclay.agy` in Pi Roam. This does not
  affect the Pi CLI extension (`src/index.ts`).

## Verification

```sh
cd roam
npm run typecheck
npm test
npm run test:page
pi-roam plugin check ..
```
