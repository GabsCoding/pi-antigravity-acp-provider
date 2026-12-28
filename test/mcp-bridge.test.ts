import type { Tool } from "@earendil-works/pi-ai";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import net from "node:net";
import os from "node:os";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import {
	EAGER_BRIDGE_BUDGET_BYTES,
	MAX_MCP_TOOL_NAME_LENGTH,
	PI_BASH_MAX_TIMEOUT_SECONDS,
	PiMcpBridge,
	planToolProjection,
	type PiToolInvocation,
} from "../src/mcp/bridge.js";
import { projectToolSchema } from "../src/mcp/schema.js";

const tools: Tool[] = [
	{
		name: "echo",
		description: "Echo text",
		parameters: Type.Object({ text: Type.String() }),
	},
];

describe("PiMcpBridge", () => {
	it("authenticates, lists namespaced tools, and revalidates arguments", async () => {
		const onCall = vi.fn(async ({ arguments: args }) => ({
			content: [{ type: "text" as const, text: String(args.text) }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual(["pi_echo"]);
			const invalid = await client.callTool({ name: "pi_echo", arguments: { text: 7 } });
			expect(invalid.isError).toBe(true);
			const invalidText = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(invalidText).toContain("pi_echo");
			expect(invalidText).toContain("/text:");
			expect(invalidText).toContain("Expected arguments: {text: string}");
			expect(onCall).not.toHaveBeenCalled();
			const valid = await client.callTool({ name: "pi_echo", arguments: { text: "hello" } });
			expect(valid.content).toEqual([{ type: "text", text: "hello" }]);
			expect(onCall).toHaveBeenCalledOnce();
			const unauthorized = await fetch(descriptor.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauthorized.status).toBe(401);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("closes promptly even with an open HTTP keep-alive socket", async () => {
		const bridge = new PiMcpBridge({
			tools,
			onCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const parsed = new URL(descriptor.url);
		const socket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(`POST ${parsed.pathname} HTTP/1.1\r\nHost: ${parsed.host}\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}`);
			await new Promise<void>((resolve) => socket.once("data", () => resolve()));

			const started = Date.now();
			await Promise.race([
				bridge.close(),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("bridge.close() hung on keep-alive socket")), 1_000)),
			]);
			expect(Date.now() - started).toBeLessThan(1_000);
		} finally {
			socket.destroy();
			await bridge.close();
		}
	});

	it("projects more than 64 tools without silent truncation", async () => {
		const manyTools: Tool[] = Array.from({ length: 96 }, (_, index) => ({
			name: `tool_${index}`,
			description: `Tool ${index}`,
			parameters: Type.Object({ value: Type.String() }),
		}));
		const onCall = vi.fn(async ({ name, arguments: args }) => ({
			content: [{ type: "text" as const, text: `${name}:${String(args.value)}` }],
		}));
		const bridge = new PiMcpBridge({ tools: manyTools, onCall });
		expect(bridge.omissions).toEqual([]);
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "many-tools-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools).toHaveLength(96);
			expect(catalog.tools.at(-1)?.name).toBe("pi_tool_95");
			const result = await client.callTool({ name: "pi_tool_95", arguments: { value: "ok" } });
			expect(result.content).toEqual([{ type: "text", text: "tool_95:ok" }]);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	describe("bash timeout cap", () => {
		const bashTools: Tool[] = [{
			name: "bash",
			description: "Run a command",
			parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
		}, {
			name: "wait",
			description: "Wait in milliseconds",
			parameters: Type.Object({ timeout: Type.Number() }),
		}];

		async function callBridge(isBuiltinTool: ((name: string) => boolean) | undefined, name: string, args: Record<string, unknown>) {
			const onCall = vi.fn(async (_invocation: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "done" }] }));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall, ...(isBuiltinTool ? { isBuiltinTool } : {}) });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name, arguments: args });
				return { sent: onCall.mock.calls[0]![0].arguments, content: result.content as { type: string; text: string }[] };
			} finally {
				await client.close();
				await bridge.close();
			}
		}

		const builtin = (name: string) => name === "bash";

		it("caps a valid long timeout on Pi's built-in bash and says so", async () => {
			const capped = await callBridge(builtin, "pi_bash", { command: "make test", timeout: 900 });
			expect(capped.sent).toEqual({ command: "make test", timeout: 150 });
			expect(capped.content[0]!.text).toContain("timeout 900 s lowered to 150 s");
			expect(capped.content[1]).toEqual({ type: "text", text: "done" });

			const kept = await callBridge(builtin, "pi_bash", { command: "ls", timeout: 150 });
			expect(kept).toEqual({ sent: { command: "ls", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const other = await callBridge(() => true, "pi_wait", { timeout: 900 });
			expect(other).toEqual({ sent: { timeout: 900 }, content: [{ type: "text", text: "done" }] });
		});

		it("passes a timeout Pi's built-in bash rejects through unchanged", async () => {
			// Pi's bash accepts finite seconds above 0 up to 2147483.647 (setTimeout's limit).
			for (const timeout of [3_000_000, 2_147_484, 0, -5]) {
				const call = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout });
				expect(call).toEqual({ sent: { command: "printf ok", timeout }, content: [{ type: "text", text: "done" }] });
			}
			const largestValid = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout: 2_147_483.647 });
			expect(largestValid.sent).toEqual({ command: "printf ok", timeout: 150 });
		});

		it("leaves a bash that is not Pi's built-in uncapped", async () => {
			for (const isBuiltinTool of [undefined, () => false]) {
				const call = await callBridge(isBuiltinTool, "pi_bash", { command: "make test", timeout: 900 });
				expect(call).toEqual({ sent: { command: "make test", timeout: 900 }, content: [{ type: "text", text: "done" }] });
			}
		});

		it("defaults an omitted timeout on Pi's built-in bash to 150 s and notes only if it times out", async () => {
			const call = await callBridge(builtin, "pi_bash", { command: "make test" });
			expect(call).toEqual({ sent: { command: "make test", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const nonBuiltin = await callBridge(() => false, "pi_bash", { command: "make test" });
			expect(nonBuiltin).toEqual({ sent: { command: "make test" }, content: [{ type: "text", text: "done" }] });

			const onTimeout = vi.fn(async (_invocation: PiToolInvocation) => ({
				content: [{ type: "text" as const, text: "Command timed out after 150 seconds" }],
				isError: true,
			}));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall: onTimeout, isBuiltinTool: builtin });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "timeout-note-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name: "pi_bash", arguments: { command: "sleep 300" } });
				expect(result.isError).toBe(true);
				const content = result.content as { type: string; text: string }[];
				expect(content[0]!.text).toContain("default bash timeout was capped at 150 s");
				expect(content[1]!.text).toContain("timed out");
			} finally {
				await client.close();
				await bridge.close();
			}
		});
	});

	it("reports actionable schema errors and builds a compact parameter summary for lazy tools", async () => {
		const complexTools: Tool[] = [
			{
				name: "edit",
				description: "Edit a file",
				parameters: Type.Object({
					path: Type.String(),
					edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
				}),
			},
			{
				name: "explore",
				description: "Explore codebase",
				parameters: Type.Object({
					task: Type.String(),
					path: Type.Optional(Type.String()),
				}),
			},
			{
				name: "fetch_content",
				description: "Fetch web content",
				parameters: Type.Object({
					url: Type.Optional(Type.String()),
					mode: Type.Optional(Type.Union([Type.Literal("readable"), Type.Literal("raw")])),
					prompt: Type.Optional(Type.String()),
				}),
			},
		];
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: complexTools, onCall });
		const summary = bridge.toolParameterSummary();
		expect(summary).toContain("- pi_edit: {path: string, edits: {oldText: string, newText: string}[]}");
		expect(summary).toContain("- pi_explore: {task: string, path?: string}");
		expect(summary).toContain('- pi_fetch_content: {url?: string, mode?: "readable"|"raw", prompt?: string}');
		const bounded = bridge.toolParameterSummary(300);
		expect(bounded).toContain("pi_edit");
		expect(bounded).not.toContain("pi_fetch_content");
		expect(bounded).toContain("more tool");
		expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(300);

		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "schema-err-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const invalid = await client.callTool({
				name: "pi_edit",
				arguments: { path: "a.rs", oldText: "x", newText: "y" },
			});
			expect(invalid.isError).toBe(true);
			const text = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(text).toContain("edits");
			expect(text).toContain("{path: string, edits: {oldText: string, newText: string}[]}");
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps a pending tool alive past the client timeout with increasing progress", async () => {
		let releaseCall!: () => void;
		const bridge = new PiMcpBridge({
			tools,
			progressKeepaliveMs: 25,
			onCall: () =>
				new Promise((resolve) => {
					releaseCall = () => resolve({ content: [{ type: "text", text: "finished" }] });
				}),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "progress-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		const progressEvents: Array<{ progress: number; message?: string }> = [];
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const pending = client.callTool(
				{ name: "pi_echo", arguments: { text: "slow" } },
				undefined,
				{
					timeout: 500,
					maxTotalTimeout: 5_000,
					resetTimeoutOnProgress: true,
					onprogress: (progress) => {
						progressEvents.push({
							progress: progress.progress,
							...(progress.message !== undefined ? { message: progress.message } : {}),
						});
					},
				},
			);
			pending.catch(() => undefined);
			await vi.waitFor(() => expect(progressEvents.length).toBeGreaterThanOrEqual(3));
			// Without resetTimeoutOnProgress or keepalives, this exceeds timeout: 500.
			await new Promise((resolve) => setTimeout(resolve, 650));
			expect(progressEvents.every((entry, index) => index === 0 || entry.progress > progressEvents[index - 1]!.progress)).toBe(true);
			releaseCall();
			const result = await pending;
			expect(result.content).toEqual([{ type: "text", text: "finished" }]);
			const countAtCompletion = progressEvents.length;
			await new Promise((resolve) => setTimeout(resolve, 75));
			expect(progressEvents).toHaveLength(countAtCompletion);
		} finally {
			releaseCall?.();
			await client.close();
			await bridge.close();
		}
	});
});

