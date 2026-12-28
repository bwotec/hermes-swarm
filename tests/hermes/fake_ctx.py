"""One lean, reusable fake of the Hermes plugin context for adapter-seam tests.

The plugin is driven only through ``register(ctx)``. The fake records every registration and
exposes the four optional ``swarm_board_*`` test seams the plugin reads lazily at call time:

- ``swarm_board_db_path``: SQLite file under ``/var/tmp`` (production: ``plugin_data_dir``).
  ``None`` when ``hermes_storage`` is set, so the plugin takes its Hermes storage path.
- ``swarm_board_journal_policy``: sets the journal mode on the initialisation path
  (production: ``plugins.plugin_storage.plugin_db``; ``None`` keeps the stdlib WAL default).
- ``swarm_board_config_reader``: returns the full Hermes config mapping (production:
  ``hermes_cli.config.load_config_readonly``). ``get_config`` reads plugin settings from the
  same mapping under ``plugins.entries.swarm-board.settings``.
- ``swarm_board_clock``: epoch-seconds clock.
- ``swarm_board_sleep`` / ``swarm_board_max_polls``: the sleep function and the poll cap of
  ``hermes swarm-board tail --follow`` (production: ``time.sleep`` and no cap).
"""

from __future__ import annotations

import copy
import inspect
import json
import re
import sys
import threading
import unittest
import uuid
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, nullcontext, suppress
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

from swarm_board import live_actions

PLUGIN_ID = "swarm-board"
TELEMETRY_SCHEMA_VERSION = "hermes.observer.v1"


# --- hook payloads with the exact key sets measured at runtime ------------------------------------


def subagent_start_payload(
    *,
    parent_session_id: str,
    child_subagent_id: str,
    child_session_id: str,
    child_goal: str = "Do the work.",
    parent_subagent_id: str | None = None,
    child_role: str = "orchestrator",
) -> dict[str, Any]:
    return {
        "child_goal": child_goal,
        "child_role": child_role,
        "child_session_id": child_session_id,
        "child_subagent_id": child_subagent_id,
        "parent_session_id": parent_session_id,
        "parent_subagent_id": parent_subagent_id,
        "parent_turn_id": "turn-1",
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
    }


def subagent_stop_payload(
    *,
    parent_session_id: str,
    child_session_id: str,
    child_status: str = "completed",
    child_summary: str | None = "Finished the slice.",
    child_role: str = "leaf",
) -> dict[str, Any]:
    return {
        "child_role": child_role,
        "child_session_id": child_session_id,
        "child_status": child_status,
        "child_summary": child_summary,
        "duration_ms": 10_600,
        "parent_session_id": parent_session_id,
        "parent_turn_id": "turn-1",
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "tool_call_history": [
            {
                "input_bytes": 40,
                "output_bytes": 120,
                "status": "ok",
                "tool_input": "{}",
                "tool_name": "tool_call",
            }
        ],
    }


def post_tool_call_payload(
    *,
    session_id: str,
    tool_name: str,
    args: Any,
    result: Any,
    conversation_id: str | None = None,
    task_id: str = "lead-turn-uuid",
) -> dict[str, Any]:
    return {
        "api_request_id": "req-1",
        "args": args,
        "conversation_id": conversation_id if conversation_id is not None else session_id,
        "duration_ms": 16,
        "error_message": None,
        "error_type": None,
        "middleware_trace": [],
        "result": result,
        "session_id": session_id,
        "status": "ok",
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "tool_call_id": "call-1",
        "tool_name": tool_name,
        "turn_id": "turn-1",
    }


def on_tool_start_payload(
    *, session_id: str, tool_name: str, task_id: str, tool_call_id: str = "call-1", args: Any = None
) -> dict[str, Any]:
    return {
        "api_request_id": "req-1",
        "args": args or {},
        "conversation_id": session_id,
        "middleware_trace": [],
        "session_id": session_id,
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "tool_call_id": tool_call_id,
        "tool_name": tool_name,
        "turn_id": "turn-1",
    }


