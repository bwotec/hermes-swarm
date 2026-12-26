"""Thin dashboard router for Swarm Board (`/api/plugins/swarm-board/...`).

Hermes imports this file once per dashboard or plugin-host process and keeps the router for the
life of that process. So every request looks whether a file of `swarm_board/` changed and, only then,
imports the stdlib handlers in `swarm_board/api/handlers.py` again under a private package name, which
means a reinstall serves new code (and new GET paths, through the final catch-all) without a restart.
One route writes, the operator's answers to Decisions (ADR 0010); a write has no catch-all, so it
exists only once this file is imported again. Handlers are plain `def`, so FastAPI runs the SQLite
work in its threadpool, off the event loop, and two requests can be here at once.
"""

import importlib
import importlib.machinery
import os
import sys
import threading
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path
from types import ModuleType
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException, Query, Request
from plugins.plugin_storage import plugin_data_dir, plugin_db

PLUGIN_NAME = "swarm-board"
DB_FILENAME = "swarm.db"
PLUGIN_ROOT = Path(__file__).resolve().parent.parent
IMPORT_TRIES = 5

# Hermes binds `?profile=` itself before the request reaches this router; routes only tolerate it.
Profile = Annotated[str | None, Query(description="Ignored here: Hermes selects the profile.")]

router = APIRouter()


def _stamps() -> tuple[tuple[str, int, int, int, int], ...]:
    """The state of every module of `swarm_board/` on disk. An install replaces files, so each one's inode or
    change time tells, also when its size and modification time stay the same."""
    found = []
    for folder, _, names in os.walk(PLUGIN_ROOT / "swarm_board"):
        for name in names:
            if name.endswith(".py"):
                path = os.path.join(folder, name)
                try:
                    stat = os.stat(path)
                except FileNotFoundError:  # replaced since the folder was listed: the next look differs
                    continue
                found.append((path, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))
    return tuple(sorted(found))


def _forget(name: str) -> None:
    for key in tuple(sys.modules):
        if key == name or key.startswith(f"{name}."):
            sys.modules.pop(key, None)


def _import_handlers() -> tuple[str, ModuleType]:
    """`swarm_board.api.handlers` imported from disk under a package name of its own."""
    name = f"_swarm_board_dashboard_{uuid.uuid4().hex}"
    package = ModuleType(name)
    package.__path__ = [str(PLUGIN_ROOT / "swarm_board")]
    package.__spec__ = importlib.machinery.ModuleSpec(name, None, is_package=True)
    package.__spec__.submodule_search_locations = package.__path__
    sys.modules[name] = package
    try:
        return name, importlib.import_module(f"{name}.api.handlers")
    except BaseException:
        _forget(name)
        raise


