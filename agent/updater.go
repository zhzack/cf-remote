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
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	otaMu            sync.Mutex
	otaInFlight      bool
	otaDirectDLBase  string
	otaDirectTLSPin  string
	otaBusyChecker   func() bool
	otaForceCh       = make(chan struct{}, 1)
	activeConfigPath string
)

func SetActiveConfigPath(p string) {
	otaMu.Lock()
	activeConfigPath = strings.TrimSpace(p)
	otaMu.Unlock()
}

func getActiveConfigPath() string {
	otaMu.Lock()
	p := activeConfigPath
	otaMu.Unlock()
	if p != "" {
		return p
	}
	return defaultConfigPath()
}

func SetOTADirectDLBase(base string) {
	otaMu.Lock()
	otaDirectDLBase = strings.TrimRight(strings.TrimSpace(base), "/")
	otaMu.Unlock()
}

func SetOTADirectTLSPin(pin string) {
	otaMu.Lock()
	otaDirectTLSPin = strings.TrimSpace(pin)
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

func parseAgentChecksums(data []byte) map[string]string {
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
		name := filepath.Base(strings.TrimPrefix(strings.TrimSpace(fields[1]), "*"))
		if name != "" {
			hashes[name] = sum
		}
	}
	return hashes
}

func fetchHTTPSChecksums(controlURL, targetVersion, directTLSBase, tlsPin string) (map[string]string, error) {
	type csSrc struct {
		url    string
		client *http.Client
	}
	var srcs []csSrc
	if directTLSBase != "" && tlsPin != "" && strings.HasPrefix(strings.ToLower(directTLSBase), "https://") {
		if pinnedCli, err := NewPinnedDirectHTTPClient(tlsPin, 10*time.Second); err == nil {
			srcs = append(srcs, csSrc{
				url:    strings.TrimRight(directTLSBase, "/") + "/checksums.txt",
				client: pinnedCli,
			})
		}
	}
	if strings.HasPrefix(strings.ToLower(controlURL), "https://") {
		cfCli := &http.Client{Timeout: 20 * time.Second}
		srcs = append(srcs,
			csSrc{url: fmt.Sprintf("%s/dl-gh/v%s/checksums.txt", controlURL, targetVersion), client: cfCli},
			csSrc{url: fmt.Sprintf("%s/dl/checksums.txt", controlURL), client: cfCli},
		)
	}
	if len(srcs) == 0 {
		return nil, fmt.Errorf("no HTTPS checksum source available")
	}
	var lastErr error
	for _, s := range srcs {
		req, err := http.NewRequest("GET", s.url, nil)
		if err != nil {
			lastErr = err
			continue
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; cf-remote-agent/"+AgentVersion+")")
		resp, err := s.client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK || readErr != nil {
			lastErr = fmt.Errorf("HTTP %d from %s (err=%v)", resp.StatusCode, s.url, readErr)
			continue
		}
		parsed := parseAgentChecksums(body)
		if len(parsed) > 0 {
			return parsed, nil
		}
		lastErr = fmt.Errorf("no valid checksums in %s", s.url)
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("unable to fetch checksums.txt")
	}
	return nil, lastErr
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
		CheckAndApplyOTA(controlURL, "", "", false, stopCh)

		ticker := time.NewTicker(2 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				CheckAndApplyOTA(controlURL, "", "", false, stopCh)
			case <-stopCh:
				return
			}
		}
	}()
}

