"""Decisions: what a Lead asks the operator, the Answers, and how both are validated (ADR 0010)."""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from typing import Any, Literal, cast

from .models import ConflictError, NoSuchPostError, NotFoundError, ValidationError, post_label

DecisionStatus = Literal["open", "answered", "withdrawn"]
AnswerResult = Literal[
    "answered", "requested", "already_answered", "already_requested", "withdrawn", "changed", "not_found"
]
CheckResult = Literal["holds", "changed", "withdrawn"]
ContextWish = Literal["question", "explain", "today", "compare", "video", "options"]
GuardKind = Literal["install", "agents_md", "config", "external", "other"]
EvidenceKind = Literal["link", "post"]

OPTION_KEYS: tuple[str, ...] = ("A", "B", "C", "D", "E")
OTHER_CHOICE = "other"
DISCARD_CHOICE = "discard"  # the operator closes the question and takes none of its options
CONTEXT_CHOICE = "context"
CHECK_CHOICE = "check"
QUESTION_WISH: ContextWish = "question"  # the text is a question, so there must be one
OPTIONS_WISH: ContextWish = "options"  # the operator refuses every option and wants other ones
# What a request for context can ask for, in the order it is shown, and what its Board post calls each.
CONTEXT_WISHES: dict[ContextWish, str] = {
    QUESTION_WISH: "question",
    "explain": "simpler explanation",
    "today": "picture of today",
    "compare": "comparison",
    "video": "video",
    OPTIONS_WISH: "other options",
}
GUARD_KINDS: tuple[str, ...] = ("install", "agents_md", "config", "external", "other")

MAX_TITLE_CHARS = 120
MAX_SUBJECT_CHARS = 24
MAX_SUMMARY_CHARS = 600
MAX_WHY_CHARS = 400
MIN_OPTIONS = 2
MAX_LABEL_CHARS = 80
MAX_CONSEQUENCE_CHARS = 300
MAX_BLOCKS_CHARS = 200
MAX_GUARD_NOTE_CHARS = 200
MAX_DETAILS_BYTES = 64 * 1024
MAX_EVIDENCE = 4
MAX_CAPTION_CHARS = 120
MAX_LINK_CHARS = 2048
MAX_NOTE_CHARS = 4_000  # of the operator: an answer, a discard or a request for context
MAX_REASON_CHARS = 200
MAX_CHECK_CHARS = 200
MAX_NAMED_DECISIONS = 10  # in one line for the Lead
MAX_BATCH_KEY_CHARS = 100
MAX_OPEN_DECISIONS = 50
MAX_SEND_ITEMS = 50
MAX_IMAGES = 4
MAX_IMAGE_BYTES = 1024 * 1024
MAX_SWARM_IMAGE_BYTES = 20 * 1024 * 1024

SWARM_CLOSED_REASON = "Swarm closed"

_MAX_SQLITE_INT = 2**63 - 1
_LINK_RE = re.compile(r"https://[^\s/?#]+\S*")
_FIELDS = (
    "title",
    "summary",
    "recommendation",
    "options",
    "details",
    "evidence",
    "guard",
    "blocks",
    "subject",
    "images",
)
# What sorts the open Decisions for the operator and changes nothing they are asked.
_CLASSIFYING_FIELDS = frozenset(("subject", "blocks"))
_IMAGE_TYPES = (
    ("image/png", re.compile(rb"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")),
    ("image/jpeg", re.compile(rb"\xff\xd8\xff")),
    ("image/webp", re.compile(rb"RIFF.{4}WEBPVP8[ LX]", re.DOTALL)),
)


@dataclass(frozen=True, slots=True)
class DecisionOption:
    key: str
    label: str
    consequence: str


@dataclass(frozen=True, slots=True)
class Recommendation:
    option: str
    why: str


@dataclass(frozen=True, slots=True)
class Evidence:
    """A link (`ref` is its URL) or a Board post (`ref` is its seq)."""

    kind: EvidenceKind
    ref: str | int
    caption: str


@dataclass(frozen=True, slots=True)
class Guard:
    """Marks a choice that still meets Hermes' own approval prompt when the Lead acts on it."""

    kind: GuardKind
    note: str


@dataclass(frozen=True, slots=True)
class DecisionAnswer:
    choice: str
    followed_recommendation: bool
    note: str | None


