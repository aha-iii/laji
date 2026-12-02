; Laji Agent NSIS hooks (included from electron-builder via build/installer.nsh).
; Default install dir without spaces — fixes Code launch and cmd path bugs on Windows.

!include "LogicLib.nsh"

!macro _LajiPathHelper action
  ${If} ${FileExists} "$INSTDIR\resources\laji-path.ps1"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\laji-path.ps1" -Action ${action} -Directory "$INSTDIR\resources\bin"'
  ${EndIf}
!macroend

!macro customInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\LajiAgent"
!macroend

!macro customInstall
  !insertmacro _LajiPathHelper "add"
!macroend

!macro customUnInstall
  !insertmacro _LajiPathHelper "remove"
!macroend
