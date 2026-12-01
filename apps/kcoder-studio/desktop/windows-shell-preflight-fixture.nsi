Unicode true
RequestExecutionLevel user
Name "Owned KCoder process preflight fixture"
OutFile "${FIXTURE_OUT}"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "MUI2.nsh"
!addincludedir "${FIXTURE_NSIS_INCLUDE}"
!addplugindir "${FIXTURE_PLUGIN_DIR}"
!define APP_GUID "${FIXTURE_GUID}"
!define APP_EXECUTABLE_FILENAME "kcoder-studio.exe"
Var installMode
!ifdef FIXTURE_PREVIOUS_UNINSTALLER
  !define BUILD_UNINSTALLER
!endif
!include "${FIXTURE_SHELL_HOOK}"
!include "allowOnlyOneInstallerInstance.nsh"

!ifndef FIXTURE_PREVIOUS_UNINSTALLER
  !insertmacro customPageAfterChangeDir
  !insertmacro MUI_PAGE_INSTFILES
!endif
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
LangString appCannotBeClosed 1033 "Close the owned application first"
LangString appCannotBeClosed 2052 "Close the owned application first"

!macro requireOwnedInstallation
  IfFileExists "$INSTDIR\owned-preflight-fixture" +3
  SetErrorLevel 80
  Quit
!macroend

Function .onInit
  !insertmacro requireOwnedInstallation
  StrCpy $installMode "CurrentUser"
  !ifndef FIXTURE_PREVIOUS_UNINSTALLER
    !insertmacro customInit
  !endif
FunctionEnd
Section "Owned fixture"
  !ifdef FIXTURE_PREVIOUS_UNINSTALLER
    WriteUninstaller "$INSTDIR\owned-old-uninstaller.exe"
  !else
    !insertmacro CHECK_APP_RUNNING
    ClearErrors
    ExecWait '"$INSTDIR\owned-old-uninstaller.exe" /S /KEEP_APP_DATA /currentuser --updated _?=$INSTDIR' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      SetErrorLevel 81
      Quit
    ${EndIf}
    FileOpen $0 "$INSTDIR\owned-upgrade-completed" w
    FileClose $0
  !endif
SectionEnd

!ifdef FIXTURE_PREVIOUS_UNINSTALLER
  Function un.onInit
    !insertmacro requireOwnedInstallation
    # The old silent uninstaller checks before initMultiUser.
    !insertmacro CHECK_APP_RUNNING
  FunctionEnd
  Section "un.Owned fixture"
    FileOpen $0 "$INSTDIR\owned-legacy-uninstaller-completed" w
    FileClose $0
  SectionEnd
!endif
