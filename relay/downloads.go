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
	return &ReleaseCache{
		Dir:        dir,
		GitHubRepo: repo,
	}
}

func (rc *ReleaseCache) ServeDownload(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimPrefix(r.URL.Path, "/dl/")
	name = filepath.Base(name)
	if name == "" || name == "." || name == "/" || strings.Contains(name, "..") {
		http.NotFound(w, r)
		return
	}
	fullPath := filepath.Join(rc.Dir, name)
	if _, err := os.Stat(fullPath); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=3600")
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
		if !e.IsDir() {
			out = append(out, e.Name())
		}
	}
	return out
}

func (rc *ReleaseCache) SyncFromGitHub(tag string) (map[string]interface{}, error) {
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

	apiURL := fmt.Sprintf("https://api.github.com/repos/%s/releases/latest", rc.GitHubRepo)
	if tag != "" && tag != "latest" {
		apiURL = fmt.Sprintf("https://api.github.com/repos/%s/releases/tags/%s", rc.GitHubRepo, tag)
	}

	client := &http.Client{Timeout: 120 * time.Second}
	req, _ := http.NewRequest("GET", apiURL, nil)
	req.Header.Set("User-Agent", "cf-remote-relay/0.2")
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch release metadata: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("github api %d: %s", resp.StatusCode, string(b))
	}

	var rel struct {
		TagName string `json:"tag_name"`
		Assets  []struct {
			Name               string `json:"name"`
			BrowserDownloadURL string `json:"browser_download_url"`
		} `json:"assets"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&rel); err != nil {
		return nil, err
	}

	downloaded := []string{}
	for _, a := range rel.Assets {
		if !strings.HasPrefix(a.Name, "remote-agent-") && a.Name != "checksums.txt" {
			continue
		}
		tmpPath := filepath.Join(rc.Dir, a.Name+".tmp")
		dstPath := filepath.Join(rc.Dir, a.Name)
		dReq, _ := http.NewRequest("GET", a.BrowserDownloadURL, nil)
		dReq.Header.Set("User-Agent", "cf-remote-relay/0.2")
		dResp, err := client.Do(dReq)
		if err != nil {
			log.Printf("[Sync] Download %s failed: %v", a.Name, err)
			continue
		}
		if dResp.StatusCode == 200 {
			f, err := os.Create(tmpPath)
			if err == nil {
				_, cpErr := io.Copy(f, dResp.Body)
				_ = f.Close()
				if cpErr == nil {
					_ = os.Rename(tmpPath, dstPath)
					downloaded = append(downloaded, a.Name)
				} else {
					_ = os.Remove(tmpPath)
				}
			}
		}
		_ = dResp.Body.Close()
	}

	rc.mu.Lock()
	rc.lastTag = rel.TagName
	rc.lastSyncAt = time.Now().UnixMilli()
	rc.mu.Unlock()

	return map[string]interface{}{
		"tag":        rel.TagName,
		"downloaded": downloaded,
		"files":      rc.ListFiles(),
	}, nil
}
