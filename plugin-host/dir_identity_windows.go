package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

const (
	winFileIDInfoClass         = 18
	winMovefileReplaceExisting = 0x1
	winMovefileWriteThrough    = 0x8
)

type winFileIDInfo struct {
	VolumeSerialNumber uint64
	FileID             [16]byte
}

var (
	winKernel32                = syscall.NewLazyDLL("kernel32.dll")
	procGetVolumeInfoByHandleW = winKernel32.NewProc("GetVolumeInformationByHandleW")
	procGetFileInfoByHandleEx  = winKernel32.NewProc("GetFileInformationByHandleEx")
	procMoveFileExW            = winKernel32.NewProc("MoveFileExW")
	errWinKernelIDUnavailable  = errors.New("windows kernel directory identity unavailable")
)

func init() {
	platformKernelDirIdentity = windowsKernelDirIdentity
	platformMatchKernelDirID = windowsMatchKernelDirIdentity
	platformVolumeFSName = windowsPathFSName
	platformReplaceFileDurable = windowsReplaceFileDurable
	platformSyncFileDurable = windowsSyncFileDurable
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

func openWindowsFileWriteHandleRaw(path string) (syscall.Handle, error) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	return syscall.CreateFile(
		p,
		syscall.GENERIC_WRITE,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil,
		syscall.OPEN_EXISTING,
		syscall.FILE_ATTRIBUTE_NORMAL,
		0,
	)
}

func windowsMoveFileWriteThroughRaw(src, dst string) error {
	if err := procMoveFileExW.Find(); err != nil {
		return err
	}
	from, err := syscall.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	to, err := syscall.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	r1, _, e1 := procMoveFileExW.Call(
		uintptr(unsafe.Pointer(from)),
		uintptr(unsafe.Pointer(to)),
		uintptr(winMovefileReplaceExisting|winMovefileWriteThrough),
	)
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return e1
		}
		return syscall.EINVAL
	}
	return nil
}

func windowsReplaceFileDurable(src, dst string) error {
	if len(src) < 248 && len(dst) < 248 {
		if err := windowsMoveFileWriteThroughRaw(src, dst); err == nil {
			return nil
		}
	}
	return windowsMoveFileWriteThroughRaw(windowsExtendedPath(src), windowsExtendedPath(dst))
}

func windowsSyncFileDurable(path string) error {
	var h syscall.Handle
	var err error
	if len(path) < 248 {
		h, err = openWindowsFileWriteHandleRaw(path)
	} else {
		err = syscall.ENAMETOOLONG
	}
	if err != nil {
		h, err = openWindowsFileWriteHandleRaw(windowsExtendedPath(path))
		if err != nil {
			return err
		}
	}
	flushErr := syscall.FlushFileBuffers(h)
	closeErr := syscall.CloseHandle(h)
	if flushErr != nil {
		return flushErr
	}
	return closeErr
}

func windowsVolumeFSNameErr(h syscall.Handle) (string, error) {
	if err := procGetVolumeInfoByHandleW.Find(); err != nil {
		return "", err
	}
	var fsNameBuf [64]uint16
	r1, _, e1 := procGetVolumeInfoByHandleW.Call(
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
		if e1 != nil && e1 != syscall.Errno(0) {
			return "", e1
		}
		return "", errWinKernelIDUnavailable
	}
	name := syscall.UTF16ToString(fsNameBuf[:])
	if name == "" {
		return "", errWinKernelIDUnavailable
	}
	return name, nil
}

func windowsPathFSName(path string) string {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return ""
	}
	defer syscall.CloseHandle(h)
	name, err := windowsVolumeFSNameErr(h)
	if err != nil {
		return ""
	}
	return name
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

func windowsFileID128Err(h syscall.Handle) (string, bool, error) {
	if err := procGetFileInfoByHandleEx.Find(); err != nil {
		return "", false, err
	}
	var idInfo winFileIDInfo
	r1, _, e1 := procGetFileInfoByHandleEx.Call(
		uintptr(h),
		uintptr(winFileIDInfoClass),
		uintptr(unsafe.Pointer(&idInfo)),
		uintptr(unsafe.Sizeof(idInfo)),
	)
	if r1 == 0 {
		if e1 != nil && e1 != syscall.Errno(0) {
			return "", false, e1
		}
		return "", false, errWinKernelIDUnavailable
	}
	if !isValidWinFileID128(idInfo.FileID) {
		return "", false, errWinKernelIDUnavailable
	}
	return fmt.Sprintf("winid128:%016x:%x", idInfo.VolumeSerialNumber, idInfo.FileID), true, nil
}

func windowsFileID64Err(h syscall.Handle) (string, bool, error) {
	var data syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &data); err != nil {
		return "", false, err
	}
	if (data.FileIndexHigh == 0 && data.FileIndexLow == 0) || (data.FileIndexHigh == 0xffffffff && data.FileIndexLow == 0xffffffff) {
		return "", false, errWinKernelIDUnavailable
	}
	return fmt.Sprintf("winid64:%x:%x:%x", data.VolumeSerialNumber, data.FileIndexHigh, data.FileIndexLow), true, nil
}

func windowsKernelDirIdentity(path string, info os.FileInfo) (string, bool, error) {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return "", false, err
	}
	defer syscall.CloseHandle(h)
	fsName, err := windowsVolumeFSNameErr(h)
	if err != nil {
		return "", false, err
	}
	isNTFS := strings.EqualFold(fsName, "NTFS")
	isReFS := strings.EqualFold(fsName, "ReFS")
	if !isNTFS && !isReFS {
		return "", false, nil
	}
	if id, ok, idErr := windowsFileID128Err(h); ok {
		return id, true, nil
	} else if !isNTFS {
		if idErr != nil {
			return "", false, idErr
		}
		return "", false, errWinKernelIDUnavailable
	}
	return windowsFileID64Err(h)
}

func windowsMatchKernelDirIdentity(path string, info os.FileInfo, expected string) (bool, error) {
	h, err := openWindowsDirHandle(path)
	if err != nil {
		return false, err
	}
	defer syscall.CloseHandle(h)
	fsName, err := windowsVolumeFSNameErr(h)
	if err != nil {
		return false, err
	}
	isNTFS := strings.EqualFold(fsName, "NTFS")
	isReFS := strings.EqualFold(fsName, "ReFS")
	if !isNTFS && !isReFS {
		return false, nil
	}
	if strings.HasPrefix(expected, "winid128:") {
		id, ok, idErr := windowsFileID128Err(h)
		if !ok {
			if idErr != nil {
				return false, idErr
			}
			return false, errWinKernelIDUnavailable
		}
		return expected == id || strings.HasPrefix(expected, id+":"), nil
	}
	if strings.HasPrefix(expected, "winid64:") || strings.HasPrefix(expected, "winid:") {
		if !isNTFS {
			return false, nil
		}
		id, ok, idErr := windowsFileID64Err(h)
		if !ok {
			if idErr != nil {
				return false, idErr
			}
			return false, errWinKernelIDUnavailable
		}
		if strings.HasPrefix(expected, "winid64:") {
			return expected == id || strings.HasPrefix(expected, id+":"), nil
		}
		legacyPrefix := "winid:" + strings.TrimPrefix(id, "winid64:")
		return expected == legacyPrefix || strings.HasPrefix(expected, legacyPrefix+":"), nil
	}
	return false, nil
}
