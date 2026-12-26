"""Swarm Board plugin package."""

from __future__ import annotations

from typing import Any

from .hermes.advice import Advice
from .hermes.call_notice import CallNotice
from .hermes.cli import CLI_DESCRIPTION, CLI_HELP, CLI_NAME, cli_command
from .hermes.commands import (
    COMMAND_ARGS_HINT,
    COMMAND_BUSY_POLICY,
    COMMAND_DESCRIPTION,
    COMMAND_NAMES,
    command_handler,
)
from .hermes.hooks import PROMPT_SECTION_ID, DispatchGuard, hook_callbacks, prompt_section
from .hermes.lead_activity import LeadTurnListener
from .hermes.lead_wake import waking_lead
from .hermes.live_actions import LiveActionListener
from .hermes.middleware import register_route_middleware
from .hermes.open_request_notice import LeadTurns
from .hermes.skills import skill_specs
from .hermes.tools import TOOLSET, PendingDirectiveTracker, tool_specs


def register(ctx: Any) -> None:
    """Strictly inert registration: tool descriptors, hook callbacks and lazy handlers only.

    No file, directory, SQLite connection or thread is created here; storage and config are
    resolved on the first tool call or hook event.
    """
    pending_directives = PendingDirectiveTracker()
    guard = DispatchGuard(ctx)
    turns = LeadTurns()
    advice = Advice(ctx)
    for spec in tool_specs(ctx, pending_directives=pending_directives, lead_turns=turns, advice=advice):
        handler = guard.track(spec.handler) if spec.name == "swarm_admin" else spec.handler
        ctx.register_tool(
            name=spec.name,
            toolset=TOOLSET,
            schema=spec.schema,
            handler=waking_lead(ctx, handler) if spec.name == "swarm_post" else handler,
            description=spec.description,
        )
    notice = CallNotice(ctx)
    lead = LeadTurnListener(ctx, turns)
    live = LiveActionListener(ctx)
    for hook_name, callback in hook_callbacks(
        ctx, guard=guard, pending_directives=pending_directives, lead_turns=turns
    ):
        own = live.beside(hook_name, lead.beside(hook_name, callback))
        ctx.register_hook(hook_name, advice.beside(hook_name, notice.beside(hook_name, own)))
    for hook_name, callback in (*lead.own_hooks(), *live.own_hooks()):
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
