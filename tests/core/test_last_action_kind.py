"""From the exact name of a tool to one of seven kinds, and back from the store."""

import unittest

from swarm_board.core.actions import action_kind, stored_action_kind

TABLE = {
    "read": ("read_file", "web_extract", "vision_analyze", "video_analyze", "skill_view", "skills_list"),
    "edit": ("write_file", "patch", "skill_manage"),
    "run": ("terminal", "process_manage", "execute_code"),
    "search": ("search_files", "web_search", "x_search", "session_search"),
    "delegate": ("delegate_task",),
    "board": ("swarm_read", "swarm_post", "swarm_admin"),
}


class TestActionKind(unittest.TestCase):
    def test_every_name_of_the_table_has_its_kind(self) -> None:
        for kind, names in TABLE.items():
            for name in names:
                with self.subTest(name=name):
                    self.assertEqual(action_kind(name), kind)

    def test_any_other_name_is_other(self) -> None:
        for name in (
            "mcp__files__read_file",
            "mcp__terminal",
            "connectors__drive__search_files",
            "tool_call",
            "browser_exec",
            "todo_list",
            "READ_FILE",
            "read_file ",
            "read",
            "",
        ):
            with self.subTest(name=name):
                self.assertEqual(action_kind(name), "other")

    def test_a_name_that_is_not_text_is_other(self) -> None:
        for name in (None, 7, ["read_file"], {"name": "read_file"}):
            with self.subTest(name=name):
                self.assertEqual(action_kind(name), "other")

    def test_only_the_seven_kinds_are_read_back(self) -> None:
        for kind in (*TABLE, "other"):
            self.assertEqual(stored_action_kind(kind), kind)
        for value in (None, "", "read_file", "Read", "a summary of an old build", 3, b"read"):
            with self.subTest(value=value):
                self.assertIsNone(stored_action_kind(value))
