# music-agent-pi-durable

A durable loop that watches a Spotify playlist and runs music-agent's acquire and process stages on a Freebox VM, writing tracks to lanes on the Freebox share and sharing them on Soulseek. A launchd job on the Mac copies new lane files home, adds them to rekordbox and Traktor, and removes the held tracks from the playlist.

| Part | Runs | Does |
|---|---|---|
| `harness/` | VM, `music-agent` service of the freebox-vm stack | durable loop: `spotify admit` → `acquire` / `process --job` → review triage → sleep `POLL_MINUTES` |
| `vm/` | baked into the image | music-agent config (lanes on `/freebox`, state on `/data`, shares `Musiques` too) and spogo config |
| `mac-worker/ingest.py` | Mac, inside music-agent's environment | copies the share's lanes into the Mac's lanes, runs `music-agent backfill --apply` and `traktor-nml apply`, then removes from `PLAYLIST` each track rekordbox holds in the lossless lane |

## Deploy the VM side

The freebox-vm stack builds this repository's GitHub `main`; its README lists the variables and the Soulseek port forward.

1. Merge to `main`.
2. Run the stack playbook from the homelab repository's `freebox-vm/ansible`:

```sh
ansible-playbook playbooks/stack.yml
```

## Mac ingest

`ingest.py` runs once and exits. `install.sh` schedules it as launchd job `music-agent-pi-durable.worker`.

| Action | Command |
|---|---|
| Install, every 300 s | `mac-worker/install.sh /Volumes/<share> spotify:playlist:<id> [MUSIC_AGENT_DIR] [SECONDS]` |
| Run now | `launchctl kickstart -k gui/$(id -u)/music-agent-pi-durable.worker` |
| Log | `tail -f ~/Library/Logs/music-agent-pi-durable.worker.log` |
| Remove | `mac-worker/install.sh --uninstall` |

## Operate

| Action | Command |
|---|---|
| Logs | `docker compose --project-directory /opt/stack logs -f music-agent` |
| Pause | `docker compose --project-directory /opt/stack stop music-agent` |
| Resume | `docker compose --project-directory /opt/stack start music-agent` |
| Status | `docker compose --project-directory /opt/stack exec music-agent sh -c 'wget -qO- --header "Authorization: Bearer $HARNESS_TOKEN" localhost:8080/status'` |

## Limits

- Never run Soulseek, or a music-agent pass, on the Mac while the VM service runs: one account allows one client.
- The share must be mounted on the Mac at the path given to `install.sh`; the lane folders there carry the same names as the Mac's lanes.
- Ingest never deletes: a file the VM replaced with an upgrade stays in the Mac's lanes and collections.
- `music-agent backfill` and `traktor-nml apply` refuse while rekordbox or Traktor is open; the next run retries.
- The image skips frida (no musl build), so the VM never reads a collection; held-track detection reads the lanes only.
- One loop per state database: keep a single `music-agent` container.
- The pi-durable API is experimental; versions are pinned in `harness/package.json`.
