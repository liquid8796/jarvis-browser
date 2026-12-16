# Run locally from a trusted Windows PowerShell console, not through an assistant/remote shell.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$script:JbRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$script:JbIdentity = 'C:\Users\Liquid\.ssh\jarvis_oci_ed25519'
$script:JbSsh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$script:JbNode = 'D:\Tools\REA\node-v24.18.0-win-x64\node.exe'

function Clear-JbBytes([byte[]] $Bytes) {
    if ($null -ne $Bytes) { [Array]::Clear($Bytes, 0, $Bytes.Length) }
}
function Convert-JbSecretToUtf8([Security.SecureString] $Secret) {
    $ptr = [IntPtr]::Zero
    $chars = New-Object char[] $Secret.Length
    try {
        $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secret)
        for ($i = 0; $i -lt $chars.Length; $i++) {
            $unit = [Runtime.InteropServices.Marshal]::ReadInt16($ptr, $i * 2)
            $chars[$i] = [char]([int]$unit -band 65535)
        }
        $utf8 = New-Object Text.UTF8Encoding($false, $true)
        return ,($utf8.GetBytes($chars))
    } finally {
        [Array]::Clear($chars, 0, $chars.Length)
        if ($ptr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    }
}
function Test-JbVerifier([byte[]] $Bytes) {
    if ($null -eq $Bytes -or $Bytes.Length -ne 77 -or $Bytes[32] -ne 58 -or $Bytes[76] -ne 10) { return $false }
    $prefix = [Text.Encoding]::ASCII.GetBytes('scrypt-v1:')
    for ($i = 0; $i -lt $prefix.Length; $i++) { if ($Bytes[$i] -ne $prefix[$i]) { return $false } }
    for ($i = $prefix.Length; $i -lt 76; $i++) {
        if ($i -eq 32) { continue }
        $x = $Bytes[$i]
        if ($x -ne 45 -and $x -ne 95 -and ($x -lt 48 -or $x -gt 57) -and ($x -lt 65 -or $x -gt 90) -and ($x -lt 97 -or $x -gt 122)) { return $false }
    }
    return 'AQgw'.Contains([string][char]$Bytes[31]) -and 'AEIMQUYcgkosw048'.Contains([string][char]$Bytes[75])
}
function Get-JbSshArguments {
    return @(
      '-F', 'none', '-T', '-e', 'none', '-p', '22', '-i', $script:JbIdentity,
      '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
      '-o', 'IdentityAgent=none', '-o', 'UserKnownHostsFile=~/.ssh/known_hosts',
      '-o', 'GlobalKnownHostsFile=none', '-o', 'UpdateHostKeys=no', '-o', 'VerifyHostKeyDNS=no',
      '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
      '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'PreferredAuthentications=publickey', '-o', 'ConnectionAttempts=1',
      '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      'ubuntu@158.180.59.36', 'sudo -n -- /usr/bin/python3 -IB /opt/jarvis-browser/current/deploy/client/install-owner-hash.py'
    )
}
function New-JbChild([string] $File, [string[]] $Arguments) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $File
    # All tokens are fixed local constants. Reject characters that would need special Win32 quoting.
    $start.Arguments = (@(foreach ($arg in $Arguments) {
        if ($arg -match '["\r\n]' -or $arg.EndsWith('\')) { throw 'Unsafe child argument.' }
        '"' + $arg + '"'
    }) -join ' ')
    $start.WorkingDirectory = $script:JbRoot
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($key in @($start.EnvironmentVariables.Keys)) {
        if ($key -like 'NODE_*' -or $key -like 'SSH_ASKPASS*') { $start.EnvironmentVariables.Remove($key) }
    }
    $start.EnvironmentVariables['SSH_ASKPASS_REQUIRE'] = 'never'
    return [Diagnostics.Process]::Start($start)
}
function Stop-JbChild([Diagnostics.Process] $Child) {
    if ($null -eq $Child) { return }
    try { if (-not $Child.HasExited) { $Child.Kill(); [void]$Child.WaitForExit(2000) } } catch { }
    $Child.Dispose()
}
function Write-JbInput([Diagnostics.Process] $Child, [byte[]] $Bytes) {
    $stream = $Child.StandardInput.BaseStream
    try {
        $write = $stream.WriteAsync($Bytes, 0, $Bytes.Length)
        if (-not $write.Wait(3000)) { throw 'Local secret pipe timed out.' }
    } finally {
        # Close the raw stream, not a text writer that could emit an encoding preamble.
        $stream.Dispose()
    }
}
function New-JbVerifier([byte[]] $Secret) {
    if ($Secret.Length -lt 16 -or $Secret.Length -gt 256 -or $Secret -contains 0 -or $Secret -contains 10 -or $Secret -contains 13) {
        throw 'Use a single-line password of 16 to 256 UTF-8 bytes.'
    }
    $hash = $null
    $buf = New-Object byte[] 78
    $verifier = New-Object byte[] 77
    $verified = $false
    try {
        $hash = New-JbChild $script:JbNode @('--import', 'tsx', 'apps/gateway/src/owner-hash.ts')
        $null = $hash.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        Write-JbInput $hash $Secret
        $clock = [Diagnostics.Stopwatch]::StartNew()
        $offset = 0
        while ($offset -lt $buf.Length) {
            $read = $hash.StandardOutput.BaseStream.ReadAsync($buf, $offset, $buf.Length - $offset)
            $remain = 20000 - [int]$clock.ElapsedMilliseconds
            if ($remain -le 0 -or -not $read.Wait($remain)) { throw 'Owner hash process timed out.' }
            if ($read.Result -eq 0) { break }
            $offset += $read.Result
        }
        if (-not $hash.WaitForExit(2000) -or $hash.ExitCode -ne 0 -or $offset -ne 77) { throw 'Local owner hash utility failed.' }
        [Array]::Copy($buf, $verifier, $verifier.Length)
        if (-not (Test-JbVerifier $verifier)) { throw 'Local owner hash utility returned an invalid verifier.' }
        $verified = $true
        return ,$verifier
    } finally {
        Stop-JbChild $hash
        Clear-JbBytes $buf
        if (-not $verified) { Clear-JbBytes $verifier }
    }
}
function Send-JbVerifier([byte[]] $Verifier) {
    if (-not (Test-JbVerifier $Verifier)) { throw 'Invalid owner verifier.' }
    $ssh = $null
    try {
        $ssh = New-JbChild $script:JbSsh (Get-JbSshArguments)
        $null = $ssh.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $null = $ssh.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
        Write-JbInput $ssh $Verifier
        if (-not $ssh.WaitForExit(30000) -or $ssh.ExitCode -ne 0) {
            throw 'SSH install not confirmed. Check the pinned host key, helper, and whether the credential already exists before retrying.'
        }
    } finally { Stop-JbChild $ssh }
}
function Set-JbOwnerFirstLogin {
    if ([Console]::IsInputRedirected -or [Console]::IsOutputRedirected) { throw 'Use a trusted, interactive Windows PowerShell console.' }
    foreach ($file in @($script:JbSsh, $script:JbNode, $script:JbIdentity,
      (Join-Path $script:JbRoot 'apps\gateway\src\owner-hash.ts'),
      (Join-Path $script:JbRoot 'node_modules\tsx\package.json'))) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Required local executable, dependency or SSH identity unavailable.' }
    }
    $first = $null; $second = $null; $left = $null; $right = $null; $verifier = $null
    try {
        $first = Read-Host 'Jarvis Browser owner password (16-256 UTF-8 bytes)' -AsSecureString
        $second = Read-Host 'Confirm the same owner password' -AsSecureString
        $left = Convert-JbSecretToUtf8 $first
        $right = Convert-JbSecretToUtf8 $second
        $first.Dispose(); $first = $null
        $second.Dispose(); $second = $null
        if ($left.Length -ne $right.Length) { throw 'Passwords do not match.' }
        $diff = 0
        for ($i = 0; $i -lt $left.Length; $i++) { $diff = $diff -bor ($left[$i] -bxor $right[$i]) }
        if ($diff -ne 0) { throw 'Passwords do not match.' }
        Clear-JbBytes $right
        $verifier = New-JbVerifier $left
        Clear-JbBytes $left
        Send-JbVerifier $verifier
        Write-Host 'Owner credential installed. No service was started or restarted.'
    } finally {
        if ($null -ne $first) { $first.Dispose() }
        if ($null -ne $second) { $second.Dispose() }
        Clear-JbBytes $left
        Clear-JbBytes $right
        Clear-JbBytes $verifier
    }
}
if ($MyInvocation.InvocationName -ne '.') {
    try { Set-JbOwnerFirstLogin }
    catch {
        # Do not echo exceptions. An encoder/process exception may include input details.
        [Console]::Error.WriteLine('Owner setup was not confirmed. Verify matching passwords, local prerequisites and the pinned host. Check whether the owner credential already exists before retrying.')
        exit 1
    }
}
