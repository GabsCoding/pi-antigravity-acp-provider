import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	applyCredentialStorageEnvironment,
	describeCredentialStorage,
	FORCE_FILE_STORAGE_ENV,
	KEYCHAIN_ACCOUNT,
	KEYCHAIN_SERVICE,
	resolveCredentialStorageDecision,
} from "../src/acp/credential-storage.js";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-storage-"));
	roots.push(root);
	return root;
}

function tokenPathWith(content: string | undefined): string {
	const tokenPath = path.join(temporaryRoot(), "acp_token.json");
	if (content !== undefined) fs.writeFileSync(tokenPath, content);
	return tokenPath;
}

/** A relocated store home (`GEMINI_HOME` or `HOME`) with the server's token. */
function homeWithToken(): string {
	const home = temporaryRoot();
	const directory = path.join(home, "antigravity-acp");
	fs.mkdirSync(directory, { recursive: true });
	fs.writeFileSync(path.join(directory, "acp_token.json"), opaqueToken);
	return home;
}

const opaqueToken = "opaque-fixture";

describe("macOS credential storage selection", () => {
	it("pins the server to the secure file when the keychain entry is absent", () => {
		const lookup = vi.fn(() => false);
		const decision = resolveCredentialStorageDecision({
			env: {},
			platform: "darwin",
			tokenPath: tokenPathWith(opaqueToken),
			keychainEntry: lookup,
		});
		expect(decision.env).toEqual({ [FORCE_FILE_STORAGE_ENV]: "1" });
		expect(decision.reason).toBe("missing-keychain-entry");
		expect(lookup).toHaveBeenCalledWith(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
	});

	it("pins an unreadable token file without reading its contents", () => {
		const tokenPath = tokenPathWith(opaqueToken);
		fs.chmodSync(tokenPath, 0o000);
		const read = vi.spyOn(fs, "readFileSync");
		const open = vi.spyOn(fs, "openSync");
		const decision = resolveCredentialStorageDecision({
			env: {},
			platform: "darwin",
			tokenPath,
			keychainEntry: () => false,
		});
		expect(decision).toEqual({
			env: { [FORCE_FILE_STORAGE_ENV]: "1" },
			reason: "missing-keychain-entry",
		});
		expect(read).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
	});

	it("leaves a populated keychain authoritative", () => {
		const decision = resolveCredentialStorageDecision({
			env: {},
			platform: "darwin",
			tokenPath: tokenPathWith(opaqueToken),
			keychainEntry: () => true,
		});
		expect(decision.env).toEqual({});
		expect(decision.reason).toBe("keychain-entry-present");
	});

	it("never probes the keychain without a non-empty token file", () => {
		for (const content of [undefined, ""]) {
			const lookup = vi.fn(() => false);
			const options = {
				env: {},
				platform: "darwin" as const,
				tokenPath: tokenPathWith(content),
				keychainEntry: lookup,
			};
			expect(resolveCredentialStorageDecision(options)).toEqual({ env: {}, reason: "no-token-file" });
			expect(describeCredentialStorage(options)).toBe("server default (expected: no non-empty token file present)");
			expect(lookup).not.toHaveBeenCalled();
		}
	});

	const noTokenFile = ["no-token-file", "server default (expected: no non-empty token file present)"];
	const nonOauthAuth = ["non-oauth-auth", "server default (expected: OAuth token file is not active for this profile)"];
	const configured = JSON.stringify({ auth: { type: "oauth-personal" } });

	it.each([
		{ name: "configured settings without a token file", settings: configured, expected: noTokenFile },
		{ name: "corrupt settings without a token file", settings: "{", expected: noTokenFile },
		{ name: "corrupt settings with a token file", settings: "{", token: opaqueToken, expected: nonOauthAuth },
		{ name: "an API key without a token file", apiKey: "key", expected: noTokenFile },
		{ name: "an API key with a token file", apiKey: "key", token: opaqueToken, expected: nonOauthAuth },
	])("reports the token file accurately for $name", ({ settings, token, apiKey, expected: [reason, description] }) => {
		const tokenPath = tokenPathWith(token);
		if (settings !== undefined) fs.writeFileSync(path.join(path.dirname(tokenPath), "settings.json"), settings);
		const lookup = vi.fn(() => false);
		const options = {
			env: apiKey ? { GEMINI_API_KEY: apiKey } : {},
			platform: "darwin" as const,
			tokenPath,
			keychainEntry: lookup,
		};
		expect(resolveCredentialStorageDecision(options)).toEqual({ env: {}, reason });
		expect(describeCredentialStorage(options)).toBe(description);
		expect(lookup).not.toHaveBeenCalled();
	});

	it("keeps the platform default outside macOS", () => {
		const lookup = vi.fn(() => false);
		const decision = resolveCredentialStorageDecision({
			env: {},
			platform: "linux",
			tokenPath: tokenPathWith(opaqueToken),
			keychainEntry: lookup,
		});
		expect(decision).toEqual({ env: {}, reason: "not-darwin" });
		expect(lookup).not.toHaveBeenCalled();
	});

	it("honors an explicit user override", () => {
		const lookup = vi.fn(() => false);
		for (const value of ["1", "true"]) {
			const decision = resolveCredentialStorageDecision({
				env: { [FORCE_FILE_STORAGE_ENV]: value },
				platform: "darwin",
				tokenPath: tokenPathWith(opaqueToken),
				keychainEntry: lookup,
			});
			expect(decision).toEqual({ env: {}, reason: "explicit-override" });
		}
		expect(lookup).not.toHaveBeenCalled();
	});

	it("applies the decision without mutating the inherited environment", () => {
		const source: NodeJS.ProcessEnv = { TERM: "xterm-256color", PATH: "/usr/bin" };
		const result = applyCredentialStorageEnvironment(source, {
			platform: "darwin",
			tokenPath: tokenPathWith(opaqueToken),
			keychainEntry: () => false,
		});
		expect(result[FORCE_FILE_STORAGE_ENV]).toBe("1");
		expect(result.PATH).toBe("/usr/bin");
		expect(result.TERM).toBe("xterm-256color");
		expect(source[FORCE_FILE_STORAGE_ENV]).toBeUndefined();
	});
});

describe("child environment resolution", () => {
	// The child runs with its own HOME/GEMINI_HOME/API key, which can differ
	// from the parent's. The decision must inspect the environment the child
	// actually gets, not the launching process's own.

	it("pins the child when only the child's GEMINI_HOME holds the token", () => {
		vi.stubEnv("GEMINI_HOME", temporaryRoot());
		const decision = resolveCredentialStorageDecision({
			env: { GEMINI_HOME: homeWithToken() },
			platform: "darwin",
			keychainEntry: () => false,
		});
		expect(decision.reason).toBe("missing-keychain-entry");
		expect(decision.env).toEqual({ [FORCE_FILE_STORAGE_ENV]: "1" });
	});

	it("leaves the child on the server default when only the parent holds the token", () => {
		vi.stubEnv("GEMINI_HOME", homeWithToken());
		const lookup = vi.fn(() => false);
		const decision = resolveCredentialStorageDecision({
			env: { GEMINI_HOME: temporaryRoot() },
			platform: "darwin",
			keychainEntry: lookup,
		});
		expect(decision).toEqual({ env: {}, reason: "no-token-file" });
		expect(lookup).not.toHaveBeenCalled();
	});

	it("ignores a parent-only API key when the child has a token file", () => {
		vi.stubEnv("GEMINI_HOME", temporaryRoot());
		vi.stubEnv("GEMINI_API_KEY", "parent-key");
		const decision = resolveCredentialStorageDecision({
			env: { GEMINI_HOME: homeWithToken() },
			platform: "darwin",
			keychainEntry: () => false,
		});
		expect(decision.reason).toBe("missing-keychain-entry");
	});

	it("keeps the server default when the child authenticates with its own API key", () => {
		const lookup = vi.fn(() => false);
		const options = {
			env: { GEMINI_HOME: homeWithToken(), GEMINI_API_KEY: "child-key" },
			platform: "darwin" as const,
			keychainEntry: lookup,
		};
		expect(resolveCredentialStorageDecision(options)).toEqual({ env: {}, reason: "non-oauth-auth" });
		expect(describeCredentialStorage(options)).toBe("server default (expected: OAuth token file is not active for this profile)");
		expect(lookup).not.toHaveBeenCalled();
	});

	it("resolves the child's default store from the child HOME", () => {
		vi.stubEnv("HOME", temporaryRoot());
		const childHome = temporaryRoot();
		const store = path.join(childHome, ".gemini", "antigravity-acp");
		fs.mkdirSync(store, { recursive: true });
		fs.writeFileSync(path.join(store, "acp_token.json"), opaqueToken);
		const decision = resolveCredentialStorageDecision({
			env: { HOME: childHome },
			platform: "darwin",
			keychainEntry: () => false,
		});
		expect(decision.reason).toBe("missing-keychain-entry");
	});
});
