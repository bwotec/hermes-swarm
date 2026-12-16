"""Swarm Board plugin package."""

from __future__ import annotations

from typing import Any

from .hermes.cli import CLI_DESCRIPTION, CLI_HELP, CLI_NAME, cli_command
from .hermes.commands import (
    COMMAND_ARGS_HINT,
    COMMAND_BUSY_POLICY,
    COMMAND_DESCRIPTION,
    COMMAND_NAMES,
    command_handler,
)
from .hermes.hooks import PROMPT_SECTION_ID, hook_callbacks, prompt_section
from .hermes.middleware import register_route_middleware
from .hermes.skills import skill_specs
from .hermes.tools import TOOLSET, PendingDirectiveTracker, tool_specs


def register(ctx: Any) -> None:
    """Strictly inert registration: tool descriptors, hook callbacks and lazy handlers only.

    No file, directory, SQLite connection or thread is created here; storage and config are
    resolved on the first tool call or hook event.
    """
    pending_directives = PendingDirectiveTracker()
    for spec in tool_specs(ctx, pending_directives=pending_directives):
        ctx.register_tool(
            name=spec.name,
            toolset=TOOLSET,
            schema=spec.schema,
            handler=spec.handler,
            description=spec.description,
        )
    for hook_name, callback in hook_callbacks(ctx, pending_directives=pending_directives):
        ctx.register_hook(hook_name, callback)
    register_route_middleware(ctx)
    ctx.register_system_prompt_section(PROMPT_SECTION_ID, prompt_section(ctx))
    setup_fn, handler_fn = cli_command(ctx)
    ctx.register_cli_command(CLI_NAME, CLI_HELP, setup_fn, handler_fn, description=CLI_DESCRIPTION)
    for name in COMMAND_NAMES:
        registration = ctx.register_command(
            name,
            command_handler(ctx, name),
            description=COMMAND_DESCRIPTION,
            args_hint=COMMAND_ARGS_HINT,
            busy_policy=COMMAND_BUSY_POLICY,
        )
        if registration is not None:
            break
    for skill_name, skill_path, skill_description in skill_specs():
        ctx.register_skill(skill_name, skill_path, description=skill_description)