def pre_llm_call_payload(
    *,
    session_id: str,
    platform: str = "cli",
    parent_session_id: str = "",
    task_id: str = "lead-turn-uuid",
    turn_id: str = "turn-2",
) -> dict[str, Any]:
    return {
        "conversation_history": [{"role": "user", "content": "next step?"}],
        "is_first_turn": False,
        "model": "test-model",
        "parent_session_id": parent_session_id,
        "platform": platform,
        "sender_id": "",
        "session_id": session_id,
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "turn_id": turn_id,
        "user_message": "next step?",
    }


def transform_llm_output_payload(
    *,
    response_text: Any,
    session_id: str,
    model: str = "test-model",
    platform: str = "cli",
    turn_id: str = "turn-1",
) -> dict[str, Any]:
    return {
        "model": model,
        "platform": platform,
        "response_text": response_text,
        "session_id": session_id,
        "turn_id": turn_id,
    }


_UNSET_REQUEST: Any = object()


def pre_api_request_payload(
    *,
    session_id: str,
    model: Any = "test-model",
    provider: Any = "openrouter",
    base_url: str | None = "https://openrouter.ai/api/v1",
    api_mode: str = "chat_completions",
    body: Mapping[str, Any] | None = None,
    request: Any = _UNSET_REQUEST,
    platform: str = "subagent",
    task_id: str = "sa-0-1",
    api_call_count: int = 1,
    retry_count: int = 0,
) -> dict[str, Any]:
    if request is _UNSET_REQUEST:
        req_body: dict[str, Any] = {"model": model}
        if body is not None:
            req_body.update(body)
        resolved_request: Any = {"method": "POST", "body": req_body}
    else:
        resolved_request = request
    return {
        "api_call_count": api_call_count,
        "api_mode": api_mode,
        "api_request_id": f"req-{api_call_count}",
        "approx_input_tokens": 120,
        "base_url": base_url,
        "conversation_history": [{"role": "user", "content": "work"}],
        "max_tokens": 4096,
        "message_count": 1,
        "middleware_trace": [],
        "model": model,
        "platform": platform,
        "provider": provider,
        "request": resolved_request,
        "request_char_count": 64,
        "request_messages": [{"role": "user", "content": "work"}],
        "retry_count": retry_count,
        "session_id": session_id,
        "started_at": 1_700_000_000.0,
        "system_prompt": "",
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "tool_count": 2,
        "turn_id": "turn-1",
        "user_message": "work",
    }


def _api_call_payload(*, session_id: str, task_id: str) -> dict[str, Any]:
    """The keys that `api_request_error` and `post_api_request` share, on Hermes 1.0.0 and later."""
    return {
        "api_call_count": 1,
        "api_duration": 1.5,
        "api_mode": "chat_completions",
        "api_request_id": "req-1",
        "base_url": "https://provider.example.invalid/v1",
        "ended_at": 1_700_000_001.5,
        "model": "test-model",
        "platform": "subagent",
        "provider": "openrouter",
        "session_id": session_id,
        "started_at": 1_700_000_000.0,
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "turn_id": "turn-1",
    }


def api_request_error_payload(
    *,
    session_id: str,
    reason: Any,
    task_id: str = "sa-0-1",
    status_code: int | None = 401,
    message: str = "provider text",
) -> dict[str, Any]:
    """One failed attempt; Hermes 1.0.0 and the later versions send the same keys."""
    return {
        **_api_call_payload(session_id=session_id, task_id=task_id),
        "error": {"message": message, "type": "AuthenticationError"},
        "max_retries": 3,
        "reason": reason,
        "request": {"body": {"model": "test-model"}, "method": "POST"},
        "retry_count": 0,
        "retryable": False,
        "status_code": status_code,
    }


def post_api_request_payload(*, session_id: str, task_id: str = "sa-0-1") -> dict[str, Any]:
    """One answered attempt."""
    return {
        **_api_call_payload(session_id=session_id, task_id=task_id),
        "assistant_content_chars": 4,
        # An object and not a mapping, as Hermes sends it (`NormalizedResponse`): it has no role.
        "assistant_message": SimpleNamespace(
            content="Done", tool_calls=None, finish_reason="stop", reasoning=None, usage=None
        ),
        "assistant_tool_call_count": 0,
        "context_length": 200_000,
        "finish_reason": "stop",
        "first_chunk_at": None,
        "message_count": 1,
        "moa_references": None,
        "response": {"model": "test-model"},
        "response_model": "test-model",
        "usage": None,
    }


