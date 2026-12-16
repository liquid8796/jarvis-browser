# Offline Linux firewall verification

Run on 2026-11-24 UTC in a disposable guest on the Windows project workstation. The guest's serial receipt and QEMU's exit status confirmed both gates:

```text
BEGIN:lab-net
PASS offline synthetic UID denial and worker proxy-only reachability; no live probes.
EXIT:lab-net:0
BEGIN:lab-cgroup
PASS actual systemd cgroup address filter: synthetic TCP fixture reachable, denied, reachable.
EXIT:lab-cgroup:0
GATE_RECEIPT:net=0;cgroup=0
reboot: Power down
```

- **lab-net:** exercised the actual nftables kernel rules, the pre-filter synthetic responder, permitted worker-to-proxy TCP, blocked direct worker path, independent egress UID denial, unaffected unrelated UID, and detection after loss of the lab's own host-side rules. “Host” in this harness is a namespace inside the guest, not Windows or OCI.
- **lab-cgroup:** three transient systemd services demonstrated that the synthetic responder is reachable before the unit's IP fence, denied with the fence, then reachable again without it. No connections targeted real host, private services, public websites, DNS or metadata.
- **Environment:** QEMU 11.1.0 (v11.1.0-12130-ge470268ff4), TCG only, two vCPUs and 2 GiB RAM. Windows binaries extracted from the [QEMU-linked Windows distributor](https://qemu.weilnetz.de/w64/2026/); no installer ran. Vendor SHA-512: `5bcf9eed634e8575a37b74f445af41a2fe4106da512d0c30c368301d4c105037fdfab40a5287367a28a957624cddebbc8c07e16c88ab6634f554cdf3d16bf543`. Boot used read-only firmware code, disposable UEFI variables, a disposable overlay based on the read-only image, and a locally generated read-only NoCloud ISO. QEMU used `-nodefaults -nic none`, no shared host filesystem, no forwarded port, and a serial log; the guest reported **only** loopback. QEMU returned exit 0 and left no active child process.
- **Guest:** [Canonical Noble cloud image release 20261017](https://cloud-images.ubuntu.com/releases/noble/release-20261017/), Ubuntu 24.04.5 LTS x86_64, Linux 6.8.0-147-generic, nftables 1.0.9, systemd 255.4-1ubuntu8.18, bpftool 7.4.0. Image SHA-256: `04e8f2461a16a44e78a370284471f29616cdd9baf1893df25807b71f985b6c94`. The signed checksum manifest verified with Canonical's published UEC signing-key fingerprint `D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81`.
- **Fixture archive SHA-256:** `be358d2b8797abf6c0b783ed742fddb61ebc4ded382095aea6e4345b7db0817d` (verified by guest against the Windows build of the seed). The first run proved the cgroup gate, but revealed that a nested network namespace can inherit a sysfs mount that does not show its veth. The current gate uses a namespace-relative, bounded iproute2 netlink query and rejects wrong-name/missing/ambiguous/invalid interface indices. The second run proved both gates.

This evidence covers the **offline nftables and systemd cgroup fixtures on x86_64**. It does not certify the ARM64 deployment, OCI's active routes/filters/units, live watcher startup and cgroup identity, Chromium/AppArmor or clipboard, runtime performance, public TLS, or ChatGPT compatibility. Keep those separately gated. The Windows lab touched no OCI service, file or policy.
