# Operating Modes and Antigravity Terms

This guide explains how `orchestratorMode` changes provider behavior, how permissions interact with restricted modes, how mid-session model switching preserves conversation continuity, and a transparent notice about the Google Antigravity Additional Terms, Section 6.

> This document is informational, not legal advice. Google owns the final interpretation of its terms.

For the full compliance audit, including runtime selection, authentication, client identification, and residual risks, see [docs/TOS-COMPLIANCE.md](./TOS-COMPLIANCE.md).

## Operating modes

`orchestratorMode` is stored in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json` (default Pi agent dir: `~/.pi/agent`). Change it with `/antigravity-acp orchestrator <mode>` or edit the config directly. `AGY_ACP_ORCHESTRATOR_MODE` overrides the persisted value.

| Mode | Behavior |
| --- | --- |
| `default` | Standard provider behavior: no forced profile isolation, normal Pi MCP bridge tools, and configured permissions. |
| `auto` | Recommended for Gentle Shell Terminal and GPUI. Resolves the active profile live on every turn and selects `organic`, `full-delegation`, or `default` behavior without restarting or forking Gentle Shell. |
| `organic` | Uses the unmodified `agy` profile. The coordinator executes understood work inline with native write and command tools available. |
| `full-delegation` | Coordinator isolation with an isolated `--gemini-dir` profile, provisioned `settings.json`, restricted MCP tool projection, and suppressed permission-skip flags. |

### How `auto` resolves each turn

`auto` evaluates in this order:

1. `GENTLE_PI_ORCHESTRATOR_MODE` when set to `organic` or `full-delegation`.
2. The active coordinator instructions: the `full-delegation` coordinator marker selects `full-delegation`; the inline-execution marker selects `organic`.
3. `profiles.json` in the Gentle Shell config home (`GENTLE_PI_CONFIG_HOME`, `GENTLE_SHELL_CONFIG_HOME`, or a `gentle-ai` directory beside the Pi agent directory), using the active profile's `orchestratorMode`.
4. Fallback to `default` when no profile mode is present or the file is missing or malformed.

Because resolution happens per turn, Gentle Shell profiles can switch between `organic` and `full-delegation` in Terminal or GPUI without restarting or duplicating the application.

### `full-delegation` coordinator isolation

When `full-delegation` is active for a non-child process:

- **Isolated profile:** the provider launches `agy acp` with `--gemini-dir <config-root>/profiles/full-delegation --app-data-dir <app-data-dir>` (default app data dir: `antigravity-acp`). A custom `AGY_ACP_GEMINI_DIR` override still applies when set, uses that directory, and disables automatic `settings.json` provisioning (`nativeProfile` in `src/config.ts`, `resolveNativeAgy` in `src/acp/native-cli.ts`), so the default `write_file(*)` / `command(*)` deny policy is not automatically provisioned for custom `--gemini-dir` directories.
- **Provisioned `settings.json` (managed profile only):** when no custom `AGY_ACP_GEMINI_DIR` is set, a private `settings.json` is written inside the isolated profile:

  ```json
  {
    "permissions": {
      "deny": ["write_file(*)", "command(*)"],
      "allow": ["mcp(pi-bridge/*)"]
    }
  }
  ```

  In `default` and `auto_edit` modes, `allow` contains only `mcp(pi-bridge/*)`. When provider `permissions` is `"yolo"`, `allow` contains both `mcp(pi-bridge/*)` and `mcp(pi-ext/*)`:

  ```json
  {
    "permissions": {
      "deny": ["write_file(*)", "command(*)"],
      "allow": ["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]
    }
  }
  ```

  For the managed profile, Antigravity-native direct project writes and commands are always denied. Eager `pi-bridge` MCP tools are always allowed, and `pi-ext` MCP tools — remaining bridged Pi tools outside the excluded mutating core tools (`write`, `edit`, `bash`, `bash_background`, `powershell`, `codemode`) — are auto-allowed only when provider `permissions` is `"yolo"`, avoiding repeated MCP confirmations while those mutating core tools remain excluded from both bridge servers.
- **Restricted MCP bridge:** Pi mutating tools (`write`, `edit`, `bash`, `bash_background`, `powershell`, `codemode`) are excluded from both `pi-bridge` and `pi-ext`, so Antigravity cannot call `bash_background`, `powershell`, or `codemode` through MCP in this mode. Only safe core tools — `read`, `ls`, `grep`, `find`, `todo`, `ask_user_choice`, `ask_user_question`, `gentle_odd_phase`, `gentle_review`, `gentle_review_capture`, `gentle_review_capture_group`, `gentle_review_run`, `subagent_*`, `mem_*`, and `mcp__codegraph__*` — are eligible for the eager `pi-bridge` server: `subagent_*` packs at tier 0, while review/todo/choice/phase tools pack at tier 1 under the `48 KiB` eager budget (tier-0 tools can fill that budget first). Remaining bridged Pi tools outside the excluded mutating core tools stay on the lazy `pi-ext` server, where `settings.json` allows `mcp(pi-ext/*)` only when provider `permissions` is `"yolo"` and otherwise leaves them under plugin approval. The `gentle_review_scope` tool is always excluded from MCP projection because it is an internal reviewer-subagent scope tool. Native RDD/4R review tools expose the same model-only Pi review tool surface as native Pi models through `pi-bridge`, while Pi's host-side ordinary interactive consent, approval, and review authority remain owned by Pi.
- **Both backends:** on the standalone runtime (used only when explicitly selected with `AGY_ACP_CLI=""` or `AGY_ACP_BIN`), the restricted MCP bridge, default-only permission policy (no `yolo`), and profile isolation still apply; `--gemini-dir` launch flags and `settings.json` provisioning apply only to the native CLI backend.
- **No permission bypass:** `--dangerously-skip-permissions` is never passed for a restricted `full-delegation` coordinator, regardless of the configured `permissions` value.
- **Child workers:** a process started with `GENTLE_PI_AGENTS_CHILD=1` bypasses coordinator isolation and provisioning, so a delegated child worker can retain its own scoped permissions. Skip-permission launch flags remain forbidden for child profiles running in `full-delegation` or `organic` modes.

## Permissions default

`permissions` defaults to `"default"`, which asks before sensitive operations. `"yolo"` is an explicit opt-in: Antigravity-native commands and edits run without confirmation, and the native CLI may receive `--dangerously-skip-permissions`.

To opt into `yolo`:

```text
/antigravity-acp permissions yolo
```

Or set it in `config.json`:

```json
{
  "permissions": "yolo"
}
```

A missing or invalid `permissions` value resolves to `"default"`. An unreadable or corrupt config file also resolves to `"default"`, and additionally enables `readonly` and `full-delegation`.

Earlier versions defaulted to `"yolo"` and could write it to `config.json` when any setting was saved. A saved value is kept after upgrading, and each interactive session start shows a warning while it is `"yolo"`; run `/antigravity-acp permissions default` to reset it. Automatic migration from another Pi profile (`~/.pi/agent`) or the legacy `gemini-acp-provider` directory never inherits `"yolo"`: it is downgraded to `"default"`, so `"yolo"` always requires explicit opt-in on the target profile.

Available modes:

| Mode | Behavior |
| --- | --- |
| `default` | Ask before sensitive operations (default). |
| `auto_edit` | Allow edits automatically; commands may ask. Exposed as `auto-edit` in the command selector. |
| `yolo` | Allow commands and edits automatically (explicit opt-in). |

Notes:

- The provider uses a single-use, fail-closed permission broker for prompting modes. New and restored sessions must advertise and confirm the requested mode; unsupported modes fail closed with the advertised mode names rather than silently falling back. Failed mode switches or unexpected mode-change notifications close and invalidate the affected session.
- `full-delegation` coordinators and child profiles in `full-delegation` or `organic` automatically suppress `--dangerously-skip-permissions`, even if `permissions` is `"yolo"`. In `full-delegation`, provider `permissions: "yolo"` still denies native `write_file(*)` and `command(*)`; it only adds `mcp(pi-ext/*)` to the managed profile's `settings.json` allowlist so remaining bridged Pi tools on `pi-ext` do not repeatedly ask for confirmation.
- Disabling ACP filesystem or terminal client callbacks is not a sandbox for Antigravity-native tools. Pi hooks govern tools routed through the `pi_` MCP namespace; native tools are governed by Antigravity policy and ACP permission requests.

## Lossless mid-session model switching and context continuity

Stateless HTTP providers such as Codex, Claude, and DeepSeek receive the full conversation history on every request. The `agy` ACP runtime instead flattens the outgoing context and current request into a single `USER_INPUT` capped at roughly `192 KB`. To keep the payload below that limit, the provider enforces a `180,000`-byte UTF-8 prompt budget (`MAX_PROMPT_BYTES`) and leaves margin for runtime framing and Antigravity limits.

Switching from a stateless provider to Gemini ACP mid-session preserves 100% of Pi's transcript. The budgeting step builds an outgoing payload only: it never mutates Pi's `context.messages` or history fingerprint, and it never triggers Pi's `/compact` on model switch. Returning to a stateless provider later reconstructs from the complete Pi history without lossy mutation.

### Conversation-first budgeting order

`src/stream/context.ts` budgets the payload in this order:

1. **Protect instructions and the current request.** System instructions, the current Pi request, and image attachments are never trimmed. If the instructions and current request alone cannot fit within `180 KB`, the prompt fails and asks you to shorten them instead of truncating.
2. **Compact older tool payloads first.** Non-pinned tool calls and tool results larger than `600` bytes retain a `240`-byte head and `240`-byte tail plus an explicit omitted-byte marker. This happens before any user or assistant turn is dropped.
3. **Allocate newest history first, with a bounded earliest-goal anchor.** If the prompt still exceeds the budget, the newest entries fill the remaining space newest-first. The earliest `User` message becomes a head anchor only when space remains after the newest entries and omission marker; it is capped at `4,096` bytes and skipped when the newest turn and marker need the remaining budget. Middle history is omitted with an explicit marker.
4. **Keep the active tool turn coherent.** Active tool-loop entries stay pinned in the prompt so the current Pi tool turn remains coherent even when earlier bodies are compacted, but oversized pinned tool bodies can still be truncated when required to stay within the `180,000`-byte ACP prompt budget.
5. **Spill older history to disk when budget allows.** When compaction or omission occurs, the notice for the real spillover path is verified to fit the remaining prompt budget before any file is written; if it does not fit, no spillover file is written and the omission marker has no spillover reference. When it fits, the older history is written best-effort to an indexed Markdown spillover file and the prompt includes its path with guidance to use `read` or `pi_read` with `offset` and `limit` for exact older details.

After the system instructions and framing, the practical budget for conversation history is roughly `105 KB`, depending on the active profile and instructions. Pure dialogue beyond that budget keeps the newest turns first in the prompt (with a capped earliest-goal anchor when it fits) and spills older history to the indexed file when space permits; Pi's own transcript remains complete and 100% lossless, while the outgoing ACP payload is bounded.

### Sequential long-prompt transport (official ACP)

When the system instructions plus the current Pi user request exceed the `180,000`-byte budget (for example a large user prompt or Pi's `/compact`, overflow-compaction, or `/tree` branch summarization), `src/stream/context.ts` splits only the current user request into sequential UTF-8 chunks instead of truncating it. The chunks are delivered as ordinary, official ACP `session/prompt` turns on the same active ACP session; the provider never reads or writes undocumented `agy` internal storage.

- **Fast path unchanged:** requests that fit within `180,000` bytes keep the single-prompt payload and staging list empty. System instructions are never truncated; oversized or framing-starved instructions still fail with `invalid_input`.
- **Lossless chunking:** the user request text is split on newline boundaries when possible and never inside a UTF-8 code point or UTF-16 surrogate pair. Every emitted chunk, including its headers/footers, slash-command neutralization, and chunk-1 `contextResource` (system instructions plus bounded prior history when space allows), stays within `180,000` UTF-8 bytes. Active pinned tool history is preserved on chunk 1 when it fits; if it cannot fit alongside instructions and minimum chunk-1 framing, the request fails closed with `invalid_input` rather than dropping active tool identities.
- **Chunk framing:** chunk 1 (`1/N`) carries the context resource, a staging header, and the first text slice. Intermediate chunks (`k/N`) carry a concise header instructing Antigravity not to answer, summarize, or invoke tools and to reply only with `OK`. The final chunk (`N/N`) carries the remaining text slice, any attached images exactly once, and a closing instruction to answer the complete request from parts `1-N`.
- **Staging runtime safety:** while staged chunks `1..N-1` run, the provider suppresses their assistant text/thought updates from Pi and actively denies provider-mediated Pi MCP tool calls, `requestPermission` callbacks, and elicitations, while monitoring quota, context overflow, aborts, and prompt timeouts on every chunk. `tools: []` (such as Pi compaction requests) omits the Pi MCP bridge, and `full-delegation` mode denies native file writes and shell commands via permission policy; however, any native `agy` action that does not trigger a permission callback (such as allowed native reads, or native actions in `organic` + `yolo` mode where callbacks are bypassed) relies on the staging instruction rather than a protocol-level lock. If any staged turn fails, aborts, or times out, the ACP binding is invalidated and its saved session record removed so a half-staged session is never reused on a later turn. The final chunk then runs the normal `session/prompt` path and persists the completed turn.
- **Chunk cap:** a request that would need more than `16` chunks (`MAX_STAGED_CHUNKS`) fails with `invalid_input` naming the limit rather than silently truncating.

### Spillover files

`src/stream/context-spill.ts` writes spillover files under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/context-spill/`:

- The directory is created with mode `0o700`; each file is written with mode `0o600`.
- Files are named from the SHA-256 of the scoped session/binding key plus `.md`.
- Each file starts with an index mapping entries to `L<start>-L<end>` line ranges.
- Spillover writes are best-effort: the real-path notice must fit the remaining prompt budget plus reserve before the file is written; otherwise no spillover file is written, and a file whose returned path later proves unfittable is removed. A failure never fails the prompt. A binding's file is removed when the binding is cleaned up, and the directory is pruned after 64 retained files or 7 days.

## Google Antigravity Additional Terms (Section 6) — Transparent Notice

This section is a plain-language notice, not legal advice. Google has not endorsed or approved this extension, and using the official ACP interface is not by itself proof of compliance. [docs/TOS-COMPLIANCE.md](./TOS-COMPLIANCE.md) has the detailed audit. Review the official [Google Antigravity Additional Terms](https://antigravity.google/terms/); Google owns the final interpretation.

### Intended and supported use

- **Personal use only** with the unmodified official `agy` CLI (preferred automatically when `agy` is on `PATH`) or, only by explicit choice (`AGY_ACP_CLI=""` or `AGY_ACP_BIN`), the official standalone ACP runtime, each with its own official login flow. Without either, no runtime is selected and nothing is started or downloaded.
- Use official mechanisms: ACP over `agy acp`, official MCP servers such as `pi-bridge` and `pi-ext`, rules, `settings.json` customization, and ordinary subagent/tool invocation (including headless `agy -p` through `ask_antigravity`).
- This provider does not patch or replace the `agy` binary, extract OAuth tokens, call private or undocumented endpoints, bypass the runtime, or support account sharing or reselling.

### Official usage vs. prohibited raw model proxying

Section 6(b) prohibits modifying or bypassing the Antigravity runtime and repurposing the Antigravity harness as a raw model proxy for an external agent loop or inference backend.

| Official, supported usage | Prohibited Clause 6(b) raw-proxy pattern |
| --- | --- |
| Unmodified `agy acp` with official CLI login and a personal account | OAuth token extraction or reuse outside official login; account sharing or reselling |
| ACP/MCP tools (`pi-bridge`, `pi-ext`), rules, and `settings.json` | Repurposing the harness as a raw model backend, including `enabledTools: []` raw-proxy arrangements |
| Ordinary delegation and subagent use (`ask_antigravity`, headless `agy -p`) | Private or undocumented endpoints; OpenAI-compatible or other raw inference proxies |

Keep Antigravity in its own agent role with its own tools. Do not use `enabledTools: []` (or any other configuration) to reduce Antigravity to a model-only backend for an external inference loop, and do not expose it through an OpenAI-compatible or raw proxy endpoint.

### Recommended everyday configuration

- **`organic` with `permissions: "default"` and a person present** is the recommended use. It runs the unmodified `agy` harness with its native agent role and tools while the host coordinates work. `auto` follows the active Gentle Shell profile each turn, so it can also select `full-delegation`.
- Reserve **`full-delegation`** for cases that require strict coordinator write and command isolation through official `settings.json` and MCP mechanisms. Because the host strongly directs orchestration in this mode, it is a gray area under Clause 6(b); evaluate it for your use case.
- Heavy unattended automation is also a gray area under Clause 6, in any mode.
- Keep `agy` updated and unmodified, authenticate only through the official CLI login flow, use personal accounts only, and never expose Antigravity as a raw or OpenAI-compatible proxy.
- Re-check the official terms and your operating mode whenever `agy` is updated or the orchestration setup changes.
