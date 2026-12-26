"""`lead_ended`: a stalled active Swarm whose Lead session Hermes recorded as ended (read-only lookup)."""

from __future__ import annotations

import importlib
import importlib.util
import os
import sys
import unittest
from collections.abc import Callable, Mapping
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.models import COORDINATOR_NAME

from .test_http_api import _ApiCase, _ShimCase

STALL_SECONDS = 10 * 60

# One real row of Hermes' session store (`sessions.get(id).as_session_row()`, read with mode=ro):
# an orphaned Lead that the gateway reaped. Only the end columns matter here.
REAPED_ROW = {"ended_at": 1797390631.2731502, "end_reason": "ws_orphan_reap", "parent_session_id": None}


class _FakeSessionStore:
    """Hermes' session store as the reader sees it: rows by ID, `ended_at` set by an end and
    cleared by a reopen (`sessions.end` / `sessions.reopen`)."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.lookups: list[str] = []

    def open(self, session_id: str, parent: str | None = None) -> None:
        self.rows[session_id] = {"ended_at": None, "end_reason": None, "parent_session_id": parent}

    def end(self, session_id: str, reason: str = "ws_orphan_reap") -> None:
        self.rows[session_id].update(ended_at=REAPED_ROW["ended_at"], end_reason=reason)

    def reopen(self, session_id: str) -> None:
        self.rows[session_id].update(ended_at=None, end_reason=None)

    def reader(self, session_id: str) -> bool | None:
        self.lookups.append(session_id)
        row = self.rows.get(session_id)
        return None if row is None else row["ended_at"] is not None


class _LeadEndedCase(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.sessions = _FakeSessionStore()
        self.reader: Callable[[str], bool | None] | None = self.sessions.reader

    def ctx(self) -> ApiContext:
        return ApiContext(
            db_path=self.db_path,
            config_reader=lambda: self.config,
            clock=self.clock,
            session_end_reader=self.reader,
        )

    def stalled_swarm(self, lead: str = "lead-1") -> str:
        swarm_id = self.seed_swarm(lead)
        self.clock.advance(STALL_SECONDS)
        return swarm_id

    def summary(self, swarm_id: str, **query: str) -> dict[str, Any]:
        return next(s for s in self.get_ok("/swarms", **query)["swarms"] if s["id"] == swarm_id)

    def lead_ended(self, swarm_id: str) -> tuple[Any, Any]:
        """(list summary, detail) values of `lead_ended`, after checking the Swarm's stall state."""
        return self.summary(swarm_id)["lead_ended"], self.get_ok(f"/swarms/{swarm_id}")["lead_ended"]


