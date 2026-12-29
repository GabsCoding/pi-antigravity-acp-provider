import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	DEFAULT_CONFIG_PATH,
	LEGACY_GEMINI_CONFIG_PATH,
	loadConfig,
	resolveConfigPath,
	resolveConfigRoot,
	resolvePiAgentDir,
	savePermissionMode,
	saveRuntimeUpdateMode,
	saveToolActivityMode,
	isToolActivityMode,
} from "../src/config.js";

const directories: string[] = [];
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
const defaultToolSettings = { nativeWorkflows: false, disabledTools: [] };

afterEach(() => {
	vi.restoreAllMocks();
	if (originalPiCodingAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
	}
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

/** Leaves a partial file behind, as a full disk would. */
function failWritesPartway() {
	const write = fs.writeFileSync;
	vi.spyOn(fs, "writeFileSync").mockImplementation((target, _data, options) => {
		write(target, "partial", options);
		throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
	});
}

describe("writing the configuration", () => {
	const original = JSON.stringify({ permissions: "default" });
	function configFile() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-write-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		fs.writeFileSync(file, original);
		return file;
	}

	it.skipIf(process.platform === "win32").each(["symlink", "regular file"])(
		"leaves a %s planted at the old pid-only temporary path untouched", (planted) => {
			const file = configFile();
			const other = path.join(path.dirname(file), "other.txt");
			fs.writeFileSync(other, "untouched");
			const temporary = `${file}.${process.pid}.tmp`;
			if (planted === "symlink") fs.symlinkSync(other, temporary);
			else fs.writeFileSync(temporary, "untouched");

			savePermissionMode("auto_edit", file);
			expect(fs.readFileSync(other, "utf8")).toBe("untouched");
			expect(fs.readFileSync(temporary, "utf8")).toBe("untouched");
			expect(fs.lstatSync(temporary).isSymbolicLink()).toBe(planted === "symlink");
			expect(fs.lstatSync(file).isFile()).toBe(true);
			expect(fs.statSync(file).mode & 0o777).toBe(0o600);
			expect(loadConfig(file).permissions).toBe("auto_edit");
			expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(["config.json", path.basename(temporary), "other.txt"]);
		},
	);

	it("keeps the old config and no temporary file when the write fails", () => {
		const file = configFile();
		failWritesPartway();
		expect(() => savePermissionMode("auto_edit", file)).toThrow("disk full");
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(fs.readdirSync(path.dirname(file))).toEqual(["config.json"]);
	});

	it("keeps the old config and no temporary file when the rename fails", () => {
		const file = configFile();
		vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("rename failed"); });
		expect(() => savePermissionMode("auto_edit", file)).toThrow("rename failed");
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(fs.readdirSync(path.dirname(file))).toEqual(["config.json"]);
	});
});

describe("context window configuration", () => {
	function configFile() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-context-window-"));
		directories.push(directory);
		return path.join(directory, "config.json");
	}

	it.each([65_537, 600_000, 1_000_000])("preserves a valid %i-token override when writing other settings", (contextWindow) => {
		const file = configFile();
		fs.writeFileSync(file, JSON.stringify({ contextWindow }));
		expect(loadConfig(file).contextWindow).toBe(contextWindow);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toMatchObject({ contextWindow, toolActivity: "off" });
	});

	it.each([-1, 0, 65_535, 65_536, 600_000.5, 1_000_001, "600000", null, true])("rejects %j instead of defaulting silently", (contextWindow) => {
		const file = configFile();
		fs.writeFileSync(file, JSON.stringify({ contextWindow }));
		expect(() => loadConfig(file)).toThrow(`Invalid contextWindow in ${file}: expected an integer from 65537 to 1000000.`);
	});
});

