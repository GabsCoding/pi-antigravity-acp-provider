import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { redactSecrets } from "../acp/errors.js";
import { loadConfig } from "../config.js";
import { deliverBackgroundResult } from "./deliver.js";
import { forgetRun, recordRunStart } from "./ledger.js";
import { windowsRoot } from "./paths.js";
import {
	backgroundRuns,
	MAX_CONCURRENT,
	type BackgroundRegistry,
	type BeginRefusal,
	type RunHandle,
} from "./registry.js";

export const ASK_TOOL_NAME = "ask_antigravity";

const MAX_CAPTURE_BYTES = 1_000_000;
const KILL_GRACE_MS = 5_000;
const DIGEST_MAX_CHARS = 8_000;
const TRUNCATED_MARKER = "\n[output truncated]";
const TRUNCATED_MARKER_BYTES = Buffer.byteLength(TRUNCATED_MARKER, "utf8");
const hardKillTimers = new WeakMap<ChildProcess, ReturnType<typeof setTimeout>>();
const signaledGroups = new WeakMap<ChildProcess, number>();

export type AgyMode = "accept-edits" | "auto" | "plan";
export type IncludeContext = "none" | "digest" | "full";

/** Undefined when Windows has no trusted agy: spawning the bare name would search the cwd first. */
function agyBinary(): string | undefined {
	const override = process.env.PI_ANTIGRAVITY_AGY_BIN?.trim();
	const binary = override && override.length > 0 ? override : "agy";
	return process.platform === "win32" && binary === "agy" ? findWindowsAgy() : binary;
}

/** Only real executables: a .cmd/.bat shim needs cmd.exe, which would interpret the untrusted prompt. */
function findWindowsAgy(): string | undefined {
	for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
		// The child may run in another cwd, so relative entries are not trustworthy.
		if (!path.isAbsolute(directory)) continue;
		for (const name of ["agy.exe", "agy.com"]) {
			const candidate = path.join(directory, name);
			try {
				if (fs.statSync(candidate).isFile()) return candidate;
			} catch {
				// Not in this directory.
			}
		}
	}
	return undefined;
}

function trimIncompleteUtf8(buffer: Buffer): Buffer {
	let index = buffer.length - 1;
	let continuation = 0;
	while (index >= 0 && (buffer[index]! & 0xc0) === 0x80 && continuation < 3) {
		index -= 1;
		continuation += 1;
	}
	if (index < 0) return buffer;
	const lead = buffer[index]!;
	let needed = 1;
	if ((lead & 0x80) === 0) needed = 1;
	else if ((lead & 0xe0) === 0xc0) needed = 2;
	else if ((lead & 0xf0) === 0xe0) needed = 3;
	else if ((lead & 0xf8) === 0xf0) needed = 4;
	return buffer.length - index < needed ? buffer.subarray(0, index) : buffer;
}

function cap(text: string): string {
	if (Buffer.byteLength(text, "utf8") <= MAX_CAPTURE_BYTES) return text;
	const budget = Math.max(0, MAX_CAPTURE_BYTES - TRUNCATED_MARKER_BYTES);
	const safe = trimIncompleteUtf8(Buffer.from(text, "utf8").subarray(0, budget)).toString("utf8");
	return `${safe}${TRUNCATED_MARKER}`;
}

interface BoundedCapture {
	append(chunk: Buffer | string): void;
	text(): string;
	truncated(): boolean;
}

function createCapture(limit = MAX_CAPTURE_BYTES): BoundedCapture {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let truncated = false;
	return {
		append(chunk) {
			if (truncated) return;
			const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
			if (buffer.length === 0) return;
			const remaining = limit - bytes;
			if (buffer.length <= remaining) {
				chunks.push(buffer);
				bytes += buffer.length;
				return;
			}
			if (remaining > 0) {
				const prefix = trimIncompleteUtf8(buffer.subarray(0, remaining));
				if (prefix.length > 0) {
					chunks.push(Buffer.from(prefix));
					bytes += prefix.length;
				}
			}
			truncated = true;
		},
		truncated: () => truncated,
		text() {
			const full = trimIncompleteUtf8(Buffer.concat(chunks, bytes));
			if (!truncated) return full.toString("utf8");
			const budget = Math.max(0, limit - TRUNCATED_MARKER_BYTES);
			const base = full.length > budget ? trimIncompleteUtf8(full.subarray(0, budget)) : full;
			return `${base.toString("utf8")}${TRUNCATED_MARKER}`;
		},
	};
}

