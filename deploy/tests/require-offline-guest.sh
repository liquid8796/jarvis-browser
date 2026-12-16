#!/bin/bash
# Source before any mutation or systemd transient job. Only an already isolated no-NIC VM.
jb_require_offline_guest() {
  [[ $EUID == 0 && ${JARVIS_OFFLINE_LAB:-} == YES ]] || return 1
  systemd-detect-virt --vm --quiet || return 1
  [[ $(cat /proc/1/comm) == systemd && $(readlink /proc/self/ns/net) == "$(readlink /proc/1/ns/net)" ]] || return 1
  [[ $(ip -o link show | wc -l) == 1 && "$(ip -j link show | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["ifname"])')" == lo ]] || return 1
  [[ -z $(ip -4 route show default) && -z $(ip -6 route show default) ]] || return 1
  ! systemctl -q is-active jarvis-mcp-server.service || return 1
}
