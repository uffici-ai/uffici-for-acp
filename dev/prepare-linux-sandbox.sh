#!/bin/sh
# Make a Linux machine able to start the command sandbox that the uffici-for-acp
# plugin relies on (bubblewrap, in an unprivileged user namespace, and socat for the
# Claude Agent). Written for
# Ubuntu 24.04; on a system whose kernel does not restrict unprivileged user
# namespaces through AppArmor (Debian 13, for one) only bubblewrap is needed.
#
# Usage:
#   prepare-linux-sandbox.sh --check   change nothing; exit 0 if the sandbox can start,
#                                      3 if it cannot (one line names what is missing)
#   prepare-linux-sandbox.sh           apply the steps (needs root), then run the check
#
# Exit codes: 0 can start · 3 cannot start · any other code a failed step.
# The steps are the ones a deciding test on such a machine ran; nothing else.
# Running it twice changes nothing the second time.
set -eu

# SANDBOX_TEST_ROOT is for this script's own tests only: a folder standing in for /.
ROOT=${SANDBOX_TEST_ROOT:-}
PROFILE=$ROOT/etc/apparmor.d/bwrap
BWRAP=$ROOT/usr/bin/bwrap
SOCAT=$ROOT/usr/bin/socat
RESTRICT=$ROOT/proc/sys/kernel/apparmor_restrict_unprivileged_userns
LOADED=$ROOT/sys/kernel/security/apparmor/profiles

profile_text() {
	cat <<'PROFILE_EOF'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
PROFILE_EOF
}

check() {
	if [ ! -x "$BWRAP" ]; then
		echo "cannot start: bubblewrap is not installed ($BWRAP missing)"
		return 3
	fi
	# The same namespaces the sandbox asks for: a new user namespace and an empty network.
	if out=$("$BWRAP" --ro-bind / / --unshare-user --unshare-net true 2>&1); then
		echo "can start"
		return 0
	fi
	case "$out" in
	*RTM_NEWADDR*) echo "cannot start: AppArmor refuses bubblewrap a user namespace ($PROFILE missing or not loaded)" ;;
	*"No permissions to create new namespace"*) echo "cannot start: user namespaces are not allowed here (a container started without seccomp=unconfined and apparmor=unconfined)" ;;
	*) echo "cannot start: bubblewrap failed: $(printf '%s' "$out" | head -n 1)" ;;
	esac
	return 3
}

if [ "${1:-}" = "--check" ]; then
	set +e
	check
	exit $?
fi
if [ "$#" -gt 0 ]; then
	echo "usage: $0 [--check]" >&2
	exit 2
fi

if [ "$(id -u)" -ne 0 ]; then
	echo "applying the steps needs root: run it with sudo, or run --check alone" >&2
	exit 2
fi

# 1. bubblewrap from the distribution's own archive, and socat, which the Claude Agent's
#    sandbox relays its traffic through (Codex does not use it).
if [ ! -x "$BWRAP" ]; then
	DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y -qq bubblewrap >/dev/null
fi
if [ ! -x "$SOCAT" ]; then
	DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y -qq socat >/dev/null
fi

# 2. An AppArmor profile that allows /usr/bin/bwrap a user namespace, which Ubuntu
#    24.04 otherwise refuses (kernel.apparmor_restrict_unprivileged_userns = 1).
#    Only where that restriction is in force: elsewhere (Debian 13, a container whose
#    host does not set it) nothing refuses bubblewrap, and AppArmor's tools may not
#    even be installed.
if [ "$(cat "$RESTRICT" 2>/dev/null || echo 0)" = "1" ]; then
	if ! command -v apparmor_parser >/dev/null 2>&1; then
		echo "cannot start: AppArmor restricts user namespaces here, and apparmor_parser is not installed to load $PROFILE (install the apparmor package, then run this again)" >&2
		exit 3
	fi
	want=$(profile_text)
	if [ ! -f "$PROFILE" ] || [ "$(cat "$PROFILE")" != "$want" ]; then
		printf '%s\n' "$want" >"$PROFILE"
		apparmor_parser -r "$PROFILE"
	elif ! grep -q '^bwrap ' "$LOADED" 2>/dev/null; then
		apparmor_parser -r "$PROFILE"
	fi
fi

set +e
check
exit $?
