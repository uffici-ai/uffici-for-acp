/** The one search-path lookup the install-time steps share. */

import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/** The first executable file named `name` on `searchPath`, or null. Relative entries are skipped. */
export function findOnPath(name: string, searchPath: string | undefined): string | null {
	for (const dir of (searchPath ?? "").split(delimiter)) {
		if (dir === "" || !isAbsolute(dir)) continue;
		const candidate = join(dir, name);
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {}
	}
	return null;
}
