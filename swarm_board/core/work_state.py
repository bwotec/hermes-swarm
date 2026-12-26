"""What GitHub says about the work of each Member, and what stays in its line once that is known.

A fact holds text of strangers, already shortened and cleaned by the reader that made it.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from typing import Literal

from .models import MemberRole
from .work_refs import WorkRef

PullState = Literal["open", "draft", "merged", "closed"]
IssueState = Literal["open", "closed", "not_planned"]
# The repository in lower case with a number or a sha. GitHub counts issues and pull requests together.
WorkKey = tuple[str, int | str]


@dataclass(frozen=True, slots=True, kw_only=True)
class PullFact:
    """One pull request. Times are seconds since 1970; `at` is when its state began."""

    repo: str
    number: int
    state: PullState
    title: str | None
    author: str | None = None
    at: int | None = None
    closed_at: int | None = None
    head: str | None = None
    base: str | None = None
    additions: int | None = None
    deletions: int | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class IssueFact:
    """One issue with the pull requests that close it, the likeliest first."""

    repo: str
    number: int
    state: IssueState
    title: str | None
    author: str | None = None
    at: int | None = None
    closed_at: int | None = None
    pulls: tuple[PullFact, ...] = ()


@dataclass(frozen=True, slots=True, kw_only=True)
class CommitFact:
    """One pushed commit with the pull requests that hold it, the likeliest first."""

    repo: str
    sha: str
    title: str | None
    author: str | None = None
    at: int | None = None
    pulls: tuple[PullFact, ...] = ()


WorkFact = IssueFact | PullFact | CommitFact
# None for what GitHub does not know. A key that is missing was not answered.
WorkFacts = Mapping[WorkKey, WorkFact | None]


def ref_key(ref: WorkRef) -> WorkKey:
    return ((ref.repo or "").lower(), ref.value)


def fact_key(fact: WorkFact) -> WorkKey:
    return (fact.repo.lower(), fact.sha if isinstance(fact, CommitFact) else fact.number)


def settled(
    refs: Iterable[WorkRef],
    facts: WorkFacts,
    *,
    brief: Iterable[WorkRef],
    role: MemberRole,
    joined_at: int,
) -> tuple[WorkRef | WorkFact, ...]:
    """The line of one Member: its references as GitHub knows them, with the pull requests that no post
    names and without the work of others. A reference that was not answered stays as it is."""
    refs = tuple(refs)
    named = {ref_key(ref) for ref in brief}
    answered = [fact for ref in refs if (fact := facts.get(ref_key(ref))) is not None]
    # A pull request that another item links is an answer about its number too.
    linked = {
        fact_key(pull): pull for fact in answered if not isinstance(fact, PullFact) for pull in fact.pulls
    }
    # Without an answer an issue and a pull request can have one number, so such a reference is its own key.
    line: dict[WorkKey | WorkRef, WorkRef | WorkFact] = {}
    commits: list[CommitFact] = []

    def before_the_member(fact: IssueFact | PullFact) -> bool:
        return fact.closed_at is not None and fact.closed_at < joined_at and fact_key(fact) not in named

    def add(pull: PullFact) -> bool:
        if before_the_member(pull):
            return False
        line[fact_key(pull)] = pull
        return True

    for ref in refs:
        key = ref_key(ref)
        if key not in facts and key not in linked:
            line[ref] = ref
            continue
        fact = facts[key] if key in facts else linked[key]
        if isinstance(fact, CommitFact):
            commits.append(fact)
        elif fact is not None and not before_the_member(fact):
            line[key] = fact
    if role != "scout":
        for issue in [item for item in line.values() if isinstance(item, IssueFact)]:
            for pull in issue.pulls:
                add(pull)
    for commit in commits:
        if role == "worker" and commit.at is not None and commit.at < joined_at:
            continue  # its base
        shown = next((pull for pull in commit.pulls if fact_key(pull) in line), None)
        if shown is None and role == "verifier":
            continue
        if shown is None:
            shown = next((pull for pull in commit.pulls if add(pull)), None)  # the first one that counts
        line[fact_key(commit)] = commit if shown is None else replace(commit, pulls=(shown,))
    return tuple(line.values())
