#!/bin/sh
# pd on the bot host: the bot's history (direct turns and its own talk) for agents, read-only.
# The phone's ops/pd calls it over ssh. See src/plugins/history/pd.ts.
cd "$HOME/app" || exit 1
exec "$HOME/node/bin/node" src/plugins/history/pd.ts "$@"
