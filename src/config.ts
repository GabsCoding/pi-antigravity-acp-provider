import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS } from "./models.js";
import { withPrivateTempFile } from "./private-temp-file.js";

export type PermissionMode = "default" | "auto_edit" | "yolo";
export type RuntimeUpdateMode = "automatic" | "notify" | "manual";
export type ToolActivityMode = "off" | "compact" | "full";
export type OrchestratorMode = "default" | "auto" | "organic" | "full-delegation";

const FULL_DELEGATION_MARKER = "You are a COORDINATOR in full delegation mode:";
const ORGANIC_MARKER = "You are a COORDINATOR who executes understood work inline.";

export interface AntigravityAcpConfig {
	permissions: PermissionMode;
	runtimeUpdates: RuntimeUpdateMode;
	toolActivity: ToolActivityMode;
	contextWindow?: number;
	nativeWorkflows: boolean;
	/** Refuse mutating delegation: every `ask_antigravity` run goes out sandboxed and in plan mode. */
	readonly?: boolean;
	orchestratorMode?: OrchestratorMode;
	nativeCliPath?: string;
	enabledTools?: string[];
	disabledTools: string[];
}

export function resolvePiAgentDir(): string {
	const custom = process.env.PI_CODING_AGENT_DIR?.trim();
	if (custom) {
		return custom === "~" || custom.startsWith("~/")
			? path.join(os.homedir(), custom.slice(1))
			: custom;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

export function resolveConfigRoot(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider");
}

// agy writes files (skills/system/…) into the cwd of a session. Sessions that only read
// models, quota or auth use this folder, so they do not write into the user's workspace.
export function resolveUtilityCwd(): string {
	const dir = path.join(resolveConfigRoot(), "utility-cwd");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

export function resolveConfigPath(): string {
	return path.join(resolveConfigRoot(), "config.json");
}

export function resolveDefaultPiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "antigravity-acp-provider", "config.json");
}

export function resolveLegacyGeminiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "gemini-acp-provider", "config.json");
}

export const DEFAULT_CONFIG_PATH = resolveDefaultPiConfigPath();
export const LEGACY_GEMINI_CONFIG_PATH = resolveLegacyGeminiConfigPath();

type ConfigFileState =
	| { status: "missing" }
	| { status: "ok"; value: Record<string, unknown> }
	| { status: "corrupt"; reason: string };

/** Single classification of the config file, shared by the load (fail closed) and save (refuse to overwrite) paths. */
function inspectConfigFile(file: string): ConfigFileState {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return { status: "missing" };
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return { status: "corrupt", reason: `file is unreadable${code ? ` (${code})` : ""}` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { status: "corrupt", reason: "invalid JSON" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { status: "corrupt", reason: "expected a JSON object" };
	}
	return { status: "ok", value: parsed as Record<string, unknown> };
}

function isMissingFileError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Policy for a config file that exists but cannot be read or parsed. It is deliberately stricter
 * than the missing-file defaults in `loadConfig` (no `readonly` or `orchestratorMode`): a missing
 * file means the user set no policy, while a corrupt one may have held restrictions we can no longer
 * see. Both use `permissions: "default"`; `"yolo"` always requires explicit user consent. Do not
 * align the other values with the missing-file defaults; that would let a damaged file silently
 * drop those restrictions.
 */
function failClosedConfig(): AntigravityAcpConfig {
	return {
		permissions: "default",
		runtimeUpdates: "automatic",
		toolActivity: "compact",
		nativeWorkflows: false,
		readonly: true,
		orchestratorMode: "full-delegation",
		disabledTools: [],
	};
}

export function loadConfig(file = resolveConfigPath()): AntigravityAcpConfig {
	if (file === resolveConfigPath()) migrateConfig(file);
	const state = inspectConfigFile(file);
	if (state.status === "corrupt") return failClosedConfig();
	const parsed = state.status === "ok" ? state.value : {};
	const contextWindow = parsed.contextWindow;
	if (contextWindow !== undefined && (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) ||
		contextWindow <= MAX_OUTPUT_TOKENS || contextWindow > MAX_CONTEXT_WINDOW)) {
		throw new Error(`Invalid contextWindow in ${file}: expected an integer from ${MAX_OUTPUT_TOKENS + 1} to ${MAX_CONTEXT_WINDOW}.`);
	}
	return {
		// "default" is the initial default; "yolo" requires explicit user consent, so a missing or
		// invalid value never escalates.
		permissions: isPermissionMode(parsed.permissions) ? parsed.permissions : "default",
		runtimeUpdates: isRuntimeUpdateMode(parsed.runtimeUpdates) ? parsed.runtimeUpdates : "automatic",
		toolActivity: isToolActivityMode(parsed.toolActivity) ? parsed.toolActivity : "compact",
		...(contextWindow === undefined ? {} : { contextWindow }),
		nativeWorkflows: parsed.nativeWorkflows === true,
		...(parsed.readonly === true ? { readonly: true as const } : {}),
		...(isOrchestratorMode(parsed.orchestratorMode) ? { orchestratorMode: parsed.orchestratorMode } : {}),
		...(typeof parsed.nativeCliPath === "string" && parsed.nativeCliPath.trim().length > 0
			? { nativeCliPath: parsed.nativeCliPath.trim() }
			: {}),
		...(Array.isArray(parsed.enabledTools) ? { enabledTools: parseToolNames(parsed.enabledTools) } : {}),
		disabledTools: parseToolNames(parsed.disabledTools),
	};
}

function parseToolNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((entry): entry is string => typeof entry === "string").map((name) => name.trim()).filter(Boolean))];
}

export function savePermissionMode(mode: PermissionMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), permissions: mode }, file);
}

export function saveRuntimeUpdateMode(mode: RuntimeUpdateMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), runtimeUpdates: mode }, file);
}

export function saveToolActivityMode(mode: ToolActivityMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), toolActivity: mode }, file);
}

export function saveReadonly(enabled: boolean, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), readonly: enabled }, file);
}

export function saveOrchestratorMode(mode: OrchestratorMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), orchestratorMode: mode }, file);
}

export type RuntimeSelection =
	| { kind: "native"; cliPath: string }
	| { kind: "standalone" }
	| { kind: "none" };

/**
 * Which runtime to use. An explicit `AGY_ACP_CLI` or `nativeCliPath` is returned unchecked so an
 * invalid one fails instead of silently selecting another runtime. The standalone runtime is used only
 * by explicit choice: an empty `AGY_ACP_CLI` or a non-empty `AGY_ACP_BIN`. An installed one is no choice.
 */
export function resolveRuntimeSelection(
	file = resolveConfigPath(),
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): RuntimeSelection {
	if (env.AGY_ACP_CLI !== undefined) {
		return env.AGY_ACP_CLI === "" ? { kind: "standalone" } : { kind: "native", cliPath: env.AGY_ACP_CLI };
	}
	const configured = loadConfig(file).nativeCliPath;
	if (configured !== undefined) return { kind: "native", cliPath: configured };
	// An explicit standalone binary must not be shadowed by an `agy` that happens to be on PATH.
	if (env.AGY_ACP_BIN?.trim()) return { kind: "standalone" };
	const discovered = findAgyOnPath(env.PATH, platform);
	return discovered === undefined ? { kind: "none" } : { kind: "native", cliPath: discovered };
}

function findAgyOnPath(searchPath: string | undefined, platform: NodeJS.Platform): string | undefined {
	const windows = platform === "win32";
	const paths = windows ? path.win32 : path.posix;
	// The CLI is spawned without a shell, which cannot run .cmd or .bat shims.
	const names = windows ? ["agy.exe", "agy.com"] : ["agy"];
	for (const directory of (searchPath ?? "").split(paths.delimiter)) {
		// Empty and relative entries would resolve against the workspace and could run its files.
		if (!paths.isAbsolute(directory)) continue;
		// path.join would collapse `..` lexically, which differs from the filesystem after a symlink.
		const hasTrailingSeparator = directory.endsWith("/") || (windows && directory.endsWith("\\"));
		const prefix = hasTrailingSeparator ? directory : `${directory}${paths.sep}`;
		for (const name of names) {
			const candidate = `${prefix}${name}`;
			try {
				if (!fs.statSync(candidate).isFile()) continue;
				if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			} catch {
				// Missing or not executable; keep searching.
			}
		}
	}
	return undefined;
}

function assertExistingConfigWritable(file: string): void {
	const state = inspectConfigFile(file);
	if (state.status === "corrupt") {
		throw new Error(`Refusing to overwrite corrupt config file ${file}: ${state.reason}.`);
	}
}

function writeConfig(config: AntigravityAcpConfig, file: string): void {
	assertExistingConfigWritable(file);
	const directory = path.dirname(file);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	withPrivateTempFile(file, `${JSON.stringify(config, null, 2)}\n`, (temporary) => fs.renameSync(temporary, file));
}

function migrateConfig(targetFile = resolveConfigPath()): void {
	if (fs.existsSync(targetFile)) return;

	const defaultPiConfig = resolveDefaultPiConfigPath();
	if (targetFile !== defaultPiConfig && fs.existsSync(defaultPiConfig)) {
		migrateConfigFile(defaultPiConfig, targetFile);
		return;
	}

	const legacyGeminiConfig = resolveLegacyGeminiConfigPath();
	if (fs.existsSync(legacyGeminiConfig)) {
		migrateConfigFile(legacyGeminiConfig, targetFile);
		return;
	}
}

/** Copies a valid config to a profile that has none. "yolo" is consent for the source profile only, so it is not inherited. */
function migrateConfigFile(source: string, destination: string): void {
	const state = inspectConfigFile(source);
	if (state.status !== "ok") return;
	const config = state.value.permissions === "yolo" ? { ...state.value, permissions: "default" } : state.value;
	const contents = `${JSON.stringify(config, null, 2)}\n`;
	try {
		fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
		withPrivateTempFile(destination, contents, (temporary) => {
			try {
				// Unlike a rename, a link fails if another process created the destination meanwhile.
				fs.linkSync(temporary, destination);
			} catch (error) {
				if (!isHardLinkUnsupportedError(error)) throw error;
				fs.writeFileSync(destination, contents, { mode: 0o600, flag: "wx" });
			}
		});
	} catch {
		// Migration is best-effort; defaults remain available.
	}
}

