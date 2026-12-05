param(
    [switch]$NativeHelperLockAlreadyHeld
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$nativeHelperMutex = $null
$ownsNativeHelperMutex = $false
if (-not $NativeHelperLockAlreadyHeld) {
    $nativeHelperMutex = [System.Threading.Mutex]::new($false, 'Local\ORBITNativeHelpersBuild')
    try {
        $null = $nativeHelperMutex.WaitOne()
        $ownsNativeHelperMutex = $true
    }
    catch [System.Threading.AbandonedMutexException] {
        $ownsNativeHelperMutex = $true
    }
}

try {
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'OrbitVoiceCapture.cs'
$outputDirectory = Join-Path (Get-Location) 'build\native'
$output = Join-Path $outputDirectory 'OrbitVoiceCapture.exe'
$expectedCompiler = '14.8.10001.0'

if (-not (Test-Path -LiteralPath $compiler)) {
    throw "Required x64 .NET Framework C# compiler not found: $compiler"
}
$compilerVersion = (Get-Item -LiteralPath $compiler).VersionInfo.FileVersion
if (-not $compilerVersion.StartsWith($expectedCompiler, [StringComparison]::Ordinal)) {
    throw "Expected csc.exe $expectedCompiler; found $compilerVersion."
}

New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
$arguments = @(
    '/nologo',
    '/target:exe',
    '/platform:x64',
    '/optimize+',
    "/out:$output",
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Web.Extensions.dll',
    $source
)
& $compiler @arguments
if ($LASTEXITCODE -ne 0) {
    throw "Voice helper compilation failed with exit code $LASTEXITCODE."
}

$bytes = [System.IO.File]::ReadAllBytes($output)
$peOffset = [BitConverter]::ToInt32($bytes, 0x3c)
if ($peOffset -lt 0x40 -or $peOffset + 12 -gt $bytes.Length) {
    throw 'Compiler output is not a valid PE image.'
}
[Array]::Clear($bytes, $peOffset + 8, 4)

$guidOffsets = [System.Collections.Generic.List[int]]::new()
for ($offset = 0x1000; $offset -le $bytes.Length - 16; $offset++) {
    if (($offset % 4) -eq 0 -and
        ($bytes[$offset + 7] -band 0xf0) -eq 0x40 -and
        ($bytes[$offset + 8] -band 0xc0) -eq 0x80) {
        $guidOffsets.Add($offset)
    }
}
if ($guidOffsets.Count -ne 1) {
    throw "Expected one compiler-generated module identifier; found $($guidOffsets.Count)."
}

$sourceBytes = [System.IO.File]::ReadAllBytes($source)
$identityInput = [System.Text.Encoding]::UTF8.GetBytes("$compilerVersion`n") + $sourceBytes
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
    $moduleHash = $sha.ComputeHash($identityInput)
}
finally {
    $sha.Dispose()
}
$moduleId = New-Object byte[] 16
[Array]::Copy($moduleHash, $moduleId, 16)
$moduleId[7] = [byte](($moduleId[7] -band 0x0f) -bor 0x50)
$moduleId[8] = [byte](($moduleId[8] -band 0x3f) -bor 0x80)
[Array]::Copy($moduleId, 0, $bytes, $guidOffsets[0], 16)
[System.IO.File]::WriteAllBytes($output, $bytes)

$sha = [System.Security.Cryptography.SHA256]::Create()
try {
    $hashBytes = $sha.ComputeHash([System.IO.File]::ReadAllBytes($output))
}
finally {
    $sha.Dispose()
}
$hash = ([BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant()
$pinPath = Join-Path $PSScriptRoot 'pinned.sha256'
if (-not (Test-Path -LiteralPath $pinPath)) {
    throw 'Committed voice helper SHA-256 pin file is missing.'
}
$filePin = (Get-Content -LiteralPath $pinPath -Raw).Trim().ToLowerInvariant()
if ($hash -ne $filePin) {
    throw "Built voice helper hash $hash does not match pinned.sha256 $filePin."
}
$runnerSource = Join-Path (Get-Location) 'src\main\voice\voice-capture.ts'
$runnerText = Get-Content -LiteralPath $runnerSource -Raw
$pinMatch = [regex]::Match(
    $runnerText,
    "PINNED_VOICE_HELPER_SHA256\s*=\s*'([0-9a-f]{64})'",
    [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
)
if (-not $pinMatch.Success) {
    throw 'The compiled main-process voice helper SHA-256 pin is missing or malformed.'
}
$pinnedHash = $pinMatch.Groups[1].Value.ToLowerInvariant()
if ($hash -ne $pinnedHash) {
    throw "Built voice helper hash $hash does not match the main-process pin $pinnedHash."
}
Write-Output "Built $output"
Write-Output "SHA-256 $hash"
}
finally {
    if ($ownsNativeHelperMutex) {
        $nativeHelperMutex.ReleaseMutex()
    }
    if ($nativeHelperMutex) {
        $nativeHelperMutex.Dispose()
    }
}
