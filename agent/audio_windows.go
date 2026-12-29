//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/moutend/go-wca/pkg/wca"
)

type wasapiFormat struct {
	ffmpegFmt  string
	sampleRate uint32
	channels   uint16
	blockAlign uint16
}

var (
	reDShowAltName = regexp.MustCompile(`Alternative name\s+"([^"]+)"`)
	reDShowDevName = regexp.MustCompile(`"([^"]+)"`)
)

func discoverWindowsDShowMic(ffmpegBin string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, ffmpegBin, "-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy")
	setHiddenProcAttr(cmd)
	out, _ := cmd.CombinedOutput()
	lines := strings.Split(string(out), "\n")

	inAudioSection := false
	pendingAudioName := ""

	for _, raw := range lines {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if strings.Contains(line, "DirectShow video devices") {
			inAudioSection = false
			pendingAudioName = ""
			continue
		}
		if strings.Contains(line, "DirectShow audio devices") {
			inAudioSection = true
			pendingAudioName = ""
			continue
		}

		// Newer FFmpeg format marks each device line with "(audio)" or "(video)"
		if strings.Contains(line, "(video)") {
			pendingAudioName = ""
			continue
		}

		if pendingAudioName != "" {
			if m := reDShowAltName.FindStringSubmatch(line); len(m) == 2 && m[1] != "" {
				return m[1], nil
			}
			// If the next line is another device (no alternative name), return the pending display name
			if !strings.Contains(line, "Alternative name") {
				return pendingAudioName, nil
			}
		}

		isAudioLine := strings.Contains(line, "(audio)") || (inAudioSection && !strings.Contains(line, "Alternative name"))
		if isAudioLine {
			if m := reDShowDevName.FindStringSubmatch(line); len(m) == 2 && m[1] != "" {
				pendingAudioName = m[1]
			}
		}
	}

	if pendingAudioName != "" {
		return pendingAudioName, nil
	}
	return "", errors.New("未检测到可用的 Windows 麦克风输入设备")
}

func parseWASAPIFormat(wfx *wca.WAVEFORMATEX) (wasapiFormat, error) {
	if wfx == nil || wfx.NSamplesPerSec == 0 || wfx.NChannels == 0 || wfx.NBlockAlign == 0 {
		return wasapiFormat{}, errors.New("invalid WASAPI mix format")
	}

	isFloat := false
	const (
		waveFormatIEEEFloat  = 0x0003
		waveFormatExtensible = 0xFFFE
		ksSubformatIEEEFloat = 0x00000003
	)
	switch wfx.WFormatTag {
	case waveFormatIEEEFloat:
		isFloat = true
	case waveFormatExtensible:
		if wfx.CbSize >= 22 {
			// WAVEFORMATEXTENSIBLE: WAVEFORMATEX (18 bytes) + Samples (2 bytes) + ChannelMask (4 bytes) + SubFormat.Data1 (4 bytes at offset 24)
			subData1 := *(*uint32)(unsafe.Add(unsafe.Pointer(wfx), 24))
			if subData1 == ksSubformatIEEEFloat {
				isFloat = true
			}
		}
	}

	var ffmpegFmt string
	if isFloat && wfx.WBitsPerSample == 32 {
		ffmpegFmt = "f32le"
	} else {
		switch wfx.WBitsPerSample {
		case 16:
			ffmpegFmt = "s16le"
		case 24:
			ffmpegFmt = "s24le"
		case 32:
			ffmpegFmt = "s32le"
		default:
			return wasapiFormat{}, fmt.Errorf("unsupported WASAPI sample format: tag=0x%x bits=%d", wfx.WFormatTag, wfx.WBitsPerSample)
		}
	}

	return wasapiFormat{
		ffmpegFmt:  ffmpegFmt,
		sampleRate: wfx.NSamplesPerSec,
		channels:   wfx.NChannels,
		blockAlign: wfx.NBlockAlign,
	}, nil
}

