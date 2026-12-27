#!/usr/bin/env bash
# Installs or updates the Void hub on the Raspberry Pi. Started from the PC by "Move to Pi" and "Update Pi".
set -euo pipefail
cd "$(dirname "$0")/.."
say()  { printf '\n\033[1;35m%s\033[0m\n' "$*"; }
good() { printf '  \033[32m%s\033[0m\n' "$*"; }
stop() { printf '\n  \033[31m%s\033[0m\n' "$*"; exit 1; }
ask()  { local a; read -r -p "  $1 (yes/no) " a </dev/tty; [[ "$a" == [yY]* ]]; }

say 'Checking the Pi'
case "$(uname -m)" in aarch64|x86_64) ;; *) stop "This needs a 64-bit system, but this one is $(uname -m). Install the 64-bit version of Ubuntu first.";; esac
free_mb=$(df -Pm . | awk 'NR==2 {print $4}')
[ "$free_mb" -ge 2500 ] || stop "Only $free_mb MB free. The hub needs about 2500 MB to install."
model=$( { tr -d '\0' </proc/device-tree/model; } 2>/dev/null || uname -m)
good "$model, $((free_mb / 1024)) GB free"

if ! command -v docker >/dev/null; then
  ask 'Docker is not installed. Install it now with the official script from get.docker.com?' || stop 'Stopped. Nothing was changed.'
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh && sudo sh /tmp/get-docker.sh
fi
D=(docker); docker info >/dev/null 2>&1 || D=(sudo docker)
"${D[@]}" info >/dev/null 2>&1 || stop 'Docker is installed but not running. Try: sudo systemctl enable --now docker'
"${D[@]}" compose version >/dev/null 2>&1 || stop 'The "docker compose" plugin is missing. Try: sudo apt install docker-compose-v2'
"${D[@]}" info 2>/dev/null | grep -q rootless && stop 'This is rootless Docker, which hides who is visiting. The hub needs the normal Docker.'
good 'Docker is running'
dc() { "${D[@]}" compose "$@"; }
query() { dc exec -T db psql -U void -d void -At "$@"; }

# ---- address: port 80, so that http://voidhub.local and http://pi-status.local work without a number
value() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1; }
who80() { "${D[@]}" ps --filter publish=80 --format 'the Docker container {{.Names}} ({{.Image}})' | grep . || sudo ss -Hltnp 'sport = :80' | sed -n 's/.*users:(("\([^"]*\)".*/the program \1/p' | head -1; }
if [ -f move/env ] || [ -f .env ]; then
  ours() { "${D[@]}" ps --filter "publish=$1" --filter label=com.docker.compose.project=void-hub -q | grep -q .; }
  free() { ours "$1" || ! ss -Hltn "sport = :$1" | grep -q .; }
  if free 80; then port=80
  elif free 8620; then port=8620; echo "  Port 80 is used by $(who80)"
  else stop 'Ports 80 and 8620 are both in use on this Pi.'; fi
  number=; [ "$port" = 80 ] || number=":$port"
  allowed=$(value ALLOWED_IPS || true)
  front=$(value FRONT_KEY || true); [ -n "$front" ] || front=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
  from=.env; [ ! -f move/env ] || from=move/env
  umask 077
  { grep -vE '^(HUB_BIND|DOOR_BIND|OVERLAY_BASE|ALLOWED_IPS|FRONT_KEY|COMPOSE_PROFILES)=' "$from"
    echo 'COMPOSE_PROFILES=pi'; echo "DOOR_BIND=0.0.0.0:$port"; echo 'HUB_BIND=127.0.0.1:8621'
    # OBS always uses the direct address: the stream must not depend on another web server
    [ "$port" = 80 ] && echo 'OVERLAY_BASE=http://voidhub.local' || echo "OVERLAY_BASE=http://voidhub.local:$port"; echo "ALLOWED_IPS=$allowed"; echo "FRONT_KEY=$front"; } >.env.new
  mv .env.new .env; umask 022
