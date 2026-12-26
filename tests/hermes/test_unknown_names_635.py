"""The answer to a post or a brief that calls an unknown name is enough to write the right one."""

from __future__ import annotations

import argparse
import contextlib
import dataclasses
import io
import json
import random
import re
import sqlite3
import unittest
from contextlib import closing
from typing import Any

from swarm_board.core import MessageDraft, SwarmBoard
from swarm_board.core.decisions import AnswerItem, CheckItem, ContextItem
from swarm_board.core.mentions import parse_references
from swarm_board.core.models import UnknownNames, UnknownNamesError
from swarm_board.hermes.unknown_names import unknown_names_answer
from tests.hermes import test_tools
from tests.hermes.fake_ctx import subagent_start_payload
from tests.hermes.test_tools import LEAD, LEAD_CONV

LIMIT = 8_000
WAVE = (
    "Nothing was stored and no Member was added. If a name is only text, put it in backticks, as shown here. "
    "To call somebody, write a live name of the roster or of this call; a new Member goes into members of "
    "this call."
)


class UnknownNamesCase(test_tools.AdminTestCase):
    def say(self, text: str) -> dict[str, Any]:
        return self.ctx.call_as_lead("swarm_post", {"text": text}, session_id=LEAD, conversation_id=LEAD_CONV)

    def enlist(self, members: list[dict[str, Any]]) -> dict[str, Any]:
        return self.admin({"action": "enlist", "members": members})

    def dump(self) -> list[str]:
        with closing(sqlite3.connect(self.ctx.db_path)) as conn:
            return list(conn.iterdump())


