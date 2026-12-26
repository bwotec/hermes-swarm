"""The last reads of a store (pure stdlib).

A whole answer is good for as long as no write reached the store after it. After a write, what was derived of
one Swarm is good for as long as the store has the same rows of it.

Only what comes from the store alone is kept. What also depends on the clock, on a setting or on another file
is computed for each answer, from the kept value. Requests share that value: it is only read, never changed.
"""

from __future__ import annotations

import threading
from collections import OrderedDict
from collections.abc import Mapping
from dataclasses import dataclass, replace
from functools import partial
from typing import Any, TypeVar, cast

from .db import StoreStamp, SwarmDB
from .swarm_rows import Mark, SwarmRows

T = TypeVar("T")


# How many Swarms are kept with their rows: those that a pane has open.
_OPEN_SWARMS = 4


@dataclass(frozen=True, slots=True)
class KeptSwarm:
    """What was derived of one Swarm, and the rows that it came from."""

    own_row: tuple[Any, ...]  # in the table of the Swarms
    marks: Mapping[str, Mark]
    snapshot: Any
    rows: SwarmRows | None  # for a Swarm that a pane has open: its snapshot has all that a pane shows
    round_id: str | None


def _without_rows(entry: KeptSwarm) -> KeptSwarm:
    """What the list needs of a Swarm that no pane has open any more; its snapshot holds parsed rows too."""
    short = replace(entry.snapshot, audit_events=(), thread_events=(), pictures=())
    return replace(entry, snapshot=short, rows=None)


class KeptSwarms:
    """At most `limit` Swarms, the least recently used one leaves first."""

    def __init__(self, limit: int) -> None:
        self._limit = limit
        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple[str, str], KeptSwarm] = OrderedDict()

    def find(self, db: SwarmDB, swarm_id: str) -> KeptSwarm | None:
        with self._lock:
            return self._entries.get((str(db.path), swarm_id))

    def keep(self, db: SwarmDB, swarm_id: str, found: KeptSwarm, *, is_opened: bool) -> None:
        """`is_opened` says that a pane asked for this Swarm alone. Of those the last few keep their rows."""
        key = (str(db.path), swarm_id)
        with self._lock:
            is_new = key not in self._entries
            self._entries[key] = found
            if is_opened or is_new:
                self._entries.move_to_end(key)
            opened = [one for one, entry in self._entries.items() if entry.rows is not None]
            for old in opened[:-_OPEN_SWARMS]:
                self._entries[old] = _without_rows(self._entries[old])
            while len(self._entries) > self._limit:
                self._entries.popitem(last=False)


class KeptReads:
    """At most `limit` values, the least recently used one leaves first.

    A `load` names its value: the function that reads it, and every argument but the connection. So that
    function takes all that its value depends on as arguments, and another argument is another value.
    """

    def __init__(self, limit: int, swarms: int = 0) -> None:
        self.swarms = KeptSwarms(swarms)
        self._limit = limit
        self._lock = threading.Lock()
        self._values: OrderedDict[Any, tuple[StoreStamp, Any]] = OrderedDict()

    @staticmethod
    def _key(db: SwarmDB, load: partial[Any]) -> Any:
        return (str(db.path), load.func, load.args, tuple(sorted(load.keywords.items())))

    def find(self, db: SwarmDB, load: partial[T]) -> T | None:
        """The value of `load` while the store is still the one that it was read from, else None."""
        key = self._key(db, load)
        with self._lock:
            found = self._values.get(key)
        if found is None or found[0] != db.stamp():
            return None
        with self._lock:
            if key in self._values:
                self._values.move_to_end(key)
        return cast(T, found[1])

    def keep(self, db: SwarmDB, load: partial[T], stamp: StoreStamp | None, value: T) -> None:
        """Keep what `db.read_stamped` gave. Without a stamp the older value stays, and fits no poll."""
        if stamp is None:
            return
        key = self._key(db, load)
        with self._lock:
            self._values[key] = (stamp, value)
            self._values.move_to_end(key)
            while len(self._values) > self._limit:
                self._values.popitem(last=False)


__all__ = ["KeptReads", "KeptSwarm", "KeptSwarms"]
