"""Surface tests for stall reasons: HTTP API, CLI show/list, /swarm-board status, and status_view."""

from __future__ import annotations

from typing import Any

from tests.hermes.test_cli import CliCase, columns

ATT_KEYS = frozenset({"reason", "evidence_seq", "next_actor"})
STALL_KEYS = ("stalled", "reason", "evidence_seq", "next_actor", "needs_you")
SHOW_HEADER = ["MEMBER", "ROLE", "RUN", "STATUS", "RULE", "UNREAD", "LAST POST"]


def _row_reason(row: dict[str, Any]) -> tuple[Any, ...]:
    return (row["reason"], row["evidence_seq"], row["next_actor"])


def _summary_stall(row: dict[str, Any]) -> tuple[Any, ...]:
    return (row["stalled"], row["reason"], row["next_actor"], row["needs_you"])


class TestStallReasonsSurfaces(CliCase):
    def views(self, title: str) -> tuple[dict[str, Any], dict[str, Any]]:
        kw = {"session_id": f"lead-{title}", "conversation_id": f"conv-{title}"}
        return (
            self.ctx.call_as_lead("swarm_admin", {"action": "status"}, **kw),
            self.ctx.call_as_lead("swarm_read", {"status": True}, **kw)["status"],
        )

    def slash(self, title: str) -> str:
        return str(self.ctx.run_command("swarm-board", "status", session_id=f"lead-{title}"))

    def seed_handoff_and_question(self, title: str) -> tuple[str, int, int]:
        sid = self.seed_swarm(title, ("impl-1", "impl-2"))
        self.start(sid, "impl-1")
        self.board().finish_member_run("cs-impl-1")
        handoff = self.post(sid, "coordinator", "@impl-1 finish the route")
        self.start(sid, "impl-2")
        question = self.post(sid, "impl-2", "@impl-1 which status code?")
        self.board().finish_member_run("cs-impl-2")
        self.ctx.clock.advance(10 * 60)
        return sid, handoff, question

    def seed_unconfirmed(self, title: str) -> str:
        sid = self.seed_swarm(title, ("impl-1",))
        self.start(sid, "impl-1")
        self.ctx.clock.advance(30 * 60)
        return sid

    def test_detail_api_carries_reason_evidence_next_actor_and_needs_you(self) -> None:
        healthy = self.seed_swarm("Healthy", ("impl-1",))
        self.start(healthy, "impl-1")
        h_body = self.api(f"/swarms/{healthy}")
        h_impl = next(m for m in h_body["overview"]["members"] if m["name"] == "impl-1")
        self.assertEqual(_row_reason(h_impl), (None, None, None))
        self.assertEqual(tuple(h_body["stall"][k] for k in STALL_KEYS), (False, None, None, None, False))

        sid, handoff, question = self.seed_handoff_and_question("DetailStall")
        body = self.api(f"/swarms/{sid}")
        rows = {m["name"]: m for m in body["overview"]["members"]}
        self.assertEqual(_row_reason(rows["impl-1"]), ("stopped_with_handoff", handoff, "coordinator"))
        self.assertEqual(_row_reason(rows["impl-2"]), ("unanswered_question", question, "impl-1"))
        want = (True, "stopped_with_handoff", handoff, "coordinator", True)
        self.assertEqual(tuple(body["stall"][k] for k in STALL_KEYS), want)

    def test_list_summary_and_list_json_carry_stall_fields(self) -> None:
        healthy = self.seed_swarm("Live", ("impl-1",))
        self.start(healthy, "impl-1")
        waiting = self.seed_swarm("Waiting", ("impl-1", "impl-2"))
        self.start(waiting, "impl-1")
        self.post(waiting, "impl-1", "@impl-2 ready?")
        self.board().finish_member_run("cs-impl-1")
        idle = self.seed_swarm("Idle", ("impl-1",))
        before = self.api("/swarms")
        self.assertTrue(all(_summary_stall(r) == (False, None, None, False) for r in before["swarms"]))
        self.ctx.clock.advance(10 * 60)
        listed = self.api("/swarms", rev=before["rev"])
        self.assertFalse(listed["unchanged"])
        self.assertEqual(self.cli_json("list"), self.api("/swarms"))
        by_id = {s["id"]: _summary_stall(s) for s in listed["swarms"]}
        self.assertEqual(by_id[healthy], (False, None, None, False))
        self.assertEqual(by_id[waiting], (True, "unanswered_question", "impl-2", False))
        self.assertEqual(by_id[idle], (True, "no_activity", "coordinator", True))

    def test_show_renders_stall_line_and_attention_block_and_omits_when_healthy(self) -> None:
        healthy = self.seed_swarm("ShowHealthy", ("impl-1",))
        self.start(healthy, "impl-1")
        h_out = self.cli("show", healthy).out
        self.assertIn("Stall: not stalled (idle 0s, threshold 600s)", h_out)
        self.assertTrue("needs you:" not in h_out and "Attention:" not in h_out)
        self.assertEqual(columns(next(x for x in h_out.splitlines() if x.startswith("MEMBER"))), SHOW_HEADER)

        sid, handoff, question = self.seed_handoff_and_question("ShowStall")
        self.assertEqual(self.cli_json("show", sid), self.api(f"/swarms/{sid}"))
        lines = self.cli("show", sid).out.splitlines()
        self.assertEqual(columns(next(x for x in lines if x.startswith("MEMBER"))), SHOW_HEADER)
        self.assertEqual(len(columns(next(x for x in lines if x.startswith("impl-1")))), 7)
        si = next(i for i, x in enumerate(lines) if x.startswith("Stall: STALLED"))
        self.assertEqual(lines[si], "Stall: STALLED (stopped_with_handoff): idle 600s, threshold 600s")
        self.assertEqual(lines[si + 1], f"  next: coordinator  evidence: #{handoff}  needs you: yes")
        ai = lines.index("Attention:")
        self.assertEqual(lines[ai - 1], "")
        att1 = f"  @impl-1  stopped_with_handoff  #{handoff}  next: coordinator"
        att2 = f"  @impl-2  unanswered_question  #{question}  next: impl-1"
        self.assertEqual(lines[ai + 1 : ai + 3], [att1, att2])

        u_lines = self.cli("show", self.seed_unconfirmed("ShowUnconf")).out.splitlines()
        self.assertIn("  next: coordinator  evidence: -  needs you: no", u_lines)
        self.assertIn("  @impl-1  run_unconfirmed  -  next: coordinator", u_lines)
        idle = self.seed_swarm("ShowIdle", ("impl-1",))
        self.ctx.clock.advance(10 * 60)
        i_out = self.cli("show", idle).out
        self.assertIn("  next: coordinator  evidence: -  needs you: yes", i_out.splitlines())
        self.assertNotIn("Attention:", i_out)

    def test_slash_status_appends_reasons_only_when_present(self) -> None:
        self.start(self.seed_swarm("SlashHealthy", ("impl-1",)), "impl-1")
        h_out = self.slash("SlashHealthy")
        self.assertIn("  @impl-1  worker  running  run_active  unread 0", h_out.splitlines())
        self.assertIn("Stall: no (idle 0s, threshold 10 min)", h_out.splitlines())
        self.assertTrue("reason " not in h_out and "needs you " not in h_out)

        _, handoff, question = self.seed_handoff_and_question("SlashStall")
        s_lines = self.slash("SlashStall").splitlines()
        for want in (
            f"  @impl-1  worker  stopped  stopped_with_unread_mentions  unread 2"
            f"  reason stopped_with_handoff  evidence #{handoff}  next coordinator",
            f"  @impl-2  worker  stopped  unanswered_question  unread 0"
            f"  reason unanswered_question  evidence #{question}  next impl-1",
            f"Stall: STALLED (idle 600s, threshold 10 min)"
            f"  reason stopped_with_handoff  evidence #{handoff}  next coordinator  needs you yes",
        ):
            self.assertIn(want, s_lines)
        self.seed_unconfirmed("SlashUnconf")
        u_lines = self.slash("SlashUnconf").splitlines()
        for want in (
            "  @impl-1  worker  running  run_unconfirmed  unread 0"
            "  reason run_unconfirmed  evidence -  next coordinator",
            "Stall: STALLED (idle 1800s, threshold 10 min)"
            "  reason run_unconfirmed  evidence -  next coordinator  needs you no",
        ):
            self.assertIn(want, u_lines)

    def test_status_view_omits_new_keys_when_healthy_and_populates_when_stalled(self) -> None:
        self.start(self.seed_swarm("ViewHealthy", ("impl-1",)), "impl-1")
        for view in self.views("ViewHealthy"):
            self.assertNotIn("stall", view)
            self.assertTrue(all(ATT_KEYS.isdisjoint(row) for row in view["roster"]))

        _, handoff, question = self.seed_handoff_and_question("ViewStall")
        stall_vals = ("stopped_with_handoff", handoff, "coordinator", True)
        for view in self.views("ViewStall"):
            self.assertEqual(set(view["stall"]), set(STALL_KEYS[1:]))
            self.assertEqual(tuple(view["stall"][k] for k in STALL_KEYS[1:]), stall_vals)
            by = {row["name"]: row for row in view["roster"]}
            self.assertTrue(ATT_KEYS.isdisjoint(by["coordinator"]))
            self.assertEqual(_row_reason(by["impl-1"]), ("stopped_with_handoff", handoff, "coordinator"))
            self.assertEqual(_row_reason(by["impl-2"]), ("unanswered_question", question, "impl-1"))
