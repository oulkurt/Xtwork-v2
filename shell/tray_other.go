//go:build !windows

package main

type systemTrayHandle struct{}

func setupSystemTray(*Desktop, branding) *systemTrayHandle {
	return nil
}

func (h *systemTrayHandle) destroy() {}
