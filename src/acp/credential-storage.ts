import { execFileSync } from "node:child_process";
import path from "node:path";

import { resolveConfigRoot } from "../config.js";
import { inspectAntigravityAuth, resolveAntigravityAcpDirectory } from "./antigravity.js";

/** Selects the Antigravity ACP server's secure-file credential backend
 * (`credential_store.py`: `AGY_ACP_FORCE_FILE_STORAGE`). */
export const FORCE_FILE_STORAGE_ENV = "AGY_ACP_FORCE_FILE_STORAGE";

/** macOS keychain coordinates of the server's consumer (CCPA) credential:
 * `credential_store.KEYCHAIN_SERVICE` and the consumer `_KEYCHAIN_ACCOUNT`. */
export const KEYCHAIN_SERVICE = "gemini";
export const KEYCHAIN_ACCOUNT = "antigravity-acp";

export function fileBackedAcpEnvironment(home: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return {
		...env,
		GEMINI_HOME: home,
		// The upstream keychain entry does not follow GEMINI_HOME.
		[FORCE_FILE_STORAGE_ENV]: "1",
	};
}

export function providerAcpEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return fileBackedAcpEnvironment(path.resolve(resolveConfigRoot(), "gemini"), env);
}

export function providerAcpDirectory(): string {
	return resolveAntigravityAcpDirectory(providerAcpEnvironment());
}

const SECURITY_CLI = "/usr/bin/security";
const KEYCHAIN_LOOKUP_TIMEOUT_MS = 3_000;

export type CredentialStorageReason =
	| "explicit-override"
	| "not-darwin"
	| "no-token-file"
	| "non-oauth-auth"
	| "keychain-entry-present"
	| "missing-keychain-entry";

export interface CredentialStorageDecision {
	/** Child environment entries to apply; empty when the server default is safe. */
	env: Record<string, string>;
	reason: CredentialStorageReason;
}

export interface CredentialStorageOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	tokenPath?: string;
	/** Injectable keychain probe for tests; returns whether the entry exists. */
	keychainEntry?: (service: string, account: string) => boolean;
}

function defaultKeychainLookup(service: string, account: string): boolean {
	try {
		execFileSync(SECURITY_CLI, ["find-generic-password", "-s", service, "-a", account], {
			timeout: KEYCHAIN_LOOKUP_TIMEOUT_MS,
			stdio: "ignore",
		});
		return true;
	} catch {
		// Absent, locked, or denied: treat the entry as unavailable.
		return false;
	}
}

/** The server prefers the login keychain on macOS and falls back to the secure
 * file only when that keychain is unusable. A token file that the
 * keychain does not mirror is therefore invisible to the server: every new
 * server process reports "Credentials missing or invalid", runs interactive
 * Google consent, and can exceed the session-setup deadline. Pin the server to
 * the backend this provider inspects only in that specific mismatch.
 *
 * `options.env` is the environment of the child the decision applies to, which
 * can differ from this process's; the store location and API key come from it.
 * The token file is only checked for presence (a non-empty regular file, via
 * filesystem metadata); its contents are never read. */
export function resolveCredentialStorageDecision(
	options: CredentialStorageOptions = {},
): CredentialStorageDecision {
	const env = options.env ?? process.env;
	if (env[FORCE_FILE_STORAGE_ENV]?.trim()) return { env: {}, reason: "explicit-override" };

	const platform = options.platform ?? process.platform;
	if (platform !== "darwin") return { env: {}, reason: "not-darwin" };

	const tokenPath = options.tokenPath ?? path.join(resolveAntigravityAcpDirectory(env), "acp_token.json");
	const auth = inspectAntigravityAuth(path.dirname(tokenPath), env);
	if (auth.status !== "oauth-present") {
		return { env: {}, reason: auth.tokenFile ? "non-oauth-auth" : "no-token-file" };
	}

	const lookup = options.keychainEntry ?? defaultKeychainLookup;
	if (lookup(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)) return { env: {}, reason: "keychain-entry-present" };

	return {
		env: { [FORCE_FILE_STORAGE_ENV]: "1" },
		reason: "missing-keychain-entry",
	};
}

/** Applies the decision without mutating `baseEnv`, mirroring the other
 * child-only environment adapters. `baseEnv` is the environment the child
 * receives, so the decision inspects that same environment. */
export function applyCredentialStorageEnvironment(
	baseEnv: NodeJS.ProcessEnv = process.env,
	options: Omit<CredentialStorageOptions, "env"> = {},
): NodeJS.ProcessEnv {
	const decision = resolveCredentialStorageDecision({ ...options, env: baseEnv });
	return { ...baseEnv, ...decision.env };
}

/** Describes the backend the next child process is expected to use, for
 * `doctor`/`status` diagnostics. This is a preflight selection inferred from
 * the inspected store, not the backend of a running process: the server's own
 * functional keychain probe can still fall back to the file store. */
export function describeCredentialStorage(options: CredentialStorageOptions = {}): string {
	const decision = resolveCredentialStorageDecision(options);
	switch (decision.reason) {
		case "missing-keychain-entry":
			return `secure file (expected: keychain entry ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT} is absent, so spawned server processes are pinned with ${FORCE_FILE_STORAGE_ENV}=1)`;
		case "keychain-entry-present":
			return `macOS keychain (expected: keychain entry ${KEYCHAIN_SERVICE}/${KEYCHAIN_ACCOUNT} is present)`;
		case "explicit-override":
			return `${FORCE_FILE_STORAGE_ENV} set by the user`;
		case "no-token-file":
			return "server default (expected: no non-empty token file present)";
		case "non-oauth-auth":
			return "server default (expected: OAuth token file is not active for this profile)";
		default:
			return "server default (secure file)";
	}
}
