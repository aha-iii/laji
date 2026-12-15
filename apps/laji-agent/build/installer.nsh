; Laji Agent NSIS hooks (included from electron-builder via build/installer.nsh).
; Default install dir without spaces — fixes Code launch and cmd path bugs on Windows.

!include "LogicLib.nsh"

!macro _LajiPathHelper action
  ${If} ${FileExists} "$INSTDIR\resources\laji-path.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\laji-path.ps1" -Action ${action} -Directory "$INSTDIR\resources\bin"'
  ${EndIf}
!macroend

!macro customInit
  ; 2.2.2 起产品名去掉 Agent，安装目录跟着搬到 Programs\Laji。老版本装在
  ; Programs\LajiAgent，electron-builder 会先跑旧卸载器再装到这里，不会留两份；
  ; 用户数据在 %APPDATA%，卸载不动它（deleteAppDataOnUninstall: false）。
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Laji"
!macroend

!macro customInstall
  !insertmacro _LajiPathHelper "add"
  ; The shell keeps separate taskbar links across upgrades. Repair existing
  ; links before electron-builder starts the app through the Start menu.
  File /oname=$PLUGINSDIR\repair-laji-links.ps1 "${BUILD_RESOURCES_DIR}\repair-laji-links.ps1"
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\repair-laji-links.ps1" -Target "$appExe" -PreviousDirectory "$perUserInstallationFolder\."'
  Pop $0
  ${If} $0 == 10
    System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
  ${ElseIf} $0 != 0
    DetailPrint "Laji shortcut repair failed ($0)"
  ${EndIf}
!macroend

!macro customUnInstall
  !insertmacro _LajiPathHelper "remove"
!macroend
