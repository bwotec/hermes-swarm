"""The `option` of a Member as its job: the Lead can give any job of the list, also one without a route."""

from __future__ import annotations

from .jobs import JOB_LINES, job_key, nearest_name
from .member_models import (
    MAX_ROUTE_NAME_LEN,
    Delegation,
    MemberRoute,
    normalize_route_name,
    route_names,
    runs_on,
)

__all__ = ["jobs_without_route", "member_warning", "settled_option"]


def settled_option(delegation: Delegation, option: str | None) -> str | None:
    """A close form of a job as that job; a name of a route in use and any other text stay as given."""
    job = job_key(option) if option is not None else None
    if job is None or job == option or normalize_route_name(option) in route_names(delegation):
        return option
    return job


def _own_routes(route: MemberRoute, delegation: Delegation) -> frozenset[str]:
    """The routes that a Member can get by name: only the mode `routes` lets the Lead choose."""
    return route_names(delegation) if route.effective_mode == "routes" else frozenset()


def jobs_without_route(route: MemberRoute, delegation: Delegation) -> dict[str, str]:
    """The jobs to offer beside the routes, each with its line."""
    own = _own_routes(route, delegation)
    return {job: line for job, line in JOB_LINES.items() if job not in own}


def member_warning(route: MemberRoute, delegation: Delegation, option: str | None, member: str) -> str | None:
    """What the Lead must know about this option: that there is none, or that it is no route and no job.

    A job without a route is no mistake, so it gets no warning.
    """
    word = option.strip() if option is not None else ""
    if not word or normalize_route_name(word) in route_names(delegation):
        return route.warning
    if job_key(word):
        return None
    warning = route.warning or (
        f"@{member}: '{word[:MAX_ROUTE_NAME_LEN]}' is neither a route nor a job of the plugin; "
        f"it runs on {runs_on(route)}."
    )
    if near := nearest_name(word, _own_routes(route, delegation)):
        return f"{warning} The nearest {near[0]} is '{near[1]}'."
    return warning if route.warning else f'{warning} swarm_admin(action="routes") lists the jobs.'