/** Filesystems such as exFAT have no hard links; the code they report depends on the platform. */
function isHardLinkUnsupportedError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code !== undefined && ["EPERM", "EOPNOTSUPP", "ENOTSUP", "EXDEV", "ENOSYS"].includes(code);
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "default" || value === "auto_edit" || value === "yolo";
}

export function isRuntimeUpdateMode(value: unknown): value is RuntimeUpdateMode {
	return value === "automatic" || value === "notify" || value === "manual";
}

export function isToolActivityMode(value: unknown): value is ToolActivityMode {
	return value === "off" || value === "compact" || value === "full";
}

export function isOrchestratorMode(value: unknown): value is OrchestratorMode {
	return value === "default" || value === "auto" || value === "organic" || value === "full-delegation";
}

/** Selector labels; the first word of each is its `permissionModeLabel`. */
export const PERMISSION_MODE_CHOICES = [
	"default — ask before sensitive operations (default)",
	"auto-edit — allow edits automatically; commands may ask",
	"yolo — allow commands and edits automatically (explicit opt-in)",
];

export function permissionModeLabel(mode: PermissionMode): string {
	if (mode === "auto_edit") return "auto-edit";
	return mode;
}

type ResolvedOrchestratorMode = "default" | "organic" | "full-delegation";

export function resolveAutoOrchestratorMode(instructions?: string): ResolvedOrchestratorMode {
	const envMode = process.env.GENTLE_PI_ORCHESTRATOR_MODE?.trim();
	if (envMode === "full-delegation" || envMode === "organic") return envMode;
	if (instructions !== undefined) {
		const hasFullDelegation = instructions.includes(FULL_DELEGATION_MARKER);
		const hasOrganic = instructions.includes(ORGANIC_MARKER);
		if (hasFullDelegation && !hasOrganic) return "full-delegation";
		if (hasOrganic && !hasFullDelegation) return "organic";
	}
	const configHome = process.env.GENTLE_PI_CONFIG_HOME?.trim()
		|| process.env.GENTLE_SHELL_CONFIG_HOME?.trim()
		|| path.join(path.dirname(resolvePiAgentDir()), "gentle-ai");
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(configHome, "profiles.json"), "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const record = parsed as Record<string, unknown>;
			const active = record.active;
			const workflow = record.workflow;
			if (typeof active === "string" && workflow && typeof workflow === "object" && !Array.isArray(workflow) &&
				Object.hasOwn(workflow, active)) {
				const profile = (workflow as Record<string, unknown>)[active];
				if (profile && typeof profile === "object" && !Array.isArray(profile) &&
					Object.hasOwn(profile, "orchestratorMode")) {
					const mode = (profile as Record<string, unknown>).orchestratorMode;
					if (mode === "full-delegation" || mode === "organic") return mode;
				}
			}
		}
	} catch {
		// Missing or malformed profiles.json falls back to the default mode.
	}
	return "default";
}

function resolveRequestedOrchestratorMode(
	envRequested: string | undefined,
	persisted: OrchestratorMode | undefined,
	instructions?: string,
): ResolvedOrchestratorMode {
	if (envRequested === "full-delegation" || envRequested === "organic" || envRequested === "default") return envRequested;
	if (envRequested === "auto") return resolveAutoOrchestratorMode(instructions);
	if (persisted === "full-delegation" || persisted === "organic" || persisted === "default") return persisted;
	if (persisted === "auto") return resolveAutoOrchestratorMode(instructions);
	return "default";
}

export function nativeProfile(file = resolveConfigPath(), instructions?: string) {
	const envRequested = process.env.AGY_ACP_ORCHESTRATOR_MODE?.trim();
	const requested = resolveRequestedOrchestratorMode(envRequested, loadConfig(file).orchestratorMode, instructions);
	const child = process.env.GENTLE_PI_AGENTS_CHILD === "1";
	const restricted = requested === "full-delegation" && !child;
	const forbidSkipPermissions = restricted || (child && (requested === "full-delegation" || requested === "organic"));
	const mode = restricted ? "full-delegation" : requested === "organic" ? "organic" : "default";
	const custom = process.env.AGY_ACP_GEMINI_DIR?.trim();
	const managed = path.resolve(resolveConfigRoot(), "profiles", "full-delegation");
	const dir = child && (requested === "full-delegation" || (custom && path.resolve(custom) === managed))
		? undefined : custom ? path.resolve(custom) : restricted ? managed : undefined;
	const appDataDir = process.env.AGY_ACP_APP_DATA_DIR?.trim() || "antigravity-acp";
	return { mode, restricted, forbidSkipPermissions, dir, appDataDir, provision: restricted && !custom };
}

export type NativeProfile = ReturnType<typeof nativeProfile>;
