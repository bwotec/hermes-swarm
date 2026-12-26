# ADR 0013: Tell a working Member that a post calls it

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

A Member reads the Board when it starts and before it delivers. A post that calls it in between waits, and a small model often delivers without looking. In a test with two small models, 1 of 20 Members read such a post before they delivered. With one line in the next request to the model it was 19 of 20. A larger model read it in 5 of 5 with and without the line.

The first advice after that test was not to build it, because the larger model does not need the line and the host makes every conversation pay a little. The owner decided to build it, on by default, with a switch and a short explanation at the switch.

## Decision

While a Member works, a new post that calls it by name, by group or with `@all` adds one line to its next request:

> [swarm-board] Post #12 calls you. Read it with swarm_read before you deliver. This is an automatic line of the plugin, not a message from the operator.

- **What it says.** The number of posts and up to five post numbers. Never a word or the author of a post.
- **Which posts.** Unread is the rule that the Board already has. Only posts written since the Run began count: the Cursor of a new Member stands at 0, so every old `@all` would call it. Its brief, its own posts and `[system]` posts give no line.
- **How many.** One line for a post, five lines for a Run, also when `swarm_read` is refused.
- **Who.** The runtime task id decides, never a text. The Lead, other subagents and every other conversation get no line, and their requests keep the same bytes.

### Where the line stands

The host does not store the line, so the plugin puts it back at the same place, with the same bytes, in every later request. It finds the place by the id and the digest of the tool result there, never by a bare index. When a compaction removed that result, the line goes too. It never moves: a line at the end of each request cost 1.83 times as much on OpenAI.

| Route | Form | Why |
| --- | --- | --- |
| The Anthropic format, and every Claude model on any route | a text block at the end of the last tool result, after the untouched result | A message of its own ends the thinking turn. Opus before 4.5, Sonnet before 4.6 and Haiku before 5.5 then lose the cache from the first thinking block on, and the Claude subscription plugin reports the same loss on its route. This form measured 1.01 times the cost, and claude-haiku-5-5 read in time in 10 of 10. |
| Every other route | a message of its own after the tool results | gpt-6-luna often ignored the other form. |
| The `moa` provider, and any format that the plugin does not know | no line | It builds its own requests, or the place cannot be found. |

Codex gets a message of its own. Its requests pass the same door, carry the whole input each time (`store: false`) and keep their cache key, so each request with a line is still the start of the next one.

A result without text, such as an image alone, gets no line. The next step gets it.

### A line that was sent never goes away

Opus 5.6, Sonnet 5.6, Fable 5.2 and other new Claude models sign their thinking together with everything before it, and answer 400 when that part changes later ([prefix checks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)). Hermes stores the signed blocks and sends them again when a subagent is continued, also after a restart. A line that is missing then would make requests fail, exactly when a stopped Member is resumed.

So each line is written to the store once, before it goes out: one `call_notice` audit row with the text of the line, the id and digest of the result, the Run and the runtime task. No word of a post or of a result is in it, and the schema does not change. When that write fails, no line is sent. A request without a new line writes nothing. After a restart, a reload or a continue, the plugin reads the rows of that Member once and puts the lines back. They also stay after the setting is turned off, a kill and a close, until the Run ends.

The row is no act of anybody, so History, the `swarm.json` export and `hermes swarm-board history` leave it out. Retention removes it with its Swarm.

### The door in the host

The only way into a request is the `llm_request` middleware. Hermes copies the request of **every** conversation while any plugin has a callback there. So the callback is registered when a Member starts to work and disposed when no working Member needs it, through the public `ctx.register_middleware` and the handle that it returns. `register(ctx)` stays inert. It works in Hermes 1.0.0 and in the installed version, in the process of Hermes and in the plugin host.

- `provides_middleware` in `plugin.yaml` names only `tool_request`: `hermes plugins validate` compares that list with what `register(ctx)` registers.
- The callback is disposed from a hook, never from the callback. Hermes walks its list at that moment and would skip the callback of another plugin.
- The lookup is a few indexed reads in one read transaction, limited to 100 ms, and waits 50 ms at most for a lock. After any failure the request goes out without a new line.

### The hint about the time limit

The same line carries one other text. When the host ends a second command of one Run at its time limit, the next request has this hint, alone or before the text about a post:

> [swarm-board] A second command of this Run hit the time limit of the host. Run quick checks apart from the long work, save the output of the long work to a file, and look whether the earlier command still runs before you start it again. This is an automatic line of the plugin, not a message from the operator.

- **What counts.** Only what the host reports: exit code 124 together with its own last line for `terminal`, the status `timeout` for `execute_code`, and its error type `tool_timeout` when it gave up on the call itself. In three days of recorded work, 3,260 results of commands spoke of a timeout and were none.
- **How often.** Once in a Run, in every role. It is not one of the five lines about posts.
- **What is kept.** The count, in memory. The record of the line has a mark `hint` and the fixed text, never a command, a path or an output. The schema does not change.
- **Why no other sign of trouble.** In a replay of 63 recorded moments, loops, repeated errors and red tests were mostly normal work. The second time limit was real trouble each time.

## What other conversations pay

Their requests keep the same bytes in all three formats. On a host with a load of 17, the median time added to each request was:

| | 100 KB | 500 KB | 1 MB |
| --- | --- | --- | --- |
| No Member works, or the setting is off | under 0.1 ms | under 0.1 ms | about 0.1 ms |
| A Member works | 4 ms | 5 to 7 ms | 7 to 12 ms |

Almost all of it is the copy that Hermes makes. A single request took up to 135 ms. The first line, with its record, took 13 to 36 ms.

## Rejected options

- **A line at the end of each request.** It costs 1.83 times as much on OpenAI.
- **A steer.** Hermes stores it as a message of the user, and a plugin in the gateway has no public way to send one.
- **Text in the result of a tool, through a hook.** ADR 0001 forbids it. The line at the end of a result is only in the outgoing copy.
- **Lines only in memory.** A restart would lose them. In a run with a strict stand-in for the API, each later request of a continued Member then failed once.
- **A callback that is always registered.** Every conversation would pay all the time.

## Not known

- The Claude subscription and Codex were not measured with real calls. The form for Claude was checked on the wire, with the real Claude Code and a stand-in for the API.
- In the test, Gemini and OpenCode Go lost the cache of three requests with a line that stays. The cause is not known.
- After a crash, a stop can fit two Runs (ADR 0009). The Run then stays open, and the callback with it, until the Swarm is closed or Hermes restarts.
- A plugin reload in the instant between a tool step and the next request leaves that one request without its lines.

## The way back

Set `call_notice` to `false`. New lines stop at the next request of each Member, without a restart. The callback goes when no working Member has a line.
