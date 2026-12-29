//go:build !windows

package main

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

type avfAudioDevice struct {
	Index string
	Name  string
}

var reAVFDevice = regexp.MustCompile(`\[(\d+)\]\s+(.+)$`)

func listDarwinAudioDevices(ffmpegBin string) []avfAudioDevice {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, ffmpegBin, "-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", "")
	out, _ := cmd.CombinedOutput()

	var devices []avfAudioDevice
	inAudio := false
	for _, raw := range strings.Split(string(out), "\n") {
		line := strings.TrimSpace(raw)
		if strings.Contains(line, "AVFoundation video devices:") {
			inAudio = false
			continue
		}
		if strings.Contains(line, "AVFoundation audio devices:") {
			inAudio = true
			continue
		}
		if !inAudio {
			continue
		}
		if m := reAVFDevice.FindStringSubmatch(line); len(m) == 3 {
			devices = append(devices, avfAudioDevice{
				Index: m[1],
				Name:  strings.TrimSpace(m[2]),
			})
		}
	}
	return devices
}

func isVirtualLoopbackDevice(name string) bool {
	low := strings.ToLower(name)
	return strings.Contains(low, "blackhole") ||
		strings.Contains(low, "loopback") ||
		strings.Contains(low, "soundflower") ||
		strings.Contains(low, "vb-cable") ||
		strings.Contains(low, "background music")
}

func startPlatformAudio(ctx context.Context, mode, ffmpegBin string) (*audioPipeline, error) {
	args := []string{"-hide_banner", "-loglevel", "error", "-nostats"}

	if runtime.GOOS == "darwin" {
		devs := listDarwinAudioDevices(ffmpegBin)
		sysIdx := ""
		micIdx := ""
		for _, d := range devs {
			if isVirtualLoopbackDevice(d.Name) {
				if sysIdx == "" {
					sysIdx = d.Index
				}
			} else if micIdx == "" {
				micIdx = d.Index
			}
		}
		if micIdx == "" && len(devs) > 0 {
			micIdx = devs[0].Index
		}

		const blackholeHint = "macOS 采集系统声音需要先安装虚拟音频驱动 BlackHole 2ch（执行 brew install blackhole-2ch 并在“音频 MIDI 设置”中创建多输出设备）"

		switch mode {
		case "mic":
			if micIdx == "" {
				micIdx = "0"
			}
			args = append(args, "-f", "avfoundation", "-i", ":"+micIdx)
		case "system":
			if sysIdx == "" {
				return nil, errors.New(blackholeHint)
			}
			args = append(args, "-f", "avfoundation", "-i", ":"+sysIdx)
		case "both":
			if sysIdx == "" {
				return nil, errors.New(blackholeHint)
			}
			if micIdx == "" {
				return nil, errors.New("未检测到可用的 macOS 麦克风输入设备")
			}
			args = append(args,
				"-f", "avfoundation", "-i", ":"+sysIdx,
				"-f", "avfoundation", "-i", ":"+micIdx,
				"-filter_complex", "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0",
			)
		default:
			return nil, fmt.Errorf("unsupported audio mode: %s", mode)
		}
	} else {
		// Linux (PulseAudio / PipeWire pulse compat)
		switch mode {
		case "system":
			args = append(args, "-f", "pulse", "-i", "default.monitor")
		case "mic":
			args = append(args, "-f", "pulse", "-i", "default")
		case "both":
			args = append(args,
				"-f", "pulse", "-i", "default.monitor",
				"-f", "pulse", "-i", "default",
				"-filter_complex", "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0",
			)
		default:
			return nil, fmt.Errorf("unsupported audio mode: %s", mode)
		}
	}

	args = append(args, opusOggOutputArgs()...)

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("启动 FFmpeg 音频采集失败: %w", err)
	}

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = cmd.Wait()
		})
	}

	return &audioPipeline{
		stdout:    stdout,
		stderrBuf: stderrBuf,
		cleanup:   cleanup,
	}, nil
}
