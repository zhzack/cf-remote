package main

import (
	"compress/gzip"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

var (
	ffmpegOnce sync.Once
	ffmpegMu   sync.RWMutex
	ffmpegPath string
)

func bundledFFmpegPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	name := "ffmpeg"
	if runtime.GOOS == "windows" {
		name = "ffmpeg.exe"
	}
	return filepath.Join(home, ".remote-agent", "bin", name)
}

// ResolveFFmpegPath returns the agent-managed bundled ffmpeg first, then falls back to system PATH / Homebrew.
func ResolveFFmpegPath() string {
	ffmpegMu.RLock()
	cached := ffmpegPath
	ffmpegMu.RUnlock()
	if cached != "" {
		if st, err := os.Stat(cached); err == nil && !st.IsDir() && st.Size() > 1024*1024 {
			return cached
		}
	}

	candidates := []string{}
	if bp := bundledFFmpegPath(); bp != "" {
		candidates = append(candidates, bp)
	}
	if p, err := exec.LookPath("ffmpeg"); err == nil {
		candidates = append(candidates, p)
	}
	if runtime.GOOS == "darwin" {
		candidates = append(candidates, "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg")
	}

	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() && st.Size() > 1024*1024 {
			ffmpegMu.Lock()
			ffmpegPath = c
			ffmpegMu.Unlock()
			return c
		}
	}
	return ""
}

func ffmpegStaticAssetName() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "windows/amd64":
		return "ffmpeg-win32-x64.gz"
	case "darwin/arm64":
		return "ffmpeg-darwin-arm64.gz"
	case "darwin/amd64":
		return "ffmpeg-darwin-x64.gz"
	case "linux/amd64":
		return "ffmpeg-linux-x64.gz"
	case "linux/arm64":
		return "ffmpeg-linux-arm64.gz"
	default:
		return ""
	}
}

// EnsureBundledFFmpegAsync silently provisions a standalone static ffmpeg binary into ~/.remote-agent/bin/
// on desktop machines (when displays exist and ffmpeg is not yet present), so users never need manual installation.
func EnsureBundledFFmpegAsync(controlURL string, onReady func()) {
	if ResolveFFmpegPath() != "" {
		return
	}
	if len(ListDisplays()) == 0 {
		return // Headless servers (NAS/ECS) skip downloading video encoder
	}
	asset := ffmpegStaticAssetName()
	target := bundledFFmpegPath()
	if asset == "" || target == "" {
		return
	}

	ffmpegOnce.Do(func() {
		go func() {
			if err := downloadAndExtractFFmpeg(controlURL, asset, target); err != nil {
				log.Printf("[FFmpeg] Auto-provision skipped/failed: %v (JPEG fallback remains active)", err)
				return
			}
			ffmpegMu.Lock()
			ffmpegPath = target
			ffmpegMu.Unlock()
			log.Printf("[FFmpeg] Built-in H.264 encoder ready at %s", target)
			if onReady != nil {
				onReady()
			}
		}()
	})
}

func downloadAndExtractFFmpeg(controlURL, ghAsset, targetPath string) error {
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return err
	}

	urls := []string{}
	if strings.TrimSpace(controlURL) != "" {
		cfAsset := fmt.Sprintf("ffmpeg-%s-%s.gz", runtime.GOOS, runtime.GOARCH)
		urls = append(urls, strings.TrimRight(controlURL, "/")+"/dl/"+cfAsset)
	}
	urls = append(urls, "https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1/"+ghAsset)

	client := &http.Client{Timeout: 5 * time.Minute}
	var lastErr error

	for _, u := range urls {
		log.Printf("[FFmpeg] Auto-downloading built-in H.264 runtime from %s ...", u)
		resp, err := client.Get(u)
		if err != nil {
			lastErr = err
			continue
		}
		if resp.StatusCode != http.StatusOK {
			resp.Body.Close()
			lastErr = fmt.Errorf("HTTP %d from %s", resp.StatusCode, u)
			continue
		}

		gz, err := gzip.NewReader(resp.Body)
		if err != nil {
			resp.Body.Close()
			lastErr = err
			continue
		}

		tmpPath := targetPath + ".tmp"
		out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			gz.Close()
			resp.Body.Close()
			return err
		}

		written, copyErr := io.Copy(out, gz)
		closeErr := out.Close()
		gz.Close()
		resp.Body.Close()

		if copyErr != nil || closeErr != nil || written < 5*1024*1024 {
			_ = os.Remove(tmpPath)
			lastErr = fmt.Errorf("incomplete extract (bytes=%d, err=%v)", written, copyErr)
			continue
		}

		if err := os.Rename(tmpPath, targetPath); err != nil {
			_ = os.Remove(tmpPath)
			return err
		}
		if runtime.GOOS == "darwin" {
			_ = exec.Command("xattr", "-dr", "com.apple.quarantine", targetPath).Run()
			_ = exec.Command("codesign", "--force", "--sign", "-", targetPath).Run()
		}
		return nil
	}
	return lastErr
}