@dataclass(frozen=True, slots=True)
class ContextRequest:
    """What the operator asked about revision `rev` before answering.

    It waits for the Lead while the Decision is open at that revision. A later revision ends it: the
    wishes and the note are gone, and what is left says that the Decision was revised after a request.
    `earlier` has the keys of the requests this one replaced, so a late retry of one of them stays a retry.
    """

    batch: str
    rev: int
    seq: int
    asked_at: int
    wants: tuple[ContextWish, ...]
    note: str | None
    earlier: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class DecisionCheck:
    """The operator's last request to check whether a Decision still holds, and what the Lead recorded.

    It waits for the Lead while it has no `result` and the Decision is open at revision `rev`; `result` is
    about `rev` too, and `note` is its one sentence. An ordinary revision ends a check that waits, which then
    keeps its old `rev` and no result. `earlier` has the keys of the requests before it, as in ContextRequest.
    """

    batch: str
    rev: int
    seq: int
    asked_at: int
    result: CheckResult | None = None
    note: str | None = None
    checked_at: int | None = None
    earlier: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class DecisionImage:
    """Image `k` of a Decision, without its bytes (see `load_image`)."""

    k: int
    caption: str


@dataclass(frozen=True, slots=True)
class ImageFile:
    """The bytes of one image, with the type its content shows."""

    mime: str
    caption: str
    data: bytes


@dataclass(frozen=True, slots=True)
class DecisionBody:
    """The validated fields a Lead writes. Empty `images` means that none were given.

    `blocks` has one item per line: a Decision, issue or piece of work that waits for the answer.
    """

    title: str
    summary: str
    recommendation: Recommendation
    options: tuple[DecisionOption, ...]
    evidence: tuple[Evidence, ...]
    guard: Guard | None
    blocks: str | None
    subject: str | None
    details: str | None
    images: tuple[ImageFile, ...]


@dataclass(frozen=True, slots=True)
class DecisionRecord:
    """Persisted Decision row, without its details text (see `load_body`) or the bytes of its images."""

    swarm_id: str
    n: int
    ask_seq: int
    status: DecisionStatus
    rev: int
    title: str
    summary: str
    recommendation: Recommendation
    options: tuple[DecisionOption, ...]
    evidence: tuple[Evidence, ...]
    images: tuple[DecisionImage, ...]
    guard: Guard | None
    blocks: str | None
    subject: str | None
    has_details: bool
    answer: DecisionAnswer | None
    answer_seq: int | None
    answered_at: int | None
    withdrawn_at: int | None
    withdraw_reason: str | None
    context: ContextRequest | None
    check: DecisionCheck | None
    created_at: int
    updated_at: int


@dataclass(frozen=True, slots=True)
class AnswerItem:
    """The operator's choice for revision `rev` of Decision `n`."""

    n: int
    rev: int
    choice: str
    note: str | None = None


@dataclass(frozen=True, slots=True)
class ContextItem:
    """What the operator misses in revision `rev` of Decision `n`: wishes, a note, or both."""

    n: int
    rev: int
    wants: tuple[ContextWish, ...] = ()
    note: str | None = None


@dataclass(frozen=True, slots=True)
class CheckItem:
    """Revision `rev` of Decision `n`, which the operator wants checked."""

    n: int
    rev: int


@dataclass(frozen=True, slots=True)
class AnswerOutcome:
    n: int
    result: AnswerResult


@dataclass(frozen=True, slots=True)
class AnswerBatch:
    """Outcome of one Send. `answer_seq` is None when no item was answered."""

    batch: str
    answer_seq: int | None
    outcomes: tuple[AnswerOutcome, ...]
    replayed: bool


def _text(value: Any, field: str, limit: int) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f"{field} must be a non-empty string")
    clean = value.strip()
    if len(clean) > limit:
        raise ValidationError(f"{field} exceeds {limit} characters ({len(clean)})")
    _utf8_len(clean, field)
    return clean


def _optional_text(value: Any, field: str, limit: int) -> str | None:
    if value is None or (isinstance(value, str) and not value.strip()):
        return None
    return _text(value, field, limit)


def _one_line(value: str, field: str) -> str:
    if len(value.splitlines()) > 1:
        raise ValidationError(f"{field} must be one line")
    return value


def _utf8_len(value: str, field: str) -> int:
    try:
        return len(value.encode("utf-8"))
    except UnicodeEncodeError as exc:
        raise ValidationError(f"{field} is not valid UTF-8 text") from exc


