#!/bin/sh
# Install (or remove with --uninstall) a launchd job that runs ingest.py every INTERVAL seconds.
# Usage: mac-worker/install.sh LANES_SHARE PLAYLIST [MUSIC_AGENT_DIR] [INTERVAL_SECONDS]
set -eu

label="music-agent-pi-durable.worker"
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

if [ "${1:-}" = "--uninstall" ]; then
	launchctl bootout "$domain/$label" 2>/dev/null || true
	rm -f "$plist"
	echo "removed $label"
	exit 0
fi

share="${1:?pass the mounted Freebox share that holds the lanes}"
playlist="${2:?pass the Spotify playlist to clean, for example spotify:playlist:<id>}"
here=$(cd "$(dirname "$0")" && pwd)
music_agent_dir=$(cd "${3:-$here/../../music-agent}" && pwd)
interval="${4:-300}"
log="$HOME/Library/Logs/$label.log"
# rsync first: macOS's own fails on some names on an SMB share.
search_path="$(dirname "$(command -v rsync)"):$(dirname "$(command -v uv)"):$(dirname "$(command -v spogo)"):/usr/bin:/bin"

run="exec uv run --quiet --directory '$music_agent_dir' python '$here/ingest.py'"

mkdir -p "$(dirname "$plist")" "$(dirname "$log")"
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>$label</string>
	<key>ProgramArguments</key>
	<array><string>/bin/sh</string><string>-c</string><string>$run</string></array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key><string>$search_path</string>
		<key>LANES_SHARE</key><string>$share</string>
		<key>PLAYLIST</key><string>$playlist</string>
	</dict>
	<key>StartInterval</key><integer>$interval</integer>
	<key>RunAtLoad</key><true/>
	<key>StandardOutPath</key><string>$log</string>
	<key>StandardErrorPath</key><string>$log</string>
</dict>
</plist>
EOF
plutil -lint "$plist" >/dev/null

launchctl bootout "$domain/$label" 2>/dev/null || true
launchctl bootstrap "$domain" "$plist"
echo "installed $label: every ${interval}s, log $log"