class TestRefusedPost(UnknownNamesCase):
    def setUp(self) -> None:
        super().setUp()
        self.start([{"name": "impl-1"}, {"name": "reviewer-1", "role": "verifier"}])

    def test_the_answer_quotes_first_then_lists_the_names_and_the_closest_live_ones(self) -> None:
        before = self.dump()
        answer = self.say("@impl-1 the `@x` chip says @Name, ask @review-1 about @name")
        self.assertEqual(
            answer,
            {
                "ok": False,
                "error": "unknown_name",
                "message": "Nothing was posted. If a name is only text, put it in backticks, as shown here. "
                "To call somebody, write a live name of the roster; swarm_read(status=true) lists them.",
                "quoted_text": "@impl-1 the `@x` chip says `@Name`, ask `@review-1` about `@name`",
                "unknown": "@name, @review-1",
                "closest": {"@review-1": "@reviewer-1"},
            },
        )
        self.assertEqual(list(answer)[3], "quoted_text")
        self.assertEqual(self.dump(), before)
        again = self.say(answer["quoted_text"])
        self.assertEqual((again["ok"], again["seq"], again["mentions"]), (True, 1, ["impl-1"]))

    def test_closest_names_are_live_and_the_word_lead_leads_to_the_coordinator(self) -> None:
        self.admin({"action": "kill", "member": "reviewer-1"})
        answer = self.say("@lead and @review-1 and @imp")
        self.assertEqual(answer["closest"], {"@lead": "@coordinator", "@imp": "@impl-1"})

    def test_quoting_works_beside_other_backticks(self) -> None:
        cases = (
            "an open ` before @ghost",
            "`a`@ghost`b`",
            "``a ` b`` and @ghost ` c",
            "@ghost ```py\n@impl-1\n```\nafter",
            "**@ghost** see https://example.invalid/@ghost and @ghost",
            "- @ghost\r\n- `@ghost @ghost`",
        )
        for text in cases:
            with self.subTest(text=text):
                quoted = self.say(text)["quoted_text"]
                self.assertEqual(
                    quoted.replace("`", "").replace(" ", ""), text.replace("`", "").replace(" ", "")
                )
                self.assertTrue(self.say(quoted)["ok"])
        text = "`@ghost x` me@ghost.example.invalid ~@ghost~"
        self.assertEqual(self.say(text)["quoted_text"], text.replace("~@ghost~", "~`@ghost`~"))

    def test_what_is_glued_to_a_wrong_name_goes_into_the_backticks_with_it(self) -> None:
        self.say("one")
        self.say("two")
        cases = {
            "@ghost#1 @impl-1 #2": "`@ghost#1` @impl-1 #2",
            "@ghost@reviewer-1 @impl-1 #2": "`@ghost@reviewer-1` @impl-1 #2",
            "@ghost#1@reviewer-1, @impl-1 #2": "`@ghost#1@reviewer-1`, @impl-1 #2",
        }
        for text, quoted in cases.items():
            with self.subTest(text=text):
                self.assertEqual(self.say(text).get("quoted_text"), quoted)
                again = self.say(quoted)
                self.assertEqual((again["mentions"], again["refs"]), (["impl-1"], [2]))

    def test_without_a_safe_text_the_answer_says_what_to_change_and_shows_nothing_to_copy(self) -> None:
        text = "@ghost ~~~py\n@fake\n~~~\n @impl-1 done"
        answer = self.say(text)
        self.assertEqual(
            answer,
            {
                "ok": False,
                "error": "unknown_name",
                "message": "Nothing was posted. If a name is only text, put it in backticks. "
                "To call somebody, write a live name of the roster; swarm_read(status=true) lists them.",
                "rewrite": "No quoted text is safe here: backticks around these names would change what the "
                "rest of the text calls, cites or shows as code. Write it without these names, and start "
                "each code block on a line of its own.",
                "unknown": "@ghost",
            },
        )
        self.assertEqual(self.say("~~~py\n@fake\n~~~\n @impl-1 done")["mentions"], ["impl-1"])

    def test_a_text_that_the_backticks_make_too_long_is_not_offered_whole(self) -> None:
        text = "@ghost asks @impl-1 " + "z" * 4_076
        self.assertEqual(len(text), 4_096)
        answer = self.say(text)
        self.assertNotIn("quoted_text", answer)
        self.assertEqual(answer.get("quoted_parts"), ["`@ghost` asks @impl-1"])
        self.assertEqual(
            answer["rewrite"],
            "With the backticks this text has 4098 bytes. Make it at least 2 bytes shorter.",
        )
        again = self.say(text.replace("@ghost", "`@ghost`")[:-2])
        self.assertEqual((again["ok"], again["mentions"]), (True, ["impl-1"]))

    def test_random_texts_keep_every_other_call_and_citation(self) -> None:
        rng = random.Random(635)
        bits = (
            "@ghost",
            "@impl-1",
            "`",
            "``",
            "```",
            "~~~",
            "\n",
            " ",
            " ",
            "#1",
            "**",
            "://",
            "@all",
            "x",
            "/",
        )
        roster = ("coordinator", "impl-1", "reviewer-1")
        whole = refused = 0
        for _ in range(1_500):
            text = "".join(rng.choices(bits, k=rng.randint(1, 14)))
            was = parse_references(text, roster=roster)
            if not was.unknown_mentions:
                continue
            answer = self.say(text)
            refused += 1
            self.assertEqual(answer["unknown"], ", ".join(f"@{n}" for n in was.unknown_mentions), text)
            if "quoted_text" in answer:
                whole += 1
                now = parse_references(answer["quoted_text"], roster=roster)
                self.assertEqual(now.unknown_mentions, (), text)
                self.assertEqual(
                    (now.members, now.mention_all, now.seq_refs),
                    (was.members, was.mention_all, was.seq_refs),
                    text,
                )
            else:
                self.assertNotIn("quoted_parts", answer, text)
                self.assertIn("without these names", answer["rewrite"], text)
        self.assertGreater(refused, 300)
        self.assertGreater(whole / refused, 0.75)  # in the rest, backticks move the start of a code block


