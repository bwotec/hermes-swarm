"""The hand-written hook events of ``fake_ctx`` against the Python SDK of the installed Hermes.

``hermes_sdk.hooks`` has one public object for each hook, and its ``snapshot`` builds the typed event from
the payload that Hermes sends. It refuses a missing or wrongly typed field. It ignores a key that it does
not know, so ``refusal`` compares the keys too.
"""

from __future__ import annotations

import importlib
import importlib.util
import inspect
import unittest
from collections.abc import Callable
from dataclasses import fields
from operator import attrgetter
from typing import Any

from tests.hermes import fake_ctx

LEAD = {"session_id": "lead-1"}
CHILD = {"session_id": "child-1"}
SPAWN = {"parent_session_id": "lead-1", "child_subagent_id": "sa-0-1", "child_session_id": "child-1"}
STOP = {"parent_session_id": "lead-1", "child_session_id": "child-1"}
TOOL = {**LEAD, "tool_name": "delegate_task", "args": {"tasks": [{"goal": "Work."}]}}
START = {**CHILD, "tool_name": "patch", "task_id": "sa-0-1"}
FORM = {**LEAD, "request_id": "form-1"}
REPLY = {**LEAD, "response_text": "Lead reply."}

# Builder, name of the hook, its place in `hermes_sdk.hooks`, and each form of the event that the tests use.
# `hermes_1_0_0` of `on_session_end_payload` is left out: the SDK describes a later Hermes.
EVENTS: tuple[tuple[Callable[..., dict[str, Any]], str, str, tuple[dict[str, Any], ...]], ...] = (
    (
        fake_ctx.subagent_start_payload,
        "subagent_start",
        "subagent.started",
        (SPAWN, {**SPAWN, "parent_subagent_id": "sa-0-0"}, {**SPAWN, "child_session_id": ""}),
    ),
    (
        fake_ctx.subagent_stop_payload,
        "subagent_stop",
        "subagent.stopped",
        (STOP, {**STOP, "child_status": "failed", "child_summary": ""}, {**STOP, "child_session_id": ""}),
    ),
    (
        fake_ctx.post_tool_call_payload,
        "post_tool_call",
        "tool.finished",
        (
            {**TOOL, "result": "{}"},
            {**TOOL, "result": {"delegation_id": "d-1"}, "conversation_id": "lead-conv-1"},
            {**TOOL, "result": None},
        ),
    ),
    (
        fake_ctx.on_tool_start_payload,
        "on_tool_start",
        "tool.started",
        (START, {**START, "tool_call_id": ""}),
    ),
    (
        fake_ctx.pre_llm_call_payload,
        "pre_llm_call",
        "turn.before_start",
        (
            LEAD,
            {**CHILD, "platform": "subagent", "parent_session_id": "lead-1"},
            {**LEAD, "task_id": "", "turn_id": ""},
        ),
    ),
    (
        fake_ctx.transform_llm_output_payload,
        "transform_llm_output",
        "model.output",
        (REPLY, {**REPLY, "turn_id": ""}),
    ),
    (
        fake_ctx.pre_api_request_payload,
        "pre_api_request",
        "model.request.started",
        (
            CHILD,
            {**CHILD, "body": {"reasoning": {"effort": "high"}}},
            {**CHILD, "api_mode": "", "provider": ""},
        ),
    ),
    (
        fake_ctx.api_request_error_payload,
        "api_request_error",
        "model.request.failed",
        ({**CHILD, "reason": "auth"}, {**CHILD, "reason": None}),
    ),
    (fake_ctx.post_api_request_payload, "post_api_request", "model.request.finished", (CHILD,)),
    (
        fake_ctx.on_session_end_payload,
        "on_session_end",
        "turn.end",
        (
            CHILD,
            {**CHILD, "failed": False},
            {**CHILD, "failure_class": "rate_limit", "failure_resets_at": 1_700_000_600.0},
            {**LEAD, "platform": "cli", "failure_class": "rate_limit", "failure_resets_at": 1_700_000_600},
        ),
    ),
    (
        fake_ctx.human_input_payload,
        "on_human_input_request",
        "input.requested",
        (FORM, {**FORM, "kind": "approval"}),
    ),
    (
        fake_ctx.human_input_payload,
        "on_human_input_resolved",
        "input.resolved",
        ({**FORM, "outcome": "submitted"}, {**FORM, "kind": "approval", "outcome": "timeout"}),
    ),
)
WITHOUT_EVENT = {
    "_api_call_payload": "a part of two events, which are both checked whole",
    "prompt_section_info": "the facts for a system prompt section, which is not a hook",
}

