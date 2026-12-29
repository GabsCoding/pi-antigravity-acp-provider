import { forgetRun } from "./ledger.js";

/** Something the registry can stop; injected so the registry stays testable. */
export interface RunHandle {
	kill(): void;
}

export interface BackgroundRun {
	id: string;
	prompt: string;
	model?: string | undefined;
	conversationId?: string | undefined;
	startedMs: number;
	settled: boolean;
	handle: RunHandle;
}

export type BeginRefusal = { ok: false; reason: "concurrency" | "disposed" };

export type BeginResult = { ok: true; run: BackgroundRun } | BeginRefusal;

/** Cap on `ask_antigravity` runs, foreground and background combined, per extension instance. */
export const MAX_CONCURRENT = 4;

// Pi can load sibling extensions with fresh module graphs in the same process, so the live id
// index lives on globalThis while each BackgroundRegistry instance stays extension-local.
const ACTIVE_RUN_IDS_KEY = Symbol.for("pi-antigravity-acp-provider:active-background-runs");
// SAFETY: globalThis is shared across module graphs in this process, and this provider-unique
// Symbol.for key is only ever written with a Set<string>.
const globalSlots = globalThis as unknown as Record<symbol, Set<string> | undefined>;
const activeRunIds = globalSlots[ACTIVE_RUN_IDS_KEY] ?? new Set<string>();
globalSlots[ACTIVE_RUN_IDS_KEY] = activeRunIds;

export function isActiveRun(id: string): boolean {
	return activeRunIds.has(id);
}

function mintId(sequence: number): string {
	const random = Math.floor(Math.random() * 0xffff_ffff)
		.toString(16)
		.padStart(8, "0");
	return `bg_${random}${sequence.toString(16).padStart(2, "0")}`;
}

/**
 * Tracks background delegations for one extension instance.
 *
 * A run settles exactly once: a stop or a shutdown that wins the race makes the
 * later completion a no-op, so a killed run can never wake the agent twice.
 */
export class BackgroundRegistry {
	private readonly runs = new Map<string, BackgroundRun>();
	// Foreground and stopped processes can outlive `disposeAll` and `reset`, so neither frees their slots.
	private foregroundCount = 0;
	/** Stopped runs whose process has not exited yet; `settle` frees the slot. */
	private readonly stoppingIds = new Set<string>();
	private sequence = 0;
	private disposed = false;

	/** Lets callers refuse a run before spawning anything; `begin` enforces the same rule. */
	canBegin(): { ok: true } | BeginRefusal {
		if (this.disposed) return { ok: false, reason: "disposed" };
		if (this.inFlightCount() >= MAX_CONCURRENT) return { ok: false, reason: "concurrency" };
		return { ok: true };
	}

	/** Takes a slot synchronously; the caller must release it once the run ends or fails to start. */
	reserveForeground(): { ok: true; release: () => void } | BeginRefusal {
		const allowed = this.canBegin();
		if (!allowed.ok) return allowed;
		this.foregroundCount += 1;
		return {
			ok: true,
			release: () => {
				this.foregroundCount -= 1;
			},
		};
	}

	begin(input: {
		prompt: string;
		model?: string | undefined;
		conversationId?: string | undefined;
		handle: RunHandle;
	}): BeginResult {
		const allowed = this.canBegin();
		if (!allowed.ok) return allowed;
		this.sequence += 1;
		const run: BackgroundRun = {
			id: mintId(this.sequence),
			prompt: input.prompt,
			model: input.model,
			conversationId: input.conversationId,
			startedMs: Date.now(),
			settled: false,
			handle: input.handle,
		};
		this.runs.set(run.id, run);
		activeRunIds.add(run.id);
		return { ok: true, run };
	}

	/** Call when the process has exited. Returns false when the run was already settled or disposed. */
	settle(id: string): boolean {
		this.stoppingIds.delete(id);
		const run = this.runs.get(id);
		if (!run || run.settled) return false;
		run.settled = true;
		activeRunIds.delete(id);
		return true;
	}

