#requires -Version 7.2
# Separate Test channel. Never place signing credentials in the repository.
param([switch]$SignOnly)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This signer uses Windows DPAPI.' }
Set-Location (Split-Path $PSScriptRoot -Parent)
$dir = Join-Path $HOME '.rideos/test-signing'
$key = Join-Path $dir 'release.p12'
$secret = Join-Path $dir 'password.dpapi'
$out = Join-Path $PWD 'out/test-release'
$env:APK_OUTPUT = './out/test-release'
foreach ($file in @($key,$secret,"$dir/legacy.keystore")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file. Restore your signing backup." }
}
if ($SignOnly -and !(Test-Path "$out/unsigned.apk")) { throw "Build the release first." }
if (!(Test-Path "$dir/test.lineage")) { throw "Missing Test signing lineage. Restore your signing backup." }
if (!$SignOnly) {
    docker compose --profile android run --rm --build -T android-build sh -ec './gradlew --no-daemon --no-configuration-cache -PrideosTest=true :app:test :app:assembleRelease && cp app/build/outputs/apk/release/app-release-unsigned.apk /out/unsigned.apk'
    if ($LASTEXITCODE) { throw 'Android release build failed.' }
}
$pw = Get-Content -LiteralPath $secret -Raw | ConvertTo-SecureString
$script = Join-Path $PSScriptRoot 'sign-test.sh'
# Use stdin so the secret is absent from Docker metadata, arguments and build logs.
[Net.NetworkCredential]::new('', $pw).Password | docker run --rm -i --network none -v "${dir}:/keys:ro" -v "${out}:/out" -v "${script}:/sign.sh:ro" rideos-android-build sh -ec 'tr -d "\r" < /sign.sh > /tmp/sign.sh; sh /tmp/sign.sh'
if ($LASTEXITCODE) { throw 'Signing or certificate validation failed.' }
