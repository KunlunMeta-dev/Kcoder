!define KCODER_INSTALLER_SHELL_DIR "${__FILEDIR__}\windows-shell"
Var /GLOBAL pid

LangString kcoderProcessesStillRunning 1033 "KCoder processes from this installation are still running. Quit Studio from the system tray and close its CLI sessions, then select Retry."
LangString kcoderProcessesStillRunning 2052 "此安装的 KCoder 进程仍在运行。请从系统托盘退出 Studio 并关闭相关 CLI 会话，然后点重试。"
LangString kcoderProcessVerificationFailed 1033 "Setup could not verify that the processes from this installation have exited. Quit Studio from the system tray and close its CLI sessions, then select Retry."
LangString kcoderProcessVerificationFailed 2052 "安装器未能确认此安装的 KCoder 进程已退出。请从系统托盘退出 Studio 并关闭相关 CLI 会话，然后点重试。"

!ifndef BUILD_UNINSTALLER
!include "nsDialogs.nsh"
!include "UAC.nsh"
LangString kcoderPayloadCopyFailed 1033 "Setup could not copy and verify the application files. Check that the installation folder is available and writable, then run Setup again."
LangString kcoderPayloadCopyFailed 2052 "安装器未能复制并核验应用文件。请确认安装目录可写且可访问，然后重新运行安装程序。"
LangString kcoderCliPathRegistrationFailed 1033 "The application files are installed, but Setup could not verify the CLI in PATH. Run Setup again to repair it."
LangString kcoderCliPathRegistrationFailed 2052 "应用文件已安装，但未能确认 CLI 已加入 PATH。请重新运行安装程序进行修复。"
LangString kcoderLaunchPathAccessDenied 1033 "KCoder Studio cannot start here because the current user cannot read a parent folder. Select an installation folder whose parent folders this Windows account can read."
LangString kcoderLaunchPathAccessDenied 2052 "当前账号无法读取安装位置的某个上级目录，KCoder Studio 无法在此启动。请选择当前账号能读取各级上级目录的安装位置。"

# Called by the pinned electron-builder extraction template before registration.
Var kcoderPayloadScope
!macro kcoderCopyExtractedPayload SOURCE DESTINATION
  Push $0
  Push $1
  File /oname=$PLUGINSDIR\kcoder-payload.json "${KCODER_PAYLOAD_CATALOG}"
  File /oname=$PLUGINSDIR\kcoder-copy-install-payload.ps1 "${KCODER_INSTALLER_SHELL_DIR}\copy-install-payload.ps1"
  StrCpy $kcoderPayloadScope "current"
  ${If} $installMode == "all"
    StrCpy $kcoderPayloadScope "all"
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\kcoder-copy-install-payload.ps1" -InstallScope "$kcoderPayloadScope" -Catalog "$PLUGINSDIR\kcoder-payload.json" -ExpectedSha256 "${KCODER_PAYLOAD_SHA256}" -Source "${SOURCE}\." -Destination "${DESTINATION}\."'
  Pop $0
  Pop $1
  ${If} $0 != "0"
    DetailPrint "$1"
    DetailPrint "$(kcoderPayloadCopyFailed)"
    MessageBox MB_OK|MB_ICONSTOP "$(kcoderPayloadCopyFailed)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  Pop $1
  Pop $0
!macroend

Var kcoderDataRoot
Var kcoderCacheRoot
Var kcoderDataRootEdit
Var kcoderCacheRootEdit
Var kcoderStoragePerUser
Var kcoderStorageArgs

