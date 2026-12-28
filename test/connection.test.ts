import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { findSessionSelector, sessionModels, sessionModes } from "../src/acp/session-state.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

describe("AntigravityAcpConnection", () => {
	it("ignores known browser-launch stdout noise", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "browser-noise"],
		});
		try {
			await expect(connection.initialize()).resolves.toMatchObject({
				agentInfo: { name: "fake-gemini" },
			});
			expect(connection.process.ignoredStdoutNoiseLines).toBe(1);
		} finally {
			await connection.close();
		}
	});

	it("marks the connection closed immediately upon close() even while the child process is alive", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		const realClose = connection.process.close.bind(connection.process);
		let releaseClose!: () => void;
		const closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		connection.process.close = async () => {
			await closeGate;
			await realClose();
		};
		try {
			await connection.initialize();
			expect(connection.closed).toBe(false);
			const closing = connection.close();
			expect(connection.closed).toBe(true);
			expect(connection.process.alive).toBe(true);
			releaseClose();
			await closing;
			expect(connection.process.alive).toBe(false);
		} finally {
			releaseClose?.();
			await realClose();
		}
	});

	it("marks the connection closed on protocol error", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
			expect(connection.closed).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("rejects malformed output without an unhandled SDK receive rejection", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});

	it("rejects promptly and quietly when the agent exits before a request", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "exit-after-initialize"],
			operationTimeoutMs: 5_000,
		});
		try {
			await connection.initialize();
			await connection.process.exited;
			const started = Date.now();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).not.toContain("write after end");
			expect(Date.now() - started).toBeLessThan(500);
			expect(
				errorSpy.mock.calls.some((call) => String(call[0]).includes("ACP write error")),
			).toBe(false);
		} finally {
			errorSpy.mockRestore();
			await connection.close();
		}
	});

	it("reports a session timeout without leaking an unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "session-timeout"],
			operationTimeoutMs: 25,
		});
		try {
			await connection.initialize();
			await expect(connection.newSession(process.cwd())).rejects.toThrow(
				"Antigravity ACP session/new timed out after 25ms",
			);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await connection.close();
		}
	});

	it("includes safe structured details in ACP errors", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "internal-error"],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Internal error: Permission denied: localharness_external",
			);
			expect((error as Error).message).toContain("api_key=<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	it("redacts secrets from JSON-RPC error messages in ACP errors", async () => {
		const script = `
			const readline = require("node:readline");
			const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
			const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
			rl.on("line", (line) => {
				if (!line.trim()) return;
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "error-agent", version: "1.6.4" }, agentCapabilities: {} } });
				} else if (msg.method === "session/new") {
					send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Upstream failed Authorization: Bearer secret-message-token AIza1234567890abcdefghijkl https://user:pass@proxy.test" } });
				}
			});
		`;
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(),
			command: process.execPath,
			args: ["-e", script],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(AntigravityAcpError);
			const message = (error as Error).message;
			expect(message).toContain("Antigravity ACP error -32603:");
			expect(message).toContain("<redacted>");
			expect(message).not.toContain("secret-message-token");
			expect(message).not.toContain("AIza1234567890abcdefghijkl");
			expect(message).not.toContain("user:pass@proxy.test");
		} finally {
			await connection.close();
		}
	});

	it("does not expose raw RequestError credentials in error causes", async () => {
		const script = `
			const readline = require("node:readline");
			const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
			const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
			rl.on("line", (line) => {
				if (!line.trim()) return;
				const msg = JSON.parse(line);
				if (msg.method === "initialize") {
					send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "error-agent", version: "1.6.4" }, agentCapabilities: {} } });
				} else if (msg.method === "session/new") {
					send({ jsonrpc: "2.0", id: msg.id, error: {
						code: -32000,
						message: "Authentication failed Authorization: Bearer cause-message-token",
						data: { details: "Authorization: Bearer cause-detail-token", api_key: "AIza1234567890abcdefghijkl" },
					} });
				}
			});
		`;
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(),
			command: process.execPath,
			args: ["-e", script],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(AntigravityAcpError);
			expect((error as AntigravityAcpError).code).toBe("auth");
			const cause = (error as Error).cause;
			const inspected = cause === undefined ? "" : [
				(cause as Error).message,
				String((cause as Error).stack ?? ""),
				JSON.stringify(cause),
				...Object.getOwnPropertyNames(cause as object).map((key) => {
					const value = (cause as Record<string, unknown>)[key];
					return typeof value === "string" ? value : JSON.stringify(value);
				}),
			].join("\n");
			for (const secret of ["cause-message-token", "cause-detail-token", "AIza1234567890abcdefghijkl"]) {
				expect(inspected).not.toContain(secret);
			}
			if (cause !== undefined) {
				expect(cause).toBeInstanceOf(Error);
				expect((cause as Error).name).toBe("RequestError");
				expect((cause as Error & { code?: number }).code).toBe(-32000);
				expect((cause as { data?: unknown }).data).toBeUndefined();
			}
		} finally {
			await connection.close();
		}
	});

	it("redacts secrets from plain request errors", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		try {
			await connection.initialize();
			const internals = connection as unknown as {
				connection: { agent: { request: (...args: unknown[]) => Promise<unknown> } };
			};
			internals.connection.agent.request = async () => {
				throw new Error("proxy rejected Authorization: Bearer plain-secret AIza1234567890abcdefghijkl https://user:pass@proxy.test");
			};
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toBeInstanceOf(AntigravityAcpError);
			expect((error as { code?: unknown }).code).not.toBe("protocol");
			const message = (error as Error).message;
			expect(message).toContain("<redacted>");
			expect(message).not.toContain("plain-secret");
			expect(message).not.toContain("AIza1234567890abcdefghijkl");
			expect(message).not.toContain("user:pass@proxy.test");
			expect((error as Error).cause).toBeUndefined();
		} finally {
			await connection.close();
		}
	});

	it("returns a plain request error unchanged when its message has no secrets", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		try {
			await connection.initialize();
			const internals = connection as unknown as {
				connection: { agent: { request: (...args: unknown[]) => Promise<unknown> } };
			};
			const original = new Error("ACP connection closed");
			internals.connection.agent.request = async () => {
				throw original;
			};
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBe(original);
			expect(error).not.toBeInstanceOf(AntigravityAcpError);
		} finally {
			await connection.close();
		}
	});

	it("uses stable grouped config options for discovery, model/mode selection and restoration", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "config-options"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			expect(session.models).toBeUndefined();
			expect(sessionModels(session)?.availableModels).toEqual([
				{ modelId: "auto", name: "Auto" }, { modelId: "gemini-test", name: "Gemini Test" },
			]);
			await connection.setModel(session.sessionId, "gemini-test");
			await connection.setMode(session.sessionId, "yolo");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test");
			expect(sessionModes(resumed)?.currentModeId).toBe("yolo");
			const loaded = await connection.loadSession(session.sessionId, process.cwd());
			expect(sessionModels(loaded)?.currentModelId).toBe("gemini-test");
		} finally {
			await connection.close();
		}
	});

	it("rejects when changing the base model removes the thought_level selector before effort can be confirmed", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "config-options-disappearing-thought"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.setModel(session.sessionId, "gemini-test-low")).rejects.toThrow(
				"Antigravity did not confirm the requested thought_level selection",
			);
		} finally {
			await connection.close();
		}
	});

	it("sends the base model id and the tier on the server's own selector", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "effort-selector"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-low");
			const state = connection.getSessionState(session.sessionId);
			expect(sessionModels(state)?.currentModelId).toBe("gemini-test-low");
			expect(findSessionSelector(state, "thought_level")?.currentValue).toBe("low");
		} finally {
			await connection.close();
		}
	});

	it("falls back to the draft set_model when the model selector ignores the id", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "legacy-set-model"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-high");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test-high");
		} finally {
			await connection.close();
		}
	});

	it.each(["stream progress", "native work"])("keeps an active %s turn alive beyond the idle budget", async (text) => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], env: { ...process.env, FAKE_PROGRESS_STEP_MS: "60" }, promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 1500 });
		try {
			const session = await connection.newSession(process.cwd());
			expect((await connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text }] })).stopReason).toBe("end_turn");
			expect(connection.process.alive).toBe(true);
		} finally { await connection.close(); }
	});

	it("bounds native tools that never report completion", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 600 });
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "native stuck" }] })).rejects.toThrow("no tool/permission progress for 600ms");
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally { await connection.close(); }
	});

	it("holds a parked Pi call until release, then detects a silent prompt", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 100, promptWorkIdleTimeoutMs: 1000 });
		try {
			const session = await connection.newSession(process.cwd());
			const pending = connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hang" }] });
			const rejection = expect(pending).rejects.toThrow("no progress for 100ms");
			const release = connection.holdPromptWatchdog(session.sessionId);
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(connection.process.alive).toBe(true);
			release(); release(); await rejection;
		} finally { await connection.close(); }
	});

	it("surfaces redacted stderrTail on prompt watchdog and operation timeouts", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			promptIdleTimeoutMs: 40,
		});
		try {
			await connection.initialize();
			const session = await connection.newSession(process.cwd());
			connection.process.child.stderr.push(
				"WARNING: System step error (HTTP 502): The model is currently unreachable. api_key=AIza1234567890abcdefghijkl\n",
			);
			const error = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hang" }],
			}).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Antigravity ACP session/prompt timed out: no progress for 40ms: WARNING: System step error (HTTP 502): The model is currently unreachable.",
			);
			expect((error as Error).message).toContain("<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	describe("when agy silently retries 429 RESOURCE_EXHAUSTED", () => {
		const exhaustedAgent = (stepMs = 20) => new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: String(stepMs) } });
		const prompt = (connection: AntigravityAcpConnection, sessionId: string, text: string, signal?: AbortSignal) =>
			connection.prompt({ sessionId, prompt: [{ type: "text", text }] }, signal);

		it("fails the prompt fast with a redacted quota error", async () => {
			const connection = exhaustedAgent();
			try {
				const session = await connection.newSession(process.cwd());
				const started = Date.now();
				const error = await prompt(connection, session.sessionId, "Reply with exactly: PONG").catch((cause: unknown) => cause);
				expect(Date.now() - started).toBeLessThan(2_000);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("quota");
				expect((error as Error).message).toBe(
					"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); agy retried 3 times, next retry in 10.74s, without a reply. Retry later or switch to another provider.",
				);
				await connection.process.exited;
				expect(connection.process.alive).toBe(false);
				expect(connection.process.stderrTail).toContain("access_token=<redacted>");
				expect(connection.process.stderrTail).not.toContain("ya29.fake-secret-access-token");
			} finally { await connection.close(); }
		});

		it.each([
			"retries 1",
			"retries 2",
			"retries 0 with the model name on stderr",
			"echo Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED retries 0",
		])("completes a turn that recovers: %s", async (text) => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, text)).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_message_chunk"]);
				expect(connection.process.alive).toBe(true);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once the model streams an update", async () => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 progress")).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once agy asks for permission", async () => {
			const updates: string[] = [];
			let permissions = 0;
			const connection = exhaustedAgent();
			connection.setHandlers({
				onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); },
				onPermission: async () => { permissions++; return { outcome: { outcome: "selected", optionId: "allow-once" } }; },
			});
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 permission")).stopReason).toBe("end_turn");
				expect(permissions).toBe(1);
				expect(updates).toEqual(["agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("still cancels and closes an unresponsive agent within the abort grace", async () => {
			const connection = exhaustedAgent(1_000);
			const controller = new AbortController();
			try {
				const session = await connection.newSession(process.cwd());
				const pending = prompt(connection, session.sessionId, "Reply with exactly: PONG", controller.signal);
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				const started = Date.now();
				controller.abort();
				const error = await pending.catch((cause: unknown) => cause);
				expect((error as AntigravityAcpError).code).toBe("aborted");
				await connection.process.exited;
				expect(Date.now() - started).toBeLessThan(3_500);
				expect(connection.process.alive).toBe(false);
			} finally { await connection.close(); }
		});
	});

	it("rejects invalid inactivity options before starting a child", () => {
		expect(() => new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent], promptIdleTimeoutMs: Infinity })).toThrow(RangeError);
	});

	it("uses the official SDK against a real child process", async () => {
		const updates: string[] = [];
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			handlers: {
				onUpdate: (notification) => {
					updates.push(notification.update.sessionUpdate);
				},
			},
		});
		try {
			const initialize = await connection.initialize();
			expect(initialize.agentInfo?.name).toBe("fake-gemini");
			await connection.authenticate({ methodId: "api", _meta: { "api-key": "secret" } });
			const session = await connection.newSession(process.cwd());
			expect(session.models?.availableModels).toHaveLength(2);
			await connection.setModel(session.sessionId, "gemini-test");
			const response = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});
});

