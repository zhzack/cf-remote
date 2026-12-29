package main

import (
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
		req, _ := http.NewRequest("GET", u, nil)
		req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-relay/0.4)")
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

	// 2. Fallback to GitHub API
	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", rc.GitHubRepo)
	req, _ := http.NewRequest("GET", apiURL, nil)
	req.Header.Set("User-Agent", "cf-remote-relay/0.4")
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

func (rc *ReleaseCache) downloadAssetWithFallback(client *http.Client, tag, asset, controlURL string) error {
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

	var lastErr error
	for _, u := range urls {
		for attempt := 1; attempt <= 2; attempt++ {
			req, _ := http.NewRequest("GET", u, nil)
			req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-relay/0.4)")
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
			n, cpErr := io.Copy(f, resp.Body)
			closeErr := f.Close()
			resp.Body.Close()
			if cpErr == nil && closeErr == nil && n >= minBytes {
				if err := os.Rename(tmpPath, dstPath); err != nil {
					_ = os.Remove(tmpPath)
					return err
				}
				log.Printf("[Sync] Cached %s (%s, %.1f MB) via %s", asset, tag, float64(n)/(1024*1024), u)
				return nil
			}
			_ = os.Remove(tmpPath)
			lastErr = fmt.Errorf("incomplete download (%d bytes, err=%v)", n, cpErr)
			log.Printf("[Sync] %s attempt %d incomplete: %v", asset, attempt, lastErr)
			time.Sleep(time.Duration(attempt) * time.Second)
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

	assets := []string{
		"checksums.txt",
		"remote-agent-linux-amd64",
		"remote-agent-darwin-arm64",
		"remote-agent-windows-amd64.exe",
		"remote-agent-linux-arm64",
		"remote-agent-darwin-amd64",
	}

	downloaded := []string{}
	failed := []string{}
	for _, a := range assets {
		if err := rc.downloadAssetWithFallback(client, resolvedTag, a, controlURL); err != nil {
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
