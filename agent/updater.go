package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	otaMu           sync.Mutex
	otaInFlight     bool
	otaDirectDLBase string
	otaBusyChecker  func() bool
)

func SetOTADirectDLBase(base string) {
	otaMu.Lock()
	otaDirectDLBase = strings.TrimRight(strings.TrimSpace(base), "/")
	otaMu.Unlock()
}

func SetOTABusyChecker(fn func() bool) {
	otaMu.Lock()
	otaBusyChecker = fn
	otaMu.Unlock()
}

func isAgentBusy() bool {
	otaMu.Lock()
	fn := otaBusyChecker
	otaMu.Unlock()
	if fn == nil {
		return false
	}
	return fn()
}

func compareSemver(a, b string) int {
	pa := strings.Split(strings.TrimPrefix(strings.TrimSpace(a), "v"), ".")
	pb := strings.Split(strings.TrimPrefix(strings.TrimSpace(b), "v"), ".")
	maxL := len(pa)
	if len(pb) > maxL {
		maxL = len(pb)
	}
	for i := 0; i < maxL; i++ {
		var va, vb int
		if i < len(pa) {
			va, _ = strconv.Atoi(strings.SplitN(pa[i], "-", 2)[0])
		}
		if i < len(pb) {
			vb, _ = strconv.Atoi(strings.SplitN(pb[i], "-", 2)[0])
		}
		if va > vb {
			return 1
		}
		if va < vb {
			return -1
		}
	}
	return 0
}

func agentDownloadAssetName() string {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("remote-agent-%s-%s%s", runtime.GOOS, runtime.GOARCH, ext)
}

// StartAutoOTAUpdater checks for newer releases automatically (90s after start and every 2 hours)
// so offline/reconnected devices catch up automatically even if they missed a live server push.
func StartAutoOTAUpdater(controlURL string, stopCh <-chan struct{}) {
	if strings.TrimSpace(controlURL) == "" {
		return
	}
	go func() {
		select {
		case <-time.After(90 * time.Second):
		case <-stopCh:
			return
		}
		CheckAndApplyOTA(controlURL, "", "", false)

		ticker := time.NewTicker(2 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				CheckAndApplyOTA(controlURL, "", "", false)
			case <-stopCh:
				return
			}
		}
	}()
}

func downloadAndVerifyAgentBinary(urlStr, tmpPath, expectedMinVer string, directNoProxy, force bool) (string, error) {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	if directNoProxy {
		tr.Proxy = nil
	} else {
		tr.Proxy = http.ProxyFromEnvironment
	}
	client := &http.Client{
		Transport: tr,
		Timeout:   2 * time.Minute,
	}

	req, err := http.NewRequest("GET", urlStr, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-agent/"+AgentVersion+")")

	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return "", err
	}
	written, copyErr := io.Copy(out, resp.Body)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil || written < 3*1024*1024 {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("incomplete binary (bytes=%d err=%v)", written, copyErr)
	}

	verCmd := exec.Command(tmpPath, "version")
	setHiddenProcAttr(verCmd)
	verOut, err := verCmd.Output()
	if err != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("binary verification failed: %w", err)
	}
	gotVer := strings.TrimPrefix(strings.TrimSpace(string(verOut)), "v")
	if !force && compareSemver(gotVer, AgentVersion) <= 0 {
		_ = os.Remove(tmpPath)
		return gotVer, fmt.Errorf("downloaded binary v%s is not newer than v%s", gotVer, AgentVersion)
	}
	if !force && expectedMinVer != "" && compareSemver(gotVer, expectedMinVer) < 0 {
		_ = os.Remove(tmpPath)
		return gotVer, fmt.Errorf("downloaded binary v%s is older than target v%s (stale cache)", gotVer, expectedMinVer)
	}
	return gotVer, nil
}

