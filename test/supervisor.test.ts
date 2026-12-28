import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	AntigravityProcess,
	applyDefaultTlsEnvironment,
	DEFAULT_CA_BUNDLE_PATHS,
	resolveDefaultSslCertFile,
	resolveNodeBinary,
	resolveSupervisorEntry,
} from "../src/acp/process.js";

// Real spawn, wrapped so tests can observe the exact command.
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return { ...actual, spawn: vi.fn(actual.spawn) };
});

const parentFixture = fileURLToPath(new URL("./fixtures/watchdog-parent.mjs", import.meta.url));
const agentFixture = fileURLToPath(new URL("./fixtures/long-agent.mjs", import.meta.url));
const ignoreTermFixture = fileURLToPath(new URL("./fixtures/ignore-term.mjs", import.meta.url));
const exitAgentFixture = fileURLToPath(new URL("./fixtures/exit-agent.mjs", import.meta.url));
const envDumpFixture = fileURLToPath(new URL("./fixtures/env-dump-agent.mjs", import.meta.url));
const cleanupPids = new Set<number>();

afterEach(() => {
	vi.unstubAllEnvs();
	for (const pid of cleanupPids) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	cleanupPids.clear();
});

describe("resolveNodeBinary", () => {
	it("preserves standard node executables", () => {
		expect(resolveNodeBinary("/usr/bin/node")).toBe("/usr/bin/node");
		expect(resolveNodeBinary("/usr/local/bin/node")).toBe("/usr/local/bin/node");
		expect(resolveNodeBinary("C:\\Program Files\\nodejs\\node.exe")).toBe("C:\\Program Files\\nodejs\\node.exe");
	});

	it("finds a Node executable on the child PATH when Pi is standalone", () => {
		const original = process.execPath;
		const binDir = path.resolve("fake-node-bin");
		const node = path.join(binDir, process.platform === "win32" ? "node.exe" : "node");
		try {
			for (const piExecPath of [
				"/nix/store/ai9szyf9fivph9rdk65gzjiy30sll754-pi-0.87.1/libexec/pi/pi",
				"/usr/local/bin/pi",
				"C:\\bin\\pi.exe",
			]) {
				Object.defineProperty(process, "execPath", { value: piExecPath, configurable: true });
				expect(resolveNodeBinary(undefined, { PATH: binDir }, (file) => file === node)).toBe(node);
			}
		} finally {
			Object.defineProperty(process, "execPath", { value: original, configurable: true });
		}
	});

	it("keeps process.execPath when Node is named nodejs even without node on PATH", () => {
		const original = process.execPath;
		const nodejs = "/nix/store/example-nodejs/bin/nodejs";
		try {
			Object.defineProperty(process, "execPath", { value: nodejs, configurable: true });
			expect(resolveNodeBinary(undefined, { PATH: "" })).toBe(nodejs);
		} finally {
			Object.defineProperty(process, "execPath", { value: original, configurable: true });
		}
	});

	it("finds nodejs on PATH when standalone Pi has no node executable", () => {
		const original = process.execPath;
		const binDir = path.resolve("fake-nodejs-bin");
		const nodejs = path.join(binDir, process.platform === "win32" ? "nodejs.exe" : "nodejs");
		try {
			Object.defineProperty(process, "execPath", { value: "/usr/local/bin/pi", configurable: true });
			expect(resolveNodeBinary(undefined, { PATH: binDir }, (file) => file === nodejs)).toBe(nodejs);
		} finally {
			Object.defineProperty(process, "execPath", { value: original, configurable: true });
		}
	});

	it("ignores relative PATH entries, which may resolve under a different cwd", () => {
		const original = process.execPath;
		try {
			Object.defineProperty(process, "execPath", { value: "/usr/local/bin/pi", configurable: true });
			expect(() => resolveNodeBinary(undefined, { PATH: "bin" }, () => true)).toThrow(/set NODE/);
		} finally {
			Object.defineProperty(process, "execPath", { value: original, configurable: true });
		}
	});

	it("reports how to configure Node when standalone Pi cannot find it", () => {
		const original = process.execPath;
		try {
			Object.defineProperty(process, "execPath", { value: "/usr/local/bin/pi", configurable: true });
			expect(() => resolveNodeBinary(undefined, { PATH: "" })).toThrow(/set NODE/);
		} finally {
			Object.defineProperty(process, "execPath", { value: original, configurable: true });
		}
	});

	it("preserves a nonstandard explicit NODE override with no ambient node", () => {
		// NixOS names its node wrapper "nodejs" and may have no `node` on
		// PATH; discarding the override would return the ambient "node" and
		// fail to spawn. An explicit override is trusted regardless of
		// basename.
		expect(resolveNodeBinary("/nix/store/xxym3ni0yy0wq9c0r2i5dp2akqc8h444-nodejs-22.12.0/bin/nodejs")).toBe(
			"/nix/store/xxym3ni0yy0wq9c0r2i5dp2akqc8h444-nodejs-22.12.0/bin/nodejs",
		);
	});

	it("preserves a nonstandard NODE environment variable override with no ambient node", () => {
		const original = process.env.NODE;
		try {
			process.env.NODE = "/nix/store/xxym3ni0yy0wq9c0r2i5dp2akqc8h444-nodejs-22.12.0/bin/nodejs";
			expect(resolveNodeBinary()).toBe(
				"/nix/store/xxym3ni0yy0wq9c0r2i5dp2akqc8h444-nodejs-22.12.0/bin/nodejs",
			);
		} finally {
			if (original === undefined) delete process.env.NODE;
			else process.env.NODE = original;
		}
	});

	it("respects custom NODE environment variable override", () => {
		const original = process.env.NODE;
		try {
			process.env.NODE = "/opt/custom/bin/node";
			expect(resolveNodeBinary()).toBe("/opt/custom/bin/node");
			// An explicit child environment must not inherit a different NODE from Pi.
			expect(resolveNodeBinary(undefined, { NODE: "/child/nodejs" })).toBe("/child/nodejs");
		} finally {
			if (original === undefined) delete process.env.NODE;
			else process.env.NODE = original;
		}
	});
});