def _post_number(value: Any, field: str) -> int:
    if type(value) is not int:
        raise NoSuchPostError(f"{field} must be a positive integer")
    if value > _MAX_SQLITE_INT:
        raise NoSuchPostError(f"{field}: {post_label(value)}")
    if value < 1:
        raise NoSuchPostError(f"{field}: {post_label(value)} is not a post on this Board")
    return value


def _positive_int(value: Any, field: str) -> int:
    if type(value) is not int or not 1 <= value <= _MAX_SQLITE_INT:
        raise ValidationError(f"{field} must be a positive integer")
    return value


def require_number(n: int) -> int:
    return _positive_int(n, "n")


def _object(value: Any, field: str, keys: Sequence[str]) -> Mapping[str, Any]:
    """Return a mapping that holds only `keys`; `field` is empty for the Decision itself."""
    if not isinstance(value, Mapping):
        raise ValidationError(f"{field or 'decision'} must be an object")
    for key in value:
        if key not in keys:
            path = f"{field}.{key}" if field else str(key)
            raise ValidationError(f"Unknown key {path}; allowed: {', '.join(keys)}")
    return value


def _items(value: Any, field: str, minimum: int, maximum: int) -> Sequence[Any]:
    if not isinstance(value, (list, tuple)) or not minimum <= len(value) <= maximum:
        raise ValidationError(f"{field} must be a list of {minimum} to {maximum} items")
    return value


def _option(value: Any, index: int) -> DecisionOption:
    field = f"options[{index}]"
    raw = _object(value, field, ("key", "label", "consequence"))
    if raw.get("key") != OPTION_KEYS[index]:
        raise ValidationError(f"{field}.key must be {OPTION_KEYS[index]!r}: keys run A to E in order")
    return DecisionOption(
        key=OPTION_KEYS[index],
        label=_text(raw.get("label"), f"{field}.label", MAX_LABEL_CHARS),
        consequence=_text(raw.get("consequence"), f"{field}.consequence", MAX_CONSEQUENCE_CHARS),
    )


def _recommendation(value: Any, options: Sequence[DecisionOption]) -> Recommendation:
    raw = _object(value, "recommendation", ("option", "why"))
    keys = [option.key for option in options]
    if raw.get("option") not in keys:
        raise ValidationError(f"recommendation.option must name one of the options: {', '.join(keys)}")
    return Recommendation(
        option=str(raw["option"]), why=_text(raw.get("why"), "recommendation.why", MAX_WHY_CHARS)
    )


def _evidence(value: Any, index: int) -> Evidence:
    field = f"evidence[{index}]"
    raw = _object(value, field, ("kind", "ref", "caption"))
    kind = raw.get("kind")
    ref: str | int
    if kind == "link":
        ref = _text(raw.get("ref"), f"{field}.ref", MAX_LINK_CHARS)
        if not _LINK_RE.fullmatch(ref):
            raise ValidationError(f"{field}.ref must be an https:// link")
    elif kind == "post":
        ref = _post_number(raw.get("ref"), f"{field}.ref")
    else:
        raise ValidationError(f"{field}.kind must be 'link' or 'post'")
    caption = _optional_text(raw.get("caption"), f"{field}.caption", MAX_CAPTION_CHARS)
    return Evidence(kind=cast(EvidenceKind, kind), ref=ref, caption=caption or "")


def _guard(value: Any) -> Guard | None:
    if value is None:
        return None
    raw = _object(value, "guard", ("kind", "note"))
    kind = raw.get("kind")
    if kind not in GUARD_KINDS:
        raise ValidationError(f"guard.kind must be one of: {', '.join(GUARD_KINDS)}")
    note = _optional_text(raw.get("note"), "guard.note", MAX_GUARD_NOTE_CHARS)
    return Guard(kind=cast(GuardKind, kind), note=note or "")


def _blocks(value: Any) -> str | None:
    """A sentence as it was given, or a list as one item per line. An empty list blocks nothing."""
    if isinstance(value, (list, tuple)):
        items = [(f"blocks[{index}]", item) for index, item in enumerate(value)]
        value = "\n".join(_one_line(_text(item, field, MAX_BLOCKS_CHARS), field) for field, item in items)
    return _optional_text(value, "blocks", MAX_BLOCKS_CHARS)


