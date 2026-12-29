import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { withPrivateTempFile } from "../src/private-temp-file.js";

let root: string;
let file: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "private-temp-file-"));
	file = path.join(root, "data.json");
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

it("publishes a private sibling under a different name each time", () => {
	const names: string[] = [];
	for (const contents of ["one", "two"]) {
		withPrivateTempFile(file, contents, (temporary) => {
			names.push(temporary);
			expect(path.dirname(temporary)).toBe(root);
			expect(fs.readFileSync(temporary, "utf8")).toBe(contents);
			if (process.platform !== "win32") expect(fs.statSync(temporary).mode & 0o777).toBe(0o600);
			fs.renameSync(temporary, file);
		});
		expect(fs.readFileSync(file, "utf8")).toBe(contents);
	}
	expect(new Set(names).size).toBe(2);
	expect(fs.readdirSync(root)).toEqual(["data.json"]);
});

it("removes its file when publication leaves it in place", () => {
	withPrivateTempFile(file, "data", (temporary) => fs.linkSync(temporary, file));
	expect(fs.readdirSync(root)).toEqual(["data.json"]);
});

it("neither overwrites nor deletes a file that already has the chosen name", () => {
	vi.spyOn(crypto, "randomBytes").mockImplementation(((size: number) => Buffer.alloc(size)) as typeof crypto.randomBytes);
	let temporary = "";
	withPrivateTempFile(file, "data", (name) => { temporary = name; });
	fs.writeFileSync(temporary, "planted");
	const publish = vi.fn();
	expect(() => withPrivateTempFile(file, "data", publish)).toThrow(expect.objectContaining({ code: "EEXIST" }));
	expect(publish).not.toHaveBeenCalled();
	expect(fs.readFileSync(temporary, "utf8")).toBe("planted");
});

it("reports the publication error even when cleanup also fails", () => {
	vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("cleanup failed"); });
	expect(() => withPrivateTempFile(file, "data", () => { throw new Error("publish failed"); })).toThrow("publish failed");
});
