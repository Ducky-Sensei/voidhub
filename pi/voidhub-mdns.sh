#!/bin/sh
# Makes this computer answer to voidhub.local and pi-status.local on the home network, next to its own name. Follows address changes.
current() { ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p'; }
trap 'kill $pid $pid2 2>/dev/null; exit 0' TERM INT
while :; do
  ip=$(current)
  if [ -z "$ip" ]; then sleep 5; continue; fi
  avahi-publish -a -R voidhub.local "$ip" & pid=$!
  avahi-publish -a -R pi-status.local "$ip" & pid2=$!
  while sleep 20 & wait $!; do
    [ "$(current)" = "$ip" ] && kill -0 "$pid" 2>/dev/null && kill -0 "$pid2" 2>/dev/null || break
  done
  kill $pid $pid2 2>/dev/null; wait $pid $pid2 2>/dev/null; sleep 2
done