class TestShownTexts(unittest.TestCase):
    """Whatever the answer shows, a writer can follow it: it calls and cites what the refused text did."""

    BITS = (
        *("@ghost", "@ghost", "@Fake", "@impl", "@impl-1", "@rev", "@all", "@a-name-that-is-far-too-long-1"),
        *("#1", "#12", "pull #3", "`", "``", "```", "```py", "~~~", "~~~py", "**", "://", "/", ".", ", "),
        *("\n", "\r\n", "\n- ", " ", " ", " ", " ", "x", "\u00e9", "a word ", "me@ghost.example ", "\u0001"),
    )
    NAMES = ("impl", "impl-1", "impl-2", "rev-1", "rev-1-a", "ab", "ghost-1", "fake")
    SPAN = re.compile(r"(?<!`)(`+)(@[A-Za-z0-9_@#-]+)\1(?!`)")

    def test_random_texts_rosters_and_budgets(self) -> None:
        rng = random.Random(6350)
        seen = dict.fromkeys(("quoted_text", "quoted_parts", "rewrite", "in place"), 0)
        for _ in range(2_000):
            roster = ("coordinator", *rng.sample(self.NAMES, rng.randint(0, 6)))
            text = "".join(rng.choices(self.BITS, k=rng.randint(1, 25)))
            if rng.random() < 0.2:
                filler = rng.choice(("word ", "z", "\u0001", "@w1 @w2\n"))
                text = (text + " " + filler * 4_096).encode()[: rng.randint(4_000, 4_096)].decode()
            was = parse_references(text, roster=roster)
            if not was.unknown_mentions:
                continue
            budget = rng.choice((1_000, 2_000, LIMIT))
            answer = unknown_names_answer(
                UnknownNamesError((UnknownNames(text, was.unknown_mentions),), roster, roster), budget
            )
            self.assertLessEqual(len(json.dumps(answer, ensure_ascii=False)), budget, text)
            self.assertEqual(answer["unknown"], ", ".join(f"@{name}" for name in was.unknown_mentions), text)
            for key in seen:
                seen[key] += key in answer
            if (quoted := answer.get("quoted_text")) is not None:
                self.assertLessEqual(len(quoted.encode()), 4_096, text)
                now = parse_references(quoted, roster=roster)
                self.assertEqual(now, dataclasses.replace(was, unknown_mentions=()), text)
                self.assertNotIn("rewrite", answer, text)
            for part in answer.get("quoted_parts", ()):
                now = parse_references(part, roster=roster)
                self.assertEqual(now.unknown_mentions, (), (text, part))
                self.assertLessEqual({*now.members}, {*was.members}, (text, part))
                self.assertLessEqual({*now.seq_refs}, {*was.seq_refs}, (text, part))
                self.assertLessEqual(now.mention_all, was.mention_all, (text, part))
                written = self.SPAN.sub(r"\2", part)
                if written != part and text.count(written) == 1:
                    seen["in place"] += 1
                    now = parse_references(text.replace(written, part), roster=roster)
                    self.assertLessEqual({*now.unknown_mentions}, {*was.unknown_mentions}, (text, part))
                    self.assertEqual(
                        (now.members, now.mention_all, now.seq_refs),
                        (was.members, was.mention_all, was.seq_refs),
                        (text, part),
                    )
        for key, count in seen.items():
            self.assertGreater(count, 40, key)


class TestSize(UnknownNamesCase):
    def test_a_long_post_with_a_hundred_wrong_names_stays_within_one_answer(self) -> None:
        self.ctx.set_setting("max_live_members", 300)
        self.start([{"name": f"some-longer-name-{i:03}", "role": "scout"} for i in range(200)])
        wrong = [f"some-longer-nome-{i:03}" for i in range(100)]
        text = " ".join(f"@{name} {'e' * 16}" for name in wrong)
        self.assertEqual(self.say(text + " " + "z" * (4_095 - len(text.encode())))["error"], "unknown_name")
        answer = json.loads(self.ctx.last_raw)
        self.assertLessEqual(len(self.ctx.last_raw), LIMIT)
        self.assertEqual(answer["unknown"], ", ".join(f"@{name}" for name in wrong))
        self.assertGreater(len(answer["closest"]), 5)
        self.assertGreater(len(answer["quoted_parts"]), 3)
        for part in answer["quoted_parts"]:
            self.assertRegex(part, r"`@some-longer-nome-\d{3}`")

    def test_every_shape_of_a_full_post_stays_within_one_answer(self) -> None:
        self.start([{"name": "impl-1"}])
        letters = "abcdefghijklmnopqrstuvwxyz0123456789"
        short = " ".join(f"@{a}{b}" for a in letters for b in letters)[:4_096]
        shapes = {
            "about a thousand names": short,
            "escapes": "@ghost " + "\u0001" * 4_089,
            "quotes": "@ghost " + '"' * 4_089,
            "backticks": "x " + "`" * 4_080 + " @ghost ` y",
            "one name many times": "@ghost " * 585,
        }
        for shape, text in shapes.items():
            with self.subTest(shape=shape):
                answer = self.say(text)
                self.assertEqual(answer["error"], "unknown_name")
                self.assertLessEqual(len(self.ctx.last_raw), LIMIT)
                self.assertTrue(answer.get("quoted_text") or answer["quoted_parts"])
                self.assertNotIn("more", answer["unknown"])


