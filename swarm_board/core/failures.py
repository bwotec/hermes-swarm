"""Why a Run failed: one word of a closed list, never the text of an error."""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, cast, get_args

FailureKind = Literal["auth", "billing", "limit", "overload", "timeout", "provider", "refusal", "unknown"]

# One word of the host's own list and the end of a limit: all that is kept while a Run is open.
SeenFailure = tuple[str, int | None]

_KINDS: frozenset[str] = frozenset(get_args(FailureKind))

# The words Hermes classifies an API error with. A word outside the table is stored as `unknown`.
_KIND_BY_REASON: dict[str, FailureKind] = {
    "auth": "auth",
    "auth_permanent": "auth",
    "billing": "billing",
    "rate_limit": "limit",
    "upstream_rate_limit": "limit",
    "overloaded": "overload",
    "timeout": "timeout",
    "content_policy_blocked": "refusal",
    "data_policy_denied": "refusal",
    "guardrail_blocked": "refusal",
    "provider_policy_blocked": "refusal",
    "region_blocked": "refusal",
    **dict.fromkeys(
        (
            "context_overflow",
            "format_error",
            "image_corrupt",
            "image_too_large",
            "incomplete_response",
            "invalid_encrypted_content",
            "invalid_response",
            "llama_cpp_grammar_pattern",
            "long_context_tier",
            "model_entitlement",
            "model_not_found",
            "multimodal_tool_content_unsupported",
            "oauth_long_context_beta_forbidden",
            "payload_too_large",
            "reasoning_configuration",
            "reasoning_mandatory",
            "role_alternation",
            "server_error",
            "ssl_cert_verification",
            "thinking_signature",
            "upstream_blocked",
        ),
        "provider",
    ),
}
# What Hermes resumes by itself with `delegation.auto_resume`; billing only when it knows the reset time.
_HOST_RETRIES = frozenset({"rate_limit", "upstream_rate_limit", "timeout", "overloaded", "server_error"})
_MAX_EPOCH = 4_102_444_800  # 2100-01-01


@dataclass(frozen=True, slots=True)
class RunFailure:
    """What is stored about a failed Run. `resets_at` is the end of a limit as the host gave it."""

    kind: FailureKind = "unknown"
    resets_at: int | None = None
    host_retry: bool = False

    def audit_detail(self) -> dict[str, Any]:
        detail: dict[str, Any] = {"failure": self.kind}
        if self.resets_at is not None:
            detail["failure_resets_at"] = self.resets_at
        if self.host_retry:
            detail["host_retry"] = True
        return detail


def _epoch(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return int(value) if 1 <= value <= _MAX_EPOCH else None


def seen_failure(reason: object, resets_at: object = None) -> SeenFailure | None:
    """What may be kept in memory about an open Run, or None when the host gave no reason."""
    if not isinstance(reason, str) or not reason:
        return None
    return (reason if reason in _KIND_BY_REASON else "unknown"), _epoch(resets_at)


def classify_failure(seen: SeenFailure) -> RunFailure:
    """The failure to store. `host_retry` says that the host may resume this kind, not that it is set to."""
    reason, resets_at = seen
    kind = _KIND_BY_REASON.get(reason, "unknown")
    ends = resets_at if kind in ("limit", "billing") else None
    return RunFailure(kind, ends, reason in _HOST_RETRIES or (kind == "billing" and ends is not None))


def stored_failure(detail: Mapping[str, Any]) -> RunFailure:
    """The failure in a `run_stop` audit detail; `unknown` when it has none."""
    kind = detail.get("failure")
    if not isinstance(kind, str) or kind not in _KINDS:
        return RunFailure()
    return RunFailure(
        cast(FailureKind, kind), _epoch(detail.get("failure_resets_at")), detail.get("host_retry") is True
    )
