# The persistent devnet for `just dev`, which starts this as the leader of its
# own process group. Records that group in .devnet.pgid, then becomes the
# `yaci-devkit` wrapper, so the wrapper, yaci-cli and every component share it
# and `just clean` (scripts/devnet-stop.sh) stops this launch and nothing else.
#
# Run from devnet/ (no exec bit; see the interface contract).
set -eu

if [ "$(ps -o pgid= -p $$ | tr -d ' ')" = "$$" ]; then
  echo "$$" > .devnet.pgid
else
  echo "! Not in a process group of its own: 'just clean' will not stop this devnet; stop it with Ctrl-C."
fi
# shellcheck disable=SC2086 # empty, or two words
exec yaci-devkit up --enable-yaci-store ${YACI_NODE_PORT:+--port $YACI_NODE_PORT}
