package main

import (
	"fmt"
	"os"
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

func openWindowsDirHandle(path string) (syscall.Handle, error) {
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

func windowsFileID128(h syscall.Handle, info os.FileInfo) (string, bool) {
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
	return fmt.Sprintf("winid128:%016x:%x:%o", idInfo.VolumeSerialNumber, idInfo.FileID, info.Mode().Perm()), true
}

func windowsFileID64(h syscall.Handle, info os.FileInfo) (string, bool) {
	var data syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &data); err != nil {
		return "", false
	}
	if (data.FileIndexHigh == 0 && data.FileIndexLow == 0) || (data.FileIndexHigh == 0xffffffff && data.FileIndexLow == 0xffffffff) {
		return "", false
	}
	return fmt.Sprintf("winid:%x:%x:%x:%o", data.VolumeSerialNumber, data.FileIndexHigh, data.FileIndexLow, info.Mode().Perm()), true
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
	if id, ok := windowsFileID128(h, info); ok {
		return id, true
	}
	if !isNTFS {
		return "", false
	}
	return windowsFileID64(h, info)
}

func windowsMatchKernelDirIdentity(path string, info os.FileInfo, expected string) bool {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(h)
	if strings.HasPrefix(expected, "winid128:") {
		id, ok := windowsFileID128(h, info)
		return ok && id == expected
	}
	if strings.HasPrefix(expected, "winid:") {
		id, ok := windowsFileID64(h, info)
		return ok && id == expected
	}
	return false
}
