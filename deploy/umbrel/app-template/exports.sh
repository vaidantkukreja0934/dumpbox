#!/bin/sh
# Stable, purpose-specific session secret for this Umbrel app install.
# Umbrel sources exports.sh before rendering docker-compose.yml. This value is
# not the owner's account password and is never displayed in the app store.
SESSION_VALUE="$(derive_entropy app-dumpbox-seed-session-secret)"
export DUMPBOX_SESSION_SECRET="$SESSION_VALUE"
