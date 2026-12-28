import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readBundledRuntimeManifest, latestManifestRelease } from "../src/acp/runtime-manifest.js";
import {
	adoptLegacyCurrentRelease,
	ensureAntigravityAcpReady,
	isExpectedRuntimeIdentity,
	platformKey,
	repairRuntimeExecutablePermissions,
	validateRuntimeArchiveEntries,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";

const directories: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	for (const directory of directories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

describe("external runtime ownership", () => {
	it("refuses explicit updates before any network request", async () => {
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(updateAntigravityAcpRuntime()).rejects.toThrow("externally managed");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(fs.readFileSync(binary, "utf8")).toBe("external");
	});
});

describe("managed runtime archive validation", () => {
	const asset = latestManifestRelease(readBundledRuntimeManifest()).platforms["linux-x86_64"]!;
	const entries = [
		{ type: "File" as const, path: asset.binaryName, compressionMethod: 8, uncompressedSize: asset.binaryBytes },
		{ type: "File" as const, path: asset.harnessName, compressionMethod: 8, uncompressedSize: asset.harnessBytes },
	];

	it("accepts only the signed executable and harness layout", () => {
		expect(() => validateRuntimeArchiveEntries(entries, asset)).not.toThrow();
	});

	it("rejects extra, traversing, or incorrectly sized members", () => {
		expect(() =>
			validateRuntimeArchiveEntries([...entries, { ...entries[0]!, path: "extra" }], asset),
		).toThrow("unexpected number");
		expect(() =>
			validateRuntimeArchiveEntries([{ ...entries[0]!, path: "../agy_acp_server.par" }, entries[1]!], asset),
		).toThrow("unexpected, unsafe");
		expect(() =>
			validateRuntimeArchiveEntries([{ ...entries[0]!, uncompressedSize: 1 }, entries[1]!], asset),
		).toThrow("unexpected, unsafe");
	});
});

describe("managed runtime process validation", () => {
	it("accepts Google's prefixed release version", () => {
		expect(
			isExpectedRuntimeIdentity(
				{
					protocolVersion: 1,
					agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.1.1" },
				},
				"1.1.1",
			),
		).toBe(true);
	});

	it("also accepts a bare semver but rejects other identities", () => {
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.1.1" } },
				"1.1.1",
			),
		).toBe(true);
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.1.2" } },
				"1.1.1",
			),
		).toBe(false);
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "other-agent", version: "agy_acp_server_1.1.1" } },
				"1.1.1",
			),
		).toBe(false);
	});
});

describe("managed runtime migration", () => {
	it("adopts a legacy install only when its signed hash and file sizes match", () => {
		const root = temporaryDirectory();
		const current = path.join(root, "current");
		fs.mkdirSync(current);
		fs.writeFileSync(path.join(current, "agy_acp_server.par"), "server", { mode: 0o755 });
		fs.writeFileSync(path.join(current, "localharness_external"), "helper", { mode: 0o755 });
		fs.writeFileSync(
			path.join(current, "install-integrity.json"),
			JSON.stringify({ version: "1.1.1", platform: "linux-x86_64", archiveSha256: "a".repeat(64) }),
		);
		adoptLegacyCurrentRelease(root, {
			version: "1.1.1",
			platform: "linux-x86_64",
			archive: "https://dl.google.com/agy-extensions/releases/linux/test_1.1.1-linux.zip",
			archiveSha256: "a".repeat(64),
			archiveBytes: 20,
			binaryName: "agy_acp_server.par",
			binaryBytes: 6,
			harnessName: "localharness_external",
			harnessBytes: 6,
			args: ["--uid="],
		});
		expect(JSON.parse(fs.readFileSync(path.join(current, "install-integrity.json"), "utf8"))).toMatchObject({
			archiveBytes: 20,
			binaryBytes: 6,
			harnessBytes: 6,
			binaryName: "agy_acp_server.par",
		});
	});
});

