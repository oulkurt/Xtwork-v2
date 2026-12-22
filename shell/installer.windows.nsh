!ifndef XTWORK_APP_ID
  !define XTWORK_APP_ID "cn.skykale.xtwork.v2"
!endif
!ifndef XTWORK_APP_EXE
  !define XTWORK_APP_EXE "xtwork-v2.exe"
!endif
!ifndef XTWORK_INSTALL_MARKER
  !define XTWORK_INSTALL_MARKER ".xtwork-v2-install-marker"
!endif

!macro XTWORK_DEFINE_DIR_GUARD UN
Function ${UN}XtworkTrimTrailingSlash
  Exch $0
  Push $1
  Push $2
trim_loop:
  StrLen $1 $0
  IntCmp $1 0 trim_done
  IntOp $2 $1 - 1
  StrCpy $1 $0 1 $2
  StrCmp $1 "\" trim_chop
  StrCmp $1 "/" trim_chop
  Goto trim_done
trim_chop:
  StrCpy $0 $0 $2
  Goto trim_loop
trim_done:
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}XtworkTrimLineEnd
  Exch $0
  Push $1
  Push $2
line_loop:
  StrLen $1 $0
  IntCmp $1 0 line_done
  IntOp $2 $1 - 1
  StrCpy $1 $0 1 $2
  StrCmp $1 "$\r" line_chop
  StrCmp $1 "$\n" line_chop
  Goto line_done
line_chop:
  StrCpy $0 $0 $2
  Goto line_loop
line_done:
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}XtworkStrContains
  Exch $0
  Exch
  Exch $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrLen $2 $0
  StrLen $3 $1
  IntCmp $2 0 str_found
  IntCmp $2 $3 str_start str_start str_not_found
str_start:
  IntOp $4 $3 - $2
  StrCpy $5 0
str_scan:
  StrCpy $6 $1 $2 $5
  StrCmp $6 $0 str_found
  IntCmp $5 $4 str_not_found 0 str_not_found
  IntOp $5 $5 + 1
  Goto str_scan
str_found:
  StrCpy $0 "1"
  Goto str_done
str_not_found:
  StrCpy $0 "0"
str_done:
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}XtworkIsProtectedOrInvalidPath
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $0
  Call ${UN}XtworkTrimTrailingSlash
  Pop $0
  StrLen $1 $0
  IntCmp $1 3 path_invalid path_invalid path_len_ok
path_len_ok:
  StrCpy $2 $0 1 1
  StrCmp $2 ":" 0 path_invalid
  StrCpy $2 $0 1 2
  StrCmp $2 "\" 0 path_invalid
  Push $0
  Push "/"
  Call ${UN}XtworkStrContains
  Pop $2
  StrCmp $2 "1" path_invalid
  Push $0
  Push "\..\"
  Call ${UN}XtworkStrContains
  Pop $2
  StrCmp $2 "1" path_invalid
  Push $0
  Push "\.\"
  Call ${UN}XtworkStrContains
  Pop $2
  StrCmp $2 "1" path_invalid
  StrCpy $2 $0 3 -3
  StrCmp $2 "\.." path_invalid
  StrCpy $2 $0 2 -2
  StrCmp $2 "\." path_invalid
  StrCpy $3 "$WINDIR\"
  StrLen $4 $3
  StrCpy $2 $0 $4
  StrCmp $2 $3 path_invalid
  StrCmp $0 "$WINDIR" path_invalid
  StrCmp $0 "$SYSDIR" path_invalid
  StrCmp $0 "$PROGRAMFILES" path_invalid
  StrCmp $0 "$PROGRAMFILES32" path_invalid
  StrCmp $0 "$PROGRAMFILES64" path_invalid
  StrCmp $0 "$COMMONFILES" path_invalid
  StrCmp $0 "$COMMONFILES32" path_invalid
  StrCmp $0 "$COMMONFILES64" path_invalid
  StrCmp $0 "$LOCALAPPDATA" path_invalid
  StrCmp $0 "$LOCALAPPDATA\Programs" path_invalid
  StrCmp $0 "$APPDATA" path_invalid
  StrCmp $0 "$PROFILE" path_invalid
  StrCmp $0 "$DESKTOP" path_invalid
  StrCmp $0 "$DOCUMENTS" path_invalid
  StrCmp $0 "$TEMP" path_invalid
  StrCmp $0 "$SMPROGRAMS" path_invalid
  StrCmp $0 "$STARTMENU" path_invalid
  StrCpy $0 "0"
  Goto path_done
