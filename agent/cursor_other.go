//go:build !windows

package main

// GetCurrentCursorShape returns "default" on non-Windows platforms (zero CGO overhead).
func GetCurrentCursorShape() string {
	return "default"
}
