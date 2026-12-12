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
!macroend

!macro customUnInstall
  !insertmacro _LajiPathHelper "remove"
!macroend
