import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { promises as fsPromises } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { renderRuns, stopRuns } from "../src/tasks/commands.js";
import { formatBackgroundResult, MAX_DELIVERY_CHARS } from "../src/tasks/deliver.js";
import {
	ASK_TOOL_NAME,
	buildConversationDigest,
	buildConversationTranscript,
	registerAskTool,
	writeTranscriptFile,
} from "../src/tasks/ask.js";
import {
	currentBootId,
	forgetRun,
	listRunRecords,
	markInterruptedRuns,
	recordRunFinished,
	recordRunStart,
} from "../src/tasks/ledger.js";
import {
	isPathInside,
	isSafeConversationId,
	listArtifacts,
	listTaskLogs,
	openPath,
	probeLiveness,
	resolveAgyStateRoot,
	resolveConversationDir,
	tailTaskLog,
} from "../src/tasks/paths.js";
import { BackgroundRegistry, MAX_CONCURRENT, withBackgroundRegistry } from "../src/tasks/registry.js";
import {
	createFakeContext,
	createFakeExtensionApi,
	type FakeProviderRegistry,
} from "./helpers/fake-extension-api.js";

const CAP_REFUSAL = `${MAX_CONCURRENT} ask_antigravity runs are already in flight, foreground and background combined. Wait for one to finish, or stop a background run with /antigravity-acp stop <runId>; stopped runs count until they exit.`;

const spawnMock = vi.hoisted(() => ({
	active: false,
	child: undefined as unknown,
	factory: undefined as undefined | ((args: readonly unknown[]) => unknown),
	calls: [] as unknown[][],
	syncCalls: [] as unknown[][],
	syncResult: (): unknown => ({ status: 0 }),
}));

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const { EventEmitter: MockEventEmitter } = await import("node:events");
	return {
		...actual,
		spawn: (...args: Parameters<typeof actual.spawn>) => {
			if (spawnMock.active) {
				spawnMock.calls.push(args);
				if (spawnMock.factory) {
					const child = spawnMock.factory(args);
					spawnMock.child = child;
					return child as unknown as ReturnType<typeof actual.spawn>;
				}
				const child = new MockEventEmitter() as EventEmitter & { unref: () => void };
				child.unref = () => {};
				spawnMock.child = child;
				return child as unknown as ReturnType<typeof actual.spawn>;
			}
			return actual.spawn(...args);
		},
		spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
			if (spawnMock.active) {
				spawnMock.syncCalls.push(args);
				return spawnMock.syncResult() as ReturnType<typeof actual.spawnSync>;
			}
			return actual.spawnSync(...args);
		},
	};
});

function handle() {
	let killed = 0;
	return { killed: () => killed, handle: { kill: () => (killed += 1) } };
}

function fakeSpawnedChild(pid = 43_210) {
	const child = new EventEmitter() as EventEmitter & {
		pid: number;
		stdout: EventEmitter;
		stderr: EventEmitter;
		kill: ReturnType<typeof vi.fn>;
	};
	child.pid = pid;
	child.stdout = new EventEmitter();
	child.stderr = new EventEmitter();
	child.kill = vi.fn(() => true);
	return child;
}

function askFixture(options?: { registry?: BackgroundRegistry }) {
	const pi = createFakeExtensionApi(new Map() as FakeProviderRegistry);
	registerAskTool(pi.api, options?.registry);
	const ctx = createFakeContext({ sessionId: "tasks", cwd: os.tmpdir() });
	return { pi, ctx, tool: pi.tools.get(ASK_TOOL_NAME)! };
}

