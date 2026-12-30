//go:build !windows

package main

import "errors"

var errWinServiceOnly = errors.New("system service elevation is only supported on Windows")

// IsRunningAsWindowsService always returns false on non-Windows platforms.
func IsRunningAsWindowsService() bool {
	return false
}

// InstallSystemService is only supported on Windows.
func InstallSystemService(configPath string) error {
	return errWinServiceOnly
}

// UninstallSystemService is only supported on Windows.
func UninstallSystemService() error {
	return errWinServiceOnly
}

// RunWindowsSystemService is only supported on Windows.
func RunWindowsSystemService(configPath string) error {
	return errWinServiceOnly
}
