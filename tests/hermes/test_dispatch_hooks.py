"""Hook correlation and dispatch accounting tests."""

from __future__ import annotations

import json
import unittest
from typing import Any

from swarm_board.core import MEMBER_DISPATCH_ACTION
from swarm_board.core.projection import derive_overview, detect_stall, read_snapshot
from tests.hermes.fake_ctx import post_tool_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase

_REF = {"status": "error", "summary": None, "error": "refused", "api_calls": 0, "duration_seconds": 0}
_BG_BASE = {"status": "dispatched", "mode": "background", "note": "bg", "live_transcripts_hint": "tail -f"}
_SYNC_BASE = {"live_transcripts": [], "note": "ran synchronously", "total_duration_seconds": 1.0}


def _refused(idx: int) -> dict[str, Any]:
    return {"task_index": idx, **_REF, "route": {"backend": "default", "refused": True}}


def _bg(del_id: str, sa_ids: list[str | None] | None, **kw: Any) -> str:
    n = len(sa_ids) if isinstance(sa_ids, list) else 0
    goals = kw.get("goals", ["..."] * (n + len(kw.get("refused") or ())))
    body: dict[str, Any] = {**_BG_BASE, "count": n, "delegation_id": del_id, "goals": goals}
    body["live_transcripts"] = [f"/var/tmp/live/{del_id}/task-0.log"]
    if sa_ids is not None:
        body["subagent_ids"] = sa_ids
        if any(isinstance(s, str) for s in sa_ids):
            body["control_hint"] = "Use delegate_task(action=...) to steer."
    units = kw.get("units")
    if units is not None and len(units) >= 2:
        body["units"] = [{"delegation_id": d, "group": None, "task_indexes": [i]} for d, i in units]
    if kw.get("refused") is not None:
        body["refused"] = kw["refused"]
    return json.dumps(body)


def _sync(del_id: str, *rows: tuple[int, str | None]) -> str:
    res = [
        {"task_index": i, "subagent_id": s, "status": "completed", "summary": "ok"} if s else _refused(i)
        for i, s in rows
    ]
    return json.dumps({**_SYNC_BASE, "delegation_id": del_id, "results": res})