it("retains a mode update that arrives before the session response", async () => {
	const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent, "early-mode"] });
	try {
		expect((await connection.newSession(process.cwd())).modes).toEqual({ currentModeId: "default", availableModes: [] });
	} finally {
		await connection.close();
	}
});

it.each([
	["1.5.25", false], ["1.5.26-rc.1", false], ["1.5.26+build", true], ["1.6.4", true],
	["1.6.4-01", false], ["1.6.4+..", false], ["invalid", false],
] as const)("gates eager tools by the parsed ACP version %s", async (version, eager) => {
	const { sessionFeatures } = await import("../src/acp/connection.js");
	const info = { protocolVersion: 1, agentInfo: { name: "agy", version } };
	expect(sessionFeatures(info, [{ name: "pi-bridge", type: "http", url: "http://localhost", headers: [] }]))
		.toEqual({ eager });
});

it("omits systemPrompt.append while forwarding eagerMcpServers for modern sessions", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-connection-meta-"));
	const log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	const connection = new AntigravityAcpConnection({
		cwd: process.cwd(),
		command: process.execPath,
		args: [fakeAgent, "modern-meta"],
		env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
	});
	const entries = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; params?: { _meta?: { antigravity?: Record<string, unknown> } } });
	const server = { type: "http" as const, name: "pi-bridge", url: "http://localhost", headers: [] };
	try {
		const info = await connection.initialize();
		expect(info.agentCapabilities?._meta).toEqual({ antigravity: { systemPrompt: { append: true } } });
		await connection.newSession(process.cwd(), undefined, [server]);
		await connection.loadSession("saved", process.cwd(), [server]);
		await connection.resumeSession("saved", process.cwd(), [server]);
		for (const method of ["session/new", "session/load", "session/resume"]) {
			const antigravity = entries().find((entry) => entry.method === method)?.params?._meta?.antigravity;
			expect(antigravity?.eagerMcpServers).toEqual(["pi-bridge"]);
			expect(antigravity).not.toHaveProperty("systemPrompt");
		}
	} finally {
		await connection.close();
		fs.rmSync(root, { recursive: true, force: true });
	}
});