func downloadAndVerifyAgentBinary(urlStr, tmpPath, expectedMinVer, expectedSHA256 string, directNoProxy bool, tlsPin string, force bool) (string, error) {
	var client *http.Client
	if directNoProxy && tlsPin != "" && strings.HasPrefix(strings.ToLower(urlStr), "https://") {
		c, err := NewPinnedDirectHTTPClient(tlsPin, 2*time.Minute)
		if err != nil {
			return "", err
		}
		client = c
	} else {
		tr := http.DefaultTransport.(*http.Transport).Clone()
		if directNoProxy {
			tr.Proxy = nil
		} else {
			tr.Proxy = http.ProxyFromEnvironment
		}
		client = &http.Client{
			Transport: tr,
			Timeout:   2 * time.Minute,
		}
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
	hasher := sha256.New()
	written, copyErr := io.Copy(io.MultiWriter(out, hasher), resp.Body)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil || written < 3*1024*1024 {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("incomplete binary (bytes=%d err=%v)", written, copyErr)
	}

	// Verify SHA-256 BEFORE executing the downloaded binary
	gotSHA := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA256 != "" && gotSHA != strings.ToLower(strings.TrimSpace(expectedSHA256)) {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("SHA-256 mismatch (got %s, want %s)", gotSHA, expectedSHA256)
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
// verifies its SHA-256 against HTTPS checksums.txt, waits only if active remote control sessions are
// currently running (idle = immediate swap!), preserves macOS local certificate signature, swaps atomically,
// and restarts cleanly.
func CheckAndApplyOTA(controlURL, directDLBase, targetVersion string, force bool, stopCh <-chan struct{}) {
	otaMu.Lock()
	if otaInFlight {
		otaMu.Unlock()
		if force {
			// Preempt any staged OTA currently waiting for idle state
			select {
			case otaForceCh <- struct{}{}:
				log.Printf("[OTA] Preempting staged idle-wait OTA due to force=true push")
			default:
			}
		}
		return
	}
	otaInFlight = true
	savedDirect := otaDirectDLBase
	savedTLSPin := otaDirectTLSPin
	// Drain any stale force signal before starting
	select {
	case <-otaForceCh:
	default:
	}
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
		req, err := http.NewRequest("GET", controlURL+"/api/devices/latest-version", nil)
		if err != nil {
			log.Printf("[OTA] Build version check request failed: %v", err)
			return
		}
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
	if resolved, rErr := filepath.EvalSymlinks(exePath); rErr == nil {
		exePath = resolved
	}
	exePath, _ = filepath.Abs(exePath)
	asset := agentDownloadAssetName()
	tmpPath := exePath + ".ota.new"

	// Fetch authoritative SHA-256 checksums strictly over HTTPS (pinned TLS ECS or Cloudflare) before downloading/running any binary
	expectedSHA := ""
	if strings.HasPrefix(strings.ToLower(controlURL), "https://") || (savedTLSPin != "" && strings.HasPrefix(strings.ToLower(savedDirect), "https://")) {
		checksums, csErr := fetchHTTPSChecksums(controlURL, targetVersion, savedDirect, savedTLSPin)
		if csErr != nil {
			log.Printf("[OTA] Aborting update to v%s: mandatory HTTPS checksums.txt fetch failed (%v)", targetVersion, csErr)
			return
		}
		expectedSHA = checksums[asset]
		if expectedSHA == "" {
			log.Printf("[OTA] Aborting update to v%s: asset %s missing from HTTPS checksums.txt", targetVersion, asset)
			return
		}
		log.Printf("[OTA] Loaded HTTPS SHA-256 for %s (v%s): %s...", asset, targetVersion, expectedSHA[:12])
	} else {
		log.Printf("[OTA] Warning: non-HTTPS controlURL %s; skipping HTTPS checksum enforcement", controlURL)
	}

	type dlCandidate struct {
		url           string
		directNoProxy bool
		tlsPin        string
		label         string
	}
	var candidates []dlCandidate
	if savedDirect != "" && savedTLSPin != "" && strings.HasPrefix(strings.ToLower(savedDirect), "https://") {
		candidates = append(candidates, dlCandidate{
			url:           savedDirect + "/" + asset,
			directNoProxy: true,
			tlsPin:        savedTLSPin,
			label:         "domestic-pinned-TLS-ECS",
		})
	}
	if directDLBase != "" && directDLBase != savedDirect {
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
		gotVer, dlErr = downloadAndVerifyAgentBinary(cand.url, tmpPath, targetVersion, expectedSHA, cand.directNoProxy, cand.tlsPin, force)
		if dlErr == nil {
			log.Printf("[OTA] Verified v%s (SHA-256 OK) via %s!", gotVer, cand.label)
			break
		}
		log.Printf("[OTA] Candidate %s failed (%v), trying next source...", cand.label, dlErr)
	}
	if dlErr != nil {
		_ = os.Remove(tmpPath)
		log.Printf("[OTA] All download sources failed for v%s: %v", targetVersion, dlErr)
		return
	}

	// Idle-aware apply: if nobody is actively controlling this device, apply IMMEDIATELY;
	// if active desktop/SSH/VNC/RDP sessions exist, keep binary staged and swap once idle or preempted by force=true.
	if !force && isAgentBusy() {
		log.Printf("[OTA] v%s is staged and verified; device is currently in use — will apply automatically once idle...", gotVer)
		waitStart := time.Now()
		for isAgentBusy() {
			select {
			case <-stopCh:
				_ = os.Remove(tmpPath)
				log.Printf("[OTA] Shutdown requested while waiting for idle; aborting staged v%s swap", gotVer)
				return
			case <-otaForceCh:
				log.Printf("[OTA] Force preemption received — applying staged v%s immediately!", gotVer)
				goto applyNow
			case <-time.After(3 * time.Second):
			}
			if time.Since(waitStart) > 6*time.Hour {
				log.Printf("[OTA] Waited 6h for idle state, applying staged v%s now", gotVer)
				break
			}
		}
		log.Printf("[OTA] Device is now idle — applying staged v%s immediately!", gotVer)
	}

applyNow:
	if runtime.GOOS == "windows" {
		if err := applyWindowsOTA(exePath, tmpPath); err != nil {
			_ = os.Remove(tmpPath)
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
				_ = os.Remove(tmpPath)
				log.Printf("[OTA] Aborting macOS swap: persistent cert signing failed (%v: %s) — keeping existing signed binary to preserve Screen Recording TCC", sErr, strings.TrimSpace(string(sOut)))
				return
			}
			log.Printf("[OTA] Signed new macOS binary with persistent CFRemote Local Signer")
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

func escapePowerShellSingleQuoted(s string) string {
	return strings.ReplaceAll(s, "'", "''")
}

func escapeVBSDoubleQuoted(s string) string {
	return strings.ReplaceAll(s, `"`, `""`)
}

func applyWindowsOTA(exePath, tmpPath string) error {
	pid := os.Getpid()
	vbsPath := filepath.Join(filepath.Dir(exePath), "start-agent.vbs")
	cfgPath := getActiveConfigPath()

	// Ensure silent VBS launcher exists with proper VBS quote escaping and active -config path
	exeVBS := escapeVBSDoubleQuoted(exePath)
	cfgVBS := escapeVBSDoubleQuoted(cfgPath)
	vbs := fmt.Sprintf("CreateObject(\"WScript.Shell\").Run \"\"\"%s\"\" -config \"\"%s\"\"\", 0, False\r\n", exeVBS, cfgVBS)
	_ = os.WriteFile(vbsPath, []byte(vbs), 0o644)

	psTmp := escapePowerShellSingleQuoted(tmpPath)
	psExe := escapePowerShellSingleQuoted(exePath)
	psVbs := escapePowerShellSingleQuoted(vbsPath)

	ps := fmt.Sprintf(`
$pidToWait = %d
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds 300
}
$moved = $false
for ($r = 0; $r -lt 5; $r++) {
  try {
    Move-Item -Force -Path '%s' -Destination '%s' -ErrorAction Stop
    $moved = $true
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
Start-Process -FilePath 'wscript.exe' -ArgumentList ('"' + '%s' + '"') -WindowStyle Hidden
`, pid, psTmp, psExe, psVbs)

	cmd := exec.Command("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", ps)
	setHiddenProcAttr(cmd)
	return cmd.Start()
}
