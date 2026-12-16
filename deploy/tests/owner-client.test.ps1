# Synthetic only. Never connects to SSH or prompts for a password.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\client\Set-JarvisBrowserOwner.ps1')
$synthetic = [Text.Encoding]::UTF8.GetBytes('du lieu gia lap - 0123456789')
$verifier = $null
try {
    $verifier = New-JbVerifier $synthetic
    if ($verifier.Length -ne 77 -or -not (Test-JbVerifier $verifier)) { throw 'Invalid verifier bytes from real owner hash utility.' }
    $verifier[50] = 32
    if (Test-JbVerifier $verifier) { throw 'Verifier accepted a non-base64url byte.' }
    $flags = Get-JbSshArguments
    foreach ($required in @('-F', 'none', '-T', 'StrictHostKeyChecking=yes', 'BatchMode=yes', 'IdentityAgent=none', 'ClearAllForwardings=yes', 'ubuntu@158.180.59.36', 'sudo -n -- /usr/bin/python3 -IB /opt/jarvis-browser/current/deploy/client/install-owner-hash.py')) {
        if ($flags -notcontains $required) { throw 'Missing protected SSH argument.' }
    }
    # -G only evaluates configuration. It does not connect or authenticate.
    $config = & $script:JbSsh -G @flags
    if ($LASTEXITCODE -ne 0 -or $config -notcontains 'hostname 158.180.59.36' -or $config -notcontains 'batchmode yes' -or $config -notcontains 'stricthostkeychecking true') {
        throw 'Local OpenSSH rejected strict configuration.'
    }
    $secret = New-Object Security.SecureString
    try {
        foreach ($unit in [char[]]@([char]0x00E9, [char]0x4E2D, [char]0xD83D, [char]0xDE03)) { $secret.AppendChar($unit) }
        $bytes = Convert-JbSecretToUtf8 $secret
        if ([BitConverter]::ToString($bytes) -ne 'C3-A9-E4-B8-AD-F0-9F-98-83') { throw 'Unicode byte conversion failed.' }
        Clear-JbBytes $bytes
    } finally { $secret.Dispose() }
    Write-Output 'PASS: local scrypt verifier, byte bounds/format, Unicode secret conversion and fixed SSH arguments (no network).'
} finally {
    Clear-JbBytes $synthetic
    Clear-JbBytes $verifier
}