def _subject(value: Any) -> str | None:
    subject = _optional_text(value, "subject", MAX_SUBJECT_CHARS)
    return _one_line(subject, "subject") if subject is not None else None


def _details(value: Any) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValidationError("details must be a string")
    size = _utf8_len(value, "details")
    if size > MAX_DETAILS_BYTES:
        raise ValidationError(f"details exceeds {MAX_DETAILS_BYTES} UTF-8 bytes ({size})")
    return value if value.strip() else None


def validate_image(value: Any, field: str) -> ImageFile:
    """Check the bytes and the caption of one image, given as `field`; its content says its type."""
    raw = _object(value, field, ("data", "caption"))
    data = raw.get("data")
    if not isinstance(data, bytes):
        raise ValidationError(f"{field}.data must be bytes")
    if len(data) > MAX_IMAGE_BYTES:
        raise ValidationError(f"{field}.data exceeds {MAX_IMAGE_BYTES} bytes ({len(data)})")
    mime = next((mime for mime, signature in _IMAGE_TYPES if signature.match(data)), None)
    if mime is None:
        raise ValidationError(f"{field} must be a PNG, JPEG or WebP image; its content is none of them")
    return ImageFile(
        mime=mime, caption=_text(raw.get("caption"), f"{field}.caption", MAX_CAPTION_CHARS), data=data
    )


def validate_decision(fields: Mapping[str, Any]) -> DecisionBody:
    """Validate every field a Lead writes; an optional field may be absent or None."""
    raw = _object(fields, "", _FIELDS)
    title = _one_line(_text(raw.get("title"), "title", MAX_TITLE_CHARS), "title")
    options = tuple(
        _option(value, index)
        for index, value in enumerate(_items(raw.get("options"), "options", MIN_OPTIONS, len(OPTION_KEYS)))
    )
    evidence = raw.get("evidence")
    images = raw.get("images")
    return DecisionBody(
        title=title,
        summary=_text(raw.get("summary"), "summary", MAX_SUMMARY_CHARS),
        recommendation=_recommendation(raw.get("recommendation"), options),
        options=options,
        evidence=tuple(
            _evidence(value, index)
            for index, value in enumerate(
                _items(() if evidence is None else evidence, "evidence", 0, MAX_EVIDENCE)
            )
        ),
        guard=_guard(raw.get("guard")),
        blocks=_blocks(raw.get("blocks")),
        subject=_subject(raw.get("subject")),
        details=_details(raw.get("details")),
        images=tuple(
            validate_image(value, f"images[{index}]")
            for index, value in enumerate(_items(() if images is None else images, "images", 0, MAX_IMAGES))
        ),
    )


def merge_decision(body_json: str, details: str | None, fields: Mapping[str, Any]) -> DecisionBody:
    """Validate a stored Decision with `fields` written over it, each named field replaced whole."""
    changes = _object(fields, "", _FIELDS)
    if not changes:
        raise ValidationError("a revision must name at least one field")
    return validate_decision({**json.loads(body_json), "details": details, **changes})


def is_classification(fields: Mapping[str, Any]) -> bool:
    """Whether a revision only sorts the Decision, so the question the operator saw stays the same."""
    return bool(fields) and fields.keys() <= _CLASSIFYING_FIELDS


def validate_withdraw_reason(reason: str) -> str:
    return _text(reason, "reason", MAX_REASON_CHARS)


def validate_check_note(note: str) -> str:
    return _text(note, "check", MAX_CHECK_CHARS)


def _answer_item(item: Any, index: int) -> AnswerItem:
    field = f"items[{index}]"
    if not isinstance(item, AnswerItem):
        raise ValidationError(f"{field} must be an AnswerItem")
    if item.choice not in (*OPTION_KEYS, OTHER_CHOICE, DISCARD_CHOICE):
        raise ValidationError(f"{field}.choice must be one of A to E, {OTHER_CHOICE!r} or {DISCARD_CHOICE!r}")
    note = _optional_text(item.note, f"{field}.note", MAX_NOTE_CHARS)
    if item.choice == OTHER_CHOICE and note is None:
        raise ValidationError(f"{field}.note is required when choice is {OTHER_CHOICE!r}")
    return AnswerItem(
        n=_positive_int(item.n, f"{field}.n"),
        rev=_positive_int(item.rev, f"{field}.rev"),
        choice=item.choice,
        note=note,
    )


