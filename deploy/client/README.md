# First owner login (Windows)

Use this only after the operator confirms that the preinstalled helper and the exact OCI host key are trusted. On the owner's Windows machine, in a normal interactive PowerShell console:

```powershell
Set-Location D:\Project\tools\Jarvis\jarvis-browser
.\deploy\client\Set-JarvisBrowserOwner.ps1
```

Choose and confirm a unique 16–256 UTF-8-byte password at the two hidden prompts. Do not paste it into a chat, command, argument, environment variable, agent shell, or support log. The script passes password bytes to the installed Node 24.18.0 hash utility over a local stdin pipe; only the scrypt verifier crosses the strict SSH connection. It does not print the password or verifier or write either locally. The handoff wipes its mutable temporary buffers on exit where possible; this is not an assurance about OS paging, process dumps, or a compromised computer.

The fixed identity must already work noninteractively for `ubuntu@158.180.59.36` on port 22, and the host key for that address must already be trusted in local `~/.ssh/known_hosts`. The script does not use ssh-agent or offer an interactive SSH or sudo password fallback. Do not add a new host key without verifying it independently.

The operator must ensure the release and fixed Python helper are root-owned and not writable by the SSH account, create **a real root:root mode 0700** `/etc/jarvis-browser` directory, and confirm sudo does not record this exact helper's stdin/stdout. The helper reads one canonical verifier to EOF, precludes overwriting an existing file or symlink, and installs `/etc/jarvis-browser/owner.hash` as root:root 0600. It does not start, restart, enable, or publish a service. A failed or interrupted SSH command is not proof that the destination is absent. Check metadata without reading file contents before retrying. Use the documented rotation workflow rather than deleting an existing credential.

Synthetic local checks: `deploy/tests/owner-client.test.ps1` only runs Node and evaluates OpenSSH configuration without a connection; `python -B deploy/tests/owner_client_test.py` includes an atomic no-replace check when run as root in a disposable POSIX lab. Neither check installs anything under `/etc`.