describe("Pi bash timeout bounds", () => {
	// The bridge copies Pi's largest accepted timeout; a Pi upgrade that lowers it must fail here.
	it("matches the largest timeout Pi's built-in bash accepts", async () => {
		const bash = createBashToolDefinition(os.tmpdir());
		const run = (timeout: number) => bash.execute("bounds", { command: "true", timeout }, undefined, undefined, undefined as never);
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS)).resolves.toBeDefined();
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS + 0.001)).rejects.toThrow(/Invalid timeout/u);
	});
});

it("hides host review tools and dispatches only background subagent runs", async () => {
	const names = ["gentle_review", "gentle_review_run", "gentle_review_scope", "gentle_review_capture", "gentle_review_capture_group"];
	const onCall = vi.fn(async (_call: PiToolInvocation) => ({ content: [] }));
	const bridge = new PiMcpBridge({ onCall, tools: [...names, "subagent_run"].map((name) => ({
		name, description: name, parameters: Type.Object({ mode: Type.Optional(Type.String()) }, { additionalProperties: false }),
	})) });
	const descriptor = await bridge.start();
	if (!descriptor || !("url" in descriptor)) throw new Error("missing descriptor");
	const client = new Client({ name: "guard", version: "1" }, { capabilities: {} });
	try {
		const headers = Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value]));
		await client.connect(new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } }));
		expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["pi_subagent_run"]);
		const name = "pi_subagent_run";
		for (const mode of ["task", "foreground", "sync"]) {
			const rejected = await client.callTool({ name, arguments: { mode } });
			expect(rejected).toMatchObject({ isError: true });
			const text = (rejected.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(text).toContain("background");
			expect(text).toContain("180 s");
		}
		expect(onCall).not.toHaveBeenCalled();
		await client.callTool({ name, arguments: {} });
		expect(onCall.mock.calls[0]?.[0].arguments).toEqual({ mode: "background" });
		await client.callTool({ name, arguments: { mode: "background" } });
		expect(onCall.mock.calls[1]?.[0].arguments).toEqual({ mode: "background" });
		expect(onCall).toHaveBeenCalledTimes(2);
	} finally {
		await client.close();
		await bridge.close();
	}
});

