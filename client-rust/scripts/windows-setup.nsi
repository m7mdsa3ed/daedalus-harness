; The Windows installer: for one person, without administrator rights. scripts/release-windows.mjs runs it with
; VERSION, EXE and OUT. The app runs it again to update itself, with /S /UPDATE and /D=<where it is>.
Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user

!include MUI2.nsh
!include FileFunc.nsh
!include LogicLib.nsh
!include WinVer.nsh
!include x64.nsh

; Not "Daedalus": that is the Electron app, and both can be installed.
!define NAME "Daedalus Rust"
!define PROGRAM "daedalus-client.exe"
!define ENTRY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DaedalusRust"

Name "${NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "${ENTRY}" "InstallLocation"
BrandingText "${NAME} ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" ""

!define MUI_ICON "..\..\deprecated\client\build\icon.ico"
!define MUI_UNICON "..\..\deprecated\client\build\icon.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PROGRAM}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var Updating

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "${NAME} needs 64-bit Windows 10 or newer." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  StrCpy $Updating 0
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $Updating 1
  ${EndIf}
FunctionEnd

Section
  SetOutPath "$INSTDIR"
  ; A program that is running cannot be written over, but it can be renamed. So the new one is written beside it
  ; and the two change places, and whatever goes wrong the old one is still there.
  Delete "$INSTDIR\${PROGRAM}.old"
  ${If} ${FileExists} "$INSTDIR\${PROGRAM}.old"
    ; Still running since the update before this one.
    GetTempFileName $2 "$INSTDIR"
    Delete "$2"
    Rename "$INSTDIR\${PROGRAM}.old" "$2"
    Delete /REBOOTOK "$2"
  ${EndIf}
  SetOverwrite try
  ClearErrors
  File "/oname=${PROGRAM}.new" "${EXE}"
  ${If} ${Errors}
    Goto failed
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\${PROGRAM}"
    Rename "$INSTDIR\${PROGRAM}" "$INSTDIR\${PROGRAM}.old"
    ${If} ${Errors}
      Goto failed
    ${EndIf}
  ${EndIf}
  Rename "$INSTDIR\${PROGRAM}.new" "$INSTDIR\${PROGRAM}"
  ${If} ${Errors}
    Rename "$INSTDIR\${PROGRAM}.old" "$INSTDIR\${PROGRAM}"
    Goto failed
  ${EndIf}
  Delete "$INSTDIR\${PROGRAM}.old"

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ${If} $Updating = 0
    CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$INSTDIR\${PROGRAM}"
  ${EndIf}
  WriteRegStr HKCU "${ENTRY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${ENTRY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${ENTRY}" "DisplayIcon" "$INSTDIR\${PROGRAM}"
  WriteRegStr HKCU "${ENTRY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${ENTRY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${ENTRY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${ENTRY}" "NoModify" 1
  WriteRegDWORD HKCU "${ENTRY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKCU "${ENTRY}" "EstimatedSize" $0
  Goto done

  failed:
  Delete "$INSTDIR\${PROGRAM}.new"
  MessageBox MB_ICONSTOP "${NAME} could not be written to $INSTDIR." /SD IDOK
  SetErrorLevel 2
  ${If} $Updating = 1
    Exec '"$INSTDIR\${PROGRAM}"'
  ${EndIf}
  Abort

  done:
  ${If} $Updating = 1
    Exec '"$INSTDIR\${PROGRAM}"'
  ${EndIf}
SectionEnd

Section Uninstall
  again:
  ClearErrors
  Delete "$INSTDIR\${PROGRAM}"
  ${If} ${Errors}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Close ${NAME} first, then try again." /SD IDCANCEL IDRETRY again
    SetErrorLevel 2
    Abort
  ${EndIf}
  Delete "$INSTDIR\${PROGRAM}.old"
  Delete "$INSTDIR\${PROGRAM}.new"
  Delete "$INSTDIR\Uninstall.exe"
  ; Not /r: the folder may have been somebody's own.
  RMDir "$INSTDIR"
  RMDir /r "$LOCALAPPDATA\daedalus-client-rust\updates"
  Delete "$SMPROGRAMS\${NAME}.lnk"
  DeleteRegKey HKCU "${ENTRY}"
SectionEnd
