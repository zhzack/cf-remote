//go:build windows

package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

const (
	cfRemoteWinServiceName        = "CFRemoteService"
	cfRemoteWinServiceDisplayName = "CF-Remote System Service"
	winNoActiveConsoleSession     = 0xFFFFFFFF
)

// IsRunningAsWindowsService reports whether the current process is running under
// the Windows Service Control Manager (SCM).
func IsRunningAsWindowsService() bool {
	inService, err := svc.IsWindowsService()
	return err == nil && inService
}

func isProcessElevated() bool {
	return windows.GetCurrentProcessToken().IsElevated()
}

func runSC(args ...string) (string, error) {
	cmd := exec.Command("sc.exe", args...)
	setHiddenProcAttr(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

// InstallSystemService installs (or updates) and starts the LocalSystem Windows Service
// CFRemoteService so remote-agent can run elevated inside the active interactive console
// session for UAC prompts and Winlogon lock-screen control.
func InstallSystemService(configPath string) error {
	if !isProcessElevated() {
		return fmt.Errorf("administrator privileges are required to install %s; please re-run from an elevated (Run as Administrator) terminal", cfRemoteWinServiceName)
	}

	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable path: %w", err)
	}
	exePath, err = filepath.Abs(exePath)
	if err != nil {
		return fmt.Errorf("resolve absolute executable path: %w", err)
	}

	cfgPath := strings.TrimSpace(configPath)
	if cfgPath == "" {
		cfgPath = defaultConfigPath()
	}
	if absCfg, absErr := filepath.Abs(cfgPath); absErr == nil {
		cfgPath = absCfg
	}

	// Stop & disable competing user Scheduled Task (CFRemoteAgent) so two agents don't fight over the same device_id.
	schCmd := exec.Command("schtasks.exe", "/End", "/TN", "CFRemoteAgent")
	setHiddenProcAttr(schCmd)
	_ = schCmd.Run()
	schDis := exec.Command("schtasks.exe", "/Change", "/TN", "CFRemoteAgent", "/DISABLE")
	setHiddenProcAttr(schDis)
	_ = schDis.Run()

	// Stop existing service if already running before updating binary path.
	_, _ = runSC("stop", cfRemoteWinServiceName)
	time.Sleep(800 * time.Millisecond)

	binPathVal := fmt.Sprintf("\"%s\" service-run -config \"%s\"", exePath, cfgPath)
	createOut, createErr := runSC(
		"create", cfRemoteWinServiceName,
		"binPath=", binPathVal,
		"start=", "auto",
		"obj=", "LocalSystem",
		"DisplayName=", cfRemoteWinServiceDisplayName,
	)
	if createErr != nil {
		// Service may already exist; attempt in-place sc.exe config update.
		cfgOut, cfgErr := runSC(
			"config", cfRemoteWinServiceName,
			"binPath=", binPathVal,
			"start=", "auto",
			"obj=", "LocalSystem",
			"DisplayName=", cfRemoteWinServiceDisplayName,
		)
		if cfgErr != nil {
			return fmt.Errorf("create/update service %s failed: create=(%v: %s) config=(%v: %s)",
				cfRemoteWinServiceName, createErr, createOut, cfgErr, cfgOut)
		}
	}

	_, _ = runSC("description", cfRemoteWinServiceName,
		"CF-Remote SYSTEM service broker for interactive UAC and lock-screen remote control")

	if failOut, failErr := runSC(
		"failure", cfRemoteWinServiceName,
		"reset=", "86400",
		"actions=", "restart/5000/restart/5000/restart/5000",
	); failErr != nil {
		return fmt.Errorf("configure service recovery actions failed: %v (%s)", failErr, failOut)
	}

	if startOut, startErr := runSC("start", cfRemoteWinServiceName); startErr != nil {
		return fmt.Errorf("start service %s failed: %v (%s)", cfRemoteWinServiceName, startErr, startOut)
	}

	return nil
}

// UninstallSystemService stops and deletes the CFRemoteService Windows Service.
func UninstallSystemService() error {
	if !isProcessElevated() {
		return fmt.Errorf("administrator privileges are required to uninstall %s; please re-run from an elevated (Run as Administrator) terminal", cfRemoteWinServiceName)
	}

	_, _ = runSC("stop", cfRemoteWinServiceName)
	time.Sleep(1 * time.Second)

	out, err := runSC("delete", cfRemoteWinServiceName)
	if err != nil {
		return fmt.Errorf("delete service %s failed: %v (%s)", cfRemoteWinServiceName, err, out)
	}
	return nil
}

// RunWindowsSystemService runs the Windows Service Control Manager (SCM) lifecycle loop
// and maintains a SYSTEM-privileged interactive child agent inside the active console session.
func RunWindowsSystemService(configPath string) error {
	exePath, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve executable path: %w", err)
	}
	exePath, err = filepath.Abs(exePath)
	if err != nil {
		return fmt.Errorf("resolve absolute executable path: %w", err)
	}

	cfgPath := strings.TrimSpace(configPath)
	if cfgPath == "" {
		cfgPath = defaultConfigPath()
	}
	if absCfg, absErr := filepath.Abs(cfgPath); absErr == nil {
		cfgPath = absCfg
	}

	handler := &cfRemoteWinServiceHandler{
		exePath: exePath,
		cfgPath: cfgPath,
	}
	return svc.Run(cfRemoteWinServiceName, handler)
}

