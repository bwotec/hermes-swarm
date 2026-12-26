"""Shared job vocabulary for Members: route or role -> English job word and name slug.

The engine and the Desktop pane derive a Member's job from the same rules, so the
English job word stays consistent everywhere.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable, Set
from difflib import get_close_matches

from .models import MEMBER_NAME_RE, RESERVED_MEMBER_NAMES, is_name_of_the_lead

__all__ = [
    "JOB_LINES",
    "free_member_name",
    "is_job",
    "is_review_route",
    "job_key",
    "job_of_route",
    "job_slug",
    "member_job",
    "nearest_name",
    "next_member_name",
]

_MAX_NAME_LEN = 24

_ROLE_LABELS: dict[str, str] = {
    "coordinator": "Coordinator",
    "worker": "Worker",
    "verifier": "Verifier",
    "scout": "Scout",
}

# The routes whose unrostered task is suggested as a verifier. They choose a role, never a job word.
_REVIEW_ROUTES: frozenset[str] = frozenset({"review", "security", "judge", "adversary", "qa"})

# One job per route. The pane holds the same words in `JOB_BY_ROUTE` (desktop/plugin.js), and
# tests/fixtures/member-jobs.json holds both sides to them.
_ROUTE_LABELS: dict[str, str] = {
    "code": "Coder",
    "frontend": "Frontend",
    "review": "Reviewer",
    "adversary": "Adversary",
    "judge": "Judge",
    "security": "Security",
    "qa": "QA",
    "design": "Designer",
    "plan": "Planner",
    "orchestrate": "Orchestrator",
    "simplify": "Simplifier",
    "advisor": "Advisor",
    "observer": "Observer",
    "debug": "Debugger",
    "reverse": "Reverser",
    "ops": "Ops",
    "research": "Researcher",
    "audit": "Auditor",
    "inventory": "Cataloger",
    "data": "Analyst",
    "writing": "Writer",
    "translate": "Translator",
    "summarize": "Summarizer",
    "extract": "Extractor",
    "classify": "Classifier",
    "convert": "Converter",
    "media": "Media",
    "browser": "Browser",
    "chore": "Runner",
    "swarm": "Batch",
    "general": "Generalist",
}

# What each job is for, as the Lead reads it when it chooses. Four jobs are accepted and not offered:
# `general` is the same as no option, `orchestrate` starts subagents and a Member starts none, a Swarm has no
# seat that only watches (`observer`), and `advisor` needs a route of its own.
JOB_LINES: dict[str, str] = {
    "code": "Writes and changes source code and its tests.",
    "frontend": "Builds screens and their styles, and looks at the result.",
    "review": "Reads finished work against its contract and reports real defects.",
    "adversary": "Argues against a decision or a design before it is final.",
    "judge": "Compares finished candidates for one task and picks one.",
    "security": "Looks for ways to misuse the work, and proves each one safely.",
    "qa": "Uses the running result like its user and reports pass or fail.",
    "design": "Decides how something should be built, and builds nothing.",
    "plan": "Turns a decided goal into ordered steps with checks.",
    "simplify": "Finds what can go without loss.",
    "debug": "Repeats a failure and finds its cause.",
    "reverse": "Finds out what a program does from its binary.",
    "ops": "Changes servers, services and deployments with a known step.",
    "research": "Finds facts in outside sources and gives their links.",
    "audit": "Explains or assesses what exists now, and changes nothing.",
    "inventory": "Lists facts such as files, versions or settings, without a verdict.",
    "data": "Computes and checks numbers from structured data.",
    "writing": "Writes prose for people.",
    "translate": "Moves a text into another language with nothing added or lost.",
    "summarize": "Shortens given material without new facts.",
    "extract": "Takes named fields out of given material.",
    "classify": "Sorts given items into fixed groups.",
    "convert": "Changes a format and keeps the content.",
    "media": "Makes or edits pictures, sound and video.",
    "browser": "Completes a task on a website or in an app.",
    "chore": "Runs one small mechanical step and reports its output.",
    "swarm": "Does one slice of a large, repeated job.",
}

# The route name and the job word of each job, folded: what the Lead may write for it.
_JOB_OF_FORM: dict[str, str] = {
    form: route for route, label in _ROUTE_LABELS.items() for form in (route, label.casefold())
}
_MAX_COMPARED = 64  # characters; no name is longer, and the comparison is quadratic

_NON_SLUG_RE = re.compile(r"[^a-z0-9_-]+")


def _route_text(route: object) -> str | None:
    if isinstance(route, str):
        text = route.strip()
        if text:
            return text
    return None


def _role_text(role: object) -> str:
    return role.strip().lower() if isinstance(role, str) else ""


def _role_label(role: str) -> str:
    return _ROLE_LABELS.get(role, _ROLE_LABELS["worker"])


def is_review_route(route: str | None) -> bool:
    """Whether a route belongs to the review family. Ask this, never a job word, to choose a role."""
    return _route_text(route) in _REVIEW_ROUTES


def is_job(option: str | None) -> bool:
    """Whether this is exactly the name of a job of the table."""
    return option in _ROUTE_LABELS


def job_key(word: str) -> str | None:
    """The job that this word names in any case, by its name or its job word: ``Designer`` is ``design``."""
    return _JOB_OF_FORM.get(word.strip().casefold())


def nearest_name(word: str, routes: Iterable[str]) -> tuple[str, str] | None:
    """The offered job or the route that an unknown word is close to, after which of the two it is."""
    text = word.strip().casefold()
    if len(text) > _MAX_COMPARED:
        return None
    names = {route.casefold(): ("route", route) for route in routes}
    names |= {form: ("job", job) for form, job in _JOB_OF_FORM.items() if job in JOB_LINES}
    found = get_close_matches(text, names, n=1)
    return names[found[0]] if found else None


def job_of_route(route: str | None) -> str | None:
    """English job word for a route, or None when there is no route.

    The routes of the job table map to their fixed word; any other route name is
    returned as is.
    """
    text = _route_text(route)
    if text is None:
        return None
    return _ROUTE_LABELS.get(text, text)


def member_job(
    role: str | None,
    dispatch_option: str | None = None,
    option: str | None = None,
    option_hint: str | None = None,
) -> str:
    """English job word for a Member: the job that the Lead enlisted it for, whatever route it ran on.

    ``option_hint`` is what the Lead wrote. When it names no job of the table, the word is that of
    the first non-empty value of ``dispatch_option``, ``option`` and ``option_hint``: a route's job
    word, or an unknown route name as is. Without any of them it is the role label (``Worker``,
    ``Verifier`` or ``Scout``), and an unknown role falls back to ``Worker``. The Lead is always
    ``Coordinator``. The word does not tell a role: read ``role`` for that.
    """
    role_key = _role_text(role)
    if role_key == "coordinator":
        return _ROLE_LABELS["coordinator"]
    route = enlisted_for = _route_text(option_hint)
    if not is_job(enlisted_for):
        route = _route_text(dispatch_option) or _route_text(option) or enlisted_for
    return job_of_route(route) or _role_label(role_key)


def job_slug(job: str) -> str:
    """Lowercase ASCII name slug for a job word, matching the Member name pattern.

    ``Coder`` becomes ``coder`` and ``QA`` becomes ``qa``. Non-ASCII characters are
    transliterated, separators and unsupported characters collapse to ``-``, and the
    result fits the 24-character Member name limit. A word with no usable ASCII
    characters falls back to ``worker``.
    """
    slug = _ascii_slug(job)
    if not slug or MEMBER_NAME_RE.fullmatch(slug) is None:
        return "worker"
    return slug


def _ascii_slug(text: str) -> str:
    ascii_text = unicodedata.normalize("NFKD", text.strip().lower()).encode("ascii", "ignore").decode("ascii")
    return _NON_SLUG_RE.sub("-", ascii_text).strip("-_")[:_MAX_NAME_LEN].strip("-_")


def next_member_name(slug: str, used_names: Set[str], *, role: str = "worker") -> str:
    """Return the first free numbered handle for a job_slug, budgeting for the suffix."""
    number = 1
    while True:
        suffix = f"-{number}"
        stem = slug[: _MAX_NAME_LEN - len(suffix)]
        if not re.search(r"[a-z]{2,}", stem) or is_name_of_the_lead(stem):
            return next_member_name(job_slug(member_job(role)), used_names)
        candidate = stem + suffix
        if candidate not in used_names:
            return candidate
        number += 1


def free_member_name(wished: str, used_names: Set[str], *, role: str, option: str | None = None) -> str:
    """A valid name that nobody has: near the wished one, or after the job when that one cannot be a name."""
    slug = _ascii_slug(wished)
    if not re.search(r"[a-z]{2,}", slug) or slug in RESERVED_MEMBER_NAMES or is_name_of_the_lead(slug):
        return next_member_name(job_slug(member_job(role, option=option)), used_names, role=role)
    if slug not in used_names:
        return slug
    return next_member_name(re.sub(r"[-_]\d+$", "", slug), used_names, role=role)
