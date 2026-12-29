package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type ReleaseCache struct {
	Dir        string
	GitHubRepo string
	mu         sync.Mutex
	syncing    bool
	lastTag    string
	lastSyncAt int64
}

func NewReleaseCache(dir, repo string) *ReleaseCache {
	_ = os.MkdirAll(dir, 0o755)
	rc := &ReleaseCache{
		Dir:        dir,
		GitHubRepo: repo,
	}
	if b, err := os.ReadFile(filepath.Join(dir, ".tag")); err == nil {
		rc.lastTag = strings.TrimSpace(string(b))
	}
	return rc
}

func (rc *ReleaseCache) CachedTag() string {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if rc.lastTag != "" {
		return rc.lastTag
	}
	if b, err := os.ReadFile(filepath.Join(rc.Dir, ".tag")); err == nil {
		rc.lastTag = strings.TrimSpace(string(b))
	}
	return rc.lastTag
}

func (rc *ReleaseCache) ServeDownload(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/dl/")
	name = filepath.Base(name)
	if name == "" || name == "." || name == "/" || strings.Contains(name, "..") || strings.HasPrefix(name, ".") {
		http.NotFound(w, r)
		return
	}
	fullPath := filepath.Join(rc.Dir, name)
	if _, err := os.Stat(fullPath); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=300")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
	http.ServeFile(w, r, fullPath)
}

func (rc *ReleaseCache) ListFiles() []string {
	entries, err := os.ReadDir(rc.Dir)
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() && !strings.HasPrefix(e.Name(), ".") && !strings.HasSuffix(e.Name(), ".tmp") {
			out = append(out, e.Name())
		}
	}
	return out
}

func parseChecksumsTxt(data []byte) map[string]string {
	hashes := make(map[string]string)
	sc := bufio.NewScanner(bytes.NewReader(data))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		sum := strings.ToLower(strings.TrimSpace(fields[0]))
		if len(sum) != 64 {
			continue
		}
		if _, err := hex.DecodeString(sum); err != nil {
			continue
		}
		name := strings.TrimPrefix(strings.TrimSpace(fields[1]), "*")
		name = filepath.Base(name)
		if name != "" {
			hashes[name] = sum
		}
	}
	return hashes
}

