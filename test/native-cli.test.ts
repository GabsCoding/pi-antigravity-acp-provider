import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelsPublication } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAntigravityAcp } from "../extensions/index.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { NATIVE_AUTH_GUIDANCE, NATIVE_PROVIDER_ID } from "../src/acp/native-cli.js";
import { resolveRuntimeSelection } from "../src/config.js";
import { createAntigravityProvider } from "../src/provider.js";
import { projectModels, resolveAcpModelId } from "../src/models.js";
import { AntigravityRuntime, PERMISSION_RESULT_KIND } from "../src/runtime.js";
import { runSetupWizard } from "../src/wizard.js";

const model = { ...projectModels([{ modelId: "gemini-test", name: "Gemini Test" }])[0]!, provider: "antigravity-acp-cli" };
const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).href;
const echoTools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
let root: string;
let callsFile: string;
let argvFile: string;
let runtime: AntigravityRuntime | undefined;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-agy-")));
	callsFile = path.join(root, "calls.jsonl");
	argvFile = path.join(root, "argv.jsonl");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("GEMINI_HOME", path.join(root, "cli-home"));
	vi.stubEnv("GENTLE_PI_CONFIG_HOME", path.join(root, "gentle-ai-config"));
	vi.stubEnv("GENTLE_SHELL_CONFIG_HOME", path.join(root, "gentle-shell-config"));
	vi.stubEnv("GENTLE_PI_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	vi.stubEnv("AGY_ACP_FORCE_FILE_STORAGE", undefined);
	vi.stubEnv("FAKE_AGENT_LOG_FILE", callsFile);
	vi.stubEnv("FAKE_AGENT_MODE_IDS", "default,accept-edits,auto,plan");
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No registry requests expected")));
});

