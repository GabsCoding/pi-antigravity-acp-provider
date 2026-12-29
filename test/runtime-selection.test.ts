import { isRetryableAssistantError, normalizeContext, type ModelsPublication } from "@earendil-works/pi-ai";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerAntigravityAcp } from "../extensions/index.js";
import { QUOTA_REQUEST_CHANNEL } from "../src/constants.js";
import { FALLBACK_MODELS } from "../src/models.js";
import { createAntigravityProvider } from "../src/provider.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { currentBootId } from "../src/tasks/ledger.js";
import { runSetupWizard } from "../src/wizard.js";
import { createFakeContext, createFakeExtensionApi } from "./helpers/fake-extension-api.js";
import { recordLaunches } from "./helpers/process-spies.js";

const NOT_SELECTED =
	"No Antigravity runtime is selected. Install the official agy CLI so it is on PATH, or set nativeCliPath in the provider config.json " +
	"or AGY_ACP_CLI to its absolute path. To use the standalone runtime instead, set AGY_ACP_CLI=\"\" or set AGY_ACP_BIN to its binary. " +
	"Then restart Pi.";
const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).href;
const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
const user = (content: string) => normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] });

let root: string;
let marker: string;
let spawned: string[];
let cleanup: Array<() => Promise<unknown>>;

function configDirectory(): string {
	return path.join(root, "agent", "antigravity-acp-provider");
}

function writeSaved(file: string, contents: string, mode = 0o600): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, contents, { mode });
}

/** Every file below the isolated home, so any write, change, or deletion shows up. */
function savedState(): Record<string, string> {
	return Object.fromEntries(fs.readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.join(entry.parentPath, entry.name))
		.sort()
		.map((file) => [path.relative(root, file), fs.readFileSync(file, "utf8")]));
}

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "runtime-selection-")));
	marker = path.join(root, "standalone-ran");
	cleanup = [];
	vi.spyOn(os, "homedir").mockReturnValue(root);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	vi.stubEnv("GEMINI_HOME", undefined);
	vi.stubEnv("GEMINI_API_KEY", undefined);
	vi.stubEnv("AGY_ACP_ORCHESTRATOR_MODE", undefined);
	// The state under test: no native CLI and no explicit standalone choice.
	vi.stubEnv("AGY_ACP_CLI", undefined);
	vi.stubEnv("AGY_ACP_BIN", undefined);
	vi.stubEnv("PATH", path.join(root, "empty-bin"));
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network requests expected")));
	// The background-run ledger reads the OS boot ID once per process; do that before recording launches.
	currentBootId();
	spawned = recordLaunches();

	// An installed managed runtime and saved standalone state are not a choice, and must survive.
	writeSaved(path.join(root, ".local", "opt", "agy-acp", "current", binaryName),
		`#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\nimport(${JSON.stringify(fixture)});\n`, 0o755);
	writeSaved(path.join(root, ".local", "opt", "agy-acp", "current", "localharness_external"), "", 0o755);
	writeSaved(path.join(configDirectory(), "gemini", "antigravity-acp", "acp_token.json"), '{"placeholder":true}');
	writeSaved(path.join(configDirectory(), "sessions.json"), '{"saved":"sessions"}');
	writeSaved(path.join(configDirectory(), "config.json"), '{"runtimeUpdates":"automatic"}');
});

afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function createRuntime(): AntigravityRuntime {
	const runtime = new AntigravityRuntime();
	cleanup.push(() => runtime.close());
	return runtime;
}

async function loadExtension() {
	const pi = createFakeExtensionApi(new Map());
	registerAntigravityAcp(pi.api);
	const ctx = createFakeContext({ sessionId: "selection", cwd: root });
	cleanup.push(() => pi.emit("session_shutdown", { reason: "quit" }, ctx));
	await pi.emit("session_start", {}, ctx);
	return { pi, ctx, run: (args: string) => pi.commands.get("antigravity-acp")!.handler(args, ctx as never) };
}

