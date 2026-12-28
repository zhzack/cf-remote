//go:build !windows

package main

import "os/exec"

func setHiddenProcAttr(cmd *exec.Cmd) {}

func HideDetachedConsole() {}
