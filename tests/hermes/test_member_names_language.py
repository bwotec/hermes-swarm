"""Tests for Member-name language resolution, Lead prompt section, skill, and README."""

from __future__ import annotations

import re
import tempfile
import unittest
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from swarm_board import register
from swarm_board.hermes import config as hermes_config
from swarm_board.hermes.hooks import PROMPT_SECTION_ID, PROTOCOL_TEMPLATE
from tests.hermes.fake_ctx import FakePluginContext, prompt_section_info, subagent_start_payload

REPO_ROOT = Path(__file__).resolve().parents[2]
COORDINATOR_SKILL = REPO_ROOT / "skills" / "coordinator" / "SKILL.md"
README_PATH = REPO_ROOT / "README.md"

LEAD = "lead-lang-1"
LEAD_CONV = "lead-lang-conv-1"

PORTUGUESE_DISPLAY_VALUES: tuple[str, ...] = (
    "pt-BR",
    "pt",
    "PT",
    "pt_BR",
    "pt-PT",
    " Portuguese ",
    "PORTUGUÊS",
    "portugues",
    "brazilian",
    "brasileiro",
)
NON_PORTUGUESE_DISPLAY_VALUES: tuple[Any, ...] = (
    "en",
    "en-US",
    "fr",
    "",
    "   ",
    None,
    False,
    7,
    ["pt"],
    {"language": "pt-BR"},
    "ptx",
)
AUTO_OR_INVALID_SETTINGS: tuple[Any, ...] = (
    "auto",
    "fr",
    "",
    None,
    7,
    False,
    ["pt-BR"],
    {"language": "pt-BR"},
)


@dataclass
class _CountingConfigCtx(FakePluginContext):
    reads: list[str] = field(default_factory=list)

    @property
    def swarm_board_config_reader(self) -> Callable[[], Mapping[str, Any]]:
        def read() -> Mapping[str, Any]:
            self.reads.append("config")
            if self.config_error is not None:
                raise self.config_error
            return self.config

        return read

    def get_config(self, key: str, default: Any = None) -> Any:
        self.reads.append(key)
        return super().get_config(key, default)


@dataclass
class _RaisingGetConfigCtx(FakePluginContext):
    get_config_error: Exception = field(default_factory=lambda: RuntimeError("get_config failed"))

    def get_config(self, key: str, default: Any = None) -> Any:
        _ = key, default
        raise self.get_config_error


def _h2_section(path: Path, heading: str) -> str:
    """Return the body of one exact ``## <heading>`` section, ignoring fenced code blocks."""
    sections: dict[str, list[str]] = {}
    in_fence = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip().startswith("```"):
            in_fence = not in_fence
        elif not in_fence and line.startswith("## "):
            sections[line[3:].strip()] = []
            continue
        if sections:
            sections[next(reversed(sections))].append(line.rstrip())
    if heading not in sections:
        raise AssertionError(f"Missing '## {heading}' in {path}; found {list(sections)}")
    return "\n".join(sections[heading]).strip()


def _markdown_blocks(section: str) -> list[str]:
    """Split a Markdown section into logical paragraph and bullet blocks."""
    blocks: list[list[str]] = []
    for line in section.splitlines():
        stripped = line.strip()
        if not stripped:
            if blocks and blocks[-1]:
                blocks.append([])
            continue
        is_bullet = bool(re.match(r"^(?:[-*]|\d+\.)\s+", stripped))
        if not blocks or (is_bullet and blocks[-1]):
            blocks.append([stripped])
        else:
            blocks[-1].append(stripped)
    return [" ".join(lines) for lines in blocks if lines]


def _plain(text: str) -> str:
    return text.replace("**", "").replace("`", "").lower()


