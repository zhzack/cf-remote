package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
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
		sendLog("[LAN Jump] 目标系统: Windows OpenSSH，执行一键安装脚本...")
		cmd = fmt.Sprintf(`powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '%s' | iex"`, task.InstallPs1URL)
	} else {
		sendLog(fmt.Sprintf("[LAN Jump] 目标系统: %s，执行一键安装脚本...", unameOut))
		cmd = fmt.Sprintf(`curl -fsSL '%s' | bash`, task.InstallShURL)
	}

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

	if err := sess.Wait(); err != nil {
		sendDone(false, "安装脚本执行失败: "+err.Error())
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
