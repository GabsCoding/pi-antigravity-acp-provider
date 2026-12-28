import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	removeConversation,
	resolveAntigravityAcpDirectory,
	resolveAntigravityAcpLaunch,
} from "../src/acp/antigravity.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function root(): string {
	const value = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-auth-"));
	roots.push(value);
	return value;
}

describe("Antigravity auth health", () => {
	it("does not mistake settings alone for completed authentication", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "settings.json"), '{"auth":{"type":"oauth-personal"}}');
		expect(inspectAntigravityAuth(directory).status).toBe("configured-not-authenticated");
	});

	it("recognizes a present token file and clears it", () => {
		const directory = root();
		const settings = '{"auth":{"type":"oauth-personal"},"other":true}';
		fs.writeFileSync(path.join(directory, "settings.json"), settings);
		fs.writeFileSync(path.join(directory, "acp_token.json"), '{"refresh_token":"secret"}');
		expect(inspectAntigravityAuth(directory).status).toBe("oauth-present");
		clearAntigravityCredentials(directory);
		clearAntigravityCredentials(directory);
		expect(inspectAntigravityAuth(directory).status).toBe("configured-not-authenticated");
		expect(fs.readFileSync(path.join(directory, "settings.json"), "utf8")).toBe(settings);
	});

	it("detects an opaque, unreadable token file without opening it", () => {
		const directory = root();
		const tokenPath = path.join(directory, "acp_token.json");
		fs.writeFileSync(path.join(directory, "settings.json"), '{"auth":{"type":"oauth-personal"}}');
		fs.writeFileSync(tokenPath, "not-json");
		fs.chmodSync(tokenPath, 0o000);
		const read = vi.spyOn(fs, "readFileSync");
		const open = vi.spyOn(fs, "openSync");
		expect(inspectAntigravityAuth(directory, {})).toEqual({
			status: "oauth-present",
			authType: "oauth-personal",
			tokenFile: true,
			settingsFile: true,
		});
		expect(read.mock.calls.map(([file]) => file)).toEqual([path.join(directory, "settings.json")]);
		expect(open).not.toHaveBeenCalled();
	});

	it.each([
		["empty file", (tokenPath: string) => fs.writeFileSync(tokenPath, "")],
		["directory", (tokenPath: string) => fs.mkdirSync(tokenPath)],
	])("does not treat a token path that is an %s as present", (_kind, create) => {
		const directory = root();
		create(path.join(directory, "acp_token.json"));
		expect(inspectAntigravityAuth(directory, {})).toEqual({
			status: "missing",
			tokenFile: false,
			settingsFile: false,
		});
		fs.writeFileSync(path.join(directory, "settings.json"), '{"auth":{"type":"oauth-personal"}}');
		expect(inspectAntigravityAuth(directory, {})).toMatchObject({
			status: "configured-not-authenticated",
			tokenFile: false,
		});
	});

	it("reports malformed settings as corrupt", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "settings.json"), "not-json");
		expect(inspectAntigravityAuth(directory, {}).status).toBe("corrupt");
	});

	it("follows an explicit GEMINI_HOME to the relocated token", () => {
		const home = root();
		const acp = path.join(home, "antigravity-acp");
		fs.mkdirSync(acp, { recursive: true });
		fs.writeFileSync(path.join(acp, "acp_token.json"), '{"refresh_token":"secret"}');
		const previous = process.env.GEMINI_HOME;
		process.env.GEMINI_HOME = home;
		try {
			expect(resolveAntigravityAcpDirectory()).toBe(acp);
			expect(inspectAntigravityAuth().status).toBe("oauth-present");
		} finally {
			if (previous === undefined) delete process.env.GEMINI_HOME;
			else process.env.GEMINI_HOME = previous;
		}
	});

	it("ignores an empty GEMINI_HOME and keeps the default home", () => {
		const previous = process.env.GEMINI_HOME;
		process.env.GEMINI_HOME = "  ";
		try {
			expect(resolveAntigravityAcpDirectory()).toBe(
				path.join(os.homedir(), ".gemini", "antigravity-acp"),
			);
		} finally {
			if (previous === undefined) delete process.env.GEMINI_HOME;
			else process.env.GEMINI_HOME = previous;
		}
	});

	it("resolves the store from the environment it is given", () => {
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home" })).toBe(
			path.join("/child/home", ".gemini", "antigravity-acp"),
		);
		expect(resolveAntigravityAcpDirectory({ HOME: "/child/home", GEMINI_HOME: "/child/workspace" })).toBe(
			path.join("/child/workspace", "antigravity-acp"),
		);
	});

	it("reads the API key from the inspected environment only", () => {
		const directory = root();
		fs.writeFileSync(path.join(directory, "acp_token.json"), '{"refresh_token":"secret"}');
		expect(inspectAntigravityAuth(directory, { GEMINI_API_KEY: "child-key" }).status).toBe("api-key-env");
		expect(inspectAntigravityAuth(directory, {}).status).toBe("oauth-present");
	});
});

