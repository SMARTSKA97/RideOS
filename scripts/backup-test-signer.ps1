#requires -Version 7.2
# Rewrap the signing password for offline transfer. No plaintext password files.
param([Parameter(Mandatory)][string]$Folder, [switch]$Restore)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows DPAPI is required.' }
$local = Join-Path $HOME '.rideos/test-signing'
$archive = [IO.Path]::GetFullPath($Folder)
$root = [IO.Path]::GetFullPath((Split-Path $PSScriptRoot -Parent))
if ($archive.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)) { throw 'Choose a folder outside the repository.' }
$source = if ($Restore) { $archive } else { $local }
$dest = if ($Restore) { $local } else { $archive }
if (Test-Path -LiteralPath $dest) { throw "Refusing to overwrite $dest" }
$files = @('release.p12','legacy.keystore','test.lineage')
foreach ($file in $files) {
    if (!(Test-Path -LiteralPath (Join-Path $source $file) -PathType Leaf)) { throw "Missing $file" }
}
$pass = Read-Host 'Portable backup passphrase (at least 16 characters)' -AsSecureString
if ($pass.Length -lt 16) { throw 'Passphrase too short.' }
$phrase = [Net.NetworkCredential]::new('', $pass).Password
if (!$Restore) {
    $confirm = Read-Host 'Confirm backup passphrase' -AsSecureString
    if ($phrase -cne [Net.NetworkCredential]::new('', $confirm).Password) { throw 'Passphrases differ.' }
}
$salt = if ($Restore) { [IO.File]::ReadAllBytes("$source/salt") } else { [Security.Cryptography.RandomNumberGenerator]::GetBytes(32) }
$wrap = [Security.Cryptography.Rfc2898DeriveBytes]::Pbkdf2($phrase,[byte[]]$salt,600000,[Security.Cryptography.HashAlgorithmName]::SHA256,32)
$phrase = $null
if ($Restore) {
    $secret = Get-Content "$source/password.encrypted" -Raw | ConvertTo-SecureString -Key $wrap
    $encoded = $secret | ConvertFrom-SecureString
} else {
    $secret = Get-Content "$source/password.dpapi" -Raw | ConvertTo-SecureString
    $encoded = $secret | ConvertFrom-SecureString -Key $wrap
}
$env:RIDEOS_KEY_PASS = [Net.NetworkCredential]::new('', $secret).Password
try {
    keytool -list -keystore "$source/release.p12" -alias rideos-test -storepass:env RIDEOS_KEY_PASS | Out-Null
    if ($LASTEXITCODE) { throw 'Could not unlock the release key.' }
} finally { Remove-Item Env:RIDEOS_KEY_PASS }
New-Item -ItemType Directory -Path $dest | Out-Null
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls $dest /inheritance:r /grant:r "*${sid}:(OI)(CI)F" | Out-Null
if ($LASTEXITCODE) { throw 'Cannot secure destination. Use an NTFS drive.' }
foreach ($file in $files) { Copy-Item -LiteralPath (Join-Path $source $file) -Destination $dest }
if ($Restore) {
    Set-Content "$dest/password.dpapi" $encoded -NoNewline
} else {
    [IO.File]::WriteAllBytes("$dest/salt",[byte[]]$salt)
    Set-Content "$dest/password.encrypted" $encoded -NoNewline
}
Write-Output "Signing files saved to $dest"
