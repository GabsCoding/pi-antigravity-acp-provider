import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Writes `contents` to a new private sibling of `file` and passes its path to `publish`, which renames
 * or links it into place. Whatever `publish` leaves behind is removed, also on failure. The random name
 * and exclusive creation keep a planted file or symlink from being followed, overwritten or deleted.
 */
export function withPrivateTempFile(file: string, contents: string, publish: (temporary: string) => void): void {
	const temporary = `${file}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
	// Outside the try: if this fails, the path is not ours to remove.
	const descriptor = fs.openSync(temporary, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(descriptor, contents);
		} finally {
			fs.closeSync(descriptor);
		}
		publish(temporary);
	} finally {
		try {
			fs.rmSync(temporary, { force: true });
		} catch {
			// A leftover file must not hide the original error or fail a completed publication.
		}
	}
}