LangString kcoderStorageTitle 1033 "Data and cache folders"
LangString kcoderStorageTitle 2052 "数据与缓存目录"
LangString kcoderStorageDescription 1033 "Choose folders independently of the application installation folder."
LangString kcoderStorageDescription 2052 "数据位置与软件安装目录分别设置。"
LangString kcoderStorageHelp 1033 "Leave a field empty to keep its saved choice or first-launch default. Changing existing data requires migration preview; the current location stays active until migration completes."
LangString kcoderStorageHelp 2052 "留空将保留已选位置，首次安装则使用默认位置。更改已有数据位置须先预览迁移，迁移完成前仍使用原目录。"
LangString kcoderStorageData 1033 "Configuration and data folder:"
LangString kcoderStorageData 2052 "配置与数据目录："
LangString kcoderStorageCache 1033 "Temporary files and cache folder:"
LangString kcoderStorageCache 2052 "临时与缓存目录："
LangString kcoderStorageBrowse 1033 "Browse..."
LangString kcoderStorageBrowse 2052 "浏览..."
LangString kcoderStorageDeferred 1033 "This installation is for all users or is elevated. Each account chooses its own data and cache folders at first launch. No personal location is saved by this installer."
LangString kcoderStorageDeferred 2052 "此次为全用户安装或已提权。各账户将在首次启动时选择自己的数据与缓存目录，安装器不会保存个人目录。"
LangString kcoderStorageAccountError 1033 "Data/cache arguments require a non-elevated current-user installation. Install without these arguments, then choose folders when running Studio as the intended user."
LangString kcoderStorageAccountError 2052 "数据与缓存参数仅适用于未提权的当前用户安装。请去掉这些参数，安装后由实际使用账户启动 Studio 选择目录。"
LangString kcoderStoragePathError 1033 "Enter absolute folder paths without quotes or line breaks, or leave fields empty. If the paths exceed the installer's limit, choose shorter paths or select them at first launch."
LangString kcoderStoragePathError 2052 "请输入不含引号或换行的绝对目录，或将字段留空。若路径超出安装器长度限制，请缩短路径或在首次启动时选择。"
LangString kcoderStorageFailed 1033 "Setup could not confirm this account's storage and sign-in data preparation. Studio was not opened. Keep the existing sign-in and device pairing data."
LangString kcoderStorageFailed 2052 "安装器未能确认当前账户的存储和登录数据已准备就绪，Studio 未启动。请保留现有登录和设备配对数据。"
LangString kcoderStorageOverlap 1033 "Choose separate, non-nested data and cache folders. Migration destinations must also be separate from their sources. Keep the original data."
LangString kcoderStorageOverlap 2052 "配置与数据目录和缓存目录不能相同或互相包含。迁移时请另选不与原目录重叠的目标。原数据已保留。"
LangString kcoderStorageDenied 1033 "The current account cannot access the requested folders. Choose writable local folders and keep the original data."
LangString kcoderStorageDenied 2052 "当前账户无权读写所选目录。请选择当前账户可读写的本地文件夹，保留原数据。"
LangString kcoderStorageSpace 1033 "Not enough disk space. Free space or choose another drive. Keep the original data."
LangString kcoderStorageSpace 2052 "磁盘空间不足。请释放空间或另选磁盘，保留原数据。"
LangString kcoderStoragePath 1033 "The folder is invalid or its path is too long. Choose a shorter local directory and keep the original data."
LangString kcoderStoragePath 2052 "目录无效或路径过长。请选择有效的较短本地目录，保留原数据。"
LangString kcoderStorageOccupied 1033 "The folder already contains data or migration is pending. Keep existing data and wait for migration or select an empty destination."
LangString kcoderStorageOccupied 2052 "目标目录已有数据，或存储迁移尚未结束。请保留原数据，等待迁移完成或另选空目录。"
LangString kcoderChannelStorageFailed 1033 "Setup could not safely prepare this account's channel database. Studio was not opened. Keep the existing channel database and its backups."
LangString kcoderChannelStorageFailed 2052 "安装器未能安全准备当前账户的通道数据库，Studio 未启动。请保留现有通道数据库和备份。"

