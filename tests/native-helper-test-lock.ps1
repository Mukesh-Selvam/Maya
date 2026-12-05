param(
    [Parameter(Mandatory = $true)]
    [string]$ReadyFile,
    [Parameter(Mandatory = $true)]
    [string]$ReleaseFile
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-FileSha256([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $digest = $sha.ComputeHash([System.IO.File]::ReadAllBytes($Path))
    }
    finally {
        $sha.Dispose()
    }
    return ([BitConverter]::ToString($digest)).Replace('-', '').ToLowerInvariant()
}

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
        $launcherOutput = Join-Path $projectRoot 'build\native\OrbitLauncher.exe'
        $voiceOutput = Join-Path $projectRoot 'build\native\OrbitVoiceCapture.exe'
        & $launcherBuild -NativeHelperLockAlreadyHeld
        $launcherFirstHash = Get-FileSha256 $launcherOutput
        & $launcherBuild -NativeHelperLockAlreadyHeld
        $launcherSecondHash = Get-FileSha256 $launcherOutput
        if ($launcherFirstHash -ne $launcherSecondHash) {
            throw "Launcher builds were not deterministic: $launcherFirstHash then $launcherSecondHash."
        }
        & $voiceBuild -NativeHelperLockAlreadyHeld
        $voiceFirstHash = Get-FileSha256 $voiceOutput
        & $voiceBuild -NativeHelperLockAlreadyHeld
        $voiceSecondHash = Get-FileSha256 $voiceOutput
        if ($voiceFirstHash -ne $voiceSecondHash) {
            throw "Voice helper builds were not deterministic: $voiceFirstHash then $voiceSecondHash."
        }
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
