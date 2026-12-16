"""Seed isolated default (Alpha) and beta (Beta) Swarms through SwarmBoard and SessionDB."""

from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

for _p in (str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[2])):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import gateway  # noqa: E402

from swarm_board.core.board import SwarmBoard  # noqa: E402
from swarm_board.core.db import SwarmDB  # noqa: E402
from swarm_board.core.models import MemberSpec, MessageDraft, RunBinding, SwarmSpec  # noqa: E402
from swarm_board.core.projection import derive_overview, read_snapshot  # noqa: E402

ALPHA_LEAD = "20261212_120000_000101"
ALPHA_W1 = ("20261212_120100_000102", "sa-alpha-w1")
ALPHA_W2 = ("20261212_120200_000103", "sa-alpha-w2")
BETA_LEAD = "20261212_121000_000201"
BETA_B1 = ("20261212_121100_000202", "sa-beta-b1")


@contextmanager
def _profile_scope(home: Path) -> Iterator[None]:
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override  # noqa: PLC0415

    token = set_hermes_home_override(str(home))
    try:
        yield
    finally:
        reset_hermes_home_override(token)


def _open_board(profile_home: Path, *, clock_fn: Callable[[], int]) -> tuple[SwarmBoard, Path]:
    from plugins.plugin_storage import plugin_data_dir, plugin_db  # noqa: PLC0415

    with _profile_scope(profile_home):
        db_path = Path(plugin_data_dir("swarm-board")) / "swarm.db"

        def _policy(_: Path) -> None:
            with _profile_scope(profile_home):
                plugin_db("swarm-board", "swarm.db").close()

        return SwarmBoard(SwarmDB(db_path, journal_policy=_policy), clock=clock_fn), db_path


def _create_sessions(
    state_db: Path,
    cwd: Path,
    lead_id: str,
    title: str,
    children: Sequence[tuple[str, str, Sequence[tuple[str, str]]]],
) -> None:
    from hermes_state import SessionDB  # noqa: PLC0415

    db = SessionDB(state_db)
    try:
        if db.get_session(lead_id) is None:
            db.create_session(lead_id, "gui", cwd=str(cwd), model="qa-local-no-provider")
            db.set_session_title(lead_id, title)
            db.append_message(lead_id, "user", f"Coordinate {title}.")
            db.append_message(lead_id, "assistant", f"Lead ready: {title}.")
        for child_id, subagent_id, msgs in children:
            if db.get_session(child_id) is None:
                cfg = {"_delegate_from": lead_id, "_subagent_id": subagent_id}
                db.create_session(
                    child_id, "subagent", parent_session_id=lead_id, model_config=cfg, cwd=str(cwd)
                )
                for role, content in msgs:
                    db.append_message(child_id, role, content)
    finally:
        db.close()


def _profile_meta(
    home: Path, swarm_db: Path, state_db: Path, *, lead_id: str, swarm: Any, members: dict[str, Any]
) -> dict[str, Any]:
    sw = {
        "id": swarm.id,
        "title": swarm.title,
        "goal": swarm.goal,
        "head_seq": swarm.head_seq,
        "rev": swarm.rev,
    }
    return {
        "home": str(home),
        "swarm_db": str(swarm_db),
        "state_db": str(state_db),
        "lead_session_id": lead_id,
        "swarm": sw,
        "members": members,
    }


def _seed_alpha(p: dict[str, Path], ts_now: int, t_open: int, stall_minutes: int) -> dict[str, Any]:
    w1_msgs = (
        ("user", "Alpha w1 task prompt unique-alpha-token."),
        ("assistant", "Alpha w1 finished baseline deliverable unique-alpha-reply."),
    )
    state_db = p["home"] / "state.db"
    kids = ((ALPHA_W1[0], ALPHA_W1[1], w1_msgs), (ALPHA_W2[0], ALPHA_W2[1], ()))
    _create_sessions(state_db, p["root"], ALPHA_LEAD, "Alpha Lead Session", kids)
    box = [t_open - 360]
    board, swarm_db = _open_board(p["home"], clock_fn=lambda: box[0])
    spec = SwarmSpec(
        title="Alpha",
        profile="default",
        lead_session_id=ALPHA_LEAD,
        lead_conversation_id=ALPHA_LEAD,
        goal="Alpha default profile integration goal.",
        members=(MemberSpec("w1"), MemberSpec("w2")),
    )
    alpha = board.create_swarm(spec)
    box[0] = t_open - 300
    board.bind_member_run(alpha.id, "w1", RunBinding(ALPHA_W1[1], ALPHA_W1[0], parent_session_id=ALPHA_LEAD))
    posts = (
        (t_open - 290, "coordinator", "@w1 @w2 Alpha kickoff for isolated gateway suite."),
        (t_open - 260, "w1", "@coordinator Alpha worker one started baseline check."),
        (t_open - 230, "coordinator", "@w1 Keep Alpha posts scoped to default profile."),
        (t_open - 200, "w1", "@coordinator Alpha worker one finished baseline handoff."),
        (t_open - 170, "coordinator", "@w2 Alpha baseline ready for second worker."),
    )
    for idx, (ts, author, text) in enumerate(posts, start=1):
        box[0] = ts
        res = board.post_message(alpha.id, MessageDraft(author, text))
        if res.message.seq != idx:
            raise AssertionError(f"Expected Alpha seq {idx}, got {res.message.seq}")
        if idx == 4:
            box[0] = t_open - 190
            board.finish_member_run(ALPHA_W1[0])
    box[0] = t_open
    board.bind_member_run(alpha.id, "w2", RunBinding(ALPHA_W2[1], ALPHA_W2[0], parent_session_id=ALPHA_LEAD))
    snap = read_snapshot(board.db, alpha.id, tail=None)
    if snap is None:
        raise AssertionError("Alpha snapshot missing after seed")
    w2 = {row.name: row for row in derive_overview(snap, now=ts_now, stall_minutes=stall_minutes)}["w2"]
    if w2.status != "needs_attention" or w2.rule != "run_unconfirmed" or w2.run_open_since != t_open:
        raise AssertionError(f"Unexpected w2 overview row after seed: {w2}")
    w1_meta = {
        "subagent_id": ALPHA_W1[1],
        "child_session_id": ALPHA_W1[0],
        "transcript_messages": [m[1] for m in w1_msgs],
    }
    w2_meta = {"subagent_id": ALPHA_W2[1], "child_session_id": ALPHA_W2[0], "run_open_since": t_open}
    return _profile_meta(
        p["home"],
        swarm_db,
        state_db,
        lead_id=ALPHA_LEAD,
        swarm=snap.swarm,
        members={"w1": w1_meta, "w2": w2_meta},
    )


