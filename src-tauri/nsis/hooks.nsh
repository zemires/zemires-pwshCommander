; SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0 OR LicenseRef-Commercial
; Copyright (c) zemires GmbH, CH-Baden

; Installer hooks (bundle.windows.nsis.installerHooks), after the Electron build's installer.nsh.
; pwshCommander hosts PowerShell 7 (pwsh.exe on PATH, 7.4.6 or later: the bridge targets .NET 8 and is compiled
; against System.Management.Automation 7.4.x, whose reference assembly has version 7.4.6.500; an older pwsh
; provides an older one, which .NET refuses to bind the bridge to). Keep PWSH_MIN_VERSION in step with the
; csproj's package. When pwsh is missing or too old, a page before the others says so, with the
; download link and the winget command. Installing goes on either way: the app works once PowerShell is
; installed. Silent and passive runs (the updater installs with /P) show nothing.
;
; Tauri includes this file before its own page list (after MUI2, FileFunc, WordFunc and LogicLib), so the page
; declared here comes first, like electron-builder's customWelcomePage. Its own variables ($PassiveMode) and
; defines (${PRODUCTNAME}) come after this file: functions here read the command line themselves and use
; PC_PRODUCT; the NSIS_HOOK_* macros are inserted later, inside Tauri's sections, where both exist.
;
; The switch from the Electron build (docs/design/plans/2026-12-17-installer-switch.md) is here too:
; - the install folder: Tauri's default for a per-user install would be %LOCALAPPDATA%\pwshCommander, the
;   app's own data folder; it becomes the Electron build's folder, else %LOCALAPPDATA%\Programs\pwshCommander;
; - the Electron build is uninstalled first (its shortcuts, pins and app data kept);
; - electron-updater starts this installer with --updated /S --force-run: --force-run starts the app after;
; - a desktop shortcut the user deleted is not brought back by an update (Tauri creates it on every silent run).

!include nsDialogs.nsh
!include LogicLib.nsh
!include WinMessages.nsh
!include FileFunc.nsh

; tauri.conf.json's productName (a Rust test keeps them equal).
!define PC_PRODUCT "pwshCommander"
; The Electron build's uninstall key and install key: electron-builder's UUID v5 of its appId
; ch.zemires.pwshcommander (tests/installerHooks.test.ts derives it).
!define PC_ELECTRON_GUID "34ae2e20-d05f-5c0f-bdce-69bb453b2ff2"
!define PC_UNINSTALL_KEYS "Software\Microsoft\Windows\CurrentVersion\Uninstall"

; The Electron build's folder, "" when it is not installed (pcFindElectron).
Var pcElectronDir
; 1 once the install folder was chosen (the first page, or the install section for silent and passive runs).
Var pcDirChosen
; 1 when pwshCommander (either build) was installed before this run; 1 when its desktop shortcut existed.
Var pcHadInstall
Var pcHadDesktop
Var pcTmp
Var pcTries
Var pcHandle

; Sets $pcElectronDir to the Electron build's folder when its uninstall key is there.
!macro pcFindElectron
  StrCpy $pcElectronDir ""
  ReadRegStr $pcTmp HKCU "${PC_UNINSTALL_KEYS}\${PC_ELECTRON_GUID}" "UninstallString"
  ${If} $pcTmp != ""
    ReadRegStr $pcElectronDir HKCU "Software\${PC_ELECTRON_GUID}" "InstallLocation"
    ${If} $pcElectronDir == ""
    ${AndIf} ${FileExists} "$LOCALAPPDATA\Programs\${PC_PRODUCT}\Uninstall ${PC_PRODUCT}.exe"
      StrCpy $pcElectronDir "$LOCALAPPDATA\Programs\${PC_PRODUCT}"
    ${EndIf}
  ${EndIf}
!macroend

; The install folder: left alone when this build was installed before (Tauri restored its folder) or /D= gave
; one (then $INSTDIR is not Tauri's default); else the Electron build's folder, else Programs\pwshCommander.
!macro pcChooseInstDir
  StrCpy $pcDirChosen 1
  ReadRegStr $pcTmp HKCU "${PC_UNINSTALL_KEYS}\${PC_PRODUCT}" "UninstallString"
  ${If} $pcTmp == ""
  ${AndIf} $INSTDIR == "$LOCALAPPDATA\${PC_PRODUCT}"
    !insertmacro pcFindElectron
    ${If} $pcElectronDir != ""
      StrCpy $INSTDIR $pcElectronDir
    ${Else}
      StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PC_PRODUCT}"
    ${EndIf}
  ${EndIf}
