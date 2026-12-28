import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nativeProfile, type PermissionMode } from "../config.js";
import { AntigravityAcpError } from "./errors.js";

export function nativeAgySupportsMcpHttp(advertised: boolean | undefined): boolean {
	// agy 1.5.25 accepts HTTP MCP without advertising it. An explicit false still opts out.
	return advertised === undefined || advertised === true;
}

export function nativeAgyPermissionPolicy(mode: PermissionMode): { acpPolicy: PermissionMode; skipPermissions: boolean } {
	// The launch flag bypasses approval independently of the ACP mode. ACP "auto" still asks.
	return mode === "yolo" ? { acpPolicy: "default", skipPermissions: true } : { acpPolicy: mode, skipPermissions: false };
}

export function provisionProfile(dir: string, appDataDir: string, mode: PermissionMode): void {
	if (!/^[a-zA-Z0-9_-]+$/.test(appDataDir)) throw new Error("Invalid managed AGY_ACP_APP_DATA_DIR");
	const folder = path.join(dir, appDataDir);
	for (const target of [dir, folder]) {
		fs.mkdirSync(target, { recursive: true, mode: 0o700 });
		if (!fs.lstatSync(target).isDirectory()) throw new Error("Expected a private profile directory");
		fs.chmodSync(target, 0o700);
	}
	const permissions = {
		deny: ["write_file(*)", "command(*)"],
		allow: mode === "yolo"
			? ["mcp(pi-bridge/*)", "mcp(pi-ext/*)"]
			: ["mcp(pi-bridge/*)"],
	};
	const temp = path.join(folder, randomUUID());
	fs.writeFileSync(temp, JSON.stringify({ permissions }), { mode: 0o600, flag: "wx" });
	fs.renameSync(temp, path.join(folder, "settings.json"));
}

export function resolveNativeAgy(pathSetting: string, mode: PermissionMode = "default", profile = nativeProfile()): { command: string; args: string[] } {
	const command = pathSetting.trim();
	try {
		if (!path.isAbsolute(command) || !fs.statSync(command).isFile()) throw new Error();
		fs.accessSync(command, fs.constants.X_OK);
	} catch {
		throw new AntigravityAcpError(
			"spawn",
			"AGY_ACP_CLI must be the absolute path to an executable agy CLI. Set AGY_ACP_CLI to an empty string to use the standalone ACP server.",
		);
	}
	const args = ["acp"];
	if (profile.dir) {
		if (profile.provision) provisionProfile(profile.dir, profile.appDataDir, mode);
		args.push("--gemini-dir", profile.dir, "--app-data-dir", profile.appDataDir);
	}
	if (!profile.forbidSkipPermissions && nativeAgyPermissionPolicy(mode).skipPermissions) args.push("--dangerously-skip-permissions");
	return { command, args };
}

export const NATIVE_PROVIDER_ID = "antigravity-acp-cli";
export const NATIVE_AUTH_GUIDANCE = "Native agy ACP uses the CLI's own authentication. Sign in or switch accounts in agy, then restart Pi.";
