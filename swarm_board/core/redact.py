"""Structural allowlist audit serialization and plan metadata hashing."""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping
from typing import Any

DEFAULT_AUDIT_JSON_MAX_BYTES = 4096
_TRUNCATED_JSON = '{"_truncated":true}'

_AuditPrimitive = None | bool | int | float | str


def _validate_primitive(value: Any) -> _AuditPrimitive:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Audit detail float values must be finite")
        return value
    raise TypeError(f"Audit detail only accepts primitive values, got {type(value).__name__}")


def plan_audit_summary(plan: Mapping[str, Any]) -> dict[str, int | str]:
    """Return structural hash and counts for a Plan without caller strings or dynamic keys."""
    canonical_bytes = json.dumps(
        plan,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")
    tasks = plan.get("tasks")
    threads = plan.get("threads")
    task_count = len(tasks) if isinstance(tasks, (Mapping, list)) else 0
    if isinstance(threads, list):
        for thread in threads:
            if isinstance(thread, Mapping):
                thread_tasks = thread.get("tasks")
                if isinstance(thread_tasks, list):
                    task_count += len(thread_tasks)
    return {
        "plan_sha256": hashlib.sha256(canonical_bytes).hexdigest(),
        "key_count": len(plan),
        "task_count": task_count,
        "thread_count": len(threads) if isinstance(threads, (list, Mapping)) else 0,
        "byte_size": len(canonical_bytes),
    }


def serialize_audit_detail(
    detail: Mapping[str, Any],
    *,
    max_bytes: int = DEFAULT_AUDIT_JSON_MAX_BYTES,
) -> str:
    """Serialize a structural-only audit mapping as compact UTF-8 JSON within max_bytes."""
    if not isinstance(detail, Mapping):
        raise TypeError("Audit detail must be a mapping")
    clean: dict[str, _AuditPrimitive | list[_AuditPrimitive]] = {}
    for key, value in detail.items():
        if not isinstance(key, str):
            raise TypeError(f"Audit detail keys must be strings, got {type(key).__name__}")
        if isinstance(value, (list, tuple)):
            clean[key] = [_validate_primitive(item) for item in value]
        else:
            clean[key] = _validate_primitive(value)

    serialized = json.dumps(
        clean,
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
        sort_keys=True,
    )
    if len(serialized.encode("utf-8")) > max_bytes:
        return _TRUNCATED_JSON
    return serialized
