"""The Swarm list says which session leads each Swarm, and answers the rest byte for byte as before."""

from __future__ import annotations

import json
import sqlite3
import tempfile
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from unittest import mock

from swarm_board.api.handlers import ApiContext, dispatch
from swarm_board.core.board import SwarmBoard
from swarm_board.core.db import StoreStamp
from swarm_board.core.models import MemberSpec, MessageDraft, SwarmSpec

T0 = 1_700_000_000

# Captured on 9bf8a34, before the field existed; never regenerate after the change.
EXPECTED_LIST_JSON: bytes = (
    b'{"rev":"126d36ed8cc02664","unchanged":false,"state":"all","swarms":[{"id":"sw_0000000000'
    b'03","title":"One of B","state":"active","head_seq":1,"rev":2,"running_count":0,"member_c'
    b'ount":1,"stalled":false,"reason":null,"next_actor":null,"needs_you":false,"stall_episode'
    b'":null,"lead_ended":false,"open_decisions":0,"needs_attention":0,"created_at":1700000120'
    b',"updated_at":1700000120,"closed_at":null},{"id":"sw_000000000002","title":"Second of A"'
    b',"state":"active","head_seq":0,"rev":1,"running_count":0,"member_count":1,"stalled":fals'
    b'e,"reason":null,"next_actor":null,"needs_you":false,"stall_episode":null,"lead_ended":fa'
    b'lse,"open_decisions":0,"needs_attention":0,"created_at":1700000060,"updated_at":17000000'
    b'60,"closed_at":null},{"id":"sw_000000000001","title":"First of A","state":"closed","head'
    b'_seq":1,"rev":2,"running_count":0,"member_count":1,"stalled":false,"reason":null,"next_a'
    b'ctor":null,"needs_you":false,"stall_episode":null,"lead_ended":false,"open_decisions":0,'
    b'"needs_attention":0,"created_at":1700000000,"updated_at":1700000000,"closed_at":17000000'
    b"00}]}"
)
# One for each table, whatever the number of Swarms: a list without news derives none of them.
EXPECTED_LIST_STATEMENTS = 35


@contextmanager
def _traced_statements() -> Iterator[list[str]]:
    """Record every SQL statement of the connections opened in this block."""
    real_connect = sqlite3.connect
    statements: list[str] = []

    def connect(*args: Any, **kwargs: Any) -> sqlite3.Connection:
        conn: sqlite3.Connection = real_connect(*args, **kwargs)
        conn.set_trace_callback(statements.append)
        return conn

    with mock.patch.object(sqlite3, "connect", connect):
        yield statements


class TestListLeadSession(unittest.TestCase):
    def setUp(self) -> None:
        tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-list-lead-", dir="/var/tmp")
        self.addCleanup(tmpdir.cleanup)
        db_path = Path(tmpdir.name) / "swarm.db"
        self.now = T0
        count = iter(range(1, 100))
        with mock.patch(
            "swarm_board.core.board.secrets.token_hex", side_effect=lambda n=16: f"{next(count):0{n * 2}x}"
        ):
            board = SwarmBoard(db_path, clock=lambda: self.now)
            self.closed = self._create(board, "First of A", "session-a")
            board.close_swarm(self.closed)
            self.now += 60
            self.active = self._create(board, "Second of A", "session-a")
            self.now += 60
            self.other = self._create(board, "One of B", "session-b")
            board.post_message(self.other, MessageDraft(author="impl-1", text="@coordinator hello"))
        self.ctx = ApiContext(db_path=db_path, config_reader=lambda: None, clock=lambda: self.now)

    def _create(self, board: SwarmBoard, title: str, lead: str) -> str:
        spec = SwarmSpec(
            title=title,
            lead_session_id=lead,
            lead_conversation_id=f"conv-{title}",
            members=(MemberSpec("impl-1"),),
        )
        return board.create_swarm(spec).id

    def _list(self, **query: str) -> dict[str, Any]:
        resp = dispatch(self.ctx, "GET", "/swarms", query)
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def test_each_row_names_the_session_that_leads_the_swarm_as_its_detail_does(self) -> None:
        rows = {row["id"]: row["lead_session_id"] for row in self._list()["swarms"]}
        self.assertEqual(rows, {self.closed: "session-a", self.active: "session-a", self.other: "session-b"})
        for swarm_id, lead in rows.items():
            detail = dispatch(self.ctx, "GET", f"/swarms/{swarm_id}", {}).body
            self.assertEqual(detail["swarm"]["lead_session_id"], lead)

    def test_without_the_three_later_fields_the_answer_and_its_token_are_the_old_bytes(self) -> None:
        body = self._list()
        for row in body["swarms"]:
            del row["lead_session_id"], row["lead_session_title"], row["failed_members"]
        self.assertEqual(
            json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), EXPECTED_LIST_JSON
        )

    def test_a_token_from_before_the_field_still_answers_unchanged(self) -> None:
        token = json.loads(EXPECTED_LIST_JSON)["rev"]
        self.assertEqual(self._list(rev=token), {"rev": token, "unchanged": True})

    def test_the_list_runs_no_more_statements_than_before(self) -> None:
        # Measured as just after a write, on a slow host too: of a store at rest the first list would be kept.
        with mock.patch.object(StoreStamp, "is_settled", return_value=False):
            self._list()
            with _traced_statements() as statements:
                self._list()
        self.assertEqual(len(statements), EXPECTED_LIST_STATEMENTS)


if __name__ == "__main__":
    unittest.main()