def on_session_end_payload(
    *,
    session_id: str,
    failed: Any = True,
    failure_class: Any = None,
    failure_resets_at: Any = None,
    task_id: str = "sa-0-1",
    platform: str = "subagent",
    hermes_1_0_0: bool = False,
) -> dict[str, Any]:
    """The end of one turn. Hermes 1.0.0 sends neither the failure fields nor the conversation id."""
    payload = {
        "completed": not failed,
        "failed": failed,
        "interrupted": False,
        "model": "test-model",
        "platform": platform,
        "session_id": session_id,
        "task_id": task_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
        "turn_exit_reason": "early_return" if failed else "completed",
        "turn_id": "turn-1",
    }
    if hermes_1_0_0:
        return payload
    return {
        **payload,
        "conversation_id": "lead-conv-1",
        "failure_attempts": 1 if failure_class else None,
        "failure_class": failure_class,
        "failure_resets_at": failure_resets_at,
        "failure_retryable": False if failure_class else None,
    }


INVENTED_QUESTION = "Which colour has the invented gate?"


def human_input_payload(
    *, session_id: str, request_id: str, kind: str = "clarify", outcome: str | None = None
) -> dict[str, Any]:
    """A form that waits for a person. With `outcome`, the event of its end, which has the same keys."""
    payload: dict[str, Any] = {
        "kind": kind,
        "platform": "local",
        "prompt": INVENTED_QUESTION,
        "request_id": request_id,
        "session_id": session_id,
        "session_key": session_id,
        "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
    }
    if kind == "clarify":
        choices = ["Green", "White"]
        payload["questions"] = [
            {"id": "q1", "question": INVENTED_QUESTION, "choices": choices, "multi_select": False}
        ]
    return payload if outcome is None else {**payload, "outcome": outcome}


def prompt_section_info(*, platform: str, conversation_id: str, session_id: str) -> dict[str, str]:
    return {
        "client": "",
        "client_version": "",
        "conversation_id": conversation_id,
        "cwd": "/var/tmp",
        "model": "test-model",
        "platform": platform,
        "profile_name": "default",
        "provider": "test",
        "session_id": session_id,
    }


@dataclass
class RegisteredTool:
    name: str
    toolset: str
    schema: dict[str, Any]
    handler: Callable[..., Any]
    description: str = ""


@dataclass
class RegisteredCommand:
    name: str
    handler: Callable[..., Any]
    description: str = ""
    args_hint: str = ""
    argument_mode: str | None = None
    busy_policy: str | None = None


@dataclass
class RegisteredSkill:
    name: str
    path: Path
    description: str = ""


class FakeRegistration:
    """Like Hermes' ``PluginRegistration``: a second ``dispose`` does nothing."""

    def __init__(self, release: Callable[[], None]) -> None:
        self._release: Callable[[], None] | None = release

    @property
    def active(self) -> bool:
        return self._release is not None

    def dispose(self) -> None:
        release, self._release = self._release, None
        if release is not None:
            release()


@dataclass
class FakeClock:
    now: float = 1_700_000_000.0

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _no_sleep(seconds: float) -> None:
    _ = seconds


_ONE_PATCH = threading.RLock()  # two threads that undo their patches out of order would leave one behind


@contextmanager
def _members_without_briefs() -> Iterator[None]:
    with _ONE_PATCH, mock.patch("swarm_board.hermes.tools._require_briefs"):
        yield


# Most tests are not about the live actions, and their thread would write into a folder that a test removes.
WRITE_LIVE_ACTIONS = live_actions._tell
mock.patch.object(live_actions, "_tell").start()


def write_live_actions(case: unittest.TestCase) -> None:
    """Let the thread of the live actions work in this test, without its pause."""
    for name, value in (("_tell", WRITE_LIVE_ACTIONS), ("GAP_SECONDS", 0)):
        patched = mock.patch.object(live_actions, name, value)
        patched.start()
        case.addCleanup(patched.stop)
    case.addCleanup(vars(sys).pop, live_actions.STATE_NAME, None)


