#!/bin/sh
# Install (or remove with --uninstall) a launchd job that runs worker.py every INTERVAL seconds.
# Usage: mac-worker/install.sh [MUSIC_AGENT_DIR] [INTERVAL_SECONDS]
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

here=$(cd "$(dirname "$0")" && pwd)
music_agent_dir=$(cd "${1:-$here/../../music-agent}" && pwd)
interval="${2:-300}"
log="$HOME/Library/Logs/$label.log"
search_path="$(dirname "$(command -v uv)"):$(dirname "$(command -v kubectl)"):/usr/bin:/bin"

# The token is read from the cluster on every run, so it never sits on disk and a rotated secret just works.
run="token=\$(kubectl --context orbstack -n music-agent get secret music-agent-credentials \
-o jsonpath={.data.HARNESS_TOKEN} 2>/dev/null | base64 -d) || token=''; \
[ -n \"\$token\" ] || { echo 'cluster or secret unavailable'; exit 0; }; \
HARNESS_TOKEN=\$token exec uv run --quiet --directory '$music_agent_dir' python '$here/worker.py'"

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
	<dict><key>PATH</key><string>$search_path</string></dict>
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
