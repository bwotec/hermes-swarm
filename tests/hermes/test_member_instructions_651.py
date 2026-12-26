"""The worker and verifier skills, the envelope header and the protocol give a Member the same rules."""

from __future__ import annotations

from tests.hermes.fake_ctx import prompt_section_info
from tests.hermes.test_skills_acceptance_closeout import _SkillCase
from tests.hermes.test_tools import LEAD, LEAD_CONV, SwarmTestCase
from tests.hermes.test_write_set_tools import WriteSetToolsCase

LONGEST_NAME = "x" * 24
# The length of the last entry with which the header had, before it was shortened, exactly 4096 bytes,
# for a Member with a 24-character name: (role, owns git) -> characters.
LONGEST_LAST_ENTRY = {
    ("worker", False): 286,
    ("worker", True): 279,
    ("verifier", False): 284,
    ("verifier", True): 277,
    ("scout", False): 287,
    ("scout", True): 280,
}


class TestEnvelopeHeaderRules(WriteSetToolsCase):
    def assert_ending(self, role: str, ending: str) -> None:
        started = self.start({"name": "one-1", "role": role, "brief": "slice"})
        self.assertEqual(self.envelope(started, "one-1")[-len(ending) :], ending)

    def test_a_worker_posts_done_only_when_all_is_finished_and_a_blocker_as_checkpoint(self) -> None:
        self.assert_ending(
            "worker",
            " Post [checkpoint] for a checked result or a blocker, and [done] with #seq refs only when all"
            " is finished.",
        )

    def test_a_verifier_on_its_first_pass_is_told_to_post_no_done(self) -> None:
        self.assert_ending(
            "verifier",
            " Independent first pass: end with [checkpoint] comparison pending, no [done]. Else [done] with"
            " #seq refs when all is checked.",
        )

    def test_the_longest_write_set_accepted_before_is_still_accepted(self) -> None:
        for (role, owns_git), last in LONGEST_LAST_ENTRY.items():
            with self.subTest(role=role, owns_git=owns_git):
                entries = [f"src/{i:02d}/{'y' * 53}" for i in range(50)]
                entries += [".git/"] if owns_git else []
                member = {
                    "name": LONGEST_NAME,
                    "role": role,
                    "workspace_policy": "paths",
                    "owned_paths": [*entries, "z" * last],
                    "brief": "slice",
                }
                result = self.start(member)
                self.assertTrue(result["ok"], result)
                self.assertLessEqual(len(self.envelope(result, LONGEST_NAME).encode("utf-8")), 4096)
                self.assertTrue(self.admin({"action": "close"})["ok"])


class TestProtocolRules(SwarmTestCase):
    def protocol(self, session: str = "child-1") -> str:
        info = prompt_section_info(platform="subagent", conversation_id=LEAD_CONV, session_id=session)
        return self.ctx.render_prompt_sections(info)["swarm-board.protocol"]

    def assert_line(self, line: str) -> None:
        self.assertIn(line, self.protocol().splitlines())

    def test_markers_and_calls_by_name(self) -> None:
        self.assert_line(
            "- Post [checkpoint] for a checked result and [done] only when all of your slice is finished;"
            " cite earlier posts as #seq. A call by @name asks somebody to act, so name only who must act."
            " Post no greeting and no receipt."
        )

    def test_a_refusal_is_stopped_in_every_form_and_the_rest_is_finished(self) -> None:
        self.assert_line(
            "- A refused command, path or policy: stop it in every form, tell @coordinator what is blocked,"
            " finish the rest that is allowed, and do not post [done] for the whole."
        )

    def test_a_verifier_on_its_first_pass_is_the_exception(self) -> None:
        self.assert_line(
            "- Exception: a verifier on an independent first pass reads only the posts its task names and"
            " ends with a [checkpoint] saying comparison pending, with no verdict and no [done]."
        )

    def test_help_comes_from_a_named_colleague(self) -> None:
        self.assert_line(
            "- A Member that needs help asks @coordinator for a named colleague and starts no subagent of its"
            " own."
        )

    def test_the_text_is_the_same_bytes_for_every_member_during_the_life_of_the_swarm(self) -> None:
        first = self.protocol()
        self.checkin("impl-1")
        self.checkin("rev-1", task_id="sa-1-rev", session_id="child-rev")
        self.child("swarm_post", {"text": "[done] @coordinator parser ready"})
        self.assertTrue(
            self.admin({"action": "enlist", "members": [{"name": "late-1", "role": "scout"}]})["ok"]
        )
        self.admin({"action": "plan", "plan": {"goal": "Another goal"}})
        self.admin({"action": "kill", "member": "rev-1"})
        self.ctx.set_setting("language", "pt-BR")
        self.ctx.clock.advance(86_400)
        for session in ("child-impl", "child-rev", "child-late"):
            self.assertEqual(self.protocol(session).encode("utf-8"), first.encode("utf-8"))
        self.assertEqual(first.replace(self.sid, "").count("sw_"), 0)