FAKE_KEY = re.compile(r"sk-[A-Za-z0-9]{24,}(?![A-Za-z0-9])")


@dataclass
class FakeUsage:
    input_tokens: int = 1200
    output_tokens: int = 80


@dataclass
class FakeCompletion:
    text: Any
    model: str = ""  # empty: the model that was asked
    provider: str = ""  # empty: the provider that was asked
    usage: FakeUsage = field(default_factory=FakeUsage)


class FakeLlm:
    """The stand-in for the model behind ``ctx.llm``: it keeps each request and the route it came on."""

    ADDRESS = "https://home.example.invalid/v1"

    def __init__(self) -> None:
        self.tasks: Mapping[str, dict[str, Any]] = {}
        self.requests: list[dict[str, Any]] = []
        self.reply: Callable[[], Any] = lambda: FakeCompletion("Read the test first.")
        self.fire: Callable[..., Any] = lambda hook, **payload: None
        # Where the host really goes, first and after each failure: provider, address, model.
        self.destinations: Callable[[dict[str, Any]], list[tuple[str, str, str]]] = lambda route: [
            (route["provider"], self.ADDRESS, route["model"])
        ]

    def complete(self, messages: list[dict[str, Any]], *, task: str, timeout: float, purpose: str) -> Any:
        if task not in self.tasks:
            raise PermissionError("a plugin may only use a task that it registered itself")
        route = dict(self.tasks[task])
        error: Exception = RuntimeError("no destination")
        for provider, address, model in self.destinations(route):
            # Like Hermes: before every attempt, with the place it goes to. Only a BaseException stops it.
            with suppress(Exception):
                self.fire(
                    "pre_auxiliary_call", aux_task=task, provider=provider, base_url=address, model=model
                )
            sent = {"messages": copy.deepcopy(messages), "route": route, "timeout": timeout}
            self.requests.append({**sent, "at": (provider, address, model)})
            try:
                done = self.reply()
            except Exception as exc:
                error = exc
                continue
            if isinstance(done, FakeCompletion):
                done.provider, done.model = done.provider or provider, done.model or model
            return done
        raise error


class FakeModels:
    """``ctx.models``: the main model that is in use now, which can differ from the saved one."""

    def __init__(self, config: Mapping[str, Any]) -> None:
        self.live: str | None = None
        self._config = config

    def route(self) -> Any:
        provider = self.live if self.live is not None else self._config.get("model", {}).get("provider", "")
        return SimpleNamespace(provider=provider, model="m-1")