class TestResolveLanguage(unittest.TestCase):
    """AC 1: pure ``resolve_language`` and fail-open ``read_resolved_language``."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-lang-", dir="/var/tmp")
        self.db_path = Path(self._tmpdir.name) / "plugin-data" / "swarm-board" / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def test_explicit_setting_wins_regardless_of_display_language(self) -> None:
        self.assertEqual(hermes_config.resolve_language("en"), "en")
        self.assertEqual(hermes_config.resolve_language("pt-BR"), "pt-BR")
        for display in (*PORTUGUESE_DISPLAY_VALUES, *NON_PORTUGUESE_DISPLAY_VALUES):
            with self.subTest(setting="en", display=display):
                self.assertEqual(hermes_config.resolve_language("en", display), "en")
            with self.subTest(setting="pt-BR", display=display):
                self.assertEqual(hermes_config.resolve_language("pt-BR", display), "pt-BR")

    def test_auto_and_invalid_settings_follow_portuguese_display_language(self) -> None:
        self.assertEqual(hermes_config.resolve_language("auto"), "en")
        for setting in AUTO_OR_INVALID_SETTINGS:
            for display in PORTUGUESE_DISPLAY_VALUES:
                with self.subTest(setting=setting, display=display):
                    self.assertEqual(hermes_config.resolve_language(setting, display), "pt-BR")

    def test_auto_and_invalid_settings_fall_back_to_english_for_non_portuguese(self) -> None:
        for setting in ("auto", "fr", "", None, 7, ["pt-BR"]):
            for display in NON_PORTUGUESE_DISPLAY_VALUES:
                with self.subTest(setting=setting, display=display):
                    self.assertEqual(hermes_config.resolve_language(setting, display), "en")

    def test_read_resolved_language_reads_config_and_fails_open(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path)
        self.assertEqual(hermes_config.read_resolved_language(ctx), "en")

        ctx_pt_display = FakePluginContext(db_path=self.db_path, config={"display": {"language": "pt-BR"}})
        self.assertEqual(hermes_config.read_resolved_language(ctx_pt_display), "pt-BR")

        for setting in AUTO_OR_INVALID_SETTINGS:
            with self.subTest(setting=setting):
                ctx_invalid = FakePluginContext(db_path=self.db_path, config={"display": {"language": "pt"}})
                ctx_invalid.set_setting("language", setting)
                self.assertEqual(hermes_config.read_resolved_language(ctx_invalid), "pt-BR")

        ctx_unhashable_en = FakePluginContext(db_path=self.db_path, config={"display": {"language": "en"}})
        ctx_unhashable_en.set_setting("language", ["pt-BR"])
        self.assertEqual(hermes_config.read_resolved_language(ctx_unhashable_en), "en")

        ctx_override_en = FakePluginContext(db_path=self.db_path, config={"display": {"language": "pt-BR"}})
        ctx_override_en.set_setting("language", "en")
        self.assertEqual(hermes_config.read_resolved_language(ctx_override_en), "en")

        ctx_override_pt = FakePluginContext(db_path=self.db_path, config={"display": {"language": "en"}})
        ctx_override_pt.set_setting("language", "pt-BR")
        self.assertEqual(hermes_config.read_resolved_language(ctx_override_pt), "pt-BR")

        for bad_display in ("pt-BR", None, ["pt-BR"], 7):
            with self.subTest(bad_display=bad_display):
                ctx_bad_display = FakePluginContext(db_path=self.db_path, config={"display": bad_display})
                self.assertEqual(hermes_config.read_resolved_language(ctx_bad_display), "en")

        ctx_cfg_err = FakePluginContext(
            db_path=self.db_path,
            config={"display": {"language": "pt-BR"}},
            config_error=RuntimeError("unreadable"),
        )
        self.assertEqual(hermes_config.read_resolved_language(ctx_cfg_err), "en")

        ctx_get_err = _RaisingGetConfigCtx(db_path=self.db_path)
        ctx_get_err.set_setting("language", "pt-BR")
        self.assertEqual(hermes_config.read_resolved_language(ctx_get_err), "en")

        ctx_both_err = _RaisingGetConfigCtx(
            db_path=self.db_path,
            config={"display": {"language": "pt-BR"}},
            config_error=RuntimeError("unreadable"),
        )
        self.assertEqual(hermes_config.read_resolved_language(ctx_both_err), "en")


class TestLeadPromptSection(unittest.TestCase):
    """AC 2: static Lead prompt line in ``swarm-board.protocol``, inert registration, fail-open."""

    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory(prefix="swarm-board-prompt-lang-", dir="/var/tmp")
        self.root = Path(self._tmpdir.name)
        self.db_path = self.root / "plugin-data" / "swarm-board" / "swarm.db"

    def tearDown(self) -> None:
        self._tmpdir.cleanup()

    def _render(
        self,
        ctx: FakePluginContext,
        *,
        platform: str = "cli",
        conv: str = LEAD_CONV,
        session: str = LEAD,
    ) -> str:
        sections = ctx.render_prompt_sections(
            prompt_section_info(platform=platform, conversation_id=conv, session_id=session)
        )
        self.assertEqual(list(sections), [PROMPT_SECTION_ID])
        return sections[PROMPT_SECTION_ID]

    def _assert_lead_line(self, text: str, expected_language: str) -> None:
        other_language = "Portuguese" if expected_language == "English" else "English"
        self.assertTrue(text, "Lead prompt section must not be empty")
        self.assertEqual(text, text.strip(), f"Expected trimmed single line: {text!r}")
        self.assertNotIn("\n", text, f"Expected a single line: {text!r}")
        self.assertTrue(text.startswith("Swarm Board:"), f"Expected 'Swarm Board:' prefix: {text!r}")
        self.assertIn(expected_language, text)
        self.assertNotIn(other_language, text)
        lower = text.lower()
        self.assertIn("member", lower)
        self.assertRegex(lower, r"\b(?:content|posts|plan)\b")
        self.assertRegex(lower, r"\brepl(?:y|ies)\b")
        self.assertRegex(lower, r"\b(?:chat|conversation)\s+language\b")
        for marker in ("tool_describe", "tool_call", "checkin", "[checkpoint]", "[done]"):
            self.assertNotIn(marker, text)

    def test_lead_platforms_receive_expected_single_line(self) -> None:
        for setting, expected in ((None, "English"), ("en", "English"), ("pt-BR", "Portuguese")):
            ctx = FakePluginContext(db_path=self.db_path)
            if setting is not None:
                ctx.set_setting("language", setting)
            register(ctx)
            rendered = [self._render(ctx, platform=platform) for platform in ("cli", "desktop", "local")]
            for platform, line in zip(("cli", "desktop", "local"), rendered, strict=True):
                with self.subTest(setting=setting, platform=platform):
                    self._assert_lead_line(line, expected)
            self.assertEqual(len(set(rendered)), 1, rendered)

    def test_auto_invalid_and_explicit_overrides_with_display_language(self) -> None:
        cases: tuple[tuple[str, Any, Any, str], ...] = (
            ("default_unset_display", None, None, "English"),
            ("default_en_display", None, "en", "English"),
            ("default_pt_br_display", None, "pt-BR", "Portuguese"),
            ("default_pt_display", None, "pt", "Portuguese"),
            ("auto_pt_br_display", "auto", "pt-BR", "Portuguese"),
            ("auto_pt_display", "auto", "pt", "Portuguese"),
            ("auto_en_display", "auto", "en", "English"),
            ("auto_ptx_display", "auto", "ptx", "English"),
            ("invalid_str_pt_display", "fr", "pt-BR", "Portuguese"),
            ("invalid_unhashable_pt_display", ["pt-BR"], "pt", "Portuguese"),
            ("invalid_unhashable_en_display", ["pt-BR"], "en", "English"),
            ("explicit_en_overrides_pt_display", "en", "pt-BR", "English"),
            ("explicit_pt_br_overrides_en_display", "pt-BR", "en", "Portuguese"),
            ("explicit_pt_br_overrides_unset_display", "pt-BR", None, "Portuguese"),
        )
        for label, setting, display, expected in cases:
            with self.subTest(case=label):
                cfg: dict[str, Any] = {}
                if display is not None:
                    cfg["display"] = {"language": display}
                ctx = FakePluginContext(db_path=self.db_path, config=cfg)
                if setting is not None:
                    ctx.set_setting("language", setting)
                register(ctx)
                self._assert_lead_line(self._render(ctx, platform="desktop"), expected)

    def test_lead_section_fails_open_to_english_on_config_errors(self) -> None:
        ctx_cfg_err = FakePluginContext(
            db_path=self.db_path,
            config={"display": {"language": "pt-BR"}},
            config_error=RuntimeError("unreadable"),
        )
        register(ctx_cfg_err)
        self._assert_lead_line(self._render(ctx_cfg_err, platform="cli"), "English")

        ctx_get_err = _RaisingGetConfigCtx(db_path=self.db_path)
        ctx_get_err.set_setting("language", "pt-BR")
        register(ctx_get_err)
        self._assert_lead_line(self._render(ctx_get_err, platform="desktop"), "English")

        ctx_both_err = _RaisingGetConfigCtx(
            db_path=self.db_path,
            config={"display": {"language": "pt-BR"}},
            config_error=RuntimeError("unreadable"),
        )
        register(ctx_both_err)
        self._assert_lead_line(self._render(ctx_both_err, platform="local"), "English")

    def test_lead_section_is_byte_stable_and_creates_no_db_or_directory(self) -> None:
        for setting, expected in (("en", "English"), ("pt-BR", "Portuguese")):
            with self.subTest(setting=setting):
                case_root = self.root / f"stable-{setting}"
                case_root.mkdir()
                db_path = case_root / "plugin-data" / "swarm-board" / "swarm.db"
                ctx = FakePluginContext(db_path=db_path)
                ctx.set_setting("language", setting)
                register(ctx)

                first = self._render(ctx, platform="cli")
                self._assert_lead_line(first, expected)
                self.assertFalse(db_path.exists())
                self.assertFalse(db_path.parent.exists())
                self.assertEqual(list(case_root.iterdir()), [])
                self.assertEqual(self._render(ctx, platform="cli"), first)

                started = ctx.call_as_lead(
                    "swarm_admin",
                    {
                        "action": "start",
                        "title": "Stability",
                        "members": [{"name": "impl-1", "role": "worker"}],
                    },
                    session_id=LEAD,
                    conversation_id=LEAD_CONV,
                )
                self.assertTrue(started["ok"], started)
                sid: str = started["swarm_id"]
                ctx.fire(
                    "subagent_start",
                    **subagent_start_payload(
                        parent_session_id=LEAD,
                        child_subagent_id="sa-0-impl",
                        child_session_id="child-impl",
                        child_goal=f"[swarm:{sid} member:impl-1] Work.",
                    ),
                )
                ctx.call_as_lead(
                    "swarm_post", {"text": "@all update"}, session_id=LEAD, conversation_id=LEAD_CONV
                )
                ctx.clock.advance(3600)
                self.assertEqual(self._render(ctx, platform="cli"), first)

                closed = ctx.call_as_lead(
                    "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
                )
                self.assertTrue(closed["ok"], closed)
                ctx.clock.advance(600)
                self.assertEqual(self._render(ctx, platform="cli"), first)

    def test_subagent_rendering_is_unchanged(self) -> None:
        ctx = FakePluginContext(db_path=self.db_path)
        ctx.set_setting("language", "pt-BR")
        register(ctx)

        self.assertEqual(self._render(ctx, platform="subagent", session="child-1"), "")
        self.assertFalse(self.db_path.parent.exists())

        started = ctx.call_as_lead(
            "swarm_admin",
            {"action": "start", "title": "Subagent", "members": [{"name": "impl-1", "role": "worker"}]},
            session_id=LEAD,
            conversation_id=LEAD_CONV,
        )
        self.assertTrue(started["ok"], started)
        sid: str = started["swarm_id"]

        self.assertEqual(
            self._render(ctx, platform="subagent", conv=LEAD_CONV, session="child-1"),
            PROTOCOL_TEMPLATE.format(swarm_id=sid),
        )
        self.assertEqual(self._render(ctx, platform="subagent", conv="other-conv", session="child-2"), "")

        closed = ctx.call_as_lead(
            "swarm_admin", {"action": "close"}, session_id=LEAD, conversation_id=LEAD_CONV
        )
        self.assertTrue(closed["ok"], closed)
        self.assertEqual(self._render(ctx, platform="subagent", conv=LEAD_CONV, session="child-1"), "")

    def test_register_performs_zero_config_reads_and_creates_no_files(self) -> None:
        counting = _CountingConfigCtx(db_path=self.db_path, config={"display": {"language": "pt-BR"}})
        register(counting)
        self.assertEqual(counting.reads, [])
        self.assertEqual(list(self.root.iterdir()), [])

        line = self._render(counting, platform="cli")
        self._assert_lead_line(line, "Portuguese")
        self.assertTrue(counting.reads, "Config should be read lazily inside render")
        self.assertEqual(list(self.root.iterdir()), [])


class TestCoordinatorSkillMemberNaming(unittest.TestCase):
    """AC 3: coordinator skill instructs Member naming from the Lead prompt line and scopes it."""

    def test_start_section_documents_member_naming_rule_ascii_and_scope(self) -> None:
        section = _h2_section(COORDINATOR_SKILL, "Start: one call, then one dispatch")
        self.assertIn("Swarm Board:", section)
        self.assertIn("^[a-z0-9][a-z0-9_-]{0,23}$", section)

        plain = _plain(section)
        for concept in ("system prompt", "language", "ascii", "accent", "portuguese", "verificacao"):
            self.assertIn(concept, plain, f"Missing {concept!r} in coordinator Start section")
        self.assertRegex(
            plain,
            r"(?:member\s+names?\s+only|only\s+(?:to\s+|for\s+)?member\s+names?)",
        )

        scope_blocks = [
            _plain(block)
            for block in _markdown_blocks(section)
            if re.search(r"\b(?:conversation|chat)\s+language\b", _plain(block))
        ]
        self.assertTrue(scope_blocks, "Expected conversation/chat language scope in Start section")
        combined_scope = " ".join(scope_blocks)
        for item in ("plan", "brief", "post", "repl"):
            self.assertIn(item, combined_scope, f"Missing scope item {item!r} near conversation language")


class TestReadmeLanguageMemberNaming(unittest.TestCase):
    """AC 4: README ``## Language`` documents Member naming, scope, server-side auto, and next session."""

    def test_readme_language_documents_member_naming_contract(self) -> None:
        section = _h2_section(README_PATH, "Language")
        plain = _plain(section)
        blocks = [_plain(block) for block in _markdown_blocks(section)]

        self.assertRegex(plain, r"\b(?:member\s+names?|member\s+naming|naming\s+members?)\b")
        follows_blocks = [b for b in blocks if "what follows the language" in b or "status chip" in b]
        self.assertTrue(follows_blocks, "Missing 'What follows the language' block in README")
        self.assertRegex(
            " ".join(follows_blocks),
            r"\b(?:member\s+names?|member\s+naming|naming\s+members?)\b",
        )

        self.assertRegex(
            plain,
            r"(?:member\s+names?\s+only|only\s+(?:to\s+|for\s+)?member\s+names?|member\s+naming\s+only)",
        )
        scope_blocks = [b for b in blocks if re.search(r"\b(?:conversation|chat)\s+language\b", b)]
        self.assertTrue(scope_blocks, "Expected conversation/chat language scope in README ## Language")
        combined_scope = " ".join(scope_blocks)
        self.assertRegex(combined_scope, r"\b(?:content|posts|plan|briefs)\b")
        self.assertRegex(combined_scope, r"\brepl(?:y|ies)\b")

        auto_blocks = [b for b in blocks if "auto" in b and "display.language" in b]
        self.assertTrue(auto_blocks, "Missing auto resolution block in README ## Language")
        combined_auto = " ".join(auto_blocks)
        self.assertRegex(combined_auto, r"\b(?:member|server)\b")
        self.assertRegex(
            combined_auto,
            r"(?:\bno\b|\bwithout\b|\bnot\b[^.;\n]*|\bcannot\b[^.;\n]*|\bcan't\b[^.;\n]*|"
            r"\bdoes not\b[^.;\n]*|\bdoesn't\b[^.;\n]*|\bignores?\b[^.;\n]*|\bunavailable\b[^.;\n]*)"
            r"[^.;\n]*\bdesktop locale\b"
            r"|\bdesktop locale\b[^.;\n]*(?:\bnot available\b|\bunavailable\b|\babsent\b|\bmissing\b|"
            r"\bignored\b|\bis not\b|\bisn't\b)",
        )
        self.assertRegex(
            combined_auto,
            r"\bonly\b[^.;\n]*display\.language|display\.language\s+only\b",
        )

        session_blocks = [b for b in blocks if re.search(r"\b(?:next|new)\s+session\b", b)]
        self.assertTrue(session_blocks, "Expected next-session guidance in README ## Language")
        self.assertIn("member", " ".join(session_blocks))


if __name__ == "__main__":
    unittest.main()