describe("mutating Pi tool exclusion in full-delegation mode", () => {
	const toolset: Tool[] = ["read", "find", "grep", "ls", "write", "edit", "bash", "bash_background", "codemode", "subagent_run"].map((name) => ({
		name,
		description: `Tool ${name}`,
		parameters: Type.Object({}),
	}));
	const mutatingOmissions = ["write", "edit", "bash", "bash_background", "codemode"].map((name) => ({
		name,
		reason: "mutating tool excluded in full-delegation mode",
	}));

	it("omits write, edit, bash, bash_background, and codemode when restricted while keeping read-only and subagent tools", async () => {
		expect(planToolProjection(toolset, true)).toEqual(mutatingOmissions);
		const onCall = vi.fn(async (_call: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: toolset, onCall, restricted: true });
		expect(bridge.omissions).toEqual(mutatingOmissions);
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map(({ name, value }) => [name, value]));
		const client = new Client({ name: "restricted-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual([
				"pi_read",
				"pi_find",
				"pi_grep",
				"pi_ls",
				"pi_subagent_run",
			]);
			for (const name of ["pi_write", "pi_edit", "pi_bash", "pi_bash_background", "pi_codemode"]) {
				const result = await client.callTool({ name, arguments: {} });
				expect(result).toMatchObject({
					isError: true,
					content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
				});
			}
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps write, edit, bash, bash_background, and codemode off both pi-bridge and pi-ext while extra read-only tools land on pi-ext", async () => {
		const mixedTools: Tool[] = ["read", "write", "edit", "bash", "bash_background", "codemode", "fetch_content", "get_search_content"].map((name) => ({
			name,
			description: `Tool ${name}`,
			parameters: Type.Object({}),
		}));
		const onCall = vi.fn(async (_call: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: mixedTools, onCall, restricted: true });
		expect(bridge.omissions).toEqual(mutatingOmissions);
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const byName = Object.fromEntries(servers.map((server) => {
			if (!("url" in server)) throw new Error(`missing server ${server.name}`);
			return [server.name, server];
		}));
		const connect = async (name: "pi-bridge" | "pi-ext") => {
			const server = byName[name]!;
			const client = new Client({ name: `restricted-${name}-test`, version: "1" }, { capabilities: {} });
			const headers = Object.fromEntries(server.headers.map(({ name: headerName, value }) => [headerName, value]));
			await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }) as Parameters<typeof client.connect>[0]);
			return client;
		};
		const eagerClient = await connect("pi-bridge");
		const extraClient = await connect("pi-ext");
		try {
			expect((await eagerClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_read"]);
			expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual([
				"pi_fetch_content",
				"pi_get_search_content",
			]);
			for (const client of [eagerClient, extraClient]) {
				for (const name of ["pi_write", "pi_edit", "pi_bash", "pi_bash_background", "pi_codemode"]) {
					const result = await client.callTool({ name, arguments: {} });
					expect(result).toMatchObject({
						isError: true,
						content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
					});
				}
			}
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("keeps write, edit, bash, bash_background, and codemode exposed when not restricted", async () => {
		expect(planToolProjection(toolset, false)).toEqual([]);
		expect(planToolProjection(toolset)).toEqual([]);
		const onCall = vi.fn(async (_call: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: toolset, onCall });
		expect(bridge.omissions).toEqual([]);
		const summary = bridge.toolParameterSummary();
		for (const exposed of ["pi_read", "pi_find", "pi_grep", "pi_ls", "pi_write", "pi_edit", "pi_bash", "pi_bash_background", "pi_codemode", "pi_subagent_run"]) {
			expect(summary).toContain(`- ${exposed}:`);
		}
	});
});

describe("eager pi-bridge and lazy pi-ext split", () => {
	function makeTool(name: string, descriptionChars = 24, parameters = Type.Object({ value: Type.Optional(Type.String()) })): Tool {
		return { name, description: `${name} ${"d".repeat(descriptionChars)}`, parameters };
	}

	function httpServer(servers: Awaited<ReturnType<PiMcpBridge["startAll"]>>, name: string) {
		const server = servers.find((candidate) => candidate.name === name);
		if (!server || !("url" in server)) throw new Error(`missing ${name} server`);
		return server;
	}

	async function connect(server: { url: string; headers: Array<{ name: string; value: string }> }, label: string) {
		const client = new Client({ name: label, version: "1" }, { capabilities: {} });
		const headers = Object.fromEntries(server.headers.map(({ name, value }) => [name, value]));
		await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }) as Parameters<typeof client.connect>[0]);
		return client;
	}

	it("caps long projected names to 50 chars with a deterministic hash suffix", async () => {
		const longName = "mcp__chrome_devtools__performance_analyze_custom_track";
		const onCall = vi.fn(async (invocation: PiToolInvocation) => ({
			content: [{ type: "text" as const, text: invocation.name }],
		}));
		const makeBridge = () => new PiMcpBridge({
			tools: [makeTool(longName, 0)],
			onCall,
		});
		const bridge = makeBridge();
		const again = makeBridge();
		expect(bridge.fingerprint).toBe(again.fingerprint);
		const [server] = await bridge.startAll();
		if (!server || !("url" in server)) throw new Error("bridge did not start");
		const client = await connect(server, "long-name-test");
		try {
			const catalog = await client.listTools();
			const projected = catalog.tools[0]?.name ?? "";
			expect(projected.length).toBeLessThanOrEqual(MAX_MCP_TOOL_NAME_LENGTH);
			expect(projected.length).toBe(MAX_MCP_TOOL_NAME_LENGTH);
			expect(projected).toMatch(/^[a-zA-Z0-9_-]{1,50}$/u);
			expect(projected).toBe(again.toolParameterSummary().match(/- (pi_[^:]+):/u)?.[1]);
			expect(`mcp_pi-bridge_${projected}`).toHaveLength(64);
			expect(`mcp_pi-bridge_${projected}`).toMatch(/^[a-zA-Z0-9_-]{1,64}$/u);
			const result = await client.callTool({ name: projected, arguments: {} });
			expect(result.content).toEqual([{ type: "text", text: longName }]);
			expect(onCall).toHaveBeenCalledOnce();
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps a small toolset on a single eager pi-bridge server without pi-ext", async () => {
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: [makeTool("echo"), makeTool("read")], onCall });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
		expect(new URL(httpServer(servers, "pi-bridge").url).pathname).toBe("/mcp");
		try {
			expect((await bridge.start())?.name).toBe("pi-bridge");
		} finally {
			await bridge.close();
		}
	});

	it("splits >48 KB tools onto lazy pi-ext over one HTTP server and rejects cross-route calls", async () => {
		const tools: Tool[] = [
			{
				name: "subagent_run",
				description: `subagent_run ${"s".repeat(1_800)}`,
				parameters: Type.Object({ mode: Type.Optional(Type.String()), value: Type.Optional(Type.String()) }),
			},
			makeTool("todo", 1_600),
			makeTool("mcp__codegraph__codegraph_explore", 1_900),
			makeTool("mem_save", 1_000),
			makeTool("mem_search", 1_000),
			makeTool("read", 200),
			makeTool("gentle_ui", 7_000),
			...Array.from({ length: 30 }, (_, index) => makeTool(`mcp__chrome_devtools__heavy_${index}`, 2_400)),
		];
		const onCall = vi.fn(async (invocation: PiToolInvocation) => ({
			content: [{ type: "text" as const, text: `called:${invocation.name}` }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerServer = httpServer(servers, "pi-bridge");
		const extraServer = httpServer(servers, "pi-ext");
		expect(new URL(eagerServer.url).origin).toBe(new URL(extraServer.url).origin);
		expect(new URL(eagerServer.url).pathname).toBe("/mcp");
		expect(new URL(extraServer.url).pathname).toBe("/mcp-ext");

		const eagerClient = await connect(eagerServer, "eager-test");
		const extraClient = await connect(extraServer, "extra-test");
		try {
			const eagerCatalog = await eagerClient.listTools();
			const extraCatalog = await extraClient.listTools();
			const eagerNames = eagerCatalog.tools.map((tool) => tool.name);
			const extraNames = extraCatalog.tools.map((tool) => tool.name);
			expect(eagerNames).toContain("pi_subagent_run");
			expect(eagerNames).toContain("pi_todo");
			expect(eagerNames).toContain("pi_mcp__codegraph__codegraph_explore");
			expect(extraNames.length).toBeGreaterThan(0);
			expect(new Set([...eagerNames, ...extraNames]).size).toBe(tools.length);
			expect(Buffer.byteLength(JSON.stringify(eagerCatalog), "utf8")).toBeLessThanOrEqual(EAGER_BRIDGE_BUDGET_BYTES);

			// Both routes share one HTTP server and dispatch only their own tool set.
			const subagent = await eagerClient.callTool({ name: "pi_subagent_run", arguments: {} });
			expect(subagent.content).toEqual([{ type: "text", text: "called:subagent_run" }]);
			const extraTool = extraCatalog.tools[0]!.name;
			const extraResult = await extraClient.callTool({ name: extraTool, arguments: {} });
			expect((extraResult.content as { text?: string }[])[0]?.text).toMatch(/^called:/u);
			const crossEager = await eagerClient.callTool({ name: extraTool, arguments: {} });
			expect(crossEager).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
			const crossExtra = await extraClient.callTool({ name: "pi_subagent_run", arguments: {} });
			expect(crossExtra).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("sends every non-safe tool to lazy pi-ext in restricted full-delegation mode even when small", async () => {
		const tools = ["read", "subagent_run", "echo", "web_search", "gentle_ui", "mcp__chrome_devtools__click"].map((name) => makeTool(name));
		const onCall = vi.fn(async (invocation: PiToolInvocation) => ({
			content: [{ type: "text" as const, text: `called:${invocation.name}` }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall, restricted: true });
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerClient = await connect(httpServer(servers, "pi-bridge"), "restricted-eager");
		const extraClient = await connect(httpServer(servers, "pi-ext"), "restricted-extra");
		try {
			const eagerNames = (await eagerClient.listTools()).tools.map((tool) => tool.name);
			const extraNames = (await extraClient.listTools()).tools.map((tool) => tool.name);
			expect(eagerNames).toEqual(["pi_read", "pi_subagent_run"]);
			expect(extraNames).toEqual(["pi_echo", "pi_web_search", "pi_gentle_ui", "pi_mcp__chrome_devtools__click"]);
			const rejected = await eagerClient.callTool({ name: "pi_web_search", arguments: {} });
			expect(rejected).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
			const allowedOnExt = await extraClient.callTool({ name: "pi_echo", arguments: {} });
			expect(allowedOnExt.content).toEqual([{ type: "text", text: "called:echo" }]);
			expect(onCall).toHaveBeenCalledOnce();
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
	});

	it("keeps an unrestricted toolset at exactly 48 KB serialized on pi-bridge and splits one byte over", async () => {
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const projectedBytes = (tool: Tool) => {
			const projected = projectToolSchema(tool.parameters);
			if ("reason" in projected) throw new Error(projected.reason);
			const mcpName = `pi_${tool.name}`.replace(/[^a-zA-Z0-9_-]/gu, "_");
			return Buffer.byteLength(
				JSON.stringify({ name: mcpName, description: tool.description, inputSchema: projected.schema }),
				"utf8",
			);
		};
		const base = makeTool("boundary", 0);
		const padding = EAGER_BRIDGE_BUDGET_BYTES - projectedBytes(base);
		expect(padding).toBeGreaterThan(0);
		const exact = makeTool("boundary", padding);
		expect(projectedBytes(exact)).toBe(EAGER_BRIDGE_BUDGET_BYTES);
		const atBudget = new PiMcpBridge({ tools: [exact], onCall });
		try {
			const servers = await atBudget.startAll();
			expect(servers.map((server) => server.name)).toEqual(["pi-bridge"]);
		} finally {
			await atBudget.close();
		}

		const over = makeTool("boundary", padding + 1);
		expect(projectedBytes(over)).toBe(EAGER_BRIDGE_BUDGET_BYTES + 1);
		const overBudget = new PiMcpBridge({ tools: [over], onCall });
		try {
			const servers = await overBudget.startAll();
			expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
			const eagerClient = await connect(httpServer(servers, "pi-bridge"), "boundary-eager");
			const extraClient = await connect(httpServer(servers, "pi-ext"), "boundary-extra");
			try {
				expect((await eagerClient.listTools()).tools).toEqual([]);
				expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual(["pi_boundary"]);
			} finally {
				await eagerClient.close();
				await extraClient.close();
			}
		} finally {
			await overBudget.close();
		}
	});

	it("reports accurate pi-bridge and pi-ext ownership in toolParameterSummary", () => {
		const onCall = vi.fn(async () => ({ content: [] }));
		const bridge = new PiMcpBridge({
			tools: ["read", "find", "echo", "web_search"].map((name) => makeTool(name)),
			onCall,
			restricted: true,
		});
		const summary = bridge.toolParameterSummary();
		expect(summary).toContain("For lazy-loaded tools on MCP servers `pi-bridge` and `pi-ext`");
		const bridgeSection = summary.slice(summary.indexOf("## pi-bridge"), summary.indexOf("## pi-ext"));
		expect(bridgeSection).toContain("- pi_read:");
		expect(bridgeSection).toContain("- pi_find:");
		expect(bridgeSection).not.toContain("pi_echo");
		const extSection = summary.slice(summary.indexOf("## pi-ext"));
		expect(extSection).toContain("- pi_echo:");
		expect(extSection).toContain("- pi_web_search:");
		expect(extSection).not.toContain("pi_read");

		const fullBytes = Buffer.byteLength(summary, "utf8");
		const budget = fullBytes - 10;
		const constrained = bridge.toolParameterSummary(budget);
		expect(Buffer.byteLength(constrained, "utf8")).toBeLessThanOrEqual(budget);
		expect(constrained).toContain("- pi_read:");
		expect(constrained).not.toContain("- pi_web_search:");
		expect(constrained).toContain("inspect mcp/pi-ext/*.json");
		expect(constrained).not.toContain("inspect mcp/pi-bridge/*.json / mcp/pi-ext/*.json");

		const legacy = new PiMcpBridge({ tools: [makeTool("read"), makeTool("echo")], onCall });
		expect(legacy.toolParameterSummary()).toContain("For lazy-loaded tools on MCP server `pi-bridge`");
		expect(legacy.toolParameterSummary()).not.toContain("pi-ext");
	});

	it("exposes an empty pi-bridge plus populated pi-ext for restricted non-safe-only tools and closes cleanly", async () => {
		const onCall = vi.fn(async (invocation: PiToolInvocation) => ({
			content: [{ type: "text" as const, text: `called:${invocation.name}` }],
		}));
		const bridge = new PiMcpBridge({
			tools: ["echo", "web_search", "gentle_ui"].map((name) => makeTool(name)),
			onCall,
			restricted: true,
		});
		const servers = await bridge.startAll();
		expect(servers.map((server) => server.name)).toEqual(["pi-bridge", "pi-ext"]);
		const eagerUrl = new URL(httpServer(servers, "pi-bridge").url);
		const extraUrl = new URL(httpServer(servers, "pi-ext").url);
		const eagerClient = await connect(httpServer(servers, "pi-bridge"), "only-extra-eager");
		const extraClient = await connect(httpServer(servers, "pi-ext"), "only-extra-ext");
		try {
			expect((await eagerClient.listTools()).tools).toEqual([]);
			expect((await extraClient.listTools()).tools.map((tool) => tool.name)).toEqual([
				"pi_echo",
				"pi_web_search",
				"pi_gentle_ui",
			]);
			const rejected = await eagerClient.callTool({ name: "pi_echo", arguments: {} });
			expect(rejected).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining("Unknown or inactive Pi tool") }],
			});
			const served = await extraClient.callTool({ name: "pi_echo", arguments: {} });
			expect(served.content).toEqual([{ type: "text", text: "called:echo" }]);
		} finally {
			await eagerClient.close();
			await extraClient.close();
			await bridge.close();
		}
		await bridge.close();
		await expect(fetch(eagerUrl, { method: "POST", body: "{}" })).rejects.toThrow();
		await expect(fetch(extraUrl, { method: "POST", body: "{}" })).rejects.toThrow();
	});
});
