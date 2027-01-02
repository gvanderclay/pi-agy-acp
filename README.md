# pi-agy-acp

A [Pi](https://docs.pi.dev/latest/) provider (`agy-native`) that runs Google's
stock Antigravity CLI (`agy acp`) inside Pi. Antigravity keeps its own system
prompt, built-in tools, and conversation state; Pi provides the UI, permission
gating, and optional opt-in MCP projection for non-builtin Pi extension tools.

## Requirements

- **Pi** `>= 1.10.0` (verified against `1.10.0`) on **Node** `>= 22.19.0`.
- **Antigravity CLI (`agy`)** `1.6.x` (`1.6.2` CLI checked), installed on `PATH`
  or pointed to by `PI_AGY_ACP_BIN`.

## Installation & Sign-In

Add the package to `~/.pi/agent/settings.json` under `packages`:

```json
"git:github.com/gvanderclay/pi-agy-acp"
```

Reload Pi with `/reload` and select an `agy-native/*` model with `/model`.

### Isolated ACP profile

The provider launches:

```sh
agy acp --process-per-session --gemini-dir ~/.pi/agent/agy-native
```

(`--sandbox` is added when `"sandbox": true` is configured, and
`--process-per-session` can be turned off with `"processPerSession": false`.)

Using `--gemini-dir ~/.pi/agent/agy-native` keeps Pi's Antigravity settings,
hooks, skills, MCP servers, and conversations separate from your terminal CLI
folder (`~/.gemini`). Repository `AGENTS.md` and `.agents/` files still load
normally.

On a local desktop machine, sign-in is typically shared via the system keyring.
Over SSH (including tmux inside SSH), or whenever Pi's isolated profile is
signed out, sign it in separately in a terminal:

```sh
agy acp --gemini-dir ~/.pi/agent/agy-native --login
```

You can also run `/agy login` inside Pi to print the exact command for your
resolved `agy` binary and profile directory; Pi never runs login for you.

## `/agy` Commands

| Command | Behavior |
| --- | --- |
| `/agy status` | Shows the current ACP session, Antigravity's reported context usage and Pi's separate local transcript estimate. Also lists the `agy` binary and version, account tier, permission and execution modes, sandbox, additional directories, projected MCP tools, `sideRequestModel` and `useG1Credits` notice. |
| `/agy doctor` | Checks Pi session and permission readiness. For an optional side model, reports whether Pi knows the model and has authentication configured, without testing its credentials. Also checks the binary, `agy --version`, ACP capabilities, temporary `session/new` auth probe, `pi-gate` hook and Node, configured MCP tools, `useG1Credits`, workspace `.agents/`, ToS configuration and debug log path. Skips the ACP auth probe and MCP self-test during active turns. Never sends a model prompt. |
| `/agy usage` | Queries live session context/tokens and refreshed 5-hour/weekly quota for Pi's isolated ACP profile via ACP `/usage` (zero model tokens when advertised in `available_commands_update`). Falls back to `agy usage --json` (which reports the **default CLI account**) while a turn is active or on older `agy` versions. Emits `agy-native:usage` on Pi's event bus. |
| `/agy mode [default\|accept-edits\|auto\|plan] [--save]` | Displays or switches Antigravity's native ACP execution mode for the current session (only while idle). Pass `--save` to also persist `agyMode` in `~/.pi/agent/agy-native.json`. Mode is re-applied after `session/resume`, `session/fork`, and `session/load`. |
| `/agy sessions` | Lists Antigravity sessions for the current `cwd` via ACP `session/list`. In interactive mode on an idle, fresh empty Pi branch (`/new`), lets you pick a session to attach via ACP `session/load` (replaying streamed history into the Pi session when emitted) so your next prompt continues it. |
| `/agy commands` | Lists native Antigravity slash commands advertised via `available_commands_update`. |
| `/agy run /<cmd> [args]` | Validates `/<cmd>` against Antigravity's advertised commands (with dynamic `<TAB>` completion) and executes it on the active ACP session. |
| `/agy btw <question>` | Asks a quick side question in a throwaway ACP `session/fork` of the current conversation and immediately closes the fork — zero impact on main history or prompt prefix cache. |
| `/agy bg` (alias `/agy tasks`) | Lists running and recent ACP background tasks and subagents (with elapsed time, status, and last output line); in interactive mode lets you inspect details or ask Agy to check/stop a running task via `manage_task`. |
| `/agy credits` | Inspects `useG1Credits` in Pi's isolated Antigravity settings file so paid AI credits aren't spent unexpectedly. |
| `/agy restart` | Disposes the warm `agy acp` worker while idle so the next turn spawns a fresh process (e.g. after `agy update`) and reconnects via `session/resume`. |
| `/agy login` | Prints the isolated ACP profile sign-in command (`agy acp --gemini-dir ~/.pi/agent/agy-native --login`) without executing it. |
| `/agy logout` | Signs out of Pi's isolated ACP profile via official ACP `auth/logout` and disposes the warm worker. |

Running `/agy` or `/agy help` prints this command summary.

## Configuration

All configuration is global-only in `~/.pi/agent/agy-native.json` (never read
from repository files). When the file is absent, `agy-native` runs stock Agy
with Pi permission gating and no MCP server.

```json
{
  "permissions": "pi",
  "sandbox": false,
  "agyMode": "default",
  "mcpTools": ["delegate", "delegation_*", "session_mail_*"],
  "systemPromptSections": ["squire_delegate_task", "squire_parent_delegation"],
  "sideRequestModel": "openai/gpt-4o-mini",
  "processPerSession": true,
  "idleReleaseMinutes": 30,
  "mcpPreDetachMs": 0,
  "mcpProgressIntervalMs": 15000,
  "forwardSlashCommands": false
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `permissions` | `"pi" \| "agy"` | `"pi"` | Permission engine for Agy's built-in tools (`pi` uses the `pi-gate` `PreToolUse` hook; `agy` uses Agy's native permission prompts). |
| `sandbox` | `boolean` | `false` | Passes `--sandbox` to `agy acp` to run terminal commands in Agy's OS sandbox. |
| `agyMode` | `"default" \| "accept-edits" \| "auto" \| "plan"` | unset | Default ACP execution mode applied to new, resumed, forked, and loaded sessions. |
| `mcpTools` | `string[]` | `[]` | Exact names or `*`-glob patterns of Pi extension tools to project over the local `host` MCP server. |
| `systemPromptSections` | `string[]` | `["squire_delegate_task"]` | Pi system prompt section keys (alongside `--append-system-prompt`) forwarded via `_meta.antigravity.systemPrompt.append`. |
| `sideRequestModel` | `"<provider>/<modelId>"` | unset | Opt-in non-Agy model for stateless Pi side requests (titles, summaries, handoffs). Rejects `agy-native/*` and Pi virtual/router models. |
| `processPerSession` | `boolean` | `true` | Passes `--process-per-session` to `agy acp`. |
| `idleReleaseMinutes` | `number` (integer `>= 0`) | `30` | Releases idle `agy acp` workers after this many quiet minutes (`0` disables). Deferred during active turns, temporary probes, or observed activity; the next turn transparently resumes via `session/resume`. |
| `watchdogIdleMs` | `number` | `900000` | Idle stall timeout for an active turn with no ACP updates (`0` disables; positive values clamp to `10000`–`3600000` ms). Runs in 60s sleep-safe slices and pauses while waiting on Pi approvals, MCP calls, open foreground tools, permission/elicitation dialogs, or active Agy subagents/tasks. |
| `mcpPreDetachMs` | `number` | `0` | Optional early-detach timer before Agy's ~180s MCP timeout. `0` disables; positive values clamp to `5000`–`175000` ms. |
| `mcpProgressIntervalMs` | `number` | `15000` | Interval for SSE progress/keepalive frames on open MCP calls. Clamped to `1000`–`60000` ms. |
| `contextWindow` | `number` | unset | Optional context window override, clamped to `65537`–`1048576`. Defaults are `512000` (Gemini), `200000` (Claude), and `128000` (GPT). |
| `forwardSlashCommands` | `boolean` | `false` | When `false`, leading `/` on a user prompt is prefixed with `\u200b` so paths like `/var/log/app.log` or prose starting with `/plan` are not parsed as Agy slash commands. |
| `syncSessionTitle` | `boolean` | `true` | Auto-names unnamed Pi sessions from ACP `session_info_update.title`. Set `false` to keep external naming extensions in charge. |
| `additionalDirs` | `string[]` | `[]` | Extra directories passed to `agy acp --add-dir` (global config only). |
| `retryStormLimitMs` | `number` | `60000` | Tails `agy acp --log-file` while a turn is in flight and fails fast if sustained silent 429/5xx retries exceed this window (`0` disables; positive values clamp to `10000`–`300000` ms). |
| `warnOnCredits` | `boolean` | `true` | Warns on session start if `useG1Credits` is enabled in Pi's isolated Antigravity settings. |
| `captureSubagentToolOutput` | `boolean` | `false` | Registers `PostToolUse` in `pi-gate` to mirror native Agy subagent tool outputs (`agy >= 1.5.22`). Off by default to avoid spawning a hook process after every top-level tool call. |

### Environment variables

- `PI_AGY_ACP_BIN`: explicit path to the `agy` binary (default lookup: `PATH`,
  `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`).
- `PI_AGY_ACP_DEBUG=1`: writes redacted daily rotating debug logs (`0o600`) to
  `~/.pi/agent/cache/agy-native/debug-YYYY-MM-DD.log`.
- `PI_AGY_TRACE=1`: records redacted raw ACP `session/update` frames to
  `~/.pi/agent/cache/agy-native/trace-YYYY-MM-DD.jsonl`.
- `PI_AGY_ACP_LIVE=1`: opts in to live tests (`test/live-*.test.ts`). Because
  `pnpm test` runs `test/*.test.ts`, inheriting `PI_AGY_ACP_LIVE=1` in your
  shell will also run live tests during `pnpm test` or `pnpm check`.

## Permissions & Tool Mapping

### `permissions: "pi"` (default)

On first use, the provider installs a `pi-gate` `PreToolUse` entry in
`~/.pi/agent/agy-native/config/hooks.json` (preserving other entries) pointing
to `~/.pi/agent/cache/agy-native/pi-gate-hook.mjs`. The script posts hook
inputs to an ephemeral loopback HTTP gate server (`PI_AGY_GATE_URL`) owned by
the Pi session; if `PI_AGY_GATE_URL` is unset (for example, `agy` run outside
Pi or in `permissions: "agy"`), the script answers `allow`.

Each Agy tool call appears in Pi as a corresponding tool call so Pi's
permission rules, auto-mode, and approval dialogs apply:

| Agy tool | Registered Pi tool | Arguments |
| --- | --- | --- |
| `run_command` | `agy_command` | `{ command, cwd, subagent? }` |
| `read_file`, `view_file` | `read` (Pi built-in) | `{ path }` |
| `edit_file` | `agy_edit` | `{ path, oldText?, newText?, subagent? }` |
| `write_file` | `agy_write` | `{ path, content?, overwrite?, append?, subagent? }` |
| `search_web` | `agy_search_web` | `{ query, subagent? }` |
| `invoke_subagent`, `define_subagent`, `manage_subagents` | `agy_invoke_subagent` | `{ tool?, arguments, subagent? }` |
| `send_message` | `agy_send_message` | `{ arguments, subagent? }` |
| `manage_task` | `agy_manage_task` | `{ action?, taskId?, arguments, subagent? }` |
| Any other Agy tool | `agy_tool` | `{ tool, arguments, path?, subagent? }` |

To apply shell permission rules to `agy_command`, configure it as a shell tool:

```json
{
  "shellTools": {
    "agy_command": {
      "commandArgument": "command",
      "workdirArgument": "cwd"
    }
  }
}
```

- **Headless Pi readiness & RPC dialogs:** in Pi 1.10, `ctx.hasUI` is `true`
  for both TUI and RPC modes (RPC clients must handle permission dialogs), while
  print and JSON modes are headless (`!ctx.hasUI`). In headless sessions,
  `pi-gate` fails closed and denies native Agy tool approvals unless a Pi
  permission extension has announced readiness for that session via
  `permissions:ready` (`{ sessionId }`) on Pi's event bus. That readiness gate
  applies only to native Agy tool approvals (not projected `mcp_host_*` calls,
  which are auto-approved at `pi-gate` before Pi runs the underlying tool) and
  does not enable headless elicitation forms.
- **No active turn:** tool calls arriving outside an active Pi turn (or on
  temporary sessions) are denied.
- **Subagent calls:** gated through the same approval tools and tagged with
  `subagent: true`.
- **Own MCP tools:** `mcp_host_*` calls are auto-approved at `pi-gate` so they
  are not double-prompted before Pi executes the underlying extension tool.

### `permissions: "agy"`

Delegates built-in tool approvals to Antigravity's native permission engine.
ACP `session/request_permission` requests are shown via Pi's UI when
`ctx.hasUI` is `true` (TUI and RPC; RPC clients must handle dialogs) and fail
closed (`false`) in headless print/JSON modes. Existing `pi-gate` entries in
`hooks.json` are left intact so concurrent `permissions: "pi"` sessions keep
working.

## Selective MCP Projection (`host`) & Guardrails

When `mcpTools` is non-empty and matches active or deferred Pi extension tools,
the provider starts an ephemeral loopback Streamable HTTP MCP server named
`host` (`http://127.0.0.1:<port>/mcp`) and attaches it to ACP sessions with
`antigravity/alwaysLoad: true`.

- **Allowlist & reserved tools:** built-in Pi file/search/shell tools (`read`,
  `write`, `edit`, `bash`, `codemode`, `grep`, `find`, `ls`), tools marked
  `sourceInfo.source === "builtin"` (or `builtin:` paths), and `agy_*` approval
  tools are never projected—even if `mcpTools` contains `"*"`.
- **Loopback security:** both the `host` MCP server and the `pi-gate` server
  bind to `127.0.0.1`, require loopback `Host` (and loopback `Origin` when
  present), verify per-session random tokens with `timingSafeEqual`, and cap
  request bodies at 4 MiB.
- **Guardrails & honest limits:**
  - `mcpPreDetachMs` defaults to `0` (disabled) so synchronous tools (such as
    `pi-session-mail`) do not drop late replies.
  - Periodic SSE `notifications/progress` (when Agy sends a `progressToken`)
    and `: keepalive` comments (`mcpProgressIntervalMs`, default `15000` ms)
    keep the HTTP stream active, **but are not guaranteed to extend Agy's
    ~180s MCP client deadline**.
  - Enabling `mcpPreDetachMs` (`5000`–`175000` ms) settles the open MCP HTTP
    call with an interim detachment notice before Agy's 180s timeout, keeps
    tracking Pi's running tool promise, and delivers the final result to Agy
    in a follow-up prompt once Pi finishes (adding zero extra MCP tool
    declarations).
  - MCP tool results exceeding Antigravity's empirical 10,240-byte output cap
    are automatically guarded: oversized text is spilled to a `0o600` temp file
    with a 60% head + 40% tail preview and path pointer, oversized images are
    replaced with an explicit model-facing notice, and Agy-injected metadata
    keys (`toolSummary`, `toolAction`, `explanation`, `waitForPreviousTools`)
    are stripped unless declared in the Pi tool's schema.

## Sessions, Model Switching, Forking & Compaction

- **Same-provider switching (`agy → agy`):** switching between `agy-native/*`
  models (e.g. `gemini-4-neon` → `gemini-helium`) or changing thinking effort
  (`off`/`none`, `low`, `medium`, `high`, `xhigh`, `max` as advertised) updates
  the active ACP session natively via `session/set_config_option` with full
  server-side history preserved and zero handoff overhead.
- **Cross-provider switching (Paseo-style bounded handoff, no raw replay):**
  selecting another model alone does not disturb Antigravity—switching back
  before another provider answers reuses the warm ACP session untouched. Once
  another provider has answered:
  - **`other → agy`:** `model_select` shows an info notice, and your first
    message starts a fresh ACP session (`session/new`) with a bounded
    `<chat-history-summary>` (at most 80 items / 100,000 chars; thinking blocks
    and raw tool outputs stripped; each tool call summarized to a single <=200
    char line; Pi session file path included).
  - **`agy → other → agy`:** keeps/resumes the existing Agy ACP session
    (preserving its earlier history and prefix cache) and prepends a bounded
    `<chat-history-summary>` covering only the intervening foreign turns.
  - Subsequent turns send only the new user prompt. Failed `session/resume` or
    `session/fork` still fails fast without replaying history.
- **Reuse, resume, `/fork`, and `/tree`:** each Agy reply records its ACP
  session ID (and optional message ID). Subsequent turns reuse the currently
  bound worker/session in place, and reconnect via `session/resume` after a
  restart or idle release. Forked Pi sessions and `/tree` rewinds use official
  ACP `session/fork` (with the recorded message ID when rewinding before the
  tip). If `session/resume` or `session/fork` fails, the turn fails fast instead
  of replaying history.
- **Compaction & session titles:** use `/agy compact` (or `/agy run /compact`)
  to explicitly run bare ACP `/compact` (compact-and-stop, without appending
  instructions that would trigger Antigravity's compact-and-continue turn).
  In TUI mode, `/agy compact` (along with `/agy run` and `/agy btw`) displays a
  live progress spinner with elapsed time and `Esc` cancellation, records a
  durable `agy-native-compacted` checkpoint card in the Pi transcript, and emits
  `agy-native:compacted` (ignoring the summarizer call's own pre-compaction
  `usage_update` so statuslines clear stale usage and show `compacted` until
  the next turn reports the new window size). Pi's automatic
  threshold/non-retry overflow compactions are cancelled cleanly so Pi does not
  wipe its local copy while Antigravity manages its own checkpoints, and Pi's
  `/compact` stays local to Pi so programmatic `ctx.compact()` calls from memory
  extensions cannot reset Antigravity's session or prompt prefix cache behind
  your back. `compactionSummary` and `branchSummary` entries are filtered out
  before Agy sees them (post-mark `/tree` branch summaries are forwarded once).
  When Agy emits `session_info_update.title` for the bound session, unnamed Pi
  sessions are auto-named via `pi.setSessionName()`.
- **Turn control & background tasks:** `Esc` cancels the active ACP turn. Typing while Agy waits on a background task or subagent yields the Pi stream slice after a short quiet window (`steer_yield`) and delivers your message via concurrent ACP steering without cancelling background work. When Agy backgrounds a `run_command`, `agy_command` detaches immediately so Pi's tool loop stays unblocked. When a background task finishes while Pi is idle, `pi-agy-acp` promotes the autonomous wakeup into a real Pi turn so output streams normally and `pi-gate` can approve follow-up tool calls.

### Background task results

A detached `agy_command` result acknowledges detachment, **not a successful
exit**. Its `details.task` records the last observed status, ACP `toolCallId`,
and `taskId` when Agy supplied one. On a terminal update for tracked background
work, Pi saves an `agy-native-task` transcript entry with the ACP session,
identifiers, status, observation times and any exit code. These entries omit the
command and output and don't start a turn. Zero and nonzero exits are reported
as `completed` and `failed`; cancellation stays `cancelled`. A completion
without an exit code leaves the command outcome `unknown`. Disappearance from
an activity list is not a terminal update.

If Agy returns an empty `manage_task` status result, Pi shows its last
observation only for a unique, exact `taskId` in the same ACP session's running
or recent activity (10 recent entries by default). An ACP tool call or terminal
ID is **not** a task ID. Without an explicit link, or after tracking resets,
status stays `unknown`. Pi doesn't poll, guess from command text, or ask the
model for a status. `/agy bg` can still ask Agy on explicit request, using
identifiers rather than copying the command into the prompt.

## Side Requests & `sideRequestModel` Disclosure

A delegate's first task is a conversation, even if it arrives during Pi startup.
If Pi identifies an agent-loop request but the adapter cannot match it to a live
turn, the request fails rather than sending the conversation to a side model.

Stateless Pi side requests (titles, summaries, handoffs, etc.) **never** run on
Antigravity:

- **Default (`sideRequestModel` unset):** side requests fail fast with an error
  explaining how to configure `sideRequestModel`.
- **Explicit opt-in (`"sideRequestModel": "<provider>/<modelId>"`):** delegates
  stateless side requests through Pi's model registry using that provider's own
  authentication. `agy-native/*` targets and Pi virtual/router models are
  rejected, and recursive re-entry is blocked.
- **Data disclosure:** opting in to `sideRequestModel` sends the side request's
  system instructions, prompt, and whatever conversation messages/context Pi
  includes in that side request to the configured non-Antigravity provider.

## UI, Elicitation, Plan & Activity Widgets

- **Tool renderers & streaming:** `agy_command`, `agy_edit`, `agy_write`,
  `agy_search_web`, `agy_invoke_subagent`, `agy_send_message`, `agy_manage_task`,
  and `agy_tool` stream partial output via `onUpdate`, display elapsed
  durations, show the tail of successful commands and the first diagnostics of
  unsuccessful ones, render collapsed `agy_edit` diffs and syntax-highlighted
  `agy_write` previews, and
  register defensive `ToolInputFormatter`s with `@gotgenes/pi-permission-system`
  when installed. Native Agy `ask_question` (`interaction_*`) requests route to
  interactive Pi dialogs even in `permissions: "pi"` mode.
- **Command results:** a nonzero shell exit marks the Pi result as unsuccessful
  and shows the exit code separately from ACP failures and permission denials.
  If Antigravity truncates output, expand the result to see its full-output file
  reference. Pi does not open the file automatically. Native actions without
  output get a short description when the action is known.
- **Interactive forms (ACP elicitation):** supports ACP form elicitation
  (`mode: "form"` or omitted) for flat object schemas with `string` (including
  `enum`, `enumNames`, `oneOf`/`anyOf` titled options, `minLength`, `maxLength`),
  multi-select `array` (`items` enum/`oneOf`/`anyOf` with `minItems`/`maxItems`),
  companion `_other` field folding, `default` values, `number`/`integer`
  (`minimum`, `maximum`), `boolean`, or empty-object confirmations serialized
  through a FIFO dialog mutex.
  - *Limitations:* URL-mode elicitations, nested objects, unsupported schema
    keywords, headless print/JSON sessions (`!ctx.hasUI`), and cancelled turns
    fail closed with `{ action: "cancel" }`.
- **Read-only activity, plan & autonomous cards:** displays running native Agy
  subagents and background tasks (`agy-activity`), ACP `plan` (`update_steps`)
  checklists (`agy-plan`), and out-of-turn `"Antigravity · on its own"` cards.
  The working indicator distinguishes running tools, permission prompts,
  interactive questions, extension tools and waits for a response.
  Also emits `agy-native:context` (`{ used, size, sessionId }`) and
  `agy-native:usage` events on `pi.events` for statusline and usage extensions.

## ToS Compliance Boundary

This table summarizes **auditable technical behavior** implemented in `src/`
and asserted in `test/tos-policy.test.ts`. It is a technical boundary
description, not legal advice, a guarantee of compliance, or an endorsement by
Google.

| Boundary | Technical behavior in `pi-agy-acp` |
| --- | --- |
| Stock binary & auth | Spawns stock `agy acp` with honest `clientInfo` (`pi-agy-acp`) for model turns and sessions (plus `agy --version` and `agy usage --json` for read-only diagnostics/quota). Never reads, copies, or forwards OAuth/credential/token files; never sets `SSH_CONNECTION`; never runs login automatically. |
| Prompt & built-in ownership | Never passes `--agent`, `--dangerously-skip-permissions`, or `--include-default-customizations=false`. Only appends configured role sections and `--append-system-prompt` via `_meta.antigravity.systemPrompt.append`. Built-in Pi tools (`read`, `write`, `edit`, `bash`, `codemode`, `grep`, `find`, `ls`, `builtin:*`) and `agy_*` are never projected over MCP. |
| No stateless Agy proxying | Stateless side requests never execute on `agy-native`; they fail fast by default or delegate to an explicitly configured non-Agy, non-virtual `sideRequestModel`. |
| Conversation state ownership | Uses official ACP `session/new`, `session/resume`, `session/fork`, `session/list`, and `session/load`. Contains no SQLite access and never falls back to raw transcript replay on failed `resume`/`fork`. Cross-provider switches use a one-time, Paseo-style bounded `<chat-history-summary>` (80 items / 100k chars, no thinking or raw tool outputs). |
| Extension boundaries | Uses only official ACP JSON-RPC, official `PreToolUse` hooks (`config/hooks.json`), and an opt-in token-authenticated loopback HTTP MCP server (`host`). Activity UI reads ACP updates only (no private state-file polling). |
| Security & headless defaults | Loopback `Host`/`Origin` validation, `timingSafeEqual` token auth, and 4 MiB body limits on both HTTP servers. Config is global-only (`~/.pi/agent/agy-native.json`). Headless permissions and elicitation fail closed unless explicitly authorized. |

## Development & Testing

Offline verification (zero tokens, no live Antigravity or LLM calls by default):

```bash
pnpm typecheck              # TypeScript check
PI_AGY_ACP_LIVE=0 pnpm check  # typecheck + unit/policy tests (explicitly offline)
./test/packaged-cli.sh      # pack tarball and run extension tests without checkout node_modules
```

> **Note:** `pnpm test` runs `test/*.test.ts` and inherits `PI_AGY_ACP_LIVE`
> from your environment. Normal `pnpm check` and `pnpm test` are offline by
> default, **unless `PI_AGY_ACP_LIVE=1` is exported in your shell**. Prefix with
> `PI_AGY_ACP_LIVE=0` when you want guaranteed offline verification.

Opt-in live tests (runs against real `agy acp` and **consumes real Antigravity
model tokens/quota** using `gemini-4-hydrogen` at `low` effort):

```bash
pnpm test:live              # sets PI_AGY_ACP_LIVE=1
```
