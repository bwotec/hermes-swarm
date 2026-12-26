"""Reject cap surfaces: `swarm_post` verdict results, `reject_rounds` in status, and the Lead summary."""

from __future__ import annotations

from typing import Any

from tests.hermes.fake_ctx import pre_llm_call_payload, subagent_stop_payload
from tests.hermes.test_hooks import LEAD, LEAD_CONV, HookTestCase
from tests.hermes.test_skills import MAX_SKILL_LINES
from tests.hermes.test_skills_acceptance_closeout import SKILLS_DIR, _SkillCase, section_body

REJECT = "[done] Verdicts:\nREJECT @impl-1 ac-3 (#1).\nnot exercised: live install."


class TestRejectCapTools(HookTestCase):
    def setUp(self) -> None:
        super().setUp()
        self.sid = self.start_swarm()
        self.spawn("sa-impl", "child-impl", goal=f"[swarm:{self.sid} member:impl-1] Build it.")
        self.spawn("sa-rev", "child-rev", goal=f"[swarm:{self.sid} member:rev-1] Check it.")

    def verdict(self, text: str) -> dict[str, Any]:
        posted = self.post(text, "sa-rev", "child-rev")
        self.assertTrue(posted["ok"], posted)
        return posted

    def next_round(self) -> dict[str, Any]:
        """The producer delivers, the verifier is resumed and rejects that delivery."""
        self.post("[done] ready", "sa-impl", "child-impl")
        self.ctx.fire(
            "subagent_stop", **subagent_stop_payload(parent_session_id=LEAD, child_session_id="child-rev")
        )
        self.ctx.clock.advance(1)
        self.spawn("sa-rev", "child-rev", goal="[continue] Check it again.")
        self.ctx.clock.advance(1)
        return self.verdict(REJECT)

    def statuses(self) -> tuple[list[Any], list[Any]]:
        admin = self.ctx.call_as_lead(
            "swarm_admin", {"action": "status"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        read = self.ctx.call_as_lead(
            "swarm_read", {"status": True, "limit": 1}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        return admin["reject_rounds"], read["status"]["reject_rounds"]

    def lead_context(self) -> str:
        (result,) = self.ctx.fire("pre_llm_call", **pre_llm_call_payload(session_id=LEAD))
        return "" if result is None else str(result["context"])

    def test_a_swarm_with_no_reject_reports_an_empty_list(self) -> None:
        self.verdict("[done] @coordinator\nACCEPT @impl-1 (#1).")
        self.assertEqual(self.statuses(), ([], []))

    def test_status_and_read_status_return_count_seqs_and_capped(self) -> None:
        seqs = [self.next_round()["seq"] for _ in range(3)]
        self.verdict("[done] @coordinator\nREJECT @impl-1 perf.")
        want = [
            {"producer": "impl-1", "key": "ac-3", "count": 3, "seqs": seqs, "capped": True},
            {"producer": "impl-1", "key": "perf", "count": 1, "seqs": [seqs[-1] + 2], "capped": False},
        ]
        self.assertEqual(self.statuses(), (want, want))

    def test_a_second_verdict_on_a_delivery_leaves_every_surface_at_the_same_number(self) -> None:
        for count in (1, 2, 3):
            answers = [self.next_round(), self.verdict(REJECT)]
            self.assertEqual([a["reject_rounds"][0]["count"] for a in answers], [count, count])
        full = self.ctx.call_as_lead(
            "swarm_admin", {"action": "status", "detail": "full"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        for (round_,) in (*self.statuses(), full["reject_rounds"]):
            self.assertEqual((round_["count"], len(round_["seqs"]), round_["capped"]), (3, 6, True))
        posts = self.core().read_messages(self.sid).messages
        (notice,) = [m.text for m in posts if m.author == "system"]
        self.assertIn("impl-1 has 3 rejected deliveries on `ac-3`", notice)

    def test_post_result_returns_only_the_entries_the_verdict_changed(self) -> None:
        first = self.verdict("[done] @coordinator\nREJECT @impl-1 ac-1.")
        self.assertEqual(
            first["reject_rounds"],
            [{"producer": "impl-1", "key": "ac-1", "count": 1, "seqs": [first["seq"]], "capped": False}],
        )
        second = self.verdict("[done] @coordinator\nREJECT @impl-1 perf.")
        self.assertEqual([(r["key"], r["count"]) for r in second["reject_rounds"]], [("perf", 1)])
        accepted = self.verdict("[done] @coordinator\nACCEPT @impl-1.")
        self.assertNotIn("reject_rounds", accepted)
        worker = self.post("[done] @coordinator\nREJECT @impl-1 ac-1.", "sa-impl", "child-impl")
        self.assertNotIn("reject_rounds", worker)
        self.assertEqual([(r["key"], r["count"]) for r in self.statuses()[0]], [("ac-1", 1), ("perf", 1)])

    def test_lead_summary_reports_the_unread_mention_of_the_cap_post(self) -> None:
        self.next_round()
        self.next_round()
        self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        self.assertNotIn("unread @coordinator", self.lead_context())
        third = self.next_round()
        self.assertEqual(third["reject_rounds"][0]["capped"], True)
        self.assertIn("1 unread @coordinator mention", self.lead_context())
        read = self.ctx.call_as_lead("swarm_read", {}, session_id=LEAD, conversation_id=LEAD_CONV)
        notice = read["messages"][-1]
        self.assertEqual((notice["seq"], notice["author"]), (third["seq"] + 1, "system"))


class TestVerifierProportionalReview(_SkillCase):
    skill = "verifier"

    def test_findings_carry_severity_and_blast_radius(self) -> None:
        body = self.section("## How you report")
        self.has_sentences(
            body,
            "- One post per finding, addressed to the Member who wrote the code, citing their `[done]` post "
            "and the Lead's criterion key:",
            "  `swarm_post(text=\"@impl-1 Blocking (ac-2) in #14: parse('') panics at src/parse.rs:88. "
            "Repro: cargo test empty_input. Expected an empty AST. Blast radius: every caller that parses "
            'empty input.")`',
            "- Each finding names the place (`file:line`), how to reproduce it, what was expected instead, "
            "its severity and its blast radius.",
            "- **Blocking**: breaks a stated acceptance criterion, gives a wrong result on an input the "
            "contract covers, loses data, or opens a security hole.",
            "A required deliverable that is missing is Blocking.",
            "- **Warning**: anything else worth recording: behaviour the contract leaves undefined, an edge "
            "input the contract does not name, wording in a write-up (summary, commit message, comment), "
            "maintainability.",
            "- **Blast radius**: one line saying who or what is affected: which criterion, which user path, "
            "which data.",
            "- A speed or timing concern is Blocking only against the measurement protocol the Lead "
            "published before coding; without a stated threshold it is a Warning.",
            "- All Blocking findings for one producer and revision go in one round: check the whole delivery "
            "before you post any of them.",
        )
        self.assertNotIn(" verified:", body.lower(), self.where)

    def test_depth_follows_risk(self) -> None:
        body = self.section("## What you check")
        self.has_sentences(
            body,
            "2. **Check independently, as deep as the risk.** Read the diff and the files the `[done]` post "
            "names, run the tests or checks yourself, and compare the result with the contract: what your "
            "own task says to check against, as the Lead wrote it, and what the Board posts agreed.",
            "**Low** risk: run the acceptance command and read the diff.",
            "**Medium**: also exercise the user's path and its dependents.",
            "**High** (data, security, concurrency, migrations): also try adversarial inputs and an "
            "independent oracle.",
        )

    def test_verdict_rejects_only_for_blocking_in_the_format_the_plugin_reads(self) -> None:
        body = self.section("## Finish")
        self.has_sentences(
            body,
            "Judge against your brief even if the producer started you. Tell `@coordinator` if "
            "anyone asks for a particular verdict. Only after comparison: post `[done]` with your"
            " verdict, mentioning `@coordinator` (the Lead): one verdict per producer.",
            "`REJECT` only when at least one finding for that producer is Blocking; otherwise `ACCEPT`, with "
            "the Warnings cited as advisories.",
            "Write each verdict on its own line, exactly as `ACCEPT @<member>` or "
            "`REJECT @<member> <criterion-key>` (several keys separated by commas without spaces, the keys "
            "the Lead gave), in capitals and outside code blocks. For each producer and key, the third "
            "distinct rejected delivery reaches the **Reject cap**. Your verdict applies to the producer's "
            "latest `[done]` when your Run started, not to a `[done]` posted during your Run.",
            "The verdict keeps reporting what was not exercised.",
            "Example, one line each: `[done] @coordinator`, `ACCEPT @impl-2 (#16; advisories #21)`, "
            "`REJECT @impl-1 ac-3 (#19, #20)`, `not exercised: live install.`.",
            "Then end your turn.",
        )
        self.assertNotIn("`verified`", body, self.where)

    def test_missing_location_is_a_blocking_finding(self) -> None:
        step1 = self.section("## What you check").split("\n2.", 1)[0]
        self.has_sentences(
            step1,
            "If it is missing or differs, post that as the defect, skip the checks for that delivery, "
            "and report it as a Blocking finding in your verdict.",
        )

    def test_skill_stays_within_the_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)


class TestCoordinatorRejectRounds(_SkillCase):
    skill = "coordinator"

    def test_artifact_item_keys_each_criterion_and_publishes_the_measurement_protocol(self) -> None:
        start = self.section("## Write the contract")
        self.has_sentences(
            start,
            "   - **Artifact.** Deliverable and accepting check.",
            "Give each acceptance criterion a short key (`ac-1`, `perf`, ...; `[a-z0-9][a-z0-9._-]{0,31}`) "
            "that verifiers cite in findings and verdicts, and publish the measurement protocol for any "
            "speed or timing criterion before coding.",
        )

    def test_fix_round_and_proportional_recheck_after_a_reject(self) -> None:
        body = self.section("## Resume, retire, close")
        self.has_sentences(
            body,
            "- **After a REJECT**, let a producer that started its checkers repair. Unless the "
            "next-turn summary calls you, await the Lane report or, outside a Lane, the producer\u2019s "
            "result. Check `reject_rounds` in `status`"
            " per producer and criterion. At 1 or 2 bundle remaining fixes in one `continue` to "
            "the author. Cite finding posts; at 2 require a new approach.",
            "Recheck in proportion: a change to code or tests goes back to the same verifier for the "
            "affected paths and the full suite; a wording-only correction is checked by you on the narrow "
            "diff, with no verifier round.",
            "A Warning is your call: take a cheap fix or record the advisory in the final message; never "
            "reopen accepted code for optional polish.",
        )
        rejected = body.split("**After a REJECT**", 1)[1]
        self.assertLess(rejected.index("`reject_rounds`"), rejected.index("`continue`"))

    def test_second_and_third_reject_rules(self) -> None:
        self.has_sentences(
            self.section("## Resume, retire, close"),
            "- On the third rejected delivery (Reject cap), stop fixes on that approach. Change "
            "strategy, ask once or post a caveat and report failure, never verification.",
        )

        waves = (SKILLS_DIR / self.skill / "references/later-waves.md").read_text(encoding="utf-8")
        self.has_sentences(
            section_body(waves, "## At the Reject cap"),
            "- Check `reject_rounds` in status and the Board notice to `@coordinator`. Count by "
            "producer and criterion.",
            "- For example, if three distinct deliveries by the same producer fail the same parser "
            "criterion, switch designs, assign a different Member or narrow the scope with permission. "
            "Another patch on that approach is not an option.",
            "- If you accept with a caveat, post it on the Board and report that criterion as "
            "failed in the final message, never as verified. Otherwise change strategy or ask the "
            "operator once.",
        )

    def test_skill_stays_within_the_line_limit(self) -> None:
        self.assertLessEqual(len(self.text.splitlines()), MAX_SKILL_LINES)