// startWASAPILoopback captures Windows desktop playback audio via pure-Go WASAPI Loopback
// and streams raw PCM into an io.ReadCloser suitable for FFmpeg stdin.
func startWASAPILoopback(ctx context.Context) (io.ReadCloser, wasapiFormat, func(), error) {
	pr, pw := io.Pipe()

	type initResult struct {
		fmtInfo wasapiFormat
		err     error
	}
	initCh := make(chan initResult, 1)
	loopCtx, loopCancel := context.WithCancel(ctx)
	doneCh := make(chan struct{})

	go func() {
		defer close(doneCh)
		defer pw.Close()

		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		coInited := false
		if err := ole.CoInitializeEx(0, ole.COINIT_MULTITHREADED); err == nil {
			coInited = true
		} else {
			// S_FALSE (1) means already initialized on this thread; RPC_E_CHANGED_MODE means initialized with different apartment
			var oleErr *ole.OleError
			if errors.As(err, &oleErr) && oleErr.Code() == 1 {
				coInited = true
			} else if !errors.As(err, &oleErr) || oleErr.Code() != 0x80010106 {
				initCh <- initResult{err: fmt.Errorf("WASAPI CoInitializeEx 失败: %w", err)}
				return
			}
		}
		if coInited {
			defer ole.CoUninitialize()
		}

		var mmde *wca.IMMDeviceEnumerator
		if err := wca.CoCreateInstance(wca.CLSID_MMDeviceEnumerator, 0, wca.CLSCTX_ALL, wca.IID_IMMDeviceEnumerator, &mmde); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI 创建音频设备枚举器失败: %w", err)}
			return
		}
		defer mmde.Release()

		var mmd *wca.IMMDevice
		if err := mmde.GetDefaultAudioEndpoint(wca.ERender, wca.EConsole, &mmd); err != nil {
			initCh <- initResult{err: fmt.Errorf("未找到默认 Windows 音频输出设备（WASAPI Loopback 不可用）: %w", err)}
			return
		}
		defer mmd.Release()

		var ac *wca.IAudioClient
		if err := mmd.Activate(wca.IID_IAudioClient, wca.CLSCTX_ALL, nil, &ac); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI 激活 IAudioClient 失败: %w", err)}
			return
		}
		defer ac.Release()

		var wfx *wca.WAVEFORMATEX
		if err := ac.GetMixFormat(&wfx); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI 获取混音格式失败: %w", err)}
			return
		}
		defer ole.CoTaskMemFree(uintptr(unsafe.Pointer(wfx)))

		fmtInfo, err := parseWASAPIFormat(wfx)
		if err != nil {
			initCh <- initResult{err: err}
			return
		}

		const bufferDuration100ns wca.REFERENCE_TIME = 1_000_000 // 100ms
		if err := ac.Initialize(
			wca.AUDCLNT_SHAREMODE_SHARED,
			wca.AUDCLNT_STREAMFLAGS_LOOPBACK,
			bufferDuration100ns,
			0,
			wfx,
			nil,
		); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI Loopback 初始化失败: %w", err)}
			return
		}

		var acc *wca.IAudioCaptureClient
		if err := ac.GetService(wca.IID_IAudioCaptureClient, &acc); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI 获取 IAudioCaptureClient 失败: %w", err)}
			return
		}
		defer acc.Release()

		if err := ac.Start(); err != nil {
			initCh <- initResult{err: fmt.Errorf("WASAPI 启动采集失败: %w", err)}
			return
		}
		defer func() {
			_ = ac.Stop()
		}()

		initCh <- initResult{fmtInfo: fmtInfo}

		// 10ms polling loop + silence fill when render endpoint is idle so FFmpeg/amix never stalls
		frameBytes := int(fmtInfo.blockAlign)
		silence10ms := make([]byte, int(fmtInfo.sampleRate/100)*frameBytes)
		var zeroBuf []byte
		lastPacketAt := time.Now()

		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()

		for {
			select {
			case <-loopCtx.Done():
				return
			case <-ticker.C:
				gotAny := false
				for {
					var packetFrames uint32
					if err := acc.GetNextPacketSize(&packetFrames); err != nil {
						return
					}
					if packetFrames == 0 {
						break
					}

					var dataPtr *byte
					var framesToRead uint32
					var flags uint32
					if err := acc.GetBuffer(&dataPtr, &framesToRead, &flags, nil, nil); err != nil {
						return
					}

					byteLen := int(framesToRead) * frameBytes
					var writeErr error
					if byteLen > 0 {
						gotAny = true
						lastPacketAt = time.Now()
						if (flags&wca.AUDCLNT_BUFFERFLAGS_SILENT) != 0 || dataPtr == nil {
							if len(zeroBuf) < byteLen {
								zeroBuf = make([]byte, byteLen)
							}
							_, writeErr = pw.Write(zeroBuf[:byteLen])
						} else {
							pcm := unsafe.Slice(dataPtr, byteLen)
							_, writeErr = pw.Write(pcm)
						}
					}

					_ = acc.ReleaseBuffer(framesToRead)
					if writeErr != nil {
						return
					}
				}

				if !gotAny && time.Since(lastPacketAt) > 25*time.Millisecond && len(silence10ms) > 0 {
					if _, err := pw.Write(silence10ms); err != nil {
						return
					}
				}
			}
		}
	}()

	res := <-initCh
	if res.err != nil {
		loopCancel()
		_ = pr.Close()
		<-doneCh
		return nil, wasapiFormat{}, nil, res.err
	}

	var stopOnce sync.Once
	stopFn := func() {
		stopOnce.Do(func() {
			loopCancel()
			_ = pr.Close()
			<-doneCh
		})
	}
	return pr, res.fmtInfo, stopFn, nil
}

