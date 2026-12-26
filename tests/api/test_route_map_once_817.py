"""One detail request prepares the routes once for the whole roster, and keeps nothing for the next one."""

from __future__ import annotations

import random
from typing import Any

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import MemberDispatch
from swarm_board.core.job_options import settled_option
from swarm_board.core.member_models import MODES, resolve_member_route, route_map
from swarm_board.core.models import COORDINATOR_NAME, MemberSpec, MessageDraft, SwarmSpec
from tests.route_work import RouteWork, option

from .poll_story import PartsClient, copy_store
from .test_http_api import _ApiCase

HINTS = {
    "own": "review",
    "twice": "deep",
    "near": "Designer",
    "near-route": " Reviewer ",
    "malformed": "broken",
    "unknown": "nope",
    "none": None,
}


class _RosterCase(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        members = tuple(MemberSpec(name=name, option_hint=hint) for name, hint in HINTS.items())
        spec = SwarmSpec(title="Routes", lead_session_id="l", lead_conversation_id="c", members=members)
        self.sid = self.board().create_swarm(spec).id

    def configure(self, delegation: Any, mode: str | None = "auto", lead: str | None = "lead-m") -> None:
        settings = {"plugins": {"entries": {"swarm-board": {"settings": {"member_models": mode}}}}}
        self.config = {"model": {"default": lead}, "delegation": delegation, **settings}

    def planned(self) -> dict[str, str | None]:
        return {row["name"]: row["option"] for row in self.get_ok(f"/swarms/{self.sid}")["members"]}


class TestWorkOfOneRequest(_RosterCase):
    def test_each_option_is_checked_once_whatever_the_roster(self) -> None:
        options = [option("general"), option("review"), option("deep"), option("deep"), option("broken", "")]
        work = RouteWork(*options)
        self.configure(work.delegation)
        client = PartsClient(self.ctx(), self.sid)
        once = (1, [1] * len(options))

        self.get_ok(f"/swarms/{self.sid}")
        self.assertEqual(work.taken(), once, "full")
        client.ask()
        self.assertEqual(work.taken(), once, "full, in parts")
        self.assertTrue(client.poll()["unchanged"])
        self.assertEqual(work.taken(), once, "held parts and no news")
        self.board().post_message(self.sid, MessageDraft(author="own", text="News"))
        self.assertEqual(client.poll()["mode"], "delta")
        self.assertEqual(work.taken(), once, "delta")


NAMES = (
    "general",
    "review",
    "Reviewer",
    " Reviewer ",
    "deep",
    "design",
    "designer",
    "broken",
    "x" * 65,
    "",
    None,
    7,
)
DEFECTS: tuple[dict[str, Any], ...] = (
    {"model": ""},
    {"model": None},
    {"provider": ""},
    {"description": " "},
    {"daybreak": True},
    {"daybreak": "yes"},
)


def random_delegation(rnd: random.Random) -> Any:
    """A configuration as an operator can leave it: right, doubled, malformed, or of another backend."""
    options: list[Any] = [
        option(
            rnd.choice(NAMES),
            **{"model": rnd.choice(("lead-m", "other-m")), **rnd.choice(({}, {}, {}, *DEFECTS))},
        )
        for _ in range(rnd.randrange(12))
    ]
    options += rnd.choice(([], [], ["no mapping", None]))
    settings = {
        "default": rnd.choice(("general", " deep ", "nope", None)),
        "options": rnd.choice((options, options, options, options, None, "text")),
    }
    backend = rnd.choice(
        ("model_map", "model_map", "model_map", " Model_Map ", "default", "profile_routes", None)
    )
    delegation = {
        "backend": backend,
        "backends": {"model_map": settings},
        "model": rnd.choice((None, "pin-m")),
    }
    return rnd.choice(
        (delegation,) * 12 + (None, {}, {"backend": "model_map"}, {"backend": "model_map", "backends": 1})
    )


class TestSameAnswerAsOneByOne(_RosterCase):
    def test_a_roster_gets_what_each_member_gets_by_itself(self) -> None:
        rnd = random.Random(817)
        seen = set()
        for _ in range(200):
            delegation, mode = random_delegation(rnd), rnd.choice((*MODES, "bogus", None))
            lead = rnd.choice(("lead-m", "lead-m", "far-m", None))
            self.configure(delegation, mode, lead)
            mode = mode if mode in MODES else "auto"
            own = delegation or {}
            alone = {
                name: resolve_member_route(mode, own, lead, settled_option(own, hint), member=name)
                for name, hint in HINTS.items()
            }
            together = route_map(own)
            for name, hint in HINTS.items():
                option_ = settled_option(together, hint)
                route = resolve_member_route(mode, together, lead, option_, member=name)
                self.assertEqual(route, alone[name], (mode, lead, delegation))
                seen.add((route.reason, route.option is not None))
            expected = {COORDINATOR_NAME: None, **{name: route.option for name, route in alone.items()}}
            self.assertEqual(self.planned(), expected, (mode, lead, delegation))
        reasons = {"subagents", "main_inherit", "main_pinned", "main_no_route", "main_backend_unsupported"}
        reasons |= {"routes_backend", "route_unknown", "route_missing"}
        self.assertEqual(seen, {(r, False) for r in reasons} | {("main_route", True), ("route", True)})

    def test_each_kind_of_hint_and_the_dispatched_fields(self) -> None:
        options = [
            option("general"),
            option("Reviewer"),
            option("deep"),
            option("deep", "n"),
            option("broken", ""),
        ]
        dispatches = (MemberDispatch("own", "sa-1", option="deep"), MemberDispatch("none", "sa-2"))
        self.board().record_member_dispatches(self.sid, dispatches)
        self.configure(RouteWork(*options).delegation)
        rows = self.get_ok(f"/swarms/{self.sid}")["members"]
        nothing = (None, False, None)
        self.assertEqual(
            {row["name"]: (row["option"], row["dispatch_recorded"], row["dispatch_option"]) for row in rows},
            {
                COORDINATOR_NAME: nothing,
                "own": (None, True, "deep"),
                "twice": ("deep", False, None),
                "near": nothing,
                "near-route": ("Reviewer", False, None),
                "malformed": nothing,
                "unknown": nothing,
                "none": (None, True, None),
            },
        )
        self.config = None
        self.assertEqual(set(self.planned().values()), {None})


class TestNothingIsKept(_RosterCase):
    def test_a_changed_configuration_counts_at_the_next_poll_without_a_new_revision(self) -> None:
        options = [option("general"), option("review")]
        delegation = {"backend": "model_map", "backends": {"model_map": {"options": options}}}
        self.configure(delegation)
        client = PartsClient(self.ctx(), self.sid)

        def polled() -> tuple[int, str | None, str | None]:
            rows = {row["name"]: row["option"] for row in client.poll()["members"]}
            return client.rev, rows["own"], rows["near"]

        client.ask()
        rev = client.rev
        self.assertEqual(polled(), (rev, "review", None))
        options[1]["name"] = "design"  # the same objects, so neither their identity nor a file tells
        self.assertEqual(polled(), (rev, None, "design"))
        delegation["backend"] = "default"
        self.assertEqual(polled(), (rev, None, None))

    def test_another_profile_never_gets_the_routes_of_the_first(self) -> None:
        self.configure(RouteWork(option("review")).delegation)
        other_db = self.db_path.parents[2] / "other" / "swarm.db"
        other_db.parent.mkdir()
        copy_store(self.db_path, other_db)  # the same Swarm at the same revision
        settings = {"delegation": RouteWork(option("deep")).delegation}
        other = ApiContext(db_path=other_db, config_reader=lambda: settings, clock=self.clock)
        for _ in range(2):
            self.assertEqual((self.planned()["own"], self.planned()["twice"]), ("review", None))
            rows = dispatch(other, "GET", f"/swarms/{self.sid}", {}).body["members"]
            theirs = {row["name"]: row["option"] for row in rows}
            self.assertEqual((theirs["own"], theirs["twice"]), (None, "deep"))
