import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('Bash fallbacks use the same kernel lock and never fall back to shlock', { skip: process.platform !== 'linux' }, t => {
  const temp = mkdtempSync(join(tmpdir(), 'openbitfun-native-lock-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const source = readFileSync(new URL('./install.sh', import.meta.url), 'utf8').split('for arg in "$@"; do')[0];
  const script = source + `
fixture="$(cd "$OPENBITFUN_INSTALL_TEST_ROOT" && pwd -P)"
mkdir -p "$fixture/host"
printf host > "$fixture/host/extension-host.js"
cat > "$fixture/source" <<'EXE'
#!/usr/bin/env bash
if [ "$1" = --internal-hold-installation-lock ]; then
  exec /usr/bin/python3 -c 'import fcntl,sys; lock=open(sys.argv[1],"a+"); fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB); print("OPENBITFUN_INSTALL_LOCK_V1",flush=True); sys.stdin.buffer.read()' "$2"
fi
echo new
EXE
chmod +x "$fixture/source"
shlock() { echo 'Incorrect PID-file lock fallback' >&2; return 97; }
for BACKEND in perl python native; do
  command() {
    if [ "$1" = -v ]; then
      case "$2" in
        flock) return 1;;
        perl) [ "$BACKEND" = perl ] || return 1;;
        python3) [ "$BACKEND" != native ] || return 1;;
      esac
    fi
    builtin command "$@"
  }
  destination="$fixture/$BACKEND"
  mkdir -p "$destination"
  printf old > "$destination/openbitfun"
  exec 8<>"$destination/.openbitfun-cli-install.lock"
  flock -n 8
  inode=$(stat -c '%i' "$destination/.openbitfun-cli-install.lock")
  if install_bundle "$fixture/source" "$fixture/host" "$destination"; then exit 31; fi
  [ "$(cat "$destination/openbitfun")" = old ]
  [ "$(stat -c '%i' "$destination/.openbitfun-cli-install.lock")" = "$inode" ]
  exec 8>&-
  install_bundle "$fixture/source" "$fixture/host" "$destination"
  [ "$("$destination/openbitfun" --version)" = new ]
  [ "$(stat -c '%i' "$destination/.openbitfun-cli-install.lock")" = "$inode" ]
  mktemp() {
    case "$*" in *'/.openbitfun-install.'*) return 1;; esac
    builtin command mktemp "$@"
  }
  install() {
    touch "$OPENBITFUN_INSTALL_TEST_ROOT/unexpected-stage"
    return 97
  }
  if install_bundle "$fixture/source" "$fixture/host" "$destination"; then exit 32; fi
  [ ! -e "$fixture/unexpected-stage" ]
  [ "$("$destination/openbitfun" --version)" = new ]
  unset -f install mktemp
done
echo 'PASS native lock fallback fixtures'
`;
  const file = join(temp, 'fixture.sh'); writeFileSync(file, script);
  const result = spawnSync('bash', [file], { encoding: 'utf8', timeout: 30000, windowsHide: true,
    env: { ...process.env, OPENBITFUN_INSTALL_TEST_ROOT: temp } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PASS native lock fallback fixtures/);
});

const shells = process.platform === 'win32' ? ['powershell.exe'] : ['bash'];
if (process.platform !== 'win32' && spawnSync('pwsh', ['-NoLogo', '-NoProfile', '-Version'], { windowsHide: true }).status === 0) {
  shells.push('pwsh');
}
for (const shell of shells) test(shell + ' serializes CLI updates, publishes complete media and retains failed recovery copies', t => {
  const temp = mkdtempSync(join(tmpdir(), 'openbitfun-cli-install-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const env = {
    ...process.env,
    OPENBITFUN_INSTALL_TEST_ROOT: temp,
    OPENBITFUN_INSTALL_TEST_STAGER: fileURLToPath(new URL('../../../scripts/cli/stage-remote-desktop.mjs', import.meta.url)),
    MEDIA_BIN: process.platform === 'win32' ? 'openbitfun-rd-stream.exe' : 'openbitfun-rd-stream',
  };
  let result;
  if (shell !== 'bash') {
    const source = readFileSync(new URL('./install.ps1', import.meta.url), 'utf8').split('$repoRoot = Resolve-RepoRoot')[0];
    const script = source + `
$fixture = $env:OPENBITFUN_INSTALL_TEST_ROOT
$source = Join-Path $fixture 'source.exe'
$hostSource = Join-Path $fixture 'host'
[IO.Directory]::CreateDirectory($hostSource) | Out-Null
[IO.File]::WriteAllText($source, 'new')
[IO.File]::WriteAllText((Join-Path $hostSource 'extension-host.js'), 'new host')
$script:failPublished = $false
$script:failRestore = $false
$script:failMediaRestore = $false
$script:corrupt = $false
function Assert-Entrypoint([string]$Executable) {
  if ([IO.File]::ReadAllText($Executable) -ne 'new') { throw 'Invalid staged binary' }
  if ($script:failPublished -and [IO.Path]::GetDirectoryName($Executable) -eq $script:destination) { throw 'Injected final verification failure' }
}
function Move-Item {
  param([string]$LiteralPath, [string]$Destination, [switch]$Force)
  if ($script:failRestore -and [IO.Path]::GetFileName($LiteralPath) -eq 'previous-openbitfun.exe') { throw 'Injected recovery failure' }
  if ($script:failMediaRestore -and [IO.Path]::GetFileName($LiteralPath) -eq 'previous-stream') { throw 'Injected media recovery failure' }
  Microsoft.PowerShell.Management\\Move-Item @PSBoundParameters
  if ($script:corrupt -and [IO.Path]::GetFileName($LiteralPath) -eq 'stream') {
    if ($scenario -eq 'helper') {
      [IO.File]::WriteAllText((Join-Path $Destination $env:MEDIA_BIN), 'corrupt')
    } else {
      [IO.File]::Delete((Join-Path $Destination 'viewer/input.js'))
    }
  }
}
function Prepare([string]$name) {
  $script:destination = Join-Path $fixture $name
  [IO.Directory]::CreateDirectory((Join-Path $script:destination 'resources/ext-host')) | Out-Null
  [IO.File]::WriteAllText((Join-Path $script:destination 'openbitfun.exe'), 'old')
  [IO.File]::WriteAllText((Join-Path $script:destination 'resources/ext-host/extension-host.js'), 'old host')
  [IO.File]::WriteAllText((Join-Path $script:destination 'user.txt'), 'keep')
}
function Check([bool]$condition) { if (!$condition) { throw 'Fixture assertion failed' } }
Prepare normal
Install-OpenBitFunCli $source $hostSource $destination
Check ([IO.File]::ReadAllText((Join-Path $destination 'openbitfun.exe')) -eq 'new')
Check ([IO.File]::ReadAllText((Join-Path $destination 'user.txt')) -eq 'keep')
$stageMedia = $env:OPENBITFUN_INSTALL_TEST_STAGER
$media = Join-Path $destination 'resources/openbitfun-rd-stream'
$bin = Join-Path $fixture $env:MEDIA_BIN
[IO.File]::WriteAllText($bin, 'media')
Install-OpenBitFunCli $source $hostSource $destination $stageMedia
foreach ($file in @($env:MEDIA_BIN, 'viewer/index.html', 'viewer/audio-worklet.js', 'third-party/glass/LICENSE', 'third-party/glass/NOTICES.txt')) {
  Check ([IO.File]::Exists((Join-Path $media $file)))
}
Install-OpenBitFunCli $source $hostSource $destination
Check ([IO.File]::ReadAllText((Join-Path $media $env:MEDIA_BIN)) -eq 'media')
Prepare redirected
$resources = Join-Path $destination 'resources'
$external = Join-Path $fixture 'external'
[IO.Directory]::Move($resources, $external)
$kind = if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) { 'Junction' } else { 'SymbolicLink' }
New-Item -ItemType $kind -Path $resources -Target $external | Out-Null
$failed = $false
try { Install-OpenBitFunCli $source $hostSource $destination $stageMedia } catch { $failed = $true }
Check $failed
Check ([IO.File]::ReadAllText((Join-Path $destination 'openbitfun.exe')) -eq 'old')
Check ([IO.File]::ReadAllText((Join-Path $external 'ext-host/extension-host.js')) -eq 'old host')
foreach ($scenario in @('missing', 'corrupt', 'helper', 'restore-media')) {
  Prepare $scenario
  $media = Join-Path $destination 'resources/openbitfun-rd-stream'
  [IO.Directory]::CreateDirectory($media) | Out-Null
  [IO.File]::WriteAllText((Join-Path $media 'prior'), 'old media')
  if ($scenario -eq 'missing') { [IO.File]::Delete($bin) } else { [IO.File]::WriteAllText($bin, 'updated') }
  $script:corrupt = $scenario -ne 'missing'
  $script:failMediaRestore = $scenario -eq 'restore-media'
  $failed = $false
  try { Install-OpenBitFunCli $source $hostSource $destination $stageMedia } catch { $failed = $true }
  Check $failed
  Check ([IO.File]::ReadAllText((Join-Path $destination 'openbitfun.exe')) -eq 'old')
  Check ([IO.File]::ReadAllText((Join-Path $destination 'resources/ext-host/extension-host.js')) -eq 'old host')
  if ($script:failMediaRestore) {
    $retained = @(Get-ChildItem -LiteralPath $destination -Directory -Force | Where-Object Name -Like '.openbitfun-install-*')
    Check ($retained.Count -eq 1)
    $media = Join-Path $retained[0].FullName 'previous-stream'
  }
  Check ([IO.File]::ReadAllText((Join-Path $media 'prior')) -eq 'old media')
}
$script:corrupt = $script:failMediaRestore = $false
Prepare locked
$lock = [IO.File]::Open((Join-Path $destination '.openbitfun-cli-install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$failed = $false
try { Install-OpenBitFunCli $source $hostSource $destination } catch { $failed = $true } finally { $lock.Dispose() }
Check $failed
Check ([IO.File]::ReadAllText((Join-Path $destination 'openbitfun.exe')) -eq 'old')
Prepare rollback
$script:failPublished = $true
$failed = $false
try { Install-OpenBitFunCli $source $hostSource $destination } catch { $failed = $true }
Check $failed
Check ([IO.File]::ReadAllText((Join-Path $destination 'openbitfun.exe')) -eq 'old')
Check ([IO.File]::ReadAllText((Join-Path $destination 'resources/ext-host/extension-host.js')) -eq 'old host')
Prepare recovery
$script:failRestore = $true
$failed = $false
try { Install-OpenBitFunCli $source $hostSource $destination } catch { $failed = $true }
Check $failed
$backup = @(Get-ChildItem -LiteralPath $destination -Directory -Force | Where-Object Name -Like '.openbitfun-install-*')
Check ($backup.Count -eq 1)
Check ([IO.File]::ReadAllText((Join-Path $backup[0].FullName 'previous-openbitfun.exe')) -eq 'old')
Write-Output 'PASS maintenance fixtures'
`;
    const file = join(temp, 'fixture.ps1');
    writeFileSync(file, script);
    result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-File', file, '-BinDir', temp],
      { encoding: 'utf8', windowsHide: true, timeout: 30000, env });
  } else {
    const source = readFileSync(new URL('./install.sh', import.meta.url), 'utf8').split('for arg in "$@"; do')[0];
    const script = source + `
fixture="$(cd "$OPENBITFUN_INSTALL_TEST_ROOT" && pwd -P)"
mkdir -p "$fixture/host"
printf '%s' 'new host' > "$fixture/host/extension-host.js"
cat > "$fixture/source" <<'EXE'
#!/usr/bin/env bash
if [ "\${FAIL_PUBLISHED:-0}" = 1 ] && [ "$(dirname "$0")" = "$DESTINATION" ]; then exit 1; fi
echo new
EXE
chmod +x "$fixture/source"
prepare() {
  export DESTINATION="$fixture/$1"
  mkdir -p "$DESTINATION/resources/ext-host"
  printf old > "$DESTINATION/openbitfun"
  printf 'old host' > "$DESTINATION/resources/ext-host/extension-host.js"
  printf keep > "$DESTINATION/user.txt"
}
prepare normal
install_bundle "$fixture/source" "$fixture/host" "$DESTINATION"
[ "$("$DESTINATION/openbitfun" --version)" = new ]
[ "$(cat "$DESTINATION/user.txt")" = keep ]
stage_media="$OPENBITFUN_INSTALL_TEST_STAGER"
printf media > "$fixture/$MEDIA_BIN"
if [ "$(uname -s)" = Linux ]; then printf gst > "$fixture/libglass_gst.so"; fi
install_bundle "$fixture/source" "$fixture/host" "$DESTINATION" "$stage_media"
media="$DESTINATION/resources/openbitfun-rd-stream"
[ -x "$media/$MEDIA_BIN" ]
if [ "$(uname -s)" = Linux ]; then [ "$(cat "$media/libglass_gst.so")" = gst ]; fi
for file in viewer/index.html viewer/audio-worklet.js third-party/glass/LICENSE third-party/glass/NOTICES.txt; do
  [ -s "$media/$file" ]
done
install_bundle "$fixture/source" "$fixture/host" "$DESTINATION"
[ "$(cat "$media/$MEDIA_BIN")" = media ]
prepare redirected
mv "$DESTINATION/resources" "$fixture/external"
ln -s "$fixture/external" "$DESTINATION/resources"
if install_bundle "$fixture/source" "$fixture/host" "$DESTINATION" "$stage_media"; then exit 21; fi
[ "$(cat "$DESTINATION/openbitfun")" = old ]
[ "$(cat "$fixture/external/ext-host/extension-host.js")" = 'old host' ]
mv() {
  case "$1" in
    */previous-stream) if [ "$SCENARIO" = restore-media ]; then return 91; fi ;;
    */stream)
      command mv "$@" || return 1
      if [ "$SCENARIO" = helper ]; then printf corrupt > "$2/$MEDIA_BIN"; else rm "$2/viewer/input.js"; fi
      return ;;
  esac
  command mv "$@"
}
export SCENARIO
for SCENARIO in missing corrupt helper restore-media; do
  prepare "$SCENARIO"
  media="$DESTINATION/resources/openbitfun-rd-stream"
  mkdir -p "$media"
  printf 'old media' > "$media/prior"
  if [ "$SCENARIO" = missing ]; then rm "$fixture/$MEDIA_BIN"; else printf updated > "$fixture/$MEDIA_BIN"; fi
  if install_bundle "$fixture/source" "$fixture/host" "$DESTINATION" "$stage_media"; then exit 19; fi
  [ "$(cat "$DESTINATION/openbitfun")" = old ]
  [ "$(cat "$DESTINATION/resources/ext-host/extension-host.js")" = 'old host' ]
  if [ "$SCENARIO" = restore-media ]; then
    media=$(find "$DESTINATION" -type d -name previous-stream)
  fi
  [ "$(cat "$media/prior")" = 'old media' ]
done
unset -f mv
prepare locked
exec 8>"$DESTINATION/.openbitfun-cli-install.lock"
if command -v flock >/dev/null 2>&1; then
  flock -n 8
else
  perl -MFcntl=:flock -e 'open(my $held, ">&=8") or die; flock($held, LOCK_EX|LOCK_NB) or die'
fi
if install_bundle "$fixture/source" "$fixture/host" "$DESTINATION"; then exit 11; fi
[ "$(cat "$DESTINATION/openbitfun")" = old ]
exec 8>&-
prepare rollback
export FAIL_PUBLISHED=1
if install_bundle "$fixture/source" "$fixture/host" "$DESTINATION"; then exit 12; fi
[ "$(cat "$DESTINATION/openbitfun")" = old ]
[ "$(cat "$DESTINATION/resources/ext-host/extension-host.js")" = 'old host' ]
prepare recovery
mv() { case "$1" in *previous-openbitfun) return 1;; esac; command mv "$@"; }
if install_bundle "$fixture/source" "$fixture/host" "$DESTINATION"; then exit 13; fi
backup=$(find "$DESTINATION" -name previous-openbitfun -type f)
[ "$(cat "$backup")" = old ]
echo 'PASS maintenance fixtures'
`;
    const file = join(temp, 'fixture.sh'); writeFileSync(file, script);
    result = spawnSync(shell, [file], { encoding: 'utf8', windowsHide: true, timeout: 30000, env });
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /PASS maintenance fixtures/);
});
