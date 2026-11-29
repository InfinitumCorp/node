#!/bin/sh
# Runs the Nøde router scripts on a real OpenWrt userland (CI: the openwrt/rootfs container), with
# real uci, busybox and config files. Only things a container can't do are stood in for: reloading
# services and Wi-Fi, and a radio (there is no Wi-Fi hardware).
#   docker run --rm -v "$PWD/firmware/openwrt:/fw" openwrt/rootfs:x86-64-23.05.6 sh /fw/test/e2e.sh
set -eu
cd /fw
fail() { echo "FAIL: $*" >&2; exit 1; }
want() { # want <uci path> <value>
  got="$(uci -q get "$1" || echo '<unset>')"
  [ "$got" = "$2" ] || fail "$1 is '$got', want '$2'"
}
gone() { ! uci -q get "$1" >/dev/null 2>&1 || fail "$1 should be gone"; }

mkdir -p /etc/init.d /etc/crontabs /var/lock
for s in network firewall cron sqm; do printf '#!/bin/sh\nexit 0\n' > "/etc/init.d/$s"; chmod 755 "/etc/init.d/$s"; done
printf '#!/bin/sh\nexit 0\n' > /sbin/wifi; chmod 755 /sbin/wifi
touch /etc/config/wireless /etc/config/sqm /etc/config/network
# A real router writes its network config on first boot; the rootfs image has none.
uci set network.lan=interface; uci set network.lan.proto=static; uci set network.lan.ipaddr=192.168.1.1
uci set network.wan=interface; uci set network.wan.proto=dhcp; uci commit network
uci set wireless.radio0=wifi-device; uci set wireless.radio0.type=mac80211; uci set wireless.radio0.disabled=1
uci set wireless.default_radio0=wifi-iface; uci set wireless.default_radio0.device=radio0; uci set wireless.default_radio0.ssid=HomeNet
uci commit wireless

echo "== setup refuses bad input and changes nothing"
cp /etc/config/wireless /tmp/wireless.orig
for bad in "MAX_MBPS=fast" "MAX_MBPS=0" "DAILY_MB=-5" "HOURS=8 25" "SSID=this-network-name-is-far-too-long-for-wifi" "NODE_KEY=abc" "NODE_KEY=nr_a;rm" "NODE_API=http://example.com" "NODE_API=http://127.0.0.1.evil.example"; do
  env "$bad" ROLE=home sh ./nod-setup.sh 2>/dev/null && fail "setup accepted $bad"
done
SSID="$(printf 'Nøde\tguest')" ROLE=home sh ./nod-setup.sh 2>/dev/null && fail "setup accepted a network name with a tab in it"
cmp -s /etc/config/wireless /tmp/wireless.orig || fail "a refused setup changed the Wi-Fi config"
[ ! -s /etc/config/node ] || fail "a refused setup wrote /etc/config/node"

echo "== setup, paired"
echo "configs: $(ls /etc/config | tr '
' ' ')"
ROLE=home NODE_KEY=nr_e2etestkeye2etestkey00 MAX_MBPS=12 DAILY_MB=500 sh ./nod-setup.sh   || { ROLE=home NODE_KEY=nr_e2etestkeye2etestkey00 sh -x ./nod-setup.sh 2>&1 | tail -15; fail "nod-setup failed"; }
want node.settings.key nr_e2etestkeye2etestkey00
want node.settings.role home
want node.settings.active 0
want node.settings.max_mbps 12
want wireless.node_ap_radio0.ssid "Nøde"
want wireless.node_ap_radio0.network guest
want wireless.node_ap_radio0.isolate 1
want wireless.node_ap_radio0.bridge_isolate 1
want wireless.node_ap_radio0.disabled 1
want wireless.default_radio0.ssid HomeNet
want network.guest.ipaddr 10.77.0.1
want firewall.node_guest.forward REJECT
want firewall.node_guest.input REJECT
want firewall.node_guest_wan.dest wan
want firewall.node_guest_nolan.target REJECT
want firewall.node_guest_dns.proto "tcp udp"
want firewall.node_guest_dhcp.proto udp
want firewall.node_guest_nolan.dest_ip "192.168.0.0/16 172.16.0.0/12 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16"
want sqm.node_guest.download 12000
want sqm.node_guest.eqdisc_opts dual-dsthost
grep -q '^\*/5 \* \* \* \* /usr/sbin/nod-sync$' /etc/crontabs/root || fail "cron line missing"
[ "$(grep -c nod- /etc/crontabs/root)" = 1 ] || fail "cron should have exactly one Nøde line"
for b in nod-limits nod-sync nod-update nod-status; do [ -x "/usr/sbin/$b" ] || fail "/usr/sbin/$b missing"; done
[ "$(stat -c %a /etc/config/node 2>/dev/null || echo 600)" = 600 ] || fail "/etc/config/node must be 600"

