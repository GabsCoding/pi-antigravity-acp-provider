import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUsageQuota } from "../src/acp/usage-quota.js";
import { quotaFromPrompt, RuntimeMetrics } from "../src/status.js";

const reply = fs.readFileSync(new URL("./fixtures/usage-reply.md", import.meta.url), "utf8");
const now = 1_800_000_000_000;
const unavailable = (line: string) =>
	`### Session Usage\n- **Session total:** data not available yet\n\n### Quota Limits\n${line}`;

describe("parseUsageQuota", () => {
	it("reads every group from the server's /usage reply", () => {
		expect(parseUsageQuota(reply, now)).toEqual({
			at: now,
			groups: [
				{
					displayName: "Gemini Models",
					buckets: [
						{ window: "weekly", remainingFraction: 0.75, resetTime: "2026-01-12T18:00:00.000Z" },
						{ window: "5h", remainingFraction: 0.9, resetTime: "2026-01-08T04:30:00.000Z" },
					],
				},
				{
					displayName: "Claude and GPT models",
					buckets: [
						{ window: "weekly", remainingFraction: 0.6, resetTime: "2026-01-14T09:15:00.000Z" },
						{ window: "5h", remainingFraction: 1, resetTime: "2026-01-08T06:45:00.000Z" },
					],
				},
				{
					displayName: "Gemini 4 Argon",
					buckets: [{ window: "weekly", remainingFraction: 0.4, resetTime: "2026-01-13T12:00:00.000Z" }],
				},
			],
		});
	});

	it.each(["\r\n", "\r"])("reads a reply with %j line endings", (eol) => {
		const lf = reply.replace(/\r\n?/gu, "\n");
		expect(parseUsageQuota(lf.replaceAll("\n", eol), now)).toEqual(parseUsageQuota(lf, now));
	});

	it("keeps a group without active limits and buckets without a reset", () => {
		const text = unavailable(
			"- **Gemini Models**\n  - **Daily Cap:** 50% remaining\n- **Other**\n  - No active bucket limits",
		);
		expect(parseUsageQuota(text, now)).toEqual({
			at: now,
			groups: [
				{ displayName: "Gemini Models", buckets: [{ window: "Daily Cap", remainingFraction: 0.5 }] },
				{ displayName: "Other", buckets: [] },
			],
		});
	});

	it("rejects replies without quota groups", () => {
		expect(() => parseUsageQuota(unavailable("- Unable to retrieve quota status (backend unavailable)"), now))
			.toThrow("Unable to retrieve quota status (backend unavailable)");
		expect(() => parseUsageQuota(unavailable("- Not applicable for current authentication method."), now))
			.toThrow("Not applicable for current authentication method.");
		expect(() => parseUsageQuota("Hello", now)).toThrow("no quota groups");
	});
});

function promptResponse(quota: Record<string, unknown>) {
	return {
		stopReason: "end_turn",
		_meta: { quota },
	} as unknown as Parameters<typeof quotaFromPrompt>[0];
}

describe("quotaFromPrompt reset timestamps", () => {
	it("normalizes second, millisecond, microsecond, and ISO string resets", () => {
		expect(quotaFromPrompt(promptResponse({ remainingQueries: 5, resetTimestamp: 1_700_000_000 }))?.resetAt)
			.toBe("2023-11-14T22:13:20.000Z");
		expect(quotaFromPrompt(promptResponse({ remainingQueries: 5, resetTimestamp: 1_700_000_000_000 }))?.resetAt)
			.toBe("2023-11-14T22:13:20.000Z");
		expect(quotaFromPrompt(promptResponse({ remainingQueries: 5, resetTimestamp: 1.7e15 }))?.resetAt)
			.toBe("2023-11-14T22:13:20.000Z");
		expect(quotaFromPrompt(promptResponse({ remainingQueries: 5, resetAt: "2026-01-12T18:00:00.000Z" }))?.resetAt)
			.toBe("2026-01-12T18:00:00.000Z");
	});

	it("omits out-of-range reset timestamps without throwing", () => {
		for (const resetTimestamp of [1e20, -1e20, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			const snapshot = quotaFromPrompt(promptResponse({ remainingQueries: 5, resetTimestamp }));
			expect(snapshot).toEqual({ remaining: 5 });
		}
	});

	it("records usage without throwing on microsecond and invalid reset timestamps", () => {
		const metrics = new RuntimeMetrics();
		const usage = {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		expect(() =>
			metrics.record(promptResponse({ remainingQueries: 5, resetTimestamp: 1.7e15 }), usage),
		).not.toThrow();
		expect(metrics.latestQuota?.resetAt).toBe("2023-11-14T22:13:20.000Z");

		expect(() =>
			metrics.record(promptResponse({ remainingQueries: 4, resetTimestamp: 1e20 }), usage),
		).not.toThrow();
		expect(metrics.latestQuota).toEqual({ remaining: 4 });
	});
});
