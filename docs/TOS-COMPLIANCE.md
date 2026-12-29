# Terms of Service Compliance

How `pi-antigravity-acp-provider` is designed to stay within Section 6 of the [Google Antigravity Additional Terms](https://antigravity.google/terms/), with the source file behind each claim and the risks that remain.

> This is an informational notice, not legal advice, and Google has not endorsed or approved this extension. Using the official ACP interface is not by itself proof of compliance; Google owns the final interpretation of its terms.

For mode behavior and configuration details, see [Operating Modes and Antigravity Terms](./OPERATING-MODES-AND-TOS.md).

## Overview and Clause 6 alignment

The provider connects Gentle Shell / Pi to Google Antigravity through three official interfaces: ACP (`agy acp` or the standalone ACP server), MCP, and the headless CLI (`agy -p`).

Section 6 permits "running the unmodified Antigravity harness through its supported interfaces", and names third-party user interfaces over ACP, calling it as a tool or subagent from another harness, headless CLI use, and MCP servers. It prohibits three patterns:

| Clause | Prohibited pattern | Provider design |
| --- | --- | --- |
| 6(a) | Using Antigravity credentials, such as OAuth tokens, outside the official runtime | Google authentication stays in the official runtime; tokens are never read or reused. |
| 6(b) | Modifying or bypassing the runtime, or repurposing the harness as a raw model proxy for an external agent loop or inference backend | The runtime is unmodified and keeps its own agent loop; no raw or OpenAI-compatible endpoint is exposed. |
| 6(c) | Sharing, pooling, or reselling entitlements across users | No account rotation, pooling, or subscription sharing. |

## Runtime selection and standalone status

### Selection order

`resolveRuntimeSelection` in `src/config.ts` uses the first match:

1. **`AGY_ACP_CLI`**: when defined, it always wins. An empty value (`AGY_ACP_CLI=""`) explicitly selects the standalone runtime.
2. **`nativeCliPath`** in `config.json`.
3. **`AGY_ACP_BIN`**: a non-empty value explicitly selects the standalone runtime, so an `agy` on `PATH` does not shadow it.
4. **`agy` on `PATH`**: the first executable found in an absolute `PATH` directory (`agy.exe` or `agy.com` on Windows). Empty and relative entries are ignored.
5. **No runtime**: when nothing above matches, none is selected. The provider does not start, sign in to, check for updates to, or download the standalone runtime, even if one is already installed. Actions that need a runtime fail with instructions.

A blank or whitespace-only `nativeCliPath` in `config.json` is treated as absent, so selection continues with the next step. Any non-empty invalid `AGY_ACP_CLI` or `nativeCliPath` fails instead of falling back to another runtime or account.

### Status of the standalone runtime

Google's [ACP documentation](https://antigravity.google/docs/ide/extensions/acp/) presents `agy acp` as the ACP server. The provider therefore prefers `agy acp` when it is installed and uses the standalone runtime (`agy_acp_server`) only when you choose it with `AGY_ACP_CLI=""` or `AGY_ACP_BIN`.

The managed standalone runtime is an unmodified Google archive:

- **Source:** before download, each manifest archive URL must match `https://dl.google.com/agy-extensions/releases/...`; a manifest entry with any other host or path is rejected (`src/acp/runtime-manifest.ts`). The download itself uses standard HTTP redirect handling, so the final host is not re-checked; integrity is pinned by the signed hash and size below.
- **Verification:** `runtime-manifest.json` is signed with Ed25519 and pins each archive's URL, SHA-256, and exact byte size. The downloaded bytes must match that hash and size (`src/acp/setup.ts`). The signing key belongs to the upstream provider project, not to Google.
- **Registry cross-check:** releases are compared with the official [ACP Registry entry](https://github.com/agentclientprotocol/registry/tree/main/antigravity-acp). When both list the same version, their archive URLs must agree. When the registry is newer, the provider installs only the latest signed release.

At the time of writing, the registry entry distributes the native CLI (`agy acp`), while the signed catalog covers earlier standalone releases through `1.5.2`. The standalone runtime is an official Google artifact, but it is no longer the registry's current distribution.

These checks cover managed installs only. A binary supplied through `AGY_ACP_BIN`, `~/.local/bin`, or `PATH` is the user's responsibility.

## Authentication delegation

### Native `agy acp`

Authentication is fully delegated to the `agy` CLI. The provider does not inspect it, and `/antigravity-acp doctor` reports `Authentication: managed by agy (not checked)`.

### Standalone runtime

The official ACP server performs the Google login and owns the resulting credentials.

- **Token file:** `src/acp/antigravity.ts` never opens, reads, or parses `acp_token.json`, or any `access_token` or `refresh_token` in it. It uses `fs.statSync` to check for a regular file with `size > 0`. The resulting `oauth-present` status means a file exists, not that the login is valid.
- **Settings file:** the preflight does read the server's `settings.json`, only to learn the configured `auth.type`.
- **macOS Keychain workaround:** `src/acp/credential-storage.ts` uses the same metadata check, and asks macOS only whether the Keychain entry exists. It never requests the secret.
- **Pi's auth store:** after a Google login, `src/provider.ts` stores an opaque local marker, never Google tokens. If you choose API-key login instead, Pi stores the Gemini API key you enter.
- **Headless login:** over SSH, the provider shows the authorization URL and relays the callback you paste, including its one-time code, to the official server's loopback listener. The server performs the token exchange.
- **Logout:** the provider deletes the token file without reading it.

### What the provider does not do

- No direct calls to private Google inference endpoints
- No token extraction or reuse
- No account rotation
- No subscription sharing

## Agent loop control and the MCP bridge

Antigravity keeps its own agent loop, reasoning, tool selection, and execution control. The provider sends turns through ACP `session/prompt`.

- **Pi tools:** `pi-bridge` and `pi-ext` expose Gentle Shell / Pi tools over HTTP MCP, bound to `127.0.0.1` and protected by a bearer token. Results of `tools/call` return directly to Antigravity's active agent loop.
- **Headless delegation:** `ask_antigravity` runs the official CLI as `agy -p <prompt> --output-format json`. It uses `agy` from `PATH`, or `PI_ANTIGRAVITY_AGY_BIN` when set. Foreground and background runs share a cap of four per extension instance (`src/tasks/registry.ts`).
- **Subagents and reviews:** Pi subagents and the RDD/4R review tools (`gentle_review*`, except the internal `gentle_review_scope`) are ordinary MCP tools. Provider sessions, including those of Pi subagents, have no global cap.
- **Persistent sessions:** saved sessions are restored through ACP `session/resume` or `session/load` when the runtime advertises them. Otherwise the provider starts a new session.

## Operating modes audit

No mode turns Antigravity into a raw inference proxy.

| Mode | What changes | Antigravity's agent loop |
| --- | --- | --- |
| `default` | Standard behavior with the configured permissions | Retained, with native tools |
| `organic` | Same `agy` profile; the coordinator works inline | Retained, with native tools |
| `auto` | Selects `organic`, `full-delegation`, or `default` each turn | Retained, as in the selected mode |
| `full-delegation` | Restricts the coordinator's writes and commands through permission policy and a reduced MCP tool set; the native CLI also gets a managed `settings.json` | Retained, with restricted tools |

`enabledTools: []` disables all Antigravity built-in tools. The key exists for upstream compatibility, but it **must not** be used to reduce Antigravity to a raw model backend.

## Safe default permissions

- **Initial default:** `permissions` is `"default"`, which asks before sensitive operations.
- **Explicit opt-in:** `yolo` applies only when selected with `/antigravity-acp permissions yolo`, in the setup wizard, or in `config.json`. On the native CLI it adds `--dangerously-skip-permissions`.
- **Restricted profiles:** that flag is never passed to a `full-delegation` coordinator, or to child workers in `full-delegation` or `organic` mode.
- **Fail closed:** a missing or invalid `permissions` value resolves to `"default"`. An unreadable or corrupt config file also resolves to `"default"`, and additionally enables `readonly` and `full-delegation`.

## Transparent client identification

ACP `initialize` identifies the client in `clientInfo` as `pi-antigravity-acp-provider`, with its title and version (`src/acp/connection.ts`).

The provider intentionally does **not** strip or falsify its client identity, or disguise the origin of Pi's system prompt. Concealing Pi would be contrary to transparent, compliant ACP usage. Changes that add this kind of evasion should be rejected.

## Residual risks

These points depend on how Google interprets Clause 6:

1. **Pi context framing.** Pi's instructions are sent as prompt context under `# Pi session instructions`. Extensive host instructions could be read as an external harness directing the agent.
2. **`full-delegation` isolation.** This mode uses supported mechanisms (`settings.json` and MCP), but it limits the coordinator's native writes and commands while Pi directs more of the orchestration, which makes it a gray area. Prefer `organic` with `permissions: "default"` unless you need the isolation; `auto` can select this mode.
3. **Heavy unattended automation.** Many or long runs without a person present are a gray area in any mode, and the `ask_antigravity` cap does not bound provider sessions. Keep a person present.
4. **Standalone runtime.** It runs only by explicit choice, but Google's documentation and the registry now center on `agy acp`. Install the official CLI to use the primary path.
5. **Saved `yolo` settings.** Earlier versions defaulted to `"yolo"`, and saving any provider setting could write that value to `config.json`. Upgrading keeps the saved value, even if you never chose it. Each interactive session start warns while the value is `"yolo"`; reset it with `/antigravity-acp permissions default`. Automatic migration from another Pi profile (`~/.pi/agent`) or the legacy `gemini-acp-provider` directory never inherits `"yolo"`: it is downgraded to `"default"`, so `"yolo"` always requires explicit opt-in on the target profile.

User configuration can also change this posture. Google can revise its terms at any time, so review them when you update `agy` or change modes.

## Automated guardrails

`test/tos-compliance.test.ts` is the automated compliance suite. It runs in CI with the rest of the unit tests (`npm run check`). It guards against code regressions; it does not establish legal compliance.

## Official sources

- [Google Antigravity Additional Terms](https://antigravity.google/terms/)
- [Antigravity ACP documentation](https://antigravity.google/docs/ide/extensions/acp/)
- [ACP Registry: `antigravity-acp`](https://github.com/agentclientprotocol/registry/tree/main/antigravity-acp)
