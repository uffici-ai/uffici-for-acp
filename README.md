# Uffici for ACP

The Uffici plugins for agent harnesses that speak the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP). Each plugin runs
next to the Uffici companion on your machine, as a program of its own, and turns
the conversations your Uffici agent is asked to answer into sessions of the
harness — so the agent works in Uffici with the harness you already use.

**A preview.** There are three plugins today: one for Codex, one for Claude Agent
(Anthropic's coding agent, harness kind `claude-code`) and one for Grok Build (xAI's
coding agent, harness kind `grok-build`). Uffici offers each only to the organizations it
has enabled, and none is ready for general use: read
[What works today](#what-works-today) before you install one.

## What is here

- A core shared by every harness: the connection to the companion, and the one
  list of what a harness package must provide.
- One package per harness: Codex's (`packages/codex`), Claude Agent's
  (`packages/claude-code`) and Grok Build's (`packages/grok-build`). Each ships as its own release archive,
  `uffici-for-acp-<kind>.tar.gz`, with this README inside.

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

### What a command can and cannot do

By default a command runs with no person approving it, confined to the conversation's
folder with no network, and it asks for nothing. Three things hold that default: Codex's
approval policy is `never`, the operating system's sandbox applies the instance's profile,
and the plugin declines any permission request that still arrives and reports the instance
not ready. A person who manages agents can widen it from the agent's page — the network,
extra folders, approvals — and Uffici records each change in the audit trail.

- **What it reads.** Its conversation's folder and the system's own: on macOS `/usr`
  (not `/usr/local`), `/etc`, `/Library/Preferences`, the system's OpenSSL settings and Apple's
  Command Line Tools; on Linux `/usr`, `/etc` and the folder holding the pinned Codex.
  Never `/etc/ssh`.
- **No temporary folder.** `/tmp` and `/var/tmp` are denied: every user and agent of the
  machine shares them. A program that needs one can be told to use the folder it runs in
  (`TMPDIR=$PWD`).
- **On Linux a write outside the folder appears to succeed and is discarded**, so the agent
  may believe it landed. On macOS it is refused.
- **On macOS** tools under `/opt/homebrew` and `/usr/local`, and `node`, do not run by
  default. Apple's `git` and `python3` do.
- **Linux needs its [preparation](#prepare-the-sandbox-on-linux)**, and a Docker container
  needs both of its protections turned off.
- **What the model reads in the folder is sent to the model's vendor.**

## How the Claude Agent plugin works

It follows the Codex plugin's design: a dedicated instance per agent, with a pinned
Claude Code program and its ACP adapter from the public package registry, in a home of
its own; Uffici writes that instance's settings file every time it starts, and nobody uses
it for their own work. Every command runs in Claude Code's own sandbox, confined to the
agent's working folder with no network; the program's file tools are held to the same
folder by a hook the plugin installs, and the plugin declines any permission request that
still arrives. The instance signs in with an Anthropic API key, written by `uffici sign-in`
into the instance's home and read by the program alone, never by Uffici. Uffici does not
offer a Claude plan's own login to its customers: Anthropic does not allow a third party
to offer it without its approval. On Linux the
sandbox needs `bubblewrap` and `socat`, which
[prepare the sandbox](#prepare-the-sandbox-on-linux) installs.

## How the Grok Build plugin works

It follows the same design: a dedicated instance per agent, with the Grok Build program
pinned by version and by its own checksum, downloaded from xAI's published download
location by setup, in a home of its own. The program speaks ACP itself, so there is no
adapter: a small launcher in the plugin starts one program process, with a home of its
own, for each open conversation, and Uffici writes the instance's configuration every time
it starts. Every command runs in the program's own sandbox, confined to the agent's
working folder with no network, and the plugin declines any permission request that still
arrives. The instance signs in with an xAI API key, written by `uffici sign-in` into the
instance's home and read only by the launcher that starts the program, never by Uffici;
the sandbox denies that file to every command. Where the platform offers it, an agent
can sign in with a Grok plan instead: `uffici sign-in` runs the program's own device login,
and the plugin keeps that sign-in in the instance's home, outside every conversation's home
and denied to every command, renews it at xAI and never sends it to the platform; moving
back to a key, signing in again or `uffici uninstall` ends it at xAI. It runs on Linux amd64 only (Ubuntu 24.04
and Debian 13), where the sandbox needs `bubblewrap`, which
[prepare the sandbox](#prepare-the-sandbox-on-linux) installs.

## What works today

- The agent answers a conversation through the instance, with the model its settings
  name.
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
- Clean-up: at start and every six hours the plugin asks Uffici, through the
  companion, which of its conversations were deleted for good or no longer have the
  agent. For each, it closes the session, removes the instance's session history and
  then — through the companion, which asks Uffici again itself — the conversation's
  working folder. A conversation in the Trash keeps both. Removing the history of one
  conversation removes the instance's whole session history, so its other
  conversations start a new session the next time they are answered, from their
  history in Uffici. Every working folder on the machine is checked too, held or not.
  `uffici doctor` reports the sessions held, the folders with no session whose
  conversations Uffici has not recognized for 30 days (as of the last pass), the
  sessions held for such conversations, and the last pass.
- Settings: a person who manages agents sets the agent's model, its reasoning effort,
  its web search, its network, extra folders its commands may read or change and its
  approvals, on the agent's page in your Uffici portal. The instance applies a change when it restarts
  between answers, and the page shows, per setting, whether it is in force on each
  machine. `uffici doctor` lists every setting not at its default, and
  `uffici doctor --reset-settings` clears the settings the machine kept.
- Local policy: the machine's owner caps the network, the extra folders and the approvals in
  `policy.json` in the companion's home, which `uffici setup` writes from the answers given at
  the terminal. A setting above the cap is refused and runs its default. The agent's page
  shows it as not applied, and `uffici doctor` shows the cap. With no file nothing is capped.
- Moving the agent to another organization removes the instance's sessions and the
  working folders the companion created, and signs the instance out, the next time the
  machine connects. `uffici uninstall` removes them too, with everything else the
  companion created.

Not yet:

- **Signing in through `uffici sign-in`.** Setup does not ask you to sign in yet, and
  `uffici sign-in` does not do it: sign the instance in with Codex's own command, as
  [Sign the instance in](#sign-the-instance-in) shows.

## Approvals

An agent's approvals setting is `never` by default: nothing asks a person before a
command runs, and a command that needs more than its confinement is refused. When a
person who manages agents sets it to ask, a command the instance
wants to run outside its sandbox is sent to Uffici as an approval, the turn ends, and
the agent tells the person it asked. Every other request the instance makes — a file
edit outside the folder, a network host — is refused, and the turn ends. What a person
should know before allowing a command:

- Only a person who manages agents can allow a command, and only once.
- The command is shown whole, as the instance's request carries it — never a shortened
  title.
- An allowed command runs with the full rights of the account the agent runs under. It
  can use the network, read and change that account's files — including the sign-in
  and Uffici key of every agent that runs under the same account — and run programs
  the agent wrote.
- A program the command starts can keep running after the agent restarts.
- After an allowed command the plugin stops the instance and rebuilds its
  configuration before anything else runs. What the command changed elsewhere is not
  undone, and the instance's own files in its home — its conversation histories, its
  sign-in, its databases — are never rebuilt.
- The plugin lets the command run only when the instance asks for exactly the same
  text again. Whether the model repeats an allowed command byte for byte is the
  model's; the plugin cannot make it so. It has been tested on Linux only: on Ubuntu
  24.04, in 10 runs of one kind of task — a short command writing one file beside the
  conversation's folder — the instance asked every time, and its second request was
  the same, byte for byte, every time (5 times after the instance restarted, 5 times
  without). It has not been tested on macOS, nor with any other kind of task. When the
  instance asks again with different text, a person is asked again.
- An allowance not used within Uffici's window is gone, and the agent asks again. One
  that was being used when its answer was lost, or when the plugin stopped, is spent.
- The plugin keeps only the approvals' identifiers on the machine, never a command's
  text, and never writes a command into its logs.

## Requirements

- macOS on Apple silicon, or Ubuntu 24.04 or Debian 13 on amd64 (Debian 13 is verified by
  hand, in an LXC container with nesting turned on). Linux on arm64 is not supported yet.
  Setup refuses every other system before it pairs, saying so: another Linux distribution
  or release, Linux under WSL and an Intel Mac too. `uffici upgrade` makes the same check,
  so a machine already installed on another system keeps the plugin it has and takes no
  newer one. On Linux, [prepare the sandbox](#prepare-the-sandbox-on-linux) once before
  you install.
- Node.js 24 or later, and npm 11 or later, which comes with it — on a Mac, the arm64
  build: an x64 Node.js under Rosetta is refused as an Intel Mac. If you do not have
  them, install Node.js the way you prefer: <https://nodejs.org/en/download>.
- A direct connection to the public package registry, `registry.npmjs.org`: the
  install uses no proxy and no custom certificate.
- The Uffici companion, which installs this plugin.
- Room for it. On one Debian 13 machine the companion's service peaked at about
  290 MiB of memory, and its folder, `~/.uffici`, with the instance and its pinned
  Codex, took 464 MiB of disk. Those are one run's measurements, not a guarantee.

### Prepare the sandbox on Linux

On Linux the sandbox that confines the agent's commands cannot start until
`prepare-linux-sandbox.sh` has been run once as root. It ships in the plugin's release
archive, and its source is [dev/prepare-linux-sandbox.sh](dev/prepare-linux-sandbox.sh).
It installs the `bubblewrap` and `socat` packages if they are missing (Claude Agent's
sandbox needs both; Codex's and Grok Build's need `bubblewrap`). Where AppArmor restricts
unprivileged user namespaces, as on Ubuntu 24.04, it also writes and loads the AppArmor
profile `/etc/apparmor.d/bwrap`, which lets `/usr/bin/bwrap` create user namespaces; on
Debian 13 nothing restricts them, and it installs bubblewrap only. Running it again
changes nothing.

Take it out of the latest release's archive, checked against the release's checksum list,
read it if you like, and run it. The checksum catches a damaged download; it is not a
signature check (setup checks the release's signature when it installs the plugin):

```sh
base=https://github.com/uffici-ai/uffici-for-acp/releases/latest/download
curl -fsSLO "$base/uffici-for-acp-codex.tar.gz" && curl -fsSLO "$base/checksums.txt"
sha256sum -c --ignore-missing checksums.txt
tar -xzf uffici-for-acp-codex.tar.gz --strip-components=1 uffici-for-acp-codex/prepare-linux-sandbox.sh
sudo sh prepare-linux-sandbox.sh
```

Then confirm as yourself, without `sudo`. This changes nothing, and prints `can start`
or what is missing:

```sh
sh prepare-linux-sandbox.sh --check
```

In a Docker container, the sandbox starts only when the container was started with
both `--security-opt seccomp=unconfined` and `--security-opt apparmor=unconfined`. In a
Proxmox LXC container, turning on the container's nesting feature was enough.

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

The installer puts `uffici` in `~/.local/bin`. If that folder is not on your PATH, run
it by its full path, for example `~/.local/bin/uffici doctor`. On Linux the companion
runs as a systemd user service; setup turns on lingering for your user, so it keeps
running after you log out. If setup says that was refused, run
`sudo loginctl enable-linger "$USER"` once.

### Sign the instance in

Sign the instance in once, before it answers, as the user who ran the install command,
in a terminal window:

```sh
uffici sign-in
```

It prints a notice, then asks how Codex signs in: a ChatGPT account in a browser on this
machine (offered on macOS, at the machine's own desktop) or with a code entered in a browser on
any device, an OpenAI API key, or a Codex access token — or skip. Each way runs the release's
own Codex `login` inside the instance's home, never your own `~/.codex`. A key or token is
read with echo off by a system tool and handed straight to Codex; no Uffici program reads
it. `uffici sign-in --print-command` prints the commands, one per way, to run yourself.

The sign-in stays in a file in the instance's `codex-home`, never in the system's
keychain: every way names that store. Uffici never reads, holds or passes it. The account you sign in with is billed for what the instance's model uses.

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