describe("fail-closed configuration", () => {
	function configFile() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-fail-closed-"));
		directories.push(directory);
		return path.join(directory, "config.json");
	}

	const restrictiveDefaults = {
		permissions: "default",
		runtimeUpdates: "automatic",
		toolActivity: "compact",
		nativeWorkflows: false,
		readonly: true,
		orchestratorMode: "full-delegation",
		disabledTools: [],
	};

	it("uses documented defaults when config.json is missing (ENOENT)", () => {
		const directory = path.dirname(configFile());
		const file = path.join(directory, "missing", "config.json");
		expect(loadConfig(file)).toEqual({
			permissions: "default",
			runtimeUpdates: "automatic",
			toolActivity: "compact",
			nativeWorkflows: false,
			disabledTools: [],
		});
	});

	it.each(["", "{", '{"permissions":"default"', "not-json"])("fails closed for malformed JSON %j", (content) => {
		const file = configFile();
		fs.writeFileSync(file, content);
		expect(loadConfig(file)).toEqual(restrictiveDefaults);
	});

	it.each(["[]", '["yolo"]', '"yolo"', "null", "42", "true"])("fails closed for non-object JSON %s", (content) => {
		const file = configFile();
		fs.writeFileSync(file, content);
		expect(loadConfig(file)).toEqual(restrictiveDefaults);
	});

	it.each([
		["malformed JSON", '{"permissions":"default"', "invalid JSON"],
		["non-object JSON", '["yolo"]', "expected a JSON object"],
	])("refuses to overwrite corrupt config on save (%s)", (_label, content, reason) => {
		const file = configFile();
		fs.writeFileSync(file, content);
		expect(() => savePermissionMode("yolo", file)).toThrow(`Refusing to overwrite corrupt config file ${file}: ${reason}.`);
		expect(fs.readFileSync(file, "utf8")).toBe(content);
	});

	it.skipIf(process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0))(
		"fails closed and refuses to overwrite an unreadable config file",
		() => {
			const file = configFile();
			fs.writeFileSync(file, JSON.stringify({ permissions: "default" }));
			fs.chmodSync(file, 0o000);
			try {
				expect(loadConfig(file)).toEqual(restrictiveDefaults);
				expect(() => savePermissionMode("yolo", file)).toThrow(`Refusing to overwrite corrupt config file ${file}: file is unreadable (EACCES).`);
			} finally {
				fs.chmodSync(file, 0o600);
			}
		},
	);
});

