/**
 * What each harness's release asset holds: the ONE list, read by the build, by its
 * test and by the release. A file an asset gains is added here by name.
 */
export const ASSET_ENTRIES: Readonly<Record<string, readonly string[]>> = {
	codex: [
		"index.js",
		"uffici-plugin.json",
		"NOTICE.txt",
		"package.json",
		"package-lock.json",
		"npmrc",
		"preflight.js",
		"install.js",
		"sandbox-check.js",
		"doctor.js",
		"sign-in.js",
		"SIGN-IN-NOTICE.txt",
		"prepare-linux-sandbox.sh",
		"LICENSE",
		"THIRD-PARTY-NOTICES.txt",
		"README.md",
	],
	"claude-code": [
		"index.js",
		"uffici-plugin.json",
		"NOTICE.txt",
		"package.json",
		"package-lock.json",
		"npmrc",
		"preflight.js",
		"install.js",
		"sandbox-check.js",
		"doctor.js",
		"sign-in.js",
		"file-guard.js",
		"SIGN-IN-NOTICE.txt",
		"prepare-linux-sandbox.sh",
		"LICENSE",
		"THIRD-PARTY-NOTICES.txt",
		"README.md",
	],
};
