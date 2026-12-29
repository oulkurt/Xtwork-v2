//go:build windows

package main

import (
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

var (
	wv2Advapi32         = syscall.NewLazyDLL("advapi32.dll")
	wv2RegOpenKeyExW    = wv2Advapi32.NewProc("RegOpenKeyExW")
	wv2RegQueryValueExW = wv2Advapi32.NewProc("RegQueryValueExW")
	wv2RegCloseKey      = wv2Advapi32.NewProc("RegCloseKey")
)

const (
	wv2HkeyCurrentUser  = 0x80000001
	wv2HkeyLocalMachine = 0x80000002
	wv2KeyQueryValue    = 0x0001
	wv2KeyWow6432Key    = 0x0200
)

func readWebView2RegistryString(machine bool, path, name string) string {
	root := uintptr(wv2HkeyCurrentUser)
	if machine {
		root = uintptr(wv2HkeyLocalMachine)
	}
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return ""
	}
	n, err := syscall.UTF16PtrFromString(name)
	if err != nil {
		return ""
	}
	var key uintptr
	if r, _, _ := wv2RegOpenKeyExW.Call(root, uintptr(unsafe.Pointer(p)), 0, wv2KeyQueryValue|wv2KeyWow6432Key, uintptr(unsafe.Pointer(&key))); r != 0 {
		return ""
	}
	defer wv2RegCloseKey.Call(key)
	var typ, size uint32
	if r, _, _ := wv2RegQueryValueExW.Call(key, uintptr(unsafe.Pointer(n)), 0, uintptr(unsafe.Pointer(&typ)), 0, uintptr(unsafe.Pointer(&size))); r != 0 || size == 0 {
		return ""
	}
	buf := make([]uint16, size/2+1)
	if r, _, _ := wv2RegQueryValueExW.Call(key, uintptr(unsafe.Pointer(n)), 0, uintptr(unsafe.Pointer(&typ)), uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size))); r != 0 {
		return ""
	}
	return syscall.UTF16ToString(buf)
}

func detectWindowsWebView2Version() string {
	return resolveInstalledWebView2Version(
		os.Getenv("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER"),
		runtime.GOARCH,
		readWebView2RegistryString,
		func(dir, arch string) bool {
			return webView2ClientDLLPath(dir, arch) != ""
		},
	)
}