describe("resolveDefaultSslCertFile", () => {
	it("returns existing SSL_CERT_FILE if present and file exists", () => {
		const exists = (p: string) => p === "/custom/ca.crt";
		expect(resolveDefaultSslCertFile({ SSL_CERT_FILE: "/custom/ca.crt" }, exists)).toBe("/custom/ca.crt");
	});

	it("falls back to NIX_SSL_CERT_FILE if SSL_CERT_FILE does not exist", () => {
		const exists = (p: string) => p === "/nix/ca.crt";
		expect(
			resolveDefaultSslCertFile(
				{ SSL_CERT_FILE: "/broken/ca.crt", NIX_SSL_CERT_FILE: "/nix/ca.crt" },
				exists,
			),
		).toBe("/nix/ca.crt");
	});

	it("falls back to system CA bundle when neither env var points to an existing file", () => {
		const exists = (p: string) => p === "/etc/ssl/certs/ca-bundle.crt";
		expect(resolveDefaultSslCertFile({}, exists)).toBe("/etc/ssl/certs/ca-bundle.crt");
	});

	it("returns undefined when no candidates exist", () => {
		const exists = () => false;
		expect(resolveDefaultSslCertFile({}, exists)).toBeUndefined();
	});

	it("does not select a directory as a CA bundle", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-ca-directory-"));
		try {
			expect(resolveDefaultSslCertFile({ NIX_SSL_CERT_FILE: directory })).not.toBe(directory);
			expect(applyDefaultTlsEnvironment({ NIX_SSL_CERT_FILE: directory }).SSL_CERT_FILE).not.toBe(directory);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
});

describe("applyDefaultTlsEnvironment", () => {
	it("preserves explicit SSL_CERT_FILE if already set", () => {
		const env = applyDefaultTlsEnvironment({ SSL_CERT_FILE: "/custom/ca.crt" });
		expect(env.SSL_CERT_FILE).toBe("/custom/ca.crt");
	});

	it("falls back to NIX_SSL_CERT_FILE if present and existing", () => {
		const exists = (p: string) => p === "/nix/ca.crt";
		const env = applyDefaultTlsEnvironment({ NIX_SSL_CERT_FILE: "/nix/ca.crt" }, exists);
		expect(env.SSL_CERT_FILE).toBe("/nix/ca.crt");
	});

	it("resolves the first existing candidate when SSL_CERT_FILE is not set", () => {
		const exists = (p: string) => p === "/etc/ssl/certs/ca-bundle.crt";
		const env = applyDefaultTlsEnvironment({}, exists);
		expect(env.SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-bundle.crt");
	});

	it("leaves SSL_CERT_FILE unset when no candidates exist", () => {
		const exists = () => false;
		const env = applyDefaultTlsEnvironment({}, exists);
		expect(env.SSL_CERT_FILE).toBeUndefined();
	});

	it("propagates the resolved SSL_CERT_FILE to the spawned supervisor process", async () => {
		// Integration check for the real spawn path: applyDefaultTlsEnvironment
		// runs inside AntigravityProcess's constructor, and the supervisor
		// forwards its environment to the supervised agent unchanged.
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: envDumpFixture,
			args: [],
			env: { ...process.env, SSL_CERT_FILE: "/custom/integration-ca.crt" },
		});
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("env-dump agent did not exit");
			}),
		]);
		expect(exit.code).toBe(0);
		const reported = JSON.parse(exit.stderrTail) as { sslCertFile: string | null };
		expect(reported.sslCertFile).toBe("/custom/integration-ca.crt");
	});

	it("pins the spawned child to the secure-file credential backend when the keychain entry is missing", async () => {
		// Integration check for the real spawn path: the macOS default is the
		// login keychain, so a refreshable token file the keychain does not
		// mirror would otherwise trigger interactive consent in every process.
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-credential-"));
		const tokenPath = path.join(directory, "acp_token.json");
		await fs.writeFile(tokenPath, '{"refresh_token":"fixture"}');
		const baseEnv: NodeJS.ProcessEnv = { ...process.env };
		delete baseEnv.AGY_ACP_FORCE_FILE_STORAGE;
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: envDumpFixture,
			args: [],
			env: baseEnv,
			credentialStorage: { platform: "darwin", tokenPath, keychainEntry: () => false },
		});
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("env-dump agent did not exit");
			}),
		]);
		expect(exit.code).toBe(0);
		const reported = JSON.parse(exit.stderrTail) as { forceFileStorage: string | null };
		expect(reported.forceFileStorage).toBe("1");
	});

	it("leaves the child credential backend untouched for a populated keychain", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-credential-"));
		const tokenPath = path.join(directory, "acp_token.json");
		await fs.writeFile(tokenPath, '{"refresh_token":"fixture"}');
		const baseEnv: NodeJS.ProcessEnv = { ...process.env };
		delete baseEnv.AGY_ACP_FORCE_FILE_STORAGE;
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: envDumpFixture,
			args: [],
			env: baseEnv,
			credentialStorage: { platform: "darwin", tokenPath, keychainEntry: () => true },
		});
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("env-dump agent did not exit");
			}),
		]);
		expect(exit.code).toBe(0);
		const reported = JSON.parse(exit.stderrTail) as { forceFileStorage: string | null };
		expect(reported.forceFileStorage).toBeNull();
	});

	it("pins the spawned child from its own GEMINI_HOME, not the parent environment", async () => {
		// The child can run with a store the launching process never sees; the
		// decision must follow the environment the child actually receives.
		const childHome = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-child-home-"));
		const acpDirectory = path.join(childHome, "antigravity-acp");
		await fs.mkdir(acpDirectory, { recursive: true });
		await fs.writeFile(path.join(acpDirectory, "acp_token.json"), '{"refresh_token":"fixture"}');
		const parentHome = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-parent-home-"));
		vi.stubEnv("GEMINI_HOME", parentHome);
		const baseEnv: NodeJS.ProcessEnv = { ...process.env, GEMINI_HOME: childHome };
		delete baseEnv.AGY_ACP_FORCE_FILE_STORAGE;
		delete baseEnv.GEMINI_API_KEY;
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: envDumpFixture,
			args: [],
			env: baseEnv,
			credentialStorage: { platform: "darwin", keychainEntry: () => false },
		});
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("env-dump agent did not exit");
			}),
		]);
		expect(exit.code).toBe(0);
		const reported = JSON.parse(exit.stderrTail) as { forceFileStorage: string | null };
		expect(reported.forceFileStorage).toBe("1");
	});

	it("injects a detected fallback bundle when SSL_CERT_FILE is unset", async () => {
		// Simulate an environment with no SSL_CERT_FILE (NixOS/minimal Linux) by
		// passing a filtered env; applyDefaultTlsEnvironment must detect the
		// real system bundle and the supervisor must forward it.
		const baseEnv: NodeJS.ProcessEnv = { ...process.env };
		delete baseEnv.SSL_CERT_FILE;
		const detected = resolveDefaultSslCertFile(baseEnv);
		if (!detected) return; // nothing to detect on this machine
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			entryPath: envDumpFixture,
			args: [],
			env: baseEnv,
		});
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("env-dump agent did not exit");
			}),
		]);
		expect(exit.code).toBe(0);
		const reported = JSON.parse(exit.stderrTail) as { sslCertFile: string | null };
		expect(reported.sslCertFile).toBe(detected);
	});

	it.skipIf(process.platform === "win32")("launches the supervisor via nodejs when node is not on PATH", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-nodejs-"));
		const nodejs = path.join(directory, "nodejs");
		const originalExecPath = process.execPath;
		try {
			await fs.symlink(originalExecPath, nodejs);
			Object.defineProperty(process, "execPath", { value: nodejs, configurable: true });
			const child = new AntigravityProcess({
				cwd: process.cwd(),
				entryPath: exitAgentFixture,
				env: { ...process.env, PATH: "", NODE: "" },
			});
			try {
				const exit = await Promise.race([
					child.exited,
					delay(2_000).then(() => {
						throw new Error("nodejs supervisor did not exit");
					}),
				]);
				expect(exit.code).toBe(3);
			} finally {
				await child.close();
			}
		} finally {
			Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it.skipIf(process.platform === "win32")(
		"launches standalone Pi's ACP with a Nix-style Node override and CA bundle but no ambient node",
		async () => {
			const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-nix-"));
			const node = path.join(directory, "custom-nodejs-wrapper");
			const certFile = path.join(directory, "ca-bundle.crt");
			const certTarget = path.join(directory, "nix-store-ca.crt");
			const originalExecPath = process.execPath;
			try {
				await fs.symlink(originalExecPath, node);
				await fs.writeFile(certTarget, "test CA bundle\n");
				await fs.symlink(certTarget, certFile); // NixOS /etc CA paths are symlinks into the store.
				Object.defineProperty(process, "execPath", { value: "/nix/store/example-pi/libexec/pi/pi", configurable: true });
				const env: NodeJS.ProcessEnv = {
					...process.env,
					PATH: directory, // Neither node nor nodejs is on PATH.
					NODE: node,
					NIX_SSL_CERT_FILE: certFile,
				};
				delete env.SSL_CERT_FILE;
				delete env.AGY_ACP_FORCE_FILE_STORAGE;
				const child = new AntigravityProcess({
					cwd: process.cwd(),
					entryPath: envDumpFixture,
					env,
					credentialStorage: { platform: "linux" },
				});
				try {
					const exit = await Promise.race([
						child.exited,
						delay(2_000).then(() => {
							throw new Error("Nix-style ACP supervisor did not exit");
						}),
					]);
					expect(exit.code).toBe(0);
					expect(JSON.parse(exit.stderrTail)).toEqual({ sslCertFile: certFile, forceFileStorage: null });
				} finally {
					await child.close();
				}
			} finally {
				Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
				await fs.rm(directory, { recursive: true, force: true });
			}
		},
	);

	it("propagates custom-CA environment when running as a standalone Pi binary", async () => {
		// Simulates running inside a standalone Pi binary (process.execPath
		// points to pi rather than node). resolveNodeBinary must find Node on
		// PATH to spawn the supervisor, and the injected CA bundle
		// must propagate through supervisor to the agent.
		const originalExecPath = process.execPath;
		const originalNode = process.env.NODE;
		delete process.env.NODE;
		try {
			Object.defineProperty(process, "execPath", {
				value: "/nix/store/ai9szyf9fivph9rdk65gzjiy30sll754-pi-0.87.1/libexec/pi/pi",
				configurable: true,
			});
			const child = new AntigravityProcess({
				cwd: process.cwd(),
				entryPath: envDumpFixture,
				args: [],
				env: { ...process.env, SSL_CERT_FILE: "/custom/standalone-ca.crt" },
			});
			const exit = await Promise.race([
				child.exited,
				delay(2_000).then(() => {
					throw new Error("env-dump agent did not exit");
				}),
			]);
			expect(exit.code).toBe(0);
			const reported = JSON.parse(exit.stderrTail) as { sslCertFile: string | null };
			expect(reported.sslCertFile).toBe("/custom/standalone-ca.crt");
		} finally {
			Object.defineProperty(process, "execPath", { value: originalExecPath, configurable: true });
			if (originalNode === undefined) delete process.env.NODE;
			else process.env.NODE = originalNode;
		}
	});
});