echo "== firewall compiles (fw4)"
command -v fw4 >/dev/null 2>&1 || fail "no fw4 in the image"
fw4 -q print > /tmp/fw.nft 2>/tmp/fw.err || fail "fw4 can't compile the ruleset: $(head -c 300 /tmp/fw.err)"
rule="$(grep 'Nøde guest no private nets' /tmp/fw.nft)"
[ -n "$rule" ] || fail "no private-nets rule in the ruleset"
echo "$rule"
! echo "$rule" | grep -q 'l4proto' || fail "the private-nets rule must cover every protocol, not just TCP/UDP"
grep -q 'chain forward_guest' /tmp/fw.nft || fail "no guest forward chain"
# On the router itself guests may use DNS and DHCP and nothing else (no SSH, no LuCI).
sed -n '/chain input_guest {/,/^	}/p' /tmp/fw.nft > /tmp/fw.input_guest
[ -s /tmp/fw.input_guest ] || fail "no guest input chain"
grep -q 'reject' /tmp/fw.input_guest || fail "guest input must end in a reject: $(cat /tmp/fw.input_guest)"
if grep 'accept' /tmp/fw.input_guest | grep -v -e 'Nøde guest dns' -e 'Nøde guest dhcp' -e 'ct state' -e 'ct status' -e 'jump accept_from_guest' | grep -q .; then
  fail "guests can reach more than DNS and DHCP on the router: $(grep accept /tmp/fw.input_guest)"
fi
echo "$rule" | grep -q '169.254.0.0/16' || fail "the private-nets rule must cover link-local"
grep 'Nøde guest dns' /tmp/fw.nft | grep -q tcp || fail "guest DNS must be allowed over TCP: $(grep 'Nøde guest dns' /tmp/fw.nft)"

echo "== limits: stopped by host"
/usr/sbin/nod-limits
[ "$(sed -n 1p /tmp/node-state)" = "stopped by host" ] || fail "state: $(sed -n 1p /tmp/node-state)"
want wireless.node_ap_radio0.disabled 1

echo "== limits: sharing"
uci set node.settings.active=1; uci commit node
/usr/sbin/nod-limits
[ "$(sed -n 1p /tmp/node-state)" = sharing ] || fail "state: $(sed -n 1p /tmp/node-state)"
want wireless.node_ap_radio0.disabled 0

echo "== limits: outside sharing hours"
other=$(( ( $(date +%H | sed 's/^0//') + 3 ) % 24 ))
uci set node.settings.hours="$other"; uci commit node
/usr/sbin/nod-limits
[ "$(sed -n 1p /tmp/node-state)" = "outside sharing hours" ] || fail "state: $(sed -n 1p /tmp/node-state)"
want wireless.node_ap_radio0.disabled 1
uci set node.settings.hours=''; uci commit node

echo "== limits: daily limit reached"
uci set node.settings.daily_mb=0; uci commit node
/usr/sbin/nod-limits
[ "$(sed -n 1p /tmp/node-state)" = "daily limit reached" ] || fail "state: $(sed -n 1p /tmp/node-state)"
want wireless.node_ap_radio0.disabled 1
uci set node.settings.daily_mb=lots; uci commit node
/usr/sbin/nod-limits || fail "nod-limits broke on a non-numeric daily_mb"
[ "$(sed -n 1p /tmp/node-state)" = sharing ] || fail "state with a bad daily_mb: $(sed -n 1p /tmp/node-state)"
uci set node.settings.daily_mb=500; uci commit node
/usr/sbin/nod-limits
want wireless.node_ap_radio0.disabled 0

echo "== sync with the app unreachable keeps settings and still applies limits"
uci set node.settings.api=http://127.0.0.1:9; uci commit node
NOD_UPDATE=/nonexistent /usr/sbin/nod-sync
want node.settings.active 1
[ "$(sed -n 1p /tmp/node-state)" = sharing ] || fail "state after sync: $(sed -n 1p /tmp/node-state)"

echo "== sync and update against a stand-in Nøde site (uhttpd)"
# The package mirror is sometimes slow from CI, so try a few times before skipping.
for try in 1 2 3; do
  command -v curl >/dev/null 2>&1 && break
  opkg update >/tmp/opkg.log 2>&1 && opkg install curl >>/tmp/opkg.log 2>&1 && break
  sleep 5
