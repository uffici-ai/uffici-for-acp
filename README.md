# Uffici for ACP

The Uffici plugins for agent harnesses that speak the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP). Each plugin runs
next to the Uffici companion on your machine, as a program of its own, and turns
the conversations your Uffici agent is asked to answer into sessions of the
harness — so the agent works in Uffici with the harness you already use.

**A preview.** The one plugin today is for Codex. Uffici offers it only to the
organizations it has enabled, and it is not ready for general use: read
[What works today](#what-works-today) before you install it.

## What is here

- A core shared by every harness: the connection to the companion, and the one
  list of what a harness package must provide.
- One package per harness. The first is for Codex.

The core holds no knowledge of any particular harness; each harness's package
holds all of it.

## How the Codex plugin works

The plugin does not use your own Codex. Setup installs a dedicated instance for the
one agent it is paired with: a pinned Codex and its ACP adapter, from the public
package registry, in a home of its own under the companion's folder. Uffici writes
that instance's configuration every time it starts. The instance answers for that
agent only; nobody uses it for their own work.

Every command the instance runs is confined to the agent's working folder by the
operating system's sandbox: by default it cannot reach the network or read and write
outside that folder. What the instance's model uses is billed to the account you sign
it in with. Uffici never reads, holds or passes that sign-in.

## What works today

- The agent answers a conversation through the instance, with the default model.
- A failed turn tells the person what went wrong in a plain sentence; the model's
  partial text is never posted as the agent's answer.
- The agent's Uffici tools — the platform's built-in tools the organization allows
  for that agent — under the same permissions as for any agent.
- Uffici's memory: before each answer the plugin recalls what the organization's
  memory holds for the person's message, and the agent can recall, remember, forget
  and look back on facts with its memory tools. The instance's own memory stays off.
- Files: a conversation's files are fetched into its working folder before the
  answer, and the agent can download others, save a file in Uffici Files and attach
  up to 20 files to its reply. A file in a folder the instance keeps for its own
  settings, repositories or credentials is never sent or received.
- Questions: when the instance asks the person something, the agent posts the
  question with its choices and ends its turn; the person's answer starts the next.

Not yet:

- **Settings from the portal.** There is no screen to change an agent's harness
  settings yet, and the instance runs the defaults.
- **Approvals.** Nothing asks a person before a command runs; a command that needs more
  than its confinement is refused.
- **Removing a deleted conversation's local session.** Its session and working folder
  stay on the machine, in the companion's folder, until a person deletes them.
- **Signing in through `uffici sign-in`.** You sign the instance in with Codex's own
  command, run against the instance's home.

## Requirements

- macOS on Apple silicon, or Ubuntu 24.04 on amd64. Linux on arm64 is not supported
  yet, because it has not been validated. On Ubuntu,
  [prepare the sandbox](#prepare-the-sandbox-on-ubuntu) once before you install.
- Node.js 24 or later, and npm 11 or later, which comes with it. If you do not have
  them, install Node.js the way you prefer: <https://nodejs.org/en/download>.
- A direct connection to the public package registry, `registry.npmjs.org`: the
  install uses no proxy and no custom certificate.
- The Uffici companion, which installs this plugin.

### Prepare the sandbox on Ubuntu

On Ubuntu 24.04 the sandbox that confines the agent's commands cannot start until
[dev/prepare-linux-sandbox.sh](dev/prepare-linux-sandbox.sh) has been run once as root.
It installs the `bubblewrap` package if it is missing, and writes and loads the AppArmor
profile `/etc/apparmor.d/bwrap`, which lets `/usr/bin/bwrap` create user namespaces.
Running it again changes nothing.

Download it to a file, read it if you like, and run it:

```sh
curl -fsSL -o prepare-linux-sandbox.sh https://raw.githubusercontent.com/uffici-ai/uffici-for-acp/main/dev/prepare-linux-sandbox.sh
sudo sh prepare-linux-sandbox.sh
```

Then confirm as yourself, without `sudo`. This changes nothing, and prints `can start`
or what is missing:

```sh
sh prepare-linux-sandbox.sh --check
```

In a container, the sandbox starts only when the container was started with both
`--security-opt seccomp=unconfined` and `--security-opt apparmor=unconfined`.

## Install

Your Uffici portal gives you the command, on the agent's page, once the agent's
harness is Codex and an agent manager has accepted its notice. The command installs
the companion, which downloads this plugin's release, verifies its signature and its
checksum, shows the notice again and asks you to confirm it before anything is
installed.

Each release carries `uffici-for-acp-codex.tar.gz`, `checksums.txt` and
`checksums.txt.sigstore.json`. To check a download yourself:

```sh
cosign verify-blob --bundle checksums.txt.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/uffici-ai/uffici-for-acp/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com checksums.txt
sha256sum --check --ignore-missing checksums.txt
```

A release whose tag has a hyphen (`-rc.1`, `-dev.4`) is a prerelease, for Uffici's
own testing.

## Build from source

Requires [pnpm](https://pnpm.io), at the version this project's `package.json` names.
One entry, in this project's own toolchain. It is what CI runs here:

```sh
pnpm install --frozen-lockfile && pnpm run check
```

It type-checks, lints, runs the tests with coverage, checks this documentation's
links and builds each plugin into `dist/`. The tests talk to a scripted stand-in
for the companion; they start no harness and need no account.

## Security

See [SECURITY.md](SECURITY.md) to report a vulnerability.

## License

Apache-2.0 ([LICENSE](LICENSE), [NOTICE](NOTICE)).