!macro customInit
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/KCODER_DATA_ROOT=" $kcoderDataRoot
  ${IfNot} ${Errors}
  ${AndIf} $kcoderDataRoot == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderStoragePathError)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ClearErrors
  ${GetOptions} $R0 "/KCODER_CACHE_ROOT=" $kcoderCacheRoot
  ${IfNot} ${Errors}
  ${AndIf} $kcoderCacheRoot == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderStoragePathError)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  Call kcoderCheckStorageAccount
!macroend

!macro customPageAfterChangeDir
  Page custom kcoderStoragePage kcoderStoragePageLeave

  # The assisted electron-builder install section skips CHECK_APP_RUNNING in
  # the UAC inner instance, which still runs the previous silent uninstaller.
  # Check at the chosen installation directory before that section runs.
  Section "-KCoder elevated process preflight"
    ${If} ${UAC_IsInnerInstance}
      !insertmacro customCheckAppRunning
    ${EndIf}
  SectionEnd

  Function kcoderCheckStorageAccount
    StrCpy $kcoderStoragePerUser "1"
    ${If} $installMode == "all"
    ${OrIf} ${UAC_IsInnerInstance}
    ${OrIf} ${UAC_IsAdmin}
      StrCpy $kcoderStoragePerUser "0"
      ${If} $kcoderDataRoot != ""
      ${OrIf} $kcoderCacheRoot != ""
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderStorageAccountError)" /SD IDOK
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Function kcoderStoragePage
    Call kcoderCheckStorageAccount
    !insertmacro MUI_HEADER_TEXT "$(kcoderStorageTitle)" "$(kcoderStorageDescription)"
    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}
    ${If} $kcoderStoragePerUser == "0"
      ${NSD_CreateLabel} 0 0 100% 60u "$(kcoderStorageDeferred)"
      Pop $0
    ${Else}
      ${NSD_CreateLabel} 0 0 100% 44u "$(kcoderStorageHelp)"
      Pop $0
      ${NSD_CreateLabel} 0 50u 100% 12u "$(kcoderStorageData)"
      Pop $0
      ${NSD_CreateDirRequest} 0 64u 78% 14u "$kcoderDataRoot"
      Pop $kcoderDataRootEdit
      ${NSD_CreateBrowseButton} 80% 63u 20% 16u "$(kcoderStorageBrowse)"
      Pop $0
      ${NSD_OnClick} $0 kcoderBrowseDataRoot
      ${NSD_CreateLabel} 0 88u 100% 12u "$(kcoderStorageCache)"
      Pop $0
      ${NSD_CreateDirRequest} 0 102u 78% 14u "$kcoderCacheRoot"
      Pop $kcoderCacheRootEdit
      ${NSD_CreateBrowseButton} 80% 101u 20% 16u "$(kcoderStorageBrowse)"
      Pop $0
      ${NSD_OnClick} $0 kcoderBrowseCacheRoot
    ${EndIf}
    nsDialogs::Show
  FunctionEnd

  Function kcoderBrowseDataRoot
    Pop $0
    ${NSD_GetText} $kcoderDataRootEdit $kcoderDataRoot
    nsDialogs::SelectFolderDialog "$(kcoderStorageData)" "$kcoderDataRoot"
    Pop $0
    ${If} $0 != error
      ${NSD_SetText} $kcoderDataRootEdit $0
    ${EndIf}
  FunctionEnd

  Function kcoderBrowseCacheRoot
    Pop $0
    ${NSD_GetText} $kcoderCacheRootEdit $kcoderCacheRoot
    nsDialogs::SelectFolderDialog "$(kcoderStorageCache)" "$kcoderCacheRoot"
    Pop $0
    ${If} $0 != error
      ${NSD_SetText} $kcoderCacheRootEdit $0
    ${EndIf}
  FunctionEnd

  Function kcoderStoragePageLeave
    ${If} $kcoderStoragePerUser == "1"
      ${NSD_GetText} $kcoderDataRootEdit $kcoderDataRoot
      ${NSD_GetText} $kcoderCacheRootEdit $kcoderCacheRoot
      Call kcoderValidateStorageArguments
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderStoragePathError)"
        Abort
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Function kcoderValidateStorageArguments
    ClearErrors
    # Do not let NSIS truncate a root or its command-line quoting.
    StrLen $R1 $kcoderDataRoot
    StrLen $R2 $kcoderCacheRoot
    StrLen $R3 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    IntOp $R1 $R1 + $R2
    IntOp $R1 $R1 + $R3
    IntOp $R1 $R1 + 256
    ${If} $R1 >= ${NSIS_MAX_STRLEN}
      SetErrors
      Return
    ${EndIf}
    StrCpy $R1 "$kcoderDataRoot$kcoderCacheRoot"
    StrCpy $R2 0
    ${Do}
      StrCpy $R3 $R1 1 $R2
      ${If} $R3 == ""
        ${ExitDo}
      ${EndIf}
      ${If} $R3 == '$\"'
      ${OrIf} $R3 == '$\r'
      ${OrIf} $R3 == '$\n'
        SetErrors
        Return
      ${EndIf}
      IntOp $R2 $R2 + 1
    ${Loop}
  FunctionEnd