describe("managed runtime executable permissions", () => {
	it("repairs the server and local harness after zip extraction", () => {
		const directory = temporaryDirectory();
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			fs.writeFileSync(path.join(directory, name), name, { mode: 0o644 });
		}

		expect(repairRuntimeExecutablePermissions(directory, "linux")).toEqual([
			"agy_acp_server.par",
			"localharness_external",
		]);
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			expect(fs.statSync(path.join(directory, name)).mode & 0o111).toBe(0o111);
		}
		expect(repairRuntimeExecutablePermissions(directory, "linux")).toEqual([]);
	});

	it("does not chmod payloads on Windows", () => {
		const directory = temporaryDirectory();
		const helper = path.join(directory, "localharness_external");
		fs.writeFileSync(helper, "helper", { mode: 0o644 });

		expect(repairRuntimeExecutablePermissions(directory, "win32")).toEqual([]);
		expect(fs.statSync(helper).mode & 0o111).toBe(0);
	});

	it("rejects a missing managed runtime payload", () => {
		const directory = temporaryDirectory();
		expect(() => repairRuntimeExecutablePermissions(directory, "linux")).toThrow(
			"Managed ACP runtime payload is missing: agy_acp_server.par",
		);
	});

	it("rejects a managed helper that is not a regular file", () => {
		const directory = temporaryDirectory();
		fs.writeFileSync(path.join(directory, "agy_acp_server.par"), "server", { mode: 0o755 });
		fs.mkdirSync(path.join(directory, "localharness_external"));
		expect(() => repairRuntimeExecutablePermissions(directory, "linux")).toThrow(
			"Managed ACP runtime payload is not a regular file",
		);
	});
});

describe("default auth profile", () => {
	it("seeds the Pi-owned profile and leaves GEMINI_HOME alone", async () => {
		const agentDir = temporaryDirectory();
		const sharedHome = temporaryDirectory();
		const sharedDirectory = path.join(sharedHome, "antigravity-acp");
		fs.mkdirSync(sharedDirectory);
		const sharedSettings = path.join(sharedDirectory, "settings.json");
		fs.writeFileSync(sharedSettings, '{"other-client":true}');
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("GEMINI_HOME", sharedHome);
		vi.stubEnv("GEMINI_API_KEY", "");
		await ensureAntigravityAcpReady();
		const settings = path.join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "settings.json");
		expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toMatchObject({ auth: { type: "oauth-personal" } });
		expect(fs.readFileSync(sharedSettings, "utf8")).toBe('{"other-client":true}');
	});

	it("records an API key in the scoped profile", async () => {
		const agentDir = temporaryDirectory();
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("GEMINI_API_KEY", "scoped-key");
		await ensureAntigravityAcpReady();
		const settings = path.join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "settings.json");
		expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toMatchObject({ auth: { type: "gemini-api-key" } });
	});
});

describe("managed runtime readiness", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	let current: string;

	async function loadSetupWithManagedRuntime(): Promise<typeof import("../src/acp/setup.js")> {
		const home = temporaryDirectory();
		current = path.join(home, ".local", "opt", "agy-acp", "current");
		fs.mkdirSync(current, { recursive: true });
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			fs.writeFileSync(path.join(current, name), name, { mode: 0o755 });
		}
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("GEMINI_HOME", temporaryDirectory());
		vi.stubEnv("PI_CODING_AGENT_DIR", temporaryDirectory());
		vi.resetModules();
		return import("../src/acp/setup.js");
	}

	it("checks for updates at most once per interval when the network fails", async () => {
		const setup = await loadSetupWithManagedRuntime();
		const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
		vi.stubGlobal("fetch", fetchMock);
		await setup.ensureAntigravityAcpReady();
		// Let the first background check fail completely before checking again.
		await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(0));
		const firstCheckCalls = fetchMock.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fetchMock.mock.calls.length).toBe(firstCheckCalls);
		await setup.ensureAntigravityAcpReady();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fetchMock.mock.calls.length).toBe(firstCheckCalls);
	});

	it("does not wait for the network once a managed runtime is installed", async () => {
		const setup = await loadSetupWithManagedRuntime();
		vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => undefined)));
		await expect(setup.ensureAntigravityAcpReady()).resolves.toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"repairs the harness execute bit on every readiness check without waiting for the network",
		async () => {
			const setup = await loadSetupWithManagedRuntime();
			vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => undefined)));
			const harness = path.join(current, "localharness_external");
			await setup.ensureAntigravityAcpReady();
			fs.chmodSync(harness, 0o644);

			await expect(setup.ensureAntigravityAcpReady()).resolves.toBeUndefined();

			expect(fs.statSync(harness).mode & 0o777).toBe(0o755);
		},
	);
});

