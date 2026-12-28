package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

type SSHProbeRequest struct {
	Host      string `json:"host"`
	Port      int    `json:"port"`
	TimeoutMs int    `json:"timeout_ms"`
}

type SSHDeployRequest struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	Password      string `json:"password,omitempty"`
	PrivateKey    string `json:"private_key,omitempty"`
	ControlURL    string `json:"control_url"`
	PairCode      string `json:"pair_code"`
	DeviceName    string `json:"device_name,omitempty"`
	DeviceSlug    string `json:"device_slug,omitempty"`
	AutoStart     bool   `json:"autostart"`
	JumpDeviceID  string `json:"jump_device_id,omitempty"`
	InstallShURL  string `json:"install_sh_url"`
	InstallPs1URL string `json:"install_ps1_url"`
}

func handleSSHProbe(w http.ResponseWriter, r *http.Request) {
	var req SSHProbeRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || strings.TrimSpace(req.Host) == "" {
		http.Error(w, `{"error":"invalid host"}`, http.StatusBadRequest)
		return
	}
	if req.Port <= 0 || req.Port > 65535 {
		req.Port = 22
	}
	if req.TimeoutMs <= 0 || req.TimeoutMs > 10000 {
		req.TimeoutMs = 4000
	}

	addr := net.JoinHostPort(strings.TrimSpace(req.Host), fmt.Sprintf("%d", req.Port))
	start := time.Now()
	conn, err := net.DialTimeout("tcp", addr, time.Duration(req.TimeoutMs)*time.Millisecond)
	latency := time.Since(start).Milliseconds()

	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"open":       false,
			"latency_ms": latency,
			"error":      err.Error(),
		})
		return
	}
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
	buf := make([]byte, 256)
	n, _ := conn.Read(buf)
	banner := strings.TrimSpace(string(buf[:n]))

	osGuess := "linux"
	lower := strings.ToLower(banner)
	if strings.Contains(lower, "windows") {
		osGuess = "windows"
	} else if strings.Contains(lower, "darwin") {
		osGuess = "darwin"
	}

	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"open":       true,
		"latency_ms": latency,
		"banner":     banner,
		"os_guess":   osGuess,
	})
}

func writeSSE(w http.ResponseWriter, flusher http.Flusher, event string, payload map[string]interface{}) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, string(b))
	if flusher != nil {
		flusher.Flush()
	}
}

func handleSSHDeploy(hub *Hub, w http.ResponseWriter, r *http.Request) {
	var req SSHDeployRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, `{"error":"invalid request body"}`, http.StatusBadRequest)
		return
	}
	if req.Host == "" || req.Username == "" || req.PairCode == "" {
		http.Error(w, `{"error":"host, username and pair_code are required"}`, http.StatusBadRequest)
		return
	}
	if req.Port <= 0 || req.Port > 65535 {
		req.Port = 22
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, _ := w.(http.Flusher)

	sendLog := func(line string) {
		writeSSE(w, flusher, "log", map[string]interface{}{"line": line})
	}
	sendDone := func(ok bool, msg string) {
		writeSSE(w, flusher, "done", map[string]interface{}{"ok": ok, "message": msg})
	}

	// Route via an online LAN jump-host Agent if requested
	if req.JumpDeviceID != "" {
		sendLog(fmt.Sprintf("[Jump] Forwarding SSH deploy task to online agent %s -> %s:%d ...", req.JumpDeviceID, req.Host, req.Port))
		ok, msg := hub.RunJumpSSHDeploy(req.JumpDeviceID, req, sendLog)
		sendDone(ok, msg)
		return
	}

	// Direct SSH from ECS
	if err := executeDirectSSHDeploy(req, sendLog); err != nil {
		sendLog("[ERROR] " + err.Error())
		sendDone(false, err.Error())
		return
	}
	sendDone(true, "远程客户端部署并启动成功")
}

func executeDirectSSHDeploy(req SSHDeployRequest, sendLog func(string)) error {
	var auths []ssh.AuthMethod
	if strings.TrimSpace(req.PrivateKey) != "" {
		signer, err := ssh.ParsePrivateKey([]byte(req.PrivateKey))
		if err != nil {
			return fmt.Errorf("解析私钥失败: %w", err)
		}
		auths = append(auths, ssh.PublicKeys(signer))
	}
	if req.Password != "" {
		auths = append(auths, ssh.Password(req.Password))
		auths = append(auths, ssh.KeyboardInteractive(func(user, instruction string, questions []string, echos []bool) ([]string, error) {
			ans := make([]string, len(questions))
			for i := range questions {
				ans[i] = req.Password
			}
			return ans, nil
		}))
	}
	if len(auths) == 0 {
		return fmt.Errorf("请提供 SSH 密码或私钥")
	}

	cfg := &ssh.ClientConfig{
		User:            req.Username,
		Auth:            auths,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         12 * time.Second,
	}

	addr := net.JoinHostPort(strings.TrimSpace(req.Host), fmt.Sprintf("%d", req.Port))
	sendLog(fmt.Sprintf("[SSH] 正在连接 %s@%s ...", req.Username, addr))
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		return fmt.Errorf("SSH 连接失败: %w", err)
	}
	defer client.Close()
	sendLog("[SSH] 认证成功，正在检测目标操作系统...")

	// Detect remote OS
	unameOut := runQuickSSH(client, "uname -s 2>/dev/null || echo WINDOWS")
	isWindows := strings.Contains(strings.ToUpper(unameOut), "WINDOWS") || strings.TrimSpace(unameOut) == ""
	if isWindows {
		sendLog("[SSH] 检测到 Windows OpenSSH 目标，开始拉取并安装 Windows Agent...")
	} else {
		sendLog(fmt.Sprintf("[SSH] 检测到类 Unix 系统 (%s)，开始拉取并安装 Agent...", strings.TrimSpace(unameOut)))
	}

	var installCmd string
	if isWindows {
		installCmd = fmt.Sprintf(`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '%s' | iex"`, req.InstallPs1URL)
	} else {
		installCmd = fmt.Sprintf(`curl -fsSL '%s' | bash`, req.InstallShURL)
	}

	sess, err := client.NewSession()
	if err != nil {
		return fmt.Errorf("创建 SSH 会话失败: %w", err)
	}
	defer sess.Close()

	stdout, err := sess.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := sess.StderrPipe()
	if err != nil {
		return err
	}

	if err := sess.Start(installCmd); err != nil {
		return fmt.Errorf("执行安装命令失败: %w", err)
	}

	doneCh := make(chan struct{}, 2)
	streamPipe := func(r io.Reader) {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64*1024), 256*1024)
		for sc.Scan() {
			sendLog(sc.Text())
		}
		doneCh <- struct{}{}
	}
	go streamPipe(stdout)
	go streamPipe(stderr)

	<-doneCh
	<-doneCh
	if err := sess.Wait(); err != nil {
		return fmt.Errorf("安装脚本退出异常: %w", err)
	}
	return nil
}

func runQuickSSH(client *ssh.Client, cmd string) string {
	sess, err := client.NewSession()
	if err != nil {
		return ""
	}
	defer sess.Close()
	var buf bytes.Buffer
	sess.Stdout = &buf
	_ = sess.Run(cmd)
	return strings.TrimSpace(buf.String())
}