type cfRemoteWinServiceHandler struct {
	exePath        string
	cfgPath        string
	childProc      windows.Handle
	childJob       windows.Handle
	childPID       uint32
	childSessionID uint32
}

func (h *cfRemoteWinServiceHandler) Execute(_ []string, req <-chan svc.ChangeRequest, status chan<- svc.Status) (bool, uint32) {
	const acceptedCmds = svc.AcceptStop | svc.AcceptShutdown | svc.AcceptSessionChange

	status <- svc.Status{State: svc.StartPending}
	defer func() {
		h.stopChild()
		status <- svc.Status{State: svc.Stopped}
	}()

	status <- svc.Status{State: svc.Running, Accepts: acceptedCmds}

	// Launch immediately if an active console session is already present.
	h.ensureChildForActiveSession()

	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			h.ensureChildForActiveSession()

		case c, ok := <-req:
			if !ok {
				return false, 0
			}
			switch c.Cmd {
			case svc.Interrogate:
				status <- c.CurrentStatus
			case svc.Stop, svc.Shutdown:
				status <- svc.Status{State: svc.StopPending}
				h.stopChild()
				return false, 0
			case svc.SessionChange:
				h.ensureChildForActiveSession()
			}
		}
	}
}

func (h *cfRemoteWinServiceHandler) isChildAlive() bool {
	if h.childProc == 0 {
		return false
	}
	ev, err := windows.WaitForSingleObject(h.childProc, 0)
	if err == nil && ev == uint32(windows.WAIT_TIMEOUT) {
		return true
	}
	_ = windows.CloseHandle(h.childProc)
	h.childProc = 0
	h.childPID = 0
	return false
}

func (h *cfRemoteWinServiceHandler) stopChild() {
	if h.childJob != 0 {
		// Closing the KILL_ON_JOB_CLOSE job object terminates the agent AND any child ffmpeg/shell processes cleanly.
		_ = windows.CloseHandle(h.childJob)
		h.childJob = 0
	}
	if h.childProc != 0 {
		_ = windows.TerminateProcess(h.childProc, 0)
		_, _ = windows.WaitForSingleObject(h.childProc, 2000)
		_ = windows.CloseHandle(h.childProc)
		h.childProc = 0
	}
	h.childPID = 0
	h.childSessionID = winNoActiveConsoleSession
}

func (h *cfRemoteWinServiceHandler) ensureChildForActiveSession() {
	sid := windows.WTSGetActiveConsoleSessionId()
	if sid == winNoActiveConsoleSession {
		return
	}

	if h.isChildAlive() {
		if h.childSessionID == sid {
			return
		}
		log.Printf("[service] active console session changed (%d -> %d), restarting interactive SYSTEM agent", h.childSessionID, sid)
		h.stopChild()
	}

	proc, job, pid, err := spawnSystemAgentInSession(sid, h.exePath, h.cfgPath)
	if err != nil {
		log.Printf("[service] spawn interactive SYSTEM agent in session %d failed: %v", sid, err)
		return
	}
	h.childProc = proc
	h.childJob = job
	h.childPID = pid
	h.childSessionID = sid
	log.Printf("[service] launched interactive SYSTEM agent pid=%d in session=%d", pid, sid)
}

