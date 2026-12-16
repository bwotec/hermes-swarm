---
name: swarm
description: "Start a Swarm for a goal via swarm-board:coordinator."
---

# Swarm

Start a Swarm Board **Swarm** from `/swarm <goal>`.

## Rules

1. **Empty invocation.** When no text arrives with `/swarm`, answer only with the usage line `/swarm <goal>` and start nothing.
2. **Plugin required.** Before starting, check that the `swarm_admin` tool is available and load `swarm-board:coordinator` with `skill_view(name="swarm-board:coordinator")`. If `swarm_admin` is absent or `skill_view` fails, stop and tell the operator (do not run these commands) how to install and enable the Swarm Board plugin for this chat's active Hermes profile — substitute `<profile>` from your Hermes context and always include `-p <profile>` (including `-p default` when the profile is `default`; for a custom home, also export the chat's `HERMES_HOME` together with `-p <profile>`) rather than relying on the terminal's implicit profile:
   - `hermes -p <profile> plugins install bwotec/hermes-swarm --ref "${SHA:?}" --enable`, after setting `SHA` with the release tag lookup in the Install section of https://github.com/bwotec/hermes-swarm#install (or `hermes -p <profile> plugins enable swarm-board` if already installed, and enable the package in Hermes Desktop when using Desktop).
3. **Start the Swarm.** Treat the text arriving with `/swarm` as the goal as typed — no extra wrapper wording is needed. `/swarm` is the user's explicit request to start a Swarm for that goal, so start a Swarm even when `swarm-board:coordinator`'s general "Pick the right tool first" advice would otherwise keep a single task solo. Follow the loaded `swarm-board:coordinator` instructions to start the Swarm for that goal.
4. **Directive line first.** Put the `directive` line returned by `start`, unchanged and on a line of its own, in exactly two replies: your first reply after `start`, before dispatching or waiting on Members, and the closing summary after `close`. Never put it in progress replies. The kickoff text and the status line after the first dispatch are in the same turn, so put the `directive` line only in the kickoff text.
5. **Operator lessons.** When an optional operator skill named `swarm-ops` exists in this profile, load it with `skill_view(name="swarm-ops")` after `swarm-board:coordinator` and before starting the Swarm; without it, continue as above.
