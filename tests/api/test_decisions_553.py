"""The Decisions routes: what the pane reads, and the one Send it writes."""

from __future__ import annotations

import importlib
import importlib.util
import json
import shutil
import sqlite3
import unittest
from collections.abc import Callable
from contextlib import closing
from types import ModuleType
from typing import Any
from unittest import mock

from swarm_board.api import handlers
from swarm_board.api.handlers import ApiResponse, dispatch
from swarm_board.core.decisions import AnswerItem, DecisionRecord, load_decisions
from swarm_board.core.models import COORDINATOR_NAME

from .test_http_api import REPO_ROOT, T0, _ApiCase, _ShimCase


def ask_fields(**overrides: Any) -> dict[str, Any]:
    return {
        "title": "Which store?",
        "summary": "Pick where the data lives.",
        "recommendation": {"option": "B", "why": "It is already installed."},
        "options": [
            {"key": "A", "label": "Files", "consequence": "No queries."},
            {"key": "B", "label": "SQLite", "consequence": "One more table."},
        ],
        **overrides,
    }


class _DecisionCase(_ApiCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.seed_swarm()

    def ask(self, **overrides: Any) -> DecisionRecord:
        return self.board().ask_decision(self.sid, ask_fields(**overrides))

    def lead_reads(self) -> None:
        self.board().read_messages(self.sid, reader=COORDINATOR_NAME)

    def error(self, path: str, **query: str) -> tuple[int, str]:
        resp = self.get(path, **query)
        return resp.status, resp.body["error"]["code"]


class TestOpenDecisionCount(_DecisionCase):
    def test_every_list_summary_counts_its_own_open_decisions(self) -> None:
        other = self.seed_swarm("lead-2")
        self.ask()
        self.ask()
        self.board().withdraw_decision(self.sid, 1, "Not needed.")
        counts = {s["id"]: s["open_decisions"] for s in self.get_ok("/swarms")["swarms"]}
        self.assertEqual(counts, {self.sid: 1, other: 0})

    def test_the_list_token_changes_when_a_decision_is_asked(self) -> None:
        token = self.get_ok("/swarms")["rev"]
        self.ask()
        self.assertFalse(self.get_ok("/swarms", rev=token)["unchanged"])

    def test_every_detail_answer_carries_the_count_beside_lead_ended(self) -> None:
        self.ask()
        path = f"/swarms/{self.sid}"
        full = self.get_ok(path)
        rev, head = str(full["rev"]), str(full["head_seq"])
        answers = {
            "full": full,
            "unchanged": self.get_ok(path, rev=rev),
            "unchanged since": self.get_ok(path, rev=rev, since=head),
            "delta": self.get_ok(path, since="0"),
            "since past the head": self.get_ok(path, since="99"),
        }
        self.assertEqual({k: a["open_decisions"] for k, a in answers.items()}, dict.fromkeys(answers, 1))
        self.assertEqual([k for k, a in answers.items() if a["unchanged"]], ["unchanged", "unchanged since"])


class TestDecisionListRoute(_DecisionCase):
    def path(self) -> str:
        return f"/swarms/{self.sid}/decisions"

    def test_a_decision_with_every_field_reads_as_the_contract_says(self) -> None:
        self.post(self.sid, COORDINATOR_NAME, "Backup report")
        self.ask(
            details="## What changes",
            evidence=[
                {"kind": "link", "ref": "https://example.invalid/issues/1", "caption": "The issue"},
                {"kind": "post", "ref": 1},
            ],
            guard={"kind": "install", "note": "The installer asks."},
            blocks="the release",
        )
        body = self.get_ok(self.path())
        expected = {
            "n": 1,
            "id": "D1",
            "status": "open",
            "rev": 1,
            "title": "Which store?",
            "summary": "Pick where the data lives.",
            "recommendation": {"option": "B", "why": "It is already installed."},
            "options": [
                {"key": "A", "label": "Files", "consequence": "No queries."},
                {"key": "B", "label": "SQLite", "consequence": "One more table."},
            ],
            "has_details": True,
            "evidence": [
                {"kind": "link", "ref": "https://example.invalid/issues/1", "caption": "The issue"},
                {"kind": "post", "ref": 1, "caption": ""},
            ],
            "guard": {"kind": "install", "note": "The installer asks."},
            "blocks": "the release",
            "ask_seq": 2,
            "answer": None,
            "answer_seq": None,
            "answered_at": None,
            "withdrawn_at": None,
            "withdraw_reason": None,
            "lead_read": False,
            "created_at": T0,
            "updated_at": T0,
        }
        self.assertEqual(
            body,
            {
                "swarm_id": self.sid,
                "rev": self.get_ok(f"/swarms/{self.sid}")["rev"],
                "lead_session_id": "lead-1",
                "state": "active",
                "note_max_chars": 4_000,
                "decisions": [expected],
            },
        )
        self.assertNotIn("What changes", json.dumps(body))

    def test_answered_and_withdrawn_decisions_keep_their_outcome(self) -> None:
        self.ask()
        self.ask()
        self.clock.advance(60)
        self.board().answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "A", "Mind the backup.")])
        self.board().withdraw_decision(self.sid, 2, "Not needed.")
        answered, withdrawn = self.get_ok(self.path())["decisions"]
        self.assertEqual(
            [answered[k] for k in ("status", "answer", "answer_seq", "answered_at", "withdrawn_at")],
            [
                "answered",
                {"choice": "A", "followed_recommendation": False, "note": "Mind the backup."},
                3,
                T0 + 60,
                None,
            ],
        )
        self.assertEqual(
            [withdrawn[k] for k in ("status", "answer", "withdrawn_at", "withdraw_reason", "lead_read")],
            ["withdrawn", None, T0 + 60, "Not needed.", False],
        )

    def test_lead_read_turns_true_with_the_lead_cursor_and_reaches_a_client_that_polls_by_rev(self) -> None:
        self.ask()
        self.lead_reads()  # the question, not the answer
        self.board().answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "B")])
        self.board().read_messages(self.sid, reader="impl-1")
        before = self.get_ok(self.path())
        self.assertFalse(before["decisions"][0]["lead_read"])
        self.lead_reads()
        after = self.get_ok(self.path(), rev=str(before["rev"]))
        self.assertTrue(after["decisions"][0]["lead_read"])

    def test_a_current_rev_is_unchanged_and_an_old_one_is_not(self) -> None:
        empty = self.get_ok(self.path())
        self.assertEqual(empty["decisions"], [])
        self.assertEqual(
            self.get_ok(self.path(), rev=str(empty["rev"])),
            {"swarm_id": self.sid, "rev": empty["rev"], "unchanged": True},
        )
        self.ask()
        self.assertEqual(len(self.get_ok(self.path(), rev=str(empty["rev"]))["decisions"]), 1)

    def test_a_commit_during_the_read_never_splits_the_rev_from_the_rows(self) -> None:
        self.ask()
        self.board().answer_decisions(self.sid, "b1", [AnswerItem(1, 1, "B")])
        rev = self.get_ok(self.path())["rev"]

        def load_after_a_commit(conn: sqlite3.Connection, swarm_id: str) -> tuple[DecisionRecord, ...]:
            self.ask()
            self.lead_reads()
            return load_decisions(conn, swarm_id)

        with mock.patch.object(handlers, "load_decisions", load_after_a_commit):
            body = self.get_ok(self.path())
        self.assertEqual((body["rev"], [d["lead_read"] for d in body["decisions"]]), (rev, [False]))
        after = self.get_ok(self.path())
        self.assertEqual(
            (after["rev"], [d["lead_read"] for d in after["decisions"]]), (rev + 2, [True, False])
        )

    def test_a_closed_swarm_still_lists_its_decisions(self) -> None:
        self.ask()
        self.board().close_swarm(self.sid)
        body = self.get_ok(self.path())
        self.assertEqual((body["state"], body["decisions"][0]["withdraw_reason"]), ("closed", "Swarm closed"))

    def test_bad_requests_and_unknown_swarms(self) -> None:
        self.assertEqual(self.error(self.path(), rev="x"), (400, "bad_request"))
        self.assertEqual(self.error("/swarms/sw_missing/decisions"), (404, "not_found"))


