//go:build windows

package main

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

var (
	folderIDDocuments          = winGUID{0xFDD39AD0, 0x238F, 0x46F7, [8]byte{0xAD, 0x6B, 0x74, 0xC2, 0x95, 0x6E, 0x45, 0xB6}}
	shell32DLL                 = syscall.NewLazyDLL("shell32.dll")
	ole32DLL                   = syscall.NewLazyDLL("ole32.dll")
	procSHGetKnownFolderPath   = shell32DLL.NewProc("SHGetKnownFolderPath")
	procCoTaskMemFree          = ole32DLL.NewProc("CoTaskMemFree")
)

func userDocumentsDir() string {
	var rawPath *uint16
	r1, _, _ := procSHGetKnownFolderPath.Call(
		uintptr(unsafe.Pointer(&folderIDDocuments)),
		0,
		0,
		uintptr(unsafe.Pointer(&rawPath)),
	)
	if r1 == 0 && rawPath != nil {
		defer procCoTaskMemFree.Call(uintptr(unsafe.Pointer(rawPath)))
		resolved := syscall.UTF16ToString((*[1 << 15]uint16)(unsafe.Pointer(rawPath))[:])
		if resolved != "" {
			return filepath.Clean(resolved)
		}
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, "Documents")
}