func startPlatformAudio(ctx context.Context, mode, ffmpegBin string) (*audioPipeline, error) {
	args := []string{"-hide_banner", "-loglevel", "error", "-nostats"}

	var pcmReader io.ReadCloser
	var stopWASAPI func()

	switch mode {
	case "mic":
		micDev, err := discoverWindowsDShowMic(ffmpegBin)
		if err != nil {
			return nil, err
		}
		args = append(args,
			"-f", "dshow",
			"-audio_buffer_size", "40",
			"-i", "audio="+micDev,
		)

	case "system":
		r, fmtInfo, stopFn, err := startWASAPILoopback(ctx)
		if err != nil {
			return nil, err
		}
		pcmReader = r
		stopWASAPI = stopFn
		args = append(args,
			"-f", fmtInfo.ffmpegFmt,
			"-ar", strconv.FormatUint(uint64(fmtInfo.sampleRate), 10),
			"-ac", strconv.FormatUint(uint64(fmtInfo.channels), 10),
			"-i", "pipe:0",
		)

	case "both":
		micDev, err := discoverWindowsDShowMic(ffmpegBin)
		if err != nil {
			return nil, err
		}
		r, fmtInfo, stopFn, err := startWASAPILoopback(ctx)
		if err != nil {
			return nil, err
		}
		pcmReader = r
		stopWASAPI = stopFn
		args = append(args,
			"-f", fmtInfo.ffmpegFmt,
			"-ar", strconv.FormatUint(uint64(fmtInfo.sampleRate), 10),
			"-ac", strconv.FormatUint(uint64(fmtInfo.channels), 10),
			"-i", "pipe:0",
			"-f", "dshow",
			"-audio_buffer_size", "40",
			"-i", "audio="+micDev,
			"-filter_complex", "[0:a][1:a]amix=inputs=2:duration=longest:dropout_transition=0",
		)

	default:
		return nil, fmt.Errorf("unsupported audio mode: %s", mode)
	}

	args = append(args, opusOggOutputArgs()...)

	cmd := exec.CommandContext(ctx, ffmpegBin, args...)
	setHiddenProcAttr(cmd)
	if pcmReader != nil {
		cmd.Stdin = pcmReader
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		if stopWASAPI != nil {
			stopWASAPI()
		}
		return nil, err
	}
	stderrBuf := &cappedBuffer{max: maxStderrBytes}
	cmd.Stderr = stderrBuf

	if err := cmd.Start(); err != nil {
		if stopWASAPI != nil {
			stopWASAPI()
		}
		return nil, fmt.Errorf("启动 FFmpeg 音频编码失败: %w", err)
	}

	var cleanupOnce sync.Once
	cleanup := func() {
		cleanupOnce.Do(func() {
			if stopWASAPI != nil {
				stopWASAPI()
			}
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
