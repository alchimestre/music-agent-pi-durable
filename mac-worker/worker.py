"""Answer the harness's one pending Mac request: snapshot the playlist, or import a job and clean the playlist.

Runs inside music-agent's environment, where spogo's browser session and rekordbox's own process check work.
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
from music_agent import importing, operations, spotify_source, state

DEFAULT_URL = "http://localhost:30080"
REQUEST_TIMEOUT_S = 30
DETAIL_LIMIT = 500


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
    request = work["request"]
    value = snapshot(request["source"]) if request["kind"] == "snapshot" else deliver(request["jobId"])
    print(json.dumps({"seq": work["seq"], "request": request, "value": value}))
    call("POST", "/signal", {"seq": work["seq"], "value": value})
    return 0


def snapshot(source: str) -> dict:
    config = config_module.load(config_path())
    try:
        with operations.lock(config.state_root):
            job = spotify_source.admit(config, source)
    except Exception as error:              # spogo, network or an empty playlist: the harness retries later
        return {"ok": False, "detail": str(error)[:DETAIL_LIMIT]}
    return {"ok": True, "jobId": job.id, "finished": job.finished(), "searched": bool(job.searched())}


def deliver(job_id: str) -> dict:
    """Import into every target, then remove from the playlist only what every target received."""
    config = config_module.load(config_path())
    stages = [["spotify", "reconcile", "--job", job_id, "--apply"]]
    # `import` exits non-zero when nothing reached a collection, which would make an empty pass retry forever.
    if importing.delivery_records(state.Job(config.state_root / job_id)):
        stages.insert(0, ["import", "--job", job_id])
    for stage in stages:
        result = subprocess.run(["music-agent", *stage, *config_args()], capture_output=True, text=True)
        if result.returncode != 0:
            return {"ok": False, "detail": f"{stage[0]}: {(result.stderr or result.stdout)[-DETAIL_LIMIT:]}"}
    return {"ok": True, "jobId": job_id}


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