describe("damaged managed release", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		for (const module of ["unzipper", "../src/acp/connection.js", "../src/acp/runtime-manifest.js"]) vi.doUnmock(module);
		vi.resetModules();
	});

	const version = "9.9.9";
	const windows = process.platform === "win32";
	const binaryName = windows ? "agy_acp_server.exe" : "agy_acp_server.par";
	const harnessName = windows ? "localharness_external.exe" : "localharness_external";
	const payloads = { [binaryName]: "server", [harnessName]: "helper" };

	/** Real install flow over a fake download, archive reader, and ACP handshake. */
	async function loadSetupWithDamagedRelease(damaged: Record<string, string>) {
		const home = temporaryDirectory();
		const body = "archive bytes";
		const archiveSha256 = createHash("sha256").update(body).digest("hex");
		const archive = `https://dl.google.com/agy-extensions/releases/test/agy-acp-server-${version}.zip`;
		const asset = {
			archive,
			archiveSha256,
			archiveBytes: body.length,
			binaryName,
			binaryBytes: payloads[binaryName]!.length,
			harnessName,
			harnessBytes: payloads[harnessName]!.length,
			args: [],
		};
		const key = platformKey();
		const versions = path.join(home, ".local", "opt", "agy-acp", "versions");
		const destination = path.join(versions, archiveSha256);
		fs.mkdirSync(destination, { recursive: true });
		const record = { version, platform: key, ...asset };
		for (const [name, content] of Object.entries({ ...damaged, "install-integrity.json": JSON.stringify(record) })) {
			fs.writeFileSync(path.join(destination, name), content, { mode: 0o755 });
		}

		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", "");
		vi.stubEnv("PI_CODING_AGENT_DIR", temporaryDirectory());
		vi.stubGlobal("fetch", vi.fn(async (url: string) => {
			if (url === archive) return new Response(body);
			if (url.endsWith("/agent.json")) {
				return new Response(JSON.stringify({ version, distribution: { binary: { [key]: { archive } } } }));
			}
			throw new Error("offline");
		}));
		vi.resetModules();
		vi.doMock("../src/acp/runtime-manifest.js", async (importOriginal) => ({
			...(await importOriginal<typeof import("../src/acp/runtime-manifest.js")>()),
			readBundledRuntimeManifest: () => ({ releases: [{ version, platforms: { [key]: asset } }] }),
		}));
		vi.doMock("unzipper", () => ({
			Open: {
				file: async () => ({
					files: Object.entries(payloads).map(([name, content]) => ({
						type: "File",
						path: name,
						compressionMethod: 0,
						uncompressedSize: content.length,
						stream: () => Readable.from([content]),
					})),
				}),
			},
		}));
		vi.doMock("../src/acp/connection.js", () => ({
			AntigravityAcpConnection: class {
				initialize = async () => ({ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version } });
				close = async () => undefined;
			},
		}));
		return { setup: await import("../src/acp/setup.js"), versions, destination };
	}

	it.each([
		["truncated binary", { [binaryName]: "ser", [harnessName]: "helper" }],
		["missing harness", { [binaryName]: "server" }],
	])("replaces a release with a %s", async (_kind, damaged) => {
		const { setup, versions, destination } = await loadSetupWithDamagedRelease(damaged);
		await expect(setup.updateAntigravityAcpRuntime()).resolves.toMatchObject({ version, changed: true });
		for (const [name, content] of Object.entries(payloads)) {
			expect(fs.readFileSync(path.join(destination, name), "utf8")).toBe(content);
		}
		expect(fs.readdirSync(versions)).toEqual([path.basename(destination)]);
		expect(setup.inspectRuntimeSetup()).toMatchObject({ installed: true, installedVersion: version });
	});

	it("puts the damaged release back when publishing its replacement fails", async () => {
		const { setup, versions, destination } = await loadSetupWithDamagedRelease({ [binaryName]: "ser" });
		const rename = fs.renameSync;
		const publish = vi.fn();
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (to === destination && path.basename(String(from)) === "runtime") {
				publish(fs.existsSync(destination));
				throw Object.assign(new Error("publish failed"), { code: "EPERM" });
			}
			rename(from, to);
		});
		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow();
		expect(publish).toHaveBeenCalledExactlyOnceWith(false);
		expect(fs.readFileSync(path.join(destination, binaryName), "utf8")).toBe("ser");
		expect(fs.readdirSync(versions)).toEqual([path.basename(destination)]);
	});
});

function temporaryDirectory(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-setup-"));
	directories.push(directory);
	return directory;
}