path_invalid:
  StrCpy $0 "1"
path_done:
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function ${UN}XtworkIsOwnedAppDir
  Exch $0
  Push $1
  Push $2
  Push $3
  IfFileExists "$0\resources\app.asar" owned_no
  IfFileExists "$0\chrome_100_percent.pak" owned_no
  IfFileExists "$0\brand.json" 0 owned_no
  ClearErrors
  FileOpen $1 "$0\brand.json" r
  IfErrors owned_no
brand_read_loop:
  ClearErrors
  FileRead $1 $2
  IfErrors brand_eof
  StrCmp $2 "" brand_eof
  Push $2
  Push '"identifier"'
  Call ${UN}XtworkStrContains
  Pop $3
  StrCmp $3 "1" 0 brand_read_loop
  Push $2
  Push '"${XTWORK_APP_ID}"'
  Call ${UN}XtworkStrContains
  Pop $3
  StrCmp $3 "1" brand_matched brand_read_loop
brand_eof:
  FileClose $1
  Goto owned_no
brand_matched:
  FileClose $1
  IfFileExists "$0\${XTWORK_INSTALL_MARKER}" 0 check_mygo_files
  ClearErrors
  FileOpen $1 "$0\${XTWORK_INSTALL_MARKER}" r
  IfErrors owned_no
  ClearErrors
  FileRead $1 $2
  FileClose $1
  IfErrors owned_no
  Push $2
  Call ${UN}XtworkTrimLineEnd
  Pop $2
  StrCmp $2 "${XTWORK_APP_ID}" owned_yes owned_no
check_mygo_files:
  IfFileExists "$0\.mygo-files" owned_yes owned_no
owned_yes:
  StrCpy $0 "1"
  Goto owned_done
owned_no:
  StrCpy $0 "0"
owned_done:
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
!macroend

!insertmacro XTWORK_DEFINE_DIR_GUARD ""
!insertmacro XTWORK_DEFINE_DIR_GUARD "un."

Function XtworkValidateInstallDir
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $0
  Call XtworkTrimTrailingSlash
  Pop $0
  Push $0
  Call XtworkIsProtectedOrInvalidPath
  Pop $1
  StrCmp $1 "1" install_deny
  System::Call 'kernel32::GetFileAttributes(t r0) i .r1'
  IntCmp $1 -1 install_allow
  IntOp $2 $1 & 0x400
  IntCmp $2 0 install_not_reparse
  Goto install_deny
install_not_reparse:
  IntOp $2 $1 & 0x10
  IntCmp $2 0 install_deny
  ClearErrors
  FindFirst $3 $4 "$0\*.*"
  IfErrors install_allow
install_empty_loop:
  StrCmp $4 "" install_dir_empty
  StrCmp $4 "." install_next_entry
  StrCmp $4 ".." install_next_entry
  FindClose $3
  Goto install_dir_non_empty
install_next_entry:
  ClearErrors
  FindNext $3 $4
  IfErrors install_dir_empty
  Goto install_empty_loop
install_dir_empty:
  FindClose $3
  Goto install_allow
install_dir_non_empty:
  Push $0
  Call XtworkIsOwnedAppDir
  Pop $2
  StrCmp $2 "1" install_allow install_deny
install_allow:
  StrCpy $0 "1"
  Goto install_done
install_deny:
  StrCpy $0 "0"