class _Handlers:
    """The handlers of the plugin as it is on disk, imported once for each state of its files.

    A request keeps the package it started with until it ends, also when a reinstall gives the next request
    another one: a write imports a module of its package lazily.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stamps: tuple[tuple[str, int, int, int, int], ...] | None = None
        self._newest = ("", ModuleType(""))
        self._requests: dict[str, int] = {}  # how many run now on each importable package

    @contextmanager
    def current(self) -> Iterator[ModuleType]:
        with self._lock:
            self._refresh()
            name, handlers = self._newest
            self._requests[name] += 1
        try:
            yield handlers
        finally:
            with self._lock:
                self._requests[name] -= 1
                self._drop_unused()

    def _refresh(self) -> None:
        """Import again if a file changed. An import counts only when no file changed under it, else it could
        hold old and new modules together."""
        for _ in range(IMPORT_TRIES):
            before = _stamps()
            if before == self._stamps:
                return
            try:
                imported = _import_handlers()
            except Exception:
                if _stamps() == before:
                    raise
                continue
            if _stamps() == before:
                self._stamps, self._newest = before, imported
                self._requests[imported[0]] = 0
                self._drop_unused()
                return
            _forget(imported[0])
        detail = {"code": "plugin_changing", "message": "The files of the plugin are being replaced"}
        raise HTTPException(status_code=503, detail=detail)

    def _drop_unused(self) -> None:
        for name in [n for n, count in self._requests.items() if not count and n != self._newest[0]]:
            del self._requests[name]
            _forget(name)


_handlers = _Handlers()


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


class _SessionStore:
    """Hermes' session store of the profile Hermes bound for this request, read-only: opened at the
    first question, at most once, and closed with the request.

    Fail-open: the handlers treat any failure (no storage interface, no store, a busy store) as
    unknown, and after one the other questions of this request fail without a new try. The reader never
    creates, migrates or repairs the store.
    """

    def __init__(self) -> None:
        self._opened = ExitStack()
        self._store: Any = None
        self._failed = False

    def __enter__(self) -> "_SessionStore":
        return self

    def __exit__(self, *exc: object) -> None:
        with suppress(Exception):
            self._opened.close()

    def _ask(self, question: Callable[[Any], Any]) -> Any:
        if self._failed:
            raise RuntimeError("Hermes' session store did not answer this request")
        try:
            if self._store is None:
                from persistence_assembly import open_persistence_reader, profile_scope  # noqa: PLC0415 - Hermes only, lazy

                self._store = self._opened.enter_context(open_persistence_reader(profile_scope().profile_dir))
            return question(self._store.sessions)
        except Exception:
            self._failed = True
            raise

    def ended(self, session_id: str) -> bool | None:
        """Whether Hermes recorded the end of `session_id`; None when Hermes has no such session."""
        record = self._ask(lambda sessions: sessions.get(session_id))
        return None if record is None else record.ended_at is not None

    def titles(self, session_ids: Sequence[str]) -> dict[str, str | None]:
        """The title of each session; None without one, or when Hermes has no such session."""
        titles: dict[str, str | None] = self._ask(
            lambda sessions: {session_id: sessions.get_title(session_id) for session_id in session_ids}
        )
        return titles

    def git_root(self, session_id: str) -> str | None:
        """The git root Hermes recorded for the session."""
        record = self._ask(lambda sessions: sessions.get(session_id))
        return None if record is None else record.git_repo_root


def _journal_policy(_: Path) -> None:
    """Hermes decides the journal mode: plugin_db opens the same per-profile file and closes it."""
    plugin_db(PLUGIN_NAME, DB_FILENAME).close()


def _serve(path: str, query: dict[str, str | None], method: str = "GET", **body: bytes) -> Any:
    """Run one request. Only the write passes `body`, so reads also work with older handlers."""
    with _handlers.current() as handlers, _SessionStore() as sessions:
        # The path only: opening it is the handlers' job, and they never create a missing database.
        # The policy runs when a read finds an existing file that was never initialised, and on a write.
        # Handlers of an older install, loaded by this newer file, do not know the titles or the git root.
        readers: dict[str, Any] = {}
        if hasattr(handlers, "SessionTitlesReader"):
            readers["session_titles_reader"] = sessions.titles
        if hasattr(handlers, "SessionRootReader"):
            readers["session_root_reader"] = sessions.git_root
        ctx = handlers.ApiContext(
            db_path=plugin_data_dir(PLUGIN_NAME) / DB_FILENAME,
            config_reader=_read_config,
            journal_policy=_journal_policy,
            session_end_reader=sessions.ended,
            **readers,
        )
        response = handlers.dispatch(ctx, method, path, query, **body)
    if response.status >= 400:
        raise HTTPException(status_code=response.status, detail=response.body.get("error"))
    return response.body


@router.get("/health")
def health(profile: Profile = None) -> Any:
    return _serve("/health", {})


@router.get("/swarms")
def list_swarms(
    state: str | None = None,
    rev: str | None = None,
    poll: Annotated[str | None, Query(alias="round")] = None,
    profile: Profile = None,
) -> Any:
    return _serve("/swarms", {"state": state, "rev": rev, "round": poll})


@router.get("/swarms/{swarm_id}")
def swarm_detail(  # noqa: PLR0913, PLR0917 - one parameter for each of the query
    swarm_id: str,
    rev: str | None = None,
    since: str | None = None,
    tail: str | None = None,
    parts: str | None = None,
    poll: Annotated[str | None, Query(alias="round")] = None,
    profile: Profile = None,
) -> Any:
    query = {"rev": rev, "since": since, "tail": tail, "parts": parts, "round": poll}
    return _serve(f"/swarms/{swarm_id}", query)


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


@router.post("/swarms/{swarm_id}/decisions/answers")
def answer_decisions(swarm_id: str, request: Request, profile: Profile = None) -> Any:
    """The raw body, because FastAPI answers 422 to bad JSON where every other bad input is a 400."""
    from anyio.from_thread import run  # noqa: PLC0415 - comes with FastAPI, lazy

    return _serve(f"/swarms/{swarm_id}/decisions/answers", {}, "POST", body=run(request.body))


@router.get("/activity")
def activity(swarm_id: str | None = None, limit: str | None = None, profile: Profile = None) -> Any:
    return _serve("/activity", {"swarm_id": swarm_id, "limit": limit})


@router.get("/{path:path}")
def later_routes(path: str, request: Request) -> Any:
    """GET paths added by a later install, served by its handlers without a restart."""
    return _serve(f"/{path}", dict(request.query_params))