def _refuse_repeats(items: Sequence[AnswerItem | CheckItem]) -> None:
    seen: set[int] = set()
    for index, item in enumerate(items):
        if item.n in seen:
            raise ValidationError(f"items[{index}].n repeats D{item.n}")
        seen.add(item.n)


def validate_answers(batch: str, items: Sequence[AnswerItem]) -> tuple[AnswerItem, ...]:
    """Validate one Send; anything malformed refuses it whole."""
    _text(batch, "batch", MAX_BATCH_KEY_CHARS)
    clean = tuple(
        _answer_item(item, index) for index, item in enumerate(_items(items, "items", 1, MAX_SEND_ITEMS))
    )
    _refuse_repeats(clean)
    if len(clean) > 1 and any(item.choice == DISCARD_CHOICE for item in clean):
        raise ValidationError("A discard must be the only item of its Send")
    return clean


def validate_context(batch: str, item: ContextItem) -> ContextItem:
    _text(batch, "batch", MAX_BATCH_KEY_CHARS)
    wants = _items(() if item.wants is None else item.wants, "wants", 0, len(CONTEXT_WISHES))
    if any(wish not in tuple(CONTEXT_WISHES) for wish in wants) or len(set(wants)) != len(wants):
        raise ValidationError(f"wants must name each of {', '.join(CONTEXT_WISHES)} at most once")
    note = _optional_text(item.note, "note", MAX_NOTE_CHARS)
    if not wants and note is None:
        raise ValidationError("a request for context needs wants or note")
    if QUESTION_WISH in wants and note is None:
        raise ValidationError("a question needs a note")
    return ContextItem(
        n=_positive_int(item.n, "n"),
        rev=_positive_int(item.rev, "rev"),
        wants=tuple(wish for wish in CONTEXT_WISHES if wish in wants),
        note=note,
    )


def _check_item(item: Any, index: int) -> CheckItem:
    field = f"items[{index}]"
    if not isinstance(item, CheckItem):
        raise ValidationError(f"{field} must be a CheckItem")
    return CheckItem(n=_positive_int(item.n, f"{field}.n"), rev=_positive_int(item.rev, f"{field}.rev"))


def validate_checks(batch: str, items: Sequence[CheckItem]) -> tuple[CheckItem, ...]:
    """Validate one request for a check; anything malformed refuses it whole."""
    _text(batch, "batch", MAX_BATCH_KEY_CHARS)
    clean = tuple(
        _check_item(item, index) for index, item in enumerate(_items(items, "items", 1, MAX_SEND_ITEMS))
    )
    _refuse_repeats(clean)
    return clean


def match_answer(record: DecisionRecord | None, item: AnswerItem | ContextItem | CheckItem) -> AnswerResult:
    """`answered` when the item can still answer the Decision; otherwise why it is skipped."""
    if record is None:
        return "not_found"
    if record.status == "answered":
        return "already_answered"
    if record.status == "withdrawn":
        return "withdrawn"
    return "answered" if record.rev == item.rev else "changed"


def is_being_checked(record: DecisionRecord) -> bool:
    """Whether the open revision waits for the Lead's check."""
    check = record.check
    return record.status == "open" and check is not None and check.result is None and check.rev == record.rev


def match_check(record: DecisionRecord | None, item: CheckItem) -> AnswerResult:
    """`requested` when the Decision can be checked; otherwise why it is skipped."""
    result = match_answer(record, item)
    if record is None or result != "answered":
        return result
    return "already_requested" if is_being_checked(record) else "requested"


def make_answer(record: DecisionRecord, item: AnswerItem) -> DecisionAnswer:
    """Refuse a choice the Decision does not offer; `other` and `discard` are always offered."""
    keys = [option.key for option in record.options]
    if item.choice not in (*keys, OTHER_CHOICE, DISCARD_CHOICE):
        raise ValidationError(f"D{record.n} has no option {item.choice!r}: choose {', '.join(keys)} or other")
    return DecisionAnswer(
        choice=item.choice,
        followed_recommendation=item.choice == record.recommendation.option,
        note=item.note,
    )


def name_decisions(
    numbers: Sequence[int], discarded: Sequence[int] = (), limit: int = MAX_NAMED_DECISIONS
) -> str:
    """`D3, D5 (discarded)`: at most `limit` of them, then how many more."""
    shown = ", ".join(f"D{n} (discarded)" if n in discarded else f"D{n}" for n in numbers[:limit])
    hidden = len(numbers) - limit
    return f"{shown} (+{hidden} more)" if hidden > 0 else shown


