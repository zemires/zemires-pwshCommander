; electron-builder's NSIS include (electron-builder.yml `nsis.include`).
; pwshCommander hosts PowerShell 7 (pwsh.exe on PATH, 7.4.6 or later: the bridge targets .NET 8 and is
; compiled against System.Management.Automation 7.4.x, whose reference assembly has version 7.4.6.500; an
; older pwsh provides an older one, which .NET refuses to bind the bridge to). Keep PWSH_MIN_VERSION in step with the
; csproj's package. The installer checks for it at start; when it is missing or too old,
; a page before the others says so, with the download link and the winget command. Installing goes on
; either way: the app works once PowerShell is installed. Silent runs (the automatic updater) show nothing.

!ifndef BUILD_UNINSTALLER
  !include WordFunc.nsh

  !define PWSH_MIN_VERSION "7.4.6"
  !define PWSH_URL "https://aka.ms/powershell"
  !define PWSH_WINGET "winget install --id Microsoft.PowerShell --source winget"

  ; "" = not found, else the version found (Major.Minor.Patch).
  Var pwshFound
  ; 1 when the found version is new enough.
  Var pwshOk
  Var pwshLabel

  ; Runs EXE (a full path, or pwsh.exe found through PATH as the app does) and asks for its version.
  ; Sets $pwshFound (when it ran) and $pwshOk (when it is new enough); a later, older find does not undo $pwshOk.
  ; Through cmd.exe: started directly from this installer, the Store/winget package's app execution alias
  ; (WindowsApps\pwsh.exe) fails to launch.
  !macro pwshTry EXE
    ${If} $pwshOk != 1
      nsExec::ExecToStack /TIMEOUT=20000 `"$SYSDIR\cmd.exe" /d /s /c ""${EXE}" -NoLogo -NoProfile -NonInteractive -Command "$$v = $$PSVersionTable.PSVersion; [Console]::Out.Write(('{0}.{1}.{2}' -f $$v.Major, $$v.Minor, $$v.Patch))""`
      Pop $0 ; exit code, or "error" / "timeout"
      Pop $1 ; output
      ${If} $0 == "0"
      ${AndIf} $1 != ""
        StrCpy $pwshFound $1
        ${VersionCompare} $pwshFound "${PWSH_MIN_VERSION}" $2 ; 0 equal, 1 newer, 2 older
        ${If} $2 != "2"
          StrCpy $pwshOk 1
        ${EndIf}
      ${EndIf}
    ${EndIf}
  !macroend

  !macro pwshDetect
    StrCpy $pwshFound ""
    StrCpy $pwshOk 0
    !insertmacro pwshTry "pwsh.exe"
  !macroend

  !macro customInit
    ${IfNot} ${Silent}
      !insertmacro pwshDetect
    ${Else}
      StrCpy $pwshOk 1
    ${EndIf}
  !macroend

  ; Inserted by assistedInstaller.nsh before the other pages (after common.nsh and MUI2).
  !macro customWelcomePage
    Page custom pwshPageCreate pwshPageLeave

    Function pwshPageCreate
      ${If} $pwshOk == 1
        Abort ; skip the page
      ${EndIf}

      !insertmacro MUI_HEADER_TEXT "PowerShell 7 is required" "pwshCommander runs on PowerShell ${PWSH_MIN_VERSION} or later."

      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}

      ${If} $pwshFound == ""
        StrCpy $1 "PowerShell 7 (pwsh.exe) was not found on this computer."
      ${Else}
        StrCpy $1 "PowerShell $pwshFound was found, but pwshCommander needs ${PWSH_MIN_VERSION} or later."
      ${EndIf}
      ${NSD_CreateLabel} 0 0 100% 30u "$1$\r$\nInstall it from the PowerShell download page:"
      Pop $pwshLabel

      ${NSD_CreateLink} 0 32u 100% 12u "${PWSH_URL}"
      Pop $0
      ${NSD_OnClick} $0 pwshOpenLink

      ${NSD_CreateLabel} 0 50u 100% 10u "or in a terminal with:"
      Pop $0
      ${NSD_CreateText} 0 62u 100% 12u "${PWSH_WINGET}"
      Pop $0
      SendMessage $0 ${EM_SETREADONLY} 1 0

      ${NSD_CreateLabel} 0 86u 100% 30u "You can continue installing now: pwshCommander starts once PowerShell 7 is installed. Choose Check again after installing it."
      Pop $0

      ${NSD_CreateButton} 0 120u 70u 14u "&Check again"
      Pop $0
      ${NSD_OnClick} $0 pwshCheckAgain

      nsDialogs::Show
    FunctionEnd

    Function pwshPageLeave
    FunctionEnd

    Function pwshOpenLink
      ExecShell "open" "${PWSH_URL}"
    FunctionEnd

    ; A PowerShell installed after this installer started is not on its PATH yet, and the PATH in the
    ; registry can be longer than an NSIS string: so also try where the installers put pwsh.exe (the
    ; Store/winget package's alias, the MSI's folder). The app, started later, gets the new PATH.
    Function pwshCheckAgain
      !insertmacro pwshDetect
      ReadEnvStr $3 LOCALAPPDATA
      ${If} ${FileExists} "$3\Microsoft\WindowsApps\pwsh.exe"
        !insertmacro pwshTry "$3\Microsoft\WindowsApps\pwsh.exe"
      ${EndIf}
      ${If} ${FileExists} "$PROGRAMFILES64\PowerShell\7\pwsh.exe"
        !insertmacro pwshTry "$PROGRAMFILES64\PowerShell\7\pwsh.exe"
      ${EndIf}
      ${If} $pwshOk == 1
        ${NSD_SetText} $pwshLabel "PowerShell $pwshFound is installed. Choose Next to continue."
      ${ElseIf} $pwshFound == ""
        ${NSD_SetText} $pwshLabel "PowerShell 7 (pwsh.exe) was still not found.$\r$\nInstall it from the PowerShell download page:"
      ${Else}
        ${NSD_SetText} $pwshLabel "PowerShell $pwshFound was found, but pwshCommander needs ${PWSH_MIN_VERSION} or later.$\r$\nInstall it from the PowerShell download page:"
      ${EndIf}
    FunctionEnd
  !macroend
!endif
