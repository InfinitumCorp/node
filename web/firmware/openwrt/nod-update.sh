#!/bin/sh
# Keeps the router's Nøde scripts current. nod-sync runs it about once a day on paired routers.
#
# It downloads SHA256SUMS from the Nøde site the router already talks to (node.settings.api), and for
# each installed script whose checksum differs it downloads the new one, checks it against SHA256SUMS
# and that it parses as sh, then swaps it in. A file that fails either check is left as it was.
#
# Signed releases: once a router has the Nøde release public key (/etc/node/release.pub, from setup,
# or pinned the first time the site offers one), it installs nothing unless SHA256SUMS carries a
# valid usign signature from that key. Then whoever serves the files (the Worker, the mirror) can't
# push scripts of their own. The pinned key is never replaced from the site.
#
# Turn it off: uci set node.settings.autoupdate=0; uci commit node
set -u

BIN="${NOD_BIN:-/usr/sbin}"
PUB="${NOD_PUB:-/etc/node/release.pub}"
api="${NODE_API:-$(uci -q get node.settings.api || echo https://node.infinitumcorporation.ai)}"
api="${api%/}"
base="$api/firmware/openwrt"
log() { logger -t node "update: $*" 2>/dev/null || echo "update: $*" >&2; }
sum_for() { tr -d '\r' < "$dir/SHA256SUMS" | sed -n "s/^\([0-9a-f]\{64\}\) [ *]$1\$/\1/p"; }

[ "$(uci -q get node.settings.autoupdate || echo 1)" = 0 ] && exit 0
command -v curl >/dev/null 2>&1 || exit 0

dir="$(mktemp -d /tmp/nod-up.XXXXXX)"
trap 'rm -rf "$dir"' EXIT
curl -fsS --max-time 30 -o "$dir/SHA256SUMS" "$base/SHA256SUMS" 2>/dev/null || { log "couldn't reach $base"; exit 0; }

# First signed release this router sees: pin its key (trust on first use).
if [ ! -f "$PUB" ]; then
  key_sum="$(sum_for node-release.pub)"
  if [ -n "$key_sum" ] && curl -fsS --max-time 30 -o "$dir/node-release.pub" "$base/node-release.pub" 2>/dev/null \
      && [ "$(sha256sum "$dir/node-release.pub" | cut -d' ' -f1)" = "$key_sum" ]; then
    mkdir -p "$(dirname "$PUB")" && cp "$dir/node-release.pub" "$PUB" && log "pinned the Nøde release key; updates must be signed from now on"
  fi
fi
if [ -f "$PUB" ]; then
  command -v usign >/dev/null 2>&1 || { log "can't check the release signature (no usign); not updating"; exit 0; }
  curl -fsS --max-time 30 -o "$dir/SHA256SUMS.sig" "$base/SHA256SUMS.sig" 2>/dev/null || { log "the release isn't signed; not updating"; exit 0; }
  usign -V -q -p "$PUB" -m "$dir/SHA256SUMS" -x "$dir/SHA256SUMS.sig" 2>/dev/null || { log "the release signature doesn't match the Nøde key; not updating"; exit 0; }
fi

changed=0
for pair in nod-limits.sh:nod-limits nod-sync.sh:nod-sync nod-update.sh:nod-update nod-status.sh:nod-status; do
  src="${pair%%:*}"; dst="$BIN/${pair#*:}"
  want="$(sum_for "$src")"
  [ -n "$want" ] || continue
  if [ -f "$dst" ] && [ "$(sha256sum "$dst" | cut -d' ' -f1)" = "$want" ]; then continue; fi
  if ! curl -fsS --max-time 60 -o "$dir/$src" "$base/$src" 2>/dev/null; then log "couldn't download $src"; continue; fi
  if [ "$(sha256sum "$dir/$src" | cut -d' ' -f1)" != "$want" ]; then log "$src checksum mismatch, kept the old one"; continue; fi
  if ! sh -n "$dir/$src" 2>/dev/null; then log "$src doesn't parse, kept the old one"; continue; fi
  # A new file and a rename, so a copy of the script that is running right now keeps reading the old one.
  cp "$dir/$src" "$dst.new" && chmod 755 "$dst.new" && mv -f "$dst.new" "$dst" && { log "installed new $src"; changed=1; }
done
[ "$changed" = 1 ] || log "up to date"
exit 0
