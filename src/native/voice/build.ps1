param(
    [switch]$NativeHelperLockAlreadyHeld
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$nativeHelperMutex = $null
$ownsNativeHelperMutex = $false
$buildSucceeded = $false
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
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'OrbitVoiceCapture.cs'
$outputDirectory = Join-Path $projectRoot 'build\native'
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
if (Test-Path -LiteralPath $output) {
    Remove-Item -LiteralPath $output -Force
}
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

$assembly = [System.Reflection.Assembly]::Load($bytes)
$originalModuleId = $assembly.ManifestModule.ModuleVersionId.ToByteArray()
$moduleIdOffsets = [System.Collections.Generic.List[int]]::new()
for ($offset = 0; $offset -le $bytes.Length - $originalModuleId.Length; $offset++) {
    $matchesModuleId = $true
    for ($index = 0; $index -lt $originalModuleId.Length; $index++) {
        if ($bytes[$offset + $index] -ne $originalModuleId[$index]) {
            $matchesModuleId = $false
            break
        }
    }
    if ($matchesModuleId) {
        $moduleIdOffsets.Add($offset)
    }
}
if ($moduleIdOffsets.Count -ne 1) {
    throw "Expected one module identifier in the PE image; found $($moduleIdOffsets.Count)."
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
[Array]::Copy($moduleId, 0, $bytes, $moduleIdOffsets[0], 16)

$sha = [System.Security.Cryptography.SHA256]::Create()
try {
    $hashBytes = $sha.ComputeHash($bytes)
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
$runnerSource = Join-Path $projectRoot 'src\main\voice\voice-capture.ts'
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
[System.IO.File]::WriteAllBytes($output, $bytes)
$sha = [System.Security.Cryptography.SHA256]::Create()
try {
    $writtenHashBytes = $sha.ComputeHash([System.IO.File]::ReadAllBytes($output))
}
finally {
    $sha.Dispose()
}
$writtenHash = ([BitConverter]::ToString($writtenHashBytes)).Replace('-', '').ToLowerInvariant()
if ($writtenHash -ne $hash) {
    throw "Written voice helper hash $writtenHash differs from verified build hash $hash."
}
$buildSucceeded = $true
Write-Output "Built $output"
Write-Output "SHA-256 $hash"
}
finally {
    try {
        if (-not $buildSucceeded -and (Test-Path -LiteralPath $output)) {
            Remove-Item -LiteralPath $output -Force
        }
    }
    finally {
        if ($ownsNativeHelperMutex) {
            $nativeHelperMutex.ReleaseMutex()
        }
        if ($nativeHelperMutex) {
            $nativeHelperMutex.Dispose()
        }
    }
}