# The SDK gives these two keys of Hermes another name, and has no field for the version of the telemetry.
SDK_NAMES = {"request": "request_preview", "response": "response_preview"}
NOT_IN_SDK = {"telemetry_schema_version"}


def refusal(hook: Any, payload: dict[str, Any]) -> str:
    """Why this is not an event of the installed Hermes; empty when it is one."""
    try:
        event = hook.snapshot(dict(payload))
    except (KeyError, TypeError, ValueError) as exc:
        return f"{hook.name}: {exc}"
    known = {field.name for field in fields(event)}
    unknown = {key for key in payload if SDK_NAMES.get(key, key) not in known} - NOT_IN_SDK
    return f"{hook.name}: no field for {sorted(unknown)}" if unknown else ""


class TestEveryBuilderIsListed(unittest.TestCase):
    def test_a_builder_is_checked_or_has_a_reason(self) -> None:
        builders = {
            name
            for name, build in inspect.getmembers(fake_ctx, inspect.isfunction)
            if build.__module__ == fake_ctx.__name__
            and (name.endswith("_payload") or str(build.__annotations__.get("return")).startswith("dict["))
        }
        checked = {build.__name__ for build, *_ in EVENTS}
        self.assertEqual(checked | set(WITHOUT_EVENT), builders)
        self.assertEqual(checked & set(WITHOUT_EVENT), set())


@unittest.skipIf(
    importlib.util.find_spec("hermes_sdk") is None,
    "this Python has no hermes_sdk: it comes with Hermes 1.1.0 and is only in Hermes' runtime",
)
class TestEventsAgainstTheSdk(unittest.TestCase):
    hooks: Any

    @classmethod
    def setUpClass(cls) -> None:
        # Here and not at the top, so that an SDK that is there and does not load fails instead of skipping.
        cls.hooks = importlib.import_module("hermes_sdk.hooks")

    def test_hermes_sends_events_of_this_form(self) -> None:
        for build, name, place, variants in EVENTS:
            hook = attrgetter(place)(self.hooks)
            self.assertEqual(hook.name, name)
            for arguments in variants:
                with self.subTest(hook=name, arguments=arguments):
                    self.assertEqual(refusal(hook, build(**arguments)), "")

    def test_a_removed_field_is_refused(self) -> None:
        payload = fake_ctx.subagent_start_payload(**SPAWN)
        del payload["child_goal"]
        self.assertIn("child_goal", refusal(self.hooks.subagent.started, payload))

    def test_a_renamed_field_is_refused(self) -> None:
        # The SDK misses the first field itself. It can do without the second, and only its new name shows.
        for field, named in (("child_goal", "child_goal"), ("child_session_id", "new_name")):
            with self.subTest(field=field):
                payload = fake_ctx.subagent_start_payload(**SPAWN)
                payload["new_name"] = payload.pop(field)
                self.assertIn(named, refusal(self.hooks.subagent.started, payload))

    def test_a_field_of_another_type_is_refused(self) -> None:
        payload = {**fake_ctx.subagent_start_payload(**SPAWN), "child_session_id": 7}
        self.assertIn("child_session_id", refusal(self.hooks.subagent.started, payload))


if __name__ == "__main__":
    unittest.main()
