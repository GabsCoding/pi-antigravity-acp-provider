import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { resolveConfigRoot } from "../config.js";
import { isActiveRun } from "./registry.js";

/**
 * A background delegation outlives the turn that started it, but not the Pi
 * process: `/new`, `/fork`, `/reload` and a restart wipe module state and the
 * child is stopped. The ledger keeps what the run was asked to do, so the next
 * session can say what was lost instead of silently forgetting it.
 *
 * The answer itself is deliberately NOT recovered by keeping an orphan `agy`
 * process alive: an agent nobody watches would keep spending the user's quota
 * with no way to see or stop it.
 */

export type RunStatus = "running" | "done" | "interrupted";

export interface RunRecord {
	id: string;
	prompt: string;
	model?: string | undefined;
	pid?: number | undefined;
	/** OS boot that owned `pid`; absent on legacy records and where unavailable. */
	bootId?: string | undefined;
	startedAt: number;
	status: RunStatus;
}

interface LedgerFile {
	runs: RunRecord[];
}

const MAX_RECORDS = 32;
const RENAME_RETRIES = 3;
const RENAME_RETRY_MS = 15;

export function resolveLedgerPath(): string {
	return path.join(resolveConfigRoot(), "background-runs.json");
}

function readLedger(file: string): LedgerFile {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
		if (parsed && typeof parsed === "object" && Array.isArray((parsed as LedgerFile).runs)) {
			return { runs: (parsed as LedgerFile).runs.filter(isRecord) };
		}
	} catch {
		// A missing or malformed ledger starts empty; it is advisory state only.
	}
	return { runs: [] };
}

function isRecord(value: unknown): value is RunRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Partial<RunRecord>;
	return (
		typeof record.id === "string" &&
		typeof record.prompt === "string" &&
		typeof record.startedAt === "number" &&
		(record.pid === undefined || typeof record.pid === "number") &&
		(record.bootId === undefined || typeof record.bootId === "string") &&
		(record.status === "running" || record.status === "done" || record.status === "interrupted")
	);
}

/** Windows refuses to replace a file that a scanner or a sibling process briefly holds open. */
function renameWithRetry(from: string, to: string): void {
	for (let retries = 0; ; retries += 1) {
		try {
			fs.renameSync(from, to);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const transient = process.platform === "win32" && (code === "EPERM" || code === "EBUSY");
			if (!transient || retries >= RENAME_RETRIES) throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
		}
	}
}

function writeLedger(file: string, ledger: LedgerFile): void {
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	const runs = ledger.runs.slice(-MAX_RECORDS);
	try {
		fs.writeFileSync(tmp, `${JSON.stringify({ runs }, null, 2)}\n`, { mode: 0o600 });
		renameWithRetry(tmp, file);
	} catch {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// Best effort: the ledger must never fail a run.
		}
	}
}

export function listRunRecords(file = resolveLedgerPath()): RunRecord[] {
	return readLedger(file).runs.slice().sort((left, right) => right.startedAt - left.startedAt);
}

export function recordRunStart(
	record: { id: string; prompt: string; model?: string | undefined },
	file = resolveLedgerPath(),
): void {
	const ledger = readLedger(file);
	ledger.runs = ledger.runs.filter((entry) => entry.id !== record.id);
	ledger.runs.push({
		id: record.id,
		prompt: record.prompt,
		model: record.model,
		pid: process.pid,
		bootId: currentBootId(),
		startedAt: Date.now(),
		status: "running",
	});
	writeLedger(file, ledger);
}

export function recordRunFinished(id: string, file = resolveLedgerPath()): void {
	const ledger = readLedger(file);
	const entry = ledger.runs.find((run) => run.id === id);
	if (!entry) return;
	entry.status = "done";
	writeLedger(file, ledger);
}

function processExists(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readBootId(): string | undefined {
	try {
		if (process.platform === "linux") {
			return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
		}
		if (process.platform === "darwin") {
			return execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
				encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
			}).trim() || undefined;
		}
	} catch {
		// Without a boot id, ownership falls back to the pid check.
	}
	// win32 has no cheap boot id: use pid liveness, since os.uptime()-derived boot times break on NTP clock steps.
	return undefined;
}

let cachedBootId: { value: string | undefined } | undefined;

/** Stable identity of this OS boot, unaffected by wall-clock changes. */
export function currentBootId(): string | undefined {
	cachedBootId ??= { value: readBootId() };
	return cachedBootId.value;
}

/** True when the run is active in this process or owned by another live process. */
export function isRunOwnerAlive(record: Pick<RunRecord, "id" | "pid" | "bootId">, bootId = currentBootId()): boolean {
	if (isActiveRun(record.id)) return true;
	// A pid from another boot can only have been reused.
	if (record.bootId && bootId && record.bootId !== bootId) return false;
	if (typeof record.pid === "number" && record.pid !== process.pid && processExists(record.pid)) return true;
	return false;
}

/**
 * Marks runs left "running" by a dead process as interrupted. Runs still owned
 * by a live sibling session or process are left untouched. Returns the records
 * that were interrupted, newest first, so the caller can report them.
 */
export function markInterruptedRuns(file = resolveLedgerPath(), bootId = currentBootId()): RunRecord[] {
	const ledger = readLedger(file);
	const interrupted: RunRecord[] = [];
	for (const run of ledger.runs) {
		if (run.status !== "running") continue;
		if (isRunOwnerAlive(run, bootId)) continue;
		run.status = "interrupted";
		interrupted.push(run);
	}
	if (interrupted.length > 0) writeLedger(file, ledger);
	return interrupted.sort((left, right) => right.startedAt - left.startedAt);
}

export function forgetRun(id: string, file = resolveLedgerPath()): boolean {
	const ledger = readLedger(file);
	const before = ledger.runs.length;
	ledger.runs = ledger.runs.filter((run) => run.id !== id);
	if (ledger.runs.length === before) return false;
	writeLedger(file, ledger);
	return true;
}