func (rc *ReleaseCache) resolveTag(client *http.Client, tag, controlURL string) (string, error) {
	tag = strings.TrimSpace(tag)
	if tag != "" && tag != "latest" {
		if !strings.HasPrefix(tag, "v") {
			tag = "v" + tag
		}
		return tag, nil
	}

	// 1. Prefer Cloudflare Worker control plane (immune to domestic GitHub API EOF / rate limit)
	if controlURL != "" {
		u := strings.TrimRight(controlURL, "/") + "/api/devices/latest-version"
		req, err := http.NewRequest("GET", u, nil)
		if err != nil {
			log.Printf("[Sync] Invalid controlURL %q: %v", u, err)
		} else {
			req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-relay/0.5)")
			if resp, err := client.Do(req); err == nil {
				var v struct {
					Tag     string `json:"tag"`
					Version string `json:"version"`
				}
				_ = json.NewDecoder(resp.Body).Decode(&v)
				resp.Body.Close()
				if v.Tag != "" {
					return v.Tag, nil
				}
				if v.Version != "" {
					return "v" + strings.TrimPrefix(v.Version, "v"), nil
				}
			}
		}
	}

	// 2. Fallback to GitHub API
	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", rc.GitHubRepo)
	req, err := http.NewRequest("GET", apiURL, nil)
	if err != nil {
		return "", fmt.Errorf("build github api request: %w", err)
	}
	req.Header.Set("User-Agent", "cf-remote-relay/0.5")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch release metadata: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return "", fmt.Errorf("github api %d: %s", resp.StatusCode, string(b))
	}
	var rel struct {
		TagName string `json:"tag_name"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return "", err
	}
	if rel.TagName == "" {
		return "", fmt.Errorf("empty tag_name")
	}
	return rel.TagName, nil
}

func (rc *ReleaseCache) downloadAssetWithFallback(client *http.Client, tag, asset, controlURL, expectedSHA256 string) error {
	var urls []string
	if controlURL != "" {
		// Primary: Cloudflare Worker edge proxy to GitHub Releases (avoids domestic GitHub TLS EOF!)
		urls = append(urls, fmt.Sprintf("%s/dl-gh/%s/%s", strings.TrimRight(controlURL, "/"), tag, asset))
	}
	urls = append(urls, fmt.Sprintf("https://github.com/%s/releases/download/%s/%s", rc.GitHubRepo, tag, asset))

	tmpPath := filepath.Join(rc.Dir, asset+".tmp")
	dstPath := filepath.Join(rc.Dir, asset)
	minBytes := int64(32)
	if strings.HasPrefix(asset, "remote-agent-") {
		minBytes = 3 * 1024 * 1024
	}
	expectedSHA256 = strings.ToLower(strings.TrimSpace(expectedSHA256))

	var lastErr error
	for _, u := range urls {
		for attempt := 1; attempt <= 2; attempt++ {
			req, err := http.NewRequest("GET", u, nil)
			if err != nil {
				lastErr = fmt.Errorf("invalid download URL %s: %w", u, err)
				break
			}
			req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-relay/0.5)")
			resp, err := client.Do(req)
			if err != nil {
				lastErr = err
				log.Printf("[Sync] %s attempt %d via %s failed: %v", asset, attempt, u, err)
				time.Sleep(time.Duration(attempt) * time.Second)
				continue
			}
			if resp.StatusCode != 200 {
				resp.Body.Close()
				lastErr = fmt.Errorf("HTTP %d from %s", resp.StatusCode, u)
				log.Printf("[Sync] %s HTTP %d via %s", asset, resp.StatusCode, u)
				break
			}
			f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
			if err != nil {
				resp.Body.Close()
				return err
			}
			hasher := sha256.New()
			n, cpErr := io.Copy(io.MultiWriter(f, hasher), resp.Body)
			closeErr := f.Close()
			resp.Body.Close()

			if cpErr != nil || closeErr != nil || n < minBytes {
				_ = os.Remove(tmpPath)
				lastErr = fmt.Errorf("incomplete download (%d bytes, err=%v)", n, cpErr)
				log.Printf("[Sync] %s attempt %d incomplete: %v", asset, attempt, lastErr)
				time.Sleep(time.Duration(attempt) * time.Second)
				continue
			}

			gotSHA := hex.EncodeToString(hasher.Sum(nil))
			if expectedSHA256 != "" && gotSHA != expectedSHA256 {
				_ = os.Remove(tmpPath)
				lastErr = fmt.Errorf("sha256 mismatch for %s (got %s, want %s)", asset, gotSHA, expectedSHA256)
				log.Printf("[Sync] %s attempt %d FAILED checksum verification: %v", asset, attempt, lastErr)
				time.Sleep(time.Duration(attempt) * time.Second)
				continue
			}

			if err := os.Rename(tmpPath, dstPath); err != nil {
				_ = os.Remove(tmpPath)
				return err
			}
			log.Printf("[Sync] Cached %s (%s, %.1f MB, sha256=%s) via %s", asset, tag, float64(n)/(1024*1024), gotSHA[:12], u)
			return nil
		}
	}
	return lastErr
}

func (rc *ReleaseCache) SyncFromGitHub(tag, controlURL string) (map[string]interface{}, error) {
	rc.mu.Lock()
	if rc.syncing {
		rc.mu.Unlock()
		return nil, fmt.Errorf("sync already in progress")
	}
	rc.syncing = true
	rc.mu.Unlock()
	defer func() {
		rc.mu.Lock()
		rc.syncing = false
		rc.mu.Unlock()
	}()

	if strings.TrimSpace(controlURL) == "" {
		controlURL = envOrDefault("CONTROL_URL", "https://remote.b1uegrey.xyz")
	}

	client := &http.Client{Timeout: 180 * time.Second}
	resolvedTag, err := rc.resolveTag(client, tag, controlURL)
	if err != nil {
		return nil, err
	}

	// Step 1: Download checksums.txt FIRST so every binary can be SHA-256 verified before swapping into cache
	if err := rc.downloadAssetWithFallback(client, resolvedTag, "checksums.txt", controlURL, ""); err != nil {
		return nil, fmt.Errorf("download checksums.txt for %s failed: %w", resolvedTag, err)
	}
	checksumRaw, err := os.ReadFile(filepath.Join(rc.Dir, "checksums.txt"))
	if err != nil {
		return nil, fmt.Errorf("read checksums.txt failed: %w", err)
	}
	expectedHashes := parseChecksumsTxt(checksumRaw)
	if len(expectedHashes) == 0 {
		return nil, fmt.Errorf("checksums.txt for %s contained no valid SHA-256 entries", resolvedTag)
	}

	binaries := []string{
		"remote-agent-linux-amd64",
		"remote-agent-darwin-arm64",
		"remote-agent-windows-amd64.exe",
		"remote-agent-linux-arm64",
		"remote-agent-darwin-amd64",
	}

	downloaded := []string{"checksums.txt"}
	failed := []string{}
	for _, a := range binaries {
		expectedSHA := expectedHashes[a]
		if expectedSHA == "" {
			log.Printf("[Sync] Skipping %s (%s): missing entry in checksums.txt", a, resolvedTag)
			failed = append(failed, a)
			continue
		}
		if err := rc.downloadAssetWithFallback(client, resolvedTag, a, controlURL, expectedSHA); err != nil {
			log.Printf("[Sync] Failed to cache %s (%s): %v", a, resolvedTag, err)
			failed = append(failed, a)
		} else {
			downloaded = append(downloaded, a)
		}
	}

	// Mark cached tag only if at least the primary binaries succeeded
	if len(downloaded) >= 3 {
		_ = os.WriteFile(filepath.Join(rc.Dir, ".tag"), []byte(resolvedTag+"\n"), 0o644)
		rc.mu.Lock()
		rc.lastTag = resolvedTag
		rc.lastSyncAt = time.Now().UnixMilli()
		rc.mu.Unlock()
	}

	return map[string]interface{}{
		"tag":        resolvedTag,
		"downloaded": downloaded,
		"failed":     failed,
		"files":      rc.ListFiles(),
	}, nil
}