afterEach(async () => {
	await runtime?.close();
	runtime = undefined;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function installFakeCli(scenario: "native-cli" | "no-mcp" = "native-cli", allowProfileArgs = false): string {
	const executable = path.join(root, "agy with spaces");
	fs.writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify({
	args, cwd: process.cwd(), home: process.env.GEMINI_HOME,
	forceStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE
}) + "\\n");
const profileArgs = args.length === 5 && args[1] === "--gemini-dir" && args[3] === "--app-data-dir";
const baseArgs = args.length === 1 || (args.length === 2 && args[1] === "--dangerously-skip-permissions");
if (args[0] !== "acp" || !(baseArgs || (${allowProfileArgs} && profileArgs))) process.exit(1);
process.argv[2] = ${JSON.stringify(scenario)};
import(${JSON.stringify(fixture)});
`, { mode: 0o700 });
	return executable;
}

function records(file: string) {
	return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

// Verbatim `agy models` inventory reported by agy 1.6.3.
const AGY_1_6_3_INVENTORY = [
	{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
	{ modelId: "gemini-4-neon-xhigh", name: "Gemini Neon (XHigh)" },
	{ modelId: "gemini-4-neon-medium", name: "Gemini Neon (Medium)" },
	{ modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
	{ modelId: "gemini-4-carbon-medium", name: "Gemini Carbon (Medium)" },
	{ modelId: "gemini-4-carbon-high", name: "Gemini Carbon (High)" },
	{ modelId: "gemini-4-carbon-low", name: "Gemini Carbon (Low)" },
	{ modelId: "gemini-helium-high", name: "Gemini Helium (High)" },
	{ modelId: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
	{ modelId: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
	{ modelId: "gemini-helium-low", name: "Gemini Helium (Low)" },
	{ modelId: "gemini-4-hydrogen-high", name: "Gemini Hydrogen (High)" },
	{ modelId: "gemini-4-hydrogen-xhigh", name: "Gemini Hydrogen (XHigh)" },
	{ modelId: "gemini-4-hydrogen-medium", name: "Gemini Hydrogen (Medium)" },
	{ modelId: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" },
	{ modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
	{ modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
	{ modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	{ modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
	{ modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
	{ modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
	{ modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
	{ modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
];

describe("native agy 1.6.3 offline catalog", () => {
	it("projects the agy 1.6.3 startup/offline catalog with an exact 23-ID ACP roundtrip and known rates only", async () => {
		vi.stubEnv("AGY_ACP_CLI", process.execPath);
		runtime = new AntigravityRuntime(() => { throw new Error("catalog test must not spawn ACP"); });
		const { provider } = createAntigravityProvider(runtime, {});
		expect(provider.id).toBe(NATIVE_PROVIDER_ID);

		const models = provider.getModels();
		expect(models).toEqual(projectModels(AGY_1_6_3_INVENTORY).map((entry) => ({
			...entry,
			provider: NATIVE_PROVIDER_ID,
		})));
		expect(models.map((entry) => entry.id)).toEqual([
			"gemini-4-neon",
			"gemini-4-carbon",
			"gemini-helium",
			"gemini-4-hydrogen",
			"gemini-pro-orchestrator-neon",
			"gemini-pro-orchestrator",
			"claude-opus-5-5-low",
			"claude-opus-5-5-medium",
			"claude-opus-5-5-high",
			"claude-sonnet-5-5-low",
			"claude-sonnet-5-5-medium",
			"claude-sonnet-5-5-high",
		]);

		const roundTrippedIds: string[] = [];
		for (const entry of models) {
			expect(entry).toMatchObject({ provider: NATIVE_PROVIDER_ID, contextWindow: 450_000, maxTokens: 65_536 });
			if (entry.reasoning) {
				for (const tier of ["low", "medium", "high", "xhigh"] as const) {
					const variant = entry.thinkingLevelMap?.[tier];
					if (typeof variant !== "string") continue;
					roundTrippedIds.push(variant);
					expect(resolveAcpModelId(entry, tier)).toBe(variant);
				}
			} else {
				expect(entry.thinkingLevelMap).toBeUndefined();
				roundTrippedIds.push(entry.id);
				expect(resolveAcpModelId(entry, "high")).toBe(entry.id);
			}
		}
		expect(roundTrippedIds).toHaveLength(23);
		expect(new Set(roundTrippedIds).size).toBe(23);
		expect([...roundTrippedIds].sort()).toEqual(AGY_1_6_3_INVENTORY.map((entry) => entry.modelId).sort());

		for (const id of ["gemini-4-neon", "gemini-helium", "gemini-4-hydrogen"]) {
			const entry = models.find((candidate) => candidate.id === id);
			expect(entry).toMatchObject({
				reasoning: true,
				thinkingLevelMap: { low: `${id}-low`, medium: `${id}-medium`, high: `${id}-high`, xhigh: `${id}-xhigh` },
			});
		}
		const carbon = models.find((candidate) => candidate.id === "gemini-4-carbon");
		expect(carbon).toMatchObject({
			reasoning: true,
			thinkingLevelMap: {
				low: "gemini-4-carbon-low",
				medium: "gemini-4-carbon-medium",
				high: "gemini-4-carbon-high",
				xhigh: null,
			},
		});
		if (!carbon) throw new Error("expected Carbon in native fallback");
		expect(resolveAcpModelId(carbon, "xhigh")).toBe("gemini-4-carbon-high");

		// Existing catalog rates apply; families without known pricing stay at zero rather than guessing.
		const zeroRates = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		expect(carbon.cost).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0 });
		for (const entry of models) {
			if (entry.id === "gemini-4-carbon") continue;
			if (entry.id === "gemini-4-hydrogen") {
				expect(entry.cost).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
			} else {
				expect(entry.cost).toEqual(zeroRates);
			}
		}

		const discover = vi.spyOn(runtime, "discoverModels");
		const publish = vi.fn(async ({ update }: ModelsPublication) => {
			update?.();
			return true;
		});
		const stored = { ...models[0]!, id: "gemini-stored-unrelated" };
		await provider.refreshModels!({
			allowNetwork: false,
			signal: new AbortController().signal,
			stored: { models: [stored] },
			publish,
		});
		expect(discover).not.toHaveBeenCalled();
		expect(publish).not.toHaveBeenCalled();
		expect(provider.getModels()).toEqual(models);
	});

	it("keeps the offline fallback on refresh failure and replaces it authoritatively on live discovery", async () => {
		vi.stubEnv("AGY_ACP_CLI", process.execPath);
		runtime = new AntigravityRuntime(() => { throw new Error("catalog test must not spawn ACP"); });
		const { provider } = createAntigravityProvider(runtime, {});
		const fallback = provider.getModels();
		expect(fallback.length).toBe(12);

		const publish = vi.fn(async ({ update }: ModelsPublication) => {
			update?.();
			return true;
		});
		const signal = new AbortController().signal;
		const discover = vi.spyOn(runtime, "discoverModels").mockRejectedValueOnce(new Error("offline"));
		await provider.refreshModels!({ allowNetwork: true, signal, publish });
		expect(discover).toHaveBeenCalledWith(undefined, signal);
		expect(provider.getModels()).toEqual(fallback);
		expect(publish).not.toHaveBeenCalled();

		// Live discovery advertises only two Neon tiers: no fallback model or unadvertised tier may linger.
		discover.mockResolvedValueOnce([
			{ modelId: "gemini-4-neon-low", name: "Gemini Neon (Low)" },
			{ modelId: "gemini-4-neon-high", name: "Gemini Neon (High)" },
		]);
		await provider.refreshModels!({ allowNetwork: true, signal, publish });
		const live = provider.getModels();
		expect(live.map((entry) => entry.id)).toEqual(["gemini-4-neon"]);
		expect(live[0]).toMatchObject({
			provider: NATIVE_PROVIDER_ID,
			reasoning: true,
			thinkingLevelMap: {
				low: "gemini-4-neon-low",
				medium: null,
				high: "gemini-4-neon-high",
				xhigh: null,
			},
		});
		expect(publish).toHaveBeenCalledTimes(1);
		expect(publish.mock.calls[0]?.[0]).not.toHaveProperty("persist");
	});
});

describe("explicit native agy ACP", () => {
	it.skipIf(process.platform === "win32")("uses host auth, bridges Pi tools without an MCP advertisement, and launches yolo", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("AGY_ACP_BIN", fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url)));
		runtime = new AntigravityRuntime(undefined, "yolo");
		const { provider } = createAntigravityProvider(runtime);
		expect(provider.id).toBe(model.provider);
		expect(provider.getModels().every((entry) => entry.provider === model.provider)).toBe(true);
		const auth = await provider.auth?.apiKey?.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal,
		});
		expect(auth).toEqual({ auth: {}, source: "agy CLI" });
		await expect(runtime.discoverModels(undefined)).resolves.toContainEqual(expect.objectContaining({ modelId: model.id }));

		const workspace = path.join(root, "workspace");
		fs.mkdirSync(workspace);
		runtime.setSessionCwd("native-session", workspace);
		const messages = [{ role: "user" as const, content: "use bridge", timestamp: 1 }];
		const options = { sessionId: "native-session", apiKey: "stale-Pi-key" };
		const first = await runtime.stream(model, { messages, tools: echoTools }, options).stream.result();
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("expected a bridged tool call");
		expect(call).toMatchObject({ name: "echo", arguments: { text: "from gemini" } });
		const result = await runtime.stream(model, { messages: [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 2, isError: false,
			content: [{ type: "text", text: "Pi echoed" }],
		}], tools: echoTools }, options).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "Pi echoed" });
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			modelId: model.id, confirmedPermissionMode: "yolo", confirmedAcpModeId: "default", mcpHttp: true,
			omittedTools: [],
		});
		const argv = records(argvFile);
		expect(argv[0]?.args).toEqual(["acp"]); // Catalog discovery does not need privileged permissions.
		expect(argv.at(-1)).toEqual({
			args: ["acp", "--dangerously-skip-permissions"], cwd: workspace, home: path.join(root, "cli-home"),
		});
		const calls = records(callsFile);
		expect(calls.map((call) => call.method)).not.toContain("authenticate");
		expect(calls.filter((call) => call.method === "session/new").at(-1)).toMatchObject({
			params: { cwd: workspace, mcpServers: [{ name: "pi-bridge", type: "http" }] },
		});
		expect(calls.find((call) => call.method === "session/prompt")?.mode).toBe("default");
		expect(fetch).not.toHaveBeenCalled();
		await expect(runtime.logout()).rejects.toThrow("Sign in or switch accounts in agy");
	});

	it.skipIf(process.platform === "win32")("respects an explicit HTTP MCP opt-out by the native CLI", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli("no-mcp"));
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, {
			messages: [{ role: "user", content: "use bridge", timestamp: 1 }], tools: echoTools,
		}, { sessionId: "native-no-mcp" }).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(records(callsFile).find((call) => call.method === "session/new")).toMatchObject({ params: { mcpServers: [] } });
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			mcpHttp: false, omittedTools: [{ name: "echo", reason: "Agent did not advertise MCP over HTTP" }],
		});
	});

	it.skipIf(process.platform === "win32")("relaunches when toggling yolo but switches between default and accept-edits in a warm session", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime(undefined, "default");
		const active = runtime;
		const prompt = () => active.stream(model, {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		}, { sessionId: "mode-switch" }).stream.result();

		expect((await prompt()).stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			confirmedPermissionMode: "default", confirmedAcpModeId: "default",
		});
		await runtime.setPermissionMode("auto_edit");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			confirmedPermissionMode: "auto_edit", confirmedAcpModeId: "accept-edits",
		});
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp"]]);
		await runtime.setPermissionMode("yolo");
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await prompt()).stopReason).toBe("stop");
		await runtime.setPermissionMode("default");
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await prompt()).stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([
			["acp"], ["acp", "--dangerously-skip-permissions"], ["acp"],
		]);
	});

	it.skipIf(process.platform === "win32")("closes the yolo process with a parked tool call before continuing under default", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		const connections: AntigravityAcpConnection[] = [];
		runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection(options);
			connections.push(connection);
			return connection;
		}, "yolo");
		const messages = [{ role: "user" as const, content: "use bridge", timestamp: 1 }];
		const options = { sessionId: "parked-mode-switch" };
		const first = await runtime.stream(model, { messages, tools: echoTools }, options).stream.result();
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("expected a bridged tool call");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({ confirmedPermissionMode: "yolo", waitingForTools: 1 });
		expect(connections[0]?.process.alive).toBe(true);

		await runtime.setPermissionMode("default");
		expect(connections[0]?.process.alive).toBe(false);
		expect((await runtime.snapshot()).bindings).toBe(0);
		const result = await runtime.stream(model, { messages: [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 2, isError: false,
			content: [{ type: "text", text: "Late tool result" }],
		}], tools: echoTools }, options).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp", "--dangerously-skip-permissions"], ["acp"]]);
		const prompts = records(callsFile).filter((call) => call.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(JSON.stringify(prompts[1]?.prompt)).toContain("Late tool result");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({ confirmedPermissionMode: "default" });
	});

	it.skipIf(process.platform === "win32").each([
		["default", "default"], ["yolo", "default"], ["auto_edit", "auto_edit"],
	] as const)("refuses to prompt with %s when the native server cannot negotiate it", async (mode, acpPolicy) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("FAKE_AGENT_MODE_IDS", "auto,plan");
		runtime = new AntigravityRuntime(undefined, mode);
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toContain(`did not advertise permission mode '${acpPolicy}'`);
		expect(records(callsFile).map((call) => call.method)).not.toContain("session/prompt");
	});

	it.skipIf(process.platform === "win32").each([false, true])("opens and prompts through Pi without a Pi API key (stale OAuth record: %s)", async (staleOAuth) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("GEMINI_API_KEY", undefined);
		const agentDir = path.join(root, "pi");
		fs.mkdirSync(agentDir);
		if (staleOAuth) {
			fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
				"antigravity-acp": { type: "oauth", access: "stale-marker", refresh: "stale-marker", expires: 1 },
			}));
		}
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
			extensionFactories: [(pi) => registerAntigravityAcp(pi)],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
		});
		try {
			await session.bindExtensions({});
			await session.setModel(model);
			await session.prompt("hello");
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(records(callsFile).map((call) => call.method)).not.toContain("authenticate");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});

	it("does not fall back to the standalone or managed runtime if the explicit CLI path is invalid", async () => {
		vi.stubEnv("AGY_ACP_CLI", "/nonexistent/agy");
		vi.stubEnv("AGY_ACP_BIN", process.execPath);
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toContain("AGY_ACP_CLI must be the absolute path");
		expect(fetch).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(root, "pi", "antigravity-acp-provider", "gemini"))).toBe(false);
	});

	it("forces the standalone runtime when AGY_ACP_CLI is empty", () => {
		vi.stubEnv("AGY_ACP_CLI", "");
		runtime = new AntigravityRuntime();
		expect(runtime.usesNativeCli).toBe(false);
		expect(runtime.nativeCliCommand()).toBeUndefined();
		expect(createAntigravityProvider(runtime).provider.id).toBe("antigravity-acp");
	});

	it.skipIf(process.platform === "win32").each([
		["yolo", "yolo"], ["default", "default"], ["auto_edit", "auto-edit"],
	] as const)("refreshes Pi's model catalog on native CLI setup and reports %s", async (mode, label) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime(undefined, mode);
		const notify = vi.fn();
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: true, providers: [NATIVE_PROVIDER_ID], force: true });
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Models discovered:"), "info");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`Permission mode: ${label}.`), "info");
	});

	it.skipIf(process.platform === "win32")("omits native auth guidance on spawn errors", async () => {
		vi.stubEnv("AGY_ACP_CLI", "/nonexistent/agy");
		runtime = new AntigravityRuntime();
		const notify = vi.fn();
		const refresh = vi.fn();
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringContaining("AGY_ACP_CLI must be the absolute path"),
			"error",
		);
		expect(notify.mock.calls.at(-1)?.[0]).not.toContain(NATIVE_AUTH_GUIDANCE);
	});
});

it("isolates the full-delegation parent even when yolo is configured", async () => {
	vi.stubEnv("AGY_ACP_CLI", process.execPath);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	const { resolveNativeAgy } = await import("../src/acp/native-cli.js");
	runtime = new AntigravityRuntime();
	await runtime.setPermissionMode("yolo");
	expect(runtime.getPermissionMode()).toBe("default");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	expect(resolveNativeAgy(process.execPath, "yolo").args).toEqual(["acp", "--gemini-dir", dir, "--app-data-dir", "antigravity-acp"]);
	const file = path.join(dir, "antigravity-acp/settings.json");
	expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
	expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow: ["mcp(pi-bridge/*)", "mcp(pi-ext/*)"],
	} });
});

it.each(["default", "auto_edit"] as const)("full-delegation settings allow only pi-bridge in %s mode", async (mode) => {
	vi.stubEnv("AGY_ACP_CLI", process.execPath);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	const { resolveNativeAgy } = await import("../src/acp/native-cli.js");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	expect(resolveNativeAgy(process.execPath, mode).args).toEqual(["acp", "--gemini-dir", dir, "--app-data-dir", "antigravity-acp"]);
	expect(JSON.parse(fs.readFileSync(path.join(dir, "antigravity-acp/settings.json"), "utf8"))).toEqual({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow: ["mcp(pi-bridge/*)"],
	} });
});

it.skipIf(process.platform === "win32")("provisions pi-ext for full-delegation yolo without skip permissions or overwriting settings", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	runtime = new AntigravityRuntime(undefined, "yolo");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const expectedSettings = { permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow: ["mcp(pi-bridge/*)", "mcp(pi-ext/*)"],
	} };
	expect(runtime.nativeCliCommand()).toBe(executable);
	expect(fs.existsSync(file)).toBe(false);

	const result = await runtime.stream(model, {
		messages: [{ role: "user", content: "hello", timestamp: 1 }],
	}, { sessionId: "full-delegation-yolo" }).stream.result();
	expect(result.stopReason).toBe("stop");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(expectedSettings);
	expect(records(argvFile).at(-1)?.args).toEqual(["acp", "--gemini-dir", dir, "--app-data-dir", "antigravity-acp"]);
	expect(records(callsFile).find((call) => call.method === "session/prompt")?.mode).toBe("default");
	expect((await runtime.snapshot()).processes[0]).toMatchObject({ confirmedPermissionMode: "default" });

	await runtime.discoverModels(undefined);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(expectedSettings);
	expect(runtime.nativeCliCommand()).toBe(executable);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(expectedSettings);
});

it.skipIf(process.platform === "win32")("updates full-delegation settings when permissions toggle between yolo and non-yolo", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	runtime = new AntigravityRuntime(undefined, "default");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const writeSettings = (allow: string[]) => ({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow,
	} });
	const run = () => runtime!.stream(model, {
		messages: [{ role: "user", content: "hello", timestamp: 1 }],
	}, { sessionId: "full-delegation-toggle" }).stream.result();

	expect((await run()).stopReason).toBe("stop");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	expect((await runtime.snapshot()).bindings).toBe(1);

	await runtime.setPermissionMode("yolo");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]));
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(runtime.getPermissionMode()).toBe("default");

	expect((await run()).stopReason).toBe("stop");
	expect(records(argvFile).at(-1)?.args).toEqual(["acp", "--gemini-dir", dir, "--app-data-dir", "antigravity-acp"]);

	await runtime.setPermissionMode("default");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	expect((await runtime.snapshot()).bindings).toBe(0);
});

it.skipIf(process.platform === "win32")("rejects an in-flight full-delegation binding after yolo is revoked", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	let releaseInitialize!: () => void;
	const initializeGate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
	let initializeStarted!: () => void;
	const started = new Promise<void>((resolve) => { initializeStarted = resolve; });
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		const initialize = connection.initialize.bind(connection);
		connection.initialize = async (signal?: AbortSignal) => {
			initializeStarted();
			await initializeGate;
			return initialize(signal);
		};
		connections.push(connection);
		return connection;
	}, "yolo");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const writeSettings = (allow: string[]) => ({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow,
	} });
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	const options = { sessionId: "inflight-revocation" };
	const firstTurn = runtime.stream(model, { messages }, options).stream.result();
	await started;
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]));

	await runtime.setPermissionMode("default");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	releaseInitialize();

	const first = await firstTurn;
	expect(first.stopReason).toBe("error");
	expect(first.errorMessage).toContain("Permission mode changed during session setup");
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(connections[0]?.process.alive).toBe(false);

	const second = await runtime.stream(model, {
		messages: [...messages, { role: "user" as const, content: "retry", timestamp: 2 }],
	}, options).stream.result();
	expect(second.stopReason).toBe("stop");
	expect(connections).toHaveLength(2);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	expect(records(callsFile).find((call) => call.method === "session/prompt")?.mode).toBe("default");
});

it.skipIf(process.platform === "win32")("keeps permission mode unchanged when full-delegation provisioning fails and retries cleanly", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	runtime = new AntigravityRuntime(undefined, "yolo");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const writeSettings = (allow: string[]) => ({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow,
	} });
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	expect((await runtime.stream(model, { messages }, { sessionId: "provision-failure" }).stream.result()).stopReason).toBe("stop");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]));
	expect((await runtime.snapshot()).bindings).toBe(1);

	fs.rmSync(file);
	fs.mkdirSync(file);
	await expect(runtime.setPermissionMode("default")).rejects.toThrow();
	expect((await runtime.snapshot()).bindings).toBe(1);
	fs.rmdirSync(file);

	await runtime.setPermissionMode("default");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	expect((await runtime.snapshot()).bindings).toBe(0);
});

it.skipIf(process.platform === "win32")("keeps marker-resolved full-delegation reported mode default until switching to organic", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	runtime = new AntigravityRuntime(undefined, "default");
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";
	const organicMarker = "Intro\nYou are a COORDINATOR who executes understood work inline.\nStay lean.";
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	const options = { sessionId: "marker-modes" };

	const first = await runtime.stream(model, { systemPrompt: fullMarker, messages }, options).stream.result();
	expect(first.stopReason).toBe("stop");
	expect(runtime.getPermissionMode()).toBe("default");

	await runtime.setPermissionMode("yolo");
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(runtime.getPermissionMode()).toBe("default");
	expect((await runtime.snapshot()).permissionMode).toBe("default");

	const second = await runtime.stream(model, {
		systemPrompt: organicMarker,
		messages: [...messages, first, { role: "user" as const, content: "next", timestamp: 2 }],
	}, options).stream.result();
	expect(second.stopReason).toBe("stop");
	expect(runtime.getPermissionMode()).toBe("yolo");
	expect((await runtime.snapshot()).permissionMode).toBe("yolo");
});

it.skipIf(process.platform === "win32")("rejects an in-flight full-delegation binding after an ABA permission toggle", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "full-delegation");
	let releaseInitialize!: () => void;
	const initializeGate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
	let initializeStarted!: () => void;
	const started = new Promise<void>((resolve) => { initializeStarted = resolve; });
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		const initialize = connection.initialize.bind(connection);
		connection.initialize = async (signal?: AbortSignal) => {
			initializeStarted();
			await initializeGate;
			return initialize(signal);
		};
		connections.push(connection);
		return connection;
	}, "default");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const writeSettings = (allow: string[]) => ({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow,
	} });
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	const options = { sessionId: "inflight-aba" };
	const firstTurn = runtime.stream(model, { messages }, options).stream.result();
	await started;
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));

	await runtime.setPermissionMode("yolo");
	await runtime.setPermissionMode("default");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
	releaseInitialize();

	const first = await firstTurn;
	expect(first.stopReason).toBe("error");
	expect(first.errorMessage).toContain("Permission mode changed during session setup");
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(connections[0]?.process.alive).toBe(false);

	const second = await runtime.stream(model, {
		messages: [...messages, { role: "user" as const, content: "retry", timestamp: 2 }],
	}, options).stream.result();
	expect(second.stopReason).toBe("stop");
	expect(connections).toHaveLength(2);
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)"]));
});

it.skipIf(process.platform === "win32")("rewrites marker-resolved full-delegation settings when revoking yolo during in-flight binding setup", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	let releaseInitialize!: () => void;
	const initializeGate = new Promise<void>((resolve) => { releaseInitialize = resolve; });
	let initializeStarted!: () => void;
	const started = new Promise<void>((resolve) => { initializeStarted = resolve; });
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		const initialize = connection.initialize.bind(connection);
		connection.initialize = async (signal?: AbortSignal) => {
			initializeStarted();
			await initializeGate;
			return initialize(signal);
		};
		connections.push(connection);
		return connection;
	}, "yolo");
	const dir = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const file = path.join(dir, "antigravity-acp/settings.json");
	const writeSettings = (allow: string[]) => ({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow,
	} });
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	const options = { sessionId: "inflight-marker-revocation" };
	const firstTurn = runtime.stream(model, { systemPrompt: fullMarker, messages }, options).stream.result();
	await started;
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(writeSettings(["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]));

	await runtime.setPermissionMode("default");
	const rewritten = JSON.parse(fs.readFileSync(file, "utf8"));
	releaseInitialize();
	expect(rewritten).toEqual(writeSettings(["mcp(pi-bridge/*)"]));

	const first = await firstTurn;
	expect(first.stopReason).toBe("error");
	expect(first.errorMessage).toContain("Permission mode changed during session setup");
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(connections[0]?.process.alive).toBe(false);
});

it.skipIf(process.platform === "win32")("keeps restricted reported mode across organic sessions until the restricted session closes", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	runtime = new AntigravityRuntime(undefined, "yolo");
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";
	const organicMarker = "Intro\nYou are a COORDINATOR who executes understood work inline.\nStay lean.";

	const firstA = await runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [{ role: "user", content: "hello A", timestamp: 1 }],
	}, { sessionId: "A" }).stream.result();
	expect(firstA.stopReason).toBe("stop");
	const firstB = await runtime.stream(model, {
		systemPrompt: organicMarker,
		messages: [{ role: "user", content: "hello B", timestamp: 1 }],
	}, { sessionId: "B" }).stream.result();
	expect(firstB.stopReason).toBe("stop");
	expect(runtime.getPermissionMode()).toBe("default");

	await runtime.setPermissionMode("default");
	await runtime.setPermissionMode("yolo");
	expect(runtime.getPermissionMode()).toBe("default");
	const file = path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation", "antigravity-acp", "settings.json");
	expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ permissions: {
		deny: ["write_file(*)", "command(*)"],
		allow: ["mcp(pi-bridge/*)", "mcp(pi-ext/*)"],
	} });

	const secondB = await runtime.stream(model, {
		systemPrompt: organicMarker,
		messages: [
			{ role: "user", content: "hello B", timestamp: 1 },
			firstB,
			{ role: "user", content: "next B", timestamp: 2 },
		],
	}, { sessionId: "B" }).stream.result();
	expect(secondB.stopReason).toBe("stop");
	expect(runtime.getPermissionMode()).toBe("default");

	await runtime.closeSession("A");
	expect(runtime.getPermissionMode()).toBe("yolo");
});

it.skipIf(process.platform === "win32")("drops restricted ephemeral profiles after a successful turn", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	runtime = new AntigravityRuntime(undefined, "yolo");
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";

	const result = await runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [{ role: "user", content: "hello ephemeral", timestamp: 1 }],
	}).stream.result();
	expect(result.stopReason).toBe("stop");
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(runtime.getPermissionMode()).toBe("yolo");
});

it.skipIf(process.platform === "win32")("drops restricted ephemeral profiles after rejected binding creation", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		connection.initialize = async () => { throw new Error("ephemeral setup rejected"); };
		connections.push(connection);
		return connection;
	}, "yolo");
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";

	const result = await runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [{ role: "user", content: "hello rejected", timestamp: 1 }],
	}).stream.result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("ephemeral setup rejected");
	expect(connections).toHaveLength(1);
	expect(connections[0]?.process.alive).toBe(false);
	expect((await runtime.snapshot()).bindings).toBe(0);
	expect(runtime.getPermissionMode()).toBe("yolo");
});

it.skipIf(process.platform === "win32")("cleans restricted ephemeral profile when a steered binding's process exits", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	let cancelRequested = false;
	let releaseCancel!: () => void;
	const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		if (connections.length === 0) {
			const cancel = connection.cancel.bind(connection);
			connection.cancel = async (sessionId: string) => {
				cancelRequested = true;
				await cancelGate;
				await cancel(sessionId);
			};
		}
		connections.push(connection);
		return connection;
	}, "yolo", undefined, { idleMs: 60_000 });
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";
	const original = { role: "user" as const, content: "permission", timestamp: 1 };
	const first = await runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [original],
	}).stream.result();
	expect(first.stopReason).toBe("toolUse");
	const call = first.content.find((block) => block.type === "toolCall");
	if (!call) throw new Error("expected a permission tool call");
	expect(connections).toHaveLength(1);
	expect(connections[0]?.process.alive).toBe(true);
	expect((await runtime.snapshot()).bindings).toBe(1);

	const controller = new AbortController();
	const steered = runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [original, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name,
			content: [{ type: "text", text: "Allow once" }], isError: false, timestamp: 2,
			details: { kind: PERMISSION_RESULT_KIND, requestId: call.id, optionId: "allow-once", cancelled: false },
		}, { role: "user", content: "Summarize instead.", timestamp: 3 }],
	}, { signal: controller.signal }).stream.result();
	try {
		await vi.waitFor(() => expect(cancelRequested).toBe(true));
		controller.abort();
		releaseCancel();
		const aborted = await steered;
		expect(aborted.stopReason).toBe("aborted");
		expect(aborted.content).toEqual([]);
		await vi.waitFor(() => expect((runtime as unknown as { busyKeys: Map<string, number> }).busyKeys.size).toBe(0));
		expect(connections).toHaveLength(1);
		expect(connections[0]?.process.alive).toBe(true);
		expect((await runtime.snapshot()).bindings).toBe(1);

		await connections[0]!.process.close();
		await vi.waitFor(async () => expect((await runtime!.snapshot()).bindings).toBe(0));
		expect(runtime.getPermissionMode()).toBe("yolo");
	} finally {
		releaseCancel();
	}
});

it.skipIf(process.platform === "win32")("fails closed when closeSession races a pending capacity eviction", async () => {
	const executable = installFakeCli("native-cli", true);
	vi.stubEnv("AGY_ACP_CLI", executable);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
	const { saveOrchestratorMode } = await import("../src/config.js");
	saveOrchestratorMode("auto");
	let releaseEviction!: () => void;
	const evictionGate = new Promise<void>((resolve) => { releaseEviction = resolve; });
	let closeRequested = false;
	let gateFirstClose = true;
	const connections: AntigravityAcpConnection[] = [];
	runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection(options);
		if (gateFirstClose) {
			gateFirstClose = false;
			const close = connection.close.bind(connection);
			connection.close = async () => {
				closeRequested = true;
				await evictionGate;
				await close();
			};
		}
		connections.push(connection);
		return connection;
	}, "yolo", undefined, { maxBindings: 1, idleMs: 60_000 });
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";

	const old = await runtime.stream(model, {
		messages: [{ role: "user", content: "hello old", timestamp: 1 }],
	}, { sessionId: "old" }).stream.result();
	expect(old.stopReason).toBe("stop");
	await vi.waitFor(() => expect((runtime as unknown as { busyKeys: Map<string, number> }).busyKeys.size).toBe(0));
	expect((await runtime.snapshot()).bindings).toBe(1);

	const pendingA = runtime.stream(model, {
		systemPrompt: fullMarker,
		messages: [{ role: "user", content: "hello A", timestamp: 1 }],
	}, { sessionId: "A" }).stream.result();
	try {
		await vi.waitFor(() => expect(closeRequested).toBe(true));
		const closing = runtime.closeSession("A");
		releaseEviction();
		await closing;
		const resultA = await pendingA;
		expect(resultA.stopReason).toBe("error");
		expect(resultA.errorMessage).toContain("closed during setup");
		expect(connections).toHaveLength(1);
		expect(connections[0]?.process.alive).toBe(false);
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect(runtime.getPermissionMode()).toBe("yolo");
	} finally {
		releaseEviction();
	}
});

it.each(["full-delegation", "organic"])("keeps %s workers out of the parent profile and yolo", async (mode) => {
	vi.stubEnv("AGY_ACP_CLI", process.execPath);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", mode);
	vi.stubEnv("GENTLE_PI_AGENTS_CHILD", "1");
	const { resolveNativeAgy } = await import("../src/acp/native-cli.js");
	expect(resolveNativeAgy(process.execPath, "yolo").args).toEqual(["acp"]);
	runtime = new AntigravityRuntime();
	expect(runtime.getPermissionMode()).toBe("default");
	await runtime.setPermissionMode("yolo");
	expect(runtime.getPermissionMode()).toBe("default");
});

it("passes a custom profile without rewriting settings", async () => {
	vi.stubEnv("AGY_ACP_GEMINI_DIR", root);
	vi.stubEnv("AGY_ACP_APP_DATA_DIR", "custom");
	fs.mkdirSync(path.join(root, "custom"));
	const file = path.join(root, "custom/settings.json");
	fs.writeFileSync(file, "{}");
	const { resolveNativeAgy } = await import("../src/acp/native-cli.js");
	expect(resolveNativeAgy(process.execPath).args).toEqual(["acp", "--gemini-dir", root, "--app-data-dir", "custom"]);
	expect(fs.readFileSync(file, "utf8")).toBe("{}");
});

it("resumes native sessions only within the same orchestrator profile", async () => {
	vi.stubEnv("AGY_ACP_CLI", installFakeCli());
	const messages = [{ role: "user" as const, content: "hello", timestamp: 1 }];
	for (const mode of [undefined, undefined, "organic"]) {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", mode);
		runtime = new AntigravityRuntime();
		expect((await runtime.stream(model, { messages }, { sessionId: "profile" }).stream.result()).stopReason).toBe("stop");
		await runtime.close();
	}
	expect(records(callsFile).map((r) => r.method).filter((m) => /^session\/(new|resume|load)$/.test(m)))
		.toEqual(["session/new", "session/resume", "session/new"]);
});

describe("persistent orchestrator mode and native CLI path", () => {
	it("persists orchestratorMode and resolves nativeProfile from config.json with env precedence", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("AGY_ACP_CLI", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { loadConfig, saveOrchestratorMode, nativeProfile, savePermissionMode } = await import("../src/config.js");

		expect(loadConfig().orchestratorMode).toBeUndefined();
		expect(nativeProfile()).toMatchObject({ mode: "default", restricted: false, forbidSkipPermissions: false, provision: false });

		saveOrchestratorMode("organic");
		expect(loadConfig().orchestratorMode).toBe("organic");
		expect(nativeProfile()).toMatchObject({ mode: "organic", restricted: false, forbidSkipPermissions: false, dir: undefined });

		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", "1");
		expect(nativeProfile()).toMatchObject({ mode: "organic", restricted: false, forbidSkipPermissions: true, dir: undefined });
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);

		saveOrchestratorMode("full-delegation");
		expect(loadConfig().orchestratorMode).toBe("full-delegation");
		expect(nativeProfile()).toMatchObject({
			mode: "full-delegation",
			restricted: true,
			forbidSkipPermissions: true,
			dir: path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation"),
			provision: true,
		});

		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "organic");
		expect(nativeProfile()).toMatchObject({ mode: "organic", restricted: false, forbidSkipPermissions: false, dir: undefined });

		savePermissionMode("auto_edit");
		expect(loadConfig()).toMatchObject({ permissions: "auto_edit", orchestratorMode: "full-delegation" });

		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		saveOrchestratorMode("default");
		expect(loadConfig().orchestratorMode).toBe("default");
		expect(nativeProfile()).toMatchObject({ mode: "default", restricted: false });
	});

	it("reads nativeCliPath from config.json with AGY_ACP_CLI precedence in config and runtime", async () => {
		vi.stubEnv("AGY_ACP_CLI", undefined);
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		const { loadConfig, resolveConfigPath } = await import("../src/config.js");
		const file = resolveConfigPath();
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ nativeCliPath: "  /opt/native/agy  ", orchestratorMode: "invalid-mode" }));
		expect(loadConfig()).toMatchObject({ nativeCliPath: "/opt/native/agy" });
		expect(loadConfig().orchestratorMode).toBeUndefined();
		expect(resolveRuntimeSelection()).toEqual({ kind: "native", cliPath: "/opt/native/agy" });

		runtime = new AntigravityRuntime();
		expect(runtime.usesNativeCli).toBe(true);
		expect(() => runtime?.nativeCliCommand()).toThrow("AGY_ACP_CLI must be the absolute path");
		await runtime.close();
		runtime = undefined;

		vi.stubEnv("AGY_ACP_CLI", "");
		expect(resolveRuntimeSelection()).toEqual({ kind: "standalone" });
		vi.stubEnv("AGY_ACP_CLI", process.execPath);
		expect(resolveRuntimeSelection()).toEqual({ kind: "native", cliPath: process.execPath });
		runtime = new AntigravityRuntime();
		expect(runtime.nativeCliCommand()).toBe(process.execPath);

		fs.writeFileSync(file, JSON.stringify({ nativeCliPath: "   " }));
		expect(loadConfig().nativeCliPath).toBeUndefined();
		vi.stubEnv("AGY_ACP_CLI", undefined);
		vi.stubEnv("AGY_ACP_BIN", undefined);
		vi.stubEnv("PATH", "");
		expect(resolveRuntimeSelection()).toEqual({ kind: "none" });
	});
});

describe("official agy CLI auto-discovery", () => {
	const missingConfig = () => path.join(root, "missing", "config.json");

	function installAgy(directory: string, mode = 0o755): string {
		const folder = path.join(root, directory);
		fs.mkdirSync(folder, { recursive: true });
		const executable = path.join(folder, "agy");
		fs.writeFileSync(executable, "#!/bin/sh\n", { mode });
		return executable;
	}

	it.skipIf(process.platform === "win32")("selects the first executable agy on PATH, including through a symlink", () => {
		const first = installAgy("first");
		const second = installAgy("second");
		const linked = path.join(root, "linked");
		fs.mkdirSync(linked);
		fs.symlinkSync(second, path.join(linked, "agy"));
		const search = (...directories: string[]) => resolveRuntimeSelection(missingConfig(), { PATH: directories.join(":") }, "linux");
		expect(search(path.join(root, "absent"), path.dirname(first), path.dirname(second))).toEqual({ kind: "native", cliPath: first });
		expect(search(linked)).toEqual({ kind: "native", cliPath: path.join(linked, "agy") });

		vi.stubEnv("AGY_ACP_CLI", undefined);
		vi.stubEnv("AGY_ACP_BIN", undefined);
		vi.stubEnv("PATH", path.dirname(first));
		runtime = new AntigravityRuntime();
		expect(runtime.usesNativeCli).toBe(true);
		expect(runtime.nativeCliCommand()).toBe(first);
	});

	it.skipIf(process.platform === "win32")("resolves a parent component after a PATH symlink against the symlink target", () => {
		const lexical = installAgy("releases");
		const actual = installAgy("versions/v1");
		const target = path.join(root, "versions/v1/bin");
		fs.mkdirSync(target);
		fs.symlinkSync(target, path.join(root, "releases/current"));
		// Built by hand: path.join would collapse the parent component under test.
		const directory = `${root}/releases/current/..`;
		for (const PATH of [directory, `${directory}/`]) {
			const resolved = resolveRuntimeSelection(missingConfig(), { PATH }, "linux");
			expect(resolved).toEqual({ kind: "native", cliPath: `${directory}/agy` });
			expect(fs.realpathSync.native(`${directory}/agy`)).toBe(actual);
			expect(fs.realpathSync.native(`${directory}/agy`)).not.toBe(lexical);
		}
	});

	it.skipIf(process.platform === "win32")("ignores empty and relative PATH entries, directories, and non-executable files", () => {
		const relative = path.relative(process.cwd(), path.dirname(installAgy("relative")));
		const plain = path.dirname(installAgy("plain", 0o644));
		const folder = path.join(root, "folder");
		fs.mkdirSync(path.join(folder, "agy"), { recursive: true });
		const search = (...directories: string[]) => resolveRuntimeSelection(missingConfig(), { PATH: directories.join(":") }, "linux");
		expect(search("", relative, ".", plain, folder)).toEqual({ kind: "none" });
		const valid = installAgy("valid");
		expect(search("", relative, ".", plain, folder, path.dirname(valid))).toEqual({ kind: "native", cliPath: valid });
	});

	it.skipIf(process.platform === "win32")("applies AGY_ACP_CLI, nativeCliPath, and AGY_ACP_BIN before PATH", () => {
		const discovered = installAgy("bin");
		const PATH = path.dirname(discovered);
		const config = path.join(root, "config.json");
		fs.writeFileSync(config, JSON.stringify({ nativeCliPath: "/configured/agy" }));

		expect(resolveRuntimeSelection(config, { PATH, AGY_ACP_CLI: "/explicit/agy", AGY_ACP_BIN: "/standalone" }, "linux")).toEqual({ kind: "native", cliPath: "/explicit/agy" });
		expect(resolveRuntimeSelection(config, { PATH, AGY_ACP_CLI: "" }, "linux")).toEqual({ kind: "standalone" });
		expect(resolveRuntimeSelection(config, { PATH, AGY_ACP_BIN: "/standalone" }, "linux")).toEqual({ kind: "native", cliPath: "/configured/agy" });
		expect(resolveRuntimeSelection(missingConfig(), { PATH, AGY_ACP_BIN: "/standalone" }, "linux")).toEqual({ kind: "standalone" });
		expect(resolveRuntimeSelection(missingConfig(), { PATH, AGY_ACP_BIN: "  " }, "linux")).toEqual({ kind: "native", cliPath: discovered });
	});

	it("discovers agy.exe or agy.com on Windows and never a command shim", () => {
		const files = new Set(["C:\\shims\\agy.cmd", "C:\\shims\\agy.bat", "C:\\shims\\agy", "C:\\Program Files\\agy\\agy.exe", "D:\\com\\agy.com"]);
		const stat = vi.spyOn(fs, "statSync").mockImplementation(((file: string) => {
			if (!files.has(file)) throw new Error("ENOENT");
			return { isFile: () => true };
		}) as never);
		try {
			const search = (PATH: string) => resolveRuntimeSelection(missingConfig(), { PATH }, "win32");
			expect(search("relative;C:\\shims;C:\\Program Files\\agy")).toEqual({ kind: "native", cliPath: "C:\\Program Files\\agy\\agy.exe" });
			expect(search("D:\\com")).toEqual({ kind: "native", cliPath: "D:\\com\\agy.com" });
			expect(search("C:\\shims")).toEqual({ kind: "none" });
		} finally {
			stat.mockRestore();
		}
	});

	it("selects no runtime when agy is not on PATH and standalone was not chosen", () => {
		expect(resolveRuntimeSelection(missingConfig(), { PATH: root })).toEqual({ kind: "none" });
		expect(resolveRuntimeSelection(missingConfig(), {})).toEqual({ kind: "none" });
		expect(resolveRuntimeSelection(missingConfig(), { PATH: root, AGY_ACP_BIN: "  " })).toEqual({ kind: "none" });
	});
});

describe("orchestratorMode auto", () => {
	const fullMarker = "Intro\nYou are a COORDINATOR in full delegation mode:\nFollow the plan.";
	const organicMarker = "Intro\nYou are a COORDINATOR who executes understood work inline.\nStay lean.";
	const managedDir = () => path.join(root, "pi", "antigravity-acp-provider", "profiles", "full-delegation");
	const gentleConfigHome = () => path.join(root, "gentle-ai-config");

	it("detects full-delegation and organic from trusted instructions", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { loadConfig, nativeProfile, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		expect(loadConfig().orchestratorMode).toBe("auto");
		expect(nativeProfile(undefined, fullMarker)).toMatchObject({
			mode: "full-delegation",
			restricted: true,
			forbidSkipPermissions: true,
			dir: managedDir(),
			provision: true,
		});
		expect(nativeProfile(undefined, organicMarker)).toMatchObject({
			mode: "organic",
			restricted: false,
			forbidSkipPermissions: false,
			dir: undefined,
		});
		expect(nativeProfile(undefined, `${fullMarker}\n${organicMarker}`)).toMatchObject({
			mode: "default",
			restricted: false,
			forbidSkipPermissions: false,
		});
	});

	it("prefers GENTLE_PI_ORCHESTRATOR_MODE over instructions and profiles.json", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { loadConfig, nativeProfile, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		fs.mkdirSync(gentleConfigHome(), { recursive: true });
		fs.writeFileSync(
			path.join(gentleConfigHome(), "profiles.json"),
			JSON.stringify({ active: "gentle", workflow: { gentle: { orchestratorMode: "full-delegation" } } }),
		);

		vi.stubEnv("GENTLE_PI_ORCHESTRATOR_MODE", "organic");
		expect(nativeProfile(undefined, fullMarker)).toMatchObject({
			mode: "organic",
			restricted: false,
			forbidSkipPermissions: false,
			dir: undefined,
		});
		expect(loadConfig().orchestratorMode).toBe("auto");

		vi.stubEnv("GENTLE_PI_ORCHESTRATOR_MODE", "full-delegation");
		expect(nativeProfile(undefined, organicMarker)).toMatchObject({
			mode: "full-delegation",
			restricted: true,
			forbidSkipPermissions: true,
			dir: managedDir(),
		});
	});

	it("falls back to profiles.json when instructions have no marker and defaults when unavailable", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { nativeProfile, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		expect(nativeProfile(undefined, "no coordinator marker here")).toMatchObject({
			mode: "default",
			restricted: false,
		});

		fs.mkdirSync(gentleConfigHome(), { recursive: true });
		const profiles = path.join(gentleConfigHome(), "profiles.json");
		fs.writeFileSync(
			profiles,
			JSON.stringify({ active: "delivery", workflow: { delivery: { orchestratorMode: "organic" } } }),
		);
		expect(nativeProfile(undefined, "no marker")).toMatchObject({
			mode: "organic",
			restricted: false,
			dir: undefined,
		});
		expect(nativeProfile()).toMatchObject({ mode: "organic", restricted: false });

		fs.writeFileSync(profiles, "{not json");
		expect(nativeProfile(undefined, "no marker")).toMatchObject({ mode: "default", restricted: false });

		fs.rmSync(profiles);
		vi.stubEnv("GENTLE_PI_CONFIG_HOME", undefined);
		fs.mkdirSync(path.join(root, "gentle-shell-config"), { recursive: true });
		fs.writeFileSync(
			path.join(root, "gentle-shell-config", "profiles.json"),
			JSON.stringify({ active: "shell", workflow: { shell: { orchestratorMode: "full-delegation" } } }),
		);
		expect(nativeProfile(undefined, "no marker")).toMatchObject({
			mode: "full-delegation",
			restricted: true,
			dir: managedDir(),
		});
	});

	it("lets an explicit AGY_ACP_ORCHESTRATOR_MODE override persisted auto", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", "organic");
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { nativeProfile, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		fs.mkdirSync(gentleConfigHome(), { recursive: true });
		fs.writeFileSync(
			path.join(gentleConfigHome(), "profiles.json"),
			JSON.stringify({ active: "gentle", workflow: { gentle: { orchestratorMode: "full-delegation" } } }),
		);
		expect(nativeProfile(undefined, fullMarker)).toMatchObject({
			mode: "organic",
			restricted: false,
			forbidSkipPermissions: false,
			dir: undefined,
		});
	});

	it("keeps auto-resolved full-delegation children out of the restricted parent profile", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", "1");
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { nativeProfile, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		expect(nativeProfile(undefined, fullMarker)).toMatchObject({
			mode: "default",
			restricted: false,
			forbidSkipPermissions: true,
			dir: undefined,
			provision: false,
		});
	});

	it("ignores inherited prototype keys in profiles.json workflow lookups", async () => {
		vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
		vi.stubEnv("GENTLE_PI_AGENTS_CHILD", undefined);
		vi.stubEnv("AGY_ACP_GEMINI_DIR", undefined);
		const { nativeProfile, resolveAutoOrchestratorMode, saveOrchestratorMode } = await import("../src/config.js");

		saveOrchestratorMode("auto");
		fs.mkdirSync(gentleConfigHome(), { recursive: true });
		const profiles = path.join(gentleConfigHome(), "profiles.json");
		for (const active of ["toString", "__proto__", "constructor"]) {
			fs.writeFileSync(profiles, JSON.stringify({ active, workflow: {} }));
			expect(resolveAutoOrchestratorMode()).toBe("default");
			expect(nativeProfile(undefined, "no marker")).toMatchObject({ mode: "default", restricted: false });
		}
	});
});
