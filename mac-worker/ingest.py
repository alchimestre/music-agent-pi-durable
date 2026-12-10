"""Copy what the VM adds to the lanes on the Freebox share into this Mac's lanes, then give each new file a
row in rekordbox and Traktor.

Runs inside music-agent's environment, where its config, rekordbox's process check and traktor-nml work.
A collection whose app is open refuses the write; the next run retries it, since both steps add only what
the collection lacks.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from music_agent import config as config_module

STALL_SECONDS = 120


def main() -> int:
    share = Path(os.environ["LANES_SHARE"])
    config_file = os.environ.get("MUSIC_AGENT_CONFIG")
    config = config_module.load(Path(config_file) if config_file else None)
    lanes = [(share / lane.name, lane) for lane in (config.lossless, config.lossy)]
    if not all(source.is_dir() for source, _ in lanes):
        print(f"{share} is not mounted or lacks a lane; nothing copied")
        return 0
    for source, lane in lanes:
        # No --delete: the share names files in decomposed Unicode, this Mac in composed, so rsync would take
        # every accented local name for an extra and delete it. A file an upgrade replaced stays here.
        # The VM normalizes in a scratch folder inside the lane; a copy taken mid-pass would strand it here.
        mirrored = run("rsync", "-rt", f"--timeout={STALL_SECONDS}", "--exclude", ".*", "--exclude", "music-agent-normalize-*",
                       f"{source}/", f"{lane}/")
        if not mirrored:
            return 1
    run("music-agent", "backfill", "--apply", *(["--config", config_file] if config_file else []))
    run(*config.traktor_command, "apply")
    return 0


def run(*command: str) -> bool:
    result = subprocess.run(command, capture_output=True, text=True)
    print(f"$ {' '.join(command[:3])} → {result.returncode}\n{result.stdout}{result.stderr}".rstrip())
    return result.returncode == 0


if __name__ == "__main__":
    sys.exit(main())
