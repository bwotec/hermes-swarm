"""The embedded skills Hermes serves as ``swarm-board:<name>`` (read-only, never copied)."""

from __future__ import annotations

from pathlib import Path

# The repository's skills/ folder; building the paths touches no disk.
SKILLS_DIR = Path(__file__).parent.parent.parent / "skills"

# (name, description): each description is the one in that SKILL.md's frontmatter.
SKILLS: tuple[tuple[str, str], ...] = (
    (
        "coordinator",
        "Lead a Swarm: plan Waves, dispatch Members through delegate_task, resume them with continue, "
        "close with [done].",
    ),
    (
        "worker",
        "Work as a Swarm Member: claim your slot, post [checkpoint] and [done] with #seq refs, "
        "then end your turn.",
    ),
    (
        "verifier",
        "Verify Swarm Members' work independently and post concrete defects to each author "
        "with #seq evidence.",
    ),
)


def skill_specs() -> tuple[tuple[str, Path, str], ...]:
    """``(name, SKILL.md path, description)`` for ``ctx.register_skill``."""
    return tuple((name, SKILLS_DIR / name / "SKILL.md", description) for name, description in SKILLS)
