package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
	"github.com/pion/webrtc/v4/pkg/media/oggreader"
)

const (
	opusClockRate       = 48000
	defaultOpusFrameDur = 20 * time.Millisecond
)

type audioPipeline struct {
	stdout    io.ReadCloser
	stderrBuf *cappedBuffer
	cleanup   func()
}

type AudioStreamer struct {
	lifecycleMu sync.Mutex
	mu          sync.Mutex
	mode        string
	active      bool
	cancel      context.CancelFunc
	doneCh      chan struct{}
	audioTrack  *webrtc.TrackLocalStaticSample
	onStatus    func(mode string, active bool, errMsg string)
}

func NewAudioStreamer(track *webrtc.TrackLocalStaticSample, onStatus func(mode string, active bool, errMsg string)) *AudioStreamer {
	return &AudioStreamer{
		mode:       "off",
		audioTrack: track,
		onStatus:   onStatus,
	}
}

func (as *AudioStreamer) Mode() string {
	as.mu.Lock()
	defer as.mu.Unlock()
	return as.mode
}

func (as *AudioStreamer) Stop() {
	as.lifecycleMu.Lock()
	defer as.lifecycleMu.Unlock()
	as.stopLocked()
}

func (as *AudioStreamer) stopLocked() {
	as.mu.Lock()
	cancel := as.cancel
	done := as.doneCh
	as.cancel = nil
	as.doneCh = nil
	as.active = false
	as.mode = "off"
	as.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

// SetMode switches audio capture mode ("off" | "system" | "mic" | "both").
// It stops any existing capture cleanly before starting the new mode.
func (as *AudioStreamer) SetMode(mode string) (bool, error) {
	mode = strings.ToLower(strings.TrimSpace(mode))
	if mode == "" {
		mode = "off"
	}
	switch mode {
	case "off", "system", "mic", "both":
	default:
		return false, fmt.Errorf("unsupported audio mode: %s", mode)
	}

	as.lifecycleMu.Lock()
	defer as.lifecycleMu.Unlock()

	as.stopLocked()

	if mode == "off" {
		return false, nil
	}
	if as.audioTrack == nil {
		return false, errors.New("WebRTC audio track unavailable in this session")
	}
	ffmpegBin := ResolveFFmpegPath()
	if ffmpegBin == "" {
		return false, errors.New("FFmpeg 未就绪，无法启动实时音频编码")
	}

	ctx, cancel := context.WithCancel(context.Background())
	pipe, err := startPlatformAudio(ctx, mode, ffmpegBin)
	if err != nil {
		cancel()
		return false, err
	}

	done := make(chan struct{})
	as.mu.Lock()
	as.mode = mode
	as.active = true
	as.cancel = cancel
	as.doneCh = done
	as.mu.Unlock()

	log.Printf("[Audio] Started Opus audio stream mode=%s", mode)

	go func() {
		defer close(done)
		defer func() {
			if pipe.cleanup != nil {
				pipe.cleanup()
			}
		}()

		err := as.pumpOggOpus(ctx, pipe.stdout, pipe.stderrBuf)

		as.mu.Lock()
		isCurrent := as.doneCh == done
		if isCurrent {
			as.active = false
		}
		as.mu.Unlock()

		if err != nil && ctx.Err() == nil && !errors.Is(err, context.Canceled) {
			log.Printf("[Audio] Stream mode=%s exited unexpectedly: %v", mode, err)
			if as.onStatus != nil {
				as.onStatus(mode, false, err.Error())
			}
		} else {
			log.Printf("[Audio] Stopped Opus audio stream mode=%s", mode)
		}
	}()

	return true, nil
}

func (as *AudioStreamer) pumpOggOpus(ctx context.Context, stdout io.ReadCloser, stderrBuf *cappedBuffer) error {
	ogg, _, err := oggreader.NewWith(stdout)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		errDetail := strings.TrimSpace(stderrBuf.String())
		if errDetail != "" {
			return fmt.Errorf("audio encoder init failed: %s", errDetail)
		}
		return fmt.Errorf("ogg header read failed: %w", err)
	}

	var lastGranule uint64
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		pageData, pageHeader, err := ogg.ParseNextPage()
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if errors.Is(err, io.EOF) {
				errDetail := strings.TrimSpace(stderrBuf.String())
				if errDetail != "" {
					return fmt.Errorf("ffmpeg audio eof: %s", errDetail)
				}
				return errors.New("audio capture stream ended")
			}
			return err
		}
		if len(pageData) == 0 {
			continue
		}
		// Skip the OpusTags metadata header page (always immediately follows OpusHead)
		if bytes.HasPrefix(pageData, []byte("OpusTags")) {
			continue
		}

		dur := defaultOpusFrameDur
		if pageHeader != nil {
			if lastGranule > 0 && pageHeader.GranulePosition > lastGranule {
				sampleCount := pageHeader.GranulePosition - lastGranule
				calc := time.Duration(sampleCount) * time.Second / opusClockRate
				if calc > 0 && calc <= 200*time.Millisecond {
					dur = calc
				}
			}
			if pageHeader.GranulePosition > 0 {
				lastGranule = pageHeader.GranulePosition
			}
		}

		if err := as.audioTrack.WriteSample(media.Sample{
			Data:     pageData,
			Duration: dur,
		}); err != nil {
			return err
		}
	}
}

func opusOggOutputArgs() []string {
	return []string{
		"-ac", "2",
		"-ar", "48000",
		"-c:a", "libopus",
		"-b:a", "96k",
		"-vbr", "on",
		"-application", "lowdelay",
		"-frame_duration", "20",
		"-page_duration", "20000",
		"-flush_packets", "1",
		"-f", "ogg",
		"pipe:1",
	}
}