class TestRefusedWave(UnknownNamesCase):
    def test_the_answer_names_each_wrong_brief(self) -> None:
        wave: list[dict[str, Any]] = [
            {"name": "impl-1", "brief": "Hand over to @rev-1."},
            {"role": "verifier", "option": "review", "brief": "Check @impl, then @impl-9."},
            {"name": "rev-1", "role": "verifier", "brief": "Read the @name chip."},
        ]
        wrong: list[dict[str, Any]] = [
            {
                "brief": 2,
                "member": "@reviewer-1",
                "quoted_text": "Check @impl, then `@impl-9`.",
                "unknown": "@impl-9",
                "closest": {"@impl-9": "@impl-1"},
            },
            {
                "brief": 3,
                "member": "@rev-1",
                "quoted_text": "Read the `@name` chip.",
                "unknown": "@name",
            },
        ]
        answer = self.start(wave)
        self.assertEqual(
            answer,
            {
                "ok": False,
                "error": "unknown_name",
                "message": "Nothing was stored and no Member was added. If a name is only text, put it in "
                "backticks, as shown here. To call somebody, write a live name of the roster or of this "
                "call; a new Member goes into members of this call.",
                "briefs": wrong,
            },
        )
        self.assertEqual(self.admin({"action": "status"})["error"], "not_found")

        self.start([])
        before = self.dump()
        self.assertEqual(self.admin({"action": "enlist", "members": wave})["briefs"], wrong)
        self.assertEqual(self.dump(), before)
        for entry in wrong:
            wave[entry["brief"] - 1]["brief"] = entry["quoted_text"]
        self.assertTrue(self.admin({"action": "enlist", "members": wave})["ok"])

    def test_every_wrong_name_of_every_brief_is_listed_when_the_names_fit(self) -> None:
        self.ctx.set_setting("max_live_members", 300)
        one_each = [f"@wrong-{i}" for i in range(1, 8)]
        waves = {
            "twenty short briefs": [f"Check @missing-{i}" for i in range(20)],
            "a hundred short briefs": [f"Check @wrong-{i}" for i in range(100)],
            "a long list first": [" ".join(f"@x{i:03}" for i in range(160)), *one_each],
            "a long list last": [*one_each, " ".join(f"@old-developer-name-{i:02}" for i in range(40))],
            "two long lists": [
                " ".join(f"@{a}{i:03}" for i in range(n)) for a, n in (("x", 650), ("y", 300))
            ],
        }
        for call in (self.start, self.enlist):
            for title, briefs in waves.items():
                wave = [{"name": f"impl-{i}", "brief": brief} for i, brief in enumerate(briefs, 1)]
                with self.subTest(wave=title, call=call.__name__):
                    answer = call(wave)
                    self.assertEqual(answer["error"], "unknown_name")
                    self.assertLessEqual(len(self.ctx.last_raw), LIMIT)
                    self.assertNotIn("more_briefs", answer)
                    self.assertEqual(
                        [(e["brief"], e["member"], e["unknown"].split(", ")) for e in answer["briefs"]],
                        [
                            (i, f"@impl-{i}", [word for word in brief.split() if word[0] == "@"])
                            for i, brief in enumerate(briefs, 1)
                        ],
                    )
            if call == self.start:
                self.assertTrue(self.start([])["ok"])

    def test_names_are_counted_only_when_the_names_alone_do_not_fit(self) -> None:
        rng = random.Random(63500)
        whole = 0
        for _ in range(100):
            sizes = [rng.choice((1, 1, 1, 5, 40, 300)) for _ in range(rng.randint(1, 60))]
            texts = tuple(
                UnknownNames(
                    " ".join(f"@w{i}" for i in range(n)), tuple(f"w{i}" for i in range(n)), at, f"m{at}"
                )
                for at, n in enumerate(sizes, 1)
            )
            answer = unknown_names_answer(UnknownNamesError(texts, ("coordinator",), ("coordinator",)), LIMIT)
            size = len(json.dumps(answer))
            self.assertLessEqual(size, LIMIT)
            names = [
                {"brief": t.brief, "member": f"@{t.member}", "unknown": ", ".join(f"@{n}" for n in t.names)}
                for t in texts
            ]
            fits = (
                len(json.dumps({**answer, "message": WAVE, "briefs": names, "more_briefs": 0})) <= LIMIT + 18
            )
            whole += fits
            listed = [{key: e[key] for key in ("brief", "member", "unknown")} for e in answer["briefs"]]
            self.assertEqual(listed == names, fits)
            self.assertEqual(len(listed) + answer.get("more_briefs", 0), len(names))
        self.assertGreater(whole, 10)
        self.assertLess(whole, 90)

    def test_each_brief_without_a_safe_text_says_so(self) -> None:
        unsafe = "@ghost ~~~py\n@fake\n~~~"
        wave = [{"name": f"impl-{i}", "brief": unsafe if i % 2 else "Ask @ghost."} for i in range(1, 9)]
        for entry in self.start(wave)["briefs"]:
            shown = entry.keys() - {"brief", "member", "unknown"}
            self.assertEqual(shown, {"rewrite"} if entry["brief"] % 2 else {"quoted_text"})

    def test_a_large_wave_of_wrong_briefs_stays_within_one_answer(self) -> None:
        self.ctx.set_setting("max_live_members", 300)
        for count in (8, 200):
            with self.subTest(count=count):
                brief = " ".join(f"@wrong-{i:03}" for i in range(370))
                answer = self.start([{"name": f"impl-{i}", "brief": brief} for i in range(count)])
                self.assertEqual(answer["error"], "unknown_name")
                self.assertLessEqual(len(self.ctx.last_raw), LIMIT)
                self.assertEqual(len(answer["briefs"]) + answer.get("more_briefs", 0), count)
                self.assertRegex(answer["briefs"][-1]["unknown"], r"^@wrong-000, .* and \d+ more$")
        self.assertEqual(answer["briefs"][7]["member"], "@impl-7")