def check_text(numbers: Sequence[int]) -> str:
    ask = "do they still hold?" if len(numbers) > 1 else "does it still hold?"
    return f"[check] {name_decisions(numbers)}: {ask}"


def ask_text(n: int, body: DecisionBody) -> str:
    return f"[decision] D{n} · {body.title} (recommended: {body.recommendation.option})"


def answer_text(answers: Sequence[tuple[int, DecisionAnswer]]) -> str:
    """One line for the whole Send. A note shows only as `(note)`: its text stays in the row."""
    parts = [
        f"D{n} {'discarded' if answer.choice == DISCARD_CHOICE else f'→ {answer.choice}'}"
        f"{' (recommended)' if answer.followed_recommendation else ''}"
        f"{' (note)' if answer.note is not None else ''}"
        for n, answer in answers
    ]
    return f"[answer] {' · '.join(parts)}"


def dump_body(body: DecisionBody) -> str:
    """Serialize every field but the details and the images, which are stored apart."""
    fields = asdict(replace(body, images=()))
    del fields["details"], fields["images"]
    if body.subject is None:
        del fields["subject"]  # a build that does not know subjects can then still revise the row
    return _dump(fields)


def context_text(n: int, item: ContextItem) -> str:
    """The Board post of one request. The note shows only as `(note)`, because Members read the Board."""
    wishes = ", ".join(CONTEXT_WISHES[wish] for wish in item.wants)
    return f"[context] D{n}: {' '.join(filter(None, (wishes, '(note)' if item.note is not None else '')))}"


def dump_context(request: ContextRequest) -> str:
    return _dump(asdict(request))


def dump_requests(context: ContextRequest | None, check: DecisionCheck | None) -> str | None:
    """What the operator asked about a Decision that is not answered, for its `batch_key`.

    The rows of schema 6 hold it there because a build that knows no requests carries that column along when
    it revises, and overwrites it when it answers; it refuses to revise an unknown field. A build that knows
    requests but no checks reads one request for context, whose `earlier` it copies whole. So the check is an
    object in that list, beside the keys. Without a request for context an empty one carries it: at the
    revision being checked while the check waits, so that build too counts it as the Lead's turn, else at 0.
    """
    if check is None:
        return dump_context(context) if context is not None else None
    carrier = context or ContextRequest(
        batch="",
        rev=check.rev if check.result is None else 0,
        seq=check.seq,
        asked_at=check.asked_at,
        wants=(),
        note=None,
    )
    return _dump({**asdict(carrier), "earlier": [*carrier.earlier, asdict(check)]})


def _dump(fields: dict[str, Any]) -> str:
    return json.dumps(fields, ensure_ascii=False, separators=(",", ":"))


def dump_answer(answer: DecisionAnswer) -> str:
    return _dump(asdict(answer))


_COLUMNS = (
    "swarm_id, n, ask_seq, status, rev, body_json, details_md IS NOT NULL AS has_details, answer_json, "
    "answer_seq, batch_key, answered_at, withdrawn_at, withdraw_reason, created_at, updated_at, "
    "(SELECT json_group_array(json_object('k', i.k, 'caption', i.caption)) FROM decision_images i "
    "WHERE i.swarm_id = decisions.swarm_id AND i.n = decisions.n) AS images_json"
)


def _parse_requests(stored: str | None) -> tuple[ContextRequest | None, DecisionCheck | None]:
    """Read back what `dump_requests` wrote, or what an older build made of it."""
    if stored is None:
        return None, None
    raw = json.loads(stored)
    keys = tuple(entry for entry in raw["earlier"] if isinstance(entry, str) and entry)
    context = ContextRequest(**{**raw, "wants": tuple(raw["wants"]), "earlier": keys})
    checks = [entry for entry in raw["earlier"] if isinstance(entry, dict)]
    check = DecisionCheck(**{**checks[0], "earlier": tuple(checks[0]["earlier"])}) if checks else None
    return (context if context.batch else None), check


def _current_context(context: ContextRequest | None, status: str, rev: int) -> ContextRequest | None:
    if context is None or status != "open":
        return None
    return context if context.rev == rev else past_request(context)


