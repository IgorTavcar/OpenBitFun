; Inno Setup 6 script for OpenBitFun Desktop on Windows.
; Invoked by `scripts/windows-installer.mjs` via `ISCC.exe /D...`.

#ifndef AppName
  #define AppName "OpenBitFun"
#endif
#ifndef AppVersion
  #define AppVersion "2.0.0"
#endif
#ifndef AppPublisher
  #define AppPublisher "OpenBitFun Team"
#endif
#ifndef AppId
  #define AppId "com.openbitfun.desktop"
#endif
#ifndef AppExeName
  #define AppExeName "openbitfun-desktop.exe"
#endif
#ifndef InstallDirName
  #define InstallDirName "OpenBitFun"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename InstallDirName + "-Desktop-" + AppVersion + "-windows-x64"
#endif
#ifndef SourceDir
  #error "SourceDir must be passed via /DSourceDir=..."
#endif
#ifndef OutputDir
  #error "OutputDir must be passed via /DOutputDir=..."
#endif
#ifndef ArchAllowed
  #define ArchAllowed "x64compatible"
#endif
#ifndef ArchInstallIn64BitMode
  #define ArchInstallIn64BitMode "x64compatible"
#endif
#ifdef AppIcon
  #define ShortcutIcon "nsh\icon.ico"
#else
  #define ShortcutIcon AppExeName
#endif

[Setup]
#ifdef SignWindowsSetup
SignTool=openbitfun
SignedUninstaller=yes
#endif
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\{#InstallDirName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed={#ArchAllowed}
ArchitecturesInstallIn64BitMode={#ArchInstallIn64BitMode}
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UninstallDisplayIcon={app}\{#AppExeName}
#ifdef AppIcon
SetupIconFile={#AppIcon}
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#ShortcutIcon}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\{#ShortcutIcon}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(AppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent runasoriginaluser

[Code]
var
  PreviousBundleSaved: Boolean;

procedure PruneWebBundle;
var
  Paths: TArrayOfString;
  ResultCode: Integer;
begin
  SetArrayLength(Paths, 1);
  Paths[0] := ExpandConstant('{app}\nsh-web');
  if not SaveStringsToUTF8File(ExpandConstant('{tmp}\web-root.txt'), Paths, False) then Exit;
  if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -NonInteractive -EncodedCommand {#PruneWebBundle}',
    ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ResultCode)
    or (ResultCode <> 0) then
    Log('Could not prune the previous web bundle. Existing files were retained where possible.');
end;

#if AppId == "com.openbitfun.desktop"
procedure NotifyLegacyInstallation;
var
  Version, OldExe, LinkPath, Notice: String;
  Shell, Shortcut: Variant;
begin
  if WizardSilent then Exit;
  if not RegQueryStringValue(HKCU,
    'Software\Microsoft\Windows\CurrentVersion\Uninstall\OpenBitFun',
    'DisplayVersion', Version) then Exit;
  if Copy(Version, 1, 2) <> '1.' then Exit;
  OldExe := ExpandConstant('{localappdata}\OpenBitFun\openbitfun-desktop.exe');
  if not FileExists(OldExe) or
     (CompareText(OldExe, ExpandConstant('{app}\{#AppExeName}')) = 0) then Exit;

  Notice := 'OpenBitFun ' + Version + ' is still installed at ' + OldExe + '.' + #13#10;
  LinkPath := ExpandConstant('{userprograms}\OpenBitFun.lnk');
  if FileExists(LinkPath) then
  begin
    try
      Shell := CreateOleObject('WScript.Shell');
      Shortcut := Shell.CreateShortcut(LinkPath);
      if CompareText(Shortcut.TargetPath, OldExe) = 0 then
        Notice := Notice + 'Your Start menu shortcut still opens that version. ' +
          'Replace it with a shortcut to the new application.' + #13#10;
    except
      Log('Could not inspect the previous Start menu shortcut.');
    end;
  end;
  MsgBox(Notice + #13#10 + 'Use ' + ExpandConstant('{app}\{#AppExeName}') +
    ' to start the new version. When ready, uninstall only the 1.x version ' +
    'in Windows Settings and keep your application data.', mbInformation, MB_OK);
end;
#endif

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
    PreviousBundleSaved := FileExists(ExpandConstant('{app}\openbitfun-package.json')) and
      FileCopy(ExpandConstant('{app}\nsh-web\ui-bundle.json'),
        ExpandConstant('{tmp}\previous-ui-bundle.json'), True);
  if (CurStep = ssPostInstall) and PreviousBundleSaved then PruneWebBundle;
#if AppId == "com.openbitfun.desktop"
  if CurStep = ssPostInstall then NotifyLegacyInstallation;
#endif
end;