class TestWarnings(UnknownNamesCase):
    def of_briefs(self, answer: dict[str, Any]) -> list[str]:
        self.assertTrue(answer["ok"], answer)
        return [w for w in answer["warnings"] if w.startswith("Brief of ")]

    def test_start_and_enlist_return_the_warnings_of_the_briefs(self) -> None:
        first = self.start(
            [{"name": "rev", "brief": "Read @rev."}, {"name": "rev-1", "brief": "Read @rev-1."}]
        )
        group = "is one Member, not a group. Reached: @rev. Not reached: @rev-1."
        self.assertEqual(self.of_briefs(first), [f"Brief of @rev: @rev {group}"])
        self.admin({"action": "kill", "member": "rev-1"})
        later = {"action": "enlist", "members": [{"name": "qa-1", "brief": "Go on after @rev-1."}]}
        self.assertEqual(
            self.of_briefs(self.admin(later)),
            ["Brief of @qa-1: @rev-1 is killed and gets no work. Enlist a new Member for it."],
        )

    def test_a_member_is_told_to_ask_the_lead(self) -> None:
        sid = self.start([{"name": "impl-1"}, {"name": "impl-2"}])["swarm_id"]
        self.admin({"action": "kill", "member": "impl-2"})
        self.ctx.fire(
            "subagent_start",
            **subagent_start_payload(
                parent_session_id=LEAD,
                child_subagent_id="sa-1",
                child_session_id="c-1",
                child_goal=f"[swarm:{sid} member:impl-1] Work.",
            ),
        )
        said = self.ctx.call_as_child(
            "swarm_post",
            {"text": "@impl-2 look"},
            session_id="c-1",
            conversation_id=LEAD_CONV,
            task_id="sa-1",
        )
        self.assertEqual(
            said["warnings"],
            [
                "This post reaches nobody live.",
                "@impl-2 is killed and gets no work. Ask @coordinator for a new slot.",
            ],
        )