it("omits only unspecified enabledTools and sends explicit or emptied allowlists as []", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-connection-tool-meta-"));
	const agentDir = path.join(root, "profile");
	const configDir = path.join(agentDir, "antigravity-acp-provider");
	fs.mkdirSync(configDir, { recursive: true });
	const log = path.join(root, "calls.jsonl");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	try {
		for (const { config, disabledTools } of [
			{ config: {}, disabledTools: ["run_workflow"] },
			{ config: { enabledTools: [], nativeWorkflows: true }, disabledTools: [] },
			{ config: { enabledTools: ["view_file"], nativeWorkflows: true, disabledTools: ["view_file"] }, disabledTools: ["view_file"] },
			{ config: { enabledTools: ["run_workflow"], nativeWorkflows: false }, disabledTools: ["run_workflow"] },
		]) {
			fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify(config));
			fs.writeFileSync(log, "");
			const connection = new AntigravityAcpConnection({
				cwd: root,
				command: process.execPath,
				args: [fakeAgent, "modern-meta"],
				env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
			});
			try {
				await connection.newSession(root);
				const entry = fs.readFileSync(log, "utf8").trim().split("\n")
					.map((line) => JSON.parse(line) as { method: string; params?: { _meta?: { antigravity?: Record<string, unknown> } } })
					.find((item) => item.method === "session/new");
				const antigravity = entry?.params?._meta?.antigravity;
				expect(antigravity).toEqual({ ...("enabledTools" in config && { enabledTools: [] }), disabledTools });
			} finally {
				await connection.close();
			}
		}
	} finally {
		vi.unstubAllEnvs();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
