"""Copy what the VM adds to the lanes on the Freebox share into this Mac's lanes, give each new file a row in
rekordbox and Traktor, then remove from the Spotify playlist what the collections now hold.

Runs inside music-agent's environment, where its config, rekordbox's process check, traktor-nml and spogo work.
A collection whose app is open refuses the write; the next run retries it, since both steps add only what
the collection lacks, and the playlist is left alone until both have succeeded.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

from music_agent import config as config_module, library, spotify_account, spotify_source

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
    rekordbox = run("music-agent", "backfill", "--apply", *(["--config", config_file] if config_file else []))
    traktor = run(*config.traktor_command, "apply")
    if not (rekordbox and traktor):
        return 0
    try:
        clean_playlist(config, os.environ["PLAYLIST"])
    except spotify_account.SpotifyAccountError as error:
        print(f"playlist left as is: {error}")
        return 1
    return 0


def clean_playlist(config: config_module.Config, source: str) -> None:
    """Remove each track rekordbox holds at its Spotify length as a file in the lossless lane.

    Called only after traktor-nml took every lane file, so that file is in Traktor too. A lossy copy keeps
    the track listed: the VM is still looking for a lossless one.
    """
    playlist = spotify_source.resolve(source)
    payload, records = spotify_source._source_snapshot(playlist)
    uris = {entry["idx"]: entry["uri"] for entry in payload["entries"]}
    rows, _vocabulary = library.read_database()
    collection = library.Library(rows, [])
    lossless = config.lossless.resolve()
    held = {uris[record.idx]: record.label for record in records
            if in_lane(collection.held(record.artist, record.title, record.duration_s), lossless)}
    if held:
        spotify_account.remove_tracks(playlist.uri, sorted(held))
    for uri, label in held.items():
        print(f"playlist: removed {uri} {label}")
    print(f"playlist: removed {len(held)}, {len(set(uris.values())) - len(held)} still listed")


def in_lane(row: library.Held | None, lane: Path) -> bool:
    return row is not None and bool(row.path) and Path(row.path).resolve().is_relative_to(lane)


def run(*command: str) -> bool:
    result = subprocess.run(command, capture_output=True, text=True)
    print(f"$ {' '.join(command[:3])} → {result.returncode}\n{result.stdout}{result.stderr}".rstrip())
    return result.returncode == 0


if __name__ == "__main__":
    sys.exit(main())
