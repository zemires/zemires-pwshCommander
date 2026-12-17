; Installer hooks for the Tauri prototype (bundle.windows.nsis.installerHooks).
; Only a presence check: the Electron installer's version check (resources/installer.nsh, 7.4.6+, Store
; alias, "Check again") is a migration item. Probes go through cmd.exe, as there, because the Store
; alias fails to start when the installer launches it directly. Silent installs skip the message.

!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToStack 'cmd.exe /c where pwsh.exe'
  Pop $0
  Pop $1
  StrCmp $0 "0" pc_pwsh_found
    MessageBox MB_OK|MB_ICONEXCLAMATION "pwshCommander needs PowerShell 7, which was not found on PATH.$\r$\n$\r$\nInstall it from https://aka.ms/powershell or with:$\r$\nwinget install Microsoft.PowerShell$\r$\n$\r$\nSetup continues; the app starts once PowerShell 7 is installed." /SD IDOK
  pc_pwsh_found:
!macroend
