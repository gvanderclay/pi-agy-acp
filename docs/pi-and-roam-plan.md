# Running pi-agy-acp in Pi CLI and Pi Roam

**Recommendation: keep the Pi CLI extension and add a native Pi Roam provider plugin in this repository.** Share the code that talks to `agy acp`, not the code that drives Pi's terminal UI. The target is a selectable Antigravity model in both hosts, not a tool that asks a second model to run Pi in a subprocess.

The first Roam milestone is two streamed replies in one conversation using a fake ACP process. The first usable release is for a trusted, private project on **This device**, with manual CLI sign-in, cancellation, safe continuity, and explicit approval for a small set of native tools. Antigravity still owns its system prompt, tools and conversation. Selecting it will not automatically give it access to Roam's documents, boards or code-mode tools.

## What works now

Baseline: commit `d8a757d`, package `0.2.0`, Node `24.22.3`, pnpm `10.33.0`.

| Check | Result |
| --- | --- |
| `PI_AGY_ACP_LIVE=0 pnpm check` (Pi SDK/CLI 1.10.0) | TypeScript passed; 236 tests passed, 11 live tests skipped, 0 failures. |
| Installed Pi CLI 1.11.0 | All 9 cases from `test/extension.test.ts` passed in a temporary copy without project `node_modules`, pointing the test runner at the installed CLI. Fake models/ACP only. |
| Installed `agy` 1.6.3 | The isolated, initialize-only test in `test/live-smoke.test.ts` passed: ACP v1 advertised resume, fork, close, list, load and system-prompt append. No session or model prompt. |
| Installed Pi Roam 1.10.0 | `pi-roam plugin check . --json` reports `no plugin found: list your plugins in chord.plugins`. A temporary skeleton with `chord.plugins: ["roam"]` passed the static check. This is not a runtime plugin test. |