class TestDispatchHooks(HookTestCase):
    def start_named(self, *names: str) -> str:
        self.ctx.set_setting("max_live_members", max(8, len(names)))
        args = {"action": "start", "title": "D", "members": [{"name": n, "role": "worker"} for n in names]}
        res = self.ctx.call_as_lead("swarm_admin", args, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertTrue(res["ok"], res)
        return str(res["swarm_id"])

    def mk(self, sid: str, member: str) -> str:
        return f"[swarm:{sid} member:{member}] Work."

    def tasks(self, sid: str, *names: str) -> dict[str, Any]:
        return {"tasks": [{"goal": self.mk(sid, n)} for n in names]}

    def dispatch_of(self, sid: str) -> dict[str, str | None]:
        snap = read_snapshot(self.core().db, sid)
        assert snap is not None
        return {name: facts.dispatch for name, facts in snap.facts.items()}

    def run_dels(self, sid: str, member: str) -> list[str | None]:
        return [r.delegation_id for r in self.core().list_member_runs(sid, member=member)]

    def fire_del(self, args: Any, result: Any, *, session: str = LEAD) -> None:
        kw = {"session_id": session, "conversation_id": LEAD_CONV, "tool_name": "delegate_task"}
        self.ctx.fire("post_tool_call", **post_tool_call_payload(**kw, args=args, result=result))

    def assert_bound(self, sid: str, member: str, del_id: str) -> None:
        self.assertEqual((self.dispatch_of(sid)[member], self.run_dels(sid, member)), ("bound", [del_id]))

    def test_refused_calls_and_first_dispatch_across_shapes(self) -> None:
        members = ("bg1", "bg2", "mu1", "mu2", "sy1", "sy2", "lg1")
        sid = self.start_named(*members)
        before = self.dump()
        for bad in (json.dumps({"error": "concurrency limit"}), "{bad", "x" * 1_000_001):
            self.fire_del(self.tasks(sid, "bg1", "bg2"), bad)
        self.assertEqual(self.dispatch_of(sid), {"coordinator": None, **dict.fromkeys(members, "reserved")})
        self.assertEqual(self.dump(), before)
        for m in members:
            self.spawn(f"sa-{m}", f"cs-{m}", goal=self.mk(sid, m))
        self.fire_del(self.tasks(sid, "bg1", "bg2"), _bg("d-bg", ["sa-bg1", "sa-bg2"]))
        mu_u = [("d-mu-a", 0), ("d-mu-b", 1)]
        self.fire_del(self.tasks(sid, "mu1", "mu2"), _bg("d-mu", ["sa-mu1", "sa-mu2"], units=mu_u))
        self.fire_del(self.tasks(sid, "sy1", "sy2"), _sync("d-sy", (0, "sa-sy1"), (1, "sa-sy2")))
        self.fire_del({"goal": self.mk(sid, "lg1")}, _bg("d-lg", ["sa-lg1"]))
        ev = [e for e in self.core().list_audit_events(swarm_id=sid) if e.action == MEMBER_DISPATCH_ACTION]
        logged = {e.detail["member"]: (e.detail["subagent_id"], e.detail["delegation_id"]) for e in ev}
        for m, d in zip(members, ("d-bg", "d-bg", "d-mu-a", "d-mu-b", "d-sy", "d-sy", "d-lg"), strict=True):
            self.assert_bound(sid, m, d)
            self.assertEqual(logged.get(m), (f"sa-{m}", d))

    def test_partial_refusal_marks_missing_without_shifting_and_recovers(self) -> None:
        sid = self.start_named("aa1", "aa2", "bb1", "bb2", "bb3", "cc1", "cc2", "dd1", "dd2")
        r0 = [_refused(0)]
        mu = _bg("d-b", ["sa-b2", "sa-b3"], units=[("d-bu1", 1), ("d-bu2", 2)], refused=r0)
        cases = (
            (("aa1", "aa2"), (("aa2", "sa-a2", "d-a"),), _bg("d-a", ["sa-a2"], refused=r0)),
            (("bb1", "bb2", "bb3"), (("bb2", "sa-b2", "d-bu1"), ("bb3", "sa-b3", "d-bu2")), mu),
            (("cc1", "cc2"), (("cc2", "sa-c2", "d-c"),), _bg("d-c", [None, "sa-c2"])),
            (("dd1", "dd2"), (("dd2", "sa-d2", "d-d"),), _sync("d-d", (0, None), (1, "sa-d2"))),
        )
        for batch, kept, result in cases:
            for member, sa, _ in kept:
                self.spawn(sa, f"cs-{member}", goal=self.mk(sid, member))
            self.fire_del(self.tasks(sid, *batch), result)
            self.assertEqual(self.dispatch_of(sid)[batch[0]], "missing")
            for member, _, del_id in kept:
                self.assert_bound(sid, member, del_id)
        self.spawn("sa-a1-new", "cs-a1-new", goal=self.mk(sid, "aa1"))
        self.fire_del(self.tasks(sid, "aa1"), _bg("d-retry", ["sa-a1-new"]))
        self.assert_bound(sid, "aa1", "d-retry")

    def test_sent_checkin_enforcement_and_wrong_marker_start(self) -> None:
        names = ("bg1", "bg2", "mu1", "mu2", "sy1")
        sid = self.start_named(*names)
        for t in ("1", "2", "u1", "u2", "y", "x"):
            self.spawn(f"sa-{t}", f"cs-{t}", goal="Markerless child.")
        self.fire_del(self.tasks(sid, "bg1", "bg2"), _bg("d-bg", ["sa-1", "sa-2"]))
        mu_u = [("d-mu-1", 0), ("d-mu-2", 1)]
        self.fire_del(self.tasks(sid, "mu1", "mu2"), _bg("d-mu", ["sa-u1", "sa-u2"], units=mu_u))
        self.fire_del(self.tasks(sid, "sy1"), _sync("d-sy", (0, "sa-y")))
        self.assertEqual({k: self.dispatch_of(sid)[k] for k in names}, dict.fromkeys(names, "sent"))
        before = self.dump()
        for sa, cs, needle in (("sa-2", "cs-2", 'member="bg2"'), ("sa-x", "cs-x", "report this refusal")):
            err = self.checkin("bg1", sa, cs, swarm_id=sid)
            self.assertEqual((err["error"], needle in err["message"]), ("authorization_error", True))
        self.spawn("sa-x", "cs-wrong", goal=self.mk(sid, "bg1"))
        self.assertEqual((self.dispatch_of(sid)["bg1"], self.run_dels(sid, "bg1")), ("sent", []))
        self.assertEqual(self.dump(), before)
        rows = (("bg1", "1", "d-bg"), ("mu1", "u1", "d-mu-1"), ("mu2", "u2", "d-mu-2"), ("sy1", "y", "d-sy"))
        for m, t, d in rows:
            self.assertTrue(self.checkin(m, f"sa-{t}", f"cs-{t}", swarm_id=sid)["ok"])
            self.assert_bound(sid, m, d)

    def test_owner_keeps_slot_edge_cases_and_legacy_no_record(self) -> None:
        sid = self.start_named("mm1", "mm2")
        t1, t2 = self.tasks(sid, "mm1"), self.tasks(sid, "mm2")
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "mm1"))
        self.fire_del(t1, _bg("d-1", ["sa-1"]))
        before_unrel = self.dump()
        self.fire_del(t2, _bg("d-o", ["sa-o"]), session="other-lead")
        for res in (_bg("d-1", ["sa-1"]), _bg("d-2", ["sa-other"]), _bg("d-3", [None])):
            self.fire_del(t1, res)
        self.fire_del(self.tasks(sid, "mm2", "mm2"), _bg("d-dup", ["sa-x", "sa-y"]))
        self.fire_del(t2, _bg("d-bad", ["sa-x", "sa-y"]))
        self.fire_del(t2, _bg("d-g", ["sa-x"], goals=["a", "b"]))
        self.fire_del(t2, _sync("d-s", (0, "sa-x"), (1, "sa-y")))
        self.assertEqual(self.dump(), before_unrel)
        stop_p = subagent_stop_payload(parent_session_id=LEAD, child_session_id="cs-1")
        self.ctx.fire("subagent_stop", **stop_p)
        self.spawn("sa-other", "cs-other", goal=self.mk(sid, "mm1"))
        self.assertEqual(self.slot_of(sid, "mm1"), ("running", "sa-other"))
        self.fire_del(t1, _bg("d-other", ["sa-other"]))
        self.assertEqual(self.latest_dispatch(sid, "mm1"), ("sa-other", "d-other"))
        self.assertEqual(self.run_dels(sid, "mm1"), ["d-1", "d-other"])
        self.spawn("sa-1", "cs-1", goal=self.mk(sid, "mm1"))
        self.fire_del({"action": "continue", "subagent_id": "sa-1"}, _bg("d-old", ["sa-1"]))
        self.assertEqual(self.slot_of(sid, "mm1"), ("running", "sa-other"))
        self.assertEqual(self.run_dels(sid, "mm1"), ["d-1", "d-other"])
        self.stop_run("cs-other")
        self.spawn("sa-other", "cs-other", goal=self.mk(sid, "mm1"))
        self.fire_del({"action": "continue", "subagent_id": "sa-other"}, _bg("d-cont", ["sa-other"]))
        self.assertEqual(self.run_dels(sid, "mm1"), ["d-1", "d-other", "d-cont"])
        self.spawn("sa-free", "", goal=self.mk(sid, "mm2"))
        before_free = self.dump()
        self.fire_del({"tasks": [{"goal": "Summarize README."}]}, _bg("d-free", ["sa-free"]))
        self.assertEqual(self.dump(), before_free)
        self.assertEqual((self.dispatch_of(sid)["mm2"], self.run_dels(sid, "mm2")), ("reserved", []))
        snap, now = read_snapshot(self.core().db, sid), int(self.ctx.clock())
        assert snap is not None
        row = next(r for r in derive_overview(snap, now=now) if r.name == "mm2")
        st = detect_stall(snap, now=now).stalled
        self.assertEqual((row.status, row.rule, st), ("queued", "awaiting_start", False))
        self.assertTrue(self.checkin("mm2", "sa-free", "cs-free", swarm_id=sid)["ok"])
        self.assertEqual(self.dispatch_of(sid)["mm2"], "bound")

    def slot_of(self, sid: str, member: str) -> tuple[str, str | None]:
        rec = self.core().get_member(sid, member)
        assert rec is not None
        return (rec.run_state, rec.subagent_id)

    def stop_run(self, child_session_id: str) -> None:
        self.ctx.fire(
            "subagent_stop",
            **subagent_stop_payload(parent_session_id=LEAD, child_session_id=child_session_id),
        )

    def latest_dispatch(self, sid: str, member: str) -> tuple[str | None, str | None] | None:
        for ev in self.core().list_audit_events(swarm_id=sid, order="desc"):
            if ev.action == MEMBER_DISPATCH_ACTION and ev.detail.get("member") == member:
                sa, del_id = ev.detail.get("subagent_id"), ev.detail.get("delegation_id")
                return (str(sa) if sa is not None else None, str(del_id) if del_id is not None else None)
        return None

    def test_stopped_slot_rebinds_on_new_dispatch_while_live_and_checkin_stay_refused(self) -> None:
        sid = self.start_named("bg", "mu", "co", "sy")
        self.spawn("sa-bg1", "cs-bg1", goal=self.mk(sid, "bg"))
        self.fire_del(self.tasks(sid, "bg"), _bg("d-bg1", ["sa-bg1"]))
        # C1: start with the marker while the owner is live binds nothing.
        self.spawn("sa-live-x", "cs-live-x", goal=self.mk(sid, "bg"))
        self.assertEqual(self.slot_of(sid, "bg"), ("running", "sa-bg1"))
        self.assertEqual(self.run_dels(sid, "bg"), ["d-bg1"])
        self.stop_run("cs-bg1")
        # C3: Check-in of another direct child into a stopped slot with a record stays refused.
        self.spawn("sa-intruder", "cs-intruder", goal="Markerless child.")
        err = self.checkin("bg", "sa-intruder", "cs-intruder", swarm_id=sid)
        self.assertEqual(err["error"], "authorization_error")
        self.assertEqual(self.slot_of(sid, "bg"), ("stopped", "sa-bg1"))

        self.spawn("sa-mu1", "cs-mu1", goal=self.mk(sid, "mu"))
        self.fire_del(self.tasks(sid, "mu"), _bg("d-mu1", ["sa-mu1"]))
        self.stop_run("cs-mu1")

        self.spawn("sa-sy1", "cs-sy1", goal=self.mk(sid, "sy"))
        self.stop_run("cs-sy1")
        self.fire_del(self.tasks(sid, "sy"), _sync("d-sy1", (0, "sa-sy1")))

        modes = (
            ("bg_single", "bg", "d-bg1", "d-bg2", self.tasks(sid, "bg"), _bg("d-bg2", ["sa-bg2"])),
            (
                "bg_units",
                "mu",
                "d-mu1",
                "d-mu2",
                self.tasks(sid, "mu", "co"),
                _bg("d-mu-batch", ["sa-mu2", "sa-co1"], units=[("d-mu2", 0), ("d-co1", 1)]),
            ),
            ("sync", "sy", "d-sy1", "d-sy2", self.tasks(sid, "sy"), _sync("d-sy2", (0, "sa-sy2"))),
        )
        for mode, member, del1, del2, args, result in modes:
            with self.subTest(mode=mode):
                sa2, cs2 = f"sa-{member}2", f"cs-{member}2"
                self.spawn(sa2, cs2, goal=self.mk(sid, member))
                self.assertEqual(self.slot_of(sid, member), ("running", sa2))
                posted = self.post("replacement post", sa2, cs2)
                self.assertTrue(posted["ok"], posted)
                self.assertEqual(posted["author"], member)
                stored = [m for m in self.core().read_messages(sid).messages if m.seq == posted["seq"]]
                self.assertEqual([(m.author, m.text) for m in stored], [(member, "replacement post")])
                if mode == "bg_units":
                    self.spawn("sa-co1", "cs-co1", goal=self.mk(sid, "co"))
                if mode == "sync":
                    self.stop_run(cs2)
                self.fire_del(args, result)
                self.assertEqual(self.dispatch_of(sid)[member], "bound")
                self.assertEqual(self.latest_dispatch(sid, member), (sa2, del2))
                self.assertEqual(self.run_dels(sid, member), [del1, del2])
                if mode == "bg_units":
                    self.assert_bound(sid, "co", "d-co1")
                if mode == "bg_single":
                    # B: while replacement is live, continue of old owner changes nothing.
                    before_old = self.dump()
                    self.spawn("sa-bg1", "cs-bg1", goal=self.mk(sid, "bg"))
                    self.fire_del({"action": "continue", "subagent_id": "sa-bg1"}, _bg("d-old", ["sa-bg1"]))
                    self.assertEqual(self.dump(), before_old)

    def test_live_owner_continue_binds_while_the_record_names_an_earlier_subagent(self) -> None:
        sid = self.start_named("mm1")
        self.spawn("sa-a", "cs-a", goal=self.mk(sid, "mm1"))
        self.fire_del(self.tasks(sid, "mm1"), _bg("d-a", ["sa-a"]))
        self.stop_run("cs-a")
        # sa-n replaces sa-a and its result is never recorded: the record still names sa-a.
        self.spawn("sa-n", "cs-n", goal=self.mk(sid, "mm1"))
        self.assertEqual(self.latest_dispatch(sid, "mm1"), ("sa-a", "d-a"))
        self.ctx.clock.advance(60)
        self.assertTrue(self.post("[done] parser finished", "sa-n", "cs-n")["ok"])
        self.ctx.clock.advance(60)

        def runs() -> list[tuple[str | None, str]]:
            return [
                (r.subagent_id, r.end_status or "open")
                for r in self.core().list_member_runs(sid, member="mm1")
            ]

        def overview() -> tuple[str, str]:
            snap = read_snapshot(self.core().db, sid)
            assert snap is not None
            row = next(r for r in derive_overview(snap, now=int(self.ctx.clock())) if r.name == "mm1")
            return (row.status, row.rule)

        self.assertEqual(
            (runs(), overview()), ([("sa-a", "completed"), ("sa-n", "open")], ("done", "latest_post_done"))
        )
        # The stop hook of sa-n was lost; the Lead continues sa-n: same ids, original goal.
        self.spawn("sa-n", "cs-n", goal=self.mk(sid, "mm1"))
        continued = [("sa-a", "completed"), ("sa-n", "unknown"), ("sa-n", "open")]
        self.assertEqual(runs(), continued)
        self.assertEqual(self.slot_of(sid, "mm1"), ("running", "sa-n"))
        self.ctx.clock.advance(60)
        self.assertEqual(overview(), ("working", "run_active"))
        # Another subagent carrying the marker still binds nothing while the owner is live.
        self.spawn("sa-x", "cs-x", goal=self.mk(sid, "mm1"))
        self.assertEqual((self.slot_of(sid, "mm1"), runs()), (("running", "sa-n"), continued))


if __name__ == "__main__":
    unittest.main()
