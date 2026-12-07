"""Answer the harness's one pending Mac request: snapshot the playlist, or import a job and clean the playlist.

Runs inside music-agent's environment, where spogo's browser session and rekordbox's own process check work.
A collection that refuses an import (its app is open) is deferred: the request still succeeds, so triage never
waits on it, and the job is imported again at the next request, while the loop is parked waiting for the answer.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

from music_agent import config as config_module
from music_agent import exporting, operations, spotify_source

DEFAULT_URL = "http://localhost:30080"
REQUEST_TIMEOUT_S = 30
DETAIL_LIMIT = 500
# Retried only while the loop waits on this worker: music-agent's state lock does not reach across the pod's mount.
DEFERRED_PATH = Path.home() / "Library/Application Support/music-agent-pi-durable/deferred.json"


def main() -> int:
    try:
        work = call("GET", "/work")
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError as error:   # paused pod: nothing to answer until it is scaled back up
        print(f"harness not reachable: {error.reason}")
        return 0
    if work is None:
        return 0
    config = config_module.load(config_path())
    retry_deferred(config)
    request = work["request"]
    value = snapshot(config, request["source"]) if request["kind"] == "snapshot" else deliver(config, request["jobId"])
    print(json.dumps({"seq": work["seq"], "request": request, "value": value}))
    call("POST", "/signal", {"seq": work["seq"], "value": value})
    return 0


def snapshot(config: config_module.Config, source: str) -> dict:
    try:
        with operations.lock(config.state_root):
            job = spotify_source.admit(config, source)
    except Exception as error:              # spogo, network or an empty playlist: the harness retries later
        return {"ok": False, "detail": str(error)[:DETAIL_LIMIT]}
    return {"ok": True, "jobId": job.id, "finished": job.finished(), "searched": bool(job.searched())}


def deliver(config: config_module.Config, job_id: str) -> dict:
    """Import into each collection on its own, then remove from the playlist what every collection received."""
    refused = {}
    for target in exporting.configured(config):
        detail = music_agent("import", "--job", job_id, "--target", target.name)
        if detail is not None:
            refused[target.name] = detail
    if not refused:
        detail = music_agent("spotify", "reconcile", "--job", job_id, "--apply")
        if detail is not None:
            refused["spotify"] = detail
    remember_deferred(job_id, deferred=bool(refused))
    return {"ok": True, "jobId": job_id, **({"deferred": refused} if refused else {})}


def retry_deferred(config: config_module.Config) -> None:
    for job_id in load_deferred():
        print(json.dumps({"retry": job_id, "value": deliver(config, job_id)}))


def music_agent(*stage: str) -> str | None:
    result = subprocess.run(["music-agent", *stage, *config_args()], capture_output=True, text=True)
    return None if result.returncode == 0 else (result.stderr or result.stdout)[-DETAIL_LIMIT:]


def load_deferred() -> list[str]:
    return json.loads(DEFERRED_PATH.read_text()) if DEFERRED_PATH.exists() else []


def remember_deferred(job_id: str, *, deferred: bool) -> None:
    jobs = [job for job in load_deferred() if job != job_id] + ([job_id] if deferred else [])
    DEFERRED_PATH.parent.mkdir(parents=True, exist_ok=True)
    DEFERRED_PATH.write_text(json.dumps(jobs))


def call(method: str, path: str, payload: dict | None = None) -> dict | None:
    request = urllib.request.Request(
        os.environ.get("HARNESS_URL", DEFAULT_URL) + path, method=method,
        data=None if payload is None else json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {os.environ['HARNESS_TOKEN']}", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_S) as response:
        body = response.read()
    return json.loads(body) if body else None


def config_path() -> Path | None:
    value = os.environ.get("MUSIC_AGENT_CONFIG")
    return Path(value) if value else None


def config_args() -> list[str]:
    value = os.environ.get("MUSIC_AGENT_CONFIG")
    return ["--config", value] if value else []


if __name__ == "__main__":
    sys.exit(main())
