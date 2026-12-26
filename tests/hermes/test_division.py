"""A producer leads the checkers that name it, when the setting is on and Hermes lets it start them."""

from __future__ import annotations

import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.hermes.config import can_lead
from tests.hermes.fake_ctx import subagent_start_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_route_middleware_modes import _mmap, _opt


def member(name: str, brief: str = "", role: str = "worker", **more: Any) -> dict[str, Any]:
    return {"name": name, "role": role, "brief": brief or f"Slice of {name}.", **more}


def checker(name: str, brief: str = "Check @coder.", **more: Any) -> dict[str, Any]:
    return member(name, brief, "verifier", **more)


class DividedCase(HookTestCase):
    """A Lead with the setting on, on a Hermes that lets a Member start others."""

    division: str | None = "checkers"

    def setUp(self) -> None:
        super().setUp()
        self.sid = ""
        self.configure(self.division)

    def again(self) -> None:
        self.tearDown()
        self.setUp()

    def configure(self, division: object, **delegation: Any) -> None:
        settings = {} if division is None else {"division": division}
        self.ctx.config = {
            "delegation": {"max_spawn_depth": 2, **delegation},
            "plugins": {"entries": {"swarm-board": {"settings": settings}}},
        }

    def admin(self, action: str, **args: Any) -> dict[str, Any]:
        answer = self.ctx.call_as_lead(
            "swarm_admin", {"action": action, **args}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(answer["ok"], answer)
        self.sid = answer.get("swarm_id", self.sid)
        return answer

    def begin(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.admin("start", title="Garden shop", members=list(members))

    def enlist(self, *members: dict[str, Any]) -> dict[str, Any]:
        return self.admin("enlist", members=list(members))

    def start(self, name: str, by: str | None = None, *, role: str = "orchestrator") -> None:
        """A start as Hermes reports it: by the Lead, or by the subagent of the Member `by`."""
        payload = subagent_start_payload(
            parent_session_id=f"cs-{by}" if by else LEAD,
            child_subagent_id=f"sa-{name}",
            child_session_id=f"cs-{name}",
            child_goal=f"[swarm:{self.sid} member:{name}] Go.",
            parent_subagent_id=f"sa-{by}" if by else None,
            child_role=role,
        )
        self.ctx.fire("subagent_start", **payload)

    def stop(self, name: str, by: str | None = None, *, status: str = "completed") -> None:
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(
                parent_session_id=f"cs-{by}" if by else LEAD,
                child_session_id=f"cs-{name}",
                child_status=status,
            ),
        )

    def call(self, name: str, tool: str, args: dict[str, Any]) -> dict[str, Any]:
        return self.ctx.call_as_child(
            tool, args, session_id=f"cs-{name}", conversation_id=LEAD_CONV, task_id=f"sa-{name}"
        )

    def lane(self, name: str = "coder") -> dict[str, Any]:
        """What `swarm_read` tells a producer to do next."""
        found: dict[str, Any] = self.call(name, "swarm_read", {})["lane"]
        return found

    def post(self, name: str, text: str) -> dict[str, Any]:  # type: ignore[override]
        self.ctx.clock.advance(10)
        return self.call(name, "swarm_post", {"text": text})

    def check(self, name: str, *verdict: str, by: str | None = "coder") -> None:
        """One whole Run of a checker that its producer starts or continues, silent without a `verdict`."""
        self.ctx.clock.advance(10)
        self.start(name, by, role="leaf")
        if verdict:
            answer = self.post(name, "\n".join(("[done] checked", *verdict)))
            self.assertTrue(answer["ok"], answer)
        self.ctx.clock.advance(10)
        self.stop(name, by)

    def managers(self) -> dict[str, str]:
        return {m.name: m.manager for m in self.core().list_members(self.sid) if m.manager is not None}

    def history(self, action: str) -> list[dict[str, Any]]:
        rows = self.core().list_audit_events(swarm_id=self.sid, limit=500, order="asc")
        return [dict(row.detail) for row in rows if row.action == action]


class TestWhoIsGivenAManager(DividedCase):
    def test_start_and_enlist_give_a_checker_to_the_producer_that_its_brief_names(self) -> None:
        self.begin(member("coder"), member("docs"), checker("rev-1"), checker("rev-2", "Check the site."))
        self.assertEqual(self.managers(), {"rev-1": "coder"})
        self.enlist(checker("rev-3", "Check @docs."), member("scout-1", "Prices for @coder.", "scout"))
        self.assertEqual(self.managers(), {"rev-1": "coder", "rev-3": "docs", "scout-1": "coder"})

    def test_a_name_that_the_engine_gives_is_the_one_that_is_led(self) -> None:
        self.begin(member("coder"), {"role": "verifier", "option": "review", "brief": "Check @coder."})
        (name,) = self.managers()
        self.assertEqual(self.managers(), {name: "coder"})
        self.assertNotIn(name, ("", "coder"))

    def test_a_call_that_is_refused_leaves_no_manager(self) -> None:
        self.begin(member("coder"))
        twice = {"action": "enlist", "members": [checker("rev-1"), checker("rev-1")]}
        refused = self.ctx.call_as_lead("swarm_admin", twice, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertFalse(refused["ok"])
        self.assertEqual({m.name for m in self.core().list_members(self.sid)}, {"coordinator", "coder"})

    def test_a_long_start_still_says_that_the_swarm_is_divided(self) -> None:
        """One History row holds a limited number of names, and a later checker needs to know."""
        crowd = [member(f"a-worker-with-a-long-{i:03}") for i in range(200)]
        self.ctx.config["plugins"]["entries"]["swarm-board"]["settings"]["max_live_members"] = 300
        self.begin(member("coder"), *crowd)
        self.enlist(checker("rev-1"))
        self.assertEqual(self.managers(), {"rev-1": "coder"})


class TestTheSetting(DividedCase):
    def test_it_is_off_only_when_it_says_so(self) -> None:
        for division in ("off", False, "false", "no", 0):
            with self.subTest(division=division):
                self.again()
                self.configure(division)
                self.begin(member("coder"), checker("rev-1"))
                self.assertEqual(self.managers(), {})
                self.assertNotIn("division", self.history("swarm_start")[0])

    def test_without_a_value_and_with_a_wrong_one_it_is_on(self) -> None:
        for division in (None, True, "on", "lane", 1, ["off"]):
            with self.subTest(division=division):
                self.again()
                self.configure(division)
                self.begin(member("coder"), checker("rev-1"))
                self.assertEqual(self.managers(), {"rev-1": "coder"})

    def test_a_swarm_that_began_without_it_is_never_divided(self) -> None:
        self.configure("off")
        self.begin(member("coder"))
        self.configure("checkers")
        self.enlist(checker("rev-1"))
        self.assertEqual(self.managers(), {})

    def test_turned_off_it_leaves_the_managers_that_there_are(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        self.configure("off")
        self.enlist(checker("rev-2"))
        self.assertEqual(self.managers(), {"rev-1": "coder"})
        self.configure("checkers")
        self.enlist(checker("rev-3"))
        self.assertEqual(self.managers(), {"rev-1": "coder", "rev-3": "coder"})


class TestAHostThatAllowsNoNesting(DividedCase):
    def test_what_hermes_reads_decides(self) -> None:
        """The same values as `child_role` of Hermes: its depth, its switch and the tools of the route."""
        capped = {
            "max_spawn_depth": 2,
            "backends": {
                "model_map": {
                    "options": [
                        {"name": "flat", "model": "m", "toolsets": ["file", "web"]},
                        {"name": "deep", "model": "m", "toolsets": ["file", "delegation"]},
                        {"name": "open", "model": "m", "toolsets": []},
                    ]
                }
            },
        }
        cases: list[tuple[dict[str, Any], str | None, int, bool]] = [
            ({}, None, 1, False),
            ({"max_spawn_depth": 1}, None, 1, False),
            ({"max_spawn_depth": 2}, None, 1, True),
            ({"max_spawn_depth": "2"}, None, 1, True),
            ({"max_spawn_depth": "two"}, None, 1, False),
            ({"max_spawn_depth": None}, None, 1, False),
            ({"max_spawn_depth": 2}, None, 2, False),
            ({"max_spawn_depth": 3}, None, 2, True),
            ({"max_spawn_depth": 2, "orchestrator_enabled": False}, None, 1, False),
            ({"max_spawn_depth": 2, "orchestrator_enabled": "off"}, None, 1, False),
            ({"max_spawn_depth": 2, "orchestrator_enabled": "yes"}, None, 1, True),
            (capped, "flat", 1, False),
            (capped, "deep", 1, True),
            (capped, "open", 1, True),
            (capped, None, 1, True),
        ]
        for delegation, route, levels, expected in cases:
            with self.subTest(delegation=delegation, route=route, levels=levels):
                self.assertIs(can_lead(delegation, route, levels), expected)

    def test_the_checker_stays_with_the_lead(self) -> None:
        self.configure("checkers", max_spawn_depth=1)
        self.begin(member("coder"), checker("rev-1"))
        self.assertEqual(self.managers(), {})

    def test_the_route_that_the_producer_runs_on_counts(self) -> None:
        options = [
            {**_opt("flat", "m-1"), "toolsets": ["file"]},
            _opt("deep", "m-2"),
        ]
        for default, expected in (("flat", {"rev-2": "docs"}), ("deep", {"rev-2": "docs", "rev-3": "ui"})):
            with self.subTest(default=default):
                self.again()
                self.configure("checkers", **_mmap(options, default))
                self.begin(
                    member("coder", option="flat"),
                    member("docs", option="deep"),
                    member("ui"),
                    checker("rev-1"),
                    checker("rev-2", "Check @docs."),
                    checker("rev-3", "Check @ui."),
                )
                self.assertEqual(self.managers(), expected)

    def test_a_producer_that_hermes_built_without_the_tool_gives_its_checkers_back(self) -> None:
        self.begin(member("coder"), checker("rev-1"), member("docs"), checker("rev-2", "Check @docs."))
        self.start("coder", role="leaf")
        self.start("docs")
        self.assertEqual(self.managers(), {"rev-2": "docs"})
        self.assertEqual(
            self.history("manager"),
            [{"member": "rev-1", "from": "coder", "to": "coordinator", "why": "no_nesting"}],
        )

    def test_a_leaf_that_leads_nobody_changes_nothing(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        self.start("coder")
        self.start("rev-1", by="coder", role="leaf")
        self.assertEqual(self.managers(), {"rev-1": "coder"})
        self.assertEqual(self.history("manager"), [])


class TestTheLeadStartsAChecker(DividedCase):
    def test_it_becomes_direct_and_works_as_before(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        self.start("coder")
        self.start("rev-1")
        self.assertEqual(self.managers(), {})
        self.assertEqual([row["why"] for row in self.history("manager")], ["lead_start"])
        self.assertEqual(self.call("rev-1", "swarm_read", {})["member"], "rev-1")


class TestTheStore(DividedCase):
    def test_nothing_in_a_call_can_name_a_manager(self) -> None:
        call = {"action": "start", "title": "T", "members": [member("coder"), checker("r", manager="coder")]}
        answer = self.ctx.call_as_lead("swarm_admin", call, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertFalse(answer["ok"])

    def test_the_schema_is_that_of_the_base(self) -> None:
        self.begin(member("coder"), checker("rev-1"))
        with closing(sqlite3.connect(self.db_path)) as conn:
            self.assertEqual(conn.execute("PRAGMA user_version").fetchone()[0], 10)


if __name__ == "__main__":
    unittest.main()