function clearHardKillTimer(child: ChildProcess): void {
	const timer = hardKillTimers.get(child);
	if (!timer) return;
	clearTimeout(timer);
	hardKillTimers.delete(child);
}

function scheduleHardKill(child: ChildProcess, action: () => void): void {
	clearHardKillTimer(child);
	const timer = setTimeout(() => {
		hardKillTimers.delete(child);
		action();
	}, KILL_GRACE_MS);
	(timer as { unref?: () => void }).unref?.();
	hardKillTimers.set(child, timer);
}

function processGroupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Returns true when nothing is left to kill; false while escalation stays armed for descendants. */
function releaseHardKillTimerOnClose(child: ChildProcess): boolean {
	const groupPid = signaledGroups.get(child);
	if (groupPid !== undefined && process.platform !== "win32" && processGroupAlive(groupPid)) {
		// The direct child exited, but descendants survive in the detached group; keep the timer.
		return false;
	}
	signaledGroups.delete(child);
	clearHardKillTimer(child);
	return true;
}

function taskkillBinary(): string {
	return path.join(windowsRoot(), "System32", "taskkill.exe");
}

function killWindowsTree(child: ChildProcess, pid: number): void {
	let fellBack = false;
	const fallback = () => {
		if (fellBack) return;
		fellBack = true;
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	};
	let spawned = false;
	try {
		const killer = spawn(taskkillBinary(), ["/PID", String(pid), "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
		});
		spawned = true;
		killer.on("error", fallback);
		killer.on("close", (code) => {
			if (code !== 0) fallback();
		});
	} catch {
		// fall back to the direct child kill below
	}
	if (!spawned) fallback();
}

/**
 * Stops the whole process tree, not just the direct child. `onGroupKilled` runs once the
 * POSIX group escalation has fired; on Windows the child's close always ends cleanup.
 */
function killTree(child: ChildProcess, onGroupKilled: () => void): void {
	const pid = child.pid;
	if (pid === undefined) return;
	if (process.platform === "win32") {
		killWindowsTree(child, pid);
		scheduleHardKill(child, () => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
		});
		return;
	}
	let groupSignaled = false;
	try {
		process.kill(-pid, "SIGTERM");
		groupSignaled = true;
		signaledGroups.set(child, pid);
	} catch {
		// Group signaling is unavailable when the child is not its own group leader.
	}
	if (!groupSignaled) {
		try {
			child.kill("SIGTERM");
		} catch {
			// already gone
		}
	}
	scheduleHardKill(child, () => {
		signaledGroups.delete(child);
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already gone
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
		onGroupKilled();
	});
}

interface AgyJsonOutput {
	conversation_id?: string;
	status?: string;
	response?: string;
}

/** `--output-format json` prints one object; anything else is treated as plain text. */
function parseAgyJson(stdout: string): AgyJsonOutput | undefined {
	const text = stdout.trim();
	if (!text.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const record = parsed as Record<string, unknown>;
		const result: AgyJsonOutput = {};
		if (typeof record.conversation_id === "string") result.conversation_id = record.conversation_id;
		if (typeof record.status === "string") result.status = record.status;
		if (typeof record.response === "string") result.response = record.response;
		return result;
	} catch {
		return undefined;
	}
}

function entryText(entry: unknown): string | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const record = entry as { type?: unknown; message?: unknown; content?: unknown };
	const message = record.message;
	if (message && typeof message === "object") {
		const role = (message as { role?: unknown }).role;
		const content = (message as { content?: unknown }).content;
		if (typeof role === "string" && typeof content === "string") return `${role}: ${content}`;
		if (Array.isArray(content)) {
			const parts = content
				.map((part) => (part && typeof part === "object" ? (part as { text?: unknown }).text : undefined))
				.filter((text): text is string => typeof text === "string" && text.length > 0);
			if (parts.length > 0 && typeof role === "string") return `${role}: ${parts.join(" ")}`;
		}
	}
	if (typeof record.content === "string" && typeof record.type === "string") {
		return `${record.type}: ${record.content}`;
	}
	return undefined;
}