class TestDecisionDetailsRoute(_DecisionCase):
    def path(self, n: object) -> str:
        return f"/swarms/{self.sid}/decisions/{n}/details"

    def test_details_come_with_the_revision_they_belong_to(self) -> None:
        self.ask(details="old")
        self.board().revise_decision(self.sid, 1, {"details": "## New\n\n<b>raw</b>"})
        self.assertEqual(self.get_ok(self.path(1)), {"n": 1, "rev": 2, "markdown": "## New\n\n<b>raw</b>"})

    def test_a_decision_without_details_has_null_markdown(self) -> None:
        self.ask()
        self.assertEqual(self.get_ok(self.path(1)), {"n": 1, "rev": 1, "markdown": None})

    def test_a_number_that_names_no_decision(self) -> None:
        self.ask()
        self.assertEqual(self.error(self.path(2)), (404, "not_found"))
        self.assertEqual(self.error("/swarms/sw_missing/decisions/1/details"), (404, "not_found"))
        for n in ("D1", "0", "-1", str(2**63), "9" * 5000):
            self.assertEqual(self.error(self.path(n)), (400, "bad_request"), n[:20])

    def test_neighbouring_paths_are_not_routes(self) -> None:
        self.ask()
        for path in ("decisions/1", "decisions/answers", "decisions/1/images", "raw/1/details"):
            self.assertEqual(self.error(f"/swarms/{self.sid}/{path}"), (404, "not_found"), path)