install_done:
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function .onVerifyInstDir
  Push $0
  Push "$INSTDIR"
  Call XtworkValidateInstallDir
  Pop $0
  StrCmp $0 "1" verify_ok
  Pop $0
  Abort
verify_ok:
  Pop $0
FunctionEnd

!macro customInit
  Push $0
  IfSilent 0 xtwork_custom_init_ok
  Push "$INSTDIR"
  Call XtworkValidateInstallDir
  Pop $0
  StrCmp $0 "1" xtwork_custom_init_ok
  Pop $0
  SetErrorLevel 5
  Abort
xtwork_custom_init_ok:
  Pop $0
!macroend

Section "-XtworkPreInstallGuard"
  Push $0
  Push "$INSTDIR"
  Call XtworkValidateInstallDir
  Pop $0
  StrCmp $0 "1" xtwork_preinstall_ok
  Pop $0
  IfSilent xtwork_preinstall_silent
  MessageBox MB_OK|MB_ICONSTOP "Cannot install into:$\r$\n$INSTDIR$\r$\n$\r$\nChoose an empty directory or an existing Xiaotong Work v2 installation directory to protect existing files."
xtwork_preinstall_silent:
  SetErrorLevel 5
  Quit
xtwork_preinstall_ok:
  Pop $0
SectionEnd

!macro customInstall
  Push $0
  ClearErrors
  FileOpen $0 "$INSTDIR\${XTWORK_INSTALL_MARKER}" w
  IfErrors xtwork_marker_done
  FileWrite $0 "${XTWORK_APP_ID}$\r$\n"
  FileClose $0
xtwork_marker_done:
  Pop $0
!macroend

Function un.XtworkValidateUninstallDir
  Exch $0
  Push $1
  Push $2
  Push $0
  Call un.XtworkTrimTrailingSlash
  Pop $0
  Push $0
  Call un.XtworkIsProtectedOrInvalidPath
  Pop $1
  StrCmp $1 "1" un_dir_deny
  System::Call 'kernel32::GetFileAttributes(t r0) i .r1'
  IntCmp $1 -1 un_dir_deny
  IntOp $2 $1 & 0x400
  IntCmp $2 0 un_not_reparse
  Goto un_dir_deny
un_not_reparse:
  IntOp $2 $1 & 0x10
  IntCmp $2 0 un_dir_deny
  Push $0
  Call un.XtworkIsOwnedAppDir
  Pop $2
  StrCmp $2 "1" un_dir_allow un_dir_deny
un_dir_allow:
  StrCpy $0 "1"
  Goto un_dir_done
un_dir_deny:
  StrCpy $0 "0"
un_dir_done:
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function un.onInit
  Push $0
  Push "$INSTDIR"
  Call un.XtworkValidateUninstallDir
  Pop $0
  StrCmp $0 "1" un_init_ok
  Pop $0
  IfSilent un_init_silent
  MessageBox MB_OK|MB_ICONSTOP "Refusing to uninstall from an unrecognized or protected directory:$\r$\n$INSTDIR"
un_init_silent:
  SetErrorLevel 5
  Abort
un_init_ok:
  Pop $0
FunctionEnd

Function un.XtworkIsSafeEntryName
  Exch $0
  Push $1
  StrCmp $0 "" entry_unsafe
  StrCmp $0 "." entry_unsafe
  StrCmp $0 ".." entry_unsafe
  Push $0
  Push "\"
  Call un.XtworkStrContains
  Pop $1
  StrCmp $1 "1" entry_unsafe
  Push $0
  Push "/"
  Call un.XtworkStrContains
  Pop $1
  StrCmp $1 "1" entry_unsafe
  Push $0
  Push ":"
  Call un.XtworkStrContains
  Pop $1
  StrCmp $1 "1" entry_unsafe
  Push $0
  Push "*"
  Call un.XtworkStrContains
  Pop $1
  StrCmp $1 "1" entry_unsafe
  Push $0
  Push "?"
  Call un.XtworkStrContains
  Pop $1
  StrCmp $1 "1" entry_unsafe
  StrCpy $0 "1"
  Goto entry_done