describe("permission configuration", () => {
	it("defaults to default and persists explicit modes, including the yolo opt-in", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-config-"));
		directories.push(directory);
		const file = path.join(directory, "nested", "config.json");
		expect(loadConfig(file)).toEqual({ permissions: "default", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings });
		saveRuntimeUpdateMode("notify", file);
		savePermissionMode("auto_edit", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "off", ...defaultToolSettings });
		savePermissionMode("yolo", file);
		expect(loadConfig(file).permissions).toBe("yolo");
	});

	it.each(["auto-edit", "", 123])("fails closed to default for the invalid explicit value %j", (permissions) => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-invalid-permissions-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		fs.writeFileSync(file, JSON.stringify({ permissions }));
		expect(loadConfig(file).permissions).toBe("default");
	});

	it("uses default when an existing config omits permissions", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-omitted-permissions-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		fs.writeFileSync(file, JSON.stringify({ toolActivity: "off" }));
		expect(loadConfig(file).permissions).toBe("default");
	});

	it("requires an explicit native workflow opt-in and preserves it when saving other settings", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-workflows-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		for (const value of [undefined, false, "true", 1, null]) {
			fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: value }));
			expect(loadConfig(file).nativeWorkflows).toBe(false);
		}
		fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: true }));
		savePermissionMode("default", file);
		saveRuntimeUpdateMode("manual", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file).nativeWorkflows).toBe(true);
	});

	it("keeps an empty allowlist distinct from an absent one and preserves tool lists when saving other settings", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-native-tools-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");

		expect(loadConfig(file)).not.toHaveProperty("enabledTools");
		for (const enabledTools of ["view_file", false, 123, {}, null]) {
			fs.writeFileSync(file, JSON.stringify({ enabledTools, disabledTools: false }));
			expect(loadConfig(file)).not.toHaveProperty("enabledTools");
			expect(loadConfig(file).disabledTools).toEqual([]);
		}

		fs.writeFileSync(file, JSON.stringify({ enabledTools: ["search_web", "", 1, " search_web ", "read_url_content"], disabledTools: [" view_file ", null, "view_file"] }));
		expect(loadConfig(file)).toMatchObject({ enabledTools: ["search_web", "read_url_content"], disabledTools: ["view_file"] });

		fs.writeFileSync(file, JSON.stringify({ enabledTools: [], disabledTools: ["view_file"] }));
		savePermissionMode("default", file);
		saveRuntimeUpdateMode("notify", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toMatchObject({ enabledTools: [], disabledTools: ["view_file"] });
	});

	it("validates and persists toolActivity modes while defaulting invalid values to compact", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-tool-activity-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");

		expect(isToolActivityMode("off")).toBe(true);
		expect(isToolActivityMode("compact")).toBe(true);
		expect(isToolActivityMode("full")).toBe(true);
		expect(isToolActivityMode("verbose")).toBe(false);

		fs.writeFileSync(file, JSON.stringify({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "bogus" }));
		expect(loadConfig(file).toolActivity).toBe("compact");

		saveToolActivityMode("full", file);
		expect(loadConfig(file).toolActivity).toBe("full");
		saveToolActivityMode("compact", file);
		expect(loadConfig(file).toolActivity).toBe("compact");
	});

	it("resolves default agent directory and config paths when PI_CODING_AGENT_DIR is unset", () => {
		delete process.env.PI_CODING_AGENT_DIR;
		const defaultAgentDir = path.join(os.homedir(), ".pi", "agent");
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);
		expect(resolveConfigRoot()).toBe(path.join(defaultAgentDir, "antigravity-acp-provider"));
		expect(resolveConfigPath()).toBe(path.join(defaultAgentDir, "antigravity-acp-provider", "config.json"));
		expect(DEFAULT_CONFIG_PATH).toBe(path.join(defaultAgentDir, "antigravity-acp-provider", "config.json"));
		expect(LEGACY_GEMINI_CONFIG_PATH).toBe(path.join(defaultAgentDir, "gemini-acp-provider", "config.json"));
	});

	it("respects PI_CODING_AGENT_DIR environment variable", () => {
		// Never inherit a developer's real permission configuration in this test.
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		const customAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "custom-agent-"));
		directories.push(customAgentDir);
		process.env.PI_CODING_AGENT_DIR = customAgentDir;

		expect(resolvePiAgentDir()).toBe(customAgentDir);
		expect(resolveConfigRoot()).toBe(path.join(customAgentDir, "antigravity-acp-provider"));
		expect(resolveConfigPath()).toBe(path.join(customAgentDir, "antigravity-acp-provider", "config.json"));

		expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings });
		savePermissionMode("yolo");
		expect(loadConfig()).toEqual({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings });

		const configFile = path.join(customAgentDir, "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(configFile)).toBe(true);
	});

	it("expands tilde in PI_CODING_AGENT_DIR", () => {
		process.env.PI_CODING_AGENT_DIR = "~/test-agent-dir";
		expect(resolvePiAgentDir()).toBe(path.join(os.homedir(), "test-agent-dir"));

		process.env.PI_CODING_AGENT_DIR = "~";
		expect(resolvePiAgentDir()).toBe(os.homedir());
	});

	it("falls back to default when PI_CODING_AGENT_DIR is empty or whitespace", () => {
		const defaultAgentDir = path.join(os.homedir(), ".pi", "agent");

		process.env.PI_CODING_AGENT_DIR = "";
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);

		process.env.PI_CODING_AGENT_DIR = "   ";
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);
	});

	it("migrates legacy gemini-acp-provider configuration from default agent directory", () => {
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gemini-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		delete process.env.PI_CODING_AGENT_DIR;

		const legacyDir = path.join(fakeHome, ".pi", "agent", "gemini-acp-provider");
		fs.mkdirSync(legacyDir, { recursive: true });
		fs.writeFileSync(
			path.join(legacyDir, "config.json"),
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "manual" }),
		);

		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "manual", toolActivity: "compact", ...defaultToolSettings });
		const targetFile = path.join(fakeHome, ".pi", "agent", "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(targetFile)).toBe(true);
	});

	it("migrates configuration from default Pi agent directory when PI_CODING_AGENT_DIR is custom", () => {
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fake-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

		const defaultAntigravityDir = path.join(fakeHome, ".pi", "agent", "antigravity-acp-provider");
		fs.mkdirSync(defaultAntigravityDir, { recursive: true });
		fs.writeFileSync(
			path.join(defaultAntigravityDir, "config.json"),
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "notify" }),
		);

		const customAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "custom-agent-migrate-"));
		directories.push(customAgentDir);
		process.env.PI_CODING_AGENT_DIR = customAgentDir;

		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "compact", ...defaultToolSettings });
		const targetFile = path.join(customAgentDir, "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(targetFile)).toBe(true);
		expect(fs.readFileSync(path.join(defaultAntigravityDir, "config.json"), "utf8")).toBe(
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "notify" }),
		);
		if (process.platform !== "win32") expect(fs.statSync(targetFile).mode & 0o777).toBe(0o600);
	});

	describe.each([
		["default Pi", "antigravity-acp-provider"],
		["legacy Gemini", "gemini-acp-provider"],
	])("migrating the %s configuration", (_name, provider) => {
		function migrationFrom(content: string) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "permission-migration-"));
			directories.push(root);
			vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
			process.env.PI_CODING_AGENT_DIR = path.join(root, "custom");
			const source = path.join(root, "home", ".pi", "agent", provider, "config.json");
			fs.mkdirSync(path.dirname(source), { recursive: true });
			fs.writeFileSync(source, content);
			return { source, target: resolveConfigPath() };
		}

		const settings = {
			runtimeUpdates: "manual", toolActivity: "full", orchestratorMode: "organic",
			nativeCliPath: "/opt/agy", readonly: true, contextWindow: 600_000, disabledTools: ["bash"],
		};

		it.each([
			["yolo", "default"],
			["auto_edit", "auto_edit"],
			["default", "default"],
		])("turns permissions %s into %s and keeps the other settings", (permissions, expected) => {
			const content = JSON.stringify({ permissions, ...settings });
			const { source, target } = migrationFrom(content);
			expect(loadConfig()).toMatchObject({ ...settings, permissions: expected });
			expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ ...settings, permissions: expected });
			expect(fs.readFileSync(source, "utf8")).toBe(content);
			expect(fs.readdirSync(path.dirname(target))).toEqual(["config.json"]);
			if (process.platform !== "win32") {
				expect(fs.statSync(target).mode & 0o777).toBe(0o600);
				expect(fs.statSync(path.dirname(target)).mode & 0o777).toBe(0o700);
			}
		});

		it.skipIf(process.platform === "win32").each(["symlink to the source", "symlink to another file", "regular file"])(
			"leaves a %s planted at the old pid-only temporary path untouched", (planted) => {
				const content = JSON.stringify({ permissions: "yolo", ...settings });
				const { source, target } = migrationFrom(content);
				const other = path.join(path.dirname(source), "other.txt");
				fs.writeFileSync(other, "untouched");
				fs.mkdirSync(path.dirname(target), { recursive: true });
				const temporary = `${target}.${process.pid}.tmp`;
				if (planted === "regular file") fs.writeFileSync(temporary, "planted", { mode: 0o644 });
				else fs.symlinkSync(planted === "symlink to the source" ? source : other, temporary);
				const plantedContent = fs.readFileSync(temporary, "utf8");

				expect(loadConfig()).toMatchObject({ ...settings, permissions: "default" });
				expect(fs.readFileSync(source, "utf8")).toBe(content);
				expect(fs.readFileSync(other, "utf8")).toBe("untouched");
				expect(fs.readFileSync(temporary, "utf8")).toBe(plantedContent);
				const stat = fs.lstatSync(target);
				expect(stat.isFile()).toBe(true);
				expect(stat.mode & 0o777).toBe(0o600);
				expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ ...settings, permissions: "default" });
				expect(fs.readdirSync(path.dirname(target)).sort()).toEqual(["config.json", path.basename(temporary)]);
			},
		);

		it("leaves no temporary file when the write fails", () => {
			const { target } = migrationFrom(JSON.stringify(settings));
			failWritesPartway();
			expect(loadConfig().permissions).toBe("default");
			expect(fs.readdirSync(path.dirname(target))).toEqual([]);
		});

		describe("without hard-link support", () => {
			const content = JSON.stringify({
				permissions: "yolo", readonly: true, disabledTools: ["run_command"], nativeCliPath: "/usr/local/bin/agy",
			});
			const unsupported = () => Object.assign(new Error("link unsupported"), { code: "EOPNOTSUPP" });

			it("still migrates the settings", () => {
				const { source, target } = migrationFrom(content);
				vi.spyOn(fs, "linkSync").mockImplementation(() => { throw unsupported(); });
				expect(loadConfig()).toMatchObject({ ...JSON.parse(content), permissions: "default" });
				expect(fs.readdirSync(path.dirname(target))).toEqual(["config.json"]);
				if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o600);
				expect(fs.readFileSync(source, "utf8")).toBe(content);
			});

			it("does not overwrite a target created concurrently", () => {
				const { target } = migrationFrom(content);
				const existing = JSON.stringify({ permissions: "auto_edit" });
				const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
					fs.writeFileSync(target, existing);
					throw unsupported();
				});
				expect(loadConfig().permissions).toBe("auto_edit");
				expect(link).toHaveBeenCalledOnce();
				expect(fs.readFileSync(target, "utf8")).toBe(existing);
				expect(fs.readdirSync(path.dirname(target))).toEqual(["config.json"]);
			});
		});

		it.each(['{"permissions":"yolo"', '["yolo"]', "null"])("does not migrate a corrupt source: %s", (content) => {
			const { source, target } = migrationFrom(content);
			expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings });
			expect(fs.existsSync(target)).toBe(false);
			expect(fs.readFileSync(source, "utf8")).toBe(content);
		});
	});

	it("does not overwrite an existing custom profile or copy saved sessions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-migration-"));
		directories.push(root);
		vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
		const source = path.join(root, "home", ".pi", "agent", "antigravity-acp-provider");
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(source, "config.json"), JSON.stringify({ permissions: "yolo", runtimeUpdates: "automatic" }));
		fs.writeFileSync(path.join(source, "sessions.json"), "[]");
		process.env.PI_CODING_AGENT_DIR = path.join(root, "custom");
		const target = resolveConfigPath();
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const existing = JSON.stringify({ permissions: "default", runtimeUpdates: "manual" });
		fs.writeFileSync(target, existing);
		expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "manual", toolActivity: "compact", ...defaultToolSettings });
		expect(fs.readFileSync(target, "utf8")).toBe(existing);
		// An explicit opt-in on the active profile stays effective.
		fs.writeFileSync(target, JSON.stringify({ permissions: "yolo" }));
		expect(loadConfig().permissions).toBe("yolo");
		// Deleting the profile's config must not inherit yolo from the default profile.
		fs.unlinkSync(target);
		expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings });
		expect(fs.existsSync(path.join(path.dirname(target), "sessions.json"))).toBe(false);
		expect(fs.existsSync(path.join(source, "sessions.json"))).toBe(true);
	});
});