!macroend

; Waits until FILE can be opened for writing: the app, or a pwsh it started (which loads the bridge dll), has
; exited. Silent and passive runs wait up to 15 s and go on; interactive ones ask to retry or cancel.
!macro pcWaitUnlocked FILE
  StrCpy $pcTries 0
  ${Do}
    ${IfNot} ${FileExists} "${FILE}"
      ${ExitDo}
    ${EndIf}
    ClearErrors
    FileOpen $pcHandle "${FILE}" a
    ${IfNot} ${Errors}
      FileClose $pcHandle
      ${ExitDo}
    ${EndIf}
    IntOp $pcTries $pcTries + 1
    ${If} $pcTries >= 30
      ${If} ${Silent}
      ${OrIf} $PassiveMode = 1
        ${ExitDo}
      ${EndIf}
      ${If} ${Cmd} `MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "${PC_PRODUCT} or one of its PowerShell sessions is still running.$\r$\nClose it, then choose Retry." IDCANCEL`
        Abort "${PC_PRODUCT} is still running."
      ${EndIf}
      StrCpy $pcTries 0
    ${EndIf}
    Sleep 500
  ${Loop}
!macroend

; Points the shortcut LNK at this install when it still points at the Electron build's exe in another folder
; (its uninstaller keeps the shortcuts).
!macro pcRetargetShortcut LNK
  ${If} ${FileExists} "${LNK}"
    !insertmacro IsShortcutTarget "${LNK}" "$pcElectronDir\${PC_PRODUCT}.exe"
    Pop $pcTmp
    ${If} $pcTmp = 1
      !insertmacro SetShortcutTarget "${LNK}" "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
  ${EndIf}
!macroend