entry_unsafe:
  StrCpy $0 "0"
entry_done:
  Pop $1
  Exch $0
FunctionEnd

Function un.XtworkRemoveOwnedEntry
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $0
  Call un.XtworkIsSafeEntryName
  Pop $1
  StrCmp $1 "1" 0 rm_done
  StrCpy $1 "$INSTDIR\$0"
  System::Call 'kernel32::GetFileAttributes(t r1) i .r2'
  IntCmp $2 -1 rm_done
  IntOp $3 $2 & 0x400
  IntCmp $3 0 rm_not_reparse
  RMDir "$1"
  Delete "$1"
  Goto rm_done
rm_not_reparse:
  IntOp $3 $2 & 0x10
  IntCmp $3 0 rm_file
  RMDir /r "$1"
  Goto rm_done
rm_file:
  Delete "$1"
rm_done:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

Function un.XtworkSafeCleanup
  Push $0
  Push $1
  Push $2
  Push $3
  Push "$INSTDIR"
  Call un.XtworkValidateUninstallDir
  Pop $0
  StrCmp $0 "1" un_clean_owned
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  SetErrorLevel 5
  Quit
un_clean_owned:
  IfFileExists "$INSTDIR\.mygo-files" 0 un_remove_known
  ClearErrors
  FileOpen $1 "$INSTDIR\.mygo-files" r
  IfErrors un_remove_known
un_filelist_loop:
  ClearErrors
  FileRead $1 $2
  IfErrors un_filelist_eof
  StrCmp $2 "" un_filelist_eof
  Push $2
  Call un.XtworkTrimLineEnd
  Pop $2
  Push $2
  Call un.XtworkRemoveOwnedEntry
  Goto un_filelist_loop
un_filelist_eof:
  FileClose $1
un_remove_known:
  Delete "$INSTDIR\${XTWORK_APP_EXE}"
  Delete "$INSTDIR\brand.json"
  Delete "$INSTDIR\icon.png"
  Delete "$INSTDIR\LICENSE.MyGo"
  Delete "$INSTDIR\.mygo-files"
  Delete "$INSTDIR\${XTWORK_INSTALL_MARKER}"
  Delete "$INSTDIR\Uninstall.exe"
  Push "node"
  Call un.XtworkRemoveOwnedEntry
  Push "server"
  Call un.XtworkRemoveOwnedEntry
  Push "runtime"
  Call un.XtworkRemoveOwnedEntry
  Push "im-bridge"
  Call un.XtworkRemoveOwnedEntry
  Push "plugin-host"
  Call un.XtworkRemoveOwnedEntry
  Push "plugins"
  Call un.XtworkRemoveOwnedEntry
  ClearErrors
  FindFirst $1 $2 "$INSTDIR\*.*"
  IfErrors un_try_rmdir
un_scan_loop:
  StrCmp $2 "" un_scan_clean
  StrCmp $2 "." un_scan_next
  StrCmp $2 ".." un_scan_next
  StrCmp $2 "Uninstall.exe" un_scan_next
  FindClose $1
  DetailPrint "Preserved non-application files remaining in $INSTDIR."
  IfSilent un_preserve_quit
  MessageBox MB_OK|MB_ICONINFORMATION "Xiaotong Work v2 has been uninstalled. Existing non-application files in $INSTDIR were preserved."
un_preserve_quit:
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  SetErrorLevel 0
  Quit
un_scan_next:
  ClearErrors
  FindNext $1 $2
  IfErrors un_scan_clean
  Goto un_scan_loop
un_scan_clean:
  FindClose $1
un_try_rmdir:
  RMDir "$INSTDIR"
  Pop $3
  Pop $2
  Pop $1
  Pop $0
FunctionEnd

!macro customUnInstall
  Call un.XtworkSafeCleanup
!macroend
