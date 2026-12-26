# ADR 0009: Match stops to Run starts

Status: accepted, 2026-12-18

## Context

A child can finish and become resumable before its Wave joins. Hermes fires
`subagent_stop` at the join. A `continue` reuses the session and subagent ids,
so the newest Run can still be working when the first stop arrives. The reverse
order is also possible. Neither counting stops nor assuming the first stop is
the Wave's works when a hook is missing or arrives out of order.

In Hermes 1.0.0 and the installed runtime, `agent/subagents/results.py`
(lines 383–388 and 399–406 respectively) supplies integer `duration_ms` but no
attempt id. The parent turn is read at delivery, not pinned at dispatch.
`continuation.py` starts one task. Its elapsed time ends before cleanup and
normally excludes very little time before delivery. A multi-task Wave's elapsed
time excludes the wait for siblings, which can be minutes.

## Decision

Keep the schema. Use the runtime child session id and match inside the stop
transaction. A superseded Run is owed a stop only if its immediate successor
for that Member uses the same session, its result is `unknown` and its latest
`run_stop` audit entry marks supersession. This distinguishes an
unrecognized native status from a missing stop. If no earlier stop is owed,
or duration is missing or zero, close the latest open Run as before.

Otherwise subtract the duration from the hook time. A continuation fits if the
result falls between two seconds before and ten seconds after its recorded
start, inclusive. Two seconds allow for integer timestamps and rounding. On
one host, 35 single-task units showed offsets of 0.02 to 2.22 seconds. Ten
seconds allows additional dispatch and finalization delay, not a host guarantee.
The first Run has no upper bound on the offset. The duration must fit any
superseded Run's span, allowing two seconds for rounding.

- If only the open Run fits, close it normally.
- If only earlier Runs fit, record the result on the newest matching Run,
  preserving its supersession time and unread flag. Audit it as `late`. Do not
  change the Member, its activity tracking or its pending model route.
- If both fit, **leave both alone**. A Wave joining after roughly the first
  execution's duration since the continue began looks just like an own stop.
  A sibling stop is not reliable evidence: the sibling may be untracked or
  its hook may not have fired yet. Guessing could end a live Run. Even an own
  stop can be ambiguous when its duration fits the first Run. A later distinct
  stop can still match, but there is no repair pass. A silent open Run reads
  `run_unconfirmed` after 15 minutes, or 1.5 times `stall_minutes` when that is
  longer. Check the native task before resuming it.
- If neither fits, leave active work alone. After Swarm close a refused start
  cannot get its own row. Retain the session fallback if nothing fits and a Run
  remains open. A killed Member stays killed.

## After a crash

Hermes fires `subagent_stop` from the child object in memory that
`subagent_start` announced, so both come from one process. In the installed
runtime `_fire_subagent_stop_hooks` in `agent/subagents/results.py` is the only
place that fires it. Children run on threads of that process, and the recovery
at the next start (`recover_abandoned_delegations`) reports what was cut without
the hook. When the process is gone, the stop of its Runs can never arrive.

So each Run names the Hermes process that announced it: a random name, kept as
`process` in the detail of its `run_start` audit entry. The export of a Swarm has
the name; the History that the pane and the command line show leaves it out. A
Run that names another process than the one that sends this stop is never its
target, neither a superseded Run nor the open one, also when the duration is
missing or zero. After a crash the stop of a resumed Member closes its open Run,
also when that Run is shorter than the interrupted one, which keeps its end time
and its `unknown` result. Two live processes on one store, such as a gateway and
a Lead on the command line, are kept apart in the same way: when they take turns
on one child, a stop of one leaves the open Run of the other alone. Within one
process nothing changes.

The fallback after Swarm close is the one exception. A refused start has no Run
of its own, so its stop still closes the Run that is open, whichever process
announced it.

- The name is kept on the interpreter, not in a module of the plugin: a reload
  replaces the modules while Runs go on, and their stops still arrive.
- The isolated plugin host (`plugins.isolation: host`) has no name. Hermes can
  start that process again while its own children work, so a new host proves
  nothing. The rules above hold there without this one.
- A Run without a name, from there or from an earlier version, counts as owed.