class TestLeadEnded(_LeadEndedCase):
    def test_a_stalled_swarm_whose_lead_session_ended_reads_lead_ended(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.stalled_swarm()
        self.assertTrue(self.summary(swarm_id)["stalled"])
        self.assertEqual(self.lead_ended(swarm_id), (True, True))
        self.assertEqual(set(self.sessions.lookups), {"lead-1"})

    def test_raw_stall_fields_stay_in_the_answer(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.stalled_swarm()
        summary = self.summary(swarm_id)
        self.assertEqual(
            {k: summary[k] for k in ("stalled", "reason", "next_actor", "needs_you", "lead_ended")},
            {"stalled": True, "reason": "no_activity", "next_actor": COORDINATOR_NAME, "needs_you": True,
             "lead_ended": True},
        )  # fmt: skip
        detail = self.get_ok(f"/swarms/{swarm_id}")
        self.assertEqual((detail["stall"]["stalled"], detail["stall"]["needs_you"]), (True, True))

    def test_a_session_ended_and_later_reopened_reads_not_ended(self) -> None:
        self.sessions.open("lead-1")
        self.sessions.end("lead-1")
        swarm_id = self.stalled_swarm()
        self.assertEqual(self.lead_ended(swarm_id), (True, True))
        self.sessions.reopen("lead-1")
        self.assertEqual(self.lead_ended(swarm_id), (False, False))

    def test_a_session_hermes_does_not_know_is_unknown(self) -> None:
        swarm_id = self.stalled_swarm()
        self.assertEqual(self.lead_ended(swarm_id), (None, None))

    def test_a_reader_that_raises_is_unknown(self) -> None:
        def broken(session_id: str) -> bool | None:
            raise RuntimeError(f"state.db unavailable for {session_id}")

        self.reader = broken
        swarm_id = self.stalled_swarm()
        self.assertEqual(self.lead_ended(swarm_id), (None, None))

    def test_no_reader_is_unknown(self) -> None:
        self.reader = None
        swarm_id = self.stalled_swarm()
        self.assertEqual(self.lead_ended(swarm_id), (None, None))

    def test_a_member_with_an_open_run_keeps_the_swarm_loud(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        # Silent for three thresholds: the open Run is unconfirmed, so the Swarm is stalled.
        self.clock.advance(3 * STALL_SECONDS)
        summary = self.summary(swarm_id)
        self.assertEqual((summary["stalled"], summary["reason"]), (True, "run_unconfirmed"))
        self.assertEqual(self.lead_ended(swarm_id), (False, False))

    def test_an_open_run_of_a_retired_member_keeps_no_swarm_loud(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.seed_swarm()
        self.start(swarm_id, "impl-1")
        self.board().kill_member(swarm_id, "impl-1")
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.lead_ended(swarm_id), (True, True))

    def test_a_swarm_that_is_not_stalled_never_asks_the_reader(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.seed_swarm()
        self.assertFalse(self.summary(swarm_id)["stalled"])
        self.assertEqual(self.lead_ended(swarm_id), (False, False))
        self.assertEqual(self.sessions.lookups, [])

    def test_a_closed_swarm_never_asks_the_reader(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.seed_swarm()
        self.board().close_swarm(swarm_id)
        self.clock.advance(STALL_SECONDS)
        self.assertEqual(self.lead_ended(swarm_id), (False, False))
        self.assertEqual(self.sessions.lookups, [])

    def test_a_lead_session_id_changed_by_compression_reads_lead_ended(self) -> None:
        # compression.in_place: false ends the stored Lead session and continues in a child:
        # the Board still holds the old ID, so nobody holds this Swarm any more.
        self.sessions.open("lead-1")
        self.sessions.end("lead-1", reason="compression")
        self.sessions.open("lead-1-continued", parent="lead-1")
        swarm_id = self.stalled_swarm()
        self.assertEqual(self.lead_ended(swarm_id), (True, True))
        self.assertEqual(set(self.sessions.lookups), {"lead-1"})


class TestLeadEndedPolling(_LeadEndedCase):
    def test_the_list_token_changes_when_lead_ended_changes(self) -> None:
        self.sessions.open("lead-1")
        swarm_id = self.stalled_swarm()
        token = self.get_ok("/swarms")["rev"]
        self.assertEqual(self.get_ok("/swarms", rev=token), {"rev": token, "unchanged": True})
        self.sessions.end("lead-1")
        changed = self.get_ok("/swarms", rev=token)
        self.assertEqual(changed["unchanged"], False)
        self.assertEqual([s["lead_ended"] for s in changed["swarms"] if s["id"] == swarm_id], [True])
        self.sessions.reopen("lead-1")
        self.assertEqual(self.get_ok("/swarms", rev=changed["rev"])["unchanged"], False)

    def test_the_unchanged_detail_answer_carries_lead_ended(self) -> None:
        self.sessions.open("lead-1")
        swarm_id = self.stalled_swarm()
        full = self.get_ok(f"/swarms/{swarm_id}")
        self.assertEqual(full["lead_ended"], False)
        self.sessions.end("lead-1")
        unchanged = self.get_ok(f"/swarms/{swarm_id}", rev=str(full["rev"]), since=str(full["head_seq"]))
        self.assertEqual((unchanged["unchanged"], unchanged["lead_ended"]), (True, True))

    def test_every_write_method_is_still_refused_with_a_reader(self) -> None:
        self.sessions.rows["lead-1"] = dict(REAPED_ROW)
        swarm_id = self.stalled_swarm()
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            for path in ("/swarms", f"/swarms/{swarm_id}"):
                resp = dispatch(self.ctx(), method, path, {})
                self.assertEqual((resp.status, resp.body["error"]["code"]), (405, "method_not_allowed"))
        self.assertEqual(self.sessions.lookups, [])


class _FakeSessionRecord:
    """`persistence.conversation.sessions.SessionRecord`: the fields the shim reads."""

    def __init__(self, row: Mapping[str, Any]) -> None:
        self.ended_at = row["ended_at"]
        self.end_reason = row["end_reason"]
        self.git_repo_root = row.get("git_repo_root")


class _ShimReaderCase(_ShimCase):
    """The shim with a fake `persistence_assembly` shaped like Hermes' documented storage interface:
    `open_persistence_reader(profile_scope().profile_dir)` as a context manager whose
    `sessions.get(id)` returns a record or None."""

    def setUp(self) -> None:
        super().setUp()
        # Session rows per profile folder, and every reader Hermes was asked to open.
        self.stores: dict[str, dict[str, dict[str, Any]]] = {}
        self.opened: list[str] = []
        self.storage_error: Exception | None = None

    def profile_dir(self, profile: str) -> Path:
        return self.home if profile == "default" else self.home / "profiles" / profile

    def fake_modules(
        self, *, with_fastapi: bool = True, real_hermes_config: bool = False
    ) -> dict[str, ModuleType | None]:
        modules = super().fake_modules(with_fastapi=with_fastapi, real_hermes_config=real_hermes_config)
        case = self

        class _Sessions:
            def __init__(self, rows: Mapping[str, Mapping[str, Any]]) -> None:
                self.rows = rows

            def get(self, session_id: str) -> _FakeSessionRecord | None:
                row = self.rows.get(session_id)
                return None if row is None else _FakeSessionRecord(row)

            def get_title(self, session_id: str) -> str | None:
                title: str | None = self.rows.get(session_id, {}).get("title")
                return title

        class _Reader:
            def __init__(self, target: Path) -> None:
                if case.storage_error is not None:
                    raise case.storage_error
                case.opened.append(str(target))
                self.sessions = _Sessions(case.stores.get(str(target), {}))

            def __enter__(self) -> _Reader:
                return self

            def __exit__(self, *exc: object) -> None:
                return None

        def profile_scope() -> SimpleNamespace:
            """The scope of the profile Hermes bound for the request."""
            return SimpleNamespace(profile_dir=case.profile_dir(case.profile))

        assembly = ModuleType("persistence_assembly")
        vars(assembly).update(open_persistence_reader=_Reader, profile_scope=profile_scope)
        modules["persistence_assembly"] = assembly
        return modules

    def listing(self, profile: str = "default") -> Any:
        self.profile = profile
        return self.run_shim(lambda shim: self.route(shim, "/swarms")(profile=profile))


class TestDashboardShimSessionReader(_ShimReaderCase):
    def test_the_shim_reads_the_bound_profiles_session_store(self) -> None:
        self.seed_swarm("lead-1")  # idle since T0: stalled under the 10-minute default
        self.stores[str(self.profile_dir("work"))] = {"lead-1": dict(REAPED_ROW)}
        self.stores[str(self.profile_dir("default"))] = {"lead-1": {**REAPED_ROW, "ended_at": None}}
        work = self.listing("work")
        default = self.listing("default")
        self.assertEqual([s["lead_ended"] for s in work["swarms"]], [True])
        self.assertEqual([s["lead_ended"] for s in default["swarms"]], [False])
        self.assertEqual(self.opened, [str(self.profile_dir("work")), str(self.profile_dir("default"))])

    def test_a_missing_session_or_store_reads_unknown(self) -> None:
        self.seed_swarm("lead-1")  # idle since T0: stalled under the 10-minute default
        for error in (
            None,
            ModuleNotFoundError("No module named 'persistence_assembly'"),
            OSError("no state.db"),
        ):
            with self.subTest(error=error):
                self.storage_error = error
                self.assertEqual([s["lead_ended"] for s in self.listing()["swarms"]], [None])

    def test_without_hermes_storage_the_lookup_is_unknown(self) -> None:
        self.seed_swarm("lead-1")  # idle since T0: stalled under the 10-minute default
        modules = _ShimCase.fake_modules(self)
        modules["persistence_assembly"] = None  # an older Hermes: the import fails
        with mock.patch.dict(sys.modules, modules):
            body = self.route(self.load_shim(), "/swarms")()
        self.assertEqual([s["lead_ended"] for s in body["swarms"]], [None])


@unittest.skipUnless(
    importlib.util.find_spec("persistence_assembly") is not None,
    "Hermes' session store is only in Hermes' runtime",
)
class TestDashboardShimWithRealSessionStore(_ShimCase):
    """Hermes' own session store behind the shim, in a profile under /var/tmp."""

    def write_sessions(self) -> None:
        sessions_module = importlib.import_module("persistence.conversation.sessions")
        assembly = importlib.import_module("persistence_assembly")
        with assembly.open_persistence(assembly.profile_scope(home=self.home), eager=True) as store:
            for session_id in ("lead-ended", "lead-reopened", "lead-open"):
                store.sessions.create(sessions_module.NewSession(session_id=session_id, source="tool"))
            store.sessions.end("lead-ended", "ws_orphan_reap")
            store.sessions.end("lead-reopened", "ws_orphan_reap")
            store.sessions.reopen("lead-reopened")

    def test_ended_reopened_open_and_missing_sessions_read_only(self) -> None:
        with mock.patch.dict(os.environ, {"HERMES_HOME": str(self.home)}):
            self.write_sessions()
            # Idle since T0: stalled under the 10-minute default.
            ids = {
                lead: self.seed_swarm(lead)
                for lead in ("lead-ended", "lead-reopened", "lead-open", "lead-none")
            }
            store_files = sorted(p for p in self.home.iterdir() if p.name.startswith("state.db"))
            before = {p.name: p.read_bytes() for p in store_files}
            body = self.run_shim(lambda shim: self.route(shim, "/swarms")(), real_hermes_config=True)
        by_id = {s["id"]: s["lead_ended"] for s in body["swarms"]}
        self.assertEqual(
            {lead: by_id[swarm_id] for lead, swarm_id in ids.items()},
            {"lead-ended": True, "lead-reopened": False, "lead-open": False, "lead-none": None},
        )
        self.assertEqual({p.name: p.read_bytes() for p in store_files}, before)


if __name__ == "__main__":
    unittest.main()
