#!/bin/bash
# Creates only synthetic endpoints in an isolated, no-uplink kernel lab. NEVER run on OCI.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[[ $EUID == 0 && ${JARVIS_OFFLINE_LAB:-} == YES ]] || { echo 'Disposable owned offline Ubuntu lab + root + JARVIS_OFFLINE_LAB=YES required' >&2; exit 1; }
self=$(realpath "$0"); SRC=$(dirname "$(dirname "$self")")/network
if [[ ${1:-} != --inside ]]; then
  source "$(dirname "$self")/require-offline-guest.sh"
  jb_require_offline_guest || { echo 'BLOCKED: needs an already offline no-NIC disposable systemd guest' >&2; exit 1; }
  exec unshare --mount --net --ipc --propagation private --fork bash "$self" --inside
fi
# Even manual --inside on an ordinary host must abort before touching anything.
[[ $(readlink /proc/self/ns/net) != "$(readlink /proc/1/ns/net)" &&
   $(readlink /proc/self/ns/mnt) != "$(readlink /proc/1/ns/mnt)" &&
   "$(ip -o link show | wc -l)" == 1 && -e /sys/class/net/lo &&
   -z "$(ip -4 route show default)" && -z "$(ip -6 route show default)" ]] || exit 1
mount -t tmpfs -o mode=755,nodev,nosuid tmpfs /run
mkdir -p /run/netns /run/jb-lab
uid=$(id -u nobody); gid=$(id -g nobody)
python3 -B - "$SRC" "$uid" <<'PY'
import sys
sys.path.insert(0,sys.argv[1])
from render import render
cfg={'dns4':'9.9.9.9','deny_ips':['158.180.59.36']}
open('/run/jb-lab/host.nft','w').write(render(cfg,int(sys.argv[2]))[0])
PY
# No default route anywhere. The documentation address exists ONLY on the fixture veth.
ip netns add jb-browser
ip netns add jb-fixture
ip link add jb-h0 type veth peer name jb-w0 netns jb-browser
ip link add jb-lab0 type veth peer name jb-lab1 netns jb-fixture
ip addr add 198.18.235.1/30 dev jb-h0
ip -n jb-browser addr add 198.18.235.2/30 dev jb-w0
ip addr add 192.0.2.6/30 dev jb-lab0
ip -n jb-fixture addr add 192.0.2.5/30 dev jb-lab1
ip link set jb-h0 up; ip -n jb-browser link set jb-w0 up
ip link set jb-lab0 up; ip -n jb-fixture link set jb-lab1 up
# Static response: never accepts, logs or interprets user input. Tests only TCP connect.
cat >/run/jb-lab/listen.py <<'PY'
import os,socket,sys
s=socket.socket();s.bind((sys.argv[1],int(sys.argv[2])));s.listen()
open(sys.argv[3],"x").close()
while True:
    c,_=s.accept();c.close()
PY
cat >/run/jb-lab/connect.py <<'PY'
import socket,sys
ok=False
try:
    with socket.create_connection((sys.argv[1],int(sys.argv[2])),timeout=1):ok=True
except OSError:pass
sys.exit(0 if ok==(sys.argv[3]=='allow') else 1)
PY
ip netns exec jb-fixture python3 /run/jb-lab/listen.py 192.0.2.5 80 /run/jb-lab/fixture.ready &
p1=$!
mkdir /run/jb-lab/proxy; chown "$uid:$gid" /run/jb-lab/proxy
setpriv --reuid "$uid" --regid "$gid" --clear-groups python3 /run/jb-lab/listen.py 198.18.235.1 18080 /run/jb-lab/proxy/proxy.ready &
p2=$!
trap 'kill "$p1" "$p2" 2>/dev/null || true; wait 2>/dev/null || true' EXIT
for _ in {1..100};do [[ -f /run/jb-lab/fixture.ready && -f /run/jb-lab/proxy/proxy.ready ]] && break;sleep .03;done
[[ -f /run/jb-lab/fixture.ready && -f /run/jb-lab/proxy/proxy.ready ]]
as_proxy(){ setpriv --reuid "$uid" --regid "$gid" --clear-groups python3 /run/jb-lab/connect.py "$@"; }
as_worker(){ ip netns exec jb-browser python3 /run/jb-lab/connect.py "$@"; }
# RED precondition: fake otherwise-denied HTTP listener is demonstrably reachable with no rules.
as_proxy 192.0.2.5 80 allow
as_worker 198.18.235.1 18080 allow
# GREEN: independent kernel drops, with no real proxy app or metadata/host probes involved.
nft -c -f /run/jb-lab/host.nft; nft -f /run/jb-lab/host.nft
ip netns exec jb-browser nft -c -f "$SRC/worker.nft"
ip netns exec jb-browser nft -f "$SRC/worker.nft"
as_proxy 192.0.2.5 80 deny
python3 /run/jb-lab/connect.py 192.0.2.5 80 allow
as_worker 198.18.235.1 18080 allow
as_worker 192.0.2.5 80 deny
mkdir /run/jarvis-browser-network
stat -Lc '%d:%i' /run/netns/jb-browser > /run/jarvis-browser-network/ns.id
ip -j link show dev jb-h0 | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["ifindex"])' >/run/jarvis-browser-network/link.id
nft -sn list table inet jb_host | sha256sum | cut -d' ' -f1 >/run/jarvis-browser-network/host.sha
ip netns exec jb-browser nft -sn list table inet jb_worker | sha256sum | cut -d' ' -f1 >/run/jarvis-browser-network/worker.sha
# Pure read-only check function, never run the live daemon/cgroup revoke method from this lab.
(cd "$SRC"; python3 -B -c 'from watch import check_kernel;check_kernel()')
nft delete table inet jb_host
if (cd "$SRC"; python3 -B -c 'from watch import check_kernel;check_kernel()' 2>/dev/null); then echo 'FAIL drift undetected' >&2; exit 1; fi
echo 'PASS offline synthetic UID denial and worker proxy-only reachability; no live probes.'
