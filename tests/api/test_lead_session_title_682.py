"""`lead_session_title`: the Swarm list names the Lead's conversation, read from Hermes' session store
read-only, with one opening of that store for each read of the list."""

from __future__ import annotations

import contextlib
import importlib
import importlib.util
import os
import sqlite3
import sys
import unittest
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from types import ModuleType, SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext

from .test_http_api import _ApiCase, _ShimCase
from .test_lead_ended import REAPED_ROW, _ShimReaderCase


class TestLeadSessionTitle(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.titles: dict[str, Any] = {}
        self.asked: list[tuple[str, ...]] = []
        self.failure: Exception | None = None

    def titles_of(self, session_ids: Sequence[str]) -> Mapping[str, str | None]:
        self.asked.append(tuple(session_ids))
        if self.failure is not None:
            raise self.failure
        return {session_id: self.titles.get(session_id) for session_id in session_ids}

    def ctx(self) -> ApiContext:
        return ApiContext(db_path=self.db_path, clock=self.clock, session_titles_reader=self.titles_of)

    def listed(self, **query: str) -> dict[str, Any]:
        return {
            s["lead_session_id"]: s["lead_session_title"] for s in self.get_ok("/swarms", **query)["swarms"]
        }

    def test_each_swarm_of_the_list_carries_the_title_of_its_lead_conversation(self) -> None:
        self.seed_swarm("lead-1")
        closed = self.seed_swarm("lead-2")
        self.board().close_swarm(closed)
        self.titles = {"lead-1": "Plan the garden", "lead-2": "Fix the pump"}
        self.assertEqual(self.listed(), {"lead-1": "Plan the garden", "lead-2": "Fix the pump"})

    def test_one_question_names_every_conversation_once(self) -> None:
        first = self.seed_swarm("lead-1")
        self.board().close_swarm(first)
        self.seed_swarm("lead-1")
        self.seed_swarm("lead-2")
        self.listed()
        self.assertEqual([sorted(ids) for ids in self.asked], [["lead-1", "lead-2"]])

    def test_a_renamed_conversation_reaches_a_client_that_has_the_list(self) -> None:
        self.seed_swarm("lead-1")
        self.titles = {"lead-1": "Untitled work"}
        token = self.get_ok("/swarms")["rev"]
        self.assertEqual(self.get_ok("/swarms", rev=token), {"rev": token, "unchanged": True})
        self.titles = {"lead-1": "Plan the garden"}
        self.assertEqual(self.listed(rev=token), {"lead-1": "Plan the garden"})
        token = self.get_ok("/swarms")["rev"]
        self.titles = {}
        self.assertEqual(self.listed(rev=token), {"lead-1": None})

    def test_no_title_and_no_answer_leave_the_list_as_it_is(self) -> None:
        self.seed_swarm("lead-1")
        for title in (None, "", "  \n", 7):
            with self.subTest(title=title):
                self.titles = {"lead-1": title}
                self.assertEqual(self.listed(), {"lead-1": None})
        self.failure = RuntimeError("state.db is busy")
        self.assertEqual(self.listed(), {"lead-1": None})

    def test_without_a_reader_there_is_no_title(self) -> None:
        self.seed_swarm("lead-1")
        with mock.patch.object(self, "ctx", lambda: ApiContext(db_path=self.db_path, clock=self.clock)):
            self.assertEqual(self.listed(), {"lead-1": None})

    def test_an_empty_list_asks_nothing(self) -> None:
        self.assertEqual(self.listed(), {})
        self.assertEqual(self.asked, [])

    def test_the_title_is_in_the_list_only(self) -> None:
        swarm_id = self.seed_swarm("lead-1")
        self.titles = {"lead-1": "Plan the garden"}
        self.listed()
        detail = [f"/swarms/{swarm_id}{rest}" for rest in ("", "/raw", "/messages", "/decisions")]
        for path in ("/health", "/activity", *detail):
            with self.subTest(path=path):
                self.assertNotIn("Plan the garden", str(self.get_ok(path)))
        self.assertEqual(len(self.asked), 1)
        for file in self.db_path.parent.iterdir():
            self.assertNotIn(b"Plan the garden", file.read_bytes(), file.name)


class TestShimOpensTheStoreOnce(_ShimReaderCase):
    def seed_stalled(self, count: int) -> list[str]:
        leads = [f"lead-{i}" for i in range(count)]
        for lead in leads:
            self.seed_swarm(lead)  # idle since T0: stalled, so the end of each Lead session is looked up too
        return leads

    def test_titles_and_ended_sessions_share_one_opening_of_the_bound_profiles_store(self) -> None:
        leads = self.seed_stalled(4)
        self.stores[str(self.profile_dir("work"))] = {
            lead: {**REAPED_ROW, "title": f"Chat {lead}"} for lead in leads
        }
        body = self.listing("work")
        self.assertEqual(
            {s["lead_session_title"] for s in body["swarms"]}, {f"Chat {lead}" for lead in leads}
        )
        self.assertEqual([s["lead_ended"] for s in body["swarms"]], [True] * 4)
        self.assertEqual(self.opened, [str(self.profile_dir("work"))])

    def test_a_store_that_does_not_open_is_tried_once(self) -> None:
        self.seed_stalled(4)
        attempts: list[int] = []

        class _Refused(OSError):
            def __init__(self) -> None:
                super().__init__("state.db is busy")

        def refuse(target: object) -> None:
            attempts.append(1)
            raise _Refused

        modules = self.fake_modules()
        vars(modules["persistence_assembly"])["open_persistence_reader"] = refuse
        with mock.patch.dict(sys.modules, modules):
            body = self.route(self.load_shim(), "/swarms")()
        self.assertEqual(
            [(s["lead_session_title"], s["lead_ended"]) for s in body["swarms"]], [(None, None)] * 4
        )
        self.assertEqual(len(attempts), 1)

    def test_a_store_that_fails_to_close_does_not_lose_the_answer(self) -> None:
        self.seed_stalled(1)
        self.stores[str(self.home)] = {"lead-0": {**REAPED_ROW, "title": "Chat"}}
        modules = self.fake_modules()
        reader = vars(modules["persistence_assembly"])["open_persistence_reader"]

        def fail(*exc: object) -> None:
            raise OSError("close")

        with mock.patch.object(reader, "__exit__", fail), mock.patch.dict(sys.modules, modules):
            body = self.route(self.load_shim(), "/swarms")()
        self.assertEqual([s["lead_session_title"] for s in body["swarms"]], ["Chat"])

    def test_handlers_of_an_older_install_are_served_without_titles(self) -> None:
        @dataclass
        class _OldContext:
            db_path: Any
            config_reader: Any
            journal_policy: Any
            session_end_reader: Any

        def dispatch(ctx: _OldContext, method: str, path: str, query: object) -> SimpleNamespace:
            return SimpleNamespace(status=200, body={"ended": ctx.session_end_reader("lead-1")})

        @contextlib.contextmanager
        def loaded() -> Iterator[SimpleNamespace]:
            yield SimpleNamespace(ApiContext=_OldContext, dispatch=dispatch)

        self.stores[str(self.home)] = {"lead-1": dict(REAPED_ROW)}

        def run(shim: ModuleType) -> Any:
            with mock.patch.object(shim, "_handlers", SimpleNamespace(current=loaded)):
                return self.route(shim, "/swarms")()

        self.assertEqual(self.run_shim(run), {"ended": True})


@unittest.skipUnless(
    importlib.util.find_spec("persistence_assembly") is not None,
    "Hermes' session store is only in Hermes' runtime",
)
class TestTitlesFromHermesOwnStore(_ShimCase):
    """Hermes' own session store behind the shim, in a profile under /var/tmp."""

    def setUp(self) -> None:
        super().setUp()
        env = mock.patch.dict(os.environ, {"HERMES_HOME": str(self.home)})
        env.start()
        self.addCleanup(env.stop)

    def titles(self) -> dict[str, Any]:
        body = self.run_shim(lambda shim: self.route(shim, "/swarms")(), real_hermes_config=True)
        return {s["lead_session_id"]: s["lead_session_title"] for s in body["swarms"]}

    def store_files(self) -> dict[str, bytes]:
        return {p.name: p.read_bytes() for p in self.home.iterdir() if p.name.startswith("state.db")}

    def write(self, titles: Mapping[str, str | None], *, create: bool) -> None:
        sessions = importlib.import_module("persistence.conversation.sessions")
        assembly = importlib.import_module("persistence_assembly")
        with assembly.open_persistence(assembly.profile_scope(home=self.home), eager=True) as store:
            for session_id, title in titles.items():
                if create:
                    store.sessions.create(sessions.NewSession(session_id=session_id, source="tool"))
                store.sessions.set_title(session_id, title)

    def test_named_renamed_untitled_and_missing_conversations_and_no_byte_written(self) -> None:
        for lead in ("lead-named", "lead-untitled", "lead-none"):
            self.seed_swarm(lead)
        self.write({"lead-named": "Plan the garden", "lead-untitled": None}, create=True)
        before = self.store_files()
        nothing = {"lead-untitled": None, "lead-none": None}
        self.assertEqual(self.titles(), {**nothing, "lead-named": "Plan the garden"})
        after = self.store_files()
        self.assertEqual({name: after[name] for name in before}, before)
        # Nobody else has this store open, so SQLite makes the side files of a reader, with an empty log.
        self.assertLessEqual(set(after) - set(before), {"state.db-shm", "state.db-wal"})
        self.assertEqual(after.get("state.db-wal", b""), b"")
        self.write({"lead-named": "Water the garden"}, create=False)
        self.assertEqual(self.titles(), {**nothing, "lead-named": "Water the garden"})

    def test_a_profile_without_a_store_gets_none(self) -> None:
        self.seed_swarm("lead-1")
        self.assertEqual(self.titles(), {"lead-1": None})
        self.assertEqual(self.store_files(), {})

    def test_a_store_of_another_schema_is_left_as_it_is(self) -> None:
        self.seed_swarm("lead-1")
        self.write({"lead-1": "Plan the garden"}, create=True)
        for version in (1, 9999):
            with self.subTest(version=version):
                with contextlib.closing(
                    sqlite3.connect(self.home / "state.db", isolation_level=None)
                ) as conn:
                    conn.execute("PRAGMA journal_mode=DELETE")
                    conn.execute(f"PRAGMA user_version={version}")
                before = self.store_files()
                self.assertIn(self.titles()["lead-1"], ("Plan the garden", None))
                self.assertEqual(self.store_files(), before)


if __name__ == "__main__":
    unittest.main()