def _seed_beta(p: dict[str, Path], t_open: int) -> dict[str, Any]:
    b1_msgs = (
        ("user", "Beta b1 private task prompt unique-beta-secret."),
        ("assistant", "Beta b1 finished private deliverable unique-beta-reply."),
    )
    state_db = p["beta_home"] / "state.db"
    _create_sessions(
        state_db, p["root"], BETA_LEAD, "Beta Lead Session", ((BETA_B1[0], BETA_B1[1], b1_msgs),)
    )
    box = [t_open - 320]
    board, swarm_db = _open_board(p["beta_home"], clock_fn=lambda: box[0])
    spec = SwarmSpec(
        title="Beta",
        profile="beta",
        lead_session_id=BETA_LEAD,
        lead_conversation_id=BETA_LEAD,
        goal="Beta secondary profile isolated goal.",
        members=(MemberSpec("b1"),),
    )
    beta = board.create_swarm(spec)
    box[0] = t_open - 280
    board.bind_member_run(beta.id, "b1", RunBinding(BETA_B1[1], BETA_B1[0], parent_session_id=BETA_LEAD))
    for ts, author, text in (
        (t_open - 250, "coordinator", "@b1 Beta kickoff isolated from default."),
        (t_open - 220, "b1", "@coordinator Beta worker finished isolated handoff."),
    ):
        box[0] = ts
        board.post_message(beta.id, MessageDraft(author, text))
    box[0] = t_open - 210
    board.finish_member_run(BETA_B1[0])
    snap = read_snapshot(board.db, beta.id, tail=None)
    if snap is None:
        raise AssertionError("Beta snapshot missing after seed")
    b1_meta = {
        "subagent_id": BETA_B1[1],
        "child_session_id": BETA_B1[0],
        "transcript_messages": [m[1] for m in b1_msgs],
    }
    return _profile_meta(
        p["beta_home"], swarm_db, state_db, lead_id=BETA_LEAD, swarm=snap.swarm, members={"b1": b1_meta}
    )


def seed_all(root: Path, *, now: int | None = None, stall_minutes: int = 10) -> dict[str, Any]:
    """Seed Alpha in profile `default` and Beta in profile `beta`, writing <root>/fixture.json."""
    p = gateway.sandbox_paths(root)
    ts_now = int(time.time()) if now is None else int(now)
    t_open = ts_now - 40 * 60
    profs = {"default": _seed_alpha(p, ts_now, t_open, stall_minutes), "beta": _seed_beta(p, t_open)}
    meta: dict[str, Any] = {"now": ts_now, "stall_minutes": stall_minutes, "profiles": profs}
    (p["root"] / "fixture.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def append_alpha_post(root: Path, *, author: str = "w1", text: str | None = None) -> dict[str, Any]:
    """Append one post to Alpha via SwarmBoard and return its seq and rev."""
    p = gateway.sandbox_paths(root)
    fixture = json.loads((p["root"] / "fixture.json").read_text("utf-8"))
    swarm_id = str(fixture["profiles"]["default"]["swarm"]["id"])
    msg_text = text or "@coordinator Alpha delta poll update."
    board, _ = _open_board(p["home"], clock_fn=lambda: int(time.time()))
    res = board.post_message(swarm_id, MessageDraft(author, msg_text))
    return {"swarm_id": swarm_id, "seq": res.message.seq, "rev": res.rev, "author": author, "text": msg_text}


def main(argv: Sequence[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Seed isolated Alpha/Beta Swarms")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("seed").add_argument("root", type=Path)
    p_post = sub.add_parser("post")
    p_post.add_argument("root", type=Path)
    p_post.add_argument("--author", default="w1")
    p_post.add_argument("--text", default=None)
    args = ap.parse_args(argv)
    if args.cmd == "seed":
        pr = seed_all(args.root)["profiles"]
        out = {"seeded": True, "default": pr["default"]["swarm"]["id"], "beta": pr["beta"]["swarm"]["id"]}
    else:
        out = append_alpha_post(args.root, author=args.author, text=args.text)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
