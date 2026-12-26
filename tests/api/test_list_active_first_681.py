"""The Swarm list is cut at a limit: an active Swarm never loses its place to closed ones."""

from __future__ import annotations

from unittest import mock

from swarm_board.api import handlers

from .test_decisions_553 import ask_fields
from .test_http_api import _ApiCase


class TestActiveSwarmsStayInTheList(_ApiCase):
    def test_an_old_active_swarm_stays_and_the_order_is_still_the_latest_change(self) -> None:
        waiting = self.seed_swarm("lead-old")
        self.board().ask_decision(waiting, ask_fields())
        closed = []
        for n in range(3):
            self.clock.now += 60
            closed.append(self.seed_swarm(f"lead-{n}"))
            self.board().close_swarm(closed[-1])
        self.clock.now += 60
        newest = self.seed_swarm("lead-new")
        with mock.patch.object(handlers, "LIST_LIMIT", 3):
            rows = self.get_ok("/swarms")["swarms"]
            self.assertEqual([s["id"] for s in rows], [newest, closed[-1], waiting])
            self.assertEqual([s["open_decisions"] for s in rows], [0, 0, 1])
            ended = self.get_ok("/swarms", state="closed")["swarms"]
        self.assertEqual([s["id"] for s in ended], closed[::-1])

    def test_the_token_of_the_active_ones_names_only_what_the_chip_shows(self) -> None:
        active, ended = self.seed_swarm("lead-a"), self.seed_swarm("lead-z")
        self.board().close_swarm(ended)
        first = self.get_ok("/swarms", state="active")
        every = self.get_ok("/swarms")
        self.assertNotEqual(first["rev"], every["rev"])
        other = self.seed_swarm("lead-y")
        self.board().close_swarm(other)
        self.assertEqual(
            self.get_ok("/swarms", state="active", rev=first["rev"]),
            {"rev": first["rev"], "unchanged": True},
        )
        self.assertFalse(self.get_ok("/swarms", rev=every["rev"]).get("unchanged", False))
        self.board().ask_decision(active, ask_fields())
        [row] = self.get_ok("/swarms", state="active", rev=first["rev"])["swarms"]
        self.assertEqual((row["id"], row["open_decisions"]), (active, 1))