; Uninstalls the Electron build: its own uninstaller, with --updated and --keep-shortcuts as electron-builder
; runs it before an update (shortcuts, taskbar pins and %APPDATA%\pwshCommander stay), then what it leaves.
!macro pcRemoveElectron
  ${If} $pcElectronDir != ""
    !insertmacro pcWaitUnlocked "$pcElectronDir\${PC_PRODUCT}.exe"
    !insertmacro pcWaitUnlocked "$pcElectronDir\resources\bridge\PwshCommander.Bridge.dll"
    ${If} ${FileExists} "$pcElectronDir\Uninstall ${PC_PRODUCT}.exe"
      DetailPrint "Removing the previous version from $pcElectronDir"
      ; _?= runs it in place, so ExecWait waits for it (an NSIS uninstaller otherwise copies itself to %TEMP%).
      ClearErrors
      ExecWait '"$pcElectronDir\Uninstall ${PC_PRODUCT}.exe" /currentuser /S --updated --keep-shortcuts _?=$pcElectronDir' $pcTmp
      ${If} ${Errors}
      ${OrIf} $pcTmp != 0
        DetailPrint "The previous version's uninstaller failed ($pcTmp)"
        ${IfNot} ${Silent}
        ${AndIf} $PassiveMode != 1
          ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "The previous version of ${PC_PRODUCT} could not be removed completely.$\r$\nContinue installing anyway?" IDCANCEL`
            Abort "The previous version could not be removed."
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ; What the uninstaller leaves or did not remove: itself (run with _?=), and Electron's own files, by name
    ; (the top level of the v0.9.1 installer's app-64.7z, plus names of older Electron versions), and
    ; uninstallerIcon.ico, which electron-builder's installer writes itself (electron-builder.yml uninstallerIcon).
    Delete "$pcElectronDir\Uninstall ${PC_PRODUCT}.exe"
    Delete "$pcElectronDir\uninstallerIcon.ico"
    RMDir /r "$pcElectronDir\resources"
    RMDir /r "$pcElectronDir\locales"
    Delete "$pcElectronDir\chrome_100_percent.pak"
    Delete "$pcElectronDir\chrome_200_percent.pak"
    Delete "$pcElectronDir\resources.pak"
    Delete "$pcElectronDir\icudtl.dat"
    Delete "$pcElectronDir\snapshot_blob.bin"
    Delete "$pcElectronDir\v8_context_snapshot.bin"
    Delete "$pcElectronDir\d3dcompiler_47.dll"
    Delete "$pcElectronDir\dxcompiler.dll"
    Delete "$pcElectronDir\dxil.dll"
    Delete "$pcElectronDir\electron_wer.dll"
    Delete "$pcElectronDir\ffmpeg.dll"
    Delete "$pcElectronDir\libEGL.dll"
    Delete "$pcElectronDir\libGLESv2.dll"
    Delete "$pcElectronDir\vk_swiftshader.dll"
    Delete "$pcElectronDir\vk_swiftshader_icd.json"
    Delete "$pcElectronDir\vulkan-1.dll"
    Delete "$pcElectronDir\LICENSE.electron.txt"
    Delete "$pcElectronDir\LICENSES.chromium.html"
    ${If} $pcElectronDir != $INSTDIR
      Delete "$pcElectronDir\${PC_PRODUCT}.exe"
      RMDir "$pcElectronDir"
    ${EndIf}
    DeleteRegKey HKCU "${PC_UNINSTALL_KEYS}\${PC_ELECTRON_GUID}"
    DeleteRegKey HKCU "Software\${PC_ELECTRON_GUID}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Silent and passive runs show no page, so the folder is chosen here (then the files go there).
  ${If} $pcDirChosen != 1
    !insertmacro pcChooseInstDir
    SetOutPath $INSTDIR
  ${EndIf}
  !insertmacro pcFindElectron
  ; Before anything is removed or created: was it installed, did the user keep a desktop shortcut?
  StrCpy $pcHadInstall 0
  ReadRegStr $pcTmp HKCU "${PC_UNINSTALL_KEYS}\${PC_PRODUCT}" "UninstallString"
  ${If} $pcTmp != ""
  ${OrIf} $pcElectronDir != ""
    StrCpy $pcHadInstall 1
  ${EndIf}
  StrCpy $pcHadDesktop 0
  ${If} ${FileExists} "$DESKTOP\${PC_PRODUCT}.lnk"
    StrCpy $pcHadDesktop 1
  ${EndIf}
  !insertmacro pcRemoveElectron
  ; Its uninstaller may have removed the folder the files go to.
  SetOutPath $INSTDIR
  ; A pwsh left from a closed app still holds the bridge.
  !insertmacro pcWaitUnlocked "$INSTDIR\bridge\PwshCommander.Bridge.dll"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ${If} $pcElectronDir != ""
  ${AndIf} $pcElectronDir != $INSTDIR
    !insertmacro pcRetargetShortcut "$DESKTOP\${PC_PRODUCT}.lnk"
    !insertmacro pcRetargetShortcut "$SMPROGRAMS\${PC_PRODUCT}.lnk"
  ${EndIf}
  ; Tauri creates the desktop shortcut on every silent or passive run; an update keeps the user's choice.
  ${If} $pcHadInstall = 1
  ${AndIf} $pcHadDesktop != 1
    Delete "$DESKTOP\${PC_PRODUCT}.lnk"
  ${EndIf}
  ; electron-updater asks to start the app after a silent install (Tauri's own flag is /R).
  ${GetParameters} $pcTmp
  ClearErrors
  ${GetOptions} $pcTmp "--force-run" $pcHandle
  ${IfNot} ${Errors}
  ${AndIf} ${Silent}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  ${EndIf}
!macroend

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

Page custom pwshPageCreate pwshPageLeave

Function pwshPageCreate
  ; Runs before Tauri's directory page, so that page shows the folder.
  !insertmacro pcChooseInstDir
  ; Silent (/S) and passive (/P, the updater) installs skip the page and the check.
  ${If} ${Silent}
    Abort
  ${EndIf}
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/P" $1
  ${IfNot} ${Errors}
    Abort
  ${EndIf}

  !insertmacro pwshDetect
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

; A PowerShell installed after this installer started is not on its PATH yet, and the PATH in the registry can be
; longer than an NSIS string: so also try where the installers put pwsh.exe (the Store/winget package's alias,
; the MSI's folder). The app, started later, gets the new PATH.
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
