/**
 * Small pieces every harness package uses the same way, kept here so there is one copy:
 * the private records in the data directory, the sign-in state as the adapter answered
 * it, the search-path lookup of the install-time steps, and the fixed session title.
 */

export { findOnPath } from "./find-on-path.ts";
export { CREDENTIAL_PATH_MARK, credentialStoreLogRules, EMAIL_MARK } from "./log-rules.ts";
export {
	isDevelopmentPluginDir,
	PLUGIN_LOG_FILE,
	pluginRunOptions,
	releasedPluginVersion,
} from "./plugin-release.ts";
export { writePrivateJson } from "./private-json.ts";
export { RELEASE_VERSION_MAX, RELEASE_VERSION_PATTERN } from "./release-version.ts";
export {
	DRIFT_FILE,
	type RecordedDrift,
	RUNNING_DRIFT_SENTENCE,
	readRecordedDrift,
	recordRunningDrift,
	runningDriftDoctorLine,
} from "./running-drift.ts";
export {
	lastRecordedAnswer,
	REFUSAL_HOLD_MS,
	readSignInRecord,
	SIGN_IN_RECORD_FILE,
	type SignInRecord,
	SignInTracker,
	writeSignInRecord,
} from "./sign-in-state.ts";
export { SESSION_TITLE, setSessionTitle } from "./title.ts";