**Try Pi CLI today:** from this checkout run `pi -e ./src/index.ts` (or use the existing installation, not both). Run `/agy doctor`, use `/agy login` to print the manual sign-in command if needed, then pick an advertised `agy-native` model with `/model`. Check `/agy status` and the active permission policy before requesting a tool. A TUI being present is not itself a policy requiring confirmation. For persistent installation see [the README](../README.md#installation--sign-in).

Not verified: the user's signed-in profile, quota, live replies, or real tool approvals. `pnpm test:live` consumes quota; keep it opt-in.

## Why simply registering the provider fails

`package.json` loads `src/index.ts` via `pi.extensions`. The extension registers `agy-native` (`src/index.ts:422`), builds a branch view, installs approval tools and arms a live turn on `context_with_system` (`src/index.ts:863`). `src/provider.ts:225` requires that signal, a matching session, and `onProviderStreamEvent`. Other calls go through the stateless side-request policy. Roam loads plugin facets, not this extension. A `models.json` entry cannot supply these lifecycle hooks or speak ACP.

An in-memory harness experiment used Roam's `/v1/worker` exports, a faux model and no network. Passing its generation options into today's provider **even after syncing the session and arming the signal** produced the side-request refusal and zero ACP starts. Setting `sideRequestModel` would route that call to a different provider, not fix the integration.

| Observed on Roam/Durable 1.10.0 | Design consequence |
| --- | --- |
| Generation provided `onPayload` and reached `GenerationTask.beforeProviderRequest`, but did not set `onProviderStreamEvent`. Manual compaction reused the same provider session ID without the generation hook. | Positively identify a generation through Roam's hook. Never treat a session ID, a final user message or a missing observer alone as permission to start ACP. |
| A fork copied assistant `responseId` markers but got a new `ProviderDoc.sessionId`. A reset kept the original provider session ID. | Fork the ACP session at the inherited mark. After a reset start fresh, even when the same worker is warm. |
| Roam's provider loader caches request code by kind; the selected provider is a thing ID, while request code receives its underlying provider ID. | Share the dispatcher only. Never share the mutable `SessionManager`, pending signal or parked approvals across conversations or provider instances. |

The last row comes from Roam's `plugins/providers/models-in-use.ts` and `plugins/providers/held-provider.ts`. Test these assumptions again through the full provider plugin, not only the in-memory harness.

## Implementation order

### 1. Protect the working CLI and prove Roam discovery

- [ ] Make the CLI executable in `test/extension.test.ts` selectable for CI. Keep the pinned 1.10 run and add 1.11 coverage plus a clean-package test. Extract a reusable fake `agy` fixture that records ACP calls and can pause, request tools, fail and exit.
- [ ] Leave `pi.extensions` and `src/index.ts` intact. Add `chord.plugins: ["roam"]` at the root and a separate `roam/` package with `plugin.json`, `plugin.ts`, `contract.ts`, `server.ts`, `worker.ts`, `web.tsx`, README and tests. Use a non-reserved name such as `gvanderclay.agy`. Make `@earendil-works/pi-roam` a peer and dev dependency there, not a CLI runtime dependency. Separate TypeScript checks; the current root glob covers all `.ts` files.
- [ ] Implement `ModelProvider` from `/v1/providers`. Supply model rows, status, refresh state, `authorize` and prompt-cache settings via `thingServer`; contribute `ModelDefinitions` on the server. Register `thingHarness` and `ModelProviderCode` on the worker. Use Roam's existing picker; add a make/settings panel for the provider. Start with a single synthetic model in tests only.

**Pass:** `pi-roam plugin check .` is clean and `testServer({ plugins: [repoRoot] })` can create the provider in a test workspace, select it, stream a synthetic answer and remove access. No `agy` required. Confirm a sibling shared-source import actually bundles from the repo root before moving code.

### 2. Connect one real generation path to fake ACP

- [ ] Separate the live turn runner in `src/provider.ts` from the CLI-only request classifier. Keep the CLI check unchanged. Reuse `src/acp-wire.ts`, prompt conversion, model selection, stream writer, session manager, turn bridge and continuity policy. Inject the `estimateTokens` dependency in `src/bridge-turn.ts` and host-specific stream/cost helpers. Roam gets pi-ai through `/v1/worker`; no CLI SDK, TUI or second runtime in its bundle.
- [ ] In the Roam dispatcher, call `onPayload` on a request-local draft **before spawning**. Use the held provider's `GenerationTask.beforeProviderRequest` hook to associate that invocation with the selected provider thing, conversation, task and `ProviderDoc` identity. Consume the association once. Validate this through the full worker; if correlation is missing or ambiguous, refuse. Do not fake a CLI observer or pass routing data to Agy.
- [ ] Set warming off and decline Agy compaction via `CompactionTask.beforeCompact` initially. Refuse title, summary, cache and other uncorrelated calls without starting ACP. Do not alter other providers' compaction. Keep Roam's sender and mention context, explicitly map applicable instructions to ACP append, and omit tool descriptions for unavailable tools. `forwardable()` currently drops all system messages.

**Pass:** a fake ACP trace shows one `session/new`, two `session/prompt` calls with only new inputs, streamed text, one clean cancellation, and no prompts from background requests. The CLI side-request and policy tests stay green.

### 3. Run stock Agy only at an authorized location

- [ ] Separate JSON-RPC framing from the direct Node `spawn` in `src/acp-client.ts:752`. Keep that launcher for Pi. In Roam resolve the conversation's `OpenHarness.location()` and `env()` and use `MachineProcesses.start` with pipes. Require provider **Use**, machine **Work**, a trusted local project and applicable device policy. Refuse missing or remote locations instead of falling back to the server's cwd. Declare the program in Roam's restriction policy.
- [ ] Give Roam its own owner-controlled profile, hook files and cache, isolated from `~/.pi/agent/agy-native`. Keep stock CLI auth; show the exact manual login command, never import credentials. Check inherited environment handling, including the CLI's existing exclusions, before enabling real launches. Do not forward request auth or arbitrary project options to the child. Check for workspace `.agents/` customizations before launch.
- [ ] Require owner opt-in for one private project, not Global: provider Use can be inherited. Make setup possible before a model is selected. Bootstrap from `BASELINE_MODELS` as unverified, then offer an explicit refresh from an authorized project worker using a temporary, tool-denied `session/new`; close it and publish validated rows to the server. Check the requested model before sending a prompt. Show signed-out, missing-binary and stale-catalog states distinctly. Opening the picker must not start Agy.
- [ ] Require the managed `PreToolUse` hook and authenticated loopback gate before a real prompt; initially deny **all** tool requests, including native ACP permissions. The CLI hook intentionally returns `allow` without a gate URL (`src/hook-gate.ts`); a Roam-managed launch must fail closed instead. Do not use native Agy permission mode as a substitute for Roam policy.

**Pass:** missing permission, failed gate, unsupported machine or untrusted folder prevents execution. A permitted local worker streams text; Stop, loss of Work/Use, location change, reload and worker shutdown close the child, pending calls and listeners. A running process does not stop automatically just because Work was revoked.

### 4. Make continuity and approvals safe across restarts

- [ ] Scope each runtime by session, conversation, provider thing, provider-session ID and location/profile. Bind only on a real change: `syncSession()` in `src/provider.ts:396` abandons parked calls. Rebuild continuity from committed assistant marks (`src/session-manager.ts:52`) and fork/reset ancestry. Test same-session model changes, idle release, resume, tip and mid-history fork, reset, and two simultaneous conversations.
- [ ] Refuse ambiguous continuation or a failed resume/fork; never replay the transcript or automatically repeat an interrupted side effect. Until cross-provider handoff is enabled, ask for a fresh conversation if another provider has answered. Never carry an ACP session across profiles or project locations.
- [ ] Adapt the existing parked `toolUse` flow in `src/bridge-turn.ts` to a dedicated, direct, model-only Roam approval tool. Start with file reads. Do **not** dispatch Roam's real `read` or `bash` to approve an operation Agy will perform. Respect disabled coding tools and reject unknown actions, unsupported subagents and sandbox overrides.
- [ ] Use `ToolTask.beforeTool`, a `notice: false` approval request and `RequestSettled` to wait for an authorized person. Bind the decision to the exact live call, arguments and location; recheck access on wake. Only an approved match releases the pending hook once. Denial, timeout, abort, changed input, lost process or restart must not release it. Show the result in the transcript and resume the same turn.

**Pass:** a controlled fixture demonstrates one execution on approval, zero on denial or stale approval, no cross-session effects and no duplicate execution after a crash. Add edits, writes and shell individually under the same tests. Block release if the gate cannot enforce these guarantees.

### 5. Package and release

- [ ] Extend `test/tos-policy.test.ts` beyond its current `src/` scan. Run both host suites, Roam's plugin checker, server/worker integration and page tests, using fake ACP by default. Check that the published files include `roam/` and shared sources if distributing one npm artifact; today's `files` list omits `roam/`.
- [ ] With explicit permission for quota use, smoke-test a disposable project on both hosts: manual sign-in, model and effort selection, two prompts, Stop, approvable read, denial, restart/resume and branch isolation. Keep debug logs redacted. Document installation from the repository root, a separate Roam profile and rollback by disabling the Roam plugin without changing Pi CLI.

**After the first release:** add Roam equivalents for doctor/usage, forms, activity and plan cards, then bounded cross-provider handoff. Defer MCP projection, code-mode integration, remote machines and shared workspaces until each has an explicit access and isolation design. No generic HTTP model proxy or automatic delegation to a second provider.

## Reference points

Roam 1.10 docs: `pi.providers`, `pi:writing-plugins`, `pi:plugins` (layouts), `pi:harness` (models and environments), `pi:recipes` (tool approval and real-server testing). The shipped `src/api/v1/testing/faux-model-provider/` demonstrates the provider contracts; use it as a reference, not a runtime import.