describe("resolveAntigravityAcpLaunch", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
	});

	function stubPlatform(value: NodeJS.Platform): void {
		Object.defineProperty(process, "platform", { ...platform, value });
	}

	function makeExecutable(directory: string, name = "agy_acp_server.par", content = "#!/bin/sh\n"): string {
		fs.mkdirSync(directory, { recursive: true });
		const file = path.join(directory, name);
		fs.writeFileSync(file, content);
		fs.chmodSync(file, 0o755);
		return file;
	}

	it("ignores relative PATH entries when resolving the standalone server", () => {
		const bin = root();
		makeExecutable(bin);
		const relative = path.relative(process.cwd(), bin);
		vi.spyOn(os, "homedir").mockReturnValue(root());
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", relative);
		expect(() => resolveAntigravityAcpLaunch()).toThrow("Google Antigravity ACP server is not installed");
	});

	it("resolves the standalone server from an absolute PATH entry", () => {
		const bin = path.join(root(), "bin");
		const file = makeExecutable(bin);
		vi.spyOn(os, "homedir").mockReturnValue(root());
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", bin);
		expect(resolveAntigravityAcpLaunch()).toEqual({ command: file, args: [], source: "path" });
	});

	it("resolves the Windows executable from an absolute PATH entry only", () => {
		stubPlatform("win32");
		const bin = root();
		const file = makeExecutable(bin, "agy_acp_server.exe", "MZ");
		vi.spyOn(os, "homedir").mockReturnValue(root());
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", bin);
		expect(resolveAntigravityAcpLaunch()).toEqual({ command: file, args: [], source: "path" });
		vi.stubEnv("PATH", path.relative(process.cwd(), bin));
		expect(() => resolveAntigravityAcpLaunch()).toThrow("Google Antigravity ACP server is not installed");
	});

	it("resolves the Windows executable from the user bin directory", () => {
		stubPlatform("win32");
		const home = root();
		const file = makeExecutable(path.join(home, ".local", "bin"), "agy_acp_server.exe", "MZ");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", "");
		expect(resolveAntigravityAcpLaunch()).toEqual({ command: file, args: [], source: "user-bin" });
	});

	it.each([
		["native payload", "\x7fELF", ["--uid="]],
		["script wrapper", "#!/bin/sh\n", []],
	])("normalizes a Linux user-bin %s", (_kind, content, args) => {
		stubPlatform("linux");
		const home = root();
		const file = makeExecutable(path.join(home, ".local", "bin"), "agy_acp_server.par", content);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", "");
		expect(resolveAntigravityAcpLaunch()).toEqual({ command: file, args, source: "user-bin" });
	});
});

describe("removeConversation", () => {
	const sid = "0f8fad5b-d9cb-469f-a165-70867728950e";
	function conversations(names: string[]) {
		const directory = root();
		const dir = path.join(directory, "conversations");
		fs.mkdirSync(dir);
		for (const name of names) fs.writeFileSync(path.join(dir, name), "");
		return { directory, files: () => fs.readdirSync(dir).sort() };
	}

	it("removes exactly the four files of a UUID session", () => {
		const store = conversations([".db", ".db-shm", ".db-wal", ".meta", "-other.db"].map((suffix) => sid + suffix));
		removeConversation(sid, store.directory);
		expect(store.files()).toEqual([`${sid}-other.db`]);
	});

	it.each(["../x", "", `${sid.toUpperCase()}/x`, `../${sid}`])("ignores a session id that is not a UUID: %j", (id) => {
		const store = conversations([`${sid}.db`, "x.db"]);
		removeConversation(id, store.directory);
		expect(store.files()).toEqual([`${sid}.db`, "x.db"]);
	});

	it("skips a session path that is a directory without throwing", () => {
		const store = conversations([`${sid}.meta`]);
		fs.mkdirSync(path.join(store.directory, "conversations", `${sid}.db`));
		expect(() => removeConversation(sid, store.directory)).not.toThrow();
		expect(store.files()).toEqual([`${sid}.db`]);
	});
});
