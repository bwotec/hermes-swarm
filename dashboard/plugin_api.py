"""Thin, read-only dashboard router for Swarm Board (`/api/plugins/swarm-board/...`).

Hermes imports this file once per dashboard or plugin-host process and keeps the router for the
life of that process. So this module holds no state: every request loads the stdlib handlers in
`swarm_board/api/handlers.py` fresh from disk under a private package name and drops them again,
which means a reinstall serves new code (and new paths, through the final catch-all) without a
restart. Only GET routes exist. Handlers are plain `def`, so FastAPI runs the SQLite reads in its
threadpool, off the event loop.
"""

import importlib
import importlib.machinery
import sys
import uuid
from collections.abc import Mapping
from pathlib import Path
from types import ModuleType
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query, Request
from plugins.plugin_storage import plugin_data_dir, plugin_db

PLUGIN_NAME = "swarm-board"
DB_FILENAME = "swarm.db"
PLUGIN_ROOT = Path(__file__).resolve().parent.parent

# Hermes binds `?profile=` itself before the request reaches this router; routes only tolerate it.
Profile = Annotated[str | None, Query(description="Ignored here: Hermes selects the profile.")]

router = APIRouter()


def _load_handlers() -> ModuleType:
    """Import `swarm_board.api.handlers` from disk under a one-off package name, leaving no trace."""
    name = f"_swarm_board_dashboard_{uuid.uuid4().hex}"
    package = ModuleType(name)
    package.__path__ = [str(PLUGIN_ROOT / "swarm_board")]
    package.__spec__ = importlib.machinery.ModuleSpec(name, None, is_package=True)
    package.__spec__.submodule_search_locations = package.__path__
    sys.modules[name] = package
    try:
        return importlib.import_module(f"{name}.api.handlers")
    finally:
        for key in tuple(sys.modules):
            if key == name or key.startswith(f"{name}."):
                sys.modules.pop(key, None)


def _read_config() -> Mapping[str, Any] | None:
    """The config of the profile Hermes bound for this request, through Hermes' read-only loader.

    Fail-open: any failure means "unknown". The mapping is Hermes' shared cache, never a copy, so
    it is only read, never changed or written back.
    """
    try:
        from hermes_cli.config import load_config_readonly  # noqa: PLC0415 - Hermes runtime only, lazy

        data = load_config_readonly()
    except Exception:
        return None
    return data if isinstance(data, Mapping) else None


def _session_ended(session_id: str) -> bool | None:
    """Whether Hermes recorded the end of `session_id`, read-only from the session store of the
    profile Hermes bound for this request. None when Hermes has no such session.

    Fail-open: the handlers treat any failure (no storage interface, no store, a busy store) as
    unknown. The reader never creates, migrates or repairs the store.
    """
    from persistence_assembly import open_persistence_reader, profile_scope  # noqa: PLC0415 - Hermes only, lazy

    with open_persistence_reader(profile_scope().profile_dir) as store:
        record = store.sessions.get(session_id)
    return None if record is None else record.ended_at is not None


def _journal_policy(_: Path) -> None:
    """Hermes decides the journal mode: plugin_db opens the same per-profile file and closes it."""
    plugin_db(PLUGIN_NAME, DB_FILENAME).close()


def _serve(path: str, query: dict[str, str | None]) -> Any:
    handlers = _load_handlers()
    # The path only: opening it is the handlers' job, and they never create a missing database.
    # The policy runs only when a read finds an existing file that was never initialised.
    ctx = handlers.ApiContext(
        db_path=plugin_data_dir(PLUGIN_NAME) / DB_FILENAME,
        config_reader=_read_config,
        journal_policy=_journal_policy,
        session_end_reader=_session_ended,
    )
    response = handlers.dispatch(ctx, "GET", path, query)
    if response.status >= 400:
        raise HTTPException(status_code=response.status, detail=response.body.get("error"))
    return response.body


@router.get("/health")
def health(profile: Profile = None) -> Any:
    return _serve("/health", {})


@router.get("/swarms")
def list_swarms(state: str | None = None, rev: str | None = None, profile: Profile = None) -> Any:
    return _serve("/swarms", {"state": state, "rev": rev})


@router.get("/swarms/{swarm_id}")
def swarm_detail(
    swarm_id: str,
    rev: str | None = None,
    since: str | None = None,
    tail: str | None = None,
    profile: Profile = None,
) -> Any:
    return _serve(f"/swarms/{swarm_id}", {"rev": rev, "since": since, "tail": tail})


@router.get("/swarms/{swarm_id}/messages")
def swarm_messages(
    swarm_id: str,
    before_seq: str | None = None,
    limit: str | None = None,
    profile: Profile = None,
) -> Any:
    return _serve(f"/swarms/{swarm_id}/messages", {"before_seq": before_seq, "limit": limit})


@router.get("/swarms/{swarm_id}/raw")
def swarm_raw(swarm_id: str, profile: Profile = None) -> Any:
    return _serve(f"/swarms/{swarm_id}/raw", {})


@router.get("/activity")
def activity(swarm_id: str | None = None, limit: str | None = None, profile: Profile = None) -> Any:
    return _serve("/activity", {"swarm_id": swarm_id, "limit": limit})


@router.get("/{path:path}")
def later_routes(path: str, request: Request) -> Any:
    """GET paths added by a later install, served by the reloaded handlers without a restart."""
    return _serve(f"/{path}", dict(request.query_params))
