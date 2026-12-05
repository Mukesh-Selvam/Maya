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
$source = Join-Path $PSScriptRoot 'OrbitLauncher.cs'
$outputDirectory = Join-Path $projectRoot 'build\native'
$output = Join-Path $outputDirectory 'OrbitLauncher.exe'
$expectedCompiler = '14.8.10001.0'

if (-not (Test-Path -LiteralPath $compiler)) {
    throw "Required x64 .NET Framework C# compiler not found: $compiler"
}
$compilerVersion = (Get-Item -LiteralPath $compiler).VersionInfo.FileVersion
if (-not $compilerVersion.StartsWith($expectedCompiler, [StringComparison]::Ordinal)) {
    throw "Expected csc.exe $expectedCompiler; found $compilerVersion. Review and pin a compiler before building."
}

New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
$hashPath = Join-Path $outputDirectory 'OrbitLauncher.sha256'
if (Test-Path -LiteralPath $output) {
    Remove-Item -LiteralPath $output -Force
}
if (Test-Path -LiteralPath $hashPath) {
    Remove-Item -LiteralPath $hashPath -Force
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
    throw "Launcher compilation failed with exit code $LASTEXITCODE."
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

$privateDetailsPrefix = '<PrivateImplementationDetails>{'
$privateDetailsPattern = '<PrivateImplementationDetails>\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}'
$privateDetailsMatches = [System.Text.RegularExpressions.Regex]::Matches(
    [System.Text.Encoding]::ASCII.GetString($bytes),
    $privateDetailsPattern
)
if ($privateDetailsMatches.Count -ne 1) {
    throw "Expected one compiler-generated implementation-details identifier; found $($privateDetailsMatches.Count)."
}

$privateIdentityInput = [System.Text.Encoding]::UTF8.GetBytes(
    "$compilerVersion`nprivate-implementation-details`n"
) + $sourceBytes
$privateSha = [System.Security.Cryptography.SHA256]::Create()
try {
    $privateHash = $privateSha.ComputeHash($privateIdentityInput)
}
finally {
    $privateSha.Dispose()
}
$privateId = New-Object byte[] 16
[Array]::Copy($privateHash, $privateId, 16)
$privateId[7] = [byte](($privateId[7] -band 0x0f) -bor 0x50)
$privateId[8] = [byte](($privateId[8] -band 0x3f) -bor 0x80)
$privateGuid = [System.Guid]::new($privateId).ToString('D').ToUpperInvariant()
$privateGuidBytes = [System.Text.Encoding]::ASCII.GetBytes($privateGuid)
$privateGuidOffset = $privateDetailsMatches[0].Index + $privateDetailsPrefix.Length
[Array]::Copy($privateGuidBytes, 0, $bytes, $privateGuidOffset, $privateGuidBytes.Length)

$verifiedAssembly = [System.Reflection.Assembly]::Load($bytes)
if (
    $verifiedAssembly.EntryPoint -eq $null -or
    $verifiedAssembly.ManifestModule.ModuleVersionId -ne [System.Guid]::new($moduleId)
) {
    throw 'Normalized launcher failed its assembly metadata validation.'
}
$privateType = $verifiedAssembly.GetTypes() |
    Where-Object { $_.FullName -ceq "$privateDetailsPrefix$privateGuid}" }
if (-not $privateType) {
    throw 'Normalized launcher private implementation metadata did not load as expected.'
}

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
    throw 'Committed launcher SHA-256 pin file is missing.'
}
$filePin = (Get-Content -LiteralPath $pinPath -Raw).Trim().ToLowerInvariant()
if ($hash -ne $filePin) {
    throw "Built launcher hash $hash does not match pinned.sha256 $filePin."
}
$runnerSource = Join-Path $projectRoot 'src\main\tools\code-agent\process-runner.ts'
if (-not (Test-Path -LiteralPath $runnerSource)) {
    throw 'Compiled main-process launcher pin source is missing.'
}
$runnerText = Get-Content -LiteralPath $runnerSource -Raw
$pinMatch = [regex]::Match(
    $runnerText,
    "PINNED_LAUNCHER_SHA256\s*=\s*'([0-9a-f]{64})'",
    [System.Text.RegularExpressions.RegexOptions]::IgnoreCase
)
if (-not $pinMatch.Success) {
    throw 'The compiled main-process launcher SHA-256 pin is missing or malformed.'
}
$pinnedHash = $pinMatch.Groups[1].Value.ToLowerInvariant()
if ($hash -ne $pinnedHash) {
    throw "Built launcher hash $hash does not match the main-process pin $pinnedHash."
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
    throw "Written launcher hash $writtenHash differs from verified build hash $hash."
}
Set-Content -LiteralPath $hashPath -Value $hash -Encoding ascii -NoNewline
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