!macroend
!endif

!macro kcoderRunProcessPreflight MODE TIMEOUT
  Push $R7
  StrCpy $R7 ""
!ifndef BUILD_UNINSTALLER
  ${If} $R0 == "User"
    StrCpy $R7 " -RequireReadableLaunchPath"
  ${EndIf}
!endif
  nsExec::ExecToStack /TIMEOUT=${TIMEOUT} '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\kcoder-process-preflight.ps1" -InstallDir "$INSTDIR\." -Scope "$R0" -AppGuid "${APP_GUID}" -InstallerPid $pid -Mode ${MODE}$R7'
  Pop $0
  Pop $1
  Pop $R7
  DetailPrint "$1"
!ifndef BUILD_UNINSTALLER
  ${If} $0 == 21
    DetailPrint "$(kcoderLaunchPathAccessDenied)"
    MessageBox MB_OK|MB_ICONSTOP "$(kcoderLaunchPathAccessDenied)" /SD IDOK
    SetErrorLevel 21
    Quit
  ${EndIf}
!endif
!macroend

!macro customCheckAppRunning
!ifndef BUILD_UNINSTALLER
  Call kcoderCheckStorageAccount
  Call kcoderValidateStorageArguments
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderStoragePathError)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
!endif
  InitPluginsDir
  File /oname=$PLUGINSDIR\kcoder-process-preflight.ps1 "${KCODER_INSTALLER_SHELL_DIR}\close-installed-processes.ps1"
  System::Call 'kernel32::GetCurrentProcessId() i.r9'
  StrCpy $pid $9
!ifdef BUILD_UNINSTALLER
  # A silent uninstaller checks before initMultiUser sets the registry scope.
  StrCpy $R0 "Directory"
!else
  StrCpy $R0 "User"
  ${If} $installMode == "all"
  ${OrIf} ${UAC_IsInnerInstance}
    StrCpy $R0 "Machine"
  ${EndIf}
