package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func agentLogPath() string {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(home, ".remote-agent")
	_ = os.MkdirAll(dir, 0o700)
	return filepath.Join(dir, "agent.log")
}

func HandleServiceCommand(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("用法: remote-agent service <install|start|stop|status|logs|remove>")
	}
	action := strings.ToLower(args[0])
	exePath, err := os.Executable()
	if err != nil {
		return err
	}
	exePath, _ = filepath.Abs(exePath)

	switch runtime.GOOS {
	case "windows":
		return handleWindowsService(action, exePath)
	case "darwin":
		return handleDarwinService(action, exePath)
	default:
		return handleLinuxService(action, exePath)
	}
}

func handleWindowsService(action, exePath string) error {
	taskName := "CFRemoteAgent"
	switch action {
	case "install":
		// Write a zero-flash hidden VBS launcher so Windows never opens a console window on logon
		cfgPath := defaultConfigPath()
		vbsPath := filepath.Join(filepath.Dir(exePath), "start-agent.vbs")
		vbs := fmt.Sprintf("CreateObject(\"WScript.Shell\").Run \"\"\"%s\"\" -config \"\"%s\"\"\", 0, False\r\n", exePath, cfgPath)
		_ = os.WriteFile(vbsPath, []byte(vbs), 0o644)

		// Register cfremote:// URL protocol in HKCU (no Admin required) for 1-click native RDP/VNC launch from browser
		regPS := fmt.Sprintf(`
New-Item -Path 'HKCU:\Software\Classes\cfremote' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\cfremote' -Name '(Default)' -Value 'URL:CF-Remote Native Protocol'
Set-ItemProperty -Path 'HKCU:\Software\Classes\cfremote' -Name 'URL Protocol' -Value ''
New-Item -Path 'HKCU:\Software\Classes\cfremote\shell\open\command' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\cfremote\shell\open\command' -Name '(Default)' -Value '"%s" open-url "%%1"'
`, exePath)
		_ = exec.Command("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", regPS).Run()

		// Register interactive user-logon Scheduled Task (Session 1 so screen capture & SendInput work!)
		ps := fmt.Sprintf(`
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"%s"' -WorkingDirectory '%s'
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 3650)
Register-ScheduledTask -TaskName '%s' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName '%s'
`, vbsPath, filepath.Dir(exePath), taskName, taskName)
		out, err := exec.Command("powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps).CombinedOutput()
		if err != nil {
			return fmt.Errorf("注册 Windows 计划任务失败: %v (%s)", err, string(out))
		}
		fmt.Println("已注册并启动 Windows 后台自启任务: " + taskName)
		return nil
	case "start":
		return runPrint("powershell", "-NoProfile", "-Command", fmt.Sprintf("Start-ScheduledTask -TaskName '%s'", taskName))
	case "stop":
		_ = exec.Command("powershell", "-NoProfile", "-Command", fmt.Sprintf("Stop-ScheduledTask -TaskName '%s' -ErrorAction SilentlyContinue", taskName)).Run()
		_ = exec.Command("taskkill", "/FI", fmt.Sprintf("IMAGENAME eq %s", filepath.Base(exePath)), "/FI", fmt.Sprintf("PID ne %d", os.Getpid()), "/F").Run()
		fmt.Println("已停止 " + taskName)
		return nil
	case "status":
		return runPrint("powershell", "-NoProfile", "-Command", fmt.Sprintf("Get-ScheduledTask -TaskName '%s' | Select-Object TaskName, State | Format-Table -AutoSize", taskName))
	case "logs":
		return printTailLog(agentLogPath())
	case "remove":
		_ = exec.Command("powershell", "-NoProfile", "-Command", fmt.Sprintf("Stop-ScheduledTask -TaskName '%s' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '%s' -Confirm:$false -ErrorAction SilentlyContinue", taskName, taskName)).Run()
		fmt.Println("已卸载自启任务: " + taskName)
		return nil
	default:
		return fmt.Errorf("未知操作: %s", action)
	}
}

func handleDarwinService(action, exePath string) error {
	home, _ := os.UserHomeDir()
	label := "xyz.b1uegrey.cf-remote-agent"
	plistPath := filepath.Join(home, "Library", "LaunchAgents", label+".plist")
	logPath := agentLogPath()

	switch action {
	case "install":
		_ = os.MkdirAll(filepath.Dir(plistPath), 0o755)
		cfgPath := defaultConfigPath()
		plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key>
  <array><string>%s</string><string>-config</string><string>%s</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>%s</string>
  <key>StandardErrorPath</key><string>%s</string>
</dict>
</plist>
`, label, exePath, cfgPath, logPath, logPath)
		if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
			return err
		}
		_ = exec.Command("launchctl", "unload", plistPath).Run()
		if err := runPrint("launchctl", "load", "-w", plistPath); err != nil {
			return err
		}
		fmt.Println("已注册并启动 macOS LaunchAgent: " + plistPath)
		return nil
	case "start":
		return runPrint("launchctl", "load", "-w", plistPath)
	case "stop":
		return runPrint("launchctl", "unload", plistPath)
	case "status":
		return runPrint("sh", "-c", fmt.Sprintf("launchctl list | grep %s || echo '未运行'", label))
	case "logs":
		return printTailLog(logPath)
	case "remove":
		_ = exec.Command("launchctl", "unload", plistPath).Run()
		_ = os.Remove(plistPath)
		fmt.Println("已卸载 LaunchAgent: " + label)
		return nil
	default:
		return fmt.Errorf("未知操作: %s", action)
	}
}

func handleLinuxService(action, exePath string) error {
	svcName := "cf-remote-agent"
	isRoot := os.Geteuid() == 0
	cfgPath := defaultConfigPath()
	var unitPath string
	var ctlArgs []string
	if isRoot {
		unitPath = "/etc/systemd/system/" + svcName + ".service"
	} else {
		home, _ := os.UserHomeDir()
		unitPath = filepath.Join(home, ".config", "systemd", "user", svcName+".service")
		ctlArgs = []string{"--user"}
	}

	systemctl := func(extra ...string) error {
		return runPrint("systemctl", append(ctlArgs, extra...)...)
	}

	switch action {
	case "install":
		_ = os.MkdirAll(filepath.Dir(unitPath), 0o755)
		homeDir, _ := os.UserHomeDir()
		unit := fmt.Sprintf(`[Unit]
Description=CF-Remote Cross-Platform Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment=HOME=%s
ExecStart="%s" -config "%s"
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
`, homeDir, exePath, cfgPath)
		if !isRoot {
			unit = strings.ReplaceAll(unit, "WantedBy=multi-user.target", "WantedBy=default.target")
		}
		if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
			return err
		}
		if err := systemctl("daemon-reload"); err != nil {
			return err
		}
		if err := systemctl("enable", "--now", svcName); err != nil {
			return err
		}
		fmt.Println("已注册并启动 Linux systemd 服务: " + svcName)
		return nil
	case "start":
		return systemctl("start", svcName)
	case "stop":
		return systemctl("stop", svcName)
	case "status":
		return systemctl("status", svcName, "--no-pager")
	case "logs":
		jArgs := append(ctlArgs, "-u", svcName, "-n", "60", "--no-pager")
		return runPrint("journalctl", jArgs...)
	case "remove":
		_ = systemctl("disable", "--now", svcName)
		_ = os.Remove(unitPath)
		_ = systemctl("daemon-reload")
		fmt.Println("已卸载服务: " + svcName)
		return nil
	default:
		return fmt.Errorf("未知操作: %s", action)
	}
}

func runPrint(name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func printTailLog(path string) error {
	b, err := os.ReadFile(path)
	if err != nil {
		fmt.Printf("暂无日志文件: %s\n", path)
		return nil
	}
	lines := strings.Split(string(b), "\n")
	if len(lines) > 60 {
		lines = lines[len(lines)-60:]
	}
	fmt.Println(strings.Join(lines, "\n"))
	return nil
}