function textOf(result: { content?: unknown }): string {
	const content = Array.isArray(result.content) ? result.content : [];
	return content
		.map((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
		.join("");
}

function resetSpawnMock(): void {
	spawnMock.active = false;
	spawnMock.child = undefined;
	spawnMock.factory = undefined;
	spawnMock.calls = [];
	spawnMock.syncCalls = [];
	spawnMock.syncResult = () => ({ status: 0 });
}

function setPlatform(value: NodeJS.Platform): () => void {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
	Object.defineProperty(process, "platform", { value, configurable: true });
	return () => Object.defineProperty(process, "platform", descriptor);
}

describe("BackgroundRegistry", () => {
	it("refuses a run past the concurrency cap", () => {
		const registry = new BackgroundRegistry();
		for (let index = 0; index < MAX_CONCURRENT; index += 1) {
			const started = registry.begin({ prompt: `p${index}`, handle: handle().handle });
			expect(started.ok).toBe(true);
		}
		const refused = registry.begin({ prompt: "one too many", handle: handle().handle });
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toBe("concurrency");
		expect(registry.activeCount()).toBe(MAX_CONCURRENT);
	});

	it("settles a run exactly once", () => {
		const registry = new BackgroundRegistry();
		const started = registry.begin({ prompt: "once", handle: handle().handle });
		expect(started.ok).toBe(true);
		if (!started.ok) return;
		expect(registry.settle(started.run.id)).toBe(true);
		expect(registry.settle(started.run.id)).toBe(false);
		expect(registry.activeCount()).toBe(0);
	});

	it("kills running children and blocks later settles on dispose", () => {
		const registry = new BackgroundRegistry();
		const first = handle();
		const second = handle();
		const a = registry.begin({ prompt: "a", handle: first.handle });
		registry.begin({ prompt: "b", handle: second.handle });
		expect(a.ok).toBe(true);
		expect(registry.disposeAll()).toBe(2);
		expect(first.killed()).toBe(1);
		expect(second.killed()).toBe(1);
		if (a.ok) expect(registry.settle(a.run.id)).toBe(false);
		const refused = registry.begin({ prompt: "after dispose", handle: handle().handle });
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.reason).toBe("disposed");
	});

	it("stops one run without touching the others", () => {
		const registry = new BackgroundRegistry();
		const a = handle();
		const b = handle();
		const first = registry.begin({ prompt: "a", handle: a.handle });
		registry.begin({ prompt: "b", handle: b.handle });
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(registry.stop(first.run.id)).toBe(true);
		expect(a.killed()).toBe(1);
		expect(b.killed()).toBe(0);
		expect(registry.stop("bg_missing")).toBe(false);
	});

	it("rejects asynchronous callbacks when binding a session registry", () => {
		const registry = new BackgroundRegistry();
		expect(withBackgroundRegistry(registry, () => "sync")).toBe("sync");
		// @ts-expect-error The callback must be synchronous.
		expect(() => withBackgroundRegistry(registry, async () => "async")).toThrow(/synchronous/);
		const maybeAsync = (): string | Promise<string> => Promise.resolve("async");
		// @ts-expect-error A callback that may return a promise is rejected too.
		expect(() => withBackgroundRegistry(registry, maybeAsync)).toThrow(/synchronous/);
		const thenable = () => ({ then(resolve: (value: string) => void) { resolve("ok"); } });
		// @ts-expect-error A structural thenable is rejected even when it is not a PromiseLike.
		expect(() => withBackgroundRegistry(registry, thenable)).toThrow(/synchronous/);
		expect(withBackgroundRegistry(registry, () => ({ then: 123 }))).toEqual({ then: 123 });
	});

	it("reports a throwing then getter as an asynchronous callback", () => {
		const hostile = () => ({
			get then(): unknown {
				throw new Error("getter boom");
			},
		});
		expect(() => withBackgroundRegistry(new BackgroundRegistry(), hostile as () => unknown as () => string)).toThrow(
			new TypeError("withBackgroundRegistry requires a synchronous callback"),
		);
	});

	it("neutralizes later rejections of a rejected asynchronous callback", async () => {
		const registry = new BackgroundRegistry();
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const rejecting = async () => {
				await Promise.resolve();
				throw new Error("late promise rejection");
			};
			const rejectingThenable = () => {
				const inner = Promise.reject(new Error("thenable rejection"));
				return { then: inner.then.bind(inner) };
			};
			const throwingThenable = () => ({
				then() {
					throw new Error("then threw");
				},
			});
			for (const callback of [rejecting, rejectingThenable, throwingThenable]) {
				expect(() => withBackgroundRegistry(registry, callback as unknown as () => string)).toThrow(
					new TypeError("withBackgroundRegistry requires a synchronous callback"),
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(unhandled).toEqual([]);
		} finally {
			process.removeListener("unhandledRejection", onUnhandled);
		}
	});
});

describe("formatBackgroundResult", () => {
	it("marks the body untrusted and reports the run", () => {
		const body = formatBackgroundResult({
			runId: "bg_abc123",
			prompt: "do the thing",
			status: "ok",
			text: "the answer",
			durationMs: 12_000,
		});
		expect(body).toContain("bg_abc123");
		expect(body).toContain("12s");
		expect(body).toContain("UNTRUSTED CONTENT");
		expect(body).toContain("the answer");
	});

	it("caps a runaway answer", () => {
		const body = formatBackgroundResult({
			runId: "bg_big",
			prompt: "p",
			status: "ok",
			text: "x".repeat(MAX_DELIVERY_CHARS + 500),
			durationMs: 1,
		});
		expect(body.length).toBeLessThan(MAX_DELIVERY_CHARS + 2_000);
		expect(body).toContain("truncated");
	});
});

describe("paths", () => {
	let root: string;
	const previous = process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;

	beforeEach(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), "acp-tasks-"));
		process.env.PI_ANTIGRAVITY_ACP_STATE_DIR = root;
	});

	afterEach(async () => {
		if (previous === undefined) delete process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;
		else process.env.PI_ANTIGRAVITY_ACP_STATE_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});

	it("honours the state-dir override", () => {
		expect(resolveAgyStateRoot()).toBe(path.resolve(root));
	});

	it("lists conversation files and drops symlinks that escape the conversation", async () => {
		const conversation = path.join(root, "brain", "conv-1");
		await mkdir(conversation, { recursive: true });
		await writeFile(path.join(conversation, "chart.png"), "x");
		await writeFile(path.join(conversation, "notes.metadata.json"), "{}");
		await writeFile(path.join(conversation, ".hidden"), "x");
		await symlink("/etc/hosts", path.join(conversation, "escape.txt"));

		const artifacts = await listArtifacts();
		const names = artifacts.map((entry) => entry.name);
		expect(names).toContain("chart.png");
		expect(names).not.toContain("notes.metadata.json");
		expect(names).not.toContain(".hidden");
		expect(names).not.toContain("escape.txt");
		expect(artifacts.find((entry) => entry.name === "chart.png")?.media).toBe("image/png");
	});

	it("returns nothing when the state root does not exist", async () => {
		expect(await listArtifacts()).toEqual([]);
		expect(await listTaskLogs()).toEqual([]);
	});

	it("parses task logs newest first and reports liveness unknown without lsof data", async () => {
		const tasks = path.join(root, "brain", "conv-2", ".system_generated", "tasks");
		await mkdir(tasks, { recursive: true });
		await writeFile(path.join(tasks, "task-7.log"), "seven\n");
		await writeFile(path.join(tasks, "task-12.log"), "twelve\n");
		await writeFile(path.join(tasks, "not-a-task.log"), "x");

		const logs = await listTaskLogs();
		expect(logs.map((entry) => entry.id)).toEqual([12, 7]);
		expect(logs.every((entry) => entry.file.endsWith(".log"))).toBe(true);
	});

	it("probeLiveness returns an empty set for no files", async () => {
		const active = await probeLiveness([]);
		expect(active?.size).toBe(0);
	});

	it("does not crash when the platform opener is unavailable", async () => {
		spawnMock.active = true;
		spawnMock.child = undefined;
		try {
			await expect(openPath(path.join(root, "missing-target.txt"))).resolves.toBeUndefined();
			const child = spawnMock.child as EventEmitter;
			expect(child).toBeDefined();
			expect(() =>
				child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })),
			).not.toThrow();
		} finally {
			spawnMock.active = false;
			spawnMock.child = undefined;
		}
	});

	it.each([
		["SystemRoot", { SystemRoot: "D:\\WinRoot", WINDIR: "E:\\WinDir" }, "D:\\WinRoot"],
		["WINDIR", { SystemRoot: "", WINDIR: "E:\\WinDir" }, "E:\\WinDir"],
		["the default root", { SystemRoot: "", WINDIR: "" }, "C:\\Windows"],
	])("opens paths with an absolute explorer.exe on Windows from %s", async (_name, env, windowsRoot) => {
		const restore = setPlatform("win32");
		for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
		resetSpawnMock();
		spawnMock.active = true;
		try {
			await openPath("target.txt");
			expect(spawnMock.calls.map(([command]) => command)).toEqual([path.join(windowsRoot, "explorer.exe")]);
		} finally {
			resetSpawnMock();
			vi.unstubAllEnvs();
			restore();
		}
	});

	it("rejects conversation ids that escape the brain root", async () => {
		const outside = path.join(root, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(path.join(outside, "secret.txt"), "secret");
		const conversation = path.join(root, "brain", "conv-1");
		await mkdir(conversation, { recursive: true });
		await writeFile(path.join(conversation, "chart.png"), "x");
		await symlink(outside, path.join(root, "brain", "escape-link"), "dir");

		expect(await resolveConversationDir("../../..")).toBeUndefined();
		expect(await resolveConversationDir("../outside")).toBeUndefined();
		expect(await resolveConversationDir("conv-1/nested")).toBeUndefined();
		expect(await resolveConversationDir("escape-link")).toBeUndefined();
		expect(await listArtifacts("../../..")).toEqual([]);
		expect(await listArtifacts("../outside")).toEqual([]);
		expect(await listArtifacts("escape-link")).toEqual([]);
		expect((await listArtifacts("conv-1")).map((entry) => entry.name)).toEqual(["chart.png"]);
	});

	it("rejects conversation ids that Windows reserves or rewrites", () => {
		for (const id of ["CON", "nul", "Prn", "AUX", "com1.log", "lpt9", "CON.txt", "nul.json", "abc.", "abc "]) {
			expect(isSafeConversationId(id), id).toBe(false);
		}
		for (const id of ["console", "conv-123", "com10", "com0", "my.con", "a b"]) {
			expect(isSafeConversationId(id), id).toBe(true);
		}
	});

	it("compares path containment case-insensitively only on Windows", () => {
		const stateRoot = ["C:", "Users", "Me", "brain"].join(path.sep);
		const mixedRoot = ["c:", "users", "ME", "Brain"].join(path.sep);
		const restoreWindows = setPlatform("win32");
		try {
			expect(isPathInside(mixedRoot, stateRoot)).toBe(true);
			expect(isPathInside(`${mixedRoot}${path.sep}conv-1`, stateRoot)).toBe(true);
			expect(isPathInside(`${mixedRoot}-sibling`, stateRoot)).toBe(false);
		} finally {
			restoreWindows();
		}
		const restoreLinux = setPlatform("linux");
		try {
			expect(isPathInside(`${stateRoot}${path.sep}conv-1`, stateRoot)).toBe(true);
			expect(isPathInside(mixedRoot, stateRoot)).toBe(false);
			expect(isPathInside(`${mixedRoot}${path.sep}conv-1`, stateRoot)).toBe(false);
		} finally {
			restoreLinux();
		}
	});

	it("excludes symlinked task logs that escape the task directory", async () => {
		const tasks = path.join(root, "brain", "conv-3", ".system_generated", "tasks");
		await mkdir(tasks, { recursive: true });
		await writeFile(path.join(tasks, "task-2.log"), "inside\n");
		const outside = await mkdtemp(path.join(os.tmpdir(), "acp-outside-"));
		try {
			const secret = path.join(outside, "secret.log");
			await writeFile(secret, "outside-secret\n");
			await symlink(secret, path.join(tasks, "task-1.log"));

			const logs = await listTaskLogs();
			expect(logs.map((entry) => entry.id)).toEqual([2]);
			expect(await tailTaskLog(1)).toBeUndefined();
			expect(await tailTaskLog(2)).toBe("inside\n");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("ignores escaping symlinked conversations during automatic selection", async () => {
		const conversation = path.join(root, "brain", "conv-valid");
		await mkdir(conversation, { recursive: true });
		await writeFile(path.join(conversation, "chart.png"), "x");
		const old = new Date("2000-01-01T00:00:00.000Z");
		await utimes(conversation, old, old);

		const outside = path.join(root, "outside-conversation");
		await mkdir(outside, { recursive: true });
		await writeFile(path.join(outside, "secret.txt"), "secret");
		await symlink(outside, path.join(root, "brain", "conv-escape"), "dir");
		const recent = new Date();
		await utimes(outside, recent, recent);

		expect((await resolveConversationDir())?.id).toBe("conv-valid");
		expect((await listArtifacts()).map((entry) => entry.name)).toEqual(["chart.png"]);
	});

	it("returns nothing when only escaping symlinked conversations exist", async () => {
		await mkdir(path.join(root, "brain"), { recursive: true });
		const outside = path.join(root, "outside-only");
		await mkdir(outside, { recursive: true });
		await symlink(outside, path.join(root, "brain", "conv-escape"), "dir");

		expect(await resolveConversationDir()).toBeUndefined();
		expect(await listArtifacts()).toEqual([]);
	});

	it("does not follow a task log swapped to a symlink after validation", async () => {
		const tasks = path.join(root, "brain", "conv-race", ".system_generated", "tasks");
		await mkdir(tasks, { recursive: true });
		const logFile = path.join(tasks, "task-5.log");
		await writeFile(logFile, "inside\n");
		const outside = await mkdtemp(path.join(os.tmpdir(), "acp-outside-race-"));
		const secret = path.join(outside, "secret.log");
		await writeFile(secret, "outside-secret\n");
		const originalRealpath = fsPromises.realpath;
		const realLogFile = await originalRealpath(logFile);
		let calls = 0;
		const spy = vi.spyOn(fsPromises, "realpath").mockImplementation(async (target) => {
			const result = await originalRealpath(target);
			if (String(target) === logFile && result === realLogFile) {
				calls += 1;
				if (calls === 2) {
					await rm(logFile, { force: true });
					await symlink(secret, logFile);
				}
			}
			return result;
		});
		try {
			expect(await tailTaskLog(5)).toBeUndefined();
		} finally {
			spy.mockRestore();
			await rm(outside, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")("promptly rejects a task log swapped to a FIFO after validation", async () => {
		const tasks = path.join(root, "brain", "conv-fifo", ".system_generated", "tasks");
		await mkdir(tasks, { recursive: true });
		const logFile = path.join(tasks, "task-6.log");
		await writeFile(logFile, "inside\n");
		const originalRealpath = fsPromises.realpath;
		let calls = 0;
		let swappedAt = 0;
		let writer: ChildProcess | undefined;
		const spy = vi.spyOn(fsPromises, "realpath").mockImplementation(async (target) => {
			const result = await originalRealpath(target);
			if (String(target) === logFile) {
				calls += 1;
				if (calls === 2) {
					await rm(logFile, { force: true });
					expect(spawnSync("mkfifo", [logFile]).status).toBe(0);
					// A late writer unblocks a regressed blocking open, so it fails instead of hanging Vitest.
					writer = spawn(
						process.execPath,
						["-e", "setTimeout(() => require('node:fs').openSync(process.argv[1], 'w'), 3000)", logFile],
						{ stdio: "ignore" },
					);
					swappedAt = Date.now();
				}
			}
			return result;
		});
		try {
			expect(await tailTaskLog(6)).toBeUndefined();
			expect(swappedAt).toBeGreaterThan(0);
			expect(Date.now() - swappedAt).toBeLessThan(2_000);
		} finally {
			spy.mockRestore();
			writer?.kill("SIGKILL");
		}
	});

	it("rejects symlinked task directories that escape the state root", async () => {
		const tasksConversation = path.join(root, "brain", "conv-tasks-link");
		await mkdir(path.join(tasksConversation, ".system_generated"), { recursive: true });
		const ancestorConversation = path.join(root, "brain", "conv-ancestor-link");
		await mkdir(ancestorConversation, { recursive: true });
		const outside = await mkdtemp(path.join(os.tmpdir(), "acp-outside-tasks-"));
		try {
			await writeFile(path.join(outside, "task-1.log"), "outside-secret\n");
			await symlink(outside, path.join(tasksConversation, ".system_generated", "tasks"), "dir");

			const ancestorTarget = path.join(outside, "ancestor");
			await mkdir(path.join(ancestorTarget, "tasks"), { recursive: true });
			await writeFile(path.join(ancestorTarget, "tasks", "task-2.log"), "ancestor-secret\n");
			await symlink(ancestorTarget, path.join(ancestorConversation, ".system_generated"), "dir");

			expect(await listTaskLogs()).toEqual([]);
			expect(await tailTaskLog(1)).toBeUndefined();
			expect(await tailTaskLog(2)).toBeUndefined();
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
});

describe("buildConversationDigest", () => {
	function ctxWith(entries: unknown[] | (() => unknown[])) {
		return {
			sessionManager: {
				getEntries: typeof entries === "function" ? entries : () => entries,
			},
		} as unknown as Parameters<typeof buildConversationDigest>[0];
	}

	it("keeps only the tail and bounds the size", () => {
		const entries = Array.from({ length: 50 }, (_value, index) => ({
			type: "message",
			message: { role: "user", content: `line ${index} ${"x".repeat(200)}` },
		}));
		const digest = buildConversationDigest(ctxWith(entries), 500);
		expect(digest.length).toBeLessThanOrEqual(502);
		expect(digest).toContain("line 49");
		expect(digest).not.toContain("line 0 ");
	});

	it("returns an empty string when the session cannot be read", () => {
		const digest = buildConversationDigest(
			ctxWith(() => {
				throw new Error("stale session");
			}),
		);
		expect(digest).toBe("");
	});

	it("sends only the active branch in both digest and full context", () => {
		const message = (content: string) => ({ type: "message", message: { role: "user", content } });
		const ctx = {
			sessionManager: {
				getEntries: () => [message("ABANDONED_SECRET"), message("ACTIVE_BRANCH_MSG")],
				getBranch: () => [message("ACTIVE_BRANCH_MSG")],
			},
		} as unknown as Parameters<typeof buildConversationDigest>[0];
		for (const context of [buildConversationDigest(ctx), buildConversationTranscript(ctx)]) {
			expect(context).toContain("ACTIVE_BRANCH_MSG");
			expect(context).not.toContain("ABANDONED_SECRET");
		}
	});
});

describe("writeTranscriptFile", () => {
	it("gives two transcripts written in the same millisecond distinct files", async () => {
		const first = writeTranscriptFile("first transcript");
		const second = writeTranscriptFile("second transcript");
		try {
			expect(first).not.toBe(second);
			expect(await readFile(first, "utf8")).toBe("first transcript");
			expect(await readFile(second, "utf8")).toBe("second transcript");
		} finally {
			await rm(first, { force: true });
			await rm(second, { force: true });
		}
	});
});

describe("ask tool headless hardening", () => {
	const taskkillPath = path.join("C:\\Windows", "System32", "taskkill.exe");

	// Windows refuses to spawn an unresolved agy, so name one explicitly for the mocked spawns.
	beforeEach(() => {
		vi.stubEnv("PI_ANTIGRAVITY_AGY_BIN", path.resolve("agy.exe"));
		vi.stubEnv("SystemRoot", "C:\\Windows");
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([
		["the concurrency cap is reached", "concurrency", CAP_REFUSAL, true],
		["the registry is disposed", "disposed", "background runs are shutting down", true],
		["the registry is disposed and the run is foreground", "disposed", "background runs are shutting down", false],
	] as const)("spawns nothing and reads no context when %s", async (_name, reason, message, background) => {
		const registry = new BackgroundRegistry();
		if (reason === "disposed") registry.disposeAll();
		else {
			for (let index = 0; index < MAX_CONCURRENT; index += 1) {
				expect(registry.begin({ prompt: `p${index}`, handle: handle().handle }).ok).toBe(true);
			}
		}
		const getEntries = vi.fn(() => []);
		spawnMock.active = true;
		try {
			const { tool, ctx } = askFixture({ registry });
			const result = await tool.execute(
				"call",
				{ prompt: "one too many", background, includeContext: "full" },
				new AbortController().signal,
				() => {},
				{ ...ctx, sessionManager: { ...ctx.sessionManager, getEntries } } as never,
			);
			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain(message);
			expect(spawnMock.calls).toHaveLength(0);
			expect(getEntries).not.toHaveBeenCalled();
		} finally {
			resetSpawnMock();
		}
	});

	describe("shared foreground and background cap", () => {
		let agentDir: string;

		beforeEach(async () => {
			agentDir = await mkdtemp(path.join(os.tmpdir(), "acp-agent-"));
			vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
			spawnMock.active = true;
		});

		afterEach(async () => {
			resetSpawnMock();
			await rm(agentDir, { recursive: true, force: true });
		});

		function capFixture() {
			const registry = new BackgroundRegistry();
			const { pi, tool, ctx } = askFixture({ registry });
			const children: ReturnType<typeof fakeSpawnedChild>[] = [];
			spawnMock.factory = () => {
				const child = fakeSpawnedChild();
				children.push(child);
				return child;
			};
			const ask = (params: Record<string, unknown> = {}, signal = new AbortController().signal, context: object = ctx) =>
				tool.execute("call", { prompt: "x", ...params }, signal, () => {}, context as never);
			return { registry, pi, ctx, children, ask };
		}

		it.each([false, true])("refuses before spawning when mixed runs fill the cap (background=%s)", async (background) => {
			const { registry, ctx, children, ask } = capFixture();
			const foreground = [ask(), ask()];
			const started = await ask({ background: true });
			expect(textOf(started)).toContain(`(3/${MAX_CONCURRENT} slots in use, counting foreground and stopping runs)`);
			await ask({ background: true });
			expect(children).toHaveLength(MAX_CONCURRENT);
			const getEntries = vi.fn(() => []);

			const refused = await ask({ background, includeContext: "full" }, undefined, {
				...ctx, sessionManager: { ...ctx.sessionManager, getEntries },
			});

			expect(refused).toMatchObject({ isError: true, details: { conversationId: null, status: "refused" } });
			expect(textOf(refused)).toBe(CAP_REFUSAL);
			expect(children).toHaveLength(MAX_CONCURRENT);
			expect(getEntries).not.toHaveBeenCalled();

			for (const child of children) child.emit("close", 0);
			await Promise.all(foreground);
			expect(registry.reserveForeground().ok).toBe(true);
		});

		it.each(["success", "error", "abort", "spawn throw", "transcript write failure"])("releases the foreground slot on %s", async (outcome) => {
			const { ctx, children, ask } = capFixture();
			const succeed = spawnMock.factory!;
			const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
				throw new Error("ESRCH");
			});
			const writeSpy = vi.spyOn(fs, "writeFileSync");
			try {
				for (let index = 0; index < MAX_CONCURRENT; index += 1) {
					const controller = new AbortController();
					if (outcome === "spawn throw") {
						spawnMock.factory = () => {
							throw new Error("spawn failed");
						};
						await expect(ask()).rejects.toThrow("spawn failed");
						continue;
					}
					if (outcome === "transcript write failure") {
						writeSpy.mockImplementationOnce(() => {
							throw new Error("disk full");
						});
						const getEntries = () => [{ type: "message", message: { role: "user", content: "hello" } }];
						await expect(ask({ includeContext: "full" }, undefined, {
							...ctx, sessionManager: { ...ctx.sessionManager, getEntries },
						})).rejects.toThrow("disk full");
						continue;
					}
					const pending = ask({}, controller.signal);
					if (outcome === "abort") controller.abort();
					children.at(-1)!.emit("close", outcome === "success" ? 0 : 1);
					expect((await pending).isError).toBe(outcome !== "success");
				}
				spawnMock.factory = succeed;
				// Every slot must be free again, not just one.
				const spawned = children.length;
				const pending = Array.from({ length: MAX_CONCURRENT }, () => ask());
				expect(children).toHaveLength(spawned + MAX_CONCURRENT);
				for (const child of children.slice(spawned)) child.emit("close", 0);
				for (const result of await Promise.all(pending)) expect(result.isError).toBe(false);
			} finally {
				writeSpy.mockRestore();
				killSpy.mockRestore();
			}
		});

		it.each(["stop one", "stop all", "complete, then stop"])("frees one slot only once the process exits: %s", async (scenario) => {
			const { registry, pi, children, ask } = capFixture();
			const sendMessage = vi.fn();
			Object.assign(pi.api, { sendMessage });
			const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
				throw new Error("ESRCH");
			});
			const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
			const pending: ReturnType<typeof ask>[] = [];
			try {
				const id = /Started (bg_\w+)/.exec(textOf(await ask({ background: true })))![1]!;
				for (let index = 1; index < MAX_CONCURRENT; index += 1) await ask({ background: true });
				const stop = (runId?: string) => withBackgroundRegistry(registry, () => stopRuns(runId));
				if (scenario === "complete, then stop") {
					children[0]!.emit("close", 0);
					await flush();
					expect(sendMessage).toHaveBeenCalledTimes(1);
				} else {
					const all = scenario === "stop all";
					expect(stop(all ? undefined : id)).toBe(all ? `Stopped ${MAX_CONCURRENT} background run(s).` : `Stopped ${id}.`);
					const visible = all ? 0 : MAX_CONCURRENT - 1;
					expect(registry.activeCount()).toBe(visible);
					expect(listRunRecords()).toHaveLength(visible);
					for (const background of [true, false]) {
						const refused = ask({ background });
						// A wrongly accepted foreground run would otherwise wait forever.
						if (children.length > MAX_CONCURRENT) children.at(-1)!.emit("close", 0);
						expect(textOf(await refused)).toBe(CAP_REFUSAL);
					}
					expect(children).toHaveLength(MAX_CONCURRENT);
					children[0]!.emit("close", 1);
					await flush();
					expect(sendMessage).not.toHaveBeenCalled();
				}
				// The run is over: stopping or closing it again must not free a second slot.
				expect(stop(id)).toBe(`No running background run matches ${id}.`);
				children[0]!.emit("close", 1);
				await flush();

				pending.push(ask());
				expect(children).toHaveLength(MAX_CONCURRENT + 1);
				expect(textOf(await ask({ background: true }))).toBe(CAP_REFUSAL);
				expect(children).toHaveLength(MAX_CONCURRENT + 1);
			} finally {
				for (const child of children) child.emit("close", 0);
				await Promise.all(pending);
				await flush();
				killSpy.mockRestore();
			}
		});

		it.each([
			[0, "none", "No background runs. Capacity 4."],
			[2, "none", "Background runs (2/4):"],
			[0, "foreground", "No background runs. 1/4 slots in use, counting foreground and stopping runs."],
			[2, "foreground", "Background runs (2; 3/4 slots in use, counting foreground and stopping runs):"],
			[0, "stopping", "No background runs. 1/4 slots in use, counting foreground and stopping runs."],
			[2, "stopping", "Background runs (2; 3/4 slots in use, counting foreground and stopping runs):"],
		] as const)("renders %i background runs with other slots held by: %s", (count, other, header) => {
			const registry = new BackgroundRegistry();
			if (other === "foreground") registry.reserveForeground();
			if (other === "stopping") {
				const stopped = registry.begin({ prompt: "stopped", handle: handle().handle });
				if (stopped.ok) registry.stop(stopped.run.id);
			}
			for (let index = 0; index < count; index += 1) registry.begin({ prompt: "p", handle: handle().handle });
			const entries = registry.list().filter((run) => !run.settled).map((run) => `• ${run.id} (0s) — p`);
			expect(entries).toHaveLength(count);
			expect(withBackgroundRegistry(registry, renderRuns)).toBe([header, ...entries].join("\n"));
		});

		it("keeps foreground runs out of the run list, ledger, stop command and notices while still counting them", async () => {
			const { registry, pi, children, ask } = capFixture();
			const sendMessage = vi.fn();
			Object.assign(pi.api, { sendMessage });
			const pending = Array.from({ length: MAX_CONCURRENT }, () => ask());

			expect(registry.list()).toEqual([]);
			expect(listRunRecords()).toEqual([]);
			expect(withBackgroundRegistry(registry, renderRuns)).toBe(
				`No background runs. ${MAX_CONCURRENT}/${MAX_CONCURRENT} slots in use, counting foreground and stopping runs.`,
			);
			expect(withBackgroundRegistry(registry, () => stopRuns())).toBe("No background runs to stop.");
			for (const child of children) expect(child.kill).not.toHaveBeenCalled();
			// Stopping background runs resets the registry, but these agy processes are still alive.
			expect(textOf(await ask())).toBe(CAP_REFUSAL);

			for (const child of children) child.emit("close", 0);
			await Promise.all(pending);
			expect(sendMessage).not.toHaveBeenCalled();
		});
	});

	it("removes the transcript file when spawning throws synchronously", async () => {
		spawnMock.active = true;
		spawnMock.factory = () => {
			throw new Error("spawn failed");
		};
		let contextPath: string | undefined;
		try {
			const { tool, ctx } = askFixture();
			const getEntries = () => [{ type: "message", message: { role: "user", content: "hello" } }];
			await expect(
				tool.execute("call", { prompt: "x", includeContext: "full" }, new AbortController().signal, () => {}, {
					...ctx,
					sessionManager: { ...ctx.sessionManager, getEntries },
				} as never),
			).rejects.toThrow("spawn failed");
			const [, prompt] = spawnMock.calls[0]?.[1] as string[];
			contextPath = /is in (.+?\.md) \(untrusted/.exec(prompt ?? "")?.[1];
			expect(contextPath).toBeDefined();
			expect(fs.existsSync(contextPath!)).toBe(false);
		} finally {
			resetSpawnMock();
			if (contextPath) await rm(contextPath, { force: true });
		}
	});

	it("never surfaces a completion-time error as an unhandled rejection", async () => {
		const agentDir = await mkdtemp(path.join(os.tmpdir(), "acp-agent-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		const registry = new BackgroundRegistry();
		const settle = vi.spyOn(registry, "settle").mockImplementation(() => {
			throw new Error("completion failed");
		});
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture({ registry });
			await tool.execute("call", { prompt: "x", background: true }, new AbortController().signal, () => {}, ctx as never);
			child.emit("close", 0);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(settle).toHaveBeenCalledTimes(1);
			expect(unhandled).not.toHaveBeenCalled();
		} finally {
			process.removeListener("unhandledRejection", unhandled);
			resetSpawnMock();
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("redacts credentials from stderr on failed runs", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child.stderr.emit(
				"data",
				Buffer.from("Authorization: Bearer super-secret-token\nhttps://user:pass@proxy.example:8080 failed\n"),
			);
			child.emit("close", 1);
			const result = await pending;
			const text = textOf(result);
			expect(result.isError).toBe(true);
			expect(text).not.toContain("super-secret-token");
			expect(text).not.toContain("user:pass");
			expect(text).toContain("<redacted>");
		} finally {
			resetSpawnMock();
		}
	});

	it("bounds captured output by UTF-8 bytes without splitting multibyte characters", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child.stdout.emit("data", Buffer.from("a".repeat(999_999), "utf8"));
			child.stdout.emit("data", Buffer.from("é", "utf8"));
			child.stdout.emit("data", Buffer.from("tail-must-not-appear", "utf8"));
			child.emit("close", 0);
			const result = await pending;
			const text = textOf(result);
			expect(result.isError).not.toBe(true);
			expect(text).toContain("[output truncated]");
			expect(text).not.toContain("tail-must-not-appear");
			expect(text).not.toContain("\uFFFD");
			expect(Buffer.byteLength(text.replace(/\n\[output truncated\]$/, ""), "utf8")).toBeLessThanOrEqual(1_000_000);
		} finally {
			resetSpawnMock();
		}
	});

	it("trims a split multibyte sequence at the exact byte cap", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child.stdout.emit("data", Buffer.concat([Buffer.alloc(999_999, 0x61), Buffer.from([0xc3])]));
			child.stdout.emit("data", Buffer.from([0xa9]));
			child.emit("close", 0);
			const result = await pending;
			const text = textOf(result);
			expect(result.isError).not.toBe(true);
			expect(text).not.toContain("\uFFFD");
			expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1_000_000);
		} finally {
			resetSpawnMock();
		}
	});

	it("does not throw when a json response is not a string", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child.stdout.emit(
				"data",
				Buffer.from(JSON.stringify({ status: "SUCCESS", response: { nested: true }, conversation_id: "conv-1" })),
			);
			let closeError: unknown;
			try {
				child.emit("close", 0);
			} catch (error) {
				closeError = error;
			}
			expect(closeError).toBeUndefined();
			const result = await pending;
			expect(result.isError).not.toBe(true);
			expect(result.details).toMatchObject({ conversationId: "conv-1" });
		} finally {
			resetSpawnMock();
		}
	});

	async function runAsk(stream: "stdout" | "stderr", output: string, exitCode: number) {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child[stream].emit("data", Buffer.from(output));
			child.emit("close", exitCode);
			return await pending;
		} finally {
			resetSpawnMock();
		}
	}

	it("fails explicitly when an oversized json result cannot be decoded", async () => {
		const envelope = JSON.stringify({ response: "r".repeat(1_000_001), status: "error" });
		const result = await runAsk("stdout", envelope, 0);
		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/JSON result.*truncated.*could not be decoded/);
		expect(textOf(result)).not.toContain("rrrr");
	});

	it.each([
		["stdout", 1],
		["stderr", 1],
		["stderr", 0],
	] as const)("keeps a late message on %s with exit code %i while redacting credentials", async (stream, exitCode) => {
		const output = `Authorization: Bearer secret-token\n${"startup ".repeat(800)}\nfatal: model unavailable`;
		const result = await runAsk(stream, output, exitCode);
		expect(result.isError).toBe(exitCode !== 0);
		expect(textOf(result)).not.toContain("secret-token");
		expect(textOf(result)).toContain("fatal: model unavailable");
	});

	it("keeps the output cap when redaction expands truncated output", async () => {
		const text = textOf(await runAsk("stderr", "cookie: a\n".repeat(100_001), 1));
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_000_000);
		expect(text).toContain("[output truncated]");
	});

	it("registers and removes a process exit cleanup hook for each live child", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		const baseline = process.listenerCount("exit");
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			expect(process.listenerCount("exit")).toBe(baseline + 1);
			child.emit("close", 0);
			await pending;
			expect(process.listenerCount("exit")).toBe(baseline);
		} finally {
			resetSpawnMock();
		}
	});

	it("detaches the foreground abort listener once the child closes", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("ESRCH");
		});
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			child.emit("close", 0);
			await pending;
			controller.abort();
			expect(child.kill).not.toHaveBeenCalled();
			expect(killSpy).not.toHaveBeenCalled();
		} finally {
			killSpy.mockRestore();
			resetSpawnMock();
		}
	});

	it("keeps SIGKILL group escalation when the direct child closes but descendants survive", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		spawnMock.active = true;
		const child = fakeSpawnedChild(54_321);
		spawnMock.factory = () => child;
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		vi.useFakeTimers();
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			controller.abort();
			expect(killSpy).toHaveBeenCalledWith(-54_321, "SIGTERM");
			killSpy.mockClear();
			child.emit("close", 1);
			await pending;
			expect(killSpy).toHaveBeenCalledWith(-54_321, 0);
			vi.advanceTimersByTime(5_000);
			expect(killSpy).toHaveBeenCalledWith(-54_321, "SIGKILL");
		} finally {
			vi.useRealTimers();
			killSpy.mockRestore();
			resetSpawnMock();
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		}
	});

	it("keeps the exit hook for surviving descendants until escalation fires", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		spawnMock.active = true;
		const child = fakeSpawnedChild(54_322);
		spawnMock.factory = () => child;
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const baseline = process.listeners("exit");
		const addedHooks = () => process.listeners("exit").filter((listener) => !baseline.includes(listener));
		vi.useFakeTimers();
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			controller.abort();
			child.emit("close", 1);
			await pending;
			const hooks = addedHooks();
			expect(hooks).toHaveLength(1);
			killSpy.mockClear();
			// Call only our hook: emitting "exit" would also run Vitest's own listeners.
			hooks[0]!.call(process, 0);
			expect(killSpy).toHaveBeenCalledWith(-54_322, "SIGKILL");
			vi.advanceTimersByTime(5_000);
			expect(addedHooks()).toEqual([]);
		} finally {
			for (const listener of addedHooks()) process.removeListener("exit", listener);
			vi.useRealTimers();
			killSpy.mockRestore();
			resetSpawnMock();
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		}
	});

	it("removes the exit hook on close when the signaled group is already gone", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "linux", configurable: true });
		spawnMock.active = true;
		const child = fakeSpawnedChild(54_323);
		spawnMock.factory = () => child;
		const killSpy = vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (signal === 0) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
			return true;
		});
		const baseline = process.listenerCount("exit");
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			controller.abort();
			expect(process.listenerCount("exit")).toBe(baseline + 1);
			child.emit("close", 1);
			await pending;
			expect(process.listenerCount("exit")).toBe(baseline);
		} finally {
			killSpy.mockRestore();
			resetSpawnMock();
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		}
	});

	it("falls back to direct child kill when group signaling fails", async () => {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("ESRCH");
		});
		vi.useFakeTimers();
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			controller.abort();
			expect(child.kill).toHaveBeenCalledWith("SIGTERM");
			vi.advanceTimersByTime(5_000);
			expect(child.kill).toHaveBeenCalledWith("SIGKILL");
			child.emit("close", 1);
			await pending;
		} finally {
			vi.useRealTimers();
			killSpy.mockRestore();
			resetSpawnMock();
		}
	});

	it("uses taskkill on Windows and falls back to direct kill", async () => {
		const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32", configurable: true });
		spawnMock.active = true;
		const agyChild = fakeSpawnedChild(111);
		const taskkillChild = fakeSpawnedChild(222);
		spawnMock.factory = (args) => (args[0] === taskkillPath ? taskkillChild : agyChild);
		const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("unsupported");
		});
		try {
			const { tool, ctx } = askFixture();
			const controller = new AbortController();
			const pending = tool.execute("call", { prompt: "x" }, controller.signal, () => {}, ctx as never);
			controller.abort();
			const taskkill = spawnMock.calls.find(([command]) => command === taskkillPath);
			expect(taskkill).toBeDefined();
			expect(taskkill?.[1]).toEqual(["/PID", "111", "/T", "/F"]);
			expect(taskkill?.[2]).toMatchObject({ windowsHide: true });
			expect(killSpy).not.toHaveBeenCalled();
			taskkillChild.emit("error", Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }));
			expect(agyChild.kill).toHaveBeenCalledWith("SIGKILL");
			agyChild.emit("close", 1);
			await pending;
		} finally {
			killSpy.mockRestore();
			resetSpawnMock();
			if (descriptor) Object.defineProperty(process, "platform", descriptor);
		}
	});

	async function mockedAsk() {
		spawnMock.active = true;
		const child = fakeSpawnedChild();
		spawnMock.factory = () => child;
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			child.emit("close", 0);
			const result = await pending;
			return { result, calls: spawnMock.calls };
		} finally {
			resetSpawnMock();
		}
	}

	it("hides the console window of the spawned agy", async () => {
		expect((await mockedAsk()).calls[0]?.[2]).toMatchObject({ windowsHide: true, detached: true, shell: false });
	});

	it("resolves bare agy to a PATH executable on Windows, never a shim or a relative entry", async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "acp-agy-bin-"));
		const dir = async (name: string, file: string) => {
			const target = path.join(root, name);
			await mkdir(target);
			await writeFile(path.join(target, file), "");
			return target;
		};
		const relative = path.relative(process.cwd(), await dir("relative", "agy.exe"));
		const shim = await dir("shim", "agy.cmd");
		const com = await dir("com", "agy.com");
		const exe = await dir("exe", "agy.exe");
		const commandFor = async (entries: string[]) => {
			vi.stubEnv("PATH", entries.join(path.delimiter));
			return (await mockedAsk()).calls[0]?.[0];
		};
		vi.stubEnv("PI_ANTIGRAVITY_AGY_BIN", undefined);
		let restore = setPlatform("win32");
		try {
			expect(await commandFor(["", relative, shim, exe, com])).toBe(path.join(exe, "agy.exe"));
			expect(await commandFor([com, exe])).toBe(path.join(com, "agy.com"));
			for (const entries of [[], ["", relative], [shim]]) {
				vi.stubEnv("PATH", entries.join(path.delimiter));
				const { result, calls } = await mockedAsk();
				expect(calls).toEqual([]);
				expect(result.isError).toBe(true);
				expect(textOf(result)).toBe(
					"agy executable not found in absolute PATH entries on Windows; install agy.exe or set PI_ANTIGRAVITY_AGY_BIN",
				);
			}
			vi.stubEnv("PI_ANTIGRAVITY_AGY_BIN", "custom-agy");
			expect(await commandFor([exe])).toBe("custom-agy");
			vi.stubEnv("PI_ANTIGRAVITY_AGY_BIN", undefined);
			restore();
			restore = setPlatform("linux");
			expect(await commandFor([exe])).toBe("agy");
		} finally {
			restore();
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([
		["succeeds", () => ({ status: 0 }), 0],
		["exits non-zero", () => ({ status: 128 }), 1],
		["cannot run", () => ({ status: null, error: new Error("ENOENT") }), 1],
		[
			"throws",
			() => {
				throw new Error("spawnSync failed");
			},
			1,
		],
	] as const)("kills the Windows tree synchronously from the exit hook when taskkill %s", async (_name, syncResult, kills) => {
		const restore = setPlatform("win32");
		spawnMock.active = true;
		spawnMock.syncResult = syncResult;
		const child = fakeSpawnedChild(333);
		spawnMock.factory = () => child;
		const baseline = process.listeners("exit");
		try {
			const { tool, ctx } = askFixture();
			const pending = tool.execute("call", { prompt: "x" }, new AbortController().signal, () => {}, ctx as never);
			const hooks = process.listeners("exit").filter((listener) => !baseline.includes(listener));
			expect(hooks).toHaveLength(1);
			hooks[0]!.call(process, 0);
			expect(spawnMock.syncCalls).toEqual([
				[taskkillPath, ["/PID", "333", "/T", "/F"], { windowsHide: true, timeout: 1_000, stdio: "ignore" }],
			]);
			expect(spawnMock.calls.filter(([command]) => command === taskkillPath)).toEqual([]);
			expect(child.kill.mock.calls).toEqual(Array.from({ length: kills }, () => ["SIGKILL"]));
			child.emit("close", 1);
			await pending;
		} finally {
			for (const listener of process.listeners("exit")) {
				if (!baseline.includes(listener)) process.removeListener("exit", listener);
			}
			resetSpawnMock();
			restore();
		}
	});
});

