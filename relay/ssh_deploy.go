package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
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
	OwnerID       string `json:"owner_id,omitempty"`
	ControlURL    string `json:"control_url"`
	PairCode      string `json:"pair_code"`
	DeviceName    string `json:"device_name,omitempty"`
	DeviceSlug    string `json:"device_slug,omitempty"`
	AutoStart     bool   `json:"autostart"`
	JumpDeviceID  string `json:"jump_device_id,omitempty"`
	InstallShURL  string `json:"install_sh_url"`
	InstallPs1URL string `json:"install_ps1_url"`
}

func isDisallowedDirectSSHIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	return ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast()
}

// resolveAndValidateDirectSSHTarget blocks SSRF into ECS localhost, cloud metadata (169.254.0.0/16),
// link-local, unspecified, and multicast targets, returning the safe dial IP.
func resolveAndValidateDirectSSHTarget(ctx context.Context, host string) (string, error) {
	h := strings.TrimSpace(host)
	if h == "" {
		return "", fmt.Errorf("host is required")
	}
	lh := strings.ToLower(strings.TrimSuffix(h, "."))
	if lh == "localhost" || strings.HasSuffix(lh, ".localhost") {
		return "", fmt.Errorf("target host %q is forbidden", host)
	}
	if ip := net.ParseIP(h); ip != nil {
		if isDisallowedDirectSSHIP(ip) {
			return "", fmt.Errorf("target IP %s is forbidden (loopback/link-local/unspecified)", ip.String())
		}
		return ip.String(), nil
	}
	rCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(rCtx, h)
	if err != nil || len(addrs) == 0 {
		return "", fmt.Errorf("failed to resolve host %q: %w", host, err)
	}
	for _, a := range addrs {
		if isDisallowedDirectSSHIP(a.IP) {
			return "", fmt.Errorf("target host %q resolves to forbidden IP %s", host, a.IP.String())
		}
	}
	return addrs[0].IP.String(), nil
}

func validateInstallURL(raw string) error {
	s := strings.TrimSpace(raw)
	if s == "" {
		return fmt.Errorf("install URL is required")
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7f {
			return fmt.Errorf("install URL contains forbidden whitespace or control characters")
		}
		switch r {
		case '\'', '"', '`', '$', ';', '|', '&', '<', '>', '\\':
			return fmt.Errorf("install URL contains forbidden character %q", r)
		}
	}
	u, err := url.Parse(s)
	if err != nil {
		return fmt.Errorf("invalid install URL: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "https") || u.Host == "" {
		return fmt.Errorf("install URL must use https scheme with a valid host")
	}
	return nil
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

	dialIP, err := resolveAndValidateDirectSSHTarget(r.Context(), req.Host)
	if err != nil {
		http.Error(w, fmt.Sprintf(`{"error":%q}`, err.Error()), http.StatusForbidden)
		return
	}

	addr := net.JoinHostPort(dialIP, fmt.Sprintf("%d", req.Port))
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

type sseWriter struct {
	mu      sync.Mutex
	closed  bool
	w       http.ResponseWriter
	flusher http.Flusher
}

func (s *sseWriter) Write(event string, payload map[string]interface{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", event, string(b))
	if s.flusher != nil {
		s.flusher.Flush()
	}
}

func (s *sseWriter) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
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
	if req.InstallShURL != "" {
		if err := validateInstallURL(req.InstallShURL); err != nil {
			http.Error(w, fmt.Sprintf(`{"error":%q}`, "invalid install_sh_url: "+err.Error()), http.StatusBadRequest)
			return
		}
	}
	if req.InstallPs1URL != "" {
		if err := validateInstallURL(req.InstallPs1URL); err != nil {
			http.Error(w, fmt.Sprintf(`{"error":%q}`, "invalid install_ps1_url: "+err.Error()), http.StatusBadRequest)
			return
		}
	}

	w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	flusher, _ := w.(http.Flusher)

	sse := &sseWriter{w: w, flusher: flusher}
	defer sse.Close()

	sendLog := func(line string) {
		sse.Write("log", map[string]interface{}{"line": line})
	}
	sendDone := func(ok bool, msg string) {
		sse.Write("done", map[string]interface{}{"ok": ok, "message": msg})
	}

	// Route via an online LAN jump-host Agent if requested
	if req.JumpDeviceID != "" {
		sendLog(fmt.Sprintf("[Jump] Forwarding SSH deploy task to online agent %s -> %s:%d ...", req.JumpDeviceID, req.Host, req.Port))
		ok, msg := hub.RunJumpSSHDeploy(req.JumpDeviceID, req.OwnerID, req, sendLog)
		sendDone(ok, msg)
		return
	}

	// Direct SSH from ECS
	if err := executeDirectSSHDeploy(r.Context(), req, sendLog); err != nil {
		sendLog("[ERROR] " + err.Error())
		sendDone(false, err.Error())
		return
	}
	sendDone(true, "远程客户端部署并启动成功")
}

func executeDirectSSHDeploy(parentCtx context.Context, req SSHDeployRequest, sendLog func(string)) error {
	dialIP, err := resolveAndValidateDirectSSHTarget(parentCtx, req.Host)
	if err != nil {
		return fmt.Errorf("目标地址被安全策略拒绝: %w", err)
	}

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

	addr := net.JoinHostPort(dialIP, fmt.Sprintf("%d", req.Port))
	sendLog(fmt.Sprintf("[SSH] 正在连接 %s@%s ...", req.Username, net.JoinHostPort(strings.TrimSpace(req.Host), fmt.Sprintf("%d", req.Port))))
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		return fmt.Errorf("SSH 连接失败: %w", err)
	}
	defer client.Close()
	sendLog("[SSH] 认证成功，正在检测目标操作系统...")

	// Detect remote OS
	unameOut := runQuickSSH(client, "uname -s 2>/dev/null || echo WINDOWS")
	isWindows := strings.Contains(strings.ToUpper(unameOut), "WINDOWS") || strings.TrimSpace(unameOut) == ""

	var installCmd string
	if isWindows {
		if err := validateInstallURL(req.InstallPs1URL); err != nil {
			return fmt.Errorf("非法 Windows 安装脚本 URL: %w", err)
		}
		sendLog("[SSH] 检测到 Windows OpenSSH 目标，开始拉取并安装 Windows Agent...")
		installCmd = fmt.Sprintf(`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '%s' | iex"`, strings.TrimSpace(req.InstallPs1URL))
	} else {
		if err := validateInstallURL(req.InstallShURL); err != nil {
			return fmt.Errorf("非法 Unix 安装脚本 URL: %w", err)
		}
		sendLog(fmt.Sprintf("[SSH] 检测到类 Unix 系统 (%s)，开始拉取并安装 Agent...", strings.TrimSpace(unameOut)))
		installCmd = fmt.Sprintf(`curl -fsSL '%s' | bash`, strings.TrimSpace(req.InstallShURL))
	}

	ctx, cancel := context.WithTimeout(parentCtx, 180*time.Second)
	defer cancel()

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

	cmdDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			_ = sess.Close()
			_ = client.Close()
		case <-cmdDone:
		}
	}()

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
	waitErr := sess.Wait()
	close(cmdDone)

	if ctx.Err() == context.DeadlineExceeded {
		return fmt.Errorf("安装命令执行超时（180s）")
	}
	if ctx.Err() != nil {
		return fmt.Errorf("安装任务已取消: %w", ctx.Err())
	}
	if waitErr != nil {
		return fmt.Errorf("安装脚本退出异常: %w", waitErr)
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