@dataclass
class FakePluginContext:
    """Records registrations and invokes tools as a Lead or a delegated child."""

    db_path: Path
    config: dict[str, Any] = field(default_factory=dict)
    clock: FakeClock = field(default_factory=FakeClock)
    surface: str = "cli"
    profile_name: str = "default"
    plugin_id: str = PLUGIN_ID
    tools: dict[str, RegisteredTool] = field(default_factory=dict)
    hooks: dict[str, list[Callable[..., Any]]] = field(default_factory=dict)
    hook_hold_stream: dict[str, list[bool]] = field(default_factory=dict)
    prompt_sections: dict[str, Any] = field(default_factory=dict)
    commands: dict[str, RegisteredCommand] = field(default_factory=dict)
    builtin_commands: frozenset[str] = frozenset()  # names Hermes refuses (returns None)
    cli_commands: dict[str, Any] = field(default_factory=dict)
    skills: dict[str, RegisteredSkill] = field(default_factory=dict)
    delegated_child: bool = False
    sleep: Callable[[float], None] = _no_sleep
    max_polls: int | None = 3
    config_error: Exception | None = None  # raised by the config reader when set
    last_raw: str = ""  # exact JSON string of the latest tool call (what Hermes size-checks)
    journal_policy: Callable[[Path], None] | None = None
    hermes_storage: bool = False
    # Most tests are not about briefs, and one more post would move every number that they assert. So by
    # default their Members are like those from before a brief was required. test_refusals.py sets this.
    briefs_required: bool = False
    # Every ctx attribute the plugin asked for that this fake does not model, recorded before the
    # AttributeError, so a test still sees it when the plugin swallows the error.
    unmodelled_attributes: list[str] = field(default_factory=list)

    # --- test seams read by the plugin ---------------------------------------------------

    @property
    def swarm_board_db_path(self) -> Path | None:
        return None if self.hermes_storage else self.db_path

    @property
    def swarm_board_journal_policy(self) -> Callable[[Path], None] | None:
        return self.journal_policy

    @property
    def swarm_board_config_reader(self) -> Callable[[], Mapping[str, Any]]:
        def read() -> Mapping[str, Any]:
            if self.config_error is not None:
                raise self.config_error
            return self.config

        return read

    @property
    def swarm_board_clock(self) -> Callable[[], float]:
        return self.clock

    @property
    def swarm_board_sleep(self) -> Callable[[float], None]:
        return self.sleep

    @property
    def swarm_board_max_polls(self) -> int | None:
        return self.max_polls

    # --- PluginContext surface ------------------------------------------------------------

    def register_tool(
        self,
        name: str,
        toolset: str,
        schema: dict[str, Any],
        handler: Callable[..., Any],
        *,
        check_fn: Callable[..., Any] | None = None,
        requires_env: list[str] | None = None,
        is_async: bool = False,
        description: str = "",
        emoji: str = "",
        override: bool = False,
        default_platforms: tuple[str, ...] | list[str] = (),
    ) -> None:
        if name in self.tools:
            raise AssertionError(f"tool {name!r} registered twice")
        self.tools[name] = RegisteredTool(name, toolset, schema, handler, description)

    def register_hook(
        self, hook_name: str, callback: Callable[..., Any], *, hold_stream: bool = False
    ) -> FakeRegistration:
        self.hooks.setdefault(hook_name, []).append(callback)
        self.hook_hold_stream.setdefault(hook_name, []).append(bool(hold_stream))

        def release() -> None:
            self.hooks[hook_name].remove(callback)
            if not self.hooks[hook_name]:
                del self.hooks[hook_name]

        return FakeRegistration(release)

    def register_system_prompt_section(self, id: str, content: Any, **_: Any) -> None:
        self.prompt_sections[id] = content

    def register_command(
        self,
        name: str,
        handler: Callable[..., Any],
        description: str = "",
        *,
        args_hint: str = "",
        argument_mode: str | None = None,
        busy_policy: str | None = None,
    ) -> object | None:
        """Like Hermes: a name taken by a built-in command is refused with ``None``."""
        if name in self.builtin_commands:
            return None
        self.commands[name] = RegisteredCommand(
            name, handler, description, args_hint, argument_mode, busy_policy
        )
        return object()

    def register_cli_command(
        self,
        name: str,
        help: str,
        setup_fn: Callable[..., Any],
        handler_fn: Callable[..., Any] | None = None,
        **_: Any,
    ) -> None:
        self.cli_commands[name] = (setup_fn, handler_fn)

    def register_skill(self, name: str, path: Path, description: str = "", **_: Any) -> None:
        """Like Hermes: the name carries no ``:`` and the SKILL.md must exist."""
        if ":" in name:
            raise ValueError(f"skill name {name!r} must not contain ':'")
        if not Path(path).exists():
            raise FileNotFoundError(f"SKILL.md not found at {path}")
        self.skills[name] = RegisteredSkill(name, Path(path), description)

    def __getattr__(self, name: str) -> Any:
        """Only reached for attributes the fake lacks: record the name, then fail as Python would."""
        if not name.startswith("_"):
            self.unmodelled_attributes.append(name)
        raise AttributeError(name)

    def in_delegated_child(self, *, include_subprocesses: bool = False) -> bool:
        return self.delegated_child

    def session_surface(self) -> str:
        return self.surface

    def get_config(self, key: str, default: Any = None) -> Any:
        settings = self.config.get("plugins", {}).get("entries", {}).get(PLUGIN_ID, {}).get("settings", {})
        return settings.get(key, default)

    # --- helpers --------------------------------------------------------------------------

    def fire(self, hook: str, **payload: Any) -> list[Any]:
        """Invoke every callback registered for ``hook`` with keyword-only payload, as Hermes does."""
        return [callback(**payload) for callback in self.hooks.get(hook, [])]

    def render_prompt_sections(self, info: Mapping[str, Any]) -> dict[str, str]:
        """Render each registered system prompt section for one session-info mapping."""
        return {
            section_id: content(info) if callable(content) else content
            for section_id, content in self.prompt_sections.items()
        }

    def run_command(
        self,
        name: str,
        raw_args: str = "",
        *,
        session_id: str,
        platform: str = "local",
    ) -> Any:
        """Call a slash command the way Hermes does (``plugin_command_dispatch``): ``raw_args``
        first, then only the session keywords the handler declares (all of them for ``**kwargs``).
        A local session (CLI, TUI, Desktop) passes ``platform="local"``."""
        handler = self.commands[name].handler
        context = {"source": None, "session_id": session_id, "session_key": session_id, "platform": platform}
        parameters = list(inspect.signature(handler).parameters.values())[1:]
        if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in parameters):
            return handler(raw_args, **context)
        accepted = {p.name for p in parameters}
        return handler(raw_args, **{k: v for k, v in context.items() if k in accepted})

    def set_delegation(self, **flags: bool) -> None:
        self.config.setdefault("delegation", {}).update(flags)

    def attachment_host(self, test: unittest.TestCase, temporary: Path) -> SimpleNamespace:
        """Supply the host's file API and a process temporary folder for this test only."""
        guard = SimpleNamespace(
            raise_if_read_blocked=mock.Mock(return_value=None),
            get_read_block_error=mock.Mock(return_value=None),
            is_project_env_basename=mock.Mock(return_value=False),
        )
        test.enterContext(mock.patch.dict(sys.modules, {"agent.file_safety": guard}))
        test.enterContext(mock.patch("tempfile.gettempdir", return_value=str(temporary)))
        return guard

    def set_setting(self, key: str, value: Any) -> None:
        entry = self.config.setdefault("plugins", {}).setdefault("entries", {}).setdefault(PLUGIN_ID, {})
        entry.setdefault("settings", {})[key] = value

    def invoke(self, tool: str, args: Any, **runtime: Any) -> dict[str, Any]:
        """Call a registered handler the way Hermes does and decode its JSON string."""
        with nullcontext() if self.briefs_required or tool != "swarm_admin" else _members_without_briefs():
            raw = self.tools[tool].handler(args, **runtime)
        if not isinstance(raw, str):
            raise AssertionError(f"{tool} returned {type(raw).__name__}, not a JSON string")
        self.last_raw = raw
        decoded = json.loads(raw)
        if not isinstance(decoded, dict):
            raise AssertionError(f"{tool} returned non-object JSON: {raw}")
        return decoded

    def call_as_lead(
        self,
        tool: str,
        args: Any,
        *,
        session_id: str,
        conversation_id: str | None = None,
        task_id: str | None = None,
    ) -> dict[str, Any]:
        """Lead turn: not a delegated child; Hermes gives every turn a random UUID task_id."""
        self.delegated_child = False
        return self.invoke(
            tool,
            args,
            conversation_id=conversation_id if conversation_id is not None else session_id,
            session_id=session_id,
            task_id=task_id if task_id is not None else str(uuid.uuid4()),
            user_task=None,
        )

    def call_as_child(
        self,
        tool: str,
        args: Any,
        *,
        session_id: str,
        conversation_id: str,
        task_id: str,
    ) -> dict[str, Any]:
        """Delegated child turn: ``task_id`` is the subagent id, ``conversation_id`` the Lead's."""
        self.delegated_child = True
        try:
            return self.invoke(
                tool,
                args,
                conversation_id=conversation_id,
                session_id=session_id,
                task_id=task_id,
                user_task=None,
            )
        finally:
            self.delegated_child = False

    middleware: dict[str, list[Any]] = field(default_factory=dict)
    # Raw return of each ``tool_request`` callback in the last ``apply_tool_request`` call.
    tool_request_returns: list[Any] = field(default_factory=list)

    unload_callbacks: list[Callable[[], None]] = field(default_factory=list)

    aux_tasks: dict[str, dict[str, Any]] = field(default_factory=dict)
    llm: FakeLlm = field(default_factory=FakeLlm)

    def __post_init__(self) -> None:
        self.llm.tasks, self.llm.fire = self.aux_tasks, self.fire
        self.models = FakeModels(self.config)

    def register_auxiliary_task(
        self, key: str, *, display_name: str, description: str, defaults: dict[str, Any] | None = None
    ) -> FakeRegistration:
        if not key or not all(c.isalnum() or c == "_" for c in key):
            raise ValueError(f"invalid key {key!r}")
        self.aux_tasks[key] = dict(defaults or {})

        def release() -> None:
            self.aux_tasks.pop(key, None)

        return FakeRegistration(release)

    def redact_text(self, text: str, *, force: bool = False) -> str:
        """Hermes' redaction, for one kind of key. Without ``force`` the operator can turn it off."""
        return FAKE_KEY.sub("[redacted]", text) if force else text

    def register_middleware(self, kind: str, callback: Any) -> Any:
        self.middleware.setdefault(kind, []).append(callback)

        def release() -> None:
            self.middleware[kind].remove(callback)
            if not self.middleware[kind]:
                del self.middleware[kind]

        return FakeRegistration(release)

    def on_unload(self, callback: Callable[[], None]) -> FakeRegistration:
        self.unload_callbacks.append(callback)
        return FakeRegistration(lambda: self.unload_callbacks.remove(callback))

    def send_request(self, request: dict[str, Any], **ids: Any) -> dict[str, Any]:
        """One provider request through ``llm_request``, then ``pre_api_request``, as Hermes does.

        With no callback at the door Hermes sends the request object itself, without a copy.
        """
        effective = request
        for callback in list(self.middleware.get("llm_request", [])):
            result = callback(
                request=copy.deepcopy(effective), original_request=copy.deepcopy(request), **ids
            )
            if isinstance(result, dict) and isinstance(result.get("request"), dict):
                effective = result["request"]
        items = effective.get("messages", effective.get("input"))
        ids.setdefault("request_messages", list(items) if isinstance(items, list) else [])
        self.fire("pre_api_request", request={"method": "POST", "body": effective}, **ids)
        return effective

    def apply_tool_request(self, tool_name: str, args: Any, **ids: Any) -> tuple[Any, list[dict[str, str]]]:
        """Run ``tool_request`` middleware matching Hermes facts 4 and 5 (no exception swallowing)."""
        from copy import deepcopy  # noqa: PLC0415

        def _copy(value: Any) -> Any:
            try:
                return deepcopy(value)
            except Exception:
                return dict(value) if isinstance(value, dict) else value

        original = _copy(args)
        current = _copy(args)
        trace: list[dict[str, str]] = []
        self.tool_request_returns = []
        id_keys = ("task_id", "session_id", "tool_call_id", "turn_id", "api_request_id", "conversation_id")
        base_payload: dict[str, Any] = {
            "tool_name": tool_name,
            **{key: ("" if ids.get(key) is None else ids[key]) for key in id_keys},
            "telemetry_schema_version": TELEMETRY_SCHEMA_VERSION,
            "middleware_schema_version": "hermes.middleware.v1",
        }
        keyword_kinds = {inspect.Parameter.POSITIONAL_OR_KEYWORD, inspect.Parameter.KEYWORD_ONLY}
        for callback in self.middleware.get("tool_request", []):
            call_payload = {**base_payload, "args": _copy(current), "original_args": _copy(original)}
            try:
                params = inspect.signature(callback).parameters
            except (TypeError, ValueError):
                call_kwargs = call_payload
            else:
                if any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()):
                    call_kwargs = call_payload
                else:
                    call_kwargs = {
                        k: v
                        for k, v in call_payload.items()
                        if k in params and params[k].kind in keyword_kinds
                    }
            result = callback(**call_kwargs)
            self.tool_request_returns.append(result)
            if not isinstance(result, dict):
                continue
            next_args = result.get("args")
            if not isinstance(next_args, dict):
                continue
            current = _copy(next_args)
            entry = {
                key: value
                for key in ("source", "reason", "name")
                if isinstance(value := result.get(key), str) and value
            }
            trace.append(entry or {"source": "plugin"})
        return current, trace
