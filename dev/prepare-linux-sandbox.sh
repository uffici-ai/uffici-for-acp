#!/bin/sh
# Make an Ubuntu 24.04 machine able to start the command sandbox that the
# uffici-for-acp plugin relies on (bubblewrap, in an unprivileged user namespace).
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

PROFILE=/etc/apparmor.d/bwrap
BWRAP=/usr/bin/bwrap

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

# 1. bubblewrap from Ubuntu's own archive.
if [ ! -x "$BWRAP" ]; then
	DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get install -y -qq bubblewrap >/dev/null
fi

# 2. An AppArmor profile that allows /usr/bin/bwrap a user namespace, which Ubuntu
#    24.04 otherwise refuses (kernel.apparmor_restrict_unprivileged_userns = 1).
want=$(profile_text)
if [ ! -f "$PROFILE" ] || [ "$(cat "$PROFILE")" != "$want" ]; then
	printf '%s\n' "$want" >"$PROFILE"
	apparmor_parser -r "$PROFILE"
elif ! grep -q '^bwrap ' /sys/kernel/security/apparmor/profiles 2>/dev/null; then
	apparmor_parser -r "$PROFILE"
fi

set +e
check
exit $?
