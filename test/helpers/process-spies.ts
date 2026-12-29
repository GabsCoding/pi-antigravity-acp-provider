import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

const LAUNCHERS = ["spawn", "execFile", "execFileSync", "exec", "execSync", "spawnSync", "fork"] as const;

/** Records every child process this test starts, still running it. Undo with `vi.restoreAllMocks()` then `syncBuiltinESMExports()`. */
export function recordLaunches(): string[] {
	const launches: string[] = [];
	for (const name of LAUNCHERS) {
		const original = childProcess[name] as (...args: unknown[]) => unknown;
		vi.spyOn(childProcess, name).mockImplementation(((...args: unknown[]) => {
			launches.push(`${name} ${String(args[0])}`);
			return original(...args);
		}) as never);
	}
	// Named imports of the builtin module see the spies only after this.
	syncBuiltinESMExports();
	return launches;
}
