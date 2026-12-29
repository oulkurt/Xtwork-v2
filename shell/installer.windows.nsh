!ifndef XTWORK_APP_ID
  !define XTWORK_APP_ID "cn.skykale.xtwork.v2"
!endif
!ifndef XTWORK_APP_EXE
  !define XTWORK_APP_EXE "xtwork-v2.exe"
!endif
!ifndef XTWORK_INSTALL_MARKER
  !define XTWORK_INSTALL_MARKER ".xtwork-v2-install-marker"
!endif
!ifndef XTWORK_WEBVIEW2_MIN_MAJOR
  !define XTWORK_WEBVIEW2_MIN_MAJOR 110
!endif
!ifndef XTWORK_WEBVIEW2_DOWNLOAD_URL
  !define XTWORK_WEBVIEW2_DOWNLOAD_URL "https://go.microsoft.com/fwlink/p/?LinkId=2124703"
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

Function XtworkParseMajorVersion
  Exch $0
  Push $1
  Push $2
  Push $3
  StrCpy $1 ""
  StrCmp $0 "" major_invalid
  StrCmp $0 "0.0.0.0" major_invalid
  StrCpy $2 0
major_loop:
  StrCpy $3 $0 1 $2
  StrCmp $3 "" major_end
  StrCmp $3 "." major_end
  StrCmp $3 "0" major_digit
  StrCmp $3 "1" major_digit
  StrCmp $3 "2" major_digit
  StrCmp $3 "3" major_digit
  StrCmp $3 "4" major_digit
  StrCmp $3 "5" major_digit
  StrCmp $3 "6" major_digit
  StrCmp $3 "7" major_digit
  StrCmp $3 "8" major_digit
  StrCmp $3 "9" major_digit
  Goto major_invalid
major_digit:
  StrCpy $1 "$1$3"
  IntOp $2 $2 + 1
  Goto major_loop
major_end:
  StrCmp $1 "" major_invalid
  IntOp $0 $1 + 0
  IntCmp $0 0 major_invalid major_invalid major_done
major_invalid:
  StrCpy $0 "0"
major_done:
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function XtworkReadWebView2ChannelVersion
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $1 "SOFTWARE\Microsoft\EdgeUpdate\Clients\$0"
  StrCpy $2 ""
  StrCpy $3 0
  SetRegView 32
  ReadRegStr $4 HKLM $1 "pv"
  Push $4
  Call XtworkParseMajorVersion
  Pop $5
  IntCmp $5 $3 check_hklm64 check_hklm64 0
  StrCpy $2 $4
  StrCpy $3 $5
check_hklm64:
  SetRegView 64
  ReadRegStr $4 HKLM $1 "pv"
  Push $4
  Call XtworkParseMajorVersion
  Pop $5
  IntCmp $5 $3 check_hkcu32 check_hkcu32 0
  StrCpy $2 $4
  StrCpy $3 $5
check_hkcu32:
  SetRegView 32
  ReadRegStr $4 HKCU $1 "pv"
  Push $4
  Call XtworkParseMajorVersion
  Pop $5
  IntCmp $5 $3 check_hkcu64 check_hkcu64 0
  StrCpy $2 $4
  StrCpy $3 $5
check_hkcu64:
  SetRegView 64
  ReadRegStr $4 HKCU $1 "pv"
  Push $4
  Call XtworkParseMajorVersion
  Pop $5
  IntCmp $5 $3 channel_done channel_done 0
  StrCpy $2 $4
  StrCpy $3 $5
channel_done:
  ClearErrors
  SetRegView 32
  StrCpy $0 $2
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

Function XtworkCheckWebView2Runtime
  IfSilent wv2_done
  Push $0
  Push $1
  StrCpy $0 ""
  Push "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  Call XtworkReadWebView2ChannelVersion
  Pop $0
  StrCmp $0 "" 0 wv2_found
  Push "{2CD8A007-E189-409D-A2C8-9AF4EF3C72AA}"
  Call XtworkReadWebView2ChannelVersion
  Pop $0
  StrCmp $0 "" 0 wv2_found
  Push "{0D50BFEC-CD6A-4F9A-964C-C7416E3ACB10}"
  Call XtworkReadWebView2ChannelVersion
  Pop $0
  StrCmp $0 "" 0 wv2_found
  Push "{65C35B14-6C1D-4122-AC46-7148CC9D6497}"
  Call XtworkReadWebView2ChannelVersion
  Pop $0
wv2_found:
  Push $0
  Call XtworkParseMajorVersion
  Pop $1
  IntCmp $1 0 wv2_missing wv2_missing 0
  IntCmp $1 ${XTWORK_WEBVIEW2_MIN_MAJOR} wv2_pop_done 0 wv2_pop_done
  MessageBox MB_YESNO|MB_ICONINFORMATION "检测到当前系统 Microsoft Edge WebView2 运行时版本较低（$0，建议 ${XTWORK_WEBVIEW2_MIN_MAJOR} 及以上）。$\r$\n$\r$\n小瞳 Work v2 已内置兼容支持，但仍建议更新 WebView2 运行时以获得最佳显示效果与稳定性。$\r$\n官方下载地址：${XTWORK_WEBVIEW2_DOWNLOAD_URL}$\r$\n$\r$\n是否立即打开微软官方页面下载更新？（选择「否」可继续安装）" IDYES wv2_open_download IDNO wv2_pop_done
wv2_missing:
  MessageBox MB_YESNO|MB_ICONEXCLAMATION "未检测到 Microsoft Edge WebView2 运行时，安装完成后应用界面可能无法打开。$\r$\n官方下载地址：${XTWORK_WEBVIEW2_DOWNLOAD_URL}$\r$\n$\r$\n是否立即打开微软官方页面下载安装 WebView2 运行时？（选择「否」仍可继续安装小瞳 Work v2）" IDYES wv2_open_download IDNO wv2_pop_done
wv2_open_download:
  ClearErrors
  ExecShell "open" "${XTWORK_WEBVIEW2_DOWNLOAD_URL}"
  IfErrors 0 wv2_pop_done
  ClearErrors
  MessageBox MB_OK|MB_ICONINFORMATION "无法自动打开浏览器，请手动访问以下地址下载 Microsoft Edge WebView2 运行时：$\r$\n$\r$\n${XTWORK_WEBVIEW2_DOWNLOAD_URL}"
wv2_pop_done:
  Pop $1
  Pop $0
wv2_done:
FunctionEnd

!macro customInit
  Push $0
  IfSilent 0 xtwork_custom_init_interactive
  Push "$INSTDIR"
  Call XtworkValidateInstallDir
  Pop $0
  StrCmp $0 "1" xtwork_custom_init_ok
  Pop $0
  SetErrorLevel 5
  Abort
xtwork_custom_init_interactive:
  Call XtworkCheckWebView2Runtime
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