The start of the gateway, which marks interrupted Runs elsewhere, does not
serve here: it ends no child of a Lead on the command line. A process id with
its start time cannot be read on every platform with the standard library.

## The Member's own end

`subagent_stop` waits for the whole dispatch, so a Member that ended after four
seconds looked busy until its longest sibling ended. Hermes fires `on_session_end`
at the end of each turn of a child, in the process of its start, before the
cleanup of the child and before the stop. So the plugin ends the open Run there,
with everything that an end writes: time, outcome, kind of a failure, one
`run_stop` audit entry, the state of the Member.

- **Marked.** Until the host's stop comes, the ended Run holds the word
  `awaits_stop` in `summary_redacted`, which is empty on every other ended Run.
  The schema does not change. An older build reads an unknown word as empty.
- **Confirmed.** The stop takes the word away. When its outcome is another one, it
  replaces the outcome of the Run and of its audit entry. The end time stays, and
  no second entry is written.
- **Taken back.** `pre_llm_call` of the same session and task is another turn of
  the same Run, such as the retry for an `output_schema`. The Run is open again,
  and its audit entry and the times of the Plan that the end wrote are deleted. A
  start (`subagent_start`) takes nothing back, also when the Board refuses it.
- **Matching.** A marked Run is owed its stop like a superseded one, with the
  rules above and only in its own process. It ends no live work to confirm one, so
  three rules are wider. The span of a marked Run has ten seconds for the cleanup.
  A continued Run fits by its length, however late the stop is. And when a stop
  fits two Runs, a marked one with the same outcome takes it.
- **A late Check-in.** When the start got no Run, the Check-in begins it, and the
  host counts from earlier. The start hook saw that start, so the `checkin` audit
  entry of such a Run holds it (`host_start`), with the `run_id` and the
  `process`. No reader of the History gets these three, the export included. The stop is matched by that start, and by at least the length of the
  Run, because the child was at work by then. A Run of a Check-in without these
  facts, from an earlier version, is matched by its own start.
- **A refused start.** A `continue` that the Board refused (a retired Member, a
  closed Swarm, a busy store) has a stop and no Run. The plugin keeps in memory
  the last starts of a session and whether a Run came of each. A stop from two
  seconds before to ten seconds after a start without a Run is its stop, and gives
  no result to a Run that ended. It still closes an open Run as described above.
- **After a crash** between the two reports the Run has its own outcome and its
  own end time. The mark stays and does nothing: no later process confirms it.

Hermes takes a `continue` once the cleanup of the child is over, a moment after
the end. No event says when, and the stop is the first one that proves it. So a
text that tells the Lead to continue the Member (the summary, `status`, the warning
of a post) waits for the stop. A stop that never comes holds it back no longer than
a later start of the gateway, a Stall, or the time that makes an open Run silent. For
the warning of a post it is always 15 minutes.

Where the event does not come, the stop ends the Run as before: at a time limit of
Hermes, whose stop is first, and on Hermes 1.0.0 after a failure that ends a turn
early. A plugin that was loaded again between the end and another turn of the same
Run does not take the end back.

## Limits

With `compression.in_place` off in Hermes (it is on by default), a compaction gives
a child another session id. Then neither its own end nor its stop finds the Run,
which stays open until the Member is continued or retired.

A stop ends nothing when the start of its execution was not recorded and the open
Run belongs to another process, for example one that crashed. That happens when
the store refused the write of the start, or when the Member was killed. The Run
then stays open. A Member that was not killed reads as interrupted or silent, and
its next recorded start supersedes the Run.

Two Runs can both fit one stop also with a marked Run. Example: a first execution
of 30 seconds, a `continue` at 31 that Hermes ends at its time limit at 66, and the
stop of the first dispatch at 100. The stop at 66 fits both, so it is left alone.
The Member looks at work until its own end comes, and that Run keeps
`interrupted` instead of the timeout. In the same way, the stop of a first start
that never got a Run can confirm the Run of a later one when their lengths agree.

A delayed one-task stop outside the measured slack may look like a Wave stop.
A repeated stop with no earlier debt still uses the normal session fallback;
a repeat after all Runs closed has no effect. A rotated session cannot identify
its old Run. The bounded lifecycle model assumes exact matching, not these
timing guarantees. Hook tests cover actual millisecond inputs and ambiguity.