class TestPostHints(SwarmTestCase):
    REMINDER = (
        "This [checkpoint] calls the Lead and another Member. A call by name asks somebody to act: next time"
        " name only who must act."
    )

    def setUp(self) -> None:
        super().setUp()
        self.checkin("impl-1")
        self.checkin("rev-1", task_id="sa-1-rev", session_id="child-rev")
        for text in ("first post", "second post"):  # the texts below cite both
            self.assertTrue(self.child("swarm_post", {"text": text})["ok"])

    def warnings(self, text: str, *, verifier: bool = False) -> list[str]:
        who = {"task_id": "sa-1-rev", "session_id": "child-rev"} if verifier else {}
        result = self.child("swarm_post", {"text": text}, **who)
        self.assertTrue(result["ok"], result)
        stored = self.ctx.call_as_lead(
            "swarm_read", {"seqs": [result["seq"]]}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertEqual([m["text"] for m in stored["messages"]], [text])
        self.assertEqual(stored["messages"][0]["mentions"], result["mentions"])
        warnings: list[str] = result["warnings"]
        return warnings

    def test_a_checkpoint_that_calls_the_lead_and_another_member_gets_one_reminder(self) -> None:
        self.assertEqual(self.warnings("[checkpoint] parser ready @rev-1 @coordinator"), [self.REMINDER])
        self.assertEqual(self.warnings("@coordinator: **[checkpoint]** ready, @rev please"), [self.REMINDER])
        self.assertEqual(self.warnings("[checkpoint] new base for @all"), [self.REMINDER])

    def test_a_checkpoint_with_one_addressee_gets_no_reminder(self) -> None:
        for text in (
            "[checkpoint] parser ready @rev-1",
            "[checkpoint] blocked, @coordinator please decide",
            "[checkpoint] @impl-1 reports to @coordinator",
            "[checkpoint] parser ready, `@rev-1` and `@coordinator` are only quoted",
            "[checkpoint] parser ready",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.warnings(text), [])

    def test_other_posts_to_both_get_no_reminder(self) -> None:
        self.assertEqual(self.warnings("@coordinator @rev-1 the interface changed"), [])
        self.assertEqual(self.warnings("[done] @coordinator parser ready for @rev-1"), [])

    def test_review_links_and_verdicts_are_free_of_the_reminder(self) -> None:
        for text in (
            "[checkpoint] @impl-1 @coordinator ac-1 fails in #1",
            "[done] @coordinator\nACCEPT @impl-1",
            "[done] @coordinator\nREJECT @impl-1 ac-1",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.warnings(text, verifier=True), [])

    def test_a_verifier_that_calls_everyone_and_names_nobody_gets_the_reminder(self) -> None:
        self.assertEqual(self.warnings("[checkpoint] go @all", verifier=True), [self.REMINDER])
        self.assertEqual(self.warnings("[checkpoint] @impl-1 ac-1 fails, note for @all", verifier=True), [])
        self.assertEqual(self.warnings("[done] @all\nACCEPT @impl-1", verifier=True), [])

    def test_a_marker_without_text_gets_a_hint(self) -> None:
        for marker, text in (
            ("[done]", "[done]"),
            ("[done]", "**[DONE]** @coordinator #1, #2."),
            ("[checkpoint]", "@coordinator: _[checkpoint]_"),
            ("[done]", "[done] \u2705"),
        ):
            with self.subTest(text=text):
                self.assertEqual(
                    self.warnings(text),
                    [f"This {marker} has no text. Post it again with what changed and what was checked."],
                )

    def test_a_short_text_after_the_marker_is_enough(self) -> None:
        for text in (
            "[done] ok",
            "[checkpoint] `pytest` passes",
            "[done] ação",
            "no marker @rev-1",
            "@rev-1",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.warnings(text), [])


HELP = "ask `@coordinator` for a named colleague, with the scope and what you need back"
PICTURES = (
    "For a visible result, offer `@coordinator` a pair of pictures, before and after, that you opened and"
    " that shows no private data."
)


class TestWorkerSkillRules(_SkillCase):
    skill = "worker"

    def step(self, number: int) -> str:
        lines = self.section("## Work loop").splitlines()
        return next(line for line in lines if line.startswith(f"{number}. "))

    def test_a_refusal_is_stopped_in_every_form_and_the_rest_is_finished(self) -> None:
        self.has_sentences(
            self.step(2),
            "If a command, path or policy is refused, or the work needs a file or path outside your owned"
            " paths, stop that operation in every form: stop before writing, and try no other tool, path or"
            " wording for it.",
            "Post the blocked criterion and the exact exception to `@coordinator` at once, without secrets,"
            " so the Lead can reassign the work or authorize one owner.",
            "Finish the rest that is allowed, then end your turn without polling.",
        )

    def test_an_open_blocker_ends_with_a_checkpoint(self) -> None:
        self.has_sentences(
            self.step(5),
            "With a blocker open, do not post `[done]` for the whole. If you cannot proceed, "
            "start your final post with `[blocked]` and tell `@coordinator` what you delivered "
            "and why you stopped. Then end your Run.",
        )

    def test_a_call_by_name_asks_somebody_to_act(self) -> None:
        self.has_sentences(
            self.step(4),
            "a call by name asks somebody to act, so name only the next actor, the request, and `#seq`"
            " evidence.",
            "Call `@coordinator` for a blocker, a decision, a missing owner or your finished delivery.",
            "Post no greeting and no receipt.",
            "a marker without text, and a `[checkpoint]` that calls the Lead and another Member (a reminder"
            " for your next post).",
        )

    def test_help_comes_from_a_named_colleague(self) -> None:
        self.has_sentences(
            self.section("## Never"),
            "- Never start subagents except through `delegate_task` calls in `lane.next_calls`."
            " Follow `lane.next_step` for each call. When"
            f" you need help, {HELP}.",
        )

    def test_a_visible_result_comes_with_a_checked_pair_of_pictures(self) -> None:
        self.has_sentences(self.step(5), PICTURES)


class TestVerifierSkillRules(_SkillCase):
    skill = "verifier"

    def test_a_refusal_leaves_the_criterion_without_accept_and_the_whole_without_done(self) -> None:
        self.has_sentences(
            self.section("## Protocol in short"),
            "- If a command, path or policy is refused, stop that operation in every form and try no other"
            " tool, path or wording for it.",
            "Tell `@coordinator` which criterion is blocked, without secrets, and finish the checks that are"
            " allowed.",
            "Then end with a `[checkpoint]`: no `ACCEPT` for a criterion you could not check, and no `[done]`"
            " for the whole.",
        )

    def test_help_comes_from_a_named_colleague(self) -> None:
        self.has_sentences(
            self.section("## Protocol in short"),
            f"- When you need help, {HELP}, and start no subagent of your own.",
        )

    def test_a_call_by_name_asks_somebody_to_act(self) -> None:
        self.has_sentences(
            self.section("## How you report"),
            "- A call by name asks somebody to act: call the author for a finding, and `@coordinator` for a"
            " blocker or the verdict. Post no greeting and no receipt.",
        )

    def test_the_probes_come_from_what_changed(self) -> None:
        self.has_sentences(
            self.section("## What you check"),
            "Pick your probes from what changed: for a write, the rollback after a failure; for a new reader"
            " of data, who may and who may not read it; for a layout, real sizes; for a time, the old and"
            " the new version run in turn.",
            "For new code, cover each public entry, not only the ones its author tested.",
        )

    def test_the_whole_agreed_suite_runs_once_after_a_batch_of_fixes(self) -> None:
        self.has_sentences(
            self.section("## Finish"),
            "recheck the fix and its dependents, then run the whole agreed suite once after the batch of"
            " fixes.",
        )

    def test_a_visible_result_comes_with_a_checked_pair_of_pictures(self) -> None:
        self.has_sentences(self.section("## Visual checks"), PICTURES)
