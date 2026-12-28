/**
 * One line of the sign-in menu's answer, read one byte at a time from a descriptor and
 * never past its newline (#3642 review): what follows — a key pasted ahead — stays where
 * it was, for the way's own reader. Answers null when the input ended before any byte.
 */

/**
 * The bytes one answer may take. A longer line is read to its end and answered cut, with
 * {@link CUT_MARK} after it, so it never parses as a choice (#3642 review): the menu asks again.
 */
export const MENU_LINE_MAX_BYTES = 64;

/** What follows a cut answer: no menu number contains it. */
export const CUT_MARK = "…";

type ReadSync = (
	fd: number,
	buffer: Uint8Array,
	offset: number,
	length: number,
	position: null,
) => number;

/** Sleeps `ms` without an event loop: a non-blocking descriptor's wait between reads. */
function pause(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function readMenuLine(fd: number, read: ReadSync): string | null {
	const bytes: number[] = [];
	let cut = false;
	const one = new Uint8Array(1);
	for (;;) {
		let count: number;
		try {
			count = read(fd, one, 0, 1, null);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
				pause(20);
				continue;
			}
			// An unreadable input is no person at a terminal.
			return bytes.length === 0 ? null : decode(bytes, cut);
		}
		if (count === 0) return bytes.length === 0 ? null : decode(bytes, cut);
		const byte = one[0] as number;
		if (byte === 0x0a) return decode(bytes, cut);
		if (bytes.length < MENU_LINE_MAX_BYTES) bytes.push(byte);
		else cut = true;
	}
}

function decode(bytes: readonly number[], cut: boolean): string {
	const line = Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
	return cut ? `${line}${CUT_MARK}` : line;
}