class TestOtherText(UnknownNamesCase):
    """Text that is not a post or a brief of somebody who writes now never fails because of a name."""

    GHOST = "@ghost and @impl-9"

    def board(self) -> SwarmBoard:
        return SwarmBoard(self.ctx.db_path, clock=self.ctx.clock)

    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start([{"name": "impl-1"}, {"name": "rev-1", "role": "verifier"}])["swarm_id"]

    def posts(self) -> list[str]:
        return [m.text for m in self.board().read_messages(self.sid).messages]

    def ask(self, **extra: Any) -> dict[str, Any]:
        text = f"Who, {self.GHOST}?"
        options = [{"key": key, "label": f"{key} {self.GHOST}", "consequence": text} for key in "AB"]
        question = {
            "title": text,
            "summary": text,
            "options": options,
            "recommendation": {"option": "A", "why": text},
        }
        return self.admin({"action": "ask", "decision": extra or question})

    def test_every_step_of_a_decision(self) -> None:
        board = self.board()
        note = f"Because of {self.GHOST}"
        for number in (1, 2, 3):
            self.assertEqual(self.ask()["decision"], f"D{number}")
        sent = [
            board.request_context(self.sid, "b-1", ContextItem(1, 1, note=note)),
            board.request_checks(self.sid, "b-2", [CheckItem(2, 1)]),
            board.answer_decisions(self.sid, "b-3", [AnswerItem(3, 1, "other", note)]),
        ]
        self.assertEqual([s.outcomes[0].result for s in sent], ["requested", "requested", "answered"])
        self.assertTrue(self.ask(id="D1", title=f"Now {self.GHOST}?")["ok"])
        self.assertTrue(self.ask(id="D2", check=note)["ok"])
        gone = self.admin({"action": "withdraw", "decision": {"id": "D1", "reason": note}})
        self.assertTrue(gone["ok"], gone)
        posts = self.posts()
        self.assertEqual(len(posts), 9)
        self.assertGreaterEqual(sum("@ghost" in text for text in posts), 4)

    def test_a_close_of_the_lead_and_of_the_command_line(self) -> None:
        closed = self.admin({"action": "close", "summary": f"Thanks {self.GHOST}"})
        self.assertTrue(closed["ok"], closed)
        self.assertEqual(self.posts(), [f"[done] Swarm closed: Thanks {self.GHOST}"])
        other = self.admin({"action": "start", "title": self.GHOST})["swarm_id"]
        setup, run = self.ctx.cli_commands["swarm-board"]
        parser = argparse.ArgumentParser()
        setup(parser)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            run(parser.parse_args(["close", other, "--yes"]))
        self.assertIn("losed", out.getvalue())
        closed_swarm = self.board().get_swarm(other)
        assert closed_swarm is not None
        self.assertEqual((closed_swarm.state, closed_swarm.head_seq), ("closed", 1))

    def test_the_notice_of_the_reject_cap_and_the_names_of_a_plan(self) -> None:
        tasks = [{"title": "x", "owner": "@ghost"}]
        plan = {"goal": self.GHOST, "threads": [{"title": f"For {self.GHOST}", "tasks": tasks}]}
        self.assertTrue(self.admin({"action": "plan", "plan": plan})["ok"])
        for _ in range(3):
            draft = MessageDraft(author="rev-1", text="[done]\nREJECT @impl-1 ac-1")
            self.board().post_message(self.sid, draft)
        self.assertEqual(len(self.posts()), 4)

    def test_old_posts_with_unknown_names_are_read_as_they_are(self) -> None:
        self.say("text")
        self.board().db.write_transaction(lambda c: c.execute("UPDATE messages SET text = ?", (self.GHOST,)))
        self.assertTrue(self.say("`@ghost` see #1")["ok"])
        self.assertEqual(self.posts()[0], self.GHOST)


if __name__ == "__main__":
    unittest.main()
