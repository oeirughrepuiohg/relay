"""Push notifications via ntfy (https://ntfy.sh, self-hosted). No-op unless NTFY_URL is set."""

from __future__ import annotations

import logging
import os
import threading
import urllib.request

log = logging.getLogger(__name__)

# level -> (ntfy priority, tags)
_STYLE = {
    "critical": ("urgent", "rotating_light"),
    "warning": ("high", "warning"),
    "resolved": ("default", "white_check_mark"),
    "info": ("low", "information_source"),
}


def notify(title: str, message: str, level: str = "info") -> None:
    url = os.environ.get("NTFY_URL")  # e.g. http://127.0.0.1:8090/relay-machines
    if not url:
        return
    priority, tags = _STYLE.get(level, _STYLE["info"])

    def send() -> None:
        req = urllib.request.Request(url, data=message.encode(), method="POST", headers={
            "Title": title.encode("utf-8").decode("latin-1"), "Priority": priority, "Tags": tags,
        })
        try:
            urllib.request.urlopen(req, timeout=10).close()
        except Exception as e:  # noqa: BLE001 - never let notification failure break ingestion
            log.warning("ntfy send failed: %s", e)

    threading.Thread(target=send, daemon=True).start()
