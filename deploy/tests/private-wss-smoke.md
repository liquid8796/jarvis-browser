# Private TLS/WSS smoke on the real Linux gateway and worker

Use only a dedicated, privately staged release running a stage-specific synthetic owner hash, not a real owner's active gateway. From the release directory, the staging operator can prepare inputs under a fresh private directory:

```sh
umask 077
stage_dir=$(mktemp -d /tmp/jb-wss.XXXXXXXXXX)
host=jarvis-browser.158.180.59.36.sslip.io
openssl rand -hex 24 > "$stage_dir/owner-pass"
openssl req -new -x509 -newkey rsa:2048 -nodes -sha256 -days 1 \
  -subj "/CN=$host" -addext "subjectAltName=DNS:$host" \
  -keyout "$stage_dir/tls-key.pem" -out "$stage_dir/tls-cert.pem"
chmod 0600 "$stage_dir/owner-pass" "$stage_dir/tls-key.pem" "$stage_dir/tls-cert.pem"
runtime/bin/node --import tsx apps/gateway/src/owner-hash.ts \
  < "$stage_dir/owner-pass" > "$stage_dir/owner.hash"
```

Use the authorized staging credential provisioning mechanism to make the gateway use the synthetic hash. Do not copy the plaintext into the release or project configuration, print the password or hash, or reuse the password for a real account. Never install the fixture certificate into a global trust store. After the gateway is healthy locally:

```sh
JB_PRIVATE_SMOKE_APPROVED=1 runtime/bin/node deploy/tests/private-wss-smoke.mjs "$stage_dir" 90
```

The harness binds an ephemeral IPv4 loopback-only TLS listener and forwards only its fixed routes to the actual 127.0.0.1:18479 gateway. Its client trusts only the fixture certificate and requires the configured DNS name. It checks anonymous and wrong-origin rejections, the secure host-only owner cookie, authenticated control/frames channels, the viewport ACK and a matching binary JPEG envelope from actual blank Chromium, followed by logout and both channel revocations. It never visits an internet site, probes metadata, or changes Caddy, systemd, cloud network state, browser policy or DNS.

When the output says READY_FOR_LIVE_GATE, use a second already-authorized local console to run `python3 -B deploy/tests/live-gate.py` with the privileged staging operator account. The renderer stays active during the hold (default 90 seconds, maximum 180 seconds) and is then logged out. If the harness blocks, stops or disconnects, confirm the synthetic session was revoked and the staging process/renderer is gone. Revoke or replace the synthetic credential and dispose of the private files once staging concludes. A pass does not attest to public TLS, edge routing, websites, performance or kernel/cgroup introspection.

Harness development fixture only: `node --import tsx --test deploy/tests/private-wss-smoke.test.mjs` requires an installed OpenSSL CLI and local Chromium. It runs actual Chromium and Fastify over TLS/WSS via an in-process worker adapter and owned fixture, not the Linux worker service/IPC. On Windows, JB_SMOKE_FIXTURE_OPENSSL can point to an already installed OpenSSL CLI.
