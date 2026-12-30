//go:build !linux

package main

import "context"

func (vs *VideoStreamer) startLinuxWaylandH264(ctx context.Context, sc ScreenDesc, cfg VideoConfig, outW, outH int, forceSW bool) (bool, error) {
	return false, nil
}
