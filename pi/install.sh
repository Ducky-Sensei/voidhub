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

# ---- address: port 80, so that http://voidhub.local works without a number
if [ -f move/env ]; then
  busy() { ss -Hltn "sport = :$1" | grep -q .; }
  old=$(sed -n 's/^HUB_BIND=.*:\([0-9]*\)$/\1/p' .env 2>/dev/null || true)
  if [ -n "$old" ]; then port=$old
  elif ! busy 80; then port=80
  elif ! busy 8620; then port=8620; echo '  Port 80 is used by something else on this Pi, so the hub gets http://voidhub.local:8620'
  else stop 'Ports 80 and 8620 are both in use on this Pi.'; fi
  base=http://voidhub.local; [ "$port" = 80 ] || base="$base:$port"
  umask 077
  # keep devices you allowed yourself
  allowed=$(sed -n 's/^ALLOWED_IPS=//p' .env 2>/dev/null || true)
  { cat move/env; echo "HUB_BIND=0.0.0.0:$port"; echo "OVERLAY_BASE=$base"; echo "ALLOWED_IPS=$allowed"; } >.env.new
  mv .env.new .env; umask 022
fi
[ -f .env ] || stop 'The hub was never moved to this Pi. Use "Move to Pi" first.'
port=$(sed -n 's/^HUB_BIND=.*:\([0-9]*\)$/\1/p' .env)
mkdir -p backups sounds; chmod 700 backups; chmod 600 .env

say 'Setting up voidhub.local'
if ! command -v avahi-publish >/dev/null; then sudo apt-get update -qq; sudo apt-get install -y -qq avahi-daemon avahi-utils; fi
if ! cmp -s pi/voidhub-mdns.sh /usr/local/bin/voidhub-mdns || [ ! -f /etc/systemd/system/voidhub-mdns.service ]; then
  sudo install -m 755 pi/voidhub-mdns.sh /usr/local/bin/voidhub-mdns
  sudo tee /etc/systemd/system/voidhub-mdns.service >/dev/null <<'UNIT'
[Unit]
Description=Void hub: answer to voidhub.local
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
good 'voidhub.local points to this Pi'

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
dc up -d --remove-orphans
for _ in $(seq 60); do curl -fs "http://127.0.0.1:$port/api/health" >/dev/null 2>&1 && ok=1 && break; sleep 2; done
[ "${ok:-}" ] || { dc logs --tail 30 hub; stop 'The hub did not start (its last messages are above).'; }
rm -rf move
"${D[@]}" image prune -f >/dev/null
good "The hub is running on this Pi, and starts by itself whenever the Pi does"
