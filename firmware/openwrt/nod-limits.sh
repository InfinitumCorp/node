#!/bin/sh
# Runs every 5 minutes from cron. Turns the Nøde guest AP on or off from:
#   node.settings.active   the host's start/stop switch (stop wins, always)
#   node.settings.hours    hours of the day sharing is allowed (empty = any)
#   node.settings.daily_mb guest data per day; counted on br-guest, reset at midnight
#   router temperature     stops above 85 °C SoC (hardware safety, not the phone limit)
set -eu

active="$(uci -q get node.settings.active || echo 0)"
hours="$(uci -q get node.settings.hours || echo '')"
daily_mb="$(uci -q get node.settings.daily_mb || echo 2048)"
# A hand-edited setting that isn't a whole number falls back to the default instead of breaking the checks.
case "$daily_mb" in ''|*[!0-9]*) logger -t node "daily_mb '$daily_mb' isn't a number; using 2048"; daily_mb=2048 ;; esac
net="${NOD_NET:-/sys/class/net/br-guest}"
tmp="${NOD_TMP:-/tmp}"
state="$tmp/node-usage"
today="$(date +%Y-%m-%d)"
hour="$(date +%H | sed 's/^0//')"

rx="$(cat "$net/statistics/rx_bytes" 2>/dev/null || echo 0)"
tx="$(cat "$net/statistics/tx_bytes" 2>/dev/null || echo 0)"
now_bytes=$((rx + tx))
# br-guest's counter starts again from zero whenever the bridge is recreated (a network reload, or its last AP
# going off and on), so the day's total is added up from check to check. A new ifindex means a new bridge.
idx="$(cat "$net/ifindex" 2>/dev/null || echo 0)"
s_day="" s_idx="" s_bytes="" s_used=""
if [ -f "$state" ]; then read -r s_day s_idx s_bytes s_used < "$state" || true; fi
if [ "$s_day" != "$today" ]; then
  used=0
elif [ -z "$s_bytes" ]; then
  # Written by an older nod-limits: the day and the counter's value when the day started (here in s_idx).
  used=$now_bytes
  [ "$now_bytes" -lt "$s_idx" ] || used=$((now_bytes - s_idx))
elif [ "$idx" = "$s_idx" ] && [ "$now_bytes" -ge "$s_bytes" ]; then
  used=$((s_used + now_bytes - s_bytes))
else
  used=$((s_used + now_bytes))
fi
echo "$today $idx $now_bytes $used" > "$state"
used_mb=$((used / 1048576))

want=1
reason=""
[ "$active" = 1 ] || { want=0; reason="stopped by host"; }
if [ -n "$hours" ]; then
  # Compared as numbers: setup accepts "08", and that has to mean 8 o'clock.
  open=0
  for h in $hours; do [ "$h" -eq "$hour" ] 2>/dev/null && open=1; done
  [ "$open" = 1 ] || { want=0; reason="${reason:-outside sharing hours}"; }
fi
[ "$used_mb" -lt "$daily_mb" ] || { want=0; reason="${reason:-daily limit reached}"; }
hottest=""
for z in /sys/class/thermal/thermal_zone*/temp; do
  [ -f "$z" ] || continue
  raw="$(cat "$z" 2>/dev/null || true)"
  case "$raw" in ''|*[!0-9-]*) continue ;; esac
  t=$(( raw / 1000 ))
  if [ -z "$hottest" ] || [ "$t" -gt "$hottest" ]; then hottest=$t; fi
  [ "$t" -lt 85 ] || { want=0; reason="${reason:-too hot (${t}°C)}"; }
done
# For nod-sync to report: state, hottest zone (°C), guest MB today.
printf '%s\n%s\n%s\n' "$( [ "$want" = 1 ] && echo sharing || echo "$reason" )" "$hottest" "$used_mb" > "$tmp/node-state"

changed=0
for iface in $(uci show wireless | sed -n "s/^wireless\.\(node_ap_[^.=]*\)=wifi-iface$/\1/p"); do
  cur="$(uci -q get "wireless.$iface.disabled" || echo 1)"
  target=$((1 - want))
  if [ "$cur" != "$target" ]; then uci set "wireless.$iface.disabled=$target"; changed=1; fi
done
if [ "$changed" = 1 ]; then
  uci commit wireless
  wifi reload
  logger -t node "guest AP $( [ "$want" = 1 ] && echo on || echo "off: $reason" ) (used ${used_mb}/${daily_mb} MB today)"
fi
