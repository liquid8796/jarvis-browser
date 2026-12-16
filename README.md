# Jarvis Browser

A private, one-owner web browser. Chromium runs on the server; the client draws the active tab and sends the owner's manual inputs. The client never loads destination-site resources. This is not a remote desktop, browser-automation API or public proxy.

## Development

Use Node 24. On Windows, run `npm.cmd` if PowerShell blocks `npm.ps1`.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run test:e2e
```

The frontend builds to `dist/web`. Automated tests use owned loopback fixtures and isolated browser profiles. They don't sign in to ChatGPT or touch the user's system clipboard.

- `apps/web`: Vietnamese browser UI, input/IME, clipboard, remote viewport.
- `apps/gateway`: session, origin and channel guards; private worker transport.
- `apps/worker`: sandboxed Chromium tabs/profiles, frames, input and isolated X11 clipboard.
- `apps/egress`: public IP/port validation, direct literal dialing, custom denial ranges.
- `packages/protocol`: strict manual messages and the binary frame contract.
- `deploy`: native systemd, scoped network rules, readiness and rollback.

## Release

Follow the [runbook](docs/runbook.md) and [verification record](docs/release-verification.md). The sample Caddy fragment is not an installation instruction. No Docker, host desktop, public proxy, debug port or changes to existing Jarvis MCP services. Check [ChatGPT owner acceptance](docs/chatgpt-owner-acceptance.md) separately from fixtures.

[Approved design](docs/superpowers/specs/2026-11-24-jarvis-browser-v1-design.md) · [Implementation plan](docs/superpowers/plans/2026-11-24-jarvis-browser-v1.md)
