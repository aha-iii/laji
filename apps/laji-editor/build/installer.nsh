; NSIS customisation for the Laji installer (electron-builder `nsis.include`).
;
; Adds one optional step to the standard assisted installer: putting the bundled
; `laji.exe` / `lajid.exe` directory (`<install dir>\resources\bin`)
; on the current user's PATH, so the CLI and the desktop app share one daemon
; build. The actual edit is done by resources\laji-path.ps1 (see that file for
; why it is not written from NSIS).
;
; Interactive install: a checkbox page after the directory page, checked by default.
; Silent install (/S): the page never runs, so the switch decides —
;   "Laji Setup.exe" /S /AddToPath=1   → add it
;   "Laji Setup.exe" /S                → leave PATH alone (default)
; Uninstall always removes the entry it owns.

!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "FileFunc.nsh"

; "1" = add the directory to PATH. Set in preInit (which both the installer and
; the uninstaller run), so it must be declared for both compilation passes.
Var NerveAddToPath

!macro NerveRunPathScript action
  ; The script ships as an extraResource; skip silently if a partial install lacks it.
  ${If} ${FileExists} "$INSTDIR\resources\laji-path.ps1"
    DetailPrint "laji: ${action} $INSTDIR\resources\bin in the user PATH"
    nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\laji-path.ps1" -Action ${action} -Directory "$INSTDIR\resources\bin"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "laji: PATH update returned $0; PATH was left unchanged"
    ${EndIf}
  ${EndIf}
!macroend

!macro preInit
  ; Default for silent installs; the interactive page overwrites it.
  StrCpy $NerveAddToPath "0"
!macroend

!macro customPageAfterChangeDir
  Page custom nervePathPageCreate nervePathPageLeave
!macroend

; electron-builder compiles this script twice: once with BUILD_UNINSTALLER (which
; leaves out the installer pages) and once for the installer. The page callbacks
; and the variable they use must therefore exist in the installer pass only:
; NSIS treats unreferenced functions and variables as warnings and
; electron-builder compiles with /WX.
!ifndef BUILD_UNINSTALLER

Var NerveAddToPathCheck   ; checkbox handle, read by the page's leave callback

; The header text is left to MUI: this file is included before MUI2.nsh, so
; MUI_HEADER_TEXT is not defined yet. The page explains itself in its labels.
Function nervePathPageCreate
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 24u "The installer bundles the laji CLI and the lajid daemon next to the app. Adding their directory to your PATH lets you run `laji` in a terminal against the same daemon build the app uses."
  Pop $1
  ${NSD_CreateCheckbox} 0 30u 100% 12u "Add laji to PATH (current user only)"
  Pop $NerveAddToPathCheck
  ${NSD_SetState} $NerveAddToPathCheck ${BST_CHECKED}
  ${NSD_CreateLabel} 0 46u 100% 20u "Already open terminals keep their old PATH until they are restarted. Uninstalling removes the entry again."
  Pop $1
  nsDialogs::Show
FunctionEnd

Function nervePathPageLeave
  ${NSD_GetState} $NerveAddToPathCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $NerveAddToPath "1"
  ${Else}
    StrCpy $NerveAddToPath "0"
  ${EndIf}
FunctionEnd

!endif ; BUILD_UNINSTALLER

!macro customInstall
  ; Silent installs pass the choice on the command line.
  ${GetParameters} $R0
  ${GetOptions} $R0 "/AddToPath=" $R1
  ${If} $R1 == "1"
    StrCpy $NerveAddToPath "1"
  ${ElseIf} $R1 == "0"
    StrCpy $NerveAddToPath "0"
  ${EndIf}

  ${If} $NerveAddToPath == "1"
    !insertmacro NerveRunPathScript "add"
  ${EndIf}
!macroend

; The uninstaller removes the entry from `customUnInit`, which runs before the
; installed files (including the helper script) are deleted. `customUnInstall`
; runs after the deletion and would find nothing to call.
!macro customUnInit
  !insertmacro NerveRunPathScript "remove"
!macroend
