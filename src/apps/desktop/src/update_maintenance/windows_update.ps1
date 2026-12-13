$ErrorActionPreference = 'Stop'
$stage = $env:OBF_UPDATE_STAGE
$target = $env:OBF_UPDATE_TARGET
$backup = Join-Path $stage 'previous'
$staged = Join-Path $stage 'OpenBitFun'
$receipt = $env:OBF_UPDATE_RECEIPT
$installer = $env:OBF_UPDATE_INSTALLER
$restartArguments = $env:OBF_UPDATE_ARGUMENTS
$result = @{version = $env:OBF_UPDATE_VERSION; success = $false; error = $null; rebootRequired = $false}
$parent = Get-Process -Id ([int]$env:OBF_UPDATE_PARENT)
# Acquire the process handle before asking the application to exit.
$null = $parent.Handle
[System.IO.FileStream]$installerHandle = $null
if ($installer) {
    $installerHandle = [System.IO.File]::Open($installer, 'Open', 'Read', 'Read')
}
[System.IO.File]::WriteAllText((Join-Path $stage 'ready'), 'ready')
$lock = $null

function Start-UpdatedApplication {
    $launch = @{
        FilePath = (Join-Path $target 'openbitfun-desktop.exe')
        WorkingDirectory = $target
    }
    if ($restartArguments) { $launch.ArgumentList = $restartArguments }
    $app = Start-Process @launch -PassThru
    if ($app.WaitForExit(2000) -and $app.ExitCode -ne 0) {
        throw "The updated application exited with code $($app.ExitCode)."
    }
}

try {
    if (-not $parent.WaitForExit(60000)) {
        throw 'The application did not exit. The update can be retried.'
    }
    $lock = [System.IO.File]::Open($env:OBF_UPDATE_LOCK, 'OpenOrCreate', 'ReadWrite', 'None')
    $installed = Get-Content -LiteralPath (Join-Path $target 'openbitfun-package.json') -Raw | ConvertFrom-Json
    if ($installed.version -ne $env:OBF_UPDATE_CURRENT) {
        throw 'The installed version changed before the update could be applied.'
    }
    if ($installer) {
        # Inno Setup restores the previous install scope and uninstall registration.
        $arguments = '/SP- /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RESTARTEXITCODE=3010 /DIR="' + $target + '"'
        $setup = Start-Process -FilePath $installer -ArgumentList $arguments -Wait -PassThru
        if ($setup.ExitCode -eq 3010) {
            $result.rebootRequired = $true
        } elseif ($setup.ExitCode -ne 0) {
            throw "OpenBitFun Setup exited with code $($setup.ExitCode)."
        } else {
            $updated = Get-Content -LiteralPath (Join-Path $target 'openbitfun-package.json') -Raw | ConvertFrom-Json
            if ($updated.version -ne $env:OBF_UPDATE_VERSION) {
                throw 'OpenBitFun Setup completed without updating this installation.'
            }
            Start-UpdatedApplication
        }
    } else {
        [System.IO.Directory]::Move($target, $backup)
        try {
            [System.IO.Directory]::Move($staged, $target)
            Start-UpdatedApplication
        } catch {
            if ([System.IO.Directory]::Exists($target)) {
                [System.IO.Directory]::Move($target, $staged)
            }
            [System.IO.Directory]::Move($backup, $target)
            throw
        }
    }
    $result.success = $true
} catch {
    $result.error = $_.Exception.Message
    if ([System.IO.Directory]::Exists($backup)) {
        $result.error += "; recovery copy retained at $backup"
    }
} finally {
    if ($installerHandle) { $installerHandle.Dispose() }
    if ($lock) { $lock.Dispose() }
    $receiptTemp = $receipt + '.' + $PID + '.tmp'
    try {
        [System.IO.File]::WriteAllText($receiptTemp, ($result | ConvertTo-Json -Compress),
            (New-Object System.Text.UTF8Encoding($false)))
        if ([System.IO.File]::Exists($receipt)) {
            [System.IO.File]::Replace($receiptTemp, $receipt, $null)
        } else {
            [System.IO.File]::Move($receiptTemp, $receipt)
        }
    } catch {
        # A missing receipt must not prevent a recovered app from relaunching.
    } finally {
        if ($result.success -or -not [System.IO.Directory]::Exists($backup)) {
            Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
if (-not $result.success -and $parent.HasExited -and -not [System.IO.Directory]::Exists($backup)) {
    $runner = Join-Path $target 'openbitfun-desktop.exe'
    if ([System.IO.File]::Exists($runner)) {
        $launch = @{FilePath = $runner; WorkingDirectory = $target}
        if ($restartArguments) { $launch.ArgumentList = $restartArguments }
        Start-Process @launch
    }
}
