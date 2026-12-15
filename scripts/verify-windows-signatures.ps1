# Verify the installer or portable executable, the app, and node-pty's unpacked binaries.
$ErrorActionPreference = "Stop"
$release = Join-Path $PSScriptRoot "../apps/desktop/release"
$tool = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" |
    Sort-Object FullName -Descending | Select-Object -First 1
if (-not $tool) { throw "Windows SDK signtool is required to verify the release." }
$artifacts = @(Get-ChildItem -LiteralPath $release -File -Filter "*.exe")
$native = @(Get-ChildItem -LiteralPath (Join-Path $release "win-unpacked/resources/app.asar.unpacked/node_modules/node-pty") -File -Recurse |
    Where-Object Extension -In ".exe", ".dll", ".node")
if (-not $artifacts.Count -or -not $native.Count) { throw "Missing Windows release or node-pty binaries." }
$app = Get-Item -LiteralPath (Join-Path $release "win-unpacked/BuildWarden.exe")
foreach ($file in ($artifacts + $native + $app)) {
    & $tool.FullName verify /pa $file.FullName
    if ($LASTEXITCODE) { throw "Signature verification failed for $($file.Name)." }
}
