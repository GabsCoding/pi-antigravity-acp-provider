import { Buffer } from "node:buffer";
import { constants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Files and directories Antigravity produced for a conversation. */
export interface ArtifactEntry {
	name: string;
	path: string;
	kind: "file" | "directory";
	bytes: number;
	modifiedMs: number;
	media: string;
}

/** A `task-<N>.log` written by the Antigravity CLI for a conversation. */
export interface TaskLogEntry {
	id: number;
	file: string;
	bytes: number;
	modifiedMs: number;
	active: boolean;
	/** False when liveness could not be determined (for example `lsof` is missing). */
	livenessKnown: boolean;
}

export interface ConversationDir {
	id: string;
	dir: string;
	modifiedMs: number;
}

const MEDIA_BY_EXTENSION: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".pdf": "application/pdf",
	".json": "application/json",
	".md": "text/markdown",
	".txt": "text/plain",
	".log": "text/plain",
	".csv": "text/csv",
	".html": "text/html",
	".zip": "application/zip",
	".mp4": "video/mp4",
	".mp3": "audio/mpeg",
};

const TASK_LOG_PATTERN = /^task-(\d+)\.log$/;
const MAX_TASK_LOGS = 128;

/** Root of the Antigravity CLI state for this account. */
export function resolveAgyStateRoot(): string {
	const override = process.env.PI_ANTIGRAVITY_ACP_STATE_DIR;
	if (override && override.trim()) return path.resolve(override.trim());
	return path.join(os.homedir(), ".gemini", "antigravity-acp");
}

function brainRoot(): string {
	return path.join(resolveAgyStateRoot(), "brain");
}

// Windows resolves these names to devices in any directory, with or without an extension.
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function isSafeConversationId(id: string): boolean {
	return (
		id.length > 0 &&
		id !== "." &&
		!id.includes("..") &&
		!id.includes("/") &&
		!id.includes("\\") &&
		!id.includes("\0") &&
		!WINDOWS_DEVICE_NAME.test(id) &&
		// Windows strips trailing dots and spaces, so such an id would alias another directory.
		!/[. ]$/.test(id)
	);
}

async function statOrUndefined(file: string) {
	try {
		return await fs.stat(file);
	} catch {
		return undefined;
	}
}

/** Conversation directories, newest first. */
export async function listConversationDirs(): Promise<ConversationDir[]> {
	const root = brainRoot();
	let names: string[];
	try {
		names = await fs.readdir(root);
	} catch {
		return [];
	}
	const entries: ConversationDir[] = [];
	for (const name of names) {
		if (name.startsWith(".")) continue;
		const dir = path.join(root, name);
		const stat = await statOrUndefined(dir);
		if (!stat?.isDirectory()) continue;
		entries.push({ id: name, dir, modifiedMs: stat.mtimeMs });
	}
	entries.sort((left, right) => right.modifiedMs - left.modifiedMs);
	return entries;
}

/** The requested conversation directory, or the most recently modified one. */
export async function resolveConversationDir(conversationId?: string): Promise<ConversationDir | undefined> {
	const trimmed = conversationId?.trim();
	if (trimmed) {
		if (!isSafeConversationId(trimmed)) return undefined;
		const root = brainRoot();
		const dir = path.join(root, trimmed);
		const stat = await statOrUndefined(dir);
		if (!stat?.isDirectory()) return undefined;
		if (!(await isContained(dir, root))) return undefined;
		return { id: trimmed, dir, modifiedMs: stat.mtimeMs };
	}
	const realRoot = await realpathOrUndefined(brainRoot());
	if (!realRoot) return undefined;
	for (const candidate of await listConversationDirs()) {
		const realCandidate = await realpathOrUndefined(candidate.dir);
		if (realCandidate && isPathInside(realCandidate, realRoot)) return candidate;
	}
	return undefined;
}

