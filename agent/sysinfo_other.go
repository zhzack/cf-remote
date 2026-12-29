//go:build !windows && !linux && !darwin

package main

import "runtime"

func collectPlatformHardware() *HardwareInfo {
	return &HardwareInfo{
		CPUCores: runtime.NumCPU(),
	}
}
