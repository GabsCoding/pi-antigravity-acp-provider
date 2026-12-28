#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

// SSL_CERT_FILE is resolved by AntigravityProcess.applyDefaultTlsEnvironment
// before this supervisor is spawned; the supervisor passes its environment
// through to the agent unchanged.

const forwarded = process.argv.slice(2);
const genericCommand = forwarded[0] === "--command";
if (genericCommand) forwarded.shift();
const [entryOrCommand, ...forwardedArgs] = forwarded;
if (!entryOrCommand) {
	process.stderr.write("Antigravity ACP supervisor: missing agent command\n");
	process.exit(64);
}
const agentCommand = genericCommand ? entryOrCommand : process.execPath;
const agentArgs = genericCommand ? forwardedArgs : [entryOrCommand, ...forwardedArgs];

// Absolute, because Windows resolves a bare name from the current directory
// first, and the supervisor runs in the untrusted workspace.
const taskkillPath = path.win32.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "taskkill.exe");

const parentPid = process.ppid;
const agent = spawn(agentCommand, agentArgs, {
	stdio: ["pipe", "pipe", "pipe"],
	shell: false,
	windowsHide: true,
	// Give Antigravity and every tool it starts a group separate from the watchdog.
	detached: process.platform !== "win32",
	env: process.env,
});

let shuttingDown = false;
let hardKillTimer;
let windowsTreeKilled = false;

const onPipeError = () => shutdown("pipe error", 1);
process.stdout.on("error", onPipeError);
process.stderr.on("error", onPipeError);
agent.stdin.on("error", onPipeError);
agent.stdout.on("error", onPipeError);
agent.stderr.on("error", onPipeError);

process.stdin.pipe(agent.stdin);
agent.stdout.pipe(process.stdout);
agent.stderr.pipe(process.stderr);

const parentWatch = setInterval(() => {
	try {
		process.kill(parentPid, 0);
	} catch {
		shutdown("parent exited", 0);
	}
}, 500);
parentWatch.unref();

process.stdin.once("end", () => shutdown("ACP stdin closed", 0));
process.stdin.once("error", () => shutdown("ACP stdin failed", 1));
process.once("SIGTERM", () => shutdown("SIGTERM", 0));
process.once("SIGINT", () => shutdown("SIGINT", 0));
process.once("SIGHUP", () => shutdown("SIGHUP", 0));
process.once("exit", () => {
	// First check: the direct agent has not exited, whether or not shutdown began.
	// Second check: the agent may be gone, but shutdown left group members alive.
	if (agent.exitCode === null && agent.signalCode === null) signalAgent("SIGKILL");
	if (shuttingDown && agentGroupAlive()) signalAgent("SIGKILL");
});

agent.once("error", (error) => {
	process.stderr.write(`Antigravity ACP supervisor: ${error.message}\n`);
	shutdown("agent spawn failed", 1);
});
agent.once("exit", (code, signal) => {
	clearInterval(parentWatch);
	process.stdin.unpipe(agent.stdin);
	process.stdin.destroy();
	if (!shuttingDown && signal) process.stderr.write(`Antigravity ACP agent exited on ${signal}\n`);
	const exitCode = code ?? (signal ? 1 : 0);
	if (shuttingDown && agentGroupAlive()) {
		// The direct agent exited, but grandchildren in its detached process
		// group may still be alive (for example after ignoring SIGTERM). Keep
		// the hard-kill timer armed so shutdown escalates to SIGKILL.
		// It is always still pending here: shutdown() arms it synchronously, and
		// its callback calls process.exit(), so no agent exit event can follow it.
		return;
	}
	if (hardKillTimer) clearTimeout(hardKillTimer);
	// Windows has no process group to probe, so sweep best-effort for descendants.
	if (shuttingDown && process.platform === "win32") signalAgent("SIGKILL");
	// End forwarded stdout so the parent SDK closes immediately, then exit even
	// though the original parent may still hold its pipe descriptors open.
	process.stdout.end(() => process.exit(exitCode));
});

function shutdown(_reason, exitCode) {
	if (shuttingDown) return;
	shuttingDown = true;
	clearInterval(parentWatch);
	process.exitCode = exitCode;
	try {
		process.stdin.unpipe(agent.stdin);
		agent.stdin.end();
	} catch {
		// Agent input already closed.
	}
	signalAgent("SIGTERM");
	hardKillTimer = setTimeout(() => {
		signalAgent("SIGKILL");
		process.exit(exitCode);
	}, 750);
	// This timer must remain referenced: the watchdog owns killing the detached
	// agent process group before it is allowed to exit.
}

function agentGroupAlive() {
	if (process.platform === "win32" || !agent.pid) return false;
	try {
		process.kill(-agent.pid, 0);
		return true;
	} catch (error) {
		return error?.code !== "ESRCH";
	}
}

function signalAgent(signal) {
	try {
		if (process.platform === "win32" && agent.pid) {
			if (signal === "SIGKILL") killWindowsTreeSync();
			else {
				spawn(taskkillPath, ["/PID", String(agent.pid), "/T"], { stdio: "ignore", windowsHide: true })
					.once("error", () => {
						try {
							agent.kill("SIGTERM");
						} catch {
							// The agent is already gone.
						}
					})
					.unref();
			}
			return;
		}
		if (agent.pid) process.kill(-agent.pid, signal);
		else agent.kill(signal);
	} catch {
		// ESRCH means the process tree is already gone.
	}
}

// Synchronous because an async child started during process "exit" may never run.
// Runs once: the hard-kill timer and the "exit" handler can both reach it, and two
// blocking timeouts would outlast KILL_GRACE_MS in process.ts.
function killWindowsTreeSync() {
	if (windowsTreeKilled) return;
	windowsTreeKilled = true;
	try {
		const result = spawnSync(taskkillPath, ["/PID", String(agent.pid), "/T", "/F"], {
			windowsHide: true,
			timeout: 1_000,
			stdio: "ignore",
		});
		// spawnSync reports a missing binary or timeout in its result, not by throwing.
		if (result.status === 0) return;
	} catch {
		// Fall back to the direct agent below.
	}
	agent.kill("SIGKILL");
}