function mediaFor(file: string): string {
	return MEDIA_BY_EXTENSION[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

export function isPathInside(candidate: string, root: string): boolean {
	if (process.platform === "win32") {
		candidate = candidate.toLowerCase();
		root = root.toLowerCase();
	}
	return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function realpathOrUndefined(target: string): Promise<string | undefined> {
	try {
		return await fs.realpath(target);
	} catch {
		return undefined;
	}
}

async function isContained(candidate: string, root: string): Promise<boolean> {
	try {
		const [realCandidate, realRoot] = await Promise.all([fs.realpath(candidate), fs.realpath(root)]);
		return isPathInside(realCandidate, realRoot);
	} catch {
		return false;
	}
}

/**
 * Files Antigravity produced for a conversation. Read-only: nothing is created
 * or modified. Symlinks that resolve outside the conversation directory are
 * dropped rather than reported.
 */
export async function listArtifacts(conversationId?: string, limit = 50): Promise<ArtifactEntry[]> {
	const conversation = await resolveConversationDir(conversationId);
	if (!conversation) return [];
	let names: string[];
	try {
		names = await fs.readdir(conversation.dir);
	} catch {
		return [];
	}
	const entries: ArtifactEntry[] = [];
	for (const name of names) {
		if (name.startsWith(".") || name.endsWith(".metadata.json")) continue;
		const file = path.join(conversation.dir, name);
		const stat = await statOrUndefined(file);
		if (!stat) continue;
		if (!(await isContained(file, conversation.dir))) continue;
		entries.push({
			name,
			path: file,
			kind: stat.isDirectory() ? "directory" : "file",
			bytes: stat.isFile() ? stat.size : 0,
			modifiedMs: stat.mtimeMs,
			media: stat.isFile() ? mediaFor(name) : "inode/directory",
		});
	}
	entries.sort((left, right) => right.modifiedMs - left.modifiedMs);
	return entries.slice(0, Math.max(1, limit));
}

async function taskDirs(): Promise<string[]> {
	const conversations = await listConversationDirs();
	return conversations.map((conversation) => path.join(conversation.dir, ".system_generated", "tasks"));
}

/**
 * Liveness for a set of open files, from one batched `lsof` call. Returns
 * `undefined` when `lsof` cannot be run, so callers can report "unknown"
 * instead of inventing an answer.
 */
export async function probeLiveness(files: string[]): Promise<Set<string> | undefined> {
	if (files.length === 0) return new Set();
	const { spawn } = await import("node:child_process");
	return new Promise<Set<string> | undefined>((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn("lsof", ["-nP", "-Fpn", "--", ...files], { stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			resolve(undefined);
			return;
		}
		let output = "";
		let failed = false;
		child.on("error", () => {
			failed = true;
			resolve(undefined);
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
		});
		child.on("close", () => {
			if (failed) return;
			const active = new Set<string>();
			for (const line of output.split("\n")) {
				if (line.startsWith("n")) active.add(line.slice(1));
			}
			resolve(active);
		});
	});
}

/** `task-<N>.log` files across conversations, newest first. */
export async function listTaskLogs(limit = MAX_TASK_LOGS): Promise<TaskLogEntry[]> {
	const realStateRoot = await realpathOrUndefined(resolveAgyStateRoot());
	if (!realStateRoot) return [];
	const files: { id: number; file: string; bytes: number; modifiedMs: number }[] = [];
	for (const dir of await taskDirs()) {
		const realDir = await realpathOrUndefined(dir);
		if (!realDir || !isPathInside(realDir, realStateRoot)) continue;
		let names: string[];
		try {
			names = await fs.readdir(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			const match = TASK_LOG_PATTERN.exec(name);
			if (!match) continue;
			const file = path.join(dir, name);
			const stat = await statOrUndefined(file);
			if (!stat?.isFile()) continue;
			const realFile = await realpathOrUndefined(file);
			if (!realFile || !isPathInside(realFile, realStateRoot) || !isPathInside(realFile, realDir)) continue;
			files.push({ id: Number(match[1]), file, bytes: stat.size, modifiedMs: stat.mtimeMs });
		}
	}
	files.sort((left, right) => right.modifiedMs - left.modifiedMs);
	const capped = files.slice(0, Math.max(1, limit));
	const active = await probeLiveness(capped.map((entry) => entry.file));
	return capped.map((entry) => ({
		...entry,
		active: active ? active.has(entry.file) : false,
		livenessKnown: active !== undefined,
	}));
}

/** Last `lines` lines of a task log, capped so a huge log cannot flood a turn. */
export async function tailTaskLog(id: number, lines = 40, maxBytes = 2048): Promise<string | undefined> {
	const realStateRoot = await realpathOrUndefined(resolveAgyStateRoot());
	if (!realStateRoot) return undefined;
	const logs = await listTaskLogs(MAX_TASK_LOGS);
	const entry = logs.find((candidate) => candidate.id === id);
	if (!entry) return undefined;
	const realDir = await realpathOrUndefined(path.dirname(entry.file));
	const realFile = await realpathOrUndefined(entry.file);
	if (!realDir || !realFile) return undefined;
	if (!isPathInside(realDir, realStateRoot) || !isPathInside(realFile, realStateRoot) || !isPathInside(realFile, realDir)) {
		return undefined;
	}
	let handle: fs.FileHandle | undefined;
	let text: string;
	try {
		// Windows lacks both flags. O_NONBLOCK keeps a FIFO swapped in after validation from
		// blocking the open until a writer appears; it has no effect on regular files.
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		handle = await fs.open(realFile, flags);
		const stat = await handle.stat();
		if (!stat.isFile()) return undefined;
		// Re-check containment and inode after opening so a swapped path cannot redirect the read.
		const canonical = await realpathOrUndefined(realFile);
		if (
			!canonical ||
			canonical !== realFile ||
			!isPathInside(canonical, realStateRoot) ||
			!isPathInside(canonical, realDir)
		) {
			return undefined;
		}
		const pathStat = await statOrUndefined(realFile);
		if (!pathStat?.isFile() || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) return undefined;
		const start = Math.max(0, stat.size - maxBytes);
		const length = stat.size - start;
		const slice = Buffer.alloc(length);
		let read = 0;
		while (read < length) {
			const { bytesRead } = await handle.read(slice, read, length - read, start + read);
			if (bytesRead <= 0) break;
			read += bytesRead;
		}
		text = read === length ? slice.toString("utf8") : slice.subarray(0, read).toString("utf8");
	} catch {
		return undefined;
	} finally {
		try {
			await handle?.close();
		} catch {
			// Best effort: the read result is already settled.
		}
	}
	const trimmed = text.split("\n");
	return trimmed.slice(Math.max(0, trimmed.length - lines)).join("\n");
}

/** Absolute Windows directory, so system tools are never looked up in the cwd or PATH. */
export function windowsRoot(): string {
	return process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
}

/** Open a path with the platform handler. */
export async function openPath(target: string): Promise<void> {
	const { spawn } = await import("node:child_process");
	let command = "xdg-open";
	if (process.platform === "darwin") command = "open";
	else if (process.platform === "win32") command = path.join(windowsRoot(), "explorer.exe");
	try {
		const child = spawn(command, [target], { detached: true, stdio: "ignore" });
		child.on("error", () => {
			// A missing launcher must not surface as an unhandled 'error' event.
		});
		child.unref();
	} catch {
		// Opening a path is best-effort; let callers keep their existing contract.
	}
}
