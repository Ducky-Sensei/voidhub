#!/bin/sh
# Makes this computer answer to voidhub.local on the home network, next to its own name. Follows address changes.
current() { ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'; }
trap 'kill "$pid" 2>/dev/null; exit 0' TERM INT
while :; do
  ip=$(current)
  if [ -z "$ip" ]; then sleep 5; continue; fi
  avahi-publish -a -R voidhub.local "$ip" & pid=$!
  while sleep 20 & wait $!; do
    [ "$(current)" = "$ip" ] && kill -0 "$pid" 2>/dev/null || break
  done
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
done
