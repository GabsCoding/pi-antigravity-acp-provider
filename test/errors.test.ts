import { describe, expect, it } from "vitest";

import { redact, redactSecrets } from "../src/acp/errors.js";
import { AntigravityProcess } from "../src/acp/process.js";

describe("diagnostic redaction", () => {
	it("removes proxy URL credentials and Basic authorization values", () => {
		const output = redact("HTTPS_PROXY=http://user:proxy-password@proxy.test:8080\nProxy-Authorization: Basic dXNlcjpwYXNzd29yZA==");
		expect(output).toContain("http://<redacted>@proxy.test:8080");
		expect(output).not.toContain("proxy-password");
		expect(output).not.toContain("dXNlcjpwYXNzd29yZA==");
	});
	it("removes common API key, OAuth, header, and cookie secrets", () => {
		const input = [
			"AIza1234567890abcdef",
			"refresh_token=1//abcdefghijklmnopqrstuvwxyz",
			'\"access_token\":\"ya29.abcdefghijklmnopqrstuvwxyz\"',
			"Authorization: Bearer header-secret-value",
			"Cookie: session=secret-value",
		].join("\n");
		const output = redact(input);
		expect(output).not.toContain("1234567890abcdef");
		expect(output).not.toContain("abcdefghijklmnopqrstuvwxyz");
		expect(output).not.toContain("header-secret-value");
		expect(output).not.toContain("session=secret-value");
		expect(output.match(/<redacted>/gu)?.length).toBeGreaterThanOrEqual(5);
	});
	it("redacts JSON-quoted authorization fields while preserving structure", () => {
		expect(redact('{"Authorization":"Bearer json-secret"}')).toBe('{"Authorization":"<redacted>"}');
		expect(redact("{'authorization': 'Basic abc123'}")).toBe("{'authorization': '<redacted>'}");
		expect(redact('{"authorization" : "raw-json-secret"}')).toBe('{"authorization" : "<redacted>"}');
	});
	it("redacts ACP header object authorization values", () => {
		expect(redact('{"name":"Authorization","value":"Bearer acp-secret"}'))
			.toBe('{"name":"Authorization","value":"<redacted>"}');
		expect(redact('{ "Name" : "authorization" , "Value" : "Basic dXNlcjpwYXNz==" }'))
			.toBe('{ "Name" : "authorization" , "Value" : "<redacted>" }');
		expect(redact('{"name":"Authorization","value":"raw-acp-secret"}'))
			.toBe('{"name":"Authorization","value":"<redacted>"}');
		expect(redact('{"value":"Bearer secret-token","name":"Authorization"}'))
			.toBe('{"value":"<redacted>","name":"Authorization"}');
		expect(redact('{"value":"Basic abc123","name":"authorization"}'))
			.toBe('{"value":"<redacted>","name":"authorization"}');
		expect(redact("{'value': 'Bearer single-secret', 'name': 'authorization'}"))
			.toBe("{'value': '<redacted>', 'name': 'authorization'}");
	});
	it("redacts secrets without truncating long text", () => {
		const filler = "x".repeat(5_000);
		expect(redactSecrets(`Authorization: Bearer early-secret\n${filler}\napi_key=late-secret\nFATAL late error`))
			.toBe(`Authorization: Bearer <redacted>\n${filler}\napi_key=<redacted>\nFATAL late error`);
	});
});

describe("stderr tail capture", () => {
	it("preserves fatal lines appended after more than 5,000 characters of startup output", async () => {
		const script = `
			const startup = "startup log line\\n".repeat(350);
			process.stderr.write(startup + "FATAL Authorization: Bearer leaked-fatal-token\\n", () => {
				setTimeout(() => process.exit(0), 100);
			});
		`;
		const child = new AntigravityProcess({
			cwd: process.cwd(),
			command: process.execPath,
			args: ["-e", script],
			env: { ...process.env, AGY_ACP_FORCE_FILE_STORAGE: "1" },
		});
		try {
			const exit = await child.exited;
			expect(exit.stderrTail).toContain("FATAL Authorization: Bearer <redacted>");
			expect(exit.stderrTail).not.toContain("leaked-fatal-token");
			expect(child.stderrTail).toContain("FATAL Authorization: Bearer <redacted>");
			expect(child.stderrTail).not.toContain("leaked-fatal-token");
		} finally {
			await child.close();
		}
	});
});
