# pi-antigravity-acp-provider

A [Pi](https://github.com/earendil-works/pi) provider for **Google Antigravity**, backed by its official ACP server and packaged as a Gentle Shell–ready MIT fork of [`zacbemis/pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider).

> **MIT attribution and fork notice**
> This repository is a fork of [`zacbemis/pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider), used under the MIT license. Upstream provides the original provider, standalone ACP runtime support, signed runtime update catalog, and test suite. This fork keeps that foundation and adds the Gentle Shell orchestration features below.

## What this fork adds

- **Live `orchestratorMode: "auto"`** — resolves the active Gentle Shell profile on every turn, switching between `organic`, `full-delegation`, and `default` behavior without restarting or forking Gentle Shell.
- **Eager/lazy MCP split** — `pi-bridge` packs priority Pi tools eagerly up to `48 KB`; additional tools move to the lazy `pi-ext` server and are discovered on demand.
- **Native RDD / 4R review tool bridging** — `gentle_review`, `gentle_review_capture`, `gentle_review_capture_group`, and `gentle_review_run` expose the same model-only Pi review tool surface as native Pi models through `pi-bridge` in both `organic`/`default` and `full-delegation` modes; `gentle_review_scope` stays excluded, and Pi's host-side ordinary interactive consent and authority controller remain preserved. Review tools are prioritized at tier 1 under the `48 KiB` eager `pi-bridge` budget (tier-0 `subagent_*` tools pack first when they fill that budget).
- **Deferred async subagent delivery** — `subagent_run` is forced to background mode over MCP, and `ask_antigravity` background results are delivered back into the session when they settle.
- **Lossless mid-session context continuity** — a conversation-first `180,000`-byte ACP prompt budget bounds the outgoing payload while keeping Pi's own transcript 100% lossless, using best-effort `0o600` indexed Markdown spillover files when prompt budget allows, without mutating or auto-compacting Pi's transcript. Oversized requests (`> 180 KB`), including Pi compaction prompts (`/compact`, overflow compaction, and `/tree` branch summarization), are split into sequential official-ACP UTF-8 chunks (up to `16` chunks, `<= 180,000` bytes each) instead of being rejected or truncated.
- **Full-delegation coordinator isolation** — restricted MCP tool projection, default-only permission policy, and profile-key isolation apply on both backends; the native CLI also gets an isolated `--gemini-dir` profile, provisioned `settings.json`, and suppressed permission-skip flags.

## Architecture

High-level view of the current `main-gentle-shell` ACP architecture:

```mermaid
flowchart LR
  subgraph host["Gentle Shell & Pi"]
    userPi["Gentle Shell / Pi (ODD, profiles, subagents, Engram, CodeGraph, RDD)"]
    extension["Pi Extension (extensions/index.ts — profile sync & tool hooks)"]
  end

  subgraph provider["ACP Provider Core"]
    config["Config Store (src/config.ts — orchestratorMode, nativeCliPath)"]
    runtime["ACP Runtime (src/runtime.ts — bindings, profiles, cleanup)"]
    context["Context Budgeter (src/stream/context.ts — 180 KB, newest-first, 4 KB anchor)"]
    spill["Context Spillover (src/stream/context-spill.ts — 0o600 indexed history)"]
  end

  subgraph mcp["Split MCP Bridge"]
    piBridge["pi-bridge (Eager <= 48 KB) — src/mcp/bridge.ts: core, subagent, CodeGraph, Engram"]
    piExt["pi-ext (Lazy on-demand) — src/mcp/bridge.ts: overflow & external MCP tools"]
  end

  subgraph acp["Antigravity ACP"]
    connection["ACP Connection (src/acp/connection.ts — JSON-RPC & eagerMcpServers)"]
    agyCli["Antigravity CLI (Gemini Neon via official ACP & isolated --gemini-dir)"]
  end

  userPi -->|"Routes turns and active Pi tools"| extension
  extension -.->|"Reads mode and native CLI path"| config
  extension -->|"Streams prompts with profile policy"| runtime
  runtime -->|"Builds 180 KB conversation-first prompt"| context
  context -->|"Spills full older history when compacted"| spill
  runtime -->|"Starts eager core tool server"| piBridge
  runtime -.->|"Starts lazy overflow tool server"| piExt
  runtime -->|"Sends prompt and eagerMcpServers list"| connection
  connection -->|"Streams official ACP JSON-RPC messages"| agyCli
  agyCli -->|"Calls eager Pi and subagent tools"| piBridge
  agyCli -.->|"Loads overflow tools on demand"| piExt
  piBridge -->|"Executes authorized tools inside Pi"| userPi
```

- **Host:** Gentle Shell and Pi route turns and active tools through the Pi extension.
- **ACP Provider Core:** config drives the runtime, which builds the bounded `180 KB` prompt with optional `0o600` spillover.
- **Split MCP Bridge:** eager `pi-bridge` tools stay within `48 KB`; overflow and external MCP tools load lazily from `pi-ext`.
- **Antigravity ACP:** the connection streams JSON-RPC to the official Antigravity CLI with isolated `--gemini-dir` profiles.

Native RDD/4R review tools (`gentle_review`, `gentle_review_capture`, `gentle_review_capture_group`, `gentle_review_run`) expose the exact same model-only Pi review tool surface as native Pi models through `pi-bridge`, keeping `gentle_review_scope` excluded and preserving Pi's host-side ordinary interactive consent and authority controller. They are prioritized at tier 1 under the `48 KiB` eager `pi-bridge` budget, so tier-0 `subagent_*` tools pack ahead of them when both cannot fit and unconditional eager placement is not promised. Antigravity ends any single MCP tool call after `180 s`. If one `gentle_review_run` call exceeds that ceiling, the current ACP turn's Pi tool slice has already closed (`toolUse`) while Pi finishes the call, so prefer discrete `gentle_review` + `gentle_review_capture_group` calls, or resume by `lineageId` on the next turn once Pi returns control.

## Quick Start (Gentle Shell & Pi)

1. **Install and log in with the unmodified official `agy` CLI.** Tested baseline: `agy 1.6.4`. Use the official CLI login; this provider does not extract credentials or modify the binary. Verify that `agy` is on your `PATH`:

   ```bash
   command -v agy
   ```

2. **Install this fork pinned to branch `main-gentle-shell`.** Pi's git source syntax is `git:github.com/<owner>/<repo>@<ref>`; pinning the branch keeps you on the Gentle Shell fork instead of upstream `main`.

   - **Gentle Shell:** target the Gentle Shell agent dir explicitly:

     ```bash
     PI_CODING_AGENT_DIR=~/.gentle-shell/agent pi install git:github.com/GabsCoding/pi-antigravity-acp-provider@main-gentle-shell
     ```

     Alternatively, register the package in `~/.gentle-shell/agent/settings.json`:

     ```json
     {
       "packages": [
         "git:github.com/GabsCoding/pi-antigravity-acp-provider@main-gentle-shell"
       ]
     }
     ```

   - **Vanilla Pi:** standard personal install (written to `~/.pi/agent/settings.json`):

     ```bash
     pi install git:github.com/GabsCoding/pi-antigravity-acp-provider@main-gentle-shell
     ```

   - **Local clone:** clone the fork branch and install its dependencies:

     ```bash
     git clone -b main-gentle-shell https://github.com/GabsCoding/pi-antigravity-acp-provider.git
     cd pi-antigravity-acp-provider
     npm install
     ```

     Then add the absolute clone path to `packages` in `~/.gentle-shell/agent/settings.json` (Gentle Shell) or `~/.pi/agent/settings.json` (vanilla Pi):

     ```json
     {
       "packages": [
         "/absolute/path/to/pi-antigravity-acp-provider"
       ]
     }
     ```

     For an ephemeral one-off test without registering the package, run from the clone:

     ```bash
     pi --no-extensions -e ./extensions/index.ts
     ```

   Use `pi list` to confirm the configured package.

3. **Enable `auto` orchestration.** The provider uses `agy acp` automatically when `agy` is in an absolute `PATH` directory. Edit the provider `config.json` for your host:

   - Gentle Shell: `~/.gentle-shell/agent/antigravity-acp-provider/config.json`
   - Vanilla Pi: `~/.pi/agent/antigravity-acp-provider/config.json`

   ```json
   {
     "orchestratorMode": "auto"
   }
   ```

   Create the `antigravity-acp-provider` directory first if it does not exist yet. If `agy` is not on the `PATH` that Pi sees, or you want a specific binary, set `"nativeCliPath": "/absolute/path/to/agy"` in the same file or override it with `AGY_ACP_CLI`:

   ```bash
   AGY_ACP_CLI="$(command -v agy)" pi
   ```

   `nativeCliPath` and `AGY_ACP_CLI` must be the absolute path to an executable `agy` CLI; an invalid path fails instead of falling back to another runtime or account. Without an `agy` CLI, no runtime is selected unless you choose the standalone one, for example with `AGY_ACP_CLI=""`. See [Runtime selection](#runtime-selection).

4. **Restart Gentle Shell / Pi and verify.** Run `/antigravity-acp setup` to verify the runtime and auth setup and refresh discovered `antigravity-acp-cli` models, then pick an `antigravity-acp-cli` model in `/model`. `/antigravity-acp doctor` only displays diagnostics; on the native `agy` backend it reports authentication as managed by `agy` and not checked. You can also set the mode interactively with `/antigravity-acp orchestrator auto`.

   For Pi auto-compaction, keep `"compaction": { "enabled": true }` in the host `settings.json` (`~/.gentle-shell/agent/settings.json` for Gentle Shell, `~/.pi/agent/settings.json` for vanilla Pi; Pi's default is `true`):

   ```json
   {
     "compaction": {
       "enabled": true
     }
   }
   ```

> **Permission default:** `permissions` defaults to `"default"`, which asks before sensitive operations. `"yolo"` allows Antigravity-native commands and edits without confirmation and requires an explicit opt-in through `/antigravity-acp permissions yolo` or `config.json`. An invalid value or corrupt config fails closed to `"default"`. `full-delegation` automatically suppresses `--dangerously-skip-permissions`.
>
> **Upgrading:** earlier versions defaulted to `"yolo"` and could save it to `config.json`. A saved value is kept, and each interactive session start shows a warning while it is `"yolo"`; run `/antigravity-acp permissions default` to reset it. Automatic migration from another Pi profile (`~/.pi/agent`) or the legacy `gemini-acp-provider` directory never inherits `"yolo"`: it is downgraded to `"default"`, so `"yolo"` always requires explicit opt-in on the target profile.
>
> **Upgrading without `agy`:** earlier versions used, and could download, the standalone runtime when no `agy` CLI was found. That now needs an explicit choice; see [Upgrading from the implicit standalone fallback](#upgrading-from-the-implicit-standalone-fallback).

## Commands

Type `/antigravity-acp ` in Pi for subcommand completion. Running `/antigravity-acp` with no arguments defaults to `doctor`.

| Subcommand | What it does |
| --- | --- |
| `setup` | Runs the setup wizard to verify auth/runtime and refresh discovered models. |
| `doctor [--verbose]` | Shows provider, runtime, auth, session, quota, and usage diagnostics; `--verbose` adds redacted stderr and diagnostics paths. |
| `status` | Shows the same runtime/session/usage summary as non-verbose `doctor`. |
| `quota` | Shows Antigravity quota and process usage metrics. |
| `update` | Installs the latest signed managed runtime release; alias: `update-runtime`. |
| `updates [automatic\|notify\|manual]` | Shows or sets the managed runtime update mode. |
| `permissions [default\|auto-edit\|yolo]` | Shows or sets the permission mode; without an argument it opens a selector. |
| `tool-activity [off\|compact\|full]` | Shows or sets Antigravity tool activity display; without an argument it opens a selector. |
| `orchestrator [default\|auto\|organic\|full-delegation]` | Shows or sets the orchestrator mode. `auto` follows the active Gentle Shell profile each turn. |
| `readonly [on\|off]` | Shows or toggles read-only delegation: every `ask_antigravity` run uses `--sandbox --mode plan` and a conflicting `mode` is refused. |
| `tools` | Shows which Antigravity built-in tools are enabled or disabled. |
| `runs` | Lists background runs in flight. |
| `stop [runId]` | Stops one background run, or every run when no id is given. |
| `tasks` | Lists Antigravity `task-<N>.log` files, newest first, with liveness. |
| `tasks tail <id>` | Shows the last lines of one task log. |
| `artifacts [conversationId]` | Lists files Antigravity produced for a conversation. |
| `artifacts open <n>` | Opens the nth artifact with the platform handler. |
| `logout` | Clears this Pi profile's Google login and saved ACP sessions; aliases: `account`, `switch-account`. For the native CLI backend, prints `agy` auth guidance instead; with no runtime selected, it deletes nothing and explains how to choose one. |
| `qualify` | Runs the setup/qualification wizard (same flow as `setup`). |

`/gemini-acp` remains a deprecated command alias for `/antigravity-acp`.

## Configuration

Settings live in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json` — `~/.gentle-shell/agent/antigravity-acp-provider/config.json` for Gentle Shell, or `~/.pi/agent/antigravity-acp-provider/config.json` for vanilla Pi. Saved ACP session bindings live beside it in `sessions.json`; utility sessions use `utility-cwd/` beside the config so discovery, quota, and auth do not write into your workspace.

| Key | Default | Description |
| --- | --- | --- |
| `orchestratorMode` | unset (resolves to `default`) | `default`, `auto`, `organic`, or `full-delegation`. See [Operating modes](#operating-modes). |
| `nativeCliPath` | unset (finds `agy` on `PATH`) | Absolute path to an executable `agy` CLI. `AGY_ACP_CLI` overrides it when set, even to an empty string. |
| `permissions` | `"default"` | `"default"`, `"auto_edit"`, or `"yolo"`. `"yolo"` is an explicit opt-in; invalid values and corrupt config files fail closed to `"default"`. |
| `runtimeUpdates` | `"automatic"` | `automatic`, `notify`, or `manual` for the managed runtime. See [Runtime Updates](docs/RUNTIME-UPDATES.md). |
| `toolActivity` | `"compact"` | `compact`, `off`, or `full`. |
| `contextWindow` | `450000` | Integer from `65537` to `1000000`. Pi compacts above `contextWindow - reserveTokens` (`433,616` tokens with Pi's default reserve). Applies to both backends; restart Pi after changing it. |
| `nativeWorkflows` | `false` | When `false`, excludes `run_workflow` so Antigravity does not generate `skills/system/run-workflow/SKILL.md` in the workspace. Set `true` to let the tool lists control it. |
| `readonly` | off | When `true`, every `ask_antigravity` run is sandboxed in plan mode. |
| `enabledTools` | unset (all allowed) | Allowlist of Antigravity built-in tool IDs, e.g. `["search_web", "read_url_content"]`. An explicit empty array disables all built-ins and leaves Pi MCP tools available; non-array values are ignored. |
| `disabledTools` | `[]` | Denylist of Antigravity built-in tool IDs, e.g. `["run_command", "generate_image"]`. The denylist wins when both lists are set. `run_workflow` is added while `nativeWorkflows` is `false`. |

Restart Pi after changing tool settings or `contextWindow`. Tool filters apply to new, loaded, and resumed ACP sessions and do not filter Pi's `pi_*` MCP tools or replace permission controls.

Environment overrides:

| Variable | Effect |
| --- | --- |
| `AGY_ACP_CLI` | Absolute path to executable `agy`; overrides `nativeCliPath` and selects the native CLI backend. An empty value (`AGY_ACP_CLI=""`) explicitly selects the standalone runtime. |
| `AGY_ACP_BIN` | Path to a standalone ACP server binary. Explicitly selects the standalone runtime over an `agy` found on `PATH`, but not over `AGY_ACP_CLI` or `nativeCliPath`. |
| `PI_ANTIGRAVITY_AGY_BIN` | `agy` binary used by `ask_antigravity` headless runs (default: `agy` on `PATH`). Does not affect the ACP backend. |
| `AGY_ACP_ORCHESTRATOR_MODE` | Overrides persisted `orchestratorMode` for `default`, `auto`, `organic`, and `full-delegation`. |
| `GENTLE_PI_ORCHESTRATOR_MODE` | During `auto` resolution, forces `organic` or `full-delegation`. |
| `GENTLE_PI_AGENTS_CHILD=1` | Marks a child worker; bypasses `full-delegation` coordinator isolation and provisioning. Skip-permission flags remain forbidden for child profiles in `full-delegation` or `organic`. |
| `PI_CODING_AGENT_DIR` | Overrides the Pi agent directory used for config, sessions, diagnostics, and spillover files. |
| `PI_ANTIGRAVITY_ACP_DEBUG=1` | Writes bounded JSONL diagnostics under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/debug/`. See [Diagnostics](docs/DIAGNOSTICS.md). |
| `PI_ANTIGRAVITY_ACP_STATE_DIR` | Overrides the Antigravity state root used for task logs and artifacts (default `~/.gemini/antigravity-acp`). |

### Operating modes

| Mode | Behavior |
| --- | --- |
| `default` | Standard provider behavior with normal Pi MCP tools and configured permissions. |
| `auto` | Recommended for Gentle Shell Terminal and GPUI. Detects the active profile live per turn between `organic`, `full-delegation`, and `default`, without restarting or forking Gentle Shell. |
| `organic` | Uses the unmodified `agy` profile; the coordinator executes understood work inline with native write and command tools available. |
| `full-delegation` | Coordinator isolation on both native and standalone backends: restricted MCP projection omits mutating core Pi tools (`write`, `edit`, `bash`, `bash_background`, `powershell`, `codemode`) and runs `yolo` as `default`, except for the `pi-ext` allowance described here; the native CLI additionally gets an isolated `--gemini-dir` profile, provisioned `settings.json` denying direct `write_file(*)`/`command(*)`, allowing `mcp(pi-bridge/*)` in `default`/`auto_edit` and both `mcp(pi-bridge/*)` and `mcp(pi-ext/*)` when provider `permissions` is `"yolo"`, and suppressed `--dangerously-skip-permissions`. Remaining bridged Pi tools outside that excluded set are served by `pi-ext` when not packed eagerly into `pi-bridge`. Child workers with `GENTLE_PI_AGENTS_CHILD=1` bypass coordinator isolation. |

`auto` resolves from `GENTLE_PI_ORCHESTRATOR_MODE`, then active coordinator instructions, then `profiles.json` in the Gentle Shell config home (`GENTLE_PI_CONFIG_HOME`, `GENTLE_SHELL_CONFIG_HOME`, or `gentle-ai` beside the Pi agent directory). See [Operating Modes and Antigravity Terms](docs/OPERATING-MODES-AND-TOS.md) for details and the Section 6 notice.

## Provider capabilities

- Registers `antigravity-acp/*` and `antigravity-acp-cli/*` models with dynamic Shift+Tab reasoning effort selection for advertised tiers.
- Uses ACP protocol v1 over the official TypeScript SDK.
- Supports streaming, cancellation, usage/quota reporting, persisted session restoration, and cost estimation from reference catalog rates.
- Bridges compatible Pi tools over an authenticated loopback MCP server. `doctor` and `status` list any omitted tools and reasons.
- Answers native Antigravity questions through Pi selectors and text inputs, returning the answer to the same running ACP prompt. Dismissed, blocked, or headless questions are cancelled instead of leaving the agent waiting.
- Supports persisted `default`, `auto-edit`, and `yolo` permission modes with a single-use, fail-closed Pi permission broker for prompting modes.
- Verifies managed ACP runtime installs and updates against an Ed25519-signed catalog (`automatic`, `notify`, or `manual` update modes).
- Supports interactive browser OAuth, automatic SSH/headless OAuth relay, and `GEMINI_API_KEY` authentication for the standalone runtime.

### Runtime selection

The provider uses the first match:

1. `AGY_ACP_CLI`; an empty value selects the standalone runtime.
2. `nativeCliPath` in `config.json`.
3. `AGY_ACP_BIN`, which selects the standalone runtime.
4. The official `agy` CLI found in an absolute `PATH` directory.
5. Otherwise, no runtime is selected.

The standalone runtime is used only by explicit choice (`AGY_ACP_CLI=""` or `AGY_ACP_BIN`). An already installed one does not count as a choice.

With no runtime selected, Pi and the extension still start, but the provider never starts, signs in to, checks for updates to, or downloads the standalone runtime. Turns, `/login`, `setup`, `quota`, `update`, and `logout` fail with a message that explains the options, and `doctor` and `status` report `Runtime: none selected`. If no login or API key is saved, Pi rejects a turn with its own sign-in error before it reaches the provider; `/login` then shows the options. The `antigravity-acp` provider stays registered, so saved model selections and credentials are kept.

#### Upgrading from the implicit standalone fallback

If you used the provider without an `agy` CLI, choose one of these and restart Pi:

- **Recommended:** install the official `agy` CLI, sign in through it, and pick an `antigravity-acp-cli` model.
- **Keep the standalone runtime:** start Pi with `AGY_ACP_CLI=""`, or set `AGY_ACP_BIN` to its binary, for example `~/.local/opt/agy-acp/current/agy_acp_server.par`. On Windows, use `AGY_ACP_BIN` if your shell cannot set an empty variable.

Nothing is deleted: saved logins, sessions, models, and installed runtimes work again once the standalone runtime is chosen.

### Native `agy` CLI backend

This is the preferred backend, used automatically when `agy` is on `PATH`. The provider runs `agy acp` in the Pi session's working directory and uses the CLI's own credentials without touching the standalone runtime's login. `/antigravity-acp setup` probes the CLI. Pi tools use the same authenticated loopback HTTP MCP bridge as the standalone backend, and no `mcp_config.json` is needed.

The native backend does not support managed updates, Pi-side quota checks, or account changes. Cross-restart ACP session restoration is attempted through `session/resume` or `session/load` only when the CLI advertises those capabilities; otherwise a fresh session starts. `/antigravity-acp logout` prints `agy` auth guidance instead of clearing credentials. Set `AGY_ACP_CLI=""` to use the standalone runtime; an invalid explicit CLI path fails, and a missing `agy` never selects the standalone runtime.

### Standalone runtime discovery and environment

- **Binary order:** once the standalone runtime is explicitly selected, `AGY_ACP_BIN` → managed `~/.local/opt/agy-acp/current/` → `~/.local/bin/agy_acp_server.par` → `agy_acp_server` on `PATH` → automatic download of a signed-catalog release from `dl.google.com`. A global `agy` command is not required for the standalone runtime.
- **Proxies:** Loopback MCP traffic bypasses proxies. `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` are preserved. On macOS with no explicit proxy env, enabled system HTTP proxies are probed to avoid unsupported SOCKS auto-selection. Set `PI_ANTIGRAVITY_ACP_PROXY` to an HTTP/HTTPS URL to override child proxy settings without modifying the parent environment.
- **Node and TLS:** Standalone Pi builds need `node` or `nodejs` on `PATH` (or `NODE` set). `SSL_CERT_FILE` is preserved, falling back to `NIX_SSL_CERT_FILE` or a system CA bundle.

### Intel macOS setup caveat

Google's standalone Intel macOS (`darwin-x86_64`) ACP builds have an upstream Hardened Runtime/libffi startup hang where `initialize` never answers ([upstream issue](https://github.com/google-antigravity/antigravity-cli/issues/1393)). A `SyntaxWarning` on stderr is unrelated, and retrying or raising timeouts will not fix an affected binary. This provider does not strip or replace Google's code signatures.

While waiting for a fixed standalone build, use the official `agy` CLI directly (`nativeCliPath` or `AGY_ACP_CLI`), or opt into an executable wrapper script via `AGY_ACP_BIN` (bare executable path, not a shell command):

```sh
#!/bin/sh
exec /absolute/path/to/agy acp "$@"
```

Then select `/antigravity-acp permissions default` (the host CLI may reject `yolo` and use different mode IDs). This wrapper is best-effort, not full host CLI backend support: sign in through `agy` itself; this provider's login/logout, credential preflight, and quota commands are not authoritative for that backend. Do not pass permission-bypass flags.

### SSH and headless Google login

Over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `/login` automatically switches to a manual loopback relay:

1. Pi prints the Google authorization URL.
2. Open it in a local browser and finish sign-in.
3. Copy the complete final `127.0.0.1` redirect URL from the browser address bar (the page itself may show a connection error).
4. Paste the URL into Pi. The provider validates host, port, path, and OAuth state and relays it to the server's loopback listener, so no SSH port-forward is needed.

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` or `browser` to override auto-detection. Manual relay is not supported on Windows.

### Credentials and switching Google accounts

With the native backend, `agy` manages authentication and the provider does not check it. The rest of this section applies to the standalone runtime.

The official ACP server stores each Pi profile's Google token under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/gemini/antigravity-acp/`. The provider never opens or reads `acp_token.json`; it only checks that the file exists and is not empty, so `oauth-present` in `doctor` does not prove the login is still valid. For Google logins, Pi's auth store holds only a non-secret marker. Credentials are isolated per profile and are not shared with `GEMINI_HOME`, macOS Keychain, or other Antigravity clients.

- **Switch accounts:** close other Pi processes using the profile and run `/login antigravity-acp` (clears the profile's previous cached token and ACP bindings before sign-in).
- **Logout:** run `/antigravity-acp logout` (or `account`) to delete the profile's Google token and saved bindings, plus Pi's `/logout` to remove the auth marker or stored API key.

### Models and reasoning

- Models are discovered from the ACP server and cached in Pi's model store so newly advertised models remain selectable at startup before background refresh completes.
- Native `antigravity-acp-cli` models are not cached in Pi's model store: offline startup uses an `agy` 1.6.3 catalog fallback that live discovery replaces once `agy acp` answers. Saved selections still advertised by `agy` resolve offline; pre-1.6.3 entries only reappear if live discovery advertises them.
- Effort-qualified IDs are collapsed into one model entry per family; only advertised tiers are exposed via **Shift+Tab**.
- Listing a model does not guarantee account eligibility (some models require specific plans). If a model returns `Requested entity was not found`, verify access in the official Antigravity app/CLI and select another advertised model.

## Background delegation and artifacts

The provider exposes `ask_antigravity`, a tool the model can call to delegate a prompt to Antigravity's headless CLI. With `background: true` the call returns a `bg_<id>` run id immediately; when the run settles its answer is delivered back into the session as an untrusted message that starts a turn. Foreground and background runs share a cap of four per extension instance; a fifth is refused, never queued. A stopped run keeps its slot until its process exits. The cap covers `ask_antigravity` only: provider sessions, including those of Pi subagents, have no global cap. Escape does not kill a background run; only an explicit stop does.

| Parameter | Effect |
| --- | --- |
| `prompt` | The delegated prompt (required). |
| `model` | Model for the run. |
| `cwd` | Working directory (defaults to the Pi session cwd). |
| `conversationId` | Resume a previous run; the answer reports the id to continue from. |
| `includeContext` | `"none"` (default), `"digest"` (bounded transcript in the prompt), or `"full"` (whole transcript written to a temp file the run is told to read). |
| `mode` | `accept-edits`, `auto`, or `plan`. |
| `background` | Return a run id immediately and deliver the answer later. |

Every run captures the returned `conversation_id`, so a follow-up can pick up the same Antigravity conversation.

Artifacts and task logs are read from the Antigravity state root (`~/.gemini/antigravity-acp`, overridable with `PI_ANTIGRAVITY_ACP_STATE_DIR`). Both surfaces are read-only: nothing is created or modified, and symlinks that resolve outside the conversation directory are dropped. Task liveness comes from one batched `lsof` call; when `lsof` is unavailable the list reports liveness as unknown instead of guessing.

A background run lives and dies with the Pi session. `/new`, `/fork`, `/resume`, and `/reload` tear down the extension instance, so in-flight runs are stopped. Each run is written to a small ledger (`background-runs.json` next to the provider config) and removed once its answer is delivered, so the next session can tell you which runs a restart interrupted and what they were asked to do — `/antigravity-acp runs` lists them too. The answer itself is not recovered: keeping an orphan `agy` process alive would leave an agent running and spending quota with nobody able to see or stop it, so a restart stops the run and reports it instead. `background` is refused in print and JSON modes, which cannot receive a later message.

## Reliability and diagnostics

- **Early lifecycle and debug logs:** Valid requests emit Pi's `start` event before setup begins. Set `PI_ANTIGRAVITY_ACP_DEBUG=1` to write private, bounded JSONL phase/timing metadata logs under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/debug/` (paths are listed in `status`/`doctor`). See [Diagnostics](docs/DIAGNOSTICS.md).
- **Timeouts and recovery:** Prompts use inactivity watchdogs (10 minutes idle while streaming; 60 minutes while a tool or permission request is active). Cancellation sends `session/cancel` with a 1.5-second force-close grace period. Warm bindings default to capacity 4 with a 30-minute idle expiry.
- **Rate limits and quota errors:** Account quota exhaustion and persistent HTTP 429 `RESOURCE_EXHAUSTED` retry loops (beyond 2 retries or 15 seconds of announced retry delay) fail with a `quota` error starting with `Antigravity quota exceeded` so Pi does not auto-retry them.
- **Refused and over-long prompts:** After a quota error or Antigravity's plain-text context overflow reply (`The input token count exceeds the maximum number of tokens allowed (…)`), the ACP session and its saved record are discarded, so the next turn rebuilds from Pi history instead of appending the same request to the server-side session again. The overflow reply fails the turn as `Antigravity context overflow: …`, which Pi recognizes as a context overflow and compacts.
- **Slash commands in prompts:** Leading slashes (and `/plan`, `/usage`, `/logout`) are prefixed with an invisible `U+200B` so the ACP server passes them to the model as text rather than intercepting them.
- **System instructions and context budget:** Instructions, history, and the current request share a `180,000`-byte UTF-8 prompt budget. Only history is trimmed; system instructions are never truncated. When instructions plus the current user request exceed `180,000` bytes (for example a large user prompt, or Pi's `/compact`, overflow compaction, or `/tree` branch summarization), only the current user request is split into sequential official-ACP `session/prompt` chunks on the same active session instead of being rejected or truncated. Chunking is lossless UTF-8 (newline boundaries when possible, never inside a code point or UTF-16 surrogate pair) with up to `16` chunks (`MAX_STAGED_CHUNKS`), each `<= 180,000` UTF-8 bytes including headers, footers, slash-command neutralization, and chunk-1 `contextResource` (instructions plus bounded prior history and pinned active tool history when they fit). Intermediate chunks instruct Antigravity to reply only `OK`; attached images travel once on the final chunk, which asks for the answer from parts `1-N`. Oversized or framing-starved instructions, active tool history that cannot fit chunk 1, or a request needing more than `16` chunks still fail with `invalid_input`. Active tool-loop entries stay pinned to preserve turn coherence, but oversized pinned tool bodies can still be truncated to stay within the budget. Older history is allocated newest-first, with the earliest user goal kept only as a head anchor capped at `4,096` bytes (or skipped when the newest entries and omission marker need the remaining budget). When history is compacted or omitted, older entries are written best-effort to a `0o600` indexed Markdown spillover file under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/context-spill/` only after verifying that the notice for the real path fits in the remaining prompt budget; otherwise no spillover file is written, and the prompt points the model to the file for exact details only when the notice fits. Pi's own transcript stays 100% lossless and is never mutated or auto-compacted by this step; only the outgoing ACP payload is bounded. Mid-turn instruction changes complete the active prompt and force a fresh session on the next turn.
- **Split-turn compaction:** Mid-turn compaction rotates a stale ACP session and delivers the continuation as an `external-delta` context resource instead of appending to stale server-side history.
- **Warm session invalidation:** Bindings invalidate when mode, model, tool fingerprint, instruction prefix, or history no longer matches; failed mode changes close the affected session rather than reusing unverified state.

### Quota event API

Other Pi extensions can request the cached (60-second) quota snapshot from the event bus:

```ts
pi.events.emit("antigravity-acp:quota:request", {
  reply: (result) => {
    /* { ok: true, quota } | { ok: false, error } */
  },
});
```

`AntigravityQuotaSnapshot` is exported from `extensions/index.ts`:
`{ at: number; groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[] }`.

### Error diagnostics

A turn that fails with a provider error also carries one entry in the assistant message's `diagnostics`, so hosts and extensions can branch on fields instead of parsing `errorMessage`:

```ts
{ type: "antigravity-acp:error", timestamp, error: { name, message, code }, details? }
```

`error.code` is one of `auth`, `model`, `protocol`, `quota`, `overflow`, `spawn`, `timeout`, `process_exit`, `invalid_input`, or `aborted`. Quota errors add `details`:

- Account quota exhausted: `{ reason: "account_exhausted", model, resetAt? }`, with `resetAt` as an ISO 8601 time.
- Persistent 429 `RESOURCE_EXHAUSTED`: `{ reason: "rate_limited", retries, nextRetryMs? }`.

## Runtime updates and signed catalog

Managed runtime installs default to `automatic` updates; see [Runtime Updates](docs/RUNTIME-UPDATES.md) for modes, trust checks, and catalog refresh workflows.

**Upstream signing note:** this fork currently uses the upstream `zacbemis/pi-antigravity-acp-provider` runtime manifest infrastructure. The embedded Ed25519 public key and remote `runtime-manifest.json` URL still point to upstream, so managed runtime updates verify and install releases signed by upstream. Native `agy` CLI updates are managed outside Pi by the official CLI installer.

## Terms of Service & Disclaimer (Section 6)

This provider is intended for personal use with the unmodified official `agy` CLI or official standalone ACP runtime and official login. It supports official ACP/MCP usage, rules, and `settings.json` customization. It does not extract OAuth tokens, call private endpoints, act as an OpenAI-compatible or raw model proxy, use `enabledTools: []` to repurpose Antigravity as a raw model backend, or support account sharing or reselling. Google has not endorsed or approved this extension, and using the official ACP interface is not by itself proof of compliance. The recommended use is `organic` with `permissions: "default"` and a person present; `full-delegation`, which `auto` can select, and heavy unattended automation are a gray area under Clause 6.

**Read [Terms of Service Compliance](docs/TOS-COMPLIANCE.md)** for the full audit and residual risks, and [Operating Modes and Antigravity Terms](docs/OPERATING-MODES-AND-TOS.md) for mode behavior and the Section 6 notice. This summary is not legal advice; review the [Google Antigravity Additional Terms](https://antigravity.google/terms/) and re-check them when `agy` or the operating mode changes.

### Antigravity Terms (Section 6(b)) Risk Overview

> **Informational only, not legal advice.** Google owns the final interpretation of the [Google Antigravity Additional Terms](https://antigravity.google/terms/). Percentage ranges below are **relative Clause 6(b) policy sensitivity / exposure estimates — NOT ban probabilities, enforcement predictions, or official Google statistics**.

| Mode / Pattern | Clause 6(b) Policy Sensitivity / Exposure (est.) | Why & Safeguards |
| --- | --- | --- |
| `organic` / `auto` (organic profile) | **Very Low (`~1–5%` est.)** | Runs unmodified official `agy acp` with official CLI login and personal account, keeping Antigravity in its native agent role and built-in tools. |
| `full-delegation` | **Low–Moderate (`~10–20%` est.)** | Uses only official mechanisms (`--gemini-dir`, `settings.json`, MCP `pi-bridge`/`pi-ext`) with no binary patches or OAuth extraction, while host-driven orchestration leaves residual Clause 6(b) interpretation gray area. |
| **`enabledTools: []` (`disabled / not used by this fork`)**, raw/OpenAI proxies, OAuth token extraction, client spoofing (e.g., impersonating another client), multi-account pooling, or binary patches *(prohibited)* | **Critical (`~80–100%` est. — Not Used / Prohibited)** | Directly matches Clause 6(b) raw model proxy or runtime-bypass patterns; this fork never uses `enabledTools: []` in its Gentle Shell profiles and never configures or exposes these patterns. |

> **`enabledTools: []` clarification:** the upstream `enabledTools` config key still exists in `src/config.ts` for upstream parity, but `enabledTools: []` is disabled / not used by this fork's Gentle Shell profiles and is prohibited as a Clause 6(b) raw-proxy pattern.

## Compatibility

- **Node.js:** `>=22.19.0` (CI tests 22.19.0 and 24).
- **Pi and ACP:** Supports Pi 1.5.x+ (CI uses Pi 1.8.0), ACP SDK 2.12.x, and ACP protocol 1 (uses the full-v1 `/unstable` entrypoint for draft usage/lifecycle fields; does not enable experimental ACP v2).
- **Platforms:** Linux x64/ARM64 (glibc only; Alpine/musl is rejected), macOS ARM64/Intel (see the Intel macOS caveat), and Windows x64/ARM64. The bundled signed catalog approves Antigravity ACP releases through `1.5.2`.

## Development

```bash
npm run check           # typecheck + unit tests
npm run test:packed     # isolated npm pack + install smoke test
npm run test:real-acp   # initialize installed Antigravity ACP server (opt-in)
npm run test:live       # real authenticated prompt (opt-in)
npm run test:qualify    # live cancel, restore, MCP, model, permission checks (opt-in)
npm audit --audit-level=moderate
```

See [Maintenance](docs/MAINTENANCE.md) for release, CI, and runtime-catalog signing workflows.

## Documentation & License

- [Terms of Service Compliance](docs/TOS-COMPLIANCE.md) — runtime selection, authentication delegation, client identification, and residual risks.
- [Operating Modes and Antigravity Terms](docs/OPERATING-MODES-AND-TOS.md) — orchestrator modes, permission defaults, lossless Pi transcript continuity with bounded ACP payloads, and the Section 6 notice.
- [Diagnostics](docs/DIAGNOSTICS.md) — debug logs, lifecycle events, and troubleshooting.
- [Runtime Updates](docs/RUNTIME-UPDATES.md) — signed catalog trust model and update modes.
- [Maintenance](docs/MAINTENANCE.md) — release, CI, and runtime-catalog signing workflows.

MIT licensed. Original work by [`zacbemis/pi-antigravity-acp-provider`](https://github.com/zacbemis/pi-antigravity-acp-provider); see [LICENSE](LICENSE) for the full license text.