describe("win32 process-tree cleanup", () => {
	const idleAgent = "process.stdin.resume(); setInterval(() => {}, 1000);";
	const exitOnEofAgent = 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';

	it.each([
		{ name: "taskkill reports failure", taskkill: "return { status: 1 };" },
		{ name: "taskkill cannot be spawned", taskkill: 'return { status: null, error: new Error("ENOENT") };' },
		{ name: "spawnSync throws", taskkill: 'throw new Error("spawnSync failed");' },
	])("force-kills synchronously on exit and falls back to agent.kill when $name", async ({ taskkill }) => {
		const result = await runAsWin32(idleAgent, { taskkill, preload: "setTimeout(() => process.exit(7), 200);" });
		expect(result.exitCode).toBe(7);
		expect(result.calls).toEqual([forcedTaskkill(result.agentPid)]);
		await waitUntilGone([result.agentPid], 2_000);
		expect(isAlive(result.agentPid)).toBe(false);
	});

	it("force-kills the tree when the agent exits promptly during shutdown", async () => {
		const result = await runAsWin32(exitOnEofAgent, { closeStdin: true });
		expect(result.exitCode).toBe(0);
		expect(result.calls).toEqual([
			gracefulTaskkill(result.agentPid),
			forcedTaskkill(result.agentPid),
		]);
	});

	// Changing the Windows directory of a real Windows host breaks its child processes.
	it.skipIf(process.platform === "win32").each([
		{ name: "SystemRoot", env: { SystemRoot: "D:\\Root", WINDIR: "E:\\Windir" }, root: "D:\\Root" },
		{ name: "WINDIR", env: { SystemRoot: "", WINDIR: "E:\\Windir" }, root: "E:\\Windir" },
		{ name: "the C:\\Windows default", env: { SystemRoot: "", WINDIR: "" }, root: "C:\\Windows" },
	])("resolves both taskkill calls from $name", async ({ env, root }) => {
		const result = await runAsWin32(exitOnEofAgent, { closeStdin: true, env });
		const command = `${root}\\System32\\taskkill.exe`;
		expect(result.calls).toEqual([
			{ ...gracefulTaskkill(result.agentPid), command },
			{ ...forcedTaskkill(result.agentPid), command },
		]);
	});

	it("kills the agent directly when taskkill fails to spawn asynchronously on SIGTERM", async () => {
		// The forced taskkill only pretends to succeed, so nothing but the
		// fallback can end the idle agent.
		const result = await runAsWin32(idleAgent, {
			asyncTaskkillFails: true,
			preload: `
				process.on("uncaughtExceptionMonitor", (error) => log({ kind: "uncaught", message: error.message }));
				setTimeout(() => process.emit("SIGTERM"), 200);
			`,
		});
		expect(result.calls).toEqual([gracefulTaskkill(result.agentPid), forcedTaskkill(result.agentPid)]);
		await waitUntilGone([result.agentPid], 2_000);
		expect(isAlive(result.agentPid)).toBe(false);
	});

	it.each([
		{ name: "SystemRoot", systemRoot: "Z:\\missing-root", root: "Z:\\missing-root" },
		{ name: "WINDIR", systemRoot: "", root: "Z:\\missing-windir" },
	])("AntigravityProcess kills the child directly when taskkill under $name cannot be spawned", async ({ systemRoot, root }) => {
		const platform = process.platform;
		const uncaught: string[] = [];
		const onUncaught = (error: Error) => uncaught.push(error.message);
		process.on("uncaughtException", onUncaught);
		const child = new AntigravityProcess({ cwd: process.cwd(), command: process.execPath, args: ["-e", idleAgent] });
		cleanupPids.add(child.pid!);
		vi.stubEnv("SystemRoot", systemRoot);
		vi.stubEnv("WINDIR", "Z:\\missing-windir");
		vi.mocked(spawn).mockClear();
		try {
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			await child.close();
		} finally {
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
			process.off("uncaughtException", onUncaught);
		}
		expect(uncaught).toEqual([]);
		// One call: the direct SIGTERM fallback ended the child before any SIGKILL escalation.
		expect(vi.mocked(spawn).mock.calls).toEqual([
			[`${root}\\System32\\taskkill.exe`, ["/PID", String(child.pid), "/T"], { stdio: "ignore", windowsHide: true }],
		]);
		expect(child.alive).toBe(false);
	}, 10_000);

	it("force-kills the tree only once when the hard-kill timer exits the supervisor", async () => {
		const result = await runAsWin32(idleAgent, { closeStdin: true, taskkill: "return { status: 1 };" });
		expect(result.exitCode).toBe(0);
		expect(result.calls.filter(({ kind }) => kind === "sync")).toEqual([forcedTaskkill(result.agentPid)]);
		await waitUntilGone([result.agentPid], 2_000);
		expect(isAlive(result.agentPid)).toBe(false);
	});

	it("does not run taskkill when the agent exits without a shutdown", async () => {
		const result = await runAsWin32("process.exit(3);");
		expect(result.exitCode).toBe(3);
		expect(result.calls).toEqual([]);
	});

	const taskkillPath = path.win32.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "taskkill.exe");

	function gracefulTaskkill(pid: number) {
		return {
			kind: "async",
			command: taskkillPath,
			args: ["/PID", String(pid), "/T"],
			options: { stdio: "ignore", windowsHide: true },
		};
	}

	function forcedTaskkill(pid: number) {
		return {
			kind: "sync",
			command: taskkillPath,
			args: ["/PID", String(pid), "/T", "/F"],
			options: { windowsHide: true, timeout: 1_000, stdio: "ignore" },
		};
	}

	// Runs the real supervisor CLI on any host. The preload reports win32 and
	// records taskkill calls instead of running them; the agent is a real child.
	async function runAsWin32(
		agentScript: string,
		{
			taskkill = "return { status: 0 };",
			asyncTaskkillFails = false,
			preload = "",
			closeStdin = false,
			env = {} as NodeJS.ProcessEnv,
		} = {},
	) {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-acp-win32-"));
		const logFile = path.join(directory, "events.jsonl");
		const preloadScript = `
			import childProcess from "node:child_process";
			import { EventEmitter } from "node:events";
			import fs from "node:fs";
			import { syncBuiltinESMExports } from "node:module";
			const log = (event) => fs.appendFileSync(process.env.EVENT_LOG, JSON.stringify(event) + "\\n");
			const realSpawn = childProcess.spawn;
			childProcess.spawn = (command, args, options) => {
				if (/taskkill(\\.exe)?$/.test(command)) {
					log({ kind: "async", command, args, options });
					const killer = Object.assign(new EventEmitter(), { unref() {} });
					if (${asyncTaskkillFails}) process.nextTick(() => killer.emit("error", new Error("spawn taskkill ENOENT")));
					return killer;
				}
				const child = realSpawn(command, args, options);
				log({ kind: "agent", pid: child.pid });
				return child;
			};
			childProcess.spawnSync = (command, args, options) => {
				log({ kind: "sync", command, args, options });
				${taskkill}
			};
			syncBuiltinESMExports();
			Object.defineProperty(process, "platform", { value: "win32" });
			${preload}
		`;
		try {
			const supervisor = spawn(
				process.execPath,
				[
					"--import",
					`data:text/javascript,${encodeURIComponent(preloadScript)}`,
					resolveSupervisorEntry(),
					"--command",
					process.execPath,
					"-e",
					agentScript,
				],
				{ stdio: ["pipe", "ignore", "inherit"], env: { ...process.env, ...env, EVENT_LOG: logFile } },
			);
			if (!supervisor.pid) throw new Error("supervisor did not start");
			cleanupPids.add(supervisor.pid);
			const exited = new Promise<number | null>((resolve) => supervisor.once("exit", resolve));
			if (closeStdin) supervisor.stdin.end();
			const exitCode = await Promise.race([
				exited,
				delay(4_000).then(() => {
					throw new Error("win32 supervisor did not exit");
				}),
			]);
			cleanupPids.delete(supervisor.pid);
			const [agent, ...calls] = (await fs.readFile(logFile, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const agentPid = agent.pid as number;
			if (isAlive(agentPid)) cleanupPids.add(agentPid);
			return { exitCode, agentPid, calls };
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	}
});

describe.skipIf(process.platform === "win32")("parent-death supervisor", () => {
	it("escalates from TERM to KILL for a stuck direct child", async () => {
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			command: process.execPath,
			args: [ignoreTermFixture],
		});
		await new Promise<void>((resolve) => child.child.stdout.once("data", () => resolve()));
		const started = Date.now();
		const closing = child.close();
		await delay(25);
		expect(child.child.stdin.writableEnded).toBe(false);
		await closing;
		expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
		expect(child.alive).toBe(false);
	});

	it("exits promptly when the supervised agent exits", async () => {
		const child = new AntigravityProcess({ cwd: process.cwd(), entryPath: exitAgentFixture, args: [] });
		const exit = await Promise.race([
			child.exited,
			delay(2_000).then(() => {
				throw new Error("supervisor stayed alive after agent exit");
			}),
		]);
		expect(exit.code).toBe(3);
		expect(child.alive).toBe(false);
	});

	it("kills the detached agent when supervisor stdout closes early (EPIPE)", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-acp-epipe-"));
		const pidFile = path.join(directory, "agent.pid");
		const agentScript = `
			import fs from "node:fs";
			process.stdout.on("error", () => {});
			process.stdin.resume();
			fs.writeFileSync(process.env.PID_FILE, String(process.pid));
			const chunk = "x".repeat(64 * 1024);
			setInterval(() => process.stdout.write(chunk), 1);
		`;
		const supervisor = spawn(
			process.execPath,
			[
				resolveSupervisorEntry(),
				"--command",
				process.execPath,
				"--input-type=module",
				"-e",
				agentScript,
			],
			{
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, PID_FILE: pidFile },
			},
		);
		if (!supervisor.pid) throw new Error("supervisor did not start");
		cleanupPids.add(supervisor.pid);
		try {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("agent did not start writing")), 4_000);
				supervisor.stdout.once("data", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			const agentPid = Number(await waitForFileContent(pidFile, 4_000));
			cleanupPids.add(agentPid);
			// Close the supervisor stdout reader early; the next forwarded write
			// raises EPIPE inside the supervisor.
			supervisor.stdout.destroy();
			await new Promise<void>((resolve) => {
				if (supervisor.exitCode !== null) return resolve();
				supervisor.once("exit", () => resolve());
				setTimeout(resolve, 4_000);
			});
			await waitUntilGone([agentPid], 2_000);
			expect(isAlive(agentPid), `agent pid ${agentPid} should be killed after EPIPE`).toBe(false);
			cleanupPids.delete(agentPid);
		} finally {
			cleanupPids.delete(supervisor.pid);
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 10_000);

	it("kills a grandchild that ignores SIGTERM after the direct agent exits", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-acp-grandchild-"));
		const pidFile = path.join(directory, "pids.json");
		const readyFile = path.join(directory, "grandchild-ready");
		const agentScript = `
			import { spawn } from "node:child_process";
			import fs from "node:fs";
			const grandchildScript = [
				'import fs from "node:fs";',
				'process.on("SIGTERM", () => {});',
				'fs.writeFileSync(process.env.READY_FILE, "ready");',
				'setInterval(() => {}, 1000);',
			].join(" ");
			const grandchild = spawn(process.execPath, [
				"--input-type=module",
				"-e",
				grandchildScript,
			], { stdio: "ignore", detached: false });
			fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ agent: process.pid, grandchild: grandchild.pid }));
			setInterval(() => {}, 1000);
		`;
		const supervisor = spawn(
			process.execPath,
			[
				resolveSupervisorEntry(),
				"--command",
				process.execPath,
				"--input-type=module",
				"-e",
				agentScript,
			],
			{
				stdio: ["pipe", "ignore", "pipe"],
				env: { ...process.env, PID_FILE: pidFile, READY_FILE: readyFile },
			},
		);
		if (!supervisor.pid) throw new Error("supervisor did not start");
		cleanupPids.add(supervisor.pid);
		try {
			await waitForFileContent(readyFile, 4_000);
			const pids = JSON.parse(await waitForFileContent(pidFile, 4_000)) as {
				agent: number;
				grandchild: number;
			};
			cleanupPids.add(pids.agent);
			cleanupPids.add(pids.grandchild);
			supervisor.stdin.end();
			await new Promise<void>((resolve) => {
				if (supervisor.exitCode !== null) return resolve();
				supervisor.once("exit", () => resolve());
				setTimeout(resolve, 4_000);
			});
			await waitUntilGone([pids.agent, pids.grandchild], 1_000);
			expect(isAlive(pids.grandchild), `grandchild pid ${pids.grandchild} should be killed`).toBe(false);
			cleanupPids.delete(pids.agent);
			cleanupPids.delete(pids.grandchild);
		} finally {
			cleanupPids.delete(supervisor.pid);
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 10_000);

	it.each([
		{ name: "agent ignores SIGTERM until the hard kill", onTerm: "() => {}" },
		{ name: "agent exits on SIGTERM before the hard kill", onTerm: "() => process.exit(0)" },
	])("exits non-zero with stdin still open and a lingering grandchild: $name", async ({ onTerm }) => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-acp-hard-kill-"));
		const pidFile = path.join(directory, "pids.json");
		const readyFile = path.join(directory, "grandchild-ready");
		const agentScript = `
			import { spawn } from "node:child_process";
			import fs from "node:fs";
			process.on("SIGTERM", ${onTerm});
			process.stdout.on("error", () => {});
			const grandchildScript = [
				'import fs from "node:fs";',
				'process.on("SIGTERM", () => {});',
				'fs.writeFileSync(process.env.READY_FILE, "ready");',
				'setInterval(() => {}, 1000);',
			].join(" ");
			const grandchild = spawn(process.execPath, [
				"--input-type=module",
				"-e",
				grandchildScript,
			], { stdio: "ignore", detached: false });
			fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ agent: process.pid, grandchild: grandchild.pid }));
			setInterval(() => process.stdout.write("tick\\n"), 10);
		`;
		const supervisor = spawn(
			process.execPath,
			[resolveSupervisorEntry(), "--command", process.execPath, "--input-type=module", "-e", agentScript],
			{
				stdio: ["pipe", "pipe", "ignore"],
				env: { ...process.env, PID_FILE: pidFile, READY_FILE: readyFile },
			},
		);
		if (!supervisor.pid) throw new Error("supervisor did not start");
		cleanupPids.add(supervisor.pid);
		try {
			await waitForFileContent(readyFile, 4_000);
			const pids = JSON.parse(await waitForFileContent(pidFile, 4_000)) as {
				agent: number;
				grandchild: number;
			};
			cleanupPids.add(pids.agent);
			cleanupPids.add(pids.grandchild);
			const exited = new Promise<number | null>((resolve) => supervisor.once("exit", resolve));
			// EPIPE requests shutdown with exit code 1. The supervisor's stdin is
			// deliberately never ended, so it cannot be what lets it exit.
			supervisor.stdout.destroy();
			const exitCode = await Promise.race([
				exited,
				delay(3_000).then(() => {
					throw new Error("supervisor hung with stdin open");
				}),
			]);
			cleanupPids.delete(supervisor.pid);
			expect(exitCode).toBe(1);
			await waitUntilGone([pids.agent, pids.grandchild], 1_000);
			expect(isAlive(pids.agent)).toBe(false);
			expect(isAlive(pids.grandchild)).toBe(false);
			cleanupPids.delete(pids.agent);
			cleanupPids.delete(pids.grandchild);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	}, 10_000);

	it("kills the Gemini process group after an abrupt parent death", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "antigravity-acp-watchdog-"));
		const pidFile = path.join(directory, "pids.json");
		const parent = spawn(process.execPath, [parentFixture, resolveSupervisorEntry(), agentFixture, pidFile], {
			stdio: ["ignore", "pipe", "inherit"],
		});
		if (!parent.pid) throw new Error("parent fixture did not start");
		cleanupPids.add(parent.pid);
		const lines = readline.createInterface({ input: parent.stdout, crlfDelay: Infinity });
		const first = await Promise.race([
			new Promise<string>((resolve) => lines.once("line", resolve)),
			delay(6_000).then(() => {
				throw new Error("watchdog fixture timed out");
			}),
		]);
		const pids = JSON.parse(first) as { supervisor: number; agent: number; grandchild: number };
		for (const pid of Object.values(pids)) cleanupPids.add(pid);

		process.kill(parent.pid, "SIGKILL");
		cleanupPids.delete(parent.pid);
		await waitUntilGone([pids.supervisor, pids.agent, pids.grandchild], 4_000);
		for (const pid of Object.values(pids)) {
			expect(isAlive(pid), `pid ${pid} should be gone`).toBe(false);
			cleanupPids.delete(pid);
		}
		await fs.rm(directory, { recursive: true, force: true });
	}, 10_000);
});

async function waitUntilGone(pids: number[], timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (pids.some(isAlive) && Date.now() < deadline) await delay(50);
}

async function waitForFileContent(file: string, timeoutMs: number): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			return await fs.readFile(file, "utf8");
		} catch {
			await delay(25);
		}
	}
	throw new Error(`timed out waiting for ${file}`);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
