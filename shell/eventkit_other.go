//go:build !darwin

package main

import "os/exec"

func loadNativeEventKitDriver(_ string) eventKitDriver {
	return nil
}

func attachEventKitBootstrap(_ *exec.Cmd, _ config) func() {
	return func() {}
}
