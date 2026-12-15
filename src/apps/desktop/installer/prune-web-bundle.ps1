# Setup runs this in its private staging directory after a successful install.
$ErrorActionPreference = 'Stop'
$root = [IO.File]::ReadAllText('web-root.txt').TrimEnd()
$previous = [IO.File]::ReadAllText('previous-ui-bundle.json') | ConvertFrom-Json
$current = [IO.File]::ReadAllText((Join-Path $root 'ui-bundle.json')) | ConvertFrom-Json
if ($previous.schema -ne 1 -or $current.schema -ne 1 -or
    !$current.product -or $previous.product -ne $current.product -or
    $current.entry -ne 'index.html' -or $current.files.path -notcontains 'index.html') {
    exit 1
}

# A compressed entry may ship only its .br sibling. Protect both names
# if the new manifest still lists them.
$keep = @{}
foreach ($file in $current.files) {
    if (!$file.path -or $file.sha256 -notmatch '^[0-9a-f]{64}$') { exit 1 }
    $keep[$file.path] = $true
    if ($file.br) { $keep[$file.path + '.br'] = $true }
}

function Remove-OldAsset($relative, $digest) {
    if ($keep.ContainsKey($relative) -or $digest -notmatch '^[0-9a-f]{64}$') { return }
    if ($relative -notmatch '^(browser\.[a-f0-9]+|assets/assets/vendor/mermaid-\d+\.\d+\.\d+)/[a-z0-9_.-]+(/[a-z0-9_.-]+)*$') { return }
    $boundary = [IO.Path]::GetDirectoryName((Join-Path $root $Matches[1]))
    $path = $root
    foreach ($part in $relative.Split('/')) {
        if ($part.EndsWith('.') -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) { return }
        $path = Join-Path $path $part
        if (!(Test-Path -LiteralPath $path)) { return }
    }
    if (![IO.File]::Exists($path) -or ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint)) { return }
    if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $digest) { return }
    [IO.File]::Delete($path)
    $dir = [IO.Path]::GetDirectoryName($path)
    while ($dir -ne $boundary -and ![IO.Directory]::GetFileSystemEntries($dir).Length) {
        [IO.Directory]::Delete($dir)
        $dir = [IO.Path]::GetDirectoryName($dir)
    }
}

foreach ($file in $previous.files) {
    Remove-OldAsset $file.path $file.sha256
    if ($file.br) { Remove-OldAsset ($file.path + '.br') $file.br.sha256 }
}
