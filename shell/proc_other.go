//go:build !windows

package main

import "os/exec"

func configureBackendCommand(*exec.Cmd) {}