	get(id: string): BackgroundRun | undefined {
		return this.runs.get(id);
	}

	list(): BackgroundRun[] {
		return [...this.runs.values()].sort((left, right) => right.startedMs - left.startedMs);
	}

	activeCount(): number {
		let count = 0;
		for (const run of this.runs.values()) if (!run.settled) count += 1;
		return count;
	}

	/** Every run sharing the cap: background, foreground, and stopped but not yet exited. */
	inFlightCount(): number {
		return this.activeCount() + this.foregroundCount + this.stoppingIds.size;
	}

	private forget(id: string): void {
		try {
			forgetRun(id);
		} catch {
			// Ledger cleanup is advisory and must never block stopping a child.
		}
	}

	/** Stops a run and settles it. Returns false when it was not running. */
	stop(id: string): boolean {
		const run = this.runs.get(id);
		if (!run || run.settled) return false;
		run.settled = true;
		this.stoppingIds.add(id);
		activeRunIds.delete(id);
		try {
			run.handle.kill();
		} catch {
			// A process that already exited is not an error here.
		}
		this.forget(id);
		return true;
	}

	/** Stops everything and blocks later settles. Returns how many were running. */
	disposeAll(): number {
		let stopped = 0;
		for (const run of this.runs.values()) {
			activeRunIds.delete(run.id);
			if (run.settled) continue;
			run.settled = true;
			try {
				run.handle.kill();
			} catch {
				// ignore
			}
			this.stoppingIds.add(run.id);
			this.forget(run.id);
			stopped += 1;
		}
		this.disposed = true;
		this.runs.clear();
		return stopped;
	}

	/** Stops any leftover runs and clears disposed state after a session lifecycle reset. */
	reset(): void {
		for (const run of this.runs.values()) {
			activeRunIds.delete(run.id);
			if (run.settled) continue;
			run.settled = true;
			try {
				run.handle.kill();
			} catch {
				// ignore
			}
			this.stoppingIds.add(run.id);
			this.forget(run.id);
		}
		this.disposed = false;
		this.runs.clear();
		this.sequence = 0;
	}

	get isDisposed(): boolean {
		return this.disposed;
	}
}

const defaultRegistry = new BackgroundRegistry();
let activeRegistry: BackgroundRegistry = defaultRegistry;

/**
 * Default registry used by direct callers and the task commands. The extension
 * binds its per-instance registry around command calls so sessions never share
 * background runs.
 */
export const backgroundRuns: BackgroundRegistry = new Proxy(defaultRegistry, {
	get(_target, property) {
		const current = activeRegistry;
		const value = Reflect.get(current, property, current);
		return typeof value === "function" ? value.bind(current) : value;
	},
});

/** `never` when `T` may have a callable `then`, which makes an async callback a compile error. */
type SyncOnly<T> = [Extract<T, { readonly then: (...args: never[]) => unknown }>] extends [never] ? unknown : never;

/**
 * Runs a synchronous command against one session-scoped registry. The binding ends when
 * `run` returns, so an async callback would resume against another session's registry.
 */
export function withBackgroundRegistry<T>(registry: BackgroundRegistry, run: (() => T) & SyncOnly<T>): T {
	const previous = activeRegistry;
	activeRegistry = registry;
	try {
		const result = run();
		let thenable = false;
		try {
			if (typeof (result as { then?: unknown } | null | undefined)?.then === "function") {
				thenable = true;
				// The result is discarded, so its later rejection must not become an unhandledRejection.
				(result as { then: (onFulfilled?: unknown, onRejected?: () => void) => unknown }).then(undefined, () => {});
			}
		} catch {
			// A throwing `then` getter or call must not replace the TypeError below.
			thenable = true;
		}
		if (thenable) {
			throw new TypeError("withBackgroundRegistry requires a synchronous callback");
		}
		return result;
	} finally {
		activeRegistry = previous;
	}
}