done
if ! command -v curl >/dev/null 2>&1; then
  echo "opkg couldn't install curl:"; tail -15 /tmp/opkg.log
  # CI sets REQUIRE_CURL=1 so these tests can't be skipped without anyone noticing.
  [ "${REQUIRE_CURL:-0}" != 1 ] || fail "curl is required for the sync, update and installer tests"
fi
if command -v curl >/dev/null 2>&1; then
  site=/tmp/site; mkdir -p "$site/api/router" "$site/firmware/openwrt"
  printf '%s' '{"hotspot":"hs_e2e","name":"E2E","ssid":"Nøde Café","active":false,"limits":{"maxMbps":25,"dailyMb":900,"hours":[8,9,10],"maxTempC":42},"poll":300}' > "$site/api/router/config"
  # The site serves new scripts: a nod-limits that marks itself, and the rest as they are.
  cp ./nod-sync.sh ./nod-update.sh ./nod-status.sh "$site/firmware/openwrt/"
  printf '%s' '{"ok":true}' > "$site/healthz"
  { cat ./nod-limits.sh; echo '# e2e-updated'; } > "$site/firmware/openwrt/nod-limits.sh"
  (cd "$site/firmware/openwrt" && sha256sum nod-limits.sh nod-sync.sh nod-update.sh nod-status.sh > SHA256SUMS)
  uhttpd -f -p 127.0.0.1:8099 -h "$site" & sleep 1
  uci set node.settings.api=http://127.0.0.1:8099; uci commit node
  rm -f /tmp/node-updated
  uci -q delete sqm.node_guest.eqdisc_opts; uci -q delete sqm.node_guest.iqdisc_opts; uci commit sqm   # a router set up before fair sharing
  uci -q delete firewall.node_guest_nolan.proto; uci commit firewall                                     # and before the all-protocols fix
  uci -q delete wireless.node_ap_radio0.bridge_isolate; uci commit wireless                              # and before radios were kept apart
  uci set firewall.node_guest_dns.proto=udp; uci commit firewall                                         # and before DNS over TCP
  uci del_list firewall.node_guest_nolan.dest_ip=100.64.0.0/10; uci del_list firewall.node_guest_nolan.dest_ip=169.254.0.0/16; uci commit firewall
  /usr/sbin/nod-sync
  want firewall.node_guest_nolan.proto all
  want wireless.node_ap_radio0.bridge_isolate 1
  want firewall.node_guest_dns.proto "tcp udp"
  want firewall.node_guest_nolan.dest_ip "192.168.0.0/16 172.16.0.0/12 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16"
  /usr/sbin/nod-sync; want firewall.node_guest_nolan.dest_ip "192.168.0.0/16 172.16.0.0/12 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16"   # no duplicates
  want sqm.node_guest.eqdisc_opts dual-dsthost
  want sqm.node_guest.iqdisc_opts dual-srchost
  want node.settings.active 0
  want node.settings.max_mbps 25
  want node.settings.daily_mb 900
  want node.settings.hours "8 9 10"
  want sqm.node_guest.download 25000
  want wireless.node_ap_radio0.ssid "Nøde Café"
  want wireless.node_ap_radio0.disabled 1
  # 20 characters (the app allows 32) but 36 bytes, over Wi-Fi's 32; a newline would break the radio's config.
  for bad in 'Кафе на углу улицы д' 'Nøde\nssid=evil'; do
    printf '{"hotspot":"hs_e2e","name":"E2E","ssid":"%s","active":false,"limits":{"maxMbps":25,"dailyMb":900,"hours":[8,9,10]}}' "$bad" > "$site/api/router/config"
    NOD_UPDATE=/nonexistent /usr/sbin/nod-sync
    want wireless.node_ap_radio0.ssid "Nøde Café"
  done
  printf '%s' '{"hotspot":"hs_e2e","name":"E2E","ssid":"Nøde Café","active":false,"limits":{"maxMbps":25,"dailyMb":900,"hours":[8,9,10]}}' > "$site/api/router/config"
  grep -q '# e2e-updated' /usr/sbin/nod-limits || fail "nod-update didn't install the newer nod-limits"
  echo tampered >> "$site/firmware/openwrt/nod-sync.sh"
  cp /usr/sbin/nod-sync /tmp/sync.before
  rm -f /tmp/node-updated; /usr/sbin/nod-update
  cmp -s /usr/sbin/nod-sync /tmp/sync.before || fail "a tampered nod-sync was installed"
  uci set node.settings.active=1; uci set node.settings.hours=''; uci commit node

  echo "== signed updates (usign)"
  command -v usign >/dev/null 2>&1 || fail "no usign in the image (OpenWrt uses it for its own packages)"
  # scripts/sign-firmware.mjs writes usign's format; CI drops a throwaway-key signature in test/.signed.
  if [ -d /fw/test/.signed ]; then
    usign -V -q -p /fw/test/.signed/test.pub -m /fw/test/.signed/SHA256SUMS -x /fw/test/.signed/SHA256SUMS.sig \
      || fail "usign rejects a signature made by scripts/sign-firmware.mjs"
    { cat /fw/test/.signed/SHA256SUMS; echo changed; } > /tmp/sums.changed
    ! usign -V -q -p /fw/test/.signed/test.pub -m /tmp/sums.changed -x /fw/test/.signed/SHA256SUMS.sig \
      || fail "usign accepted that signature for a changed file"
  elif [ "${REQUIRE_CURL:-0}" = 1 ]; then
    fail "CI should have written test/.signed (node scripts/sign-firmware.mjs --selftest)"
  fi
  s="$site/firmware/openwrt"
  usign -G -s /tmp/rel.sec -p /tmp/rel.pub -c "e2e release key"
  usign -G -s /tmp/other.sec -p /tmp/other.pub -c "someone else's key"
  publish() { # publish <marker>: a nod-status that marks itself, with fresh SHA256SUMS
    cp ./nod-sync.sh "$s/nod-sync.sh"; { cat ./nod-status.sh; echo "# $1"; } > "$s/nod-status.sh"
    cp /tmp/rel.pub "$s/node-release.pub"
    (cd "$s" && sha256sum nod-limits.sh nod-sync.sh nod-update.sh nod-status.sh node-release.pub > SHA256SUMS)
    rm -f "$s/SHA256SUMS.sig"
  }
  rm -rf /etc/node
  publish e2e-signed-1; usign -S -m "$s/SHA256SUMS" -s /tmp/rel.sec -x "$s/SHA256SUMS.sig"
  /usr/sbin/nod-update
  cmp -s /etc/node/release.pub /tmp/rel.pub || fail "the release key offered by the site wasn't pinned"
  grep -q '# e2e-signed-1' /usr/sbin/nod-status || fail "a signed release wasn't installed"
  publish e2e-signed-2
  /usr/sbin/nod-update
  ! grep -q '# e2e-signed-2' /usr/sbin/nod-status || fail "an unsigned release was installed after the key was pinned"
  usign -S -m "$s/SHA256SUMS" -s /tmp/other.sec -x "$s/SHA256SUMS.sig"
  /usr/sbin/nod-update
  ! grep -q '# e2e-signed-2' /usr/sbin/nod-status || fail "a release signed by another key was installed"
  cp /tmp/other.pub "$s/node-release.pub"; (cd "$s" && sha256sum nod-limits.sh nod-sync.sh nod-update.sh nod-status.sh node-release.pub > SHA256SUMS)
  usign -S -m "$s/SHA256SUMS" -s /tmp/other.sec -x "$s/SHA256SUMS.sig"
  /usr/sbin/nod-update
  cmp -s /etc/node/release.pub /tmp/rel.pub || fail "the site replaced the pinned release key"
  ! grep -q '# e2e-signed-2' /usr/sbin/nod-status || fail "a release signed by a swapped-in key was installed"
  publish e2e-signed-3; usign -S -m "$s/SHA256SUMS" -s /tmp/rel.sec -x "$s/SHA256SUMS.sig"
  /usr/sbin/nod-update
  grep -q '# e2e-signed-3' /usr/sbin/nod-status || fail "a correctly signed release wasn't installed"
  rm -rf /etc/node "$s/node-release.pub" "$s/SHA256SUMS.sig"
  (cd "$s" && sha256sum nod-limits.sh nod-sync.sh nod-update.sh nod-status.sh > SHA256SUMS)

  echo "== a revoked key stops sharing"
  revoked=/tmp/revoked; mkdir -p "$revoked/api/router"
  # A CGI stand-in for the app answering 401, as it does once a router is unpaired or its hotspot deleted.
  cat > "$revoked/api/router/config" <<'CGI'
