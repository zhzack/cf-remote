package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

type JumpSSHDeployTask struct {
	Host          string `json:"host"`
	Port          int    `json:"port"`
	Username      string `json:"username"`
	Password      string `json:"password,omitempty"`
	PrivateKey    string `json:"private_key,omitempty"`
	InstallShURL  string `json:"install_sh_url"`
	InstallPs1URL string `json:"install_ps1_url"`
}

func validateJumpInstallURL(raw string) error {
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

func HandleJumpSSHDeployTask(reqID string, raw json.RawMessage, sendSig func(SignalMessage)) {
	sendLog := func(line string) {
		sendSig(SignalMessage{
			Type:    "ssh_deploy_log",
			ReqID:   reqID,
			Payload: mustJSON(map[string]interface{}{"line": line}),
		})
	}
	sendDone := func(ok bool, msg string) {
		sendSig(SignalMessage{
			Type:    "ssh_deploy_done",
			ReqID:   reqID,
			Payload: mustJSON(map[string]interface{}{"ok": ok, "message": msg}),
		})
	}

	var task JumpSSHDeployTask
	if err := json.Unmarshal(raw, &task); err != nil {
		sendDone(false, "跳板任务参数解析失败")
		return
	}
	if task.Port <= 0 || task.Port > 65535 {
		task.Port = 22
	}
	if task.InstallShURL != "" {
		if err := validateJumpInstallURL(task.InstallShURL); err != nil {
			sendDone(false, "非法 install_sh_url: "+err.Error())
			return
		}
	}
	if task.InstallPs1URL != "" {
		if err := validateJumpInstallURL(task.InstallPs1URL); err != nil {
			sendDone(false, "非法 install_ps1_url: "+err.Error())
			return
		}
	}

	var auths []ssh.AuthMethod
	if strings.TrimSpace(task.PrivateKey) != "" {
		signer, err := ssh.ParsePrivateKey([]byte(task.PrivateKey))
		if err != nil {
			sendDone(false, "私钥解析失败: "+err.Error())
			return
		}
		auths = append(auths, ssh.PublicKeys(signer))
	}
	if task.Password != "" {
		auths = append(auths, ssh.Password(task.Password))
		auths = append(auths, ssh.KeyboardInteractive(func(u, i string, qs []string, e []bool) ([]string, error) {
			ans := make([]string, len(qs))
			for idx := range qs {
				ans[idx] = task.Password
			}
			return ans, nil
		}))
	}
	if len(auths) == 0 {
		sendDone(false, "未提供 SSH 密码或私钥")
		return
	}

	cfg := &ssh.ClientConfig{
		User:            task.Username,
		Auth:            auths,
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         10 * time.Second,
	}

	addr := net.JoinHostPort(strings.TrimSpace(task.Host), fmt.Sprintf("%d", task.Port))
	sendLog(fmt.Sprintf("[LAN Jump] 正在从内网跳板连接 %s@%s ...", task.Username, addr))
	client, err := ssh.Dial("tcp", addr, cfg)
	if err != nil {
		sendLog("[ERROR] " + err.Error())
		sendDone(false, "内网 SSH 连接失败: "+err.Error())
		return
	}
	defer client.Close()
	sendLog("[LAN Jump] SSH 认证成功，正在检测目标系统...")

	unameOut := quickRun(client, "uname -s 2>/dev/null || echo WINDOWS")
	isWindows := strings.Contains(strings.ToUpper(unameOut), "WINDOWS") || unameOut == ""
	var cmd string
	if isWindows {
		if err := validateJumpInstallURL(task.InstallPs1URL); err != nil {
			sendDone(false, "非法 Windows 安装脚本 URL: "+err.Error())
			return
		}
		sendLog("[LAN Jump] 目标系统: Windows OpenSSH，执行一键安装脚本...")
		cmd = fmt.Sprintf(`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '%s' | iex"`, strings.TrimSpace(task.InstallPs1URL))
	} else {
		if err := validateJumpInstallURL(task.InstallShURL); err != nil {
			sendDone(false, "非法 Unix 安装脚本 URL: "+err.Error())
			return
		}
		sendLog(fmt.Sprintf("[LAN Jump] 目标系统: %s，执行一键安装脚本...", unameOut))
		cmd = fmt.Sprintf(`curl -fsSL '%s' | bash`, strings.TrimSpace(task.InstallShURL))
	}

	ctx, cancel := context.WithTimeout(context.Background(), 180*time.Second)
	defer cancel()

	sess, err := client.NewSession()
	if err != nil {
		sendDone(false, "创建 SSH 会话失败: "+err.Error())
		return
	}
	defer sess.Close()

	stdout, _ := sess.StdoutPipe()
	stderr, _ := sess.StderrPipe()
	if err := sess.Start(cmd); err != nil {
		sendDone(false, "执行安装命令失败: "+err.Error())
		return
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
	stream := func(r io.Reader) {
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 64*1024), 256*1024)
		for sc.Scan() {
			sendLog(sc.Text())
		}
		doneCh <- struct{}{}
	}
	go stream(stdout)
	go stream(stderr)
	<-doneCh
	<-doneCh

	waitErr := sess.Wait()
	close(cmdDone)

	if ctx.Err() == context.DeadlineExceeded {
		sendDone(false, "内网跳板安装脚本执行超时（180s）")
		return
	}
	if waitErr != nil {
		sendDone(false, "安装脚本执行失败: "+waitErr.Error())
		return
	}
	sendDone(true, "内网跳板远程部署成功")
}

func quickRun(client *ssh.Client, cmd string) string {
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