func buildServiceChildEnv(cfgPath string) []uint16 {
	// If cfgPath lives under C:\Users\<user>\.remote-agent\config.json, propagate USERPROFILE
	// so File Manager, __DESKTOP__, and bundled ffmpeg resolve the real user's profile instead of systemprofile.
	cfgDir := filepath.Dir(cfgPath)
	if strings.EqualFold(filepath.Base(cfgDir), ".remote-agent") {
		userHome := filepath.Dir(cfgDir)
		if info, err := os.Stat(userHome); err == nil && info.IsDir() {
			env := os.Environ()
			filtered := make([]string, 0, len(env)+2)
			for _, kv := range env {
				upper := strings.ToUpper(kv)
				if strings.HasPrefix(upper, "USERPROFILE=") || strings.HasPrefix(upper, "HOME=") {
					continue
				}
				filtered = append(filtered, kv)
			}
			filtered = append(filtered, "USERPROFILE="+userHome, "HOME="+userHome)
			var block []uint16
			for _, kv := range filtered {
				u16, err := syscall.UTF16FromString(kv)
				if err == nil {
					block = append(block, u16...)
				}
			}
			block = append(block, 0)
			return block
		}
	}
	return nil
}

func spawnSystemAgentInSession(sessionID uint32, exePath, cfgPath string) (windows.Handle, windows.Handle, uint32, error) {
	var curToken windows.Token
	err := windows.OpenProcessToken(
		windows.CurrentProcess(),
		windows.TOKEN_DUPLICATE|windows.TOKEN_ASSIGN_PRIMARY|windows.TOKEN_QUERY|windows.TOKEN_ADJUST_DEFAULT|windows.TOKEN_ADJUST_SESSIONID,
		&curToken,
	)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("OpenProcessToken: %w", err)
	}
	defer curToken.Close()

	var dupToken windows.Token
	err = windows.DuplicateTokenEx(
		curToken,
		windows.MAXIMUM_ALLOWED,
		nil,
		windows.SecurityImpersonation,
		windows.TokenPrimary,
		&dupToken,
	)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("DuplicateTokenEx: %w", err)
	}
	defer dupToken.Close()

	err = windows.SetTokenInformation(
		dupToken,
		windows.TokenSessionId,
		(*byte)(unsafe.Pointer(&sessionID)),
		uint32(unsafe.Sizeof(sessionID)),
	)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("SetTokenInformation(TokenSessionId=%d): %w", sessionID, err)
	}

	desktopPtr, err := syscall.UTF16PtrFromString(`winsta0\default`)
	if err != nil {
		return 0, 0, 0, err
	}
	appNamePtr, err := syscall.UTF16PtrFromString(exePath)
	if err != nil {
		return 0, 0, 0, err
	}
	cmdLine := fmt.Sprintf("\"%s\" -config \"%s\"", exePath, cfgPath)
	cmdLineUTF16, err := syscall.UTF16FromString(cmdLine)
	if err != nil {
		return 0, 0, 0, err
	}
	workDirPtr, err := syscall.UTF16PtrFromString(filepath.Dir(exePath))
	if err != nil {
		return 0, 0, 0, err
	}

	var si windows.StartupInfo
	si.Cb = uint32(unsafe.Sizeof(si))
	si.Desktop = desktopPtr

	var envPtr *uint16
	createFlags := uint32(windows.NORMAL_PRIORITY_CLASS | windows.CREATE_NO_WINDOW)
	if envBlock := buildServiceChildEnv(cfgPath); len(envBlock) > 0 {
		envPtr = &envBlock[0]
		createFlags |= windows.CREATE_UNICODE_ENVIRONMENT
	}

	var pi windows.ProcessInformation
	err = windows.CreateProcessAsUser(
		dupToken,
		appNamePtr,
		&cmdLineUTF16[0],
		nil,
		nil,
		false,
		createFlags,
		envPtr,
		workDirPtr,
		&si,
		&pi,
	)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("CreateProcessAsUserW: %w", err)
	}
	_ = windows.CloseHandle(pi.Thread)

	// Attach a KILL_ON_JOB_CLOSE Job Object so stopping the service tears down the full process tree (incl. ffmpeg).
	var jobHandle windows.Handle
	if jh, jErr := windows.CreateJobObject(nil, nil); jErr == nil && jh != 0 {
		var limitInfo windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
		limitInfo.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
		if _, sErr := windows.SetInformationJobObject(
			jh,
			windows.JobObjectExtendedLimitInformation,
			uintptr(unsafe.Pointer(&limitInfo)),
			uint32(unsafe.Sizeof(limitInfo)),
		); sErr == nil {
			if aErr := windows.AssignProcessToJobObject(jh, pi.Process); aErr == nil {
				jobHandle = jh
			} else {
				_ = windows.CloseHandle(jh)
			}
		} else {
			_ = windows.CloseHandle(jh)
		}
	}

	return pi.Process, jobHandle, pi.ProcessId, nil
}
