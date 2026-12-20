[CmdletBinding()]
param(
    [string]$BinDir = (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'OpenBitFun\bin'),
    [switch]$SkipPathUpdate,
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Resolve-RepoRoot {
    $candidate = (Resolve-Path $PSScriptRoot).Path
    while ($candidate) {
        $manifest = Join-Path $candidate 'Cargo.toml'
        $cliDirectory = Join-Path $candidate 'src\apps\cli'
        if ((Test-Path -LiteralPath $manifest -PathType Leaf) -and
            (Test-Path -LiteralPath $cliDirectory -PathType Container) -and
            (Select-String -LiteralPath $manifest -Pattern '^\[workspace\]' -Quiet)) {
            return $candidate
        }

        $parent = Split-Path -Parent $candidate
        if (-not $parent -or $parent -eq $candidate) {
            break
        }
        $candidate = $parent
    }

    throw "Could not locate the OpenBitFun repository root from $PSScriptRoot"
}

function Resolve-TargetRoot([string]$RepoRoot) {
    if (-not $env:CARGO_TARGET_DIR) {
        return Join-Path $RepoRoot 'target'
    }
    if ([IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) {
        return [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
    }
    return [IO.Path]::GetFullPath((Join-Path $RepoRoot $env:CARGO_TARGET_DIR))
}

function Resolve-ReleaseDir([string]$RepoRoot) {
    $targetRoot = Resolve-TargetRoot $RepoRoot
    if ($env:CARGO_BUILD_TARGET) {
        return Join-Path $targetRoot "$($env:CARGO_BUILD_TARGET)\release"
    }
    return Join-Path $targetRoot 'release'
}

function Add-BinDirToUserPath([string]$Directory) {
    $normalizedDirectory = [IO.Path]::GetFullPath($Directory).TrimEnd('\')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @($userPath -split ';' | Where-Object { $_ })
    $alreadyPresent = $entries | Where-Object {
        try {
            [IO.Path]::GetFullPath($_).TrimEnd('\') -ieq $normalizedDirectory
        }
        catch {
            $_.TrimEnd('\') -ieq $normalizedDirectory
        }
    }

    if (-not $alreadyPresent) {
        $updated = (@($entries) + $normalizedDirectory) -join ';'
        [Environment]::SetEnvironmentVariable('Path', $updated, 'User')
        Write-Host "Added $normalizedDirectory to the user PATH."
    }
    else {
        Write-Host "$normalizedDirectory is already on the user PATH."
    }

}

function Assert-CommandSucceeded([string]$Description) {
    if ($LASTEXITCODE -ne 0) {
        throw "$Description failed with exit code $LASTEXITCODE"
    }
}

function Assert-Entrypoint([string]$Executable) {
    & $Executable --version | Out-Null
    Assert-CommandSucceeded 'openbitfun --version'
    & $Executable --help | Out-Null
    Assert-CommandSucceeded 'openbitfun --help'
}

function Assert-PluginHostResources([string]$Directory) {
    foreach ($entry in @('extension-host.js')) {
        $path = Join-Path $Directory $entry
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
            throw "Plugin Host resource is missing: $path"
        }
    }
}

function Install-OpenBitFunCli(
    [string]$PrimarySource,
    [string]$PluginHostSource,
    [string]$Destination,
    [string]$MediaStager
) {
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
    $installLock = [IO.File]::Open((Join-Path $Destination '.openbitfun-cli-install.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $stageDir = Join-Path $Destination ".openbitfun-install-$([guid]::NewGuid().ToString('N'))"
    $stagedPrimary = Join-Path $stageDir 'openbitfun.exe'
    $stagedPluginHost = Join-Path $stageDir 'ext-host'
    $primaryTarget = Join-Path $Destination 'openbitfun.exe'
    $pluginHostTarget = Join-Path $Destination 'resources\ext-host'
    $primaryBackup = Join-Path $stageDir 'previous-openbitfun.exe'
    $pluginHostBackup = Join-Path $stageDir 'previous-ext-host'
    $completed = $false
    $primaryBackedUp = $false
    $pluginHostBackedUp = $false
    $primaryCommitted = $false
    $pluginHostCommitted = $false
    $mediaTarget = Join-Path $Destination 'resources\openbitfun-rd-stream'
    $mediaStaged = Join-Path $stageDir 'stream'
    $mediaBackup = Join-Path $stageDir 'previous-stream'
    $mediaBackedUp = $false
    $mediaCommitted = $false

    try {
        $resources = Join-Path $Destination 'resources'
        if ($MediaStager -and (Test-Path -LiteralPath $resources) -and
            ([IO.File]::GetAttributes($resources) -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Resources is a link. Install the complete CLI in a directory with local resources.'
        }
        New-Item -ItemType Directory -Path $stageDir | Out-Null
        Copy-Item -LiteralPath $PrimarySource -Destination $stagedPrimary
        New-Item -ItemType Directory -Path $stagedPluginHost | Out-Null
        Copy-Item -LiteralPath (Join-Path $PluginHostSource 'extension-host.js') -Destination $stagedPluginHost
        Assert-Entrypoint $stagedPrimary
        Assert-PluginHostResources $stagedPluginHost
        if ($MediaStager) {
            & node $MediaStager (Split-Path -Parent $PrimarySource) $mediaStaged
            Assert-CommandSucceeded 'Stage remote desktop host'
        }

        if (Test-Path -LiteralPath $primaryTarget -PathType Leaf) {
            Move-Item -LiteralPath $primaryTarget -Destination $primaryBackup
            $primaryBackedUp = $true
        }
        if (Test-Path -LiteralPath $pluginHostTarget -PathType Container) {
            Move-Item -LiteralPath $pluginHostTarget -Destination $pluginHostBackup
            $pluginHostBackedUp = $true
        }

        Move-Item -LiteralPath $stagedPrimary -Destination $primaryTarget
        $primaryCommitted = $true
        New-Item -ItemType Directory -Path (Split-Path -Parent $pluginHostTarget) -Force | Out-Null
        Move-Item -LiteralPath $stagedPluginHost -Destination $pluginHostTarget
        $pluginHostCommitted = $true
        Assert-Entrypoint $primaryTarget
        Assert-PluginHostResources $pluginHostTarget
        if ($MediaStager) {
            if (Test-Path -LiteralPath $mediaTarget) {
                Move-Item -LiteralPath $mediaTarget -Destination $mediaBackup
                $mediaBackedUp = $true
            }
            Move-Item -LiteralPath $mediaStaged -Destination $mediaTarget
            $mediaCommitted = $true
            & node $MediaStager --verify $mediaTarget --source (Split-Path -Parent $PrimarySource)
            Assert-CommandSucceeded 'Verify installed remote desktop host'
        }
        $completed = $true
    }
    catch {
        $installError = $_
        # A locked media directory must not prevent recovery of the CLI or plugin host.
        $failures = @()
        foreach ($unit in @(
            @{ Target = $mediaTarget; Backup = $mediaBackup; Saved = $mediaBackedUp; Published = $mediaCommitted }
            @{ Target = $pluginHostTarget; Backup = $pluginHostBackup; Saved = $pluginHostBackedUp; Published = $pluginHostCommitted }
            @{ Target = $primaryTarget; Backup = $primaryBackup; Saved = $primaryBackedUp; Published = $primaryCommitted }
        )) {
            try {
                if ($unit.Published) {
                    Remove-Item -LiteralPath $unit.Target -Recurse -Force -ErrorAction Stop
                }
                if ($unit.Saved) {
                    Move-Item -LiteralPath $unit.Backup -Destination $unit.Target -Force
                }
            }
            catch {
                $failures += "$($unit.Target) ($_)"
            }
        }
        if ($failures.Count) {
            throw "Installation failed ($installError). Recovery copies retained at $stageDir for $($failures -join ', ')"
        }
        $completed = $true
        throw "CLI installation failed; the previous OpenBitFun CLI was restored. $installError"
    }
    finally {
        try {
            $resolvedStage = [IO.Path]::GetFullPath($stageDir)
            $separator = [IO.Path]::DirectorySeparatorChar
            $resolvedRoot = [IO.Path]::GetFullPath($Destination).TrimEnd($separator) + $separator
            if (-not $resolvedStage.StartsWith($resolvedRoot, [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Invalid CLI staging path'
            }
            if ($completed) { Remove-Item -LiteralPath $resolvedStage -Recurse -Force -ErrorAction SilentlyContinue }
            else { Write-Warning "CLI recovery requires repair. Backups retained at $resolvedStage" }
        }
        finally {
            $installLock.Dispose()
        }
    }
}

$repoRoot = Resolve-RepoRoot
$releaseDir = Resolve-ReleaseDir $repoRoot
$primarySource = Join-Path $releaseDir 'openbitfun.exe'
$pluginHostSource = Join-Path $repoRoot 'src\apps\extension-host\dist'
$primaryInstalled = Join-Path $BinDir 'openbitfun.exe'

$skipBuildEffective = $SkipBuild.IsPresent -or ($env:OPENBITFUN_CLI_SKIP_BUILD -eq '1')
if (-not $skipBuildEffective) {
    if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
        throw 'cargo was not found. Install Rust from https://rustup.rs and re-run.'
    }
    if (-not (Get-Command rustc -ErrorAction SilentlyContinue)) {
        throw 'rustc was not found. Install Rust from https://rustup.rs and re-run.'
    }
}

Write-Host '=== OpenBitFun CLI Install ==='
Write-Host "Repo: $repoRoot"
Write-Host "Install dir: $BinDir"

if ($skipBuildEffective) {
    Write-Host '[1/3] Using prebuilt openbitfun executable (OPENBITFUN_CLI_SKIP_BUILD)...'
}
else {
    Push-Location $repoRoot
    try {
        # The web UI browsers load from this CLI (src\apps\cli\src\ui_bundle.rs),
        # built from this tree and embedded by build.rs. Without nsh the CLI is
        # built without it and browsers get an explicit "update" state.
        if (-not $env:OPENBITFUN_CLI_WEB_UI_DIR -and $env:OPENBITFUN_CLI_WEB_UI -ne 'off') {
            if ((Get-Command nsh -ErrorAction SilentlyContinue) -and (Get-Command node -ErrorAction SilentlyContinue)) {
                $targetRoot = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $repoRoot 'target' }
                $webUiOut = Join-Path $targetRoot 'cli-web-ui'
                if (Test-Path -LiteralPath $webUiOut) { Remove-Item -LiteralPath $webUiOut -Recurse -Force }
                & node scripts/nsh-motion-runtime.mjs package src/nsh-ui/WebApp.tsx --target web -o $webUiOut
                Assert-CommandSucceeded 'nsh package'
                & node scripts/write-ui-bundle-manifest.mjs $webUiOut
                Assert-CommandSucceeded 'write-ui-bundle-manifest'
                $bundle = Get-ChildItem -LiteralPath $webUiOut -Directory |
                    Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'ui-bundle.json') } |
                    Select-Object -First 1
                if ($bundle) { $env:OPENBITFUN_CLI_WEB_UI_DIR = $bundle.FullName }
            }
            else {
                Write-Host 'Note: nsh or node not found; this CLI is built without the web UI, so browsers cannot open it.'
            }
        }
        Write-Host '[1/3] Building openbitfun...'
        & cargo build -p openbitfun-cli --release --bin openbitfun
        Assert-CommandSucceeded 'cargo build'
        if ($env:OPENBITFUN_CLI_REMOTE_DESKTOP -eq '1') {
            $previousCmake = $env:CMAKE
            if (-not $env:CMAKE -and -not $env:HOST_CMAKE -and -not (Get-Command cmake -ErrorAction SilentlyContinue)) {
                $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
                if (-not $programFilesX86) { $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles') }
                $vswhere = if ($programFilesX86) { Join-Path $programFilesX86 'Microsoft Visual Studio\Installer\vswhere.exe' } else { $null }
                if ($vswhere -and (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
                    $cmake = (& $vswhere -products '*' -sort -find 'Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin\cmake.exe' |
                        Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1)
                    if ($cmake) { $env:CMAKE = $cmake }
                }
            }
            try {
                & cargo build -p openbitfun-rd-stream --features media --release
                Assert-CommandSucceeded 'Build remote desktop host'
            }
            finally {
                if ($null -eq $previousCmake) { Remove-Item Env:CMAKE -ErrorAction SilentlyContinue }
                else { $env:CMAKE = $previousCmake }
            }
        }
    }
    finally {
        Pop-Location
    }
}

if (-not (Test-Path -LiteralPath $primarySource -PathType Leaf)) {
    throw "Built executable was not found at $primarySource"
}
Assert-PluginHostResources $pluginHostSource

Write-Host '[2/3] Installing executable...'
$mediaStager = if ($env:OPENBITFUN_CLI_REMOTE_DESKTOP -eq '1') { Join-Path $repoRoot 'scripts\cli\stage-remote-desktop.mjs' }
Install-OpenBitFunCli $primarySource $pluginHostSource $BinDir $mediaStager
Write-Host "Installed: $primaryInstalled"
Write-Host "Installed plugin Host resources: $(Join-Path $BinDir 'resources\ext-host')"

if (-not $SkipPathUpdate) {
    Add-BinDirToUserPath $BinDir
}
else {
    Write-Host 'Skipped the user PATH update (-SkipPathUpdate).'
}

Write-Host '[3/3] Verifying openbitfun...'
Assert-Entrypoint $primaryInstalled
Assert-PluginHostResources (Join-Path $BinDir 'resources\ext-host')

Write-Host '=== Install complete ==='
Write-Host 'Open a new terminal, then run: openbitfun'
Write-Host "Current PowerShell: `$env:Path = `"$([IO.Path]::GetFullPath($BinDir));`$env:Path`"; openbitfun"
Write-Host "Direct path: $primaryInstalled"
