param(
    [Parameter(Mandatory = $true)]
    [string]$ReadyFile,
    [Parameter(Mandatory = $true)]
    [string]$ReleaseFile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$mutex = [System.Threading.Mutex]::new($false, 'Local\ORBITNativeHelpersBuild')
$ownsMutex = $false
try {
    try {
        $null = $mutex.WaitOne()
        $ownsMutex = $true
    }
    catch [System.Threading.AbandonedMutexException] {
        $ownsMutex = $true
    }

    $projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    Push-Location $projectRoot
    try {
        $launcherBuild = Join-Path $projectRoot 'src\native\launcher\build.ps1'
        $voiceBuild = Join-Path $projectRoot 'src\native\voice\build.ps1'
        & $launcherBuild -NativeHelperLockAlreadyHeld
        & $voiceBuild -NativeHelperLockAlreadyHeld
        Set-Content -LiteralPath $ReadyFile -Value 'ready' -Encoding ascii -NoNewline
        while (-not (Test-Path -LiteralPath $ReleaseFile)) {
            Start-Sleep -Milliseconds 100
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    if ($ownsMutex) {
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
}
