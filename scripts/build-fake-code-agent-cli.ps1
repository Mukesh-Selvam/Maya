$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path (Get-Location) 'tests\fakes\launcher-fake-cli.cs'
$outputDirectory = Join-Path (Get-Location) 'build\native'
$output = Join-Path $outputDirectory 'OrbitFakeCodeAgentCli.exe'
$expectedCompiler = '14.8.10001.0'

if (-not (Test-Path -LiteralPath $compiler)) {
    throw "Required x64 .NET Framework C# compiler not found: $compiler"
}
$compilerVersion = (Get-Item -LiteralPath $compiler).VersionInfo.FileVersion
if (-not $compilerVersion.StartsWith($expectedCompiler, [StringComparison]::Ordinal)) {
    throw "Expected csc.exe $expectedCompiler; found $compilerVersion."
}
if (-not (Test-Path -LiteralPath $source)) {
    throw "Fake CLI source not found: $source"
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
    $source
)
& $compiler @arguments
if ($LASTEXITCODE -ne 0) {
    throw "Fake CLI compilation failed with exit code $LASTEXITCODE."
}

Write-Output "Built development-only fake CLI: $output"
