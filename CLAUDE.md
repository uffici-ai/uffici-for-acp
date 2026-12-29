# CLAUDE.md — Uffici for ACP

The Uffici plugins for harnesses that speak the Agent Client Protocol: a core and
one package per harness, each built into a program the Uffici companion starts and
supervises. [README.md](README.md) is the document to read first. The plugins are a
preview.

## This repository receives releases; it is not where the work happens

Uffici.AI develops the plugins in its own platform repository and publishes each
release here as a single squashed commit, tagged — no history, nothing
force-pushed. There are no contribution rules, review workflows or plans here, and
a pull request opened here has no reader. To report a problem or ask for a change,
contact Uffici.AI through your account or [uffici.ai](https://uffici.ai).

## Check

One entry, in this project's own toolchain. It is what CI runs here:

```sh
pnpm install --frozen-lockfile && pnpm run check
```

It runs the type check, Biome, the tests with at least 90% coverage per package,
the Markdown link guard and the build.

Three more workflows run beside it:

- [.github/workflows/lint-docs.yml](.github/workflows/lint-docs.yml) — Markdown lint and spelling against [.markdownlint-cli2.jsonc](.markdownlint-cli2.jsonc) and [cspell.json](cspell.json), the two tools installed by exact version in the job.
- [.github/workflows/release.yml](.github/workflows/release.yml) — on a `v<version>` tag: the check, then [dev/package.ts](dev/package.ts) packs one `uffici-for-acp-<kind>.tar.gz` per harness with the tag's version stamped into its manifest, and `checksums.txt` over them; the list is signed with Sigstore, the archives attested, and the release published (a prerelease when the tag has a hyphen).
- [.github/workflows/e2e.yml](.github/workflows/e2e.yml) — the end-to-end check against a released Uffici companion. It is not written yet and fails until it is.

## Layout

- `packages/core` — what every harness shares: the entry that connects to the companion and says hello, the harness-package interface, the doctor lines, the prompt fence's spelling, and a byte-identical copy of the companion's local-wire contract (`src/wire/v1/`). It names no harness and no vendor; a test fails if it does.
- `packages/codex` — the Codex harness package, its install manifest (`uffici-plugin.json`), the notice its setup shows, and the install-time `package.json` staged into its asset.
- `packages/claude-code` — the Claude Agent harness package (customers see it as Claude Agent): its install manifest, the notices its setup shows, and the instance's settings, sandbox and sign-in.
- `packages/grok-build` — the Grok Build harness package: the pinned program's download and checksum, the launcher that starts one program process per conversation, its install manifest, the notices its setup shows, and the instance's configuration, sandbox and sign-in.
- `model-mock`, in each harness package's `dev/`: a deterministic model mock for development and tests, a loopback server speaking the vendor's API (the Responses API for Codex, the Messages API for Claude Agent, the Chat Completions API for Grok Build), decided by markers in the conversation, so each pinned adapter runs with no model key and no sign-in. Its wire shapes are checked against fixtures written from the vendor's published API reference. `mock` starts it; Codex's `mock:smoke` carries its pinned adapter through one turn, one file edit and its title request against it, in a temporary Codex home it removes afterwards. Each package's `dev/fixture/` holds the first conversation the end-to-end runner plays against it. None of it is part of a release.
- `dev/` — the build (`build.ts`), the one list of what each asset holds (`asset-entries.ts`), the end-to-end runner and a script that prepares a Linux machine's sandbox for development.
- `dist/` — build output, never tracked: `uffici-for-acp-<kind>/` is the staged plugin directory.

## License

Apache-2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