class TestAnswerRoute(_DecisionCase):
    def send(self, body: object, swarm_id: str | None = None) -> ApiResponse:
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        return dispatch(self.ctx(), "POST", f"/swarms/{swarm_id or self.sid}/decisions/answers", {}, raw)

    def send_ok(self, batch: str, *items: dict[str, Any]) -> dict[str, Any]:
        resp = self.send({"batch": batch, "items": list(items)})
        self.assertEqual(resp.status, 200, resp.body)
        return resp.body

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.db_path)) as conn:
            return list(conn.iterdump())

    def test_a_send_answers_the_open_decisions_and_reports_every_item(self) -> None:
        for _ in range(4):
            self.ask()
        self.board().withdraw_decision(self.sid, 3, "Not needed.")
        self.board().revise_decision(self.sid, 4, {"summary": "Another question now."})
        body = self.send_ok(
            "b1",
            {"n": 1, "rev": 1, "choice": "B"},
            {"n": 2, "rev": 1, "choice": "other", "note": "Ask me on Monday."},
            {"n": 3, "rev": 1, "choice": "A"},
            {"n": 4, "rev": 1, "choice": "A", "note": None},
            {"n": 9, "rev": 1, "choice": "A"},
        )
        self.assertEqual(
            body,
            {
                "batch": "b1",
                "answer_seq": 7,
                "replayed": False,
                "results": [
                    {"n": 1, "result": "answered"},
                    {"n": 2, "result": "answered"},
                    {"n": 3, "result": "withdrawn"},
                    {"n": 4, "result": "changed"},
                    {"n": 9, "result": "not_found"},
                ],
            },
        )
        listed = self.get_ok(f"/swarms/{self.sid}/decisions")["decisions"]
        self.assertEqual(
            [d["answer"] for d in listed],
            [
                {"choice": "B", "followed_recommendation": True, "note": None},
                {"choice": "other", "followed_recommendation": False, "note": "Ask me on Monday."},
                None,
                None,
            ],
        )
        again = self.send_ok("b2", {"n": 1, "rev": 1, "choice": "A"})
        self.assertEqual((again["answer_seq"], again["results"][0]["result"]), (None, "already_answered"))

    def test_the_same_batch_again_returns_the_same_results_and_writes_nothing(self) -> None:
        self.ask()
        self.ask()
        self.board().withdraw_decision(self.sid, 2, "Not needed.")
        items = ({"n": 1, "rev": 1, "choice": "B"}, {"n": 2, "rev": 1, "choice": "A"})
        first = self.send_ok("b1", *items)
        before = self.dump()
        self.clock.advance(5)
        self.assertEqual(self.send_ok("b1", *items), {**first, "replayed": True})
        self.assertEqual(self.dump(), before)
        self.board().close_swarm(self.sid)
        closed = self.dump()
        self.assertEqual(self.send_ok("b1", *items), {**first, "replayed": True})
        self.assertEqual(self.dump(), closed)

    def test_a_malformed_send_is_400_names_the_problem_and_writes_nothing(self) -> None:
        self.ask()
        self.ask()
        good = {"n": 1, "rev": 1, "choice": "B"}

        def items(*bad: object) -> dict[str, Any]:
            return {"batch": "b1", "items": [good, *bad]}

        many = [{"n": n, "rev": 1, "choice": "B"} for n in range(1, 52)]
        cases: tuple[tuple[object, str], ...] = (
            (b"", "JSON"),
            (b'{"batch": "b1", "items": [', "JSON"),
            (b"\xff\xfe\xfd", "JSON"),
            (b"[" * 200_000, "JSON"),
            (None, "body must be an object"),
            ([good], "body must be an object"),
            ({**items(), "author": "x"}, "'author'"),
            ({**items(), "\ud800": 1}, "Unknown key"),
            ({"items": [good]}, "batch"),
            ({"batch": 7, "items": [good]}, "batch"),
            ({"batch": "b1"}, "items"),
            ({"batch": "b1", "items": good}, "items"),
            ({"batch": "b1", "items": []}, "items"),
            ({"batch": "b1", "items": many}, "1 to 50"),
            (items("D2"), "items[1] must be an object"),
            (items({**good, "n": 2, "label": "x"}), "'label'"),
            (items({"rev": 1, "choice": "A"}), "items[1].n"),
            (items({"n": True, "rev": 1, "choice": "A"}), "items[1].n"),
            (items({"n": 2, "rev": "1", "choice": "A"}), "items[1].rev"),
            (items({"n": 2, "rev": 1}), "items[1].choice"),
            (items({"n": 2, "rev": 1, "choice": ["A"]}), "items[1].choice"),
            (items({"n": 2, "rev": 1, "choice": "b"}), "items[1].choice"),
            (items({"n": 2, "rev": 1, "choice": "C"}), "D2 has no option 'C'"),
            (items({"n": 2, "rev": 1, "choice": "other"}), "items[1].note"),
            (items({"n": 2, "rev": 1, "choice": "A", "note": 5}), "items[1].note"),
            (items({"n": 2, "rev": 1, "choice": "A", "note": "x" * 4_001}), "items[1].note"),
            (items({"n": 2, "rev": 1, "choice": "A", "note": "\ud800"}), "items[1].note"),
            (items(good), "repeats D1"),
        )
        before = self.dump()
        for body, named in cases:
            with self.subTest(body=str(body)[:80]):
                resp = self.send(body)
                self.assertEqual((resp.status, resp.body["error"]["code"]), (400, "bad_request"))
                self.assertIn(named, resp.body["error"]["message"])
                json.dumps(resp.body, ensure_ascii=False).encode()  # as the dashboard sends it
        self.assertEqual(self.dump(), before)

    def test_a_swarm_that_is_not_active_is_409(self) -> None:
        self.ask()
        self.board().close_swarm(self.sid)
        before = self.dump()
        resp = self.send({"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]})
        self.assertEqual((resp.status, resp.body["error"]["code"]), (409, "conflict"))
        self.assertEqual(self.dump(), before)

    def test_an_unknown_swarm_is_404_and_a_missing_store_stays_missing(self) -> None:
        body = {"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]}
        self.assertEqual(self.send(body, "sw_missing").status, 404)
        self.db_path = self.db_path.parent.parent / "other" / "swarm.db"
        resp = self.send(body)
        self.assertEqual((resp.status, resp.body["error"]["code"]), (404, "not_found"))
        self.assertFalse(self.db_path.parent.exists())

    def test_a_store_that_cannot_be_opened_is_503(self) -> None:
        self.ask()
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.execute("PRAGMA user_version = 99")
        resp = self.send({"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]})
        self.assertEqual((resp.status, resp.body["error"]["code"]), (503, "db_unavailable"))

    def test_it_is_the_only_write(self) -> None:
        self.ask()
        before = self.dump()
        body = json.dumps({"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]}).encode()
        answers = f"/swarms/{self.sid}/decisions/answers"
        others = ("/", "/swarms", f"/swarms/{self.sid}", f"/swarms/{self.sid}/decisions", f"{answers}/1")
        calls = [("POST", path) for path in others]
        calls += [(method, path) for method in ("PUT", "PATCH", "DELETE") for path in (*others, answers)]
        for method, path in calls:
            resp = dispatch(self.ctx(), method, path, {}, body)
            self.assertEqual(
                (resp.status, resp.body["error"]["code"]), (405, "method_not_allowed"), (method, path)
            )
        self.assertEqual(self.dump(), before)


class TestReadsNeverCreateAStore(_ApiCase):
    def test_decision_reads_on_a_missing_store_are_404(self) -> None:
        for path in ("/swarms/sw_1/decisions", "/swarms/sw_1/decisions/1/details"):
            self.assertEqual(self.get(path).status, 404, path)
        self.assertFalse(self.db_path.parent.exists())


class TestRouterWithOlderHandlers(_ShimCase):
    def test_reads_work_when_the_installed_dispatch_takes_no_body(self) -> None:
        self.plugin_root = self.home / "installed"
        shutil.copytree(REPO_ROOT / "dashboard", self.plugin_root / "dashboard")
        api = self.plugin_root / "swarm_board" / "api"
        api.mkdir(parents=True)
        (api / "__init__.py").touch()
        (api / "handlers.py").write_text(
            "from types import SimpleNamespace\n"
            "ApiContext = SimpleNamespace\n"
            "def dispatch(ctx, method, path, query):\n"
            "    return SimpleNamespace(status=200, body={'served': [method, path]})\n",
            encoding="utf-8",
        )
        body = self.run_shim(lambda shim: self.route(shim, "/health")())
        self.assertEqual(body, {"served": ["GET", "/health"]})


@unittest.skipUnless(
    all(importlib.util.find_spec(name) for name in ("fastapi", "httpx")), "FastAPI is only in Hermes' runtime"
)
class _RouterCase(_ShimCase):
    """`dashboard/plugin_api.py` on a real FastAPI app, mounted under Hermes' prefix."""

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.seed_swarm()

    def with_client(self, fn: Callable[[Any], Any]) -> Any:
        def serve(shim: ModuleType) -> Any:
            app = importlib.import_module("fastapi").FastAPI()
            app.include_router(shim.router, prefix="/api/plugins/swarm-board")
            testclient = importlib.import_module("fastapi.testclient")
            base = "http://testserver/api/plugins/swarm-board/"
            return fn(testclient.TestClient(app, base_url=base))

        return self.run_shim(serve, with_fastapi=False)


class TestDecisionRoutesThroughTheRealRouter(_RouterCase):
    def test_ask_list_details_answer_and_retry(self) -> None:
        self.board().ask_decision(self.sid, ask_fields(details="## Why"))
        batch = {"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "other", "note": "Depois do almoço."}]}

        def session(client: Any) -> list[Any]:
            root = f"swarms/{self.sid}/decisions"
            first = client.get(root).json()
            return [
                (r.status_code, r.json())
                for r in (
                    client.get(root, params={"rev": str(first["rev"]), "profile": "work"}),
                    client.get(f"{root}/1/details"),
                    client.post(f"{root}/answers", json=batch, params={"profile": "work"}),
                    client.post(f"{root}/answers", json=batch),
                    client.get(root),
                )
            ]

        unchanged, details, sent, retried, listed = self.with_client(session)
        self.assertEqual((unchanged[0], unchanged[1]["unchanged"]), (200, True))
        self.assertEqual(details, (200, {"n": 1, "rev": 1, "markdown": "## Why"}))
        answered = {"batch": "b1", "answer_seq": 2, "results": [{"n": 1, "result": "answered"}]}
        self.assertEqual(sent, (200, {**answered, "replayed": False}))
        self.assertEqual(retried, (200, {**answered, "replayed": True}))
        self.assertEqual(listed[1]["decisions"][0]["answer"]["note"], "Depois do almoço.")

    def test_refusals_keep_the_error_shape_of_the_other_routes(self) -> None:
        good = {"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]}
        json_type = {"Content-Type": "application/json"}
        self.board().close_swarm(self.sid)

        def session(client: Any) -> list[tuple[int, str]]:
            path = f"swarms/{self.sid}/decisions/answers"
            responses = (
                client.post(path),
                client.post(path, content=b"{", headers=json_type),
                client.post(path, content=b'{"\\ud800": 1}', headers=json_type),
                client.post("swarms/sw_missing/decisions/answers", json=good),
                client.post(path, json=good),
            )
            return [(r.status_code, r.json()["detail"]["code"]) for r in responses]

        self.assertEqual(
            self.with_client(session),
            [(400, "bad_request")] * 3 + [(404, "not_found"), (409, "conflict")],
        )

    def test_every_other_write_is_405(self) -> None:
        root = f"swarms/{self.sid}"

        def session(client: Any) -> dict[str, int]:
            calls = [("POST", p) for p in ("health", "swarms", root, f"{root}/decisions", f"{root}/x/y")]
            calls += [(m, f"{root}/decisions/answers") for m in ("PUT", "PATCH", "DELETE")]
            return {f"{m} {p}": client.request(m, p, json={}).status_code for m, p in calls}

        statuses = self.with_client(session)
        self.assertEqual(statuses, dict.fromkeys(statuses, 405))

    def test_no_route_creates_a_missing_store(self) -> None:
        self.db_path.unlink()
        for leftover in self.db_path.parent.glob("swarm.db*"):
            leftover.unlink()
        root = f"swarms/{self.sid}/decisions"
        statuses = self.with_client(
            lambda client: [
                client.get(root).status_code,
                client.get(f"{root}/1/details").status_code,
                client.post(
                    f"{root}/answers", json={"batch": "b1", "items": [{"n": 1, "rev": 1, "choice": "B"}]}
                ).status_code,
            ]
        )
        self.assertEqual(statuses, [404, 404, 404])
        self.assertEqual(list(self.db_path.parent.iterdir()), [])
        self.assertEqual(self.plugin_db_calls, [])


if __name__ == "__main__":
    unittest.main()
