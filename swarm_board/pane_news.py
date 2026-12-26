"""Tell the open panes that something was stored: one event without content, sent beside the writer.

The event reaches the clients of every profile, so it says only that a pane should read now. A pane that does
not hear it finds the write with its next poll.
"""

from __future__ import annotations

import sys
import threading
import time
from contextlib import suppress

PLUGIN_NAME = "swarm-board"
EVENT = "changed"
THREAD_NAME = "swarm-board-news"
GAP_SECONDS = 0.2  # what is stored within this time of an event becomes one more


class _Sender:
    """At most one thread, gone when nothing waits: Hermes can hold a call for seconds on each client."""

    def __init__(self) -> None:
        self._waiting = threading.Event()
        self._at_work = threading.Lock()  # never waited for

    def tell(self) -> None:
        self._waiting.set()
        if not self._at_work.acquire(blocking=False):
            return  # the thread that has it looks again before and after it gives it back
        try:
            threading.Thread(target=self._send, name=THREAD_NAME, daemon=True).start()
        except BaseException:
            self._at_work.release()
            raise

    def _send(self) -> None:
        try:
            while self._waiting.is_set():
                self._waiting.clear()
                with suppress(Exception):  # a host without the API, or one that refuses
                    from hermes_cli.plugin_events import broadcast_plugin_event  # noqa: PLC0415 - Hermes only

                    broadcast_plugin_event(PLUGIN_NAME, EVENT, {})
                time.sleep(GAP_SECONDS)
        finally:
            self._at_work.release()
        if self._waiting.is_set():
            self.tell()


_SENDER = _Sender()


def tell_panes() -> None:
    """Send the event soon. It never waits for a client.

    Only a process that already runs the gateway of the panes has somebody to tell. In any other one the call
    would load the whole gateway, which takes over the output of the process.
    """
    if "tui_gateway.server" in sys.modules:
        _SENDER.tell()
