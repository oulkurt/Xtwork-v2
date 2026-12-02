package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const winFileIDInfoClass = 18

type winFileIDInfo struct {
	VolumeSerialNumber uint64
	FileID             [16]byte
}

var (
	winKernel32                = syscall.NewLazyDLL("kernel32.dll")
	procGetVolumeInfoByHandleW = winKernel32.NewProc("GetVolumeInformationByHandleW")
	procGetFileInfoByHandleEx  = winKernel32.NewProc("GetFileInformationByHandleEx")
)

func init() {
	platformKernelDirIdentity = windowsKernelDirIdentity
	platformMatchKernelDirID = windowsMatchKernelDirIdentity
	platformVolumeFSName = windowsPathFSName
}

func windowsExtendedPath(path string) string {
	if strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\\.\`) {
		return path
	}
	full, err := syscall.FullPath(path)
	if err != nil {
		full = filepath.Clean(path)
		if !filepath.IsAbs(full) {
			if abs, absErr := filepath.Abs(full); absErr == nil {
				full = abs
			}
		}
	}
	if strings.HasPrefix(full, `\\?\`) || strings.HasPrefix(full, `\\.\`) {
		return full
	}
	if strings.HasPrefix(full, `\\`) {
		return `\\?\UNC\` + full[2:]
	}
	if len(full) >= 3 && full[1] == ':' && full[2] == '\\' {
		return `\\?\` + full
	}
	return full
}

func openWindowsDirHandleRaw(path string) (syscall.Handle, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	return syscall.CreateFile(
		p,
		0,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil,
		syscall.OPEN_EXISTING,
		syscall.FILE_FLAG_BACKUP_SEMANTICS|syscall.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
}

func openWindowsDirHandle(path string) (syscall.Handle, error) {
	if len(path) < 248 {
		if h, err := openWindowsDirHandleRaw(path); err == nil {
			return h, nil
		}
	}
	return openWindowsDirHandleRaw(windowsExtendedPath(path))
}

func windowsVolumeFSName(h syscall.Handle) string {
	if procGetVolumeInfoByHandleW.Find() != nil {
		return ""
	}
	var fsNameBuf [64]uint16
	r1, _, _ := procGetVolumeInfoByHandleW.Call(
		uintptr(h),
		0,
		0,
		0,
		0,
		0,
		uintptr(unsafe.Pointer(&fsNameBuf[0])),
		uintptr(len(fsNameBuf)),
	)
	if r1 == 0 {
		return ""
	}
	return syscall.UTF16ToString(fsNameBuf[:])
}

func windowsPathFSName(path string) string {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(h)
	return windowsVolumeFSName(h)
}

func isValidWinFileID128(id [16]byte) bool {
	allZero := true
	allOnes := true
	for _, b := range id {
		if b != 0 {
			allZero = false
		}
		if b != 0xff {
			allOnes = false
		}
	}
	return !allZero && !allOnes
}

func windowsFileID128(h syscall.Handle) (string, bool) {
	if procGetFileInfoByHandleEx.Find() != nil {
		return "", false
	}
	var idInfo winFileIDInfo
	r1, _, _ := procGetFileInfoByHandleEx.Call(
		uintptr(h),
		uintptr(winFileIDInfoClass),
		uintptr(unsafe.Pointer(&idInfo)),
		uintptr(unsafe.Sizeof(idInfo)),
	)
	if r1 == 0 || !isValidWinFileID128(idInfo.FileID) {
		return "", false
	}
	return fmt.Sprintf("winid128:%016x:%x", idInfo.VolumeSerialNumber, idInfo.FileID), true
}

func windowsFileID64(h syscall.Handle) (string, bool) {
	var data syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &data); err != nil {
		return "", false
	}
	if (data.FileIndexHigh == 0 && data.FileIndexLow == 0) || (data.FileIndexHigh == 0xffffffff && data.FileIndexLow == 0xffffffff) {
		return "", false
	}
	return fmt.Sprintf("winid64:%x:%x:%x", data.VolumeSerialNumber, data.FileIndexHigh, data.FileIndexLow), true
}

func windowsKernelDirIdentity(path string, info os.FileInfo) (string, bool) {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return "", false
	}
	defer syscall.CloseHandle(h)
	fsName := windowsVolumeFSName(h)
	isNTFS := strings.EqualFold(fsName, "NTFS")
	isReFS := strings.EqualFold(fsName, "ReFS")
	if !isNTFS && !isReFS {
		return "", false
	}
	if id, ok := windowsFileID128(h); ok {
		return id, true
	}
	if !isNTFS {
		return "", false
	}
	return windowsFileID64(h)
}

func windowsMatchKernelDirIdentity(path string, info os.FileInfo, expected string) bool {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)
	if strings.HasPrefix(expected, "winid128:") {
		id, ok := windowsFileID128(h)
		if !ok {
			return false
		}
		return expected == id || strings.HasPrefix(expected, id+":")
	}
	if strings.HasPrefix(expected, "winid64:") || strings.HasPrefix(expected, "winid:") {
		id, ok := windowsFileID64(h)
		if !ok {
			return false
		}
		if strings.HasPrefix(expected, "winid64:") {
			return expected == id || strings.HasPrefix(expected, id+":")
		}
		legacyPrefix := "winid:" + strings.TrimPrefix(id, "winid64:")
		return expected == legacyPrefix || strings.HasPrefix(expected, legacyPrefix+":")
	}
	return false
}
