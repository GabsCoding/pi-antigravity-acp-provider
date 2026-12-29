import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Context, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { resolveNativeAgy } from "../src/acp/native-cli.js";
import { loadConfig, resolveRuntimeSelection } from "../src/config.js";
import { PACKAGE_VERSION } from "../src/constants.js";
import { AntigravityRuntime } from "../src/runtime.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8_192,
};

let root: string;
let callsFile: string;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tos-compliance-")));
	callsFile = path.join(root, "calls.jsonl");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
	vi.stubEnv("FAKE_AGENT_LOG_FILE", callsFile);
});

afterEach(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function records() {
	return fs.readFileSync(callsFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

const sources = fs.readdirSync(sourceRoot, { recursive: true, encoding: "utf8" })
	.filter((file) => /\.(?:ts|mjs|js)$/u.test(file))
	.map((file) => ({ file: file.replaceAll(path.sep, "/"), text: fs.readFileSync(path.join(sourceRoot, file), "utf8") }));

/** Lists `file: match` for each source the detector flags, so a failure names the offender. */
function violations(detect: (text: string, file: string) => string[]): string[] {
	return sources.flatMap(({ file, text }) => detect(text, file).map((match) => `${file}: ${match}`));
}

const PRIVATE_ENDPOINTS = [
	"generativelanguage.googleapis.com",
	"cloudcode-pa",
	"daily-cloudcode-pa",
	"autopush-cloudcode-pa",
	"aiplatform.googleapis.com",
	"/v1internal:",
];

function privateEndpoints(text: string): string[] {
	const lower = text.toLowerCase();
	return PRIVATE_ENDPOINTS.filter((endpoint) => lower.includes(endpoint));
}

/** Finds content reads and opens whose statement names the token file, directly or through a variable holding its path. */
function tokenFileReads(text: string): string[] {
	const variables = [...text.matchAll(/\b(?:const|let|var)\s+(\w+)[^=;]*=[^;]*acp_token\.json/gu)].map((match) => match[1]);
	const target = new RegExp(`acp_token\\.json|\\b(?:${["tokenPath", ...variables].join("|")})\\b`, "u");
	return [...text.matchAll(/\b(?:readFileSync|readFile|createReadStream|openSync|open)\s*\([^;]*/gu)]
		.map((match) => match[0])
		.filter((call) => target.test(call));
}

/** Any mention counts, which also covers bracket access and destructuring, except redaction regex literals. */
function tokenFields(text: string, file: string): string[] {
	return text.split("\n")
		.filter((line) => !(file === "acp/errors.ts" && /^\s*\/(?![/*]).*\/[a-z]*,?\s*$/u.test(line)))
		.filter((line) => /\b(?:access_token|refresh_token|id_token)\b/u.test(line))
		.map((line) => line.trim());
}

describe("ToS compliance: source guardrails", () => {
	it("scans the provider sources recursively", () => {
		expect(sources.map(({ file }) => file)).toEqual(expect.arrayContaining([
			"runtime.ts", "acp/connection.ts", "acp/errors.ts", "acp/supervisor.mjs", "mcp/bridge.ts",
		]));
	});

	it("never references private or direct Google inference endpoints", () => {
		for (const endpoint of PRIVATE_ENDPOINTS) {
			expect(privateEndpoints(`fetch("https://example.test/${endpoint}")`)).toContain(endpoint);
		}
		expect(violations(privateEndpoints)).toEqual([]);
	});

	it.each([
		'fs.readFileSync(path.join(directory, "acp_token.json"), "utf8");',
		"await fs.promises.readFile(tokenPath);",
		'const login = path.join(directory, "acp_token.json");\nfs.createReadStream(login);',
		'const fd = fs.openSync(tokenPath, "r");',
		'const handle = await fs.promises.open(tokenPath, "r");',
		'fs.open(path.join(directory, "acp_token.json"), "r", callback);',
	])("detects a token-file content read: %j", (text) => {
		expect(tokenFileReads(text)).toHaveLength(1);
	});

	it("never reads the contents of Antigravity's OAuth token file", () => {
		expect(violations(tokenFileReads)).toEqual([]);
	});

	it.each([
		"const token = login.access_token;",
		'const token = login["refresh_token"];',
		"const { id_token } = login;",
	])("detects OAuth token field access, even in the redaction module: %j", (text) => {
		expect(tokenFields(text, "acp/errors.ts")).toHaveLength(1);
	});

	it("never accesses OAuth token fields outside the redaction patterns", () => {
		expect(violations(tokenFields)).toEqual([]);
	});
});

describe("ToS compliance: ACP client behavior", () => {
	it("identifies itself transparently in ACP initialize", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		try {
			await connection.initialize();
			const initialize = records().filter((call) => call.method === "initialize");
			expect(initialize).toHaveLength(1);
			expect(initialize[0].params.clientInfo).toEqual({
				name: "pi-antigravity-acp-provider",
				title: "Pi Antigravity ACP Provider",
				version: PACKAGE_VERSION,
			});
		} finally {
			await connection.close();
		}
	});

	it("returns pi-bridge tool results to Antigravity's own agent loop within one prompt", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		const execute = vi.fn((text: string) => `Pi executed: ${text}`);
		const tools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
		const messages: Context["messages"] = [{ role: "user", content: "use bridge sequential", timestamp: 1 }];
		const run = () => runtime.stream(model, { messages: [...messages], tools }, {
			sessionId: "tos-agent-loop", apiKey: "test-key",
		}).stream.result();
		try {
			// The agent issues "second" only after it has received the result of "from gemini".
			for (const expected of ["from gemini", "second"]) {
				const turn = await run();
				expect(turn.stopReason).toBe("toolUse");
				const calls = turn.content.filter((block) => block.type === "toolCall");
				expect(calls).toHaveLength(1);
				const call = calls[0]!;
				expect(call).toMatchObject({ name: "echo", arguments: { text: expected } });
				// The agent's MCP request stays open until Pi supplies the result.
				expect((await runtime.snapshot()).processes[0]).toMatchObject({ alive: true, waitingForTools: 1 });
				expect(records().map((entry) => entry.method)).not.toContain("bridge/continue");
				messages.push(turn, {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: execute(String(call.arguments.text)) }],
					isError: false,
					timestamp: messages.length + 1,
				});
			}

			const final = await run();
			expect(final.stopReason).toBe("stop");
			expect(final.content).toEqual([{ type: "text", text: "Pi executed: second" }]);
			expect(execute.mock.calls).toEqual([["from gemini"], ["second"]]);

			const calls = records();
			const session = calls.find((call) => call.method === "session/new");
			const bridge = session.params.mcpServers.find((server: { name: string }) => server.name === "pi-bridge");
			expect(bridge).toMatchObject({ type: "http" });
			expect(new URL(bridge.url).hostname).toBe("127.0.0.1");
			// Tool results travel over MCP: Pi never re-prompts, and the agent itself finishes the turn.
			expect(calls.map((call) => call.method).filter((method) => /^(?:session\/prompt|bridge\/continue)$/u.test(method)))
				.toEqual(["session/prompt", "bridge/continue"]);
		} finally {
			await runtime.close();
		}
	});
});

describe("ToS compliance: safe defaults", () => {
	it("defaults permissions to default, never yolo, when no config file exists", () => {
		expect(loadConfig(path.join(root, "missing", "config.json")).permissions).toBe("default");
	});

	it.skipIf(process.platform === "win32")("prefers the official agy acp found on an absolute PATH directory", () => {
		const directory = path.join(root, "bin");
		const agy = path.join(directory, "agy");
		fs.mkdirSync(directory);
		fs.writeFileSync(agy, "#!/bin/sh\n", { mode: 0o755 });
		for (const name of [
			"AGY_ACP_CLI", "AGY_ACP_BIN", "AGY_ACP_ORCHESTRATOR_MODE", "AGY_ACP_GEMINI_DIR", "GENTLE_PI_AGENTS_CHILD",
		]) vi.stubEnv(name, undefined);
		vi.stubEnv("PATH", [path.join(root, "absent"), directory].join(path.delimiter));

		const missingConfig = path.join(root, "missing", "config.json");
		expect(loadConfig(missingConfig).nativeCliPath).toBeUndefined();
		expect(resolveRuntimeSelection(missingConfig)).toEqual({ kind: "native", cliPath: agy });
		expect(resolveNativeAgy(agy, loadConfig(missingConfig).permissions)).toEqual({ command: agy, args: ["acp"] });
	});
});
