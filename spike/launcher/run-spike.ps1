$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$source = Join-Path $PSScriptRoot 'LauncherSpike.cs'
$buildDirectory = Join-Path $env:TEMP ('orbit-launcher-spike-' + [guid]::NewGuid().ToString('N'))
$executable = Join-Path $buildDirectory 'LauncherSpike.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

try {
    if (-not (Test-Path -LiteralPath $compiler)) {
        throw "The .NET Framework x64 C# compiler was not found at $compiler."
    }

    $os = Get-CimInstance Win32_OperatingSystem
    $currentVersion = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $compilerVersion = (Get-Item -LiteralPath $compiler).VersionInfo.FileVersion
    Write-Output "Windows: $($os.Caption), $($currentVersion.DisplayVersion), version $($os.Version).$($currentVersion.UBR), build $($os.BuildNumber).$($currentVersion.UBR), $($os.OSArchitecture)"
    Write-Output "Compiler: .NET Framework x64 csc.exe $compilerVersion"
    New-Item -ItemType Directory -Path $buildDirectory | Out-Null

    $compilerArgs = @(
        '/nologo',
        '/target:exe',
        "/out:$executable",
        '/reference:System.dll',
        '/reference:System.Core.dll',
        $source
    )
    & $compiler @compilerArgs
    if ($LASTEXITCODE -ne 0) {
        throw "C# compilation failed with exit code $LASTEXITCODE."
    }

    Write-Output "`nStage 1: Job Object"
    & $executable stage1
    if ($LASTEXITCODE -ne 0) {
        throw "Job Object stage failed with exit code $LASTEXITCODE."
    }

    Write-Output "`nStage 2: AppContainer"
    & $executable stage2
    if ($LASTEXITCODE -ne 0) {
        throw "AppContainer stage failed with exit code $LASTEXITCODE."
    }

    Write-Output "`nStage 3: Defender and SmartScreen"
    $signature = Get-AuthenticodeSignature -FilePath $executable
    Write-Output "Authenticode: $($signature.Status)"

    $zoneStream = Get-Item -LiteralPath $executable -Stream Zone.Identifier -ErrorAction SilentlyContinue
    Write-Output "Mark of the Web: $(if ($zoneStream) { 'present' } else { 'absent' })"

    try {
        $defender = Get-MpComputerStatus -ErrorAction Stop
        Write-Output "Defender: antivirus=$($defender.AntivirusEnabled), realtime=$($defender.RealTimeProtectionEnabled), signatures=$($defender.AntivirusSignatureVersion)"
        Start-MpScan -ScanType CustomScan -ScanPath $executable -ErrorAction Stop
        Write-Output "Defender custom scan: completed"
        $matches = @(Get-MpThreatDetection -ErrorAction SilentlyContinue | Where-Object {
            ($_.Resources -join ';') -like "*$executable*"
        })
        if ($matches.Count -eq 0) {
            Write-Output "Defender detections for this executable: none reported"
        }
        else {
            Write-Output "Defender detections for this executable: $($matches.Count)"
        }
    }
    catch {
        Write-Output "Defender scan result: not proven ($($_.Exception.Message))"
    }

    $smartScreenSettings = @()
    $registryChecks = @(
        @{ Path = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer'; Name = 'SmartScreenEnabled' },
        @{ Path = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\System'; Name = 'EnableSmartScreen' },
        @{ Path = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppHost'; Name = 'EnableWebContentEvaluation' }
    )
    foreach ($check in $registryChecks) {
        if (-not (Test-Path -LiteralPath $check.Path)) {
            $smartScreenSettings += "$($check.Path)\$($check.Name)=key-not-present"
            continue
        }
        try {
            $item = Get-ItemProperty -LiteralPath $check.Path -ErrorAction Stop
            $property = $item.PSObject.Properties[$check.Name]
            if ($null -ne $property) {
                $smartScreenSettings += "$($check.Path)\$($check.Name)=$($property.Value)"
            }
            else {
                $smartScreenSettings += "$($check.Path)\$($check.Name)=value-not-set"
            }
        }
        catch {
            $smartScreenSettings += "$($check.Path)\$($check.Name)=unavailable ($($_.Exception.Message))"
        }
    }
    if ($smartScreenSettings.Count -eq 0) {
        Write-Output "SmartScreen registry settings: no values found at the checked policy locations"
    }
    else {
        Write-Output "SmartScreen registry settings: $($smartScreenSettings -join '; ')"
    }

    Write-Output "SmartScreen launch test: starting the unsigned, local, unmarked probe through ShellExecute."
    try {
        $probe = Start-Process -FilePath $executable -ArgumentList 'probe' -PassThru -ErrorAction Stop
        if ($probe.WaitForExit(10000)) {
            Write-Output "SmartScreen launch test: process exited with code $($probe.ExitCode); no blocking prompt was observed by the runner."
        }
        else {
            Write-Output "SmartScreen launch test: process had not exited after 10 seconds; no warning was bypassed."
        }
    }
    catch {
        Write-Output "SmartScreen launch test: launch failed or was blocked ($($_.Exception.Message)); no warning was bypassed."
    }

    Write-Output "SmartScreen scope: this local build has no Mark of the Web. Internet-download reputation behavior is not established by this run."
}
finally {
    if (Test-Path -LiteralPath $buildDirectory) {
        Remove-Item -LiteralPath $buildDirectory -Recurse -Force
    }
}