#!/bin/sh
printf 'Status: 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{"error":"Unknown router key."}'
CGI
  chmod 755 "$revoked/api/router/config"
  uhttpd -f -p 127.0.0.1:8098 -h "$revoked" -x /api/router & sleep 1
  uci set node.settings.api=http://127.0.0.1:8098; uci commit node
  NOD_UPDATE=/nonexistent /usr/sbin/nod-sync
  want node.settings.active 0
  want wireless.node_ap_radio0.disabled 1
  /usr/sbin/nod-status | grep -q "refused the key" || fail "status should explain a refused key"
  uci set node.settings.api=http://127.0.0.1:8099; uci set node.settings.active=1; uci commit node
  /usr/sbin/nod-limits

  echo "== installer refuses a tampered download, then installs a good one"
  inst="$site/inst/firmware/openwrt"; mkdir -p "$inst"
  cp ./nod-setup.sh ./nod-limits.sh ./nod-sync.sh ./nod-update.sh ./nod-status.sh "$inst/"
  (cd "$inst" && sha256sum nod-setup.sh nod-limits.sh nod-sync.sh nod-update.sh nod-status.sh > SHA256SUMS)
  echo '# tampered' >> "$inst/nod-setup.sh"
  cp /etc/config/wireless /tmp/wireless.before
  ROLE=home NODE_API=http://127.0.0.1:8099/inst sh ./nod-install.sh 2>/tmp/inst.err && fail "the installer ran a tampered nod-setup"
  grep -q "checksum mismatch" /tmp/inst.err || fail "installer error: $(cat /tmp/inst.err)"
  cmp -s /etc/config/wireless /tmp/wireless.before || fail "a refused install changed the Wi-Fi config"
  cp ./nod-setup.sh "$inst/nod-setup.sh"
  ROLE=home NODE_API=http://127.0.0.1:8099/inst sh ./nod-install.sh >/dev/null
  want node.settings.api http://127.0.0.1:8099/inst
  want node.settings.key nr_e2etestkeye2etestkey00
  cmp -s /usr/sbin/nod-limits ./nod-limits.sh || fail "the installer didn't install nod-limits"
  uci set node.settings.api=http://127.0.0.1:8099; uci commit node