def _current_check(check: DecisionCheck | None, status: str, rev: int) -> DecisionCheck | None:
    """The check as far as it still says something: a result ends with the revision it is about."""
    if check is None:
        return None
    if status == "open":
        return check if check.result is None or check.rev == rev else None
    return check if status == "withdrawn" and check.result == "withdrawn" else None


def past_request(request: ContextRequest) -> ContextRequest:
    """What stays of a request once the Lead revised the Decision."""
    return replace(request, wants=(), note=None)


def load_requests(
    conn: sqlite3.Connection, swarm_id: str, n: int
) -> tuple[ContextRequest | None, DecisionCheck | None]:
    """What a Decision that is not answered holds, whatever its revision: a write must not lose the keys."""
    row = conn.execute(
        "SELECT batch_key FROM decisions WHERE swarm_id = ? AND n = ? AND status != 'answered'", (swarm_id, n)
    ).fetchone()
    return _parse_requests(row["batch_key"] if row is not None else None)


def _parse_decision(row: sqlite3.Row) -> DecisionRecord:
    body = json.loads(row["body_json"])
    guard = body["guard"]
    status, rev = row["status"], row["rev"]
    context, check = _parse_requests(row["batch_key"]) if status != "answered" else (None, None)
    return DecisionRecord(
        swarm_id=row["swarm_id"],
        n=row["n"],
        ask_seq=row["ask_seq"],
        status=status,
        rev=rev,
        title=body["title"],
        summary=body["summary"],
        recommendation=Recommendation(**body["recommendation"]),
        options=tuple(DecisionOption(**option) for option in body["options"]),
        evidence=tuple(Evidence(**item) for item in body["evidence"]),
        images=tuple(
            DecisionImage(**item)
            for item in sorted(json.loads(row["images_json"]), key=lambda i: int(i["k"]))
        ),
        guard=Guard(**guard) if guard is not None else None,
        blocks=body["blocks"],
        subject=body.get("subject"),
        has_details=bool(row["has_details"]),
        answer=DecisionAnswer(**json.loads(row["answer_json"])) if row["answer_json"] is not None else None,
        answer_seq=row["answer_seq"],
        answered_at=row["answered_at"],
        withdrawn_at=row["withdrawn_at"],
        withdraw_reason=row["withdraw_reason"],
        context=_current_context(context, status, rev),
        check=_current_check(check, status, rev),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def load_decisions(conn: sqlite3.Connection, swarm_id: str) -> tuple[DecisionRecord, ...]:
    """Read every Decision of a Swarm in the order it was asked, without details text."""
    rows = conn.execute(f"SELECT {_COLUMNS} FROM decisions WHERE swarm_id = ? ORDER BY n ASC", (swarm_id,))
    return tuple(_parse_decision(row) for row in rows.fetchall())


def load_decision(conn: sqlite3.Connection, swarm_id: str, n: int) -> DecisionRecord:
    row = conn.execute(
        f"SELECT {_COLUMNS} FROM decisions WHERE swarm_id = ? AND n = ?", (swarm_id, n)
    ).fetchone()
    if row is None:
        raise NotFoundError(f"Decision D{n} not found in Swarm {swarm_id!r}")
    return _parse_decision(row)


def load_body(conn: sqlite3.Connection, swarm_id: str, n: int) -> tuple[str, str | None]:
    """Read the stored fields and the details text of one Decision."""
    row = conn.execute(
        "SELECT body_json, details_md FROM decisions WHERE swarm_id = ? AND n = ?", (swarm_id, n)
    ).fetchone()
    if row is None:
        raise NotFoundError(f"Decision D{n} not found in Swarm {swarm_id!r}")
    return row["body_json"], row["details_md"]


def load_image(conn: sqlite3.Connection, swarm_id: str, n: int, k: int) -> ImageFile:
    """Read image `k` of one Decision, and never one of another."""
    row = conn.execute(
        "SELECT mime, caption, bytes FROM decision_images WHERE swarm_id = ? AND n = ? AND k = ?",
        (swarm_id, n, k),
    ).fetchone()
    if row is None:
        raise NotFoundError(f"Decision D{n} has no image {k}")
    return ImageFile(mime=row["mime"], caption=row["caption"], data=row["bytes"])


def store_images(conn: sqlite3.Connection, swarm_id: str, n: int, images: Sequence[ImageFile]) -> None:
    """Replace the images of Decision `n` in the caller's transaction, within what one Swarm may hold."""
    conn.execute("DELETE FROM decision_images WHERE swarm_id = ? AND n = ?", (swarm_id, n))
    held = conn.execute(
        "SELECT COALESCE(SUM(length(bytes)), 0) FROM decision_images WHERE swarm_id = ?", (swarm_id,)
    ).fetchone()[0]
    if held + sum(len(image.data) for image in images) > MAX_SWARM_IMAGE_BYTES:
        raise ConflictError(
            f"The images of this Swarm would exceed {MAX_SWARM_IMAGE_BYTES // 1024**2} MiB "
            f"({held} bytes are stored in its other Decisions)",
            step="Give smaller images, or leave images out.",
        )
    conn.executemany(
        "INSERT INTO decision_images (swarm_id, n, k, mime, caption, bytes) VALUES (?, ?, ?, ?, ?, ?)",
        [(swarm_id, n, k, image.mime, image.caption, image.data) for k, image in enumerate(images, start=1)],
    )


def load_replay(
    conn: sqlite3.Connection,
    swarm_id: str,
    batch: str,
    records: Mapping[int, DecisionRecord],
    items: Sequence[AnswerItem],
) -> AnswerBatch | None:
    """Rebuild the outcome of a Send that is already stored, or None when `batch` is new."""
    rows = conn.execute(
        "SELECT n, answer_seq FROM decisions WHERE swarm_id = ? AND batch_key = ? AND status = 'answered'",
        (swarm_id, batch),
    ).fetchall()
    if not rows:
        return None
    stored = {int(row["n"]) for row in rows}
    outcomes: list[AnswerOutcome] = []
    for item in items:
        result = match_answer(records.get(item.n), item)
        if item.n in stored:
            result = "answered"
        elif result == "answered":
            # The stored Send did not carry this item, and a used key writes nothing more.
            result = "changed"
        outcomes.append(AnswerOutcome(item.n, result))
    return AnswerBatch(batch, int(rows[0]["answer_seq"]), tuple(outcomes), replayed=True)


@dataclass(frozen=True, slots=True)
class WaitingDecision:
    """An open Decision whose revision waits for the Lead: for its context, for its check, or for both."""

    n: int
    context: ContextRequest | None
    check: DecisionCheck | None


def load_waiting_decisions(conn: sqlite3.Connection, swarm_id: str) -> tuple[WaitingDecision, ...]:
    rows = conn.execute(
        "SELECT n, rev, batch_key FROM decisions WHERE swarm_id = ? AND status = 'open' "
        "AND batch_key IS NOT NULL ORDER BY n",
        (swarm_id,),
    )
    waiting: list[WaitingDecision] = []
    for row in rows:
        context, check = _parse_requests(row["batch_key"])
        if context is not None and context.rev != row["rev"]:
            context = None
        if check is not None and (check.result is not None or check.rev != row["rev"]):
            check = None
        if context is not None or check is not None:
            waiting.append(WaitingDecision(int(row["n"]), context, check))
    return tuple(waiting)


def is_stored_request(conn: sqlite3.Connection, swarm_id: str, n: int, batch: str) -> bool:
    """Whether Decision `n` already took the request `batch`, replaced, revised or withdrawn since or not."""
    context, _ = load_requests(conn, swarm_id, n)
    return context is not None and batch in (context.batch, *context.earlier)


def is_stored_check(conn: sqlite3.Connection, swarm_id: str, n: int, batch: str) -> bool:
    """The same for the request `batch` to check it."""
    _, check = load_requests(conn, swarm_id, n)
    return check is not None and batch in (check.batch, *check.earlier)


def load_answers_after(conn: sqlite3.Connection, swarm_id: str, seq: int) -> tuple[tuple[int, str], ...]:
    """The number and the choice of each Decision whose answer post lies past `seq`."""
    rows = conn.execute(
        "SELECT n, answer_json FROM decisions WHERE swarm_id = ? AND answer_seq > ? ORDER BY n",
        (swarm_id, seq),
    )
    return tuple((int(row["n"]), str(json.loads(row["answer_json"])["choice"])) for row in rows)


def count_open_decisions(conn: sqlite3.Connection, swarm_id: str) -> int:
    row = conn.execute(
        "SELECT COUNT(*) FROM decisions WHERE swarm_id = ? AND status = 'open'", (swarm_id,)
    ).fetchone()
    return int(row[0])