fi
[ -f .env ] || stop 'The hub was never moved to this Pi. Use "Move to Pi" first.'
mkdir -p backups sounds; chmod 700 backups; chmod 600 .env; chmod -R go+rX pi

say 'Setting up voidhub.local and pi-status.local'
if ! command -v avahi-publish >/dev/null; then sudo apt-get update -qq; sudo apt-get install -y -qq avahi-daemon avahi-utils; fi
if ! cmp -s pi/voidhub-mdns.sh /usr/local/bin/voidhub-mdns || [ ! -f /etc/systemd/system/voidhub-mdns.service ]; then
  sudo install -m 755 pi/voidhub-mdns.sh /usr/local/bin/voidhub-mdns
  sudo tee /etc/systemd/system/voidhub-mdns.service >/dev/null <<'UNIT'
[Unit]
Description=Void hub: answer to voidhub.local and pi-status.local
After=network-online.target avahi-daemon.service
Wants=network-online.target
Requires=avahi-daemon.service
[Service]
ExecStart=/usr/local/bin/voidhub-mdns
User=nobody
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
  sudo systemctl daemon-reload; sudo systemctl enable -q avahi-daemon voidhub-mdns; sudo systemctl start avahi-daemon; sudo systemctl restart voidhub-mdns
fi
good 'voidhub.local and pi-status.local point to this Pi'

if ! cmp -s pi/pi-status.py /usr/local/bin/pi-status || ! grep -qF "VOID_DIR=$PWD" /etc/systemd/system/pi-status.service 2>/dev/null; then
  sudo install -m 755 pi/pi-status.py /usr/local/bin/pi-status
  sudo tee /etc/systemd/system/pi-status.service >/dev/null <<UNIT
[Unit]
Description=Collects the state of this Pi for http://pi-status.local
After=docker.service
[Service]
ExecStart=/usr/bin/python3 /usr/local/bin/pi-status
Environment="VOID_DIR=$PWD"
RuntimeDirectory=pi-status
RuntimeDirectoryPreserve=yes
Nice=10
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
  sudo mkdir -p /run/pi-status
  sudo systemctl daemon-reload; sudo systemctl enable -q pi-status; sudo systemctl restart pi-status
fi
for _ in $(seq 20); do [ -s /run/pi-status/status.json ] && break; sleep 1; done
if [ -s /run/pi-status/status.json ]; then good 'The status page gets its information'
else echo '  The status page has no information yet. To see why, on the Pi: journalctl -u pi-status -n 20'; fi

say 'Getting everything ready (the first time takes several minutes)'
dc build --pull hub || dc build hub
dc up -d --wait db

if [ -f move/void.dump ]; then
  say 'Moving your data'
  have=$(query -c "select count(*) from events" 2>/dev/null || echo 0)
  if [ "${have:-0}" -gt 0 ]; then
    echo "  This Pi already has a hub with $have events. It will be replaced by the data from your PC."
    ask 'A safety copy is made first. Replace it?' || stop 'Stopped. The data on the Pi was not touched.'
    dc exec -T db pg_dump -Fc -U void void >"backups/pi-before-move-$(date +%F-%H%M%S).dump"
  fi
  dc stop hub backup >/dev/null 2>&1 || true
  dc exec -T db psql -q -U void -d postgres -c 'drop database if exists void with (force)' -c 'create database void owner void'
  dc exec -T db pg_restore --no-owner --exit-on-error --single-transaction -U void -d void <move/void.dump
  query -f - <pi/counts.sql >move/counts-pi.txt
  if ! diff <(tr -d '\r' <move/counts-pc.txt) move/counts-pi.txt; then stop 'The numbers on the Pi differ from the PC (above). The hub was not started.'; fi
  sed 's/^/  /' move/counts-pi.txt
  good 'Every record arrived'
  mv move/void.dump "backups/moved-from-pc-$(date +%F-%H%M%S).dump"
fi

