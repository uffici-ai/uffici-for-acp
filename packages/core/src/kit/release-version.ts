/**
 * A release's version, as the release workflow's packaging accepts it from the tag and
 * the plugin reads it back from its stamped manifest: a version, optionally a
 * prerelease part of dot- or hyphen-separated alphanumeric identifiers (`-rc.1`,
 * `-dev.4`).
 *
 * One copy for every harness package. This module imports nothing. `dev/package.ts` runs under plain `node` in the release
 * workflow, whose type stripping refuses TypeScript-only syntax (a parameter property,
 * an enum) anywhere in the module graph it loads; a constant here keeps that graph to
 * this one file.
 */
export const RELEASE_VERSION_PATTERN = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?";

/** The longest release version, the wire's bound on a hello's `pluginVersion`. */
export const RELEASE_VERSION_MAX = 64;