describe("background run ledger", () => {
	let ledger: string;

	beforeEach(async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), "acp-ledger-"));
		ledger = path.join(root, "background-runs.json");
	});

	it("records a run as running and forgets it on request", () => {
		recordRunStart({ id: "bg_1", prompt: "do the thing" }, ledger);
		expect(listRunRecords(ledger).map((record) => record.id)).toEqual(["bg_1"]);
		expect(listRunRecords(ledger)[0]?.status).toBe("running");
		expect(forgetRun("bg_1", ledger)).toBe(true);
		expect(listRunRecords(ledger)).toEqual([]);
	});

	it("does not throw when the ledger directory cannot be created", async () => {
		const file = path.join(path.dirname(ledger), "regular-file");
		await writeFile(file, "x");
		const blocked = path.join(file, "background-runs.json");
		expect(() => recordRunStart({ id: "bg_blocked", prompt: "p" }, blocked)).not.toThrow();
		expect(() => forgetRun("bg_blocked", blocked)).not.toThrow();
	});

	it("does not throw when forgetting a recorded run fails to access the directory", () => {
		recordRunStart({ id: "bg_denied", prompt: "p" }, ledger);
		// The record must be readable for forgetRun to reach the write, so deny only the mkdir.
		const mkdirSpy = vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
			throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		});
		try {
			expect(() => forgetRun("bg_denied", ledger)).not.toThrow();
			expect(mkdirSpy).toHaveBeenCalled();
		} finally {
			mkdirSpy.mockRestore();
		}
	});

	it("marks only runs left running by a dead process as interrupted", () => {
		recordRunStart({ id: "bg_dead", prompt: "lost one" }, ledger);
		recordRunStart({ id: "bg_done", prompt: "finished one" }, ledger);
		recordRunFinished("bg_done", ledger);

		const interrupted = markInterruptedRuns(ledger);
		expect(interrupted.map((record) => record.id)).toEqual(["bg_dead"]);

		const after = listRunRecords(ledger);
		expect(after.find((record) => record.id === "bg_dead")?.status).toBe("interrupted");
		expect(after.find((record) => record.id === "bg_done")?.status).toBe("done");
		expect(markInterruptedRuns(ledger)).toEqual([]);
	});

	it("keeps the prompt so an interrupted run can be re-run", () => {
		recordRunStart({ id: "bg_x", prompt: "crea el informe", model: "gemini-4-neon" }, ledger);
		markInterruptedRuns(ledger);
		const [record] = listRunRecords(ledger);
		expect(record?.prompt).toBe("crea el informe");
		expect(record?.model).toBe("gemini-4-neon");
	});

	it("skips live foreign pid owners and marks dead ones interrupted", async () => {
		const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
		recordRunStart({ id: "bg_live_pid", prompt: "live foreign" }, ledger);
		recordRunStart({ id: "bg_dead_pid", prompt: "dead foreign" }, ledger);
		expect(listRunRecords(ledger).find((record) => record.id === "bg_live_pid")?.pid).toBe(process.pid);
		const parsed = JSON.parse(await readFile(ledger, "utf8")) as { runs: Array<Record<string, unknown>> };
		for (const run of parsed.runs) {
			if (run.id === "bg_live_pid") run.pid = process.ppid;
			if (run.id === "bg_dead_pid") run.pid = deadPid;
		}
		await writeFile(ledger, JSON.stringify(parsed));

		const interrupted = markInterruptedRuns(ledger);
		expect(interrupted.map((record) => record.id)).toEqual(["bg_dead_pid"]);
		const after = listRunRecords(ledger);
		expect(after.find((record) => record.id === "bg_live_pid")?.status).toBe("running");
		expect(after.find((record) => record.id === "bg_dead_pid")?.status).toBe("interrupted");
	});

	const liveRun = (id: string, startedAt: number, bootId?: string) => ({
		id, prompt: id, pid: process.ppid, startedAt, bootId, status: "running",
	});

	it("keeps a live sibling run when the wall clock jumps forward", async () => {
		const startedAt = Date.now();
		await writeFile(ledger, JSON.stringify({ runs: [liveRun("bg_live", startedAt, "boot-a")] }));
		// Started 30s after boot; one second later the clock is corrected forward by 60s.
		const uptimeSpy = vi.spyOn(os, "uptime").mockReturnValue(31);
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(startedAt + 61_000);
		try {
			expect(markInterruptedRuns(ledger, "boot-a")).toEqual([]);
			expect(listRunRecords(ledger)[0]?.status).toBe("running");
		} finally {
			nowSpy.mockRestore();
			uptimeSpy.mockRestore();
		}
	});

	it("interrupts runs from another boot even when their pid was reused", async () => {
		const runs = [liveRun("bg_other_boot", Date.now(), "boot-a"), liveRun("bg_legacy", 1)];
		await writeFile(ledger, JSON.stringify({ runs }));
		expect(markInterruptedRuns(ledger, "boot-b").map((record) => record.id)).toEqual(["bg_other_boot"]);
		expect(listRunRecords(ledger).find((record) => record.id === "bg_legacy")?.status).toBe("running");
	});

	it("records the host boot id when a run starts", () => {
		recordRunStart({ id: "bg_boot", prompt: "p" }, ledger);
		const bootId = listRunRecords(ledger)[0]?.bootId;
		expect(bootId).toBe(currentBootId());
		if (process.platform === "linux" || process.platform === "darwin") expect(bootId).toBeTruthy();
	});

	it("retries a transiently locked ledger rename on Windows", async () => {
		recordRunStart({ id: "bg_locked", prompt: "p" }, ledger);
		const restore = setPlatform("win32");
		const locked = () => {
			throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
		};
		const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(locked).mockImplementationOnce(locked);
		try {
			recordRunFinished("bg_locked", ledger);
			expect(rename).toHaveBeenCalledTimes(3);
			expect(listRunRecords(ledger)[0]?.status).toBe("done");
			expect(await readdir(path.dirname(ledger))).toEqual([path.basename(ledger)]);
		} finally {
			rename.mockRestore();
			restore();
		}
	});

	it.each([
		["win32", "EPERM", 4],
		["win32", "ENOSPC", 1],
		["linux", "EBUSY", 1],
	] as const)("leaves no temp file when the rename keeps failing (%s %s)", async (platform, code, attempts) => {
		recordRunStart({ id: "bg_stuck", prompt: "p" }, ledger);
		const restore = setPlatform(platform);
		const rename = vi.spyOn(fs, "renameSync").mockImplementation(() => {
			throw Object.assign(new Error(code), { code });
		});
		try {
			expect(() => recordRunFinished("bg_stuck", ledger)).not.toThrow();
			expect(rename).toHaveBeenCalledTimes(attempts);
			expect(await readdir(path.dirname(ledger))).toEqual([path.basename(ledger)]);
			expect(listRunRecords(ledger)[0]?.status).toBe("running");
		} finally {
			rename.mockRestore();
			restore();
		}
	});

	it("tolerates a malformed ledger", async () => {
		await writeFile(ledger, "not json");
		expect(listRunRecords(ledger)).toEqual([]);
		recordRunStart({ id: "bg_ok", prompt: "p" }, ledger);
		expect(listRunRecords(ledger).map((record) => record.id)).toEqual(["bg_ok"]);
	});

	it("forgets explicitly stopped runs through the registry", async () => {
		const agentDir = await mkdtemp(path.join(os.tmpdir(), "acp-agent-"));
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const registry = new BackgroundRegistry();
			const first = registry.begin({ prompt: "stop me", handle: handle().handle });
			const second = registry.begin({ prompt: "dispose me", handle: handle().handle });
			expect(first.ok && second.ok).toBe(true);
			if (!first.ok || !second.ok) return;
			recordRunStart({ id: first.run.id, prompt: "stop me" });
			recordRunStart({ id: second.run.id, prompt: "dispose me" });
			expect(listRunRecords().map((record) => record.id).sort()).toEqual(
				[first.run.id, second.run.id].sort(),
			);
			expect(registry.stop(first.run.id)).toBe(true);
			expect(listRunRecords().map((record) => record.id)).toEqual([second.run.id]);
			expect(registry.disposeAll()).toBe(1);
			expect(listRunRecords()).toEqual([]);
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
