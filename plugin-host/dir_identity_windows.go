package main

import (
	"fmt"
	"os"
	"syscall"
)

func init() {
	platformDirIdentity = windowsDirIdentity
}

func windowsDirIdentity(path string, info os.FileInfo) (string, bool) {
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return "", false
	}
	h, err := syscall.CreateFile(
		p,
		0,
		syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE,
		nil,
		syscall.OPEN_EXISTING,
		syscall.FILE_FLAG_BACKUP_SEMANTICS|syscall.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return "", false
	}
	defer syscall.CloseHandle(h)
	var data syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &data); err != nil {
		return "", false
	}
	if data.FileIndexHigh == 0 && data.FileIndexLow == 0 {
		return "", false
	}
	return fmt.Sprintf("winid:%x:%x:%x:%o", data.VolumeSerialNumber, data.FileIndexHigh, data.FileIndexLow, info.Mode().Perm()), true
}