// CheckAndApplyOTA downloads a newer remote-agent binary (preferring 40 Mbps domestic direct ECS),
// verifies it, waits only if active remote control sessions are currently running (idle = immediate swap!),
// preserves macOS local certificate signature, swaps atomically, and restarts cleanly.
func CheckAndApplyOTA(controlURL, directDLBase, targetVersion string, force bool) {
	otaMu.Lock()
	if otaInFlight {
		otaMu.Unlock()
		return
	}
	otaInFlight = true
	savedDirect := otaDirectDLBase
	otaMu.Unlock()
	defer func() {
		otaMu.Lock()
		otaInFlight = false
		otaMu.Unlock()
	}()

	controlURL = strings.TrimRight(strings.TrimSpace(controlURL), "/")
	if controlURL == "" {
		controlURL = "https://remote.b1uegrey.xyz"
	}
	directDLBase = strings.TrimRight(strings.TrimSpace(directDLBase), "/")
	if directDLBase == "" {
		directDLBase = savedDirect
	}

	if targetVersion == "" {
		client := &http.Client{Timeout: 12 * time.Second}
		req, _ := http.NewRequest("GET", controlURL+"/api/devices/latest-version", nil)
		req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-agent/"+AgentVersion+")")
		resp, err := client.Do(req)
		if err != nil {
			log.Printf("[OTA] Version check failed: %v", err)
			return
		}
		var v struct {
			Version string `json:"version"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&v)
		resp.Body.Close()
		targetVersion = strings.TrimPrefix(strings.TrimSpace(v.Version), "v")
	}

	targetVersion = strings.TrimPrefix(strings.TrimSpace(targetVersion), "v")
	if targetVersion == "" {
		return
	}
	if !force && compareSemver(targetVersion, AgentVersion) <= 0 {
		return
	}

	exePath, err := os.Executable()
	if err != nil {
		log.Printf("[OTA] Cannot locate executable: %v", err)
		return
	}
	exePath, _ = filepath.Abs(exePath)
	asset := agentDownloadAssetName()
	tmpPath := exePath + ".ota.new"

	type dlCandidate struct {
		url           string
		directNoProxy bool
		label         string
	}
	var candidates []dlCandidate
	if directDLBase != "" {
		candidates = append(candidates, dlCandidate{
			url:           directDLBase + "/" + asset,
			directNoProxy: true,
			label:         "domestic-direct-ECS",
		})
	}
	cfURL := controlURL + "/dl/" + asset
	if targetVersion != "" {
		cfURL += "?tag=v" + targetVersion
	}
	candidates = append(candidates, dlCandidate{
		url:           cfURL,
		directNoProxy: false,
		label:         "control-plane",
	})

	var gotVer string
	var dlErr error
	for _, cand := range candidates {
		log.Printf("[OTA] Downloading v%s -> v%s via %s (%s) ...", AgentVersion, targetVersion, cand.label, cand.url)
		gotVer, dlErr = downloadAndVerifyAgentBinary(cand.url, tmpPath, targetVersion, cand.directNoProxy, force)
		if dlErr == nil {
			log.Printf("[OTA] Verified v%s via %s!", gotVer, cand.label)
			break
		}
		log.Printf("[OTA] Candidate %s failed (%v), trying next source...", cand.label, dlErr)
	}
	if dlErr != nil {
		log.Printf("[OTA] All download sources failed for v%s: %v", targetVersion, dlErr)
		return
	}

	// Idle-aware apply: if nobody is actively controlling this device, apply IMMEDIATELY;
	// if active desktop/SSH/VNC/RDP sessions exist, keep binary staged and swap the moment all sessions close.
	if !force && isAgentBusy() {
		log.Printf("[OTA] v%s is staged and verified; device is currently in use — will apply automatically once idle...", gotVer)
		waitStart := time.Now()
		for isAgentBusy() {
			time.Sleep(3 * time.Second)
			if time.Since(waitStart) > 6*time.Hour {
				log.Printf("[OTA] Waited 6h for idle state, applying staged v%s now", gotVer)
				break
			}
		}
		log.Printf("[OTA] Device is now idle — applying staged v%s immediately!", gotVer)
	}

	if runtime.GOOS == "windows" {
		if err := applyWindowsOTA(exePath, tmpPath); err != nil {
			log.Printf("[OTA] Windows swap failed: %v", err)
			return
		}
		log.Printf("[OTA] Windows swapper launched, exiting old PID %d ...", os.Getpid())
		os.Exit(0)
	}

	if runtime.GOOS == "darwin" {
		_ = exec.Command("xattr", "-dr", "com.apple.quarantine", tmpPath).Run()
		// Preserve macOS Screen Recording & Accessibility TCC grants by signing with persistent local cert
		home, _ := os.UserHomeDir()
		kc := filepath.Join(home, "Library", "Keychains", "login.keychain-db")
		if out, err := exec.Command("security", "find-identity", "-p", "codesigning", kc).Output(); err == nil &&
			strings.Contains(string(out), "CFRemote Local Signer") {
			if sOut, sErr := exec.Command("codesign", "--force", "--sign", "CFRemote Local Signer",
				"--identifier", "xyz.b1uegrey.cf-remote-agent", tmpPath).CombinedOutput(); sErr != nil {
				log.Printf("[OTA] Persistent cert signing note: %v (%s)", sErr, strings.TrimSpace(string(sOut)))
			} else {
				log.Printf("[OTA] Signed new macOS binary with persistent CFRemote Local Signer")
			}
		} else {
			_ = exec.Command("codesign", "--force", "--sign", "-",
				"--identifier", "xyz.b1uegrey.cf-remote-agent", tmpPath).Run()
		}
	}

	// POSIX atomic rename + exit -> systemd (Restart=always) or LaunchAgent (KeepAlive=true) restarts new binary immediately!
	if err := os.Rename(tmpPath, exePath); err != nil {
		_ = os.Remove(tmpPath)
		log.Printf("[OTA] Atomic rename failed: %v", err)
		return
	}
	log.Printf("[OTA] Swapped %s -> exiting so service manager launches v%s!", exePath, gotVer)
	os.Exit(0)
}

func applyWindowsOTA(exePath, tmpPath string) error {
	pid := os.Getpid()
	vbsPath := filepath.Join(filepath.Dir(exePath), "start-agent.vbs")
	cfgPath := defaultConfigPath()
	// Ensure silent VBS launcher exists
	vbs := fmt.Sprintf("CreateObject(\"WScript.Shell\").Run \"\"\"%s\"\" -config \"\"%s\"\"\", 0, False\r\n", exePath, cfgPath)
	_ = os.WriteFile(vbsPath, []byte(vbs), 0o644)

	ps := fmt.Sprintf(`
$pidToWait = %d
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 300
}
Move-Item -Force -Path '%s' -Destination '%s'
Start-Process -FilePath 'wscript.exe' -ArgumentList '"%s"' -WindowStyle Hidden
`, pid, tmpPath, exePath, vbsPath)

	cmd := exec.Command("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", ps)
	setHiddenProcAttr(cmd)
	return cmd.Start()
}
