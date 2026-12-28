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
	otaMu       sync.Mutex
	otaInFlight bool
)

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

// StartAutoOTAUpdater checks for newer releases automatically (2 min after start and every 4 hours)
// so offline/reconnected devices catch up automatically even if they missed a live server push.
func StartAutoOTAUpdater(controlURL string, stopCh <-chan struct{}) {
	if strings.TrimSpace(controlURL) == "" {
		return
	}
	go func() {
		select {
		case <-time.After(2 * time.Minute):
		case <-stopCh:
			return
		}
		CheckAndApplyOTA(controlURL, "", false)

		ticker := time.NewTicker(4 * time.Hour)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				CheckAndApplyOTA(controlURL, "", false)
			case <-stopCh:
				return
			}
		}
	}()
}

// CheckAndApplyOTA downloads a newer remote-agent binary, verifies it, preserves macOS local certificate signature,
// swaps atomically, and restarts cleanly under systemd / LaunchAgent / Windows hidden VBS launcher.
func CheckAndApplyOTA(controlURL, targetVersion string, force bool) {
	otaMu.Lock()
	if otaInFlight {
		otaMu.Unlock()
		return
	}
	otaInFlight = true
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

	if targetVersion == "" {
		client := &http.Client{Timeout: 12 * time.Second}
		resp, err := client.Get(controlURL + "/api/devices/latest-version")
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
	dlURL := controlURL + "/dl/" + asset

	log.Printf("[OTA] Updating remote-agent v%s -> v%s from %s ...", AgentVersion, targetVersion, dlURL)

	tmpPath := exePath + ".ota.new"
	client := &http.Client{Timeout: 4 * time.Minute}
	resp, err := client.Get(dlURL)
	if err != nil {
		log.Printf("[OTA] Download failed: %v", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		log.Printf("[OTA] Download HTTP %d from %s", resp.StatusCode, dlURL)
		return
	}

	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		log.Printf("[OTA] Cannot write temp binary %s: %v", tmpPath, err)
		return
	}
	written, copyErr := io.Copy(out, resp.Body)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil || written < 3*1024*1024 {
		_ = os.Remove(tmpPath)
		log.Printf("[OTA] Incomplete binary (bytes=%d err=%v), aborting", written, copyErr)
		return
	}

	// Verify downloaded binary executes cleanly (`version` subcommand)
	verCmd := exec.Command(tmpPath, "version")
	setHiddenProcAttr(verCmd)
	if verOut, err := verCmd.Output(); err != nil {
		_ = os.Remove(tmpPath)
		log.Printf("[OTA] Binary verification failed: %v", err)
		return
	} else {
		gotVer := strings.TrimSpace(string(verOut))
		log.Printf("[OTA] Verified downloaded binary version: v%s", gotVer)
		if !force && compareSemver(gotVer, AgentVersion) <= 0 {
			_ = os.Remove(tmpPath)
			log.Printf("[OTA] Downloaded binary v%s is not newer than v%s, skipping", gotVer, AgentVersion)
			return
		}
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
	log.Printf("[OTA] Swapped %s -> exiting so service manager launches v%s!", exePath, targetVersion)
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