else
  echo "(skipped: no curl and opkg couldn't install it)"
fi

echo "== status"
/usr/sbin/nod-status > /tmp/status.txt
grep -q "paired:          yes" /tmp/status.txt || fail "status should say paired"
if command -v curl >/dev/null 2>&1; then grep -q "Last sync:" /tmp/status.txt || fail "status should say when the router last synced"; fi
! grep -q nr_e2etestkey /tmp/status.txt || fail "status must not print the key"
if command -v curl >/dev/null 2>&1; then grep -q "App reachable:     yes" /tmp/status.txt || fail "status should reach the stand-in app"; fi
cat /tmp/status.txt

echo "== setup again keeps the key"
ROLE=home sh ./nod-setup.sh
want node.settings.key nr_e2etestkeye2etestkey00
[ "$(grep -c nod- /etc/crontabs/root)" = 1 ] || fail "re-running setup duplicated the cron line"

echo "== uninstall"
sh ./nod-uninstall.sh
gone wireless.node_ap_radio0
gone network.guest
gone dhcp.guest
gone firewall.node_guest
gone firewall.node_guest_nolan
gone sqm.node_guest
want wireless.default_radio0.ssid HomeNet
[ ! -e /etc/config/node ] || fail "/etc/config/node should be removed"
[ ! -e /tmp/node-synced ] || fail "/tmp/node-synced should be removed"
! grep -q nod- /etc/crontabs/root || fail "cron line should be removed"
for b in nod-limits nod-sync nod-update nod-status; do [ ! -e "/usr/sbin/$b" ] || fail "/usr/sbin/$b should be removed"; done

echo "== mesh: relay and gateway"
uci set wireless.radio1=wifi-device; uci set wireless.radio1.type=mac80211; uci commit wireless
MESH=1 ROLE=relay sh ./nod-setup.sh 2>/dev/null && fail "a relay without MESH_KEY should be refused" || true
MK=meshkey-meshkey-meshkey-meshkey-0001
MESH=1 MESH_KEY=$MK ROLE=relay sh ./nod-setup.sh
want wireless.node_mesh_radio0.mode mesh
want wireless.node_mesh_radio0.encryption sae
want wireless.node_mesh_radio0.key "$MK"
want wireless.node_mesh_radio1.mesh_id nodemesh
want wireless.node_ap_radio1.ssid "Nøde"
want network.guest.proto none
want dhcp.guest.ignore 1
gone firewall.node_guest_wan
MESH=1 MESH_KEY=$MK ROLE=gateway sh ./nod-setup.sh
want network.guest.proto static
want network.guest.ipaddr 10.77.0.1
want firewall.node_guest_wan.dest wan
gone dhcp.guest.ignore
sh ./nod-uninstall.sh
gone wireless.node_mesh_radio0
gone wireless.node_mesh_radio1
gone wireless.node_ap_radio1

echo "ALL OK"
