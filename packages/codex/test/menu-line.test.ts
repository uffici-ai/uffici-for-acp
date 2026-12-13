import { closeSync, mkdtempSync, openSync, readSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { CUT_MARK, MENU_LINE_MAX_BYTES, readMenuLine } from "../src/menu-line.ts";

/** A descriptor over `content`, as a terminal or a pipe would hand it. */
function descriptorOver(content: string): number {
	const path = join(mkdtempSync(join(tmpdir(), "menu-line-")), "input");
	writeFileSync(path, content);
	return openSync(path, "r");
}

/** What is left to read on `fd`. */
function rest(fd: number): string {
	const buffer = Buffer.alloc(256);
	const count = readSync(fd, buffer, 0, buffer.length, null);
	return buffer.subarray(0, count).toString("utf8");
}

describe("the sign-in menu's answer (#3642 review)", () => {
	it("🔴 reads one line and never past its newline: a key typed ahead stays for the way", () => {
		const fd = descriptorOver("3\nsk-typed-ahead\n");
		expect(readMenuLine(fd, readSync)).toBe("3");
		expect(rest(fd)).toBe("sk-typed-ahead\n");
		closeSync(fd);
	});

	it("answers null at the end of input, and the partial line when the input ends inside one", () => {
		const empty = descriptorOver("");
		expect(readMenuLine(empty, readSync)).toBeNull();
		closeSync(empty);
		const partial = descriptorOver("2");
		expect(readMenuLine(partial, readSync)).toBe("2");
		expect(readMenuLine(partial, readSync)).toBeNull();
		closeSync(partial);
	});

	it("drops a carriage return, cuts a long line, and waits through EAGAIN", () => {
		const fd = descriptorOver(`1\r\n${"9".repeat(200)}\n`);
		expect(readMenuLine(fd, readSync)).toBe("1");
		expect(readMenuLine(fd, readSync)).toBe(`${"9".repeat(MENU_LINE_MAX_BYTES)}${CUT_MARK}`);
		closeSync(fd);
		let calls = 0;
		const flaky = (
			fd: number,
			buffer: Uint8Array,
			offset: number,
			length: number,
			position: null,
		) => {
			calls += 1;
			if (calls === 1) throw Object.assign(new Error("again"), { code: "EAGAIN" });
			return readSync(fd, buffer, offset, length, position);
		};
		const again = descriptorOver("4\n");
		expect(readMenuLine(again, flaky)).toBe("4");
		closeSync(again);
	});

	it('🔴 never answers a cut line as a choice: a 1 padded past the cap is not "1"', () => {
		const fd = descriptorOver(`1${" ".repeat(MENU_LINE_MAX_BYTES)}x\n`);
		const answer = readMenuLine(fd, readSync) ?? "";
		closeSync(fd);
		// The step trims, then takes only a whole number: a cut answer must fail that.
		expect(answer.endsWith(CUT_MARK)).toBe(true);
		expect(String(Number.parseInt(answer.trim(), 10))).not.toBe(answer.trim());
	});

	it("reads an unreadable input as no answer", () => {
		const broken = () => {
			throw Object.assign(new Error("bad"), { code: "EBADF" });
		};
		expect(readMenuLine(99, broken)).toBeNull();
	});
});
