"""The host and folder checks on every file that a tool copies into the store."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock, patch

from tests.core.test_decision_images_556 import png
from tests.hermes.test_decision_tool_552 import fields
from tests.hermes.test_hooks import LEAD, LEAD_CONV
from tests.hermes.test_post_keys import PostCase

FIELDS = ("details_path", "images[0].path", "picture.path")


class TestAttachmentGuard(PostCase):
    def setUp(self) -> None:
        super().setUp()
        self.guard = self.ctx.attachment_host(self, self.root)

    def attach(self, field: str, path: Path) -> dict[str, Any]:
        image = {"path": str(path), "caption": "Preview"}
        if field == "picture.path":
            return self.say("impl-1", "Look.", picture=image)
        decision = fields(details_path=str(path)) if field == "details_path" else fields(images=[image])
        return self.ctx.call_as_lead(
            "swarm_admin", {"action": "ask", "decision": decision}, session_id=LEAD, conversation_id=LEAD_CONV
        )

    def refused_file(self, field: str, path: Path, reason: str) -> None:
        before = self.dump()
        result = self.attach(field, path)
        self.assertEqual(result.get("error"), "validation_error", result)
        self.assertIn(field, result["message"])
        self.assertIn(reason, result["message"])
        self.assertRegex(result["message"], "details\\b|project|operator")
        self.assertNotIn(str(self.root), str(result))
        self.assertNotIn("private-marker", str(result))
        self.assertEqual(self.dump(), before)

    def test_host_can_block_either_spelling_before_open(self) -> None:
        target = self.root / "private-marker"
        alias = self.root / "alias"
        alias.symlink_to(target)
        for field in FIELDS:
            target.write_bytes(b"private-marker" if field == "details_path" else png())
            for denied in (alias, target):

                def check(path: str, blocked: Path = denied) -> None:
                    if path == str(blocked):
                        raise ValueError(f"blocked {path} private-marker")

                self.guard.raise_if_read_blocked.side_effect = check
                with (
                    self.subTest(field=field, denied=denied.name),
                    patch("builtins.open", wraps=open) as opened,
                    patch("os.open", wraps=os.open) as descriptor,
                ):
                    self.refused_file(field, alias, "Hermes")
                    opened.assert_not_called()
                    descriptor.assert_not_called()

    def test_missing_broken_or_silently_failing_guard_refuses_every_file(self) -> None:
        target = self.root / "file"
        broken = Mock(side_effect=RuntimeError("private-marker"))
        for field in FIELDS:
            target.write_bytes(b"text" if field == "details_path" else png())
            for host in (
                None,
                SimpleNamespace(raise_if_read_blocked=broken, get_read_block_error=lambda _: None),
                SimpleNamespace(raise_if_read_blocked=lambda _: None, get_read_block_error=broken),
                SimpleNamespace(
                    raise_if_read_blocked=lambda _: None, get_read_block_error=lambda _: "blocked"
                ),
            ):
                if host is not None:
                    host.is_project_env_basename = self.guard.is_project_env_basename
                with (
                    self.subTest(field=field, host=host),
                    patch.dict(sys.modules, {"agent.file_safety": host}),
                ):
                    self.refused_file(field, target, "Hermes")

    def test_only_the_calling_project_temp_and_valid_operator_folders_count(self) -> None:
        temporary, project, extra = (self.root / name for name in ("tmp", "project", "extra"))
        for folder in (temporary, project, extra):
            folder.mkdir()
        home = self.root / "home"
        hermes = home / "profile"
        hermes.mkdir(parents=True)
        alias = self.root / "checkout"
        alias.symlink_to(project)
        self.enterContext(patch("tempfile.gettempdir", return_value=str(temporary)))
        self.enterContext(patch.object(Path, "home", return_value=home))
        self.enterContext(
            patch.dict(sys.modules, {"hermes_constants": SimpleNamespace(get_hermes_home=lambda: hermes)})
        )
        cwd = self.enterContext(patch.object(self.ctx, "session_cwd", create=True))
        for field in FIELDS:
            data = b"report" if field == "details_path" else png()
            for folder in (temporary, project, extra, home):
                (folder / "report").write_bytes(data)
            self.ctx.set_setting("attachment_folders", [])
            cwd.return_value = str(alias)
            for folder in (project, temporary):
                with self.subTest(field=field, folder=folder.name):
                    self.assertTrue(self.attach(field, folder / "report")["ok"])
            for unknown in ("", "/", str(home), str(self.root), str(extra)):
                cwd.return_value = unknown
                with self.subTest(field=field, cwd=unknown):
                    self.refused_file(
                        field, (home if unknown == str(home) else project) / "report", "attachment_folders"
                    )
            cwd.return_value = ""
            for invalid in (str(extra), [None, "extra", str(extra / "report"), str(extra / "absent")]):
                self.ctx.set_setting("attachment_folders", invalid)
                with self.subTest(field=field, invalid=invalid):
                    self.refused_file(field, extra / "report", "attachment_folders")
            self.ctx.set_setting("attachment_folders", ["relative", str(extra)])
            with self.subTest(field=field, configured=True):
                self.assertTrue(self.attach(field, extra / "report")["ok"])

    def test_symlinks_are_judged_by_destination_and_hard_links_are_refused(self) -> None:
        allowed = self.root / "project"
        allowed.mkdir()
        self.enterContext(patch("tempfile.gettempdir", return_value=str(allowed)))
        target, outside = allowed / "report", self.root / "report"
        inside_link = self.root / "link-in"
        inside_link.symlink_to(target)
        (allowed / "link-out").symlink_to(outside)
        (allowed / "parent").symlink_to(self.root)
        for field in FIELDS:
            data = b"report" if field == "details_path" else png()
            target.write_bytes(data)
            outside.write_bytes(data)
            with self.subTest(field=field):
                self.assertTrue(self.attach(field, inside_link)["ok"])
            for path in (allowed / "link-out", allowed / "parent" / "report", allowed / ".." / "report"):
                with self.subTest(field=field, path=path):
                    self.refused_file(field, path, "attachment_folders")
            alias = allowed / "second"
            alias.hardlink_to(target)
            with self.subTest(field=field, hardlink=True):
                self.refused_file(field, alias, "hard link")
            alias.unlink()

    def test_opening_a_replacement_never_reads_its_bytes(self) -> None:
        original = self.root / "report"
        replacement = self.root / "private-marker"
        real_open = open

        def swap(path: str, *args: Any, **kwargs: Any) -> Any:
            replacement.replace(original)
            return real_open(path, *args, **kwargs)

        for field in FIELDS:
            original.write_bytes(b"old" if field == "details_path" else png(1))
            replacement.write_bytes(b"private-marker" if field == "details_path" else png(2))
            with self.subTest(field=field), patch("builtins.open", swap):
                self.refused_file(field, original, "changed")
                self.assertFalse(replacement.exists())

    def test_parent_swapped_after_resolution_is_not_followed_even_if_restored(self) -> None:
        project = self.root / "project"
        parent, saved = project / "sub", project / "saved"
        parent.mkdir(parents=True)
        target = parent / "report"
        self.enterContext(patch("tempfile.gettempdir", return_value=str(project)))
        resolve = Path.resolve

        def restore() -> None:
            if parent.is_symlink():
                parent.unlink()
                saved.rename(parent)

        def resolve_and_switch(path: Path, strict: bool = False) -> Path:
            if path != target:
                return resolve(path, strict=strict)
            if parent.is_symlink():
                if switch_back:
                    restore()
                return resolve(path, strict=strict)
            result = resolve(path, strict=strict)
            parent.rename(saved)
            parent.symlink_to(self.root)
            return result

        for field in FIELDS:
            text = field.endswith("details_path")
            target.write_bytes(b"inside" if text else png(1))
            (self.root / "report").write_bytes(b"private-marker" if text else png(2))
            for switch_back in (True, False):
                with (
                    self.subTest(field=field, restore=switch_back),
                    patch.object(Path, "resolve", resolve_and_switch),
                ):
                    try:
                        before = self.dump()
                        result = self.attach(field, target)
                        self.assertEqual(result.get("error"), "validation_error", result)
                        self.assertIn(field, result["message"])
                        self.assertEqual(self.dump(), before)
                    finally:
                        restore()

    def test_env_basename_is_protected_even_if_the_host_resolves_a_different_name(self) -> None:
        target = self.root / ".env"
        # The host path checks give the all-clear for another target. Its basename rule
        # does not need to resolve the path and must still veto this attachment.
        self.guard.is_project_env_basename = lambda name: name == ".env"
        for field in FIELDS:
            target.write_bytes(b"private-marker" if field.endswith("details_path") else png())
            with self.subTest(field=field):
                self.refused_file(field, target, "Hermes")

    def test_parent_switch_during_the_walk_cannot_redirect_the_read(self) -> None:
        project = self.root / "project"
        parent, saved = project / "sub", project / "saved"
        parent.mkdir(parents=True)
        self.enterContext(patch("tempfile.gettempdir", return_value=str(project)))
        target = parent / "report"
        real_open = os.open

        def switch() -> None:
            parent.rename(saved)
            parent.symlink_to(self.root)

        def open_component(name: str, flags: int, **kwargs: Any) -> int:
            if moment == "before parent" and name == parent.name:
                switch()
            if moment == "before file" and name == target.name:
                switch()
            if moment == "leaf link" and name == target.name:
                target.unlink()
                target.symlink_to(self.root / "report")
            fd = real_open(name, flags, **kwargs)
            descriptors.append(fd)
            if moment == "after file" and name == target.name:
                switch()
            return fd

        for field in FIELDS:
            text = field.endswith("details_path")
            target.write_bytes(b"inside-marker" if text else png(1))
            (self.root / "report").write_bytes(b"private-marker" if text else png(2))
            for moment in ("before parent", "before file", "after file", "leaf link"):
                descriptors: list[int] = []
                with self.subTest(field=field, moment=moment), patch("os.open", open_component):
                    try:
                        before = self.dump()
                        result = self.attach(field, target)
                        self.assertTrue(target.is_symlink() if moment == "leaf link" else parent.is_symlink())
                        if moment in {"before parent", "leaf link"}:
                            self.assertEqual(result.get("error"), "validation_error", result)
                            self.assertEqual(self.dump(), before)
                        else:
                            self.assertTrue(result["ok"], result)
                            stored = "\n".join(self.dump())
                            self.assertIn("inside-marker" if text else png(1).hex().upper(), stored)
                            self.assertNotIn("private-marker" if text else png(2).hex().upper(), stored)
                        for fd in descriptors:
                            with self.assertRaises(OSError):
                                os.fstat(fd)
                    finally:
                        if parent.is_symlink():
                            parent.unlink()
                            saved.rename(parent)
                        if target.is_symlink():
                            target.unlink()

    def test_search_only_parent_and_no_leaked_descriptors_on_file_refusal(self) -> None:
        parent = self.root / "cross-only"
        parent.mkdir(mode=0o711)
        target = parent / "file"
        real_open = os.open
        search = getattr(os, "O_PATH", getattr(os, "O_SEARCH", 0x40000000))

        def search_only(name: str, flags: int, **kwargs: Any) -> int:
            # A root test process could list a 0711 directory. Model a non-owner's access.
            if name == parent.name and flags & search != search:
                raise PermissionError
            fd = real_open(name, flags, **kwargs)
            descriptors.append(fd)
            return fd

        for field in FIELDS:
            descriptors: list[int] = []
            target.write_bytes(b"report" if field.endswith("details_path") else png())
            with self.subTest(field=field), patch("os.open", search_only):
                self.assertTrue(self.attach(field, target)["ok"])
                other = parent / "second"
                other.hardlink_to(target)
                self.refused_file(field, target, "hard link")
                other.unlink()
                self.assertTrue(descriptors)
                for fd in descriptors:
                    with self.assertRaises(OSError):
                        os.fstat(fd)

    def test_missing_descriptor_support_refuses_instead_of_reopening_by_path(self) -> None:
        target = self.root / "report"
        for field in FIELDS:
            target.write_bytes(b"report" if field.endswith("details_path") else png())
            with self.subTest(field=field), patch("os.open", side_effect=NotImplementedError):
                before = self.dump()
                result = self.attach(field, target)
                self.assertEqual(result.get("error"), "validation_error", result)
                self.assertIn(field, result["message"])
                self.assertEqual(self.dump(), before)

    def test_one_refused_file_cancels_the_whole_ask_or_revision(self) -> None:
        def ask(**changes: Any) -> dict[str, Any]:
            return self.ctx.call_as_lead(
                "swarm_admin",
                {"action": "ask", "decision": fields(**changes)},
                session_id=LEAD,
                conversation_id=LEAD_CONV,
            )

        self.assertTrue(ask(details="Keep this.")["ok"])
        text, first, last = (self.root / name for name in ("text", "first", "last"))
        text.write_bytes(b"private-marker")
        first.write_bytes(png(1))
        last.write_bytes(png(2))
        self.guard.get_read_block_error.side_effect = lambda path: "protected" if path == str(last) else None
        images = [{"path": str(path), "caption": "Preview"} for path in (first, last)]
        before = self.dump()
        for revision in ({}, {"id": "D1"}):
            result = ask(**revision, details_path=str(text), images=images)
            self.assertEqual(result.get("error"), "validation_error", result)
            self.assertIn("images[1].path", result["message"])
            self.assertNotIn("private-marker", str(result))
            self.assertEqual(self.dump(), before)

    def test_tools_and_guides_say_where_to_put_files(self) -> None:
        decision = self.ctx.tools["swarm_admin"].schema["parameters"]["properties"]["decision"]["properties"]
        post = self.ctx.tools["swarm_post"].schema["parameters"]["properties"]
        for path in (
            decision["details_path"],
            decision["images"]["items"]["properties"]["path"],
            post["picture"]["properties"]["path"],
        ):
            self.assertIn("attachment_folders", path["description"])
        for guide in ("README.md", "docs/operations.md"):
            text = (Path(__file__).resolve().parents[2] / guide).read_text(encoding="utf-8")
            self.assertIn("attachment_folders", text)
            self.assertIn("temporary folder", text)