!endif
  StrCpy $R1 "0"

  kcoderPreflightInspect:
  !insertmacro kcoderRunProcessPreflight Inspect 45000
  ${If} $0 == 0
    Goto kcoderPreflightComplete
  ${EndIf}
  ${If} ${Silent}
    ${If} $0 == 10
      DetailPrint "$(kcoderProcessesStillRunning)"
    ${Else}
      DetailPrint "$(kcoderProcessVerificationFailed)"
    ${EndIf}
    SetErrorLevel 2
    Quit
  ${EndIf}

  ${If} $0 != 10
    Goto kcoderPreflightRetryVerification
  ${EndIf}
  ${If} $R1 == "0"
    ${If} $LANGUAGE == 2052
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "需要先关闭此安装的 Studio、CLI 和后台进程。继续会中断其中正在执行的任务。是否关闭并继续？" /SD IDCANCEL IDCANCEL kcoderPreflightCancelled
    ${Else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "Studio, CLI and background processes from this installation must close. Continuing will interrupt their active tasks. Close them and continue?" /SD IDCANCEL IDCANCEL kcoderPreflightCancelled
    ${EndIf}
    StrCpy $R1 "1"
    !insertmacro kcoderRunProcessPreflight Close 90000
    ${If} $0 == 0
      Goto kcoderPreflightComplete
    ${ElseIf} $0 == 10
      Goto kcoderPreflightInspect
    ${EndIf}
    Goto kcoderPreflightRetryVerification
  ${EndIf}
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(kcoderProcessesStillRunning)" /SD IDCANCEL IDRETRY kcoderPreflightInspect
  Goto kcoderPreflightCancelled

  kcoderPreflightRetryVerification:
  MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(kcoderProcessVerificationFailed)" /SD IDCANCEL IDRETRY kcoderPreflightInspect
  kcoderPreflightCancelled:
    SetErrorLevel 2
    Quit
  kcoderPreflightComplete:
!macroend

!macro customInstall
  # The verified payload is in place. A later profile error must not skip CLI setup.
  StrCpy $R0 "User"
  ${If} $installMode == "all"
    StrCpy $R0 "Machine"
  ${EndIf}
  DetailPrint "Installing KCoder CLI command ($R0)..."
  File /oname=$PLUGINSDIR\install-cli.ps1 "${KCODER_INSTALLER_SHELL_DIR}\install-cli.ps1"
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-cli.ps1" -InstallDir "$INSTDIR\." -Mode Install -Scope "$R0"'
  Pop $0
  Pop $1
  DetailPrint "$1"
  ${If} $0 != 0
    DetailPrint "KCoder CLI PATH registration failed (exit $0)."
    IfSilent +2
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(kcoderCliPathRegistrationFailed)" /SD IDOK
  ${EndIf}
  # Elevated/all-user installation must not publish an administrator's personal choice.
  Call kcoderCheckStorageAccount
  ${If} $kcoderStoragePerUser == "1"
    StrCpy $kcoderStorageArgs ""
    # A final \. keeps a trailing backslash from escaping the Windows argument quote.
    ${If} $kcoderDataRoot != ""
      StrCpy $kcoderStorageArgs '$kcoderStorageArgs --data-root "$kcoderDataRoot\."'
    ${EndIf}
    ${If} $kcoderCacheRoot != ""
      StrCpy $kcoderStorageArgs '$kcoderStorageArgs --cache-root "$kcoderCacheRoot\."'
    ${EndIf}
    ${If} ${Silent}
      StrCpy $kcoderStorageArgs "$kcoderStorageArgs --storage-install-silent"
    ${EndIf}
    DetailPrint "Preparing KCoder startup for the current Windows account..."
    StrCpy $0 ""
    ClearErrors
    ExecWait '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" --prepare-windows-startup --storage-install-repair-mobile-ledger$kcoderStorageArgs' $0
    ${If} ${Errors}
    ${OrIf} $0 != 0
      StrCpy $R0 "$(kcoderStorageFailed)"
      ${If} $0 == 3
        StrCpy $R0 "$(kcoderChannelStorageFailed)"
      ${ElseIf} $0 == 41
        StrCpy $R0 "$(kcoderStorageOverlap)"
      ${ElseIf} $0 == 42
        StrCpy $R0 "$(kcoderStorageDenied)"
      ${ElseIf} $0 == 43
        StrCpy $R0 "$(kcoderStorageSpace)"
      ${ElseIf} $0 == 44
        StrCpy $R0 "$(kcoderStoragePath)"
      ${ElseIf} $0 == 45
        StrCpy $R0 "$(kcoderStorageOccupied)"
      ${EndIf}
      DetailPrint "$R0"
      MessageBox MB_OK|MB_ICONEXCLAMATION "$R0" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${Else}
    DetailPrint "Personal storage choice deferred to the actual user's first launch."
  ${EndIf}
  # Run after electron-builder creates or retains this installation's shortcuts.
  File /oname=$PLUGINSDIR\repair-shortcuts.ps1 "${KCODER_INSTALLER_SHELL_DIR}\repair-shortcuts.ps1"
  nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\repair-shortcuts.ps1" -InstallDir "$INSTDIR" -ExecutableName "${APP_EXECUTABLE_FILENAME}" -DesktopLink "$newDesktopLink" -StartMenuLink "$newStartMenuLink"'
  Pop $0
  Pop $1
  DetailPrint "$1"
  ${If} $0 != 0
    DetailPrint "KCoder shortcut icon update failed (exit $0)."
    IfSilent +2
      MessageBox MB_OK|MB_ICONEXCLAMATION "KCoder installed, but Windows shortcut icons could not be refreshed. Run the installer again to retry."
  ${EndIf}
  ${If} $kcoderStoragePerUser == "1"
  ${AndIf} ${FileExists} "$INSTDIR\resources\shell\file-open-candidates.json"
    File /oname=$PLUGINSDIR\install-file-open.ps1 "${KCODER_INSTALLER_SHELL_DIR}\install-file-open.ps1"
    nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-file-open.ps1" -InstallDir "$INSTDIR\." -ExecutableName "${APP_EXECUTABLE_FILENAME}" -Mode Install'
    Pop $0
    Pop $1
    ${If} $0 != 0
      DetailPrint "KCoder Open With candidates were not registered (exit $0)."
    ${EndIf}
  ${ElseIf} ${FileExists} "$INSTDIR\resources\shell\file-open-candidates.json"
    DetailPrint "KCoder Open With registration deferred to each user's first ordinary launch."
  ${EndIf}
!macroend

!macro customUnInstall
  # Keep the cleanup code available after the installed files have been removed.
  InitPluginsDir
  File /oname=$PLUGINSDIR\kcoder-cli-cleanup.ps1 "${KCODER_INSTALLER_SHELL_DIR}\install-cli.ps1"
  File /oname=$PLUGINSDIR\kcoder-file-open-cleanup.ps1 "${KCODER_INSTALLER_SHELL_DIR}\install-file-open.ps1"
!macroend

!macro customUnInstallSection
  Section "un.-KCoder CLI PATH"
    SectionIn RO
    # Failed atomic upgrade removal aborts before this section can change PATH.
    StrCpy $R0 "User"
    ${If} $installMode == "all"
      StrCpy $R0 "Machine"
    ${EndIf}
    nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\kcoder-cli-cleanup.ps1" -InstallDir "$INSTDIR" -Mode Uninstall -Scope "$R0"'
    Pop $0
    Pop $1
    DetailPrint "$1"
    ${If} $0 != 0
      DetailPrint "KCoder CLI PATH cleanup failed (exit $0)."
    ${EndIf}
    # Upgrades use --updated when invoking the existing silent uninstaller.
    # Preserve its valid candidates until the next package is in place.
    ${GetParameters} $R1
    ClearErrors
    ${GetOptions} $R1 "--updated" $R2
    ${If} ${Errors}
    # A non-elevated launch may own HKCU candidates even for an all-user install.
    # The cleanup helper requires the same SID, executable and retained commands.
    ${AndIf} ${FileExists} "$PLUGINSDIR\kcoder-file-open-cleanup.ps1"
      nsExec::ExecToStack /TIMEOUT=30000 '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\kcoder-file-open-cleanup.ps1" -InstallDir "$INSTDIR\." -ExecutableName "${APP_EXECUTABLE_FILENAME}" -Mode Uninstall'
      Pop $0
      Pop $1
      ${If} $0 != 0
        DetailPrint "KCoder Open With candidates were preserved (exit $0)."
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend
