# music-agent-pi-durable

A pausable pod that watches a Spotify playlist and runs music-agent's acquire and process stages under a pi-durable harness. Import into rekordbox and Traktor, and removal from the playlist, run on the Mac through `mac-worker/worker.py`.

| Part | Runs | Does |
|---|---|---|
| `harness/` | pod (OrbStack k8s) | durable loop: wait for snapshot → `acquire` / `process --job` → wait for delivery → sleep `POLL_MINUTES` |
| `mac-worker/worker.py` | Mac, inside music-agent's environment | answers the pending request: snapshot the playlist, or `import` then `spotify reconcile --apply` |
| `chart/` | cdk8s | namespace, StatefulSet (1 replica), PVC for harness state, hostPath mounts of the lanes from music-agent's `config.toml`, NodePorts 30080 (API) and 30020 (Soulseek) |

## Deploy

1. Build the image:

```sh
docker build -t music-agent-harness:dev .
```

2. Create or update the secret (safe to rerun; a changed `PLAYLIST` replaces the loop on the next start):

```sh
kubectl create namespace music-agent --dry-run=client -o yaml | kubectl apply -f -
set -a; . ../music-agent/.env; set +a
token=$(kubectl -n music-agent get secret music-agent-credentials -o jsonpath='{.data.HARNESS_TOKEN}' 2>/dev/null | base64 -d)
kubectl -n music-agent create secret generic music-agent-credentials \
  --from-literal=HARNESS_TOKEN="${token:-$(openssl rand -hex 24)}" \
  --from-literal=PLAYLIST="spotify:playlist:<id>" \
  --from-literal=SLSK_USERNAME="$SLSK_USERNAME" --from-literal=SLSK_PASSWORD="$SLSK_PASSWORD" \
  --from-literal=ACOUSTID_API_KEY="$ACOUSTID_API_KEY" --from-literal=MUSICBRAINZ_CONTACT="$MUSICBRAINZ_CONTACT" \
  --from-literal=DISCOGS_TOKEN="$DISCOGS_TOKEN" --from-literal=LLAMA_API_KEY="$(cat ../homelab/llama-api-key)" \
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n music-agent rollout restart sts
```

3. Synthesize and apply:

```sh
cd chart && npm ci && MUSIC_AGENT_CONFIG=../../music-agent/config.toml LLAMA_TLS_CERT=../../homelab/llama-tls.crt npm run synth && kubectl apply -f dist/
```

4. Forward router port 30020 to the Mac, and enable OrbStack Settings > Kubernetes > "Expose services to local network devices".

## Mac worker

`worker.py` answers one pending request and exits. `install.sh` schedules it as launchd job `music-agent-pi-durable.worker`; each run reads `HARNESS_TOKEN` from the cluster secret.

| Action | Command |
|---|---|
| Install, every 300 s | `mac-worker/install.sh [MUSIC_AGENT_DIR] [SECONDS]` |
| Run now | `launchctl kickstart -k gui/$(id -u)/music-agent-pi-durable.worker` |
| Log | `tail -f ~/Library/Logs/music-agent-pi-durable.worker.log` |
| Remove | `mac-worker/install.sh --uninstall` |

## Operate

| Action | Command |
|---|---|
| Pause | `kubectl -n music-agent scale sts --all --replicas=0` |
| Resume | `kubectl -n music-agent scale sts --all --replicas=1` |
| Status | `curl -H "Authorization: Bearer $HARNESS_TOKEN" localhost:30080/status` |

## Limits

- Never run Soulseek, or a music-agent pass, on the Mac while the pod runs: one account allows one client, and both write the same job directory.
- The container runs as root (`ensureNonRoot: false`, no `runAsUser`): OrbStack shows the Mac folders as `root`-owned with mode `700`, so another UID cannot read the lanes. Files it writes appear on the Mac as your user.
- The pod config sets `[export] targets = []`: pyrekordbox needs frida, which has no musl build, so held-track detection in the pod reads the lane directories only.
- Keep `replicas` at 0 or 1: pi-durable storage has one writer and no cross-process lock.
- The pi-durable API is experimental; versions are pinned in `harness/package.json`.
