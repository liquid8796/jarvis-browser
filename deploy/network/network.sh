#!/bin/bash
# Root-only systemd helper. Never change NAT, forwarding, parent base chains or shared sysctls.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 022
D=/run/jarvis-browser-network
SRC=/opt/jarvis-browser/current/deploy/network
NS=jb-browser
die(){ printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 && -d $D && $(stat -c %u:%a "$D") == 0:755 ]] || die "unsafe runtime directory"
digest(){ sha256sum | cut -d' ' -f1; }
case "${1:-}" in
up)
  [[ ! -e $D/ready && ! -e $D/ns.id ]] || die "stale ownership markers; inspect before starting"
  declare -A seen=()
  for id in jb-worker jb-egress jb-gateway; do
    uid=$(id -u "$id"); [[ $uid != 0 && -z ${seen[$uid]:-} ]] || die "project IDs must be dedicated and distinct"
    seen[$uid]=yes; ! pgrep -u "$id" >/dev/null || die "project user already active"
  done
  [[ ! -e /run/netns/$NS && ! -e /sys/class/net/jb-h0 && ! -e /sys/class/net/jb-w0 ]] || die "project names in use"
  tables=$(nft list tables); ! grep -Fxq 'table inet jb_host' <<<"$tables" || die "project table already exists"
  # Abort on any overlap with a non-default host route, even through secondary route tables.
  ip -4 -j route show table all | python3 -c 'import sys,json,ipaddress as a;t=a.ip_network("198.18.235.0/30");sys.exit(any(t.overlaps(a.ip_network(r["dst"],strict=False)) for r in json.load(sys.stdin) if r.get("dst") not in (None,"default","0.0.0.0/0")))'
  python3 "$SRC/render.py" /etc/jarvis-browser/policy.json "$D"
  nft -c -f "$D/host.nft"
  ip netns add "$NS"
  stat -Lc '%d:%i' "/run/netns/$NS" > "$D/ns.id"
  ip link add jb-h0 type veth peer name jb-w0 netns "$NS"
  cat /sys/class/net/jb-h0/ifindex > "$D/link.id"
  ip netns exec "$NS" nft -f "$SRC/worker.nft"
  nft -f "$D/host.nft"
  nft -sn list table inet jb_host | digest > "$D/host.sha"
  ip netns exec "$NS" nft -sn list table inet jb_worker | digest > "$D/worker.sha"
  # Fresh namespace/link only. No gateway, no IPv6, not even a loopback TCP path.
  ip netns exec "$NS" sysctl -qw net.ipv6.conf.all.disable_ipv6=1
  ip netns exec "$NS" sysctl -qw net.ipv6.conf.default.disable_ipv6=1
  sysctl -qw net.ipv6.conf.jb-h0.disable_ipv6=1
  ip address add 198.18.235.1/30 dev jb-h0
  ip -n "$NS" address add 198.18.235.2/30 dev jb-w0
  ip link set jb-h0 up
  ip -n "$NS" link set jb-w0 up
  touch "$D/ready"
  ;;
down)
  for id in jb-worker jb-egress jb-gateway; do ! pgrep -u "$id" >/dev/null || die "refuse cleanup: project user still active"; done
  [[ -f $D/ns.id && $(stat -Lc '%d:%i' "/run/netns/$NS") == "$(cat "$D/ns.id")" &&
     $(cat /sys/class/net/jb-h0/ifindex) == "$(cat "$D/link.id")" ]] || die "ownership changed; no cleanup"
  [[ -z $(ip netns pids "$NS") ]] || die "namespace still in use"
  [[ $(nft -sn list table inet jb_host | digest) == "$(cat "$D/host.sha")" ]] || die "policy drift; no cleanup"
  ip link del jb-h0
  ip netns del "$NS"
  nft delete table inet jb_host
  for f in ready ns.id link.id host.sha worker.sha host.nft resolv.conf egress.env; do [[ ! -f $D/$f ]] || unlink "$D/$f"; done
  ;;
*) die "use up or down";;
esac