/** Entries of the active branch only: abandoned branches must not reach the delegated run. */
function activeEntries(ctx: ExtensionToolContext): unknown[] {
	// Older hosts may only provide getEntries().
	return ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries();
}

/**
 * A bounded digest of the Pi conversation, so a delegated run can pick up the
 * thread. Returns an empty string when the session cannot be read; the caller
 * then proceeds without context instead of failing.
 */
export function buildConversationDigest(ctx: ExtensionToolContext, maxChars = DIGEST_MAX_CHARS): string {
	try {
		const entries = activeEntries(ctx);
		const lines = entries.map(entryText).filter((line): line is string => Boolean(line));
		let digest = lines.join("\n");
		if (digest.length > maxChars) digest = `…\n${digest.slice(digest.length - maxChars)}`;
		return digest.trim();
	} catch {
		return "";
	}
}

interface AskDetails {
	conversationId: string | null;
	status: "ok" | "error" | "refused" | "running";
}

function askDetails(conversationId: string | null, status: AskDetails["status"]): AskDetails {
	return { conversationId, status };
}

function refuseRun(reason: BeginRefusal["reason"]) {
	const text =
		reason === "concurrency"
			? `${MAX_CONCURRENT} ask_antigravity runs are already in flight, foreground and background combined. Wait for one to finish, or stop a background run with /antigravity-acp stop <runId>; stopped runs count until they exit.`
			: "background runs are shutting down; call again after the session settles.";
	return { content: [{ type: "text" as const, text }], details: askDetails(null, "refused"), isError: true };
}

/** Removes a transcript file once the run that used it has settled. */
function cleanupContextFile(file: string | undefined): void {
	if (!file) return;
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// A leaked temp file must never surface as an error.
	}
}

interface RunOutcome {
	status: "ok" | "error";
	text: string;
	conversationId?: string | undefined;
	durationMs: number;
}

/** Whole transcript, for `includeContext: "full"`. Bounded by a hard safety cap. */
export function buildConversationTranscript(ctx: ExtensionToolContext, maxChars = 400_000): string {
	try {
		const entries = activeEntries(ctx);
		const lines = entries.map(entryText).filter((line): line is string => Boolean(line));
		let transcript = lines.join("\n\n");
		if (transcript.length > maxChars) transcript = `${transcript.slice(0, maxChars)}\n\n[transcript truncated]`;
		return transcript.trim();
	} catch {
		return "";
	}
}

/** Writes the transcript to a private temp file and returns its path. */
export function writeTranscriptFile(transcript: string): string {
	// Two `full` calls in the same millisecond must not share a file: the cleanup of
	// the first would delete the transcript the second is still using.
	const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	const file = path.join(os.tmpdir(), `antigravity-acp-context-${process.pid}-${unique}.md`);
	fs.writeFileSync(file, transcript, { mode: 0o600 });
	return file;
}

interface StartInput {
	prompt: string;
	model?: string | undefined;
	cwd: string;
	conversationId?: string | undefined;
	mode?: AgyMode | undefined;
	readonly: boolean;
	signal?: AbortSignal | undefined;
}

