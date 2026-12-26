"""What can be lost when Members are retired or their Swarm is closed, read from one snapshot of the store."""

from __future__ import annotations

from collections import Counter
from collections.abc import Collection
from dataclasses import dataclass

from .failures import RunFailure, stored_failure
from .models import COORDINATOR_NAME, EndStatus
from .projection import DONE_MARKER, MemberFacts, SwarmSnapshot, opening_marker
from .run_worktree import RUN_WORKTREE_ACTION, RunWorktree, stored_worktree


@dataclass(frozen=True, slots=True)
class MemberLeftover:
    """One Member with a Run: how its last Run ended, and its delivery when it declared a worktree."""

    name: str
    subagent_id: str | None
    end_status: EndStatus | None  # None while its last Run is open
    failure: RunFailure
    unaccepted_worktree: bool
    delivery_seq: int | None
    reported: RunWorktree | None


def _accepted(facts: MemberFacts, runs: int) -> bool:
    """The Board shows it as accepted, or the Lead accepted it while a verifier is still to answer.

    The store keeps whole seconds: a later Run that starts in the second of the delivery can be newer than
    the acceptance, so it is not taken as covered.
    """
    verdict, post = facts.verdict, facts.latest_post
    if verdict is None or verdict.kind == "rejected":
        return False
    if runs > 1 and post is not None and facts.latest_run_started_at == post.created_at:
        return False
    return verdict.kind == "accepted" or COORDINATOR_NAME in verdict.by


def member_leftovers(
    snapshot: SwarmSnapshot, names: Collection[str] | None = None
) -> tuple[MemberLeftover, ...]:
    """Every Member that had a Run, those not retired first. `names` limits it.

    The snapshot needs its audit events and all of its messages.
    """
    last_run = {run.member: run for run in sorted(snapshot.runs, key=lambda run: run.id)}
    run_count = Counter(run.member for run in snapshot.runs)
    deliveries = {
        post.author: post.seq
        for post in snapshot.messages
        if post.kind == "post" and opening_marker(post.text) == DONE_MARKER
    }
    failures: dict[int, RunFailure] = {}
    reports: dict[int, RunWorktree | None] = {}
    for event in snapshot.audit_events:
        run_id = event.detail.get("run_id")
        if not isinstance(run_id, int):
            continue
        if event.action == "run_stop":
            failures[run_id] = stored_failure(event.detail)
        elif event.action == RUN_WORKTREE_ACTION:
            reports[run_id] = stored_worktree(event.detail)
    found: list[MemberLeftover] = []
    for member in sorted(snapshot.members, key=lambda member: member.run_state == "killed"):
        run = last_run.get(member.name)
        if run is None or member.name == COORDINATOR_NAME or (names is not None and member.name not in names):
            continue
        found.append(
            MemberLeftover(
                name=member.name,
                subagent_id=run.subagent_id or member.subagent_id,
                end_status=None if run.ended_at is None else run.end_status or "unknown",
                failure=failures.get(run.id, RunFailure()),
                unaccepted_worktree=member.workspace_policy == "worktree"
                and not _accepted(snapshot.facts[member.name], run_count[member.name]),
                delivery_seq=deliveries.get(member.name),
                reported=reports.get(run.id),
            )
        )
    return tuple(found)
