#!/bin/bash
# Exercise actual systemd BPF for the egress deny set, in a fresh private fixture netns.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
self=$(realpath "$0"); dir=$(dirname "$self")
source "$dir/require-offline-guest.sh"
jb_require_offline_guest || { echo 'BLOCKED: requires a disposable no-NIC systemd guest, not OCI' >&2; exit 1; }
work=$(mktemp -d)
pid=
cleanup(){ if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  [[ ! -f $work/ready ]] || unlink "$work/ready"; rmdir "$work"; }
trap cleanup EXIT
# Fixture only, no host service, socket or default route. Its namespace exists until owned PID exits.
unshare --net --mount --propagation private python3 -B - "$work/ready" <<'PY' &
import pathlib,socket,subprocess,sys
subprocess.run(['ip','link','set','lo','up'],check=True)
subprocess.run(['ip','addr','add','192.0.2.25/32','dev','lo'],check=True)
s=socket.socket();s.bind(('192.0.2.25',18081));s.listen()
pathlib.Path(sys.argv[1]).touch(exist_ok=False)
while True:
    c,_=s.accept()
    with c:c.sendall(b'JB')
PY
pid=$!
for _ in {1..120};do [[ -f $work/ready ]] && break; sleep .025;done
[[ -f $work/ready && $(readlink "/proc/$pid/ns/net") != "$(readlink /proc/self/ns/net)" ]] || exit 1
src="$dir/../systemd/jarvis-browser-egress.service"
deny=$(sed -n 's/^IPAddressDeny=//p' "$src" | paste -sd ' ')
allow=$(sed -n 's/^IPAddressAllow=//p' "$src" | paste -sd ' ')
[[ -n $deny && $allow == 198.18.235.2/32 ]]
run_probe(){
    local expect=$1;shift
    systemd-run --quiet --pipe --wait --collect -p "NetworkNamespacePath=/proc/$pid/ns/net" \
      -p NoNewPrivileges=yes -p User=nobody "$@" /usr/bin/python3 -IB -c '
import socket,sys
ok=False
try:
 with socket.create_connection(("192.0.2.25",18081),timeout=1) as s:ok=s.recv(2)==b"JB"
except OSError:pass
sys.exit(0 if ok==(sys.argv[1]=="allow") else 1)' "$expect"
}
run_probe allow
run_probe deny -p "IPAddressDeny=$deny" -p "IPAddressAllow=$allow"
run_probe allow
echo 'PASS actual systemd cgroup address filter: synthetic TCP fixture reachable, denied, reachable.'