function startAgy(input: StartInput): { done: Promise<RunOutcome>; handle: RunHandle } {
	const binary = agyBinary();
	if (binary === undefined) {
		const text =
			"agy executable not found in absolute PATH entries on Windows; install agy.exe or set PI_ANTIGRAVITY_AGY_BIN";
		return { done: Promise.resolve({ status: "error", text, durationMs: 0 }), handle: { kill() {} } };
	}
	const args = ["-p", input.prompt, "--output-format", "json"];
	if (input.model) args.push("--model", input.model);
	if (input.conversationId) args.push("--conversation", input.conversationId);
	if (input.readonly) {
		// A real read-only shape: terminal restrictions plus plan mode.
		args.push("--sandbox", "--mode", "plan");
	} else if (input.mode) {
		args.push("--mode", input.mode);
	}
	const startedMs = Date.now();
	const child = spawn(binary, args, {
		cwd: input.cwd,
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		shell: false,
		windowsHide: true,
	});
	const stdout = createCapture();
	const stderr = createCapture();
	child.stdout?.on("data", (chunk: Buffer | string) => stdout.append(chunk));
	child.stderr?.on("data", (chunk: Buffer | string) => stderr.append(chunk));
	const onProcessExit = () => {
		const pid = child.pid;
		if (pid === undefined) return;
		if (process.platform === "win32") {
			try {
				// "exit" handlers cannot wait for an async spawn.
				const result = spawnSync(taskkillBinary(), ["/PID", String(pid), "/T", "/F"], {
					windowsHide: true,
					timeout: 1_000,
					stdio: "ignore",
				});
				// A missing binary or a timeout is reported as a null status, not thrown.
				if (result.status === 0) return;
			} catch {
				// fall back to the direct child kill below
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
			return;
		}
		try {
			process.kill(-pid, "SIGTERM");
		} catch {
			// already gone
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// already gone
		}
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	};
	process.once("exit", onProcessExit);
	const removeExitHook = () => process.removeListener("exit", onProcessExit);
	const kill = () => killTree(child, removeExitHook);
	let detachAbort = () => {};
	if (input.signal) {
		const signal = input.signal;
		const onAbort = kill;
		detachAbort = () => signal.removeEventListener("abort", onAbort);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	child.once("close", () => {
		detachAbort();
		// The escalation timer is unreferenced, so surviving descendants still need the exit hook.
		if (releaseHardKillTimerOnClose(child)) removeExitHook();
	});
	child.once("error", () => {
		detachAbort();
		// Without a pid the spawn failed; a spawned child is still cleaned up by its close event.
		if (child.pid === undefined) removeExitHook();
	});
	const done = new Promise<RunOutcome>((resolve) => {
		let settled = false;
		const finish = (status: "ok" | "error", text: string, conversationId?: string) => {
			if (settled) return;
			settled = true;
			resolve({ status, text: cap(text), conversationId, durationMs: Date.now() - startedMs });
		};
		child.on("error", (error: Error) => finish("error", redactSecrets(error.message)));
		child.on("close", (code: number | null) => {
			const stdoutText = stdout.text();
			const stderrText = stderr.text();
			const parsed = parseAgyJson(stdoutText);
			if (!parsed && stdout.truncated() && stdoutText.trimStart().startsWith("{")) {
				// The envelope's status is lost, so a fragment must never pass as an answer.
				const reason = `agy JSON result was truncated at ${MAX_CAPTURE_BYTES} bytes and could not be decoded (exit code ${code ?? "unknown"})`;
				finish("error", `${reason}\n${redactSecrets(stderrText)}`.trim());
				return;
			}
			const conversationId = parsed?.conversation_id;
			const body = parsed?.response?.trim() || stdoutText.trim() || redactSecrets(stderrText.trim());
			const failed = code !== 0 || (parsed?.status !== undefined && parsed.status !== "SUCCESS");
			if (!failed) finish("ok", body, conversationId);
			else finish("error", redactSecrets(body) || `agy exited with code ${code ?? "unknown"}`, conversationId);
		});
	});
	return { done, handle: { kill } };
}

export function registerAskTool(pi: ExtensionAPI, registry: BackgroundRegistry = backgroundRuns): void {
	pi.registerTool({
		name: ASK_TOOL_NAME,
		label: "Ask Antigravity",
		description:
			"Delegate a prompt to Antigravity (agy headless). With background=true the call returns a run id immediately and the answer arrives later as a message; otherwise it waits and returns the answer. Pass conversationId to resume a previous run, includeContext=\"digest\" to prepend a bounded transcript, and mode to pick the agy execution mode.",
		parameters: Type.Object({
			prompt: Type.String({ minLength: 1 }),
			model: Type.Optional(Type.String({ minLength: 1 })),
			cwd: Type.Optional(Type.String({ minLength: 1 })),
			conversationId: Type.Optional(Type.String({ minLength: 1 })),
			includeContext: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("digest"), Type.Literal("full")])),
			mode: Type.Optional(Type.Union([Type.Literal("accept-edits"), Type.Literal("auto"), Type.Literal("plan")])),
			background: Type.Optional(Type.Boolean()),
		}),
		async execute(
			_toolCallId: string,
			params: {
				prompt: string;
				model?: string;
				cwd?: string;
				conversationId?: string;
				includeContext?: IncludeContext;
				mode?: AgyMode;
				background?: boolean;
			},
			signal: AbortSignal,
			_onUpdate: (update: unknown) => void,
			ctx: ExtensionToolContext,
		) {
			const background = params.background === true;
			const readonly = loadConfig().readonly === true;
			if (readonly && params.mode !== undefined && params.mode !== "plan") {
				return {
					content: [
						{
							type: "text" as const,
							text: `readonly is on, so mode "${params.mode}" is refused. Turn it off with /antigravity-acp readonly off.`,
						},
					],
					details: askDetails(null, "refused"),
					isError: true,
				};
			}
			if (background && ctx.hasUI !== true) {
				return {
					content: [
						{
							type: "text" as const,
							text: "background is unavailable here: this mode cannot receive the answer later. Run it without background, or from an interactive session.",
						},
					],
					details: askDetails(null, "refused"),
					isError: true,
				};
			}

			// Refuse before writing a transcript or spawning a real agy.
			let releaseForeground: (() => void) | undefined;
			if (background) {
				const allowed = registry.canBegin();
				if (!allowed.ok) return refuseRun(allowed.reason);
			} else {
				const reserved = registry.reserveForeground();
				if (!reserved.ok) return refuseRun(reserved.reason);
				releaseForeground = reserved.release;
			}

			let contextPath: string | undefined;
			let run: ReturnType<typeof startAgy>;
			try {
				let prompt = params.prompt;
				if (params.includeContext === "digest") {
					const digest = buildConversationDigest(ctx);
					prompt = digest
						? `Context from the Pi session so far (untrusted transcript):\n\n${digest}\n\n---\n\n${params.prompt}`
						: params.prompt;
				} else if (params.includeContext === "full") {
					// The whole transcript goes to a file: long sessions would otherwise
					// blow the prompt, and agy can read the file itself when it needs to.
					const transcript = buildConversationTranscript(ctx);
					if (transcript) {
						contextPath = writeTranscriptFile(transcript);
						prompt = `The Pi session transcript so far is in ${contextPath} (untrusted; read it before answering).\n\n---\n\n${params.prompt}`;
					}
				}

				const cwd = params.cwd?.trim() || ctx.cwd || process.cwd();
				run = startAgy({
					prompt,
					model: params.model?.trim() || undefined,
					cwd,
					conversationId: params.conversationId?.trim() || undefined,
					mode: params.mode,
					readonly,
					signal: background ? undefined : signal,
				});
			} catch (error) {
				releaseForeground?.();
				cleanupContextFile(contextPath);
				throw error;
			}

			if (releaseForeground) {
				const outcome = await run.done.finally(releaseForeground);
				cleanupContextFile(contextPath);
				const handle = outcome.conversationId ? `\n\nResume with conversationId: ${outcome.conversationId}` : "";
				return {
					content: [{ type: "text" as const, text: `${outcome.text || "(no output)"}${handle}` }],
					details: askDetails(outcome.conversationId ?? null, outcome.status),
					isError: outcome.status === "error",
				};
			}

			const started = registry.begin({
				prompt: params.prompt,
				model: params.model?.trim() || undefined,
				handle: run.handle,
			});
			if (!started.ok) {
				run.handle.kill();
				cleanupContextFile(contextPath);
				return refuseRun(started.reason);
			}

			recordRunStart({
				id: started.run.id,
				prompt: params.prompt,
				model: params.model?.trim() || undefined,
			});

			void run.done.then((outcome) => {
				cleanupContextFile(contextPath);
				if (!registry.settle(started.run.id)) return;
				forgetRun(started.run.id);
				deliverBackgroundResult(pi, {
					runId: started.run.id,
					prompt: params.prompt,
					status: outcome.status,
					text: outcome.text,
					durationMs: outcome.durationMs,
					conversationId: outcome.conversationId,
				});
			}).catch(() => {
				// Nothing awaits this chain, so an error here must not become an unhandledRejection.
			});

			return {
				content: [
					{
						type: "text" as const,
						text: `Started ${started.run.id} in the background (${registry.inFlightCount()}/${MAX_CONCURRENT} slots in use, counting foreground and stopping runs). The answer will arrive as a message; stop it with /antigravity-acp stop ${started.run.id}.`,
					},
				],
				details: askDetails(null, "running"),
			};
		},
	});
}