say 'Starting the hub'
# the door reads its code from the pi folder, which every update replaces, so it always starts fresh.
# Before the hub: pages in OBS reload when the hub is back, and then the door must be there
dc rm -sf door >/dev/null 2>&1 || true
dc up -d --remove-orphans
for _ in $(seq 60); do curl -fs "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && ok=1 && break; sleep 2; done
[ "${ok:-}" ] || { dc logs --tail 30 hub; stop 'The hub did not start (its last messages are above).'; }
rm -rf move
"${D[@]}" image prune -f >/dev/null
good "The hub is running on this Pi, and starts by itself whenever the Pi does"

# ---- Caddy has port 80 (e.g. for n8n): add one file to its folder for extra sites, so the addresses work without a number.
# Its own settings stay as they are, and the file is taken away again when anything is wrong with it.
behind_caddy() {
  local c sites file new gw; local -a S=()
  c=$("${D[@]}" ps --filter publish=80 --format '{{.Names}} {{.Image}}' | awk '$2 ~ /(^|\/)caddy(:|@|$)/ {print $1; exit}')
  [ -n "$c" ] || return 1
  "${D[@]}" exec "$c" grep -qE '^[[:space:]]*import /etc/caddy/sites/\*\.caddy' /etc/caddy/Caddyfile || return 1
  sites=$("${D[@]}" inspect "$c" --format '{{range .Mounts}}{{if eq .Destination "/etc/caddy/sites"}}{{.Source}}{{end}}{{end}}')
  [ -n "$sites" ] || return 1
  { [ -r "$sites" ] && [ -w "$sites" ] && [ -x "$sites" ]; } || S=(sudo)   # the folder belongs to someone else
  "${S[@]}" test -d "$sites" || return 1
  file="$sites/voidhub.caddy"
  if "${S[@]}" grep -rlsE --include='*.caddy' '(voidhub|pi-status)\.local' "$sites" | grep -qvxF "$file"; then echo '  Another site in Caddy already uses voidhub.local or pi-status.local'; return 1; fi
  gw=$("${D[@]}" network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
  new=$(cat <<SITE
# Raspberry Pi only: Void hub (http://voidhub.local) and its status page (http://pi-status.local)
# Written by "Update Pi" (void-hub/pi/install.sh). Contains a key: do not upload this file. Only for the home network.
http://voidhub.local, http://pi-status.local {
	@outside not remote_ip private_ranges
	abort @outside
	reverse_proxy $gw:$port {
		header_up X-Void-Front $front
		header_up X-Forwarded-For {remote_host}
	}
}
SITE
)
  reload() { "${D[@]}" exec "$c" caddy reload --config /etc/caddy/Caddyfile >move-caddy.log 2>&1; }
  works() { curl -fs -m 5 -H 'Host: voidhub.local' http://127.0.0.1/api/health >/dev/null 2>&1; }
  if [ "$("${S[@]}" cat "$file" 2>/dev/null)" = "$new" ] && works; then return 0; fi
  printf '%s\n' "$new" | "${S[@]}" tee "$file" >/dev/null || return 1
  "${S[@]}" chown --reference="$sites" "$file" 2>/dev/null || true; "${S[@]}" chmod 644 "$file"   # like its other files: Caddy must be able to read it
  if "${D[@]}" exec "$c" caddy validate --config /etc/caddy/Caddyfile >move-caddy.log 2>&1 && reload; then
    for _ in 1 2 3 4 5; do works && rm -f move-caddy.log && return 0; sleep 1; done
  fi
  echo '  Caddy did not accept the new addresses, so its settings are back to how they were:'; tail -3 move-caddy.log | cut -c1-300 | sed 's/^/    /'
  "${S[@]}" rm -f "$file"; reload || true; rm -f move-caddy.log
  return 1
}
if [ "$port" != 80 ]; then
  if behind_caddy; then number=; good "Caddy passes the addresses on, so they work without :$port"
  else number=":$port"; echo "  The addresses need :$port, because port 80 is taken"; fi
fi
printf '\n  Hub:    http://voidhub.local%s\n  Status: http://pi-status.local%s\n' "$number" "$number"