describe("no runtime selected", () => {
	let before: Record<string, string>;
	beforeEach(() => { before = savedState(); });
	// Checked after every action below: nothing ran, nothing was fetched, nothing saved was touched.
	afterEach(() => {
		expect(spawned).toEqual([]);
		expect(fetch).not.toHaveBeenCalled();
		expect(savedState()).toEqual(before);
	});

	it("fails a provider turn with one actionable error that Pi does not retry", async () => {
		const { provider } = createAntigravityProvider(createRuntime());
		const result = await provider.streamSimple(FALLBACK_MODELS[0]!, user("hello"), { sessionId: "turn", apiKey: "test-key" }).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage: NOT_SELECTED });
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	it.each<[string, (runtime: AntigravityRuntime) => Promise<unknown>]>([
		["model discovery", (runtime) => runtime.discoverModels("test-key")],
		["quota", (runtime) => runtime.quota("test-key")],
		["Google login", (runtime) => runtime.loginGoogle()],
		["API key verification", (runtime) => runtime.verifyApiKey("test-key")],
		["logout", (runtime) => runtime.logout()],
	])("rejects %s", async (_name, action) => {
		await expect(action(createRuntime())).rejects.toThrow(NOT_SELECTED);
	});

	it("does not download a runtime when none is installed", async () => {
		vi.mocked(os.homedir).mockReturnValue(path.join(root, "empty-home"));
		await expect(createRuntime().discoverModels("test-key")).rejects.toThrow(NOT_SELECTED);
	});

	it("keeps the standalone provider ID, restores the stored catalog, and ignores an online refresh", async () => {
		const { provider } = createAntigravityProvider(createRuntime());
		expect(provider.id).toBe("antigravity-acp");
		expect(provider.auth.oauth).toBeDefined();
		const signal = new AbortController().signal;
		const publish = vi.fn(async ({ update }: ModelsPublication) => { update?.(); return true; });
		const stored = { models: [{ ...FALLBACK_MODELS[0]!, id: "gemini-saved" }] };
		await provider.refreshModels!({ allowNetwork: false, signal, stored, publish });
		await provider.refreshModels!({ allowNetwork: true, signal, credential: { type: "api_key", key: "test-key" }, publish });
		expect(provider.getModels().map((entry) => entry.id)).toEqual(["gemini-saved"]);
		expect(publish).toHaveBeenCalledOnce();
		expect(publish.mock.calls[0]![0]).not.toHaveProperty("persist");
	});

	it.each(["linux", "win32"] as const)("rejects manual Google login on %s before preparing the OAuth relay", async (platform) => {
		const original = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...original, value: platform });
		cleanup.push(async () => { Object.defineProperty(process, "platform", original); });
		vi.stubEnv("PI_ANTIGRAVITY_ACP_OAUTH_MODE", "manual");
		// The relay removes its files when disposed, so watch for the directory being created at all.
		const createDirectory = vi.spyOn(fs, "mkdtempSync");
		const { provider } = createAntigravityProvider(createRuntime());
		const prompt = vi.fn(async () => "unused");
		await expect(provider.auth.oauth!.login({ prompt, notify: vi.fn() } as never)).rejects.toThrow(NOT_SELECTED);
		expect(createDirectory).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it("does not ask for an API key it cannot verify", async () => {
		const { provider } = createAntigravityProvider(createRuntime());
		const prompt = vi.fn(async () => "test-key");
		await expect(provider.auth.apiKey!.login!({ prompt, notify: vi.fn() } as never)).rejects.toThrow(NOT_SELECTED);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("stops the setup wizard before it touches the runtime", async () => {
		const ctx = createFakeContext({ sessionId: "wizard" });
		await runSetupWizard(ctx as never, createRuntime());
		expect(ctx.ui.notify.mock.calls).toEqual([[NOT_SELECTED, "error"]]);
		expect(ctx.ui.select).not.toHaveBeenCalled();
	});

	it.each(["setup", "qualify", "update", "update-runtime", "logout", "account", "switch-account"])("refuses /antigravity-acp %s", async (command) => {
		const { ctx, run } = await loadExtension();
		await run(command);
		expect(ctx.ui.notify.mock.calls).toEqual([[NOT_SELECTED, "error"]]);
	});

	it("explains the quota command and event failure", async () => {
		const { pi, ctx, run } = await loadExtension();
		ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(undefined);
		await run("quota");
		expect(ctx.ui.notify.mock.lastCall![0]).toContain(`Antigravity quota: unavailable (${NOT_SELECTED})`);
		const reply = vi.fn();
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });
		await vi.waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith({ ok: false, error: NOT_SELECTED }));
	});

	it.each(["doctor", "status", "doctor --verbose"])("reports the missing selection in %s", async (command) => {
		const { ctx, run } = await loadExtension();
		await run(command);
		const text = ctx.ui.notify.mock.lastCall![0] as string;
		expect(text).toContain("Runtime: none selected;");
		expect(text).toContain(NOT_SELECTED);
		expect(text).not.toContain(root);
	});

	it("starts a session without an update check in notify mode", async () => {
		writeSaved(path.join(configDirectory(), "config.json"), '{"runtimeUpdates":"notify"}');
		before = savedState();
		const { pi, ctx } = await loadExtension();
		expect(pi.providers.map((provider) => provider.id)).toEqual(["antigravity-acp"]);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});
});

describe.skipIf(process.platform === "win32")("explicit standalone choice", () => {
	it("still tries to download the runtime when none is installed", async () => {
		vi.mocked(os.homedir).mockReturnValue(path.join(root, "empty-home"));
		vi.stubEnv("AGY_ACP_CLI", "");
		await expect(createRuntime().discoverModels("test-key")).rejects.toThrow("No network requests expected");
		expect(fetch).toHaveBeenCalled();
	});

	it.each([
		["AGY_ACP_CLI", () => ""],
		["AGY_ACP_BIN", () => path.join(root, ".local", "opt", "agy-acp", "current", binaryName)],
	])("runs the installed runtime again with its saved login through %s", async (name, value) => {
		vi.stubEnv(name, value());
		// Also proves that the spies and marker above observe a real launch.
		const runtime = createRuntime();
		const models = await runtime.discoverModels(undefined);
		expect(models.length).toBeGreaterThan(0);
		expect(fs.readFileSync(marker, "utf8")).toBe("ran");
		expect(spawned.some((entry) => entry.startsWith("spawn "))).toBe(true);
		expect(runtime.inspectLocalAuth().status).toBe("oauth-present");
		expect(createAntigravityProvider(runtime).provider.id).toBe("antigravity-acp");
	});
});
